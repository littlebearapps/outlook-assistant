/**
 * A batch export (target=messages) that Graph stops answering (#264): it used
 * to ask for every remaining message after a refused sign-in, a throttle or
 * an outage. It now stops by the conversation export's rule and names what
 * wasn't tried. A deleted message still doesn't stop the rest.
 */
jest.setTimeout(30_000);

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { handleBatchExportEmails } = require('../../email/export');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const AT_ONCE = 4;
const BODY = 'SECRET RESPONSE BODY';
const FORMATS = ['json', 'markdown', 'eml', 'csv'];

let outputDir;
let asked;
let mostAtOnce;

const graphError = (status, code = 'X') =>
  status === 401
    ? new Error('UNAUTHORIZED')
    : Object.assign(
        new Error(
          `API call failed with status ${status}: {"error":{"code":"${code}","message":"${BODY}"}}`
        ),
        { status, graphCode: code }
      );

const ids = (count) => Array.from({ length: count }, (_, i) => `m${i + 1}`);

/**
 * Messages m1, m2, …; `failures` maps their numbers to errors, `delayOf`
 * gives how long each takes, `attachments` maps numbers to an attachment list
 * or an error for it.
 */
function mockMessages({
  failures = {},
  delayOf = () => 0,
  attachments = {},
  found = [],
} = {}) {
  let running = 0;
  callGraphAPI.mockImplementation(async (_token, _method, endpoint) => {
    const match = /messages\/m(\d+)(\/attachments)?$/.exec(endpoint);
    if (!match) return { value: found.map((id) => ({ id })) };
    const n = Number(match[1]);
    if (match[2]) {
      if (attachments[n] instanceof Error) throw attachments[n];
      return { value: attachments[n] };
    }
    asked.push(`m${n}`);
    mostAtOnce = Math.max(mostAtOnce, ++running);
    await new Promise((resolve) => {
      setTimeout(resolve, delayOf(n));
    });
    running--;
    if (failures[n]) throw failures[n];
    return {
      id: `m${n}`,
      subject: `Subject ${n}.`,
      receivedDateTime: '2026-09-01T00:00:00Z',
      from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
      hasAttachments: n in attachments,
    };
  });
  callGraphAPIRaw.mockImplementation((_token, id) =>
    Promise.resolve(Buffer.from(`Subject: Subject ${id.slice(1)}.\r\n\r\n`))
  );
}

const run = (args) => handleBatchExportEmails({ outputDir, ...args });

/** The numbers of the messages in the files, in manifest (or row) order. */
function exported({ _meta }) {
  const files = _meta.manifest
    ? _meta.manifest.map((m) => m.filePath)
    : fs.readdirSync(outputDir).map((name) => path.join(outputDir, name));
  return files.flatMap((f) => {
    const numbers = [
      ...fs.readFileSync(f, 'utf8').matchAll(/Subject (\d+)\./g),
    ].map((m) => Number(m[1]));
    return [...new Set(numbers)];
  });
}

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  jest.resetAllMocks();
  mockSinglePage();
  asked = [];
  mostAtOnce = 0;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-batch-stop-'));
});

