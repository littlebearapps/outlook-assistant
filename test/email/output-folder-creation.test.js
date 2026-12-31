/**
 * When exports and downloads create their folder (#451): only once there is
 * something to write, never for a call that is refused or finds nothing, and
 * an output folder that is really a file is refused before sign-in.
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

let scratchDir;
let outputDir; // doesn't exist yet
let parentDir; // nor does its parent

const notFound = () =>
  Object.assign(new Error('API call failed with status 404: {}'), {
    status: 404,
    graphCode: 'ErrorItemNotFound',
  });

/** Every way to write into a caller-given folder. */
const CALLS = [
  ['message', (dir) => handleExportEmail({ id: 'm1', outputDir: dir })],
  [
    'message savePath/',
    (dir) => handleExportEmail({ id: 'm1', savePath: `${dir}/` }),
  ],
  [
    'messages by ID',
    (dir) => handleBatchExportEmails({ emailIds: ['m1'], outputDir: dir }),
  ],
  [
    'messages csv',
    (dir) =>
      handleBatchExportEmails({
        emailIds: ['m1'],
        format: 'csv',
        outputDir: dir,
      }),
  ],
  [
    'messages by search',
    (dir) => handleBatchExportEmails({ query: 'x', outputDir: dir }),
  ],
  ...['markdown', 'eml', 'mbox'].map((format) => [
    `conversation ${format}`,
    (dir) =>
      handleExportConversation({
        conversationId: 'c1',
        format,
        outputDir: dir,
      }),
  ]),
  [
    'attachment download',
    (dir) =>
      handleDownloadAttachment({
        messageId: 'm1',
        attachmentId: 'a1',
        outputDir: dir,
      }),
  ],
];

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  jest.resetAllMocks();
  mockSinglePage();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
  callGraphAPI.mockResolvedValue({});
  callGraphAPIRaw.mockRejectedValue(
    new Error('MIME export failed with status 404: {}')
  );
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-out-folder-'));
  parentDir = path.join(scratchDir, 'a');
  outputDir = path.join(parentDir, 'b');
});

afterEach(() => {
  console.error.mockRestore();
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

describe.each(CALLS)('%s', (label, run) => {
  test('creates nothing when signed out', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await run(outputDir);

    expect(result.isError).toBe(true);
    expect(fs.existsSync(parentDir)).toBe(false);
  });

  test('creates nothing when Graph finds nothing', async () => {
    callGraphAPI.mockRejectedValue(notFound());

    const result = await run(outputDir);

    expect(result.isError).toBe(true);
    expect(fs.existsSync(parentDir)).toBe(false);
  });

  test('refuses a folder that is a file, before signing in', async () => {
    const file = path.join(scratchDir, 'report.md');
    fs.writeFileSync(file, 'keep me');

    const result = await run(file);
    const text = result.content[0].text;

    expect(result.isError).toBe(true);
    expect(text).toContain(file);
    expect(text).toContain('is not a folder');
    expect(text).toContain('Next step:');
    expect(text).not.toMatch(/EEXIST|mkdir/);
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('keep me');
  });

  test('refuses a folder below a file, before signing in', async () => {
    const file = path.join(scratchDir, 'report.md');
    fs.writeFileSync(file, 'keep me');

    const result = await run(path.join(file, 'sub'));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Next step:');
    expect(ensureAuthenticated).not.toHaveBeenCalled();
  });
});

test('messages: an empty search creates nothing', async () => {
  callGraphAPI.mockResolvedValue({ value: [] });

  const result = await handleBatchExportEmails({ query: 'x', outputDir });

  expect(result.content[0].text).toContain('nothing was exported');
  expect(fs.existsSync(parentDir)).toBe(false);
});

test('messages: no IDs and no search is refused before signing in', async () => {
  const result = await handleBatchExportEmails({ outputDir });

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('Provide emailIds or searchQuery');
  expect(ensureAuthenticated).not.toHaveBeenCalled();
  expect(fs.existsSync(parentDir)).toBe(false);
});

test.each(['eml', 'mbox'])(
  'conversation %s: nothing is created when no message can be downloaded',
  async (format) => {
    callGraphAPI.mockResolvedValue({
      value: [{ id: 'm1', receivedDateTime: '2026-09-30T00:00:00Z' }],
    });

    const result = await handleExportConversation({
      conversationId: 'c1',
      format,
      outputDir,
    });

    expect(result.isError).toBe(true);
    expect(fs.existsSync(parentDir)).toBe(false);
  }
);

test('a file that takes the folder name later gives the same refusal', () => {
  const file = path.join(scratchDir, 'late');
  fs.writeFileSync(file, 'x');

  for (const dir of [file, path.join(file, 'sub')]) {
    expect(() => ensureOutputDir(dir)).toThrow(
      expect.objectContaining({
        name: 'OutputPathError',
        message: expect.stringContaining('is not a folder'),
        nextStep: expect.any(String),
      })
    );
  }
});

const itPermissions =
  process.platform === 'win32' || process.getuid() === 0 ? test.skip : test;

itPermissions('messages: a read-only place is named by code only', async () => {
  callGraphAPI.mockResolvedValue({ id: 'm1', subject: 's' });
  const locked = path.join(scratchDir, 'locked');
  fs.mkdirSync(locked, { mode: 0o500 });

  const result = await handleBatchExportEmails({
    emailIds: ['m1'],
    outputDir: path.join(locked, 'out'),
  });

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('EACCES');
  expect(result.content[0].text).toContain('writable');
});
