/**
 * Long non-ASCII names (#449): most filesystems limit a name to 255 bytes, so
 * a name capped at 200 characters failed with ENAMETOOLONG. Every name the
 * server chooses must fit, with its prefix, extension and `-N` suffix.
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
const { writeExplicitFile } = require('../../utils/safe-write');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

let outputDir;
let message;
let attachmentName;

const attachment = () => ({
  '@odata.type': '#microsoft.graph.fileAttachment',
  id: 'a1',
  name: attachmentName,
  contentType: 'application/pdf',
  contentBytes: Buffer.from('pdf').toString('base64'),
});

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-long-names-'));
  attachmentName = `${'報'.repeat(150)}.pdf`;
  message = {
    id: 'm1',
    subject: 'Hello',
    from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
    receivedDateTime: '2026-09-30T00:00:00Z',
    body: { contentType: 'text', content: 'hi' },
    hasAttachments: true,
  };
  callGraphAPI.mockImplementation((_t, _m, endpoint) => {
    if (/\/attachments\/[^/]+$/.test(endpoint)) {
      return Promise.resolve(attachment());
    }
    if (endpoint.endsWith('/attachments')) {
      return Promise.resolve({ value: [attachment()] });
    }
    if (endpoint.endsWith('/messages')) {
      return Promise.resolve({ value: [message] });
    }
    return Promise.resolve(message);
  });
  callGraphAPIRaw.mockResolvedValue(
    Buffer.from('Subject: Hello\r\n\r\nhi\r\n')
  );
});

afterEach(() => {
  console.error.mockRestore();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

/** Every name written below outputDir, checked to be whole and short enough. */
function writtenNames() {
  const names = fs.readdirSync(outputDir, { recursive: true });
  for (const name of names.map((n) => path.basename(n))) {
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(240);
    expect(name).not.toContain('\ufffd'); // a surrogate pair cut in half
  }
  return names;
}

const download = () =>
  handleDownloadAttachment({ messageId: 'm1', attachmentId: 'a1', outputDir });

test.each([85, 90, 150, 1000])(
  'downloads an attachment with %i CJK characters in its name, twice',
  async (count) => {
    attachmentName = `${'報'.repeat(count)}.pdf`;
    expect((await download()).isError).toBeUndefined();
    expect((await download()).isError).toBeUndefined();

    const names = writtenNames();
    expect(names).toHaveLength(2);
    expect(names.every((n) => /^報+(-1)?\.pdf$/.test(n))).toBe(true);
  }
);

test('a name that is only an extension, or mostly one, is still saved', async () => {
  for (const name of [`.${'報'.repeat(150)}`, `v1.${'報'.repeat(150)}`]) {
    attachmentName = name;
    expect((await download()).isError).toBeUndefined();
  }
  expect(writtenNames()).toHaveLength(2);
});

test.each([
  ['message', () => handleExportEmail({ id: 'm1', outputDir })],
  [
    'messages',
    () =>
      handleBatchExportEmails({
        emailIds: ['m1'],
        outputDir,
        includeAttachments: true,
      }),
  ],
])('target=%s saves an attachment with a long name', async (_t, run) => {
  const result = await run();

  expect(result.content[0].text).not.toContain('ENAMETOOLONG');
  expect(result._meta.attachmentsSaved).toBe(1);
  expect(writtenNames().filter((n) => n.endsWith('.pdf'))).toHaveLength(1);
});

describe('subjects and sender names are cut between whole characters', () => {
  beforeEach(() => {
    // An odd offset puts the 50- and 20-unit limits inside a surrogate pair.
    message.subject = `a${'😀'.repeat(60)}`;
    message.from.emailAddress.name = `b${'😀'.repeat(60)}`;
    message.hasAttachments = false;
  });

  test.each([
    ['message', () => handleExportEmail({ id: 'm1', outputDir })],
    [
      'messages',
      () => handleBatchExportEmails({ emailIds: ['m1'], outputDir }),
    ],
    ...['markdown', 'eml'].map((format) => [
      `conversation ${format}`,
      () =>
        handleExportConversation({ conversationId: 'c1', format, outputDir }),
    ]),
  ])('target=%s', async (_t, run) => {
    const result = await run();

    expect(result.isError).toBeUndefined();
    expect(writtenNames().length).toBeGreaterThan(0);
    const reported = result._meta.files || [
      result._meta.filePath || result._meta.manifest[0].filePath,
    ];
    for (const file of reported) {
      expect(fs.readdirSync(path.dirname(file))).toContain(path.basename(file));
    }
  });
});

test('replacing a file with a name near the limit works', () => {
  const file = path.join(outputDir, `${'a'.repeat(251)}.pdf`);
  fs.writeFileSync(file, 'old');

  writeExplicitFile(file, 'new', { overwrite: true });

  expect(fs.readFileSync(file, 'utf8')).toBe('new');
  expect(fs.readdirSync(outputDir)).toHaveLength(1);
});
