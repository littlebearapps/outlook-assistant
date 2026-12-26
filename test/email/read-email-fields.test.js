/**
 * What `read-email` shows must be what it asks Graph for: at `full` it had
 * lines for BCC, the conversation ID and the Message-ID, but never requested
 * them. And `groupByType` listed the spam score under Delivery.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const handleReadEmail = require('../../email/read');
const { handleGetEmailHeaders } = require('../../email/headers');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const MESSAGE = {
  id: 'm1',
  subject: 'Hello',
  from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
  toRecipients: [{ emailAddress: { name: 'Ann', address: 'ann@example.com' } }],
  ccRecipients: [],
  bccRecipients: [{ emailAddress: { name: 'Bo', address: 'bo@example.com' } }],
  receivedDateTime: '2026-12-01T00:00:00Z',
  body: { contentType: 'text', content: 'Hi' },
  importance: 'normal',
  hasAttachments: false,
  conversationId: 'conv-1',
  internetMessageId: '<abc@example.com>',
};

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('t');
  // Like Graph: only the fields asked for come back.
  callGraphAPI.mockImplementation((_t, _m, _p, _b, params) =>
    Promise.resolve(
      Object.fromEntries(
        params.$select.split(',').map((field) => [field, MESSAGE[field]])
      )
    )
  );
});
afterEach(() => console.error.mockRestore());

const read = async (args) =>
  (await handleReadEmail({ id: 'm1', ...args })).content[0].text;

test('full: BCC, conversation ID and Message-ID', async () => {
  const text = await read({ outputVerbosity: 'full' });
  expect(text).toContain('**BCC:** Bo <bo@example.com>');
  expect(text).toContain('**Conversation ID:** `conv-1`');
  expect(text).toContain('**Message-ID:** `<abc@example.com>`');
});

test('standard: BCC, without the IDs', async () => {
  const result = await handleReadEmail({ id: 'm1' });
  const { text } = result.content[0];
  expect(text).toContain('**BCC:** Bo <bo@example.com>');
  expect(text).not.toContain('conv-1');
  expect(text).not.toContain('abc@example.com');
  expect(JSON.stringify(result._meta)).not.toMatch(/conv-1|abc@example/);
});

test('groupByType lists the spam headers under Spam/Security', async () => {
  callGraphAPI.mockResolvedValue({
    ...MESSAGE,
    internetMessageHeaders: [
      { name: 'X-MS-Exchange-Organization-SCL', value: '1' },
      { name: 'X-Microsoft-Antispam', value: 'BCL:0;' },
      { name: 'X-MS-Exchange-Transport-EndToEndLatency', value: '2s' },
      { name: 'Received', value: 'from a by b' },
    ],
  });
  const { content } = await handleGetEmailHeaders({
    id: 'm1',
    groupByType: true,
  });
  const { text } = content[0];
  const sectionOf = (name) => {
    const at = text.indexOf(`\`${name}\``);
    expect(at).toBeGreaterThan(-1);
    return text
      .slice(0, at)
      .split('\n')
      .filter((line) => line.startsWith('### '))
      .pop();
  };
  expect(sectionOf('X-MS-Exchange-Organization-SCL')).toMatch(/Spam\/Security/);
  expect(sectionOf('X-Microsoft-Antispam')).toMatch(/Spam\/Security/);
  expect(sectionOf('X-MS-Exchange-Transport-EndToEndLatency')).toMatch(
    /Delivery/
  );
  expect(sectionOf('Received')).toMatch(/Delivery/);
});
