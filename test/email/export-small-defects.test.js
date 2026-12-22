/**
 * Small defects in exports and downloads (#491): empty files, a full disk,
 * complete header values in Markdown files, and control characters in names.
 * The fifth, a throttled raw download, is in raw-mime-bytes.test.js, where
 * the real client runs.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  handleDownloadAttachment,
  handleGetAttachmentContent,
} = require('../../email/attachments');
const {
  handleExportEmail,
  handleBatchExportEmails,
} = require('../../email/export');
const { handleExportConversation } = require('../../email/conversations');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const EMAIL = {
  id: 'm1',
  subject: 'Hello',
  from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
  receivedDateTime: '2026-09-30T00:00:00Z',
  body: { contentType: 'text', content: 'hi' },
  hasAttachments: true,
};
const EMPTY = {
  '@odata.type': '#microsoft.graph.fileAttachment',
  id: 'a1',
  name: 'empty.txt',
  contentType: 'text/plain',
  size: 0,
  contentBytes: '',
};

let outputDir;

function mockGraph({ email = {}, attachment = EMPTY } = {}) {
  const message = { ...EMAIL, ...email };
  callGraphAPI.mockImplementation((_token, _method, endpoint) => {
    if (endpoint.endsWith('/attachments')) {
      return Promise.resolve({ value: [attachment] });
    }
    if (endpoint.includes('/attachments/')) return Promise.resolve(attachment);
    if (endpoint.endsWith('/messages')) {
      return Promise.resolve({ value: [message] });
    }
    return Promise.resolve(message);
  });
  callGraphAPIRaw.mockResolvedValue(Buffer.from('Subject: Hello\r\n\r\nhi'));
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-small-'));
  mockGraph();
});

afterEach(() => {
  console.error.mockRestore();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

const IDS = { messageId: 'm1', attachmentId: 'a1' };
const EXPORTS = [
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
  [
    'conversation',
    () => handleExportConversation({ conversationId: 'c1', outputDir }),
  ],
];
const filesBelow = () =>
  fs
    .readdirSync(outputDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);

describe('an empty file is a file', () => {
  test.each(EXPORTS)('%s: it is saved', async (_label, run) => {
    // Graph may leave the content out rather than send ''.
    for (const attachment of [EMPTY, { ...EMPTY, contentBytes: null }]) {
      mockGraph({ attachment });
      const result = await run();
      expect(result.content[0].text).not.toContain("aren't files");
    }
    const saved = filesBelow().filter((name) => name.includes('empty'));
    expect(saved).toHaveLength(2);
  });

  test.each(EXPORTS)(
    '%s: one whose content is missing is a failure, not "not a file"',
    async (_label, run) => {
      mockGraph({ attachment: { ...EMPTY, size: 900, contentBytes: null } });
      const { text } = (await run()).content[0];

      expect(text).not.toContain("aren't files");
      expect(text).toContain('Microsoft Graph sent no content');
      expect(filesBelow().join()).not.toContain('empty');
    }
  );

  test('download writes it', async () => {
    const result = await handleDownloadAttachment({ ...IDS, outputDir });

    expect(result.isError).toBeUndefined();
    expect(fs.readFileSync(path.join(outputDir, 'empty.txt'))).toHaveLength(0);
  });

  test('view says it is empty, not binary', async () => {
    const { text } = (await handleGetAttachmentContent(IDS)).content[0];

    expect(text).not.toContain('binary');
    expect(text).toContain('This file is empty.');
  });
});

describe('a disk that cannot take the file', () => {
  const failWrites = (code) =>
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      // As Node reports it: a failed write names no path.
      throw Object.assign(new Error(`${code}: no luck, write`), {
        code,
        syscall: 'write',
      });
    });

  test.each([
    ...EXPORTS,
    ['download', () => handleDownloadAttachment({ ...IDS, outputDir })],
  ])('%s: the next step is about the disk', async (_label, run) => {
    for (const [code, step] of [
      ['ENOSPC', /Free some space/],
      ['EDQUOT', /Free some space/],
      ['EIO', /The disk reported an error/],
    ]) {
      const spy = failWrites(code);
      const result = await run();
      spy.mockRestore();

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(code);
      expect(result.content[0].text).toMatch(step);
      expect(result.content[0].text).not.toMatch(/throttl|outage/i);
    }
  });
});

describe('headers in a Markdown file', () => {
  const LONG = `v=1; a=rsa-sha256; b=${'x'.repeat(500)}`;
  const headers = (value) => ({
    email: {
      hasAttachments: false,
      internetMessageHeaders: [
        { name: 'DKIM-Signature', value },
        { name: 'X-Last', value: 'end' },
      ],
    },
  });
  const exportedText = async (run) => {
    await run();
    return fs.readFileSync(path.join(outputDir, filesBelow()[0]), 'utf8');
  };

  test.each(EXPORTS.slice(0, 2))(
    '%s: values are complete',
    async (_label, run) => {
      mockGraph(headers(LONG));
      expect(await exportedText(run)).toContain(
        `| DKIM-Signature | \`${LONG}\` |\n| X-Last | \`end\` |`
      );
    }
  );

  test('a value cannot break the table', async () => {
    mockGraph(headers('a | b\r\n\t`c` | d'));
    expect(await exportedText(EXPORTS[0][1])).toContain(
      '| DKIM-Signature | ``a \\| b `c` \\| d`` |\n| X-Last | `end` |'
    );
  });
});

describe('control characters in a subject or sender name', () => {
  test.each(['eml', 'mbox', 'markdown', 'json', 'html', 'csv'])(
    'conversation %s: left out of the file names',
    async (format) => {
      mockGraph({
        email: {
          subject: 'He\x00l\x1b[31mlo\x7f\tyou',
          from: { emailAddress: { name: 'S\x00a\x07m', address: 's@x.com' } },
          hasAttachments: false,
        },
      });

      const result = await handleExportConversation({
        conversationId: 'c1',
        format,
        outputDir,
      });

      expect(result.isError).toBeUndefined();
      expect(fs.readdirSync(outputDir)[0]).toMatch(
        /^2026-09-30_Hel\[31mlo-you_conversation/
      );
      if (format === 'eml') {
        expect(filesBelow()).toEqual(['1_2026-09-30_Sam.eml']);
      }
    }
  );
});
