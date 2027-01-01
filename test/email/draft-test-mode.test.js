/**
 * In USE_TEST_MODE the draft guard (#246) looks the ID up in the simulated
 * Graph responses, so the simulated message must be a draft or every
 * update/send/delete would be refused in mock mode.
 */
jest.mock('../../auth');

const config = require('../../config');
const handleDraft = require('../../email/draft');
const { ensureAuthenticated } = require('../../auth');

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { callGraphAPI } = require('../../utils/graph-api');
const dispatch = createRequestHandler(TOOLS);

const originalTestMode = config.USE_TEST_MODE;

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  config.USE_TEST_MODE = true;
  ensureAuthenticated.mockResolvedValue('test_access_token_mock');
});

afterEach(() => {
  config.USE_TEST_MODE = originalTestMode;
  console.error.mockRestore();
});

describe('draft actions in USE_TEST_MODE', () => {
  test.each([
    ['update', { subject: 'Updated in mock mode' }],
    ['update', { body: 'A new body in mock mode' }],
    ['reply', { comment: 'Hi', cc: 'cc@example.com', subject: 'S' }],
    ['forward', { to: 'a@example.com', bcc: 'bcc@example.com' }],
    ['delete', {}],
    ['send', {}],
  ])('%s is not refused by the draft guard', async (action, extra) => {
    const result = await handleDraft({
      action,
      id: 'simulated-email-id',
      ...extra,
    });
    const text = result.content[0].text;

    expect(result.isError).not.toBe(true);
    expect(text).not.toContain('is not a draft');
    expect(text).not.toContain('Draft not found');
  });
});

test('manage-contact update by email works in USE_TEST_MODE', async () => {
  const { contactsTools } = require('../../contacts');
  const tool = contactsTools.find((t) => t.name === 'manage-contact');
  const result = await tool.handler({
    action: 'update',
    id: 'c-1',
    email: 'new@example.com',
  });
  expect(result.isError).toBeUndefined();
  expect(result.content[0].text).toContain('Kept: contact.home@example.com');
});

async function draft(action, args) {
  const result = await dispatch({
    method: 'tools/call',
    params: { name: 'draft', arguments: { action, ...args } },
  });
  expect(result.isError).toBeUndefined();
  expect(result.content[0].text).not.toContain('undefined');
  return result._meta?.draftId;
}

const source = { id: 'simulated-email-id' };
const to = 'jo@example.com';
test.each([
  ['create', { to, subject: 'Plans' }, to],
  ['reply', source, 'sender@example.com'],
  ['reply-all', { id: 'mock-injection-invoices' }, 'ap@supplier.example'],
  ['forward', { ...source, to }, to],
])(
  '%s returns a draft the next call can use (#573)',
  async (action, args, address) => {
    const mock = require('../../utils/mock-data');
    const simulate = jest.spyOn(mock, 'simulateGraphAPIResponse');
    try {
      const id = await draft(action, { ...args, body: 'Hello' });
      expect(id).toBeTruthy();
      const created = simulate.mock.results[0].value;
      expect(created).toMatchObject({
        id,
        isDraft: true,
        subject: expect.any(String),
        body: { contentType: 'text', content: 'Hello' },
        toRecipients: [{ emailAddress: { address } }],
        ccRecipients: [],
        bccRecipients: [],
        conversationIndex: expect.any(String),
        '@odata.etag': expect.any(String),
        lastModifiedDateTime: expect.any(String),
      });
      const read = () => callGraphAPI('token', 'GET', `me/messages/${id}`);
      expect(await read()).toEqual(created);
      expect(await draft('update', { id, body: 'Edited' })).toBe(id);
      expect(await read()).toMatchObject({ id, body: { content: 'Edited' } });
      const result = await dispatch({
        method: 'tools/call',
        params: { name: 'read-email', arguments: { id } },
      });
      expect(result.content[0].text).toContain('Edited');
      expect(result.content[0].text).not.toContain('undefined');
      await draft('send', { id });
      expect((await read()).isDraft).toBe(false);
    } finally {
      simulate.mockRestore();
    }
  }
);

test('deleting one simulated draft leaves another intact (#573)', async () => {
  const id = await draft('create', { subject: 'First' });
  const other = await draft('reply', { ...source, cc: to, comment: 'Hello' });
  expect(other).not.toBe(id);
  await draft('delete', { id });
  await expect(
    callGraphAPI('token', 'GET', `me/messages/${id}`)
  ).rejects.toMatchObject({ status: 404 });
  expect(
    await callGraphAPI('token', 'GET', `me/messages/${other}`)
  ).toMatchObject({
    id: other,
    ccRecipients: [{ emailAddress: { address: to } }],
    body: { content: expect.stringContaining('Hello') },
  });
});
