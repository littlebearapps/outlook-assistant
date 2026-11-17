/**
 * #367 follow-up: a delta sync at standard verbosity renders through
 * formatEmailList, so the `delta` preset needs `hasAttachments` for the 📎
 * marker. The mock returns only the `$select`ed fields, as Graph does.
 */
const handleListEmailsDelta = require('../../email/delta');
const { getEmailFields } = require('../../utils/field-presets');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const ROWS = [
  {
    id: 'd1',
    subject: 'With file',
    from: { emailAddress: { name: 'A', address: 'a@example.com' } },
    receivedDateTime: '2026-11-01T00:00:00Z',
    isRead: true,
    hasAttachments: true,
    parentFolderId: 'inbox-id',
    changeKey: 'k1',
  },
  {
    id: 'd2',
    subject: 'Plain',
    from: { emailAddress: { name: 'B', address: 'b@example.com' } },
    receivedDateTime: '2026-11-02T00:00:00Z',
    isRead: false,
    hasAttachments: false,
    parentFolderId: 'inbox-id',
    changeKey: 'k2',
  },
];

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  callGraphAPI.mockImplementation((_t, _m, path, _b, params = {}) => {
    if (!path.endsWith('/messages/delta')) {
      return Promise.resolve({ id: 'inbox-id', displayName: 'Inbox' });
    }
    const keep = String(params.$select || '').split(',');
    return Promise.resolve({
      value: ROWS.map((r) =>
        Object.fromEntries(keep.filter((k) => k in r).map((k) => [k, r[k]]))
      ),
      '@odata.deltaLink':
        'https://graph.microsoft.com/v1.0/me/mailFolders/inbox-id/messages/delta?$deltatoken=x',
    });
  });
});
afterEach(() => {
  console.error.mockRestore();
});

test('the delta preset asks for hasAttachments', () => {
  expect(getEmailFields('delta').split(',')).toContain('hasAttachments');
});

test('standard verbosity marks the message with an attachment', async () => {
  const result = await handleListEmailsDelta({ deltaMode: true });
  const text = result.content[0].text;
  expect(text).toMatch(/\*\*With file\*\* 📎/);
  expect(text).not.toMatch(/\*\*Plain\*\* 📎/);
});

test('minimal verbosity is unchanged: one line per email, no marker', async () => {
  const result = await handleListEmailsDelta({
    deltaMode: true,
    outputVerbosity: 'minimal',
  });
  const text = result.content[0].text;
  expect(text).not.toContain('📎');
  expect(text).toMatch(/^1\. d1 \| With file \| a@example.com$/m);
});
