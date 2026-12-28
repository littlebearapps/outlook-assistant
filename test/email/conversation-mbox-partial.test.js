/**
 * A conversation mbox export that can't download every message (#510): one
 * deleted message used to fail the whole export. It now keeps the rest and
 * names what is missing, by the same rules as an eml export (#448).
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { handleExportConversation } = require('../../email/conversations');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const MBOX = '2026-09-01_Hello_conversation.mbox';
const BODY = 'SECRET RESPONSE BODY';

let outputDir;

const mimeError = (status, code) =>
  status === 401
    ? new Error('UNAUTHORIZED')
    : new Error(
        `MIME export failed with status ${status}: {"error":{"code":"${code}","message":"${BODY}"}}`
      );
const notFound = () => mimeError(404, 'ErrorItemNotFound');
const outage = () => mimeError(503, 'ServiceUnavailable');

/** A thread of `count` messages; `failures` maps message numbers to errors. */
function mockThread(count, failures = {}, attachments = []) {
  callGraphAPI.mockImplementation((_token, _method, endpoint) =>
    Promise.resolve({
      value: endpoint.endsWith('/attachments')
        ? [
            {
              '@odata.type': '#microsoft.graph.fileAttachment',
              id: 'a',
              name: 'a.txt',
              contentBytes: 'YQ==',
            },
          ]
        : Array.from({ length: count }, (_, i) => ({
            id: `m${i + 1}`,
            subject: 'Hello',
            from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
            receivedDateTime: `2026-09-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
            hasAttachments: attachments.includes(i + 1),
          })),
    })
  );
  callGraphAPIRaw.mockImplementation((_token, id) => {
    const error = failures[Number(id.slice(1))];
    return error
      ? Promise.reject(error)
      : Promise.resolve(Buffer.from(`Subject: ${id}`));
  });
}

const run = (args = {}) =>
  handleExportConversation({
    conversationId: 'c1',
    format: 'mbox',
    outputDir,
    ...args,
  });

/** The subjects in the file written, in order. */
const exported = () =>
  fs
    .readFileSync(path.join(outputDir, MBOX), 'utf8')
    .match(/^Subject: .*$/gm)
    .map((line) => line.slice('Subject: '.length));

const attachmentRequests = () =>
  callGraphAPI.mock.calls
    .map(([, , endpoint]) => endpoint)
    .filter((endpoint) => endpoint.endsWith('/attachments'));

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-mbox-partial-'));
});

afterEach(() => {
  console.error.mockRestore();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

test('a deleted message is named and the rest are still exported', async () => {
  mockThread(4, { 2: notFound() });

  const result = await run();
  const text = result.content[0].text;

  expect(result.isError).toBeUndefined();
  expect(exported()).toEqual(['m1', 'm3', 'm4']);
  expect(text).toContain('# Conversation Partly Exported');
  expect(text).toContain('**Messages**: 3 of 4 exported');
  expect(text).toContain(`**Output Directory**: \`${outputDir}\`\n`);
  expect(text).toContain('## Not Exported (1)');
  expect(text).toContain('- Message 2 (ID `m2`): 404 ErrorItemNotFound');
  expect(text).toMatch(/Next step: .*search-emails/);
  // One file, not a folder of them.
  expect(text).toContain('Exporting the conversation again writes a new file.');
  expect(text).not.toContain('new folder');
  expect(text).not.toContain(BODY);
  expect(result._meta).toMatchObject({
    messageCount: 4,
    successful: 3,
    failed: 1,
    files: [path.join(outputDir, MBOX)],
    bytes: fs.statSync(path.join(outputDir, MBOX)).size,
    failures: [{ emailId: 'm2', error: '404 ErrorItemNotFound' }],
  });
  expect(result._meta).not.toHaveProperty('folder');
  expect(result._meta).not.toHaveProperty('notTried');
});

test.each([
  ['a rejected sign-in', { 3: mimeError(401) }, 'Sign in with the `auth` tool'],
  ['a throttle', { 3: mimeError(429, 'TooManyRequests') }, 'wait a minute'],
  ['an outage', { 3: outage(), 4: outage() }, 'wait a minute'],
])('%s stops it early', async (_label, failures, step) => {
  mockThread(12, failures);
  const failed = Object.keys(failures).length;

  const result = await run();
  const text = result.content[0].text;

  expect(exported()).toEqual(['m1', 'm2']);
  expect(result.isError).toBeUndefined();
  expect(text).toContain('**Messages**: 2 of 12 exported');
  expect(text).toContain(`Messages ${3 + failed} to 12 were not tried`);
  expect(text).toContain(step);
  expect(result._meta).toMatchObject({ successful: 2, failed });
  expect(result._meta.notTried).toHaveLength(10 - failed);
  expect(callGraphAPIRaw.mock.calls.length).toBeLessThan(12);
});

test('when no message can be downloaded it is an error, with no file', async () => {
  mockThread(3, { 1: notFound(), 2: notFound(), 3: outage() });

  const result = await run({ outputDir: path.join(outputDir, 'new') });
  const text = result.content[0].text;

  expect(result.isError).toBe(true);
  expect(text).toContain(
    "Couldn't export any of the conversation's 3 messages; no file was written"
  );
  expect(text).toContain('- Message 1 (ID `m1`): 404 ErrorItemNotFound');
  expect(text).not.toContain(BODY);
  expect(fs.readdirSync(outputDir)).toEqual([]);
});

test('a file that cannot be written is an error, with nothing left behind', async () => {
  mockThread(3, { 2: notFound() });
  const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  });

  const result = await run();
  spy.mockRestore();

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('ENOSPC');
  expect(fs.readdirSync(outputDir)).toEqual([]);
});

test('a complete export says nothing is missing', async () => {
  mockThread(2);

  const result = await run();
  const text = result.content[0].text;

  expect(exported()).toEqual(['m1', 'm2']);
  expect(text).toContain('**Messages**: 2\n');
  expect(text).not.toMatch(/Partly|Not Exported|Next step/);
  expect(result._meta).toMatchObject({ successful: 2, failed: 0 });
});

describe('attachments', () => {
  test('of a message that is missing are not requested', async () => {
    mockThread(3, { 2: notFound() }, [1, 2, 3]);

    const result = await run({ includeAttachments: true });

    expect(attachmentRequests()).toEqual([
      'me/messages/m1/attachments',
      'me/messages/m3/attachments',
    ]);
    expect(result._meta.attachmentsFolder).toBe(
      path.join(outputDir, `${path.parse(MBOX).name}_attachments`)
    );
  });

  test('are not requested once the downloads were stopped', async () => {
    mockThread(3, { 2: mimeError(429, 'TooManyRequests') }, [1, 2, 3]);

    const result = await run({ includeAttachments: true });

    expect(attachmentRequests()).toEqual([]);
    expect(result._meta.attachmentsNotTried).toEqual(['m1']);
  });

  test('are said to be inside only if an exported message has any', async () => {
    const inside = 'Attachments are inside the .mbox file.';
    mockThread(2, { 2: notFound() }, [2]);
    expect((await run()).content[0].text).not.toContain(inside);
    mockThread(2, { 2: notFound() }, [1]);
    expect((await run()).content[0].text).toContain(inside);
  });
});
