/**
 * Email handlers report a failed Graph call by status and code, with a next
 * step, and never show the response body (#408).
 */
const handleMarkAsRead = require('../../email/mark-as-read');
const { handleGetEmailHeaders } = require('../../email/headers');
const { handleGetMimeContent } = require('../../email/mime');
const { handleGetMailTips } = require('../../email/mail-tips');
const {
  handleListConversations,
  handleGetConversation,
  handleExportConversation,
} = require('../../email/conversations');
const {
  handleDownloadAttachment,
  handleGetAttachmentContent,
} = require('../../email/attachments');
const {
  handleExportEmail,
  handleBatchExportEmails,
} = require('../../email/export');
const { handleSearchEmails } = require('../../email/search');
const {
  callGraphAPI,
  callGraphAPIPaginated,
  callGraphAPIRaw,
} = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const BODY = 'secret body text';

function graphError(status, code) {
  return Object.assign(
    new Error(
      `API call failed with status ${status}: {"error":{"code":"${code}","message":"${BODY}"}}`
    ),
    { status, graphCode: code }
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  const fail = () => Promise.reject(graphError(500, 'InternalServerError'));
  callGraphAPI.mockImplementation(fail);
  callGraphAPIPaginated.mockImplementation(fail);
  callGraphAPIRaw.mockImplementation(fail);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const os = require('os');

test.each([
  [
    'update-email mark read',
    () => handleMarkAsRead({ id: 'm1' }),
    'Failed to mark email as read',
  ],
  [
    'headers',
    () => handleGetEmailHeaders({ id: 'm1' }),
    'Failed to get email headers',
  ],
  [
    'MIME',
    () => handleGetMimeContent({ id: 'm1' }),
    'Failed to get MIME content',
  ],
  [
    'mail tips',
    () => handleGetMailTips({ recipients: ['a@example.com'] }),
    'Error getting mail tips',
  ],
  [
    'list conversations',
    () => handleListConversations({}),
    'Error listing conversations',
  ],
  [
    'get conversation',
    () => handleGetConversation({ conversationId: 'c1' }),
    'Error getting conversation',
  ],
  [
    'export conversation',
    () =>
      handleExportConversation({
        conversationId: 'c1',
        outputDir: os.tmpdir(),
      }),
    'Error exporting conversation',
  ],
  [
    'download attachment',
    () => handleDownloadAttachment({ messageId: 'm1', attachmentId: 'a1' }),
    'Error downloading attachment',
  ],
  [
    'attachment content',
    () => handleGetAttachmentContent({ messageId: 'm1', attachmentId: 'a1' }),
    'Error getting attachment content',
  ],
  [
    'export one message',
    () => handleExportEmail({ id: 'm1', format: 'json' }),
    'Export failed',
  ],
  [
    'search',
    () => handleSearchEmails({ query: 'hello', folder: 'Projects' }),
    null,
  ],
])('%s: status and code, a next step, no body', async (_label, run, lead) => {
  const result = await run();
  const text = result.content[0].text;

  expect(result.isError).toBe(true);
  if (lead) expect(text).toContain(`${lead} (500 InternalServerError).`);
  expect(text).toContain('Next step:');
  expect(text).not.toContain(BODY);
  expect(text).not.toContain('API call failed');
});

test('mark-as-read: a 401 is read from the status, not the message text', async () => {
  callGraphAPI.mockRejectedValue(
    Object.assign(new Error('Token rejected'), { status: 401 })
  );

  const result = await handleMarkAsRead({ id: 'm1' });

  expect(result.content[0].text).toMatch(/^Authentication required\./);
});

test('mark-as-read: "UNAUTHORIZED" in a body is not a 401', async () => {
  callGraphAPI.mockRejectedValue(graphError(400, 'UNAUTHORIZED_LOOKING'));

  const result = await handleMarkAsRead({ id: 'm1' });

  expect(result.content[0].text).not.toMatch(/^Authentication required/);
  expect(result.content[0].text).toContain('search-emails');
});

test('a MIME export failure without status properties is still labelled', async () => {
  callGraphAPIRaw.mockRejectedValue(
    new Error(`MIME export failed with status 503: <html>${BODY}</html>`)
  );

  const result = await handleGetMimeContent({ id: 'm1' });

  expect(result.content[0].text).toContain(
    'Failed to get MIME content (503 ServiceUnavailable).'
  );
  expect(result.content[0].text).not.toContain(BODY);
});

test('batch export lists each failed message by status and code only', async () => {
  const result = await handleBatchExportEmails({
    emailIds: ['m1', 'm2'],
    format: 'json',
    outputDir: os.tmpdir(),
  });
  const text = result.content[0].text;

  expect(text).toContain('- ID `m1`: 500 InternalServerError');
  expect(JSON.stringify(result)).not.toContain(BODY);
});

test('a file-write failure shows the errno code, not the local path', async () => {
  callGraphAPI.mockRejectedValue(
    Object.assign(
      new Error("EACCES: permission denied, open '/home/PRIVATE_USER/x.json'"),
      { code: 'EACCES', path: '/home/PRIVATE_USER/x.json' }
    )
  );

  const result = await handleExportEmail({ id: 'm1', format: 'json' });
  const text = result.content[0].text;

  expect(text).toContain('Export failed (EACCES).');
  expect(text).toContain('writable');
  expect(text).not.toContain('PRIVATE_USER');
});
