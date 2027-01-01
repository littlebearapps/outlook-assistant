/**
 * What a cancelled tool call still does (#506). A `send-email` cancelled while
 * it waited for a request slot was sent later anyway, and a cancelled export
 * ran to its end. After a cancel no write starts, reads stop, and nothing
 * half-made is left behind; a write already sent runs on, because it can't be
 * recalled.
 *
 * Whole calls through the dispatcher, against a real local server.
 */
jest.setTimeout(30_000);

const { getEventListeners } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../../config');
const {
  ENDPOINT,
  startGraphStub,
  json,
  sleep,
  until,
} = require('../helpers/graph-stub');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const { callGraphAPI } = require('../../utils/graph-api');
const { runCancellable } = require('../../utils/cancellation');
const { nothingWritten } = require('../../utils/graph-failure');
const {
  describeSessionLimits,
  releaseRateLimit,
} = require('../../utils/safety');

const original = { ...config };
const MAIL = { to: 'a@example.com', subject: 'S', body: 'B' };
const REQUEST_SLOTS = 4;

let stub;
let dir;
/** Requests the test answers itself, by calling `finish`. */
let held;

/** Hold a request open until the test finishes it. */
const hold = (req, res) =>
  held.push({ req, finish: (...answer) => json(res, ...answer) });

/** Start a tool call. `cancel` does what the MCP SDK does when told to. */
function start(name, args) {
  const controller = new AbortController();
  const result = createRequestHandler(TOOLS)(
    { method: 'tools/call', params: { name, arguments: args }, id: 1 },
    { signal: controller.signal }
  );
  return {
    result,
    cancel: () => controller.abort(),
    signal: controller.signal,
  };
}

/** Keep every request slot busy until the returned function is called. */
async function fillSlots() {
  const answer = stub.answer;
  stub.answer = (req, res) =>
    req.path.includes('filler') ? hold(req, res) : answer(req, res);
  const fillers = Array.from({ length: REQUEST_SLOTS }, () =>
    callGraphAPI('t', 'GET', 'me/messages/filler')
  );
  await until(() => held.length === REQUEST_SLOTS);
  return async () => {
    held.splice(0).forEach(({ finish }) => finish());
    await Promise.all(fillers);
  };
}

const slotsUsed = (tool) =>
  Number(
    /(\d+) used/.exec(
      describeSessionLimits().find((line) => line.startsWith(`${tool}:`))
    )[1]
  );

beforeEach(async () => {
  held = [];
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('t');
  config.USE_TEST_MODE = false;
  config.GRAPH_API_ENDPOINT = ENDPOINT;
  process.env.OUTLOOK_MAX_EMAILS_PER_SESSION = '50';
  for (const tool of ['send-email', 'draft', 'create-event']) {
    while (slotsUsed(tool) > 0) releaseRateLimit(tool);
  }
  stub = await startGraphStub((req, res) => json(res));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-cancel-'));
});

