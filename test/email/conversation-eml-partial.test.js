/**
 * A conversation eml export that fails part-way (#448): the files already
 * written are kept and reported with their folder, and the result says which
 * messages are missing and why. One bad message doesn't stop the rest; a
 * throttle, a rejected sign-in or an outage does.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { handleExportConversation } = require('../../email/conversations');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const BASE = '2026-09-01_Hello_conversation';
const BODY = 'SECRET RESPONSE BODY';

let outputDir;

/** A MIME failure as utils/graph-api.js throws it: no status property. */
const mimeError = (status, code) =>
  status === 401
    ? new Error('UNAUTHORIZED')
    : new Error(
        `MIME export failed with status ${status}: {"error":{"code":"${code}","message":"${BODY}"}}`
      );

const networkError = () =>
  Object.assign(new Error('Network error during MIME export: reset'), {
    code: 'ECONNRESET',
  });

/** A thread of `count` messages; `failures` maps message numbers to errors. */
function mockThread(count, failures = {}) {
  callGraphAPI.mockResolvedValue({
    value: Array.from({ length: count }, (_, i) => ({
      id: `m${i + 1}`,
      subject: 'Hello',
      from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
      receivedDateTime: `2026-09-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
    })),
  });
  callGraphAPIRaw.mockImplementation((_token, id) => {
    const error = failures[Number(id.slice(1))];
    return error
      ? Promise.reject(error)
      : Promise.resolve(Buffer.from('Subject: Hello'));
  });
}

const run = () =>
  handleExportConversation({ conversationId: 'c1', format: 'eml', outputDir });

const triedIds = () => callGraphAPIRaw.mock.calls.map(([, id]) => id);

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-eml-partial-'));
});

afterEach(() => {
  console.error.mockRestore();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

test('a deleted message is reported and the rest are still exported', async () => {
  mockThread(4, { 2: mimeError(404, 'ErrorItemNotFound') });

  const result = await run();
  const text = result.content[0].text;
  const folder = path.join(outputDir, BASE);

  // A partial result, like a batch export's: not an error.
  expect(result.isError).toBeUndefined();
  expect(fs.readdirSync(folder).sort()).toEqual([
    '1_2026-09-01_Sam.eml',
    '3_2026-09-03_Sam.eml',
    '4_2026-09-04_Sam.eml',
  ]);
  expect(text).toContain('# Conversation Partly Exported');
  expect(text).toContain('**Messages**: 3 of 4 exported');
  expect(text).toContain(folder);
  expect(text).toContain('4_2026-09-04_Sam.eml');
  expect(text).toContain('- Message 2 (ID `m2`): 404 ErrorItemNotFound');
  expect(text).not.toContain('not tried');
  expect(text).toMatch(/Next step: .*search-emails/);
  expect(text).not.toContain(BODY);
  expect(result._meta).toMatchObject({
    messageCount: 4,
    successful: 3,
    failed: 1,
    folder,
    failures: [{ emailId: 'm2', error: '404 ErrorItemNotFound' }],
  });
  expect(result._meta.files).toHaveLength(3);
});

test.each([
  ['a throttle', mimeError(429, 'TooManyRequests'), 'wait a minute'],
  ['a rejected sign-in', mimeError(401), 'Sign in with the `auth` tool'],
])('%s stops the export at once', async (_label, error, step) => {
  mockThread(6, { 3: error });

  const result = await run();
  const text = result.content[0].text;

  // Some of the next ones were already on their way (#264), never all.
  expect(triedIds().length).toBeLessThan(6);
  expect(result.isError).toBeUndefined();
  expect(text).toContain('**Messages**: 2 of 6 exported');
  expect(text).toContain('Messages 4 to 6 were not tried');
  expect(text).toContain(step);
  expect(result._meta).toMatchObject({
    successful: 2,
    failed: 1,
    notTried: ['m4', 'm5', 'm6'],
  });
});

test.each([
  ['server errors', () => mimeError(503, 'ServiceUnavailable')],
  ['refusals', () => mimeError(403, 'ErrorAccessDenied')],
  ['network failures', networkError],
])('two %s in a row stop the export', async (_label, error) => {
  mockThread(5, { 2: error(), 3: error() });

  const result = await run();

  expect(triedIds().length).toBeLessThan(5);
  expect(result._meta).toMatchObject({
    successful: 1,
    failed: 2,
    notTried: ['m4', 'm5'],
  });
});

test('server errors that are not in a row do not stop it', async () => {
  const error = () => mimeError(503, 'ServiceUnavailable');
  mockThread(5, { 1: error(), 3: error(), 5: error() });

  const result = await run();

  expect(triedIds()).toHaveLength(5);
  expect(result._meta).toMatchObject({ successful: 2, failed: 3 });
  expect(result._meta.notTried).toBeUndefined();
});

test('one message left untried reads naturally', async () => {
  mockThread(3, { 2: mimeError(429, 'TooManyRequests') });

  const text = (await run()).content[0].text;

  expect(text).toContain('Message 3 was not tried');
});

test('when no message can be exported it is an error, with no folder', async () => {
  mockThread(3, {
    1: mimeError(404, 'ErrorItemNotFound'),
    2: mimeError(404, 'ErrorItemNotFound'),
    3: mimeError(429, 'TooManyRequests'),
  });

  const result = await run();
  const text = result.content[0].text;

  expect(result.isError).toBe(true);
  expect(text).toContain('no file was written');
  expect(text).toContain('- Message 1 (ID `m1`): 404 ErrorItemNotFound');
  expect(text).toContain('Next steps:');
  expect(text).not.toContain(BODY);
  expect(fs.readdirSync(outputDir)).toEqual([]);
});

test('an outage on the first messages says the rest were not tried', async () => {
  mockThread(4, {
    1: mimeError(503, 'ServiceUnavailable'),
    2: mimeError(503, 'ServiceUnavailable'),
  });

  const result = await run();

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('Messages 3 to 4 were not tried');
});

test('a long list of failures is capped', async () => {
  const failures = {};
  for (let i = 2; i <= 15; i++) {
    failures[i] = mimeError(404, 'ErrorItemNotFound');
  }
  mockThread(15, failures);

  const text = (await run()).content[0].text;

  expect(text).toContain('- Message 11 (ID');
  expect(text).not.toContain('- Message 12 (ID');
  expect(text).toContain('... and 4 more');
});

test('a write failure keeps and reports the earlier files', async () => {
  mockThread(4);
  const realWrite = fs.writeFileSync;
  let writes = 0;
  const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
    if (++writes > 1) {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), {
        code: 'ENOSPC',
      });
    }
    return realWrite(...args);
  });

  const result = await run();
  spy.mockRestore();

  expect(result._meta).toMatchObject({
    successful: 1,
    failed: 2,
    notTried: ['m4'],
  });
  expect(result.content[0].text).toContain('- Message 2 (ID `m2`): ENOSPC');
  expect(fs.readdirSync(path.join(outputDir, BASE))).toHaveLength(1);
});

test('when every write fails no empty folder is left', async () => {
  mockThread(3);
  const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  });

  const result = await run();
  spy.mockRestore();

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('ENOSPC');
  expect(fs.readdirSync(outputDir)).toEqual([]);
});

test('a complete export names its folder and says nothing is missing', async () => {
  mockThread(2);

  const result = await run();
  const text = result.content[0].text;

  expect(text).toContain('# Conversation Exported');
  expect(text).toContain('**Messages**: 2\n');
  expect(text).toContain(
    `**Output Directory**: \`${path.join(outputDir, BASE)}\``
  );
  expect(text).not.toMatch(/Not Exported|Next step/);
  expect(result._meta).toMatchObject({ successful: 2, failed: 0 });
});
