/**
 * A failed first write leaves no empty folder behind (#451): the folders this
 * call created are removed again, and never one that was there before.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { handleDownloadAttachment } = require('../../email/attachments');
const {
  handleExportEmail,
  handleBatchExportEmails,
} = require('../../email/export');
const { handleExportConversation } = require('../../email/conversations');
const { ensureOutputDir } = require('../../utils/safe-write');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const EMAIL = {
  id: 'm1',
  subject: 'Hello',
  from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
  receivedDateTime: '2026-09-30T00:00:00Z',
  body: { contentType: 'text', content: 'hi' },
  hasAttachments: false,
};
const batch = (extra) => (outputDir) =>
  handleBatchExportEmails({ emailIds: ['m1', 'm2'], outputDir, ...extra });
const thread = (format) => (outputDir) =>
  handleExportConversation({ conversationId: 'c1', format, outputDir });

const CALLS = [
  ['message', (outputDir) => handleExportEmail({ id: 'm1', outputDir })],
  [
    'message to a savePath file',
    (dir) => handleExportEmail({ id: 'm1', savePath: path.join(dir, 'x.md') }),
  ],
  ['messages', batch({})],
  ['messages csv', batch({ format: 'csv' })],
  ...['eml', 'mbox', 'markdown', 'json', 'html', 'csv'].map((format) => [
    `conversation ${format}`,
    thread(format),
  ]),
  [
    'attachment download',
    (outputDir) =>
      handleDownloadAttachment({
        messageId: 'm1',
        attachmentId: 'a1',
        outputDir,
      }),
  ],
];

let scratch;
let writeSpy;
const realWrite = fs.writeFileSync;

/** Fail the first `count` writes as a full disk does. */
function diskFull(count = Infinity) {
  let writes = 0;
  writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
    if (writes++ < count) {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), {
        code: 'ENOSPC',
        syscall: 'write',
      });
    }
    return realWrite(...args);
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
  callGraphAPI.mockImplementation((_token, _method, endpoint) => {
    if (endpoint.endsWith('/messages')) {
      return Promise.resolve({ value: [EMAIL] });
    }
    return Promise.resolve(
      endpoint.includes('/attachments/')
        ? {
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: 'a.pdf',
            contentBytes: 'cGRm',
          }
        : EMAIL
    );
  });
  callGraphAPIRaw.mockResolvedValue(Buffer.from('Subject: Hello\r\n\r\nhi'));
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-cleanup-'));
});

afterEach(() => {
  writeSpy?.mockRestore();
  console.error.mockRestore();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe.each(CALLS)('%s', (_label, run) => {
  test('removes every folder it created', async () => {
    diskFull();
    const result = await run(path.join(scratch, 'a', 'b', 'c'));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ENOSPC');
    expect(fs.readdirSync(scratch)).toEqual([]);
  });

  test('keeps folders that were there before, empty or not', async () => {
    const existing = path.join(scratch, 'was', 'here');
    fs.mkdirSync(existing, { recursive: true });

    diskFull();
    await run(existing);
    await run(path.join(existing, 'new'));

    expect(fs.readdirSync(existing)).toEqual([]);
  });
});

test('messages: a later message that can be written is kept', async () => {
  diskFull(1);
  const dir = path.join(scratch, 'new');
  const result = await batch({})(dir);

  expect(result._meta).toMatchObject({ successful: 1, failed: 1 });
  expect(fs.readdirSync(dir)).toHaveLength(1);
});

test('ensureOutputDir undoes the levels it made when a deeper one fails', () => {
  const realMkdir = fs.mkdirSync;
  const spy = jest.spyOn(fs, 'mkdirSync').mockImplementation((dir, options) => {
    if (dir.endsWith('deep')) {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    }
    return realMkdir(dir, options);
  });
  try {
    expect(() => ensureOutputDir(path.join(scratch, 'x', 'deep'))).toThrow(
      'ENOSPC'
    );
  } finally {
    spy.mockRestore();
  }
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test('ensureOutputDir returns the folders it created, outermost first', () => {
  const [a, b] = [path.join(scratch, 'a'), path.join(scratch, 'a', 'b')];
  expect(ensureOutputDir(b)).toEqual([a, b]);
  expect(ensureOutputDir(b)).toEqual([]);
});