afterEach(async () => {
  await stub.stop();
  Object.assign(config, original);
  delete process.env.OUTLOOK_MAX_EMAILS_PER_SESSION;
  delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('a write that has not been sent', () => {
  test('is dropped when cancelled in the queue; other calls go ahead', async () => {
    const freeSlots = await fillSlots();
    const cancelled = start('send-email', { ...MAIL, subject: 'cancelled' });
    const other = start('send-email', { ...MAIL, subject: 'other' });
    await until(() => slotsUsed('send-email') === 2);
    cancelled.cancel();

    // It ends at once, without waiting for a slot.
    const { isError, content } = await cancelled.result;
    expect(isError).toBe(true);
    expect(content[0].text).toMatch(/cancelled.*not sent/);
    expect(slotsUsed('send-email')).toBe(1);

    await freeSlots();
    expect((await other.result).isError).toBeUndefined();
    await sleep(50);
    const sent = stub.seen('POST', 'sendMail');
    expect(sent.map((r) => JSON.parse(r.body).message.subject)).toEqual([
      'other',
    ]);
  });

  test('is dropped while it waits to be retried, and gives its slot back', async () => {
    stub.answer = (req, res) => json(res, {}, 429, { 'retry-after': '1' });
    const { result, cancel } = start('send-email', MAIL);
    await until(() => stub.requests.length === 1);
    await sleep(30);
    cancel();
    expect((await result).isError).toBe(true);
    expect(slotsUsed('send-email')).toBe(0);
    await sleep(1100);
    expect(stub.requests).toHaveLength(1);
  });

  test('is dropped while its connection is still being made', async () => {
    let connect;
    stub.connectOptions = () => ({
      host: 'graph.test',
      lookup: (_host, options, done) => {
        connect = () =>
          options.all
            ? done(null, [{ address: '127.0.0.1', family: 4 }])
            : done(null, '127.0.0.1', 4);
      },
    });
    const { result, cancel } = start('send-email', MAIL);
    await until(() => connect);
    cancel();
    expect((await result).content[0].text).toMatch(/not sent/);
    connect();
    await sleep(50);
    expect(stub.requests).toHaveLength(0);
    expect(slotsUsed('send-email')).toBe(0);
  });

  test('may have happened if an earlier try met a server error', async () => {
    stub.answer = (req, res) => json(res, {}, 503, { 'retry-after': '1' });
    const controller = new AbortController();
    const write = runCancellable(controller.signal, () =>
      callGraphAPI('t', 'PATCH', 'me/messages/1', { isRead: true })
    );
    const failed = write.catch((error) => error);
    await until(() => stub.requests.length === 1);
    await sleep(30);
    controller.abort();
    const error = await failed;
    expect(error.message).toMatch(/may have taken effect/);
    expect(nothingWritten(error)).toBe(false);
  });
});

describe('a write already sent', () => {
  beforeEach(() => {
    stub.answer = hold;
  });

  test('is not cut off, and its slot stays used', async () => {
    const { result, cancel } = start('send-email', MAIL);
    await until(() => held.length === 1);
    cancel();
    await sleep(50);
    expect(held[0].req.closedEarly).toBe(false);
    held[0].finish({}, 202);
    expect((await result).content[0].text).toMatch(/sent successfully/);
    expect(slotsUsed('send-email')).toBe(1);
  });

  test('keeps its slot when it then fails with a server error', async () => {
    const { result, cancel } = start('send-email', MAIL);
    await until(() => held.length === 1);
    cancel();
    held[0].finish({}, 500);
    expect((await result).isError).toBe(true);
    expect(slotsUsed('send-email')).toBe(1);
  });

  test('is the last one of a call with several', async () => {
    // Twenty go in the first $batch; the rest would need a second (#245).
    const ids = Array.from({ length: 25 }, (_, i) => `m${i + 1}`);
    stub.answer = (req, res) => {
      if (req.path === '$batch') return hold(req, res);
      // The list of folders, then the archive itself (#586).
      const isList = /mailFolders(\?|$)/.test(req.path);
      return json(res, isList ? { value: [] } : { id: 'folder' });
    };
    const { result, cancel } = start('folders', {
      action: 'move',
      emailIds: ids.join(','),
      targetFolder: 'archive',
    });
    await until(() => held.length === 1);
    cancel();
    const { requests } = JSON.parse(held[0].req.body);
    held[0].finish({
      responses: requests.map(({ id }) => ({
        id,
        status: 201,
        body: { id: 'new' },
      })),
    });
    const { _meta } = await result;
    expect(_meta.moved.map((m) => m.oldId)).toEqual(ids.slice(0, 20));
    expect(_meta.failed.map((m) => m.id)).toEqual(ids.slice(20));
    expect(stub.seen('POST')).toHaveLength(1);
  });
});

describe('a create-event cancelled', () => {
  const EVENT = {
    subject: 'Planning',
    start: '2026-10-06T10:00:00',
    end: '2026-10-06T10:30:00',
  };
  const ids = () =>
    stub.seen('POST', 'me/events').map((r) => JSON.parse(r.body).transactionId);

  test('in the queue is not booked, and a repeat is a new event', async () => {
    const freeSlots = await fillSlots();
    const { result, cancel } = start('create-event', EVENT);
    await until(() => slotsUsed('create-event') === 1);
    cancel();
    await result;
    await freeSlots();
    expect(ids()).toEqual([]);
    expect(slotsUsed('create-event')).toBe(0);
    stub.answer = (req, res) => json(res, { id: 'e1' }, 201);
    const repeat = await start('create-event', EVENT).result;
    expect(repeat._meta.repeatedCreate).toBeUndefined();
  });

  test('after it was sent counts as unknown, so a repeat reuses its ID', async () => {
    const event = { ...EVENT, subject: 'Review' };
    stub.answer = hold;
    const { result, cancel } = start('create-event', event);
    await until(() => held.length === 1);
    cancel();
    held[0].finish({ id: 'e1' }, 201);
    await result;
    stub.answer = (req, res) => json(res, { id: 'e1' }, 201);
    const repeat = await start('create-event', event).result;
    expect(repeat._meta.repeatedCreate).toBe(true);
    expect(ids()[1]).toBe(ids()[0]);
  });
});

describe.each([
  [
    'its recipients',
    {
      toRecipients: [{ emailAddress: { address: 'x@blocked.test' } }],
      ccRecipients: [],
      bccRecipients: [],
    },
  ],
  ['recipients it could no longer look up', {}],
])('a cancelled reply refused for %s', (_name, recipients) => {
  test('deletes the draft it generated, and nothing else', async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'allowed.test';
    stub.answer = (req, res) =>
      req.path.endsWith('createReply') ? hold(req, res) : json(res);
    const { result, cancel } = start('draft', { action: 'reply', id: 'm1' });
    await until(() => held.length === 1);
    cancel();
    held[0].finish({ id: 'new-draft', ...recipients }, 201);
    expect((await result).content[0].text).toMatch(/was deleted/);
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST me/messages/m1/createReply',
      'DELETE me/messages/new-draft',
    ]);
    expect(slotsUsed('draft')).toBe(0);
  });
});

