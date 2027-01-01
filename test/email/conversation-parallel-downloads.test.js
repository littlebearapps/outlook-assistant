/**
 * Conversation eml and mbox exports download several messages at once (#264),
 * with the result a one-by-one export would give: same files, same order,
 * same missing messages, whatever order the downloads finish in.
 */
jest.setTimeout(30_000);

jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../../config');
const { handleExportConversation } = require('../../email/conversations');
const { ensureAuthenticated } = require('../../auth');
const { runCancellable } = require('../../utils/cancellation');
const {
  ENDPOINT,
  startGraphStub,
  json,
  sleep,
  until,
} = require('../helpers/graph-stub');

const AT_ONCE = 4;
const original = { ...config };

let stub;
let outputDir;
let messages;
/** Downloads waiting for the test to answer them, by message number. */
let held;
let mostAtOnce;
let rejections;

const isDownload = (req) => req.path.endsWith('/$value');
const numberOf = (req) => Number(/messages\/m(\d+)\//.exec(req.path)[1]);
const downloads = () => stub.requests.filter(isDownload).map(numberOf);

function mockThread(count) {
  messages = Array.from({ length: count }, (_, i) => ({
    id: `m${i + 1}`,
    subject: 'Hello',
    from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
    receivedDateTime: new Date(Date.UTC(2026, 8, 1, 0, i)).toISOString(),
    hasAttachments: false,
  }));
}

/**
 * Answer each download with `answer(number)`: a status (default 200). Only
 * downloads sent with `token` count: one an earlier export cut off can still
 * arrive after the next has started.
 */
function answerDownloads(statusOf = () => 200, delayOf = () => 0, token = 't') {
  let running = 0;
  stub.answer = async (req, res) => {
    if (!isDownload(req)) return json(res, { value: messages });
    const n = numberOf(req);
    if (req.headers.authorization !== `Bearer ${token}`) return respond(res, n);
    mostAtOnce = Math.max(mostAtOnce, ++running);
    await sleep(delayOf(n));
    running--;
    return respond(res, n, statusOf(n) || 200);
  };
}

function respond(res, n, status = 200) {
  if (status !== 200) return json(res, { error: { code: 'X' } }, status);
  res.writeHead(200);
  return res.end(Buffer.from([...Buffer.from(`Subject: m${n}\r\n\r\n`), 0xe9]));
}

/** Leave every download open until the test calls `finish(number, status)`. */
function holdDownloads() {
  stub.answer = (req, res) => {
    if (!isDownload(req)) return json(res, { value: messages });
    held.set(numberOf(req), res);
    return undefined;
  };
}
const finish = (n, status) => respond(held.get(n), n, status);

const run = (format, args = {}) =>
  handleExportConversation({
    conversationId: 'c1',
    format,
    outputDir,
    ...args,
  });

/** The numbers of the messages in the files written, in the order reported. */
function exported({ _meta }) {
  if (!_meta) return [];
  return _meta.files.flatMap((f) =>
    [...fs.readFileSync(f, 'latin1').matchAll(/^Subject: m(\d+)$/gm)].map((m) =>
      Number(m[1])
    )
  );
}

const noteRejection = (reason) => rejections.push(reason);

beforeEach(async () => {
  held = new Map();
  mostAtOnce = 0;
  rejections = [];
  process.on('unhandledRejection', noteRejection);
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('t');
  config.USE_TEST_MODE = false;
  config.GRAPH_API_ENDPOINT = ENDPOINT;
  stub = await startGraphStub(() => {});
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-parallel-'));
});

afterEach(async () => {
  await sleep(5);
  process.off('unhandledRejection', noteRejection);
  await stub.stop();
  Object.assign(config, original);
  jest.restoreAllMocks();
  fs.rmSync(outputDir, { recursive: true, force: true });
  expect(rejections).toEqual([]);
});

describe.each(['eml', 'mbox'])('%s', (format) => {
  test('50 messages: at most 4 downloads at once, output in thread order', async () => {
    mockThread(50);
    const missing = [2, 3, 17, 40, 50];
    // Later messages tend to finish first.
    answerDownloads(
      (n) => (missing.includes(n) ? 404 : 200),
      (n) => (n % 4 === 1 ? 12 : 1)
    );

    const result = await run(format);

    expect(mostAtOnce).toBe(AT_ONCE);
    expect(downloads()).toHaveLength(50);
    expect(exported(result)).toEqual(
      messages.map((_, i) => i + 1).filter((n) => !missing.includes(n))
    );
    expect(result._meta).toMatchObject({ successful: 45, failed: 5 });
    expect(result._meta.failures.map((f) => f.emailId)).toEqual(
      missing.map((n) => `m${n}`)
    );
    // Still bytes, not text.
    expect(
      fs.readFileSync(result._meta.files[0]).includes(Buffer.from([0xe9]))
    ).toBe(true);
  });

  test('one slow message holds back the rest, not the memory for them', async () => {
    mockThread(20);
    holdDownloads();
    const done = run(format);
    await until(() => held.size === AT_ONCE);
    for (const n of [2, 3, 4]) finish(n);
    await sleep(60);

    // 2 to 4 are waiting for 1 to be written, so nothing else is fetched.
    expect(downloads()).toHaveLength(AT_ONCE);

    answerDownloads();
    finish(1);
    expect(exported(await done)).toHaveLength(20);
  });

  test('a failed sign-in stops new downloads before its turn comes', async () => {
    mockThread(20);
    holdDownloads();
    const done = run(format);
    await until(() => held.size === AT_ONCE);
    finish(3, 401);
    await sleep(40);
    finish(1);
    await sleep(40);
    expect(downloads()).toHaveLength(AT_ONCE);
    finish(2);

    const result = await done;
    expect(exported(result)).toEqual([1, 2]);
    expect(result._meta).toMatchObject({ successful: 2, failed: 1 });
    expect(result._meta.notTried).toHaveLength(17);
    expect(result.content[0].text).toContain('Messages 4 to 20 were not tried');
    // Message 4 was on its way: it is cut off, not left running.
    await until(
      () =>
        stub.requests.find((r) => isDownload(r) && numberOf(r) === 4)
          .closedEarly
    );
    expect(downloads()).toHaveLength(AT_ONCE);
  });

  test('two server errors in a row stop new downloads too', async () => {
    mockThread(20);
    holdDownloads();
    const done = run(format);
    await until(() => held.size === AT_ONCE);
    finish(4, 500);
    finish(3, 500);
    await sleep(40);
    finish(1);
    await sleep(40);
    expect(downloads()).toHaveLength(AT_ONCE);
    finish(2);

    const result = await done;
    expect(exported(result)).toEqual([1, 2]);
    expect(result._meta).toMatchObject({ successful: 2, failed: 2 });
    expect(result._meta.notTried).toHaveLength(16);
  });

  test('a cancelled call cuts off every download and starts no more', async () => {
    mockThread(20);
    holdDownloads();
    const controller = new AbortController();
    const done = runCancellable(controller.signal, () => run(format));
    await until(() => held.size === AT_ONCE);
    controller.abort();

    const result = await done;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('the call was cancelled');
    await until(() =>
      stub.requests.filter(isDownload).every((r) => r.closedEarly)
    );
    expect(downloads()).toHaveLength(AT_ONCE);
    expect(fs.readdirSync(outputDir)).toEqual([]);
  });

  test('nothing exported: the result data has every failed and untried ID', async () => {
    mockThread(16);
    answerDownloads((n) => (n < 13 ? 404 : 401));

    const result = await run(format);

    expect(result.isError).toBe(true);
    expect(result._meta.failures.map((f) => f.emailId)).toEqual(
      messages.slice(0, 13).map((m) => m.id)
    );
    expect(result._meta.failures[0].error).toBe('404 X');
    expect(result._meta.notTried).toEqual(['m14', 'm15', 'm16']);
    expect(result._meta).toMatchObject({ successful: 0, failed: 13 });
  });

  test('gives the same result as one by one, whichever finishes first', async () => {
    const count = 14;
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const pick = () => {
      const r = random();
      if (r < 0.7) return 200;
      if (r < 0.85) return 404;
      return r < 0.97 ? 500 : 401;
    };
    /** The stop rule, applied one message at a time. */
    const oneByOne = (statuses) => {
      const expected = { exported: [], failed: [], notTried: [] };
      let inARow = 0;
      let stopped = false;
      statuses.forEach((status, i) => {
        if (stopped) return expected.notTried.push(i + 1);
        if (status === 200) expected.exported.push(i + 1);
        else expected.failed.push(i + 1);
        inARow = status === 500 ? inARow + 1 : 0;
        stopped = status === 401 || inARow === 2;
        return undefined;
      });
      return expected;
    };
    const numbers = (ids = []) => ids.map((id) => Number(id.slice(1)));

    for (let round = 0; round < 25; round++) {
      mockThread(count);
      const statuses = messages.map(pick);
      const delays = messages.map(() => Math.floor(random() * 6));
      const token = `round-${round}`;
      ensureAuthenticated.mockResolvedValue(token);
      answerDownloads(
        (n) => statuses[n - 1],
        (n) => delays[n - 1],
        token
      );
      const expected = oneByOne(statuses);

      const result = await run(format);

      if (expected.exported.length === 0) {
        expect(result.isError).toBe(true);
        continue;
      }
      expect({
        exported: exported(result),
        failed: numbers(result._meta.failures?.map((f) => f.emailId)),
        notTried: numbers(result._meta.notTried),
      }).toEqual(expected);
    }
    expect(mostAtOnce).toBeLessThanOrEqual(AT_ONCE);
  });
});

test('eml: a full disk stops the downloads', async () => {
  mockThread(20);
  answerDownloads();
  const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  });

  const result = await run('eml');
  spy.mockRestore();

  expect(result.isError).toBe(true);
  expect(downloads().length).toBeLessThanOrEqual(AT_ONCE + 1);
  expect(fs.readdirSync(outputDir)).toEqual([]);
});