afterEach(() => {
  console.error.mockRestore();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

describe.each(FORMATS)('%s', (format) => {
  test.each([
    ['a refused sign-in', { 3: graphError(401) }, 'Sign in with the `auth`'],
    ['a throttle', { 3: graphError(429) }, 'wait a minute'],
    ['an outage', { 3: graphError(503), 4: graphError(503) }, 'wait a minute'],
  ])('%s stops it, and the rest are named', async (_label, failures, step) => {
    mockMessages({ failures });
    const failed = Object.keys(failures).length;
    const notTried = ids(20).slice(2 + failed);

    const result = await run({ emailIds: ids(20), format });
    const text = result.content[0].text;

    expect(asked.length).toBeLessThan(20);
    expect(result.isError).toBeUndefined();
    expect(exported(result)).toEqual([1, 2]);
    expect(text).toContain('## Batch Export Stopped Early');
    expect(text).toContain('| Total | 20 |');
    expect(text).toContain('| Successful | 2 |');
    expect(text).toContain(`| Failed | ${failed} |`);
    expect(text).toContain(`| Not Tried | ${notTried.length} |`);
    expect(text).toContain(
      `- ${notTried.length} messages, from ID \`${notTried[0]}\` on, were not tried after that failure.`
    );
    expect(text).toContain(step);
    expect(text).not.toContain(BODY);
    expect(result._meta).toMatchObject({
      total: 20,
      successful: 2,
      failed,
      notTried,
    });
  });

  test('deleted messages do not stop it, even several in a row', async () => {
    const failures = Object.fromEntries(
      [2, 3, 4, 5, 9].map((n) => [n, graphError(404, 'ErrorItemNotFound')])
    );
    mockMessages({ failures });

    const result = await run({ emailIds: ids(12), format });
    const text = result.content[0].text;

    expect(asked).toHaveLength(12);
    expect(exported(result)).toEqual([1, 6, 7, 8, 10, 11, 12]);
    expect(text).toContain('## Batch Export Complete');
    expect(text).toContain('- ID `m2`: 404 ErrorItemNotFound');
    expect(text).not.toMatch(/not tried/i);
    expect(result._meta).toMatchObject({ total: 12, successful: 7, failed: 5 });
    expect(result._meta).not.toHaveProperty('notTried');
  });

  test('every failed message is in the result data, past the ten listed', async () => {
    const failures = Object.fromEntries(
      Array.from({ length: 14 }, (_, i) => [i + 2, graphError(404, 'Gone')])
    );
    mockMessages({ failures });
    for (const list of [ids(16), ids(15).slice(1)]) {
      const result = await handleBatchExportEmails({
        emailIds: list,
        format,
        outputDir,
      });
      expect(result.content[0].text).toContain('and 4 more');
      expect(result._meta.failures).toEqual(
        ids(15)
          .slice(1)
          .map((emailId) => ({ emailId, error: '404 Gone' }))
      );
      expect(JSON.stringify(result)).not.toContain(BODY);
    }
  });

  test('nothing exported: an error that says the rest were not tried', async () => {
    mockMessages({ failures: { 1: graphError(401) } });

    const result = await run({
      emailIds: ids(20),
      format,
      outputDir: path.join(outputDir, 'new'),
    });
    const text = result.content[0].text;

    expect(result.isError).toBe(true);
    expect(text).toContain(
      "Couldn't export any of the 20 messages; no file was written"
    );
    expect(text).toContain('- ID `m1`: 401');
    expect(text).toContain(
      '19 messages, from ID `m2` on, were not tried after that failure.'
    );
    expect(text).not.toContain('limit 100');
    expect(result._meta).toMatchObject({
      total: 20,
      successful: 0,
      failed: 1,
      notTried: ids(20).slice(1),
    });
    expect(fs.readdirSync(outputDir)).toEqual([]);
  });

  test('reads at most 4 at a time and keeps the order given', async () => {
    mockMessages({ delayOf: (n) => (n % 4 === 1 ? 12 : 1) });

    const result = await run({ emailIds: ids(30), format });

    expect(mostAtOnce).toBe(AT_ONCE);
    expect(exported(result)).toEqual(ids(30).map((_, i) => i + 1));
  });

  test('past the 100-message limit, both kinds left out are explained', async () => {
    mockMessages({ failures: { 3: graphError(429) } });
    const partial = (await run({ emailIds: ids(120), format })).content[0].text;

    expect(partial).toContain('97 messages, from ID `m4` on, were not tried');
    expect(partial).toContain('| Total | 100 |');
    expect(partial).not.toContain('Exported the first 100');
    expect(partial).toContain('first 100 of 120 requested messages');
    expect(partial).toContain('remaining 20 IDs');

    mockMessages({ failures: { 1: graphError(429) } });
    const none = (await run({ emailIds: ids(120), format })).content[0].text;

    expect(none).toContain('99 messages, from ID `m2` on, were not tried');
    expect(none).not.toContain('Only the first');
    expect(none).toContain('remaining 20 IDs');
  });
});

test('a search that is stopped names its messages too', async () => {
  mockMessages({ failures: { 2: graphError(429) }, found: ids(3) });

  const result = await run({ searchQuery: { subject: 'x' }, format: 'json' });

  expect(result.content[0].text).toContain(
    '- 1 message (ID `m3`) was not tried after that failure.'
  );
  expect(result._meta.notTried).toEqual(['m3']);
});

test('a full disk stops it', async () => {
  mockMessages();
  const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  });

  const result = await run({ emailIds: ids(20), format: 'json' });
  spy.mockRestore();

  expect(result.isError).toBe(true);
  expect(result._meta).toMatchObject({ failed: 2, successful: 0 });
  expect(asked.length).toBeLessThan(20);
  expect(fs.readdirSync(outputDir)).toEqual([]);
});

describe('attachments', () => {
  const file = (name) => ({
    '@odata.type': '#microsoft.graph.fileAttachment',
    id: name,
    name,
    contentBytes: Buffer.from(name).toString('base64'),
  });

  test('two failed lists leave the messages exported and stop later lists', async () => {
    mockMessages({
      // m4 is still being read when the second outage arrives (#562).
      delayOf: (n) => (n === 4 ? 20 : 0),
      attachments: {
        1: [file('a.txt')],
        2: graphError(503, 'ServiceUnavailable'),
        3: graphError(503, 'ServiceUnavailable'),
        4: [file('d.txt')],
      },
    });

    const result = await run({
      emailIds: ids(5),
      format: 'json',
      includeAttachments: true,
    });

    expect(exported(result)).toEqual([1, 2, 3, 4, 5]);
    expect(result._meta).toMatchObject({
      successful: 5,
      failed: 0,
      attachmentsSaved: 1,
      attachmentsNotTried: ['m4'],
      attachmentErrors: [
        { emailId: 'm2', error: '503 ServiceUnavailable' },
        { emailId: 'm3', error: '503 ServiceUnavailable' },
      ],
    });
  });

  test('of a message past the stop are not left on disk', async () => {
    mockMessages({
      failures: { 2: graphError(401) },
      delayOf: (n) => (n === 2 ? 30 : 0),
      attachments: { 1: [file('a.txt')], 3: [file('c.txt')] },
    });

    const result = await run({
      emailIds: ids(3),
      format: 'json',
      includeAttachments: true,
    });

    expect(result._meta).toMatchObject({ successful: 1, notTried: ['m3'] });
    expect(fs.readdirSync(outputDir)).toHaveLength(2);
    expect(fs.readdirSync(outputDir).join()).not.toContain('c.txt');
  });
});