test.each([
  ['reply', 'createReply', {}],
  ['reply-all', 'createReplyAll', {}],
  ['forward', 'createForward', { to: 'a@example.com' }],
])(
  'a %s cancelled before its cc is set sends nothing more, and says what is missing',
  async (action, endpoint, extra) => {
    stub.answer = (req, res) =>
      req.path.endsWith(endpoint) ? hold(req, res) : json(res);
    const { result, cancel } = start('draft', {
      action,
      id: 'm1',
      cc: 'cat@example.com',
      ...extra,
    });
    await until(() => held.length === 1);
    cancel();
    const nobody = { toRecipients: [], ccRecipients: [], bccRecipients: [] };
    held[0].finish({ id: 'new-draft', ...nobody }, 201);
    expect((await result).content[0].text).toMatch(
      /cc could not be set.*cancelled.*`new-draft`/
    );
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `POST me/messages/m1/${endpoint}`,
    ]);
    expect(slotsUsed('draft')).toBe(1);
  }
);

test('a cancelled draft delete does not delete', async () => {
  stub.answer = hold;
  const { result, cancel } = start('draft', { action: 'delete', id: 'd1' });
  await until(() => held.length === 1);
  cancel();
  expect((await result).isError).toBe(true);
  expect(stub.seen('DELETE')).toEqual([]);
});

