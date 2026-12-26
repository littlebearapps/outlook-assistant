/**
 * One message exports to the same file whether it is exported alone or in a
 * batch (#485): batch Markdown used to leave out most of the headers.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  handleExportEmail,
  handleBatchExportEmails,
} = require('../../email/export');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

let outputDir;

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
  callGraphAPI.mockResolvedValue({
    id: 'm1',
    subject: 'Hello',
    from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
    receivedDateTime: '2026-09-30T00:00:00Z',
    body: { contentType: 'text', content: 'hi' },
    hasAttachments: false,
    internetMessageHeaders: [
      { name: 'Message-ID', value: '<1@example.com>' },
      { name: 'List-Unsubscribe', value: '<https://example.com/u>' },
      { name: 'X-Custom', value: 'kept' },
    ],
  });
  callGraphAPIRaw.mockResolvedValue(
    Buffer.from('Subject: Hello\r\n\r\nhi\r\n')
  );
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-same-content-'));
});

afterEach(() => {
  console.error.mockRestore();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

test.each(['markdown', 'json', 'eml'])('%s', async (format) => {
  const single = await handleExportEmail({ id: 'm1', format, outputDir });
  const singleRequests = callGraphAPI.mock.calls.length;
  const batch = await handleBatchExportEmails({
    emailIds: ['m1'],
    format,
    outputDir,
  });

  const alone = fs.readFileSync(single._meta.filePath, 'utf8');
  const batched = fs.readFileSync(batch._meta.manifest[0].filePath, 'utf8');
  expect(batched).toBe(alone);
  // The headers come with the message: no extra request for them.
  expect(callGraphAPI.mock.calls).toHaveLength(singleRequests * 2);
  if (format === 'markdown') {
    for (const name of ['Message-ID', 'List-Unsubscribe', 'X-Custom']) {
      expect(batched).toContain(`\n- \`${name}\`: `);
    }
  }
});