describe('reads', () => {
  const IDS = Array.from({ length: 12 }, (_, i) => `m${i + 1}`);
  const message = (id) => ({
    id,
    subject: id,
    receivedDateTime: '2026-01-01T00:00:00Z',
    hasAttachments: false,
  });

  /** Answer every request but the 9th on, which wait. */
  function holdAfterEight() {
    stub.answer = (req, res) =>
      stub.requests.length > 8
        ? hold(req, res)
        : json(res, message(path.basename(req.path)));
  }

  test('in progress are cut off and free their slot', async () => {
    stub.answer = hold;
    const { result, cancel } = start('read-email', { id: 'm1' });
    await until(() => held.length === 1);
    cancel();
    expect((await result).isError).toBe(true);
    await until(() => held[0].req.closedEarly);
    // Not tried again, as a dropped connection would be.
    await sleep(50);
    expect(stub.requests).toHaveLength(1);
  });

  test.each(['json', 'mime'])(
    'of a batch export to %s stop, leaving only whole files',
    async (format) => {
      holdAfterEight();
      const { result, cancel } = start('export', {
        target: 'messages',
        emailIds: IDS,
        format,
        outputDir: dir,
      });
      await until(() => held.length > 0);
      await sleep(50);
      const asked = stub.requests.length;
      const written = fs.readdirSync(dir);
      cancel();
      await result;
      await sleep(50);
      expect(stub.requests).toHaveLength(asked);
      expect(fs.readdirSync(dir)).toEqual(written);
      for (const name of written) {
        expect(fs.statSync(path.join(dir, name)).size).toBeGreaterThan(0);
      }
    }
  );

  test('of a CSV export stop, and no file with some of the rows is written', async () => {
    holdAfterEight();
    const outputDir = path.join(dir, 'new');
    const { result, cancel } = start('export', {
      target: 'messages',
      emailIds: IDS,
      format: 'csv',
      outputDir,
    });
    await until(() => held.length === REQUEST_SLOTS);
    cancel();
    expect((await result).content[0].text).toMatch(/cancelled/);
    expect(stub.requests).toHaveLength(8 + REQUEST_SLOTS);
    expect(fs.existsSync(outputDir)).toBe(false);
  });

  test('of a conversation export stop, leaving no empty folder', async () => {
    stub.answer = (req, res) =>
      req.path.endsWith('$value')
        ? hold(req, res)
        : json(res, { value: IDS.map(message) });
    const { result, cancel } = start('export', {
      target: 'conversation',
      conversationId: 'c1',
      format: 'eml',
      outputDir: path.join(dir, 'new'),
    });
    await until(() => held.length === REQUEST_SLOTS);
    cancel();
    expect((await result).isError).toBe(true);
    expect(stub.seen('GET', '$value')).toHaveLength(REQUEST_SLOTS);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test('of a search stop instead of trying every step', async () => {
    stub.answer = hold;
    const { result, cancel } = start('search-emails', {
      query: 'budget',
      from: 'ann@example.com',
      subject: 'plan',
    });
    await until(() => held.length === 1);
    cancel();
    const { isError, content } = await result;
    expect(isError).toBe(true);
    expect(content[0].text).toMatch(/cancelled/);
    expect(stub.requests).toHaveLength(1);
  });
});

test('a search cancelled after its first page says so, not that nothing answered', async () => {
  const page = Array.from({ length: 10 }, (_, i) => ({
    id: `m${i}`,
    subject: 'other',
    receivedDateTime: '2026-01-01T00:00:00Z',
    toRecipients: [],
  }));
  stub.answer = (req, res) =>
    stub.requests.length > 1
      ? hold(req, res)
      : json(res, {
          value: page,
          '@odata.nextLink': `${ENDPOINT}me/messages?p=2`,
        });
  const { result, cancel } = start('search-emails', {
    subject: 'plan',
    count: 50,
  });
  await until(() => held.length === 1);
  cancel();
  const { isError, content } = await result;
  expect(isError).toBe(true);
  expect(content[0].text).toMatch(/cancelled/);
  expect(content[0].text).not.toMatch(/no request/);
});

test('a cancel does not break the token refresh another call waits for', async () => {
  let refreshed;
  const refresh = new Promise((resolve) => {
    refreshed = resolve;
  });
  tokenStorage.getValidAccessToken.mockReturnValue(refresh);
  const first = start('send-email', { ...MAIL, subject: 'first' });
  const second = start('send-email', { ...MAIL, subject: 'second' });
  await sleep(10);
  first.cancel();
  refreshed('t');
  await Promise.all([first.result, second.result]);
  expect(
    stub.seen('POST').map((r) => JSON.parse(r.body).message.subject)
  ).toEqual(['second']);
});

test('nothing is left listening for a cancel after the call', async () => {
  const warn = jest.spyOn(process, 'emitWarning').mockImplementation(() => {});
  const ids = Array.from({ length: 30 }, (_, i) => `m${i}`);
  const controller = new AbortController();
  await runCancellable(controller.signal, () =>
    Promise.all(ids.map((id) => callGraphAPI('t', 'GET', `me/messages/${id}`)))
  );
  expect(stub.requests).toHaveLength(ids.length);
  expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
  expect(warn).not.toHaveBeenCalled();

  const call = start('read-email', { id: 'm1' });
  await call.result;
  expect(getEventListeners(call.signal, 'abort')).toEqual([]);
});
