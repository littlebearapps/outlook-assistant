/**
 * Sending and drafting as a shared mailbox, through the real dispatcher
 * (#422): schema coercion, read-only mode, the opt-in and
 * OUTLOOK_SEND_AS_MAILBOXES all refuse before any Graph request or sign-in.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth', () => ({
  ...jest.requireActual('../../auth'),
  ensureAuthenticated: jest.fn().mockResolvedValue('test-token'),
}));

const config = require('../../config');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const SHARED = 'team@contoso.com';
const SEND = { to: 'someone@example.com', subject: 'Hi', body: 'Hello' };
const call = (name, args) =>
  createRequestHandler(TOOLS)({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });

let saved;
beforeEach(() => {
  saved = {
    mode: config.SHARED_MAILBOX_MODE,
    readOnly: config.READ_ONLY,
    list: process.env.OUTLOOK_SEND_AS_MAILBOXES,
  };
  config.SHARED_MAILBOX_MODE = 'send';
  config.READ_ONLY = false;
  delete process.env.OUTLOOK_SEND_AS_MAILBOXES;
  callGraphAPI.mockReset();
  ensureAuthenticated.mockClear();
});
afterEach(() => {
  config.SHARED_MAILBOX_MODE = saved.mode;
  config.READ_ONLY = saved.readOnly;
  if (saved.list === undefined) delete process.env.OUTLOOK_SEND_AS_MAILBOXES;
  else process.env.OUTLOOK_SEND_AS_MAILBOXES = saved.list;
});

function expectRefusedUntouched(result, text) {
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(text);
  expect(callGraphAPI).not.toHaveBeenCalled();
  expect(ensureAuthenticated).not.toHaveBeenCalled();
}

test.each([
  ['send-email', { ...SEND, email: SHARED }],
  ['draft', { action: 'create', email: SHARED }],
])('%s refuses the email alias at the schema', async (name, args) => {
  expectRefusedUntouched(await call(name, args), /email/);
});

test.each([
  ['send-email', { ...SEND, sharedMailbox: SHARED }],
  ['draft', { action: 'reply', id: 'msg-1', sharedMailbox: SHARED }],
])('%s refuses in readwrite mode', async (name, args) => {
  config.SHARED_MAILBOX_MODE = 'readwrite';
  expectRefusedUntouched(await call(name, args), /OUTLOOK_SHARED_MAILBOX=send/);
});

test.each([
  ['send-email', { ...SEND, sharedMailbox: 'ceo@contoso.com', dryRun: true }],
  ['draft', { action: 'send', id: 'd-1', sharedMailbox: 'ceo@contoso.com' }],
])('%s refuses a mailbox not on the send-as list', async (name, args) => {
  process.env.OUTLOOK_SEND_AS_MAILBOXES = SHARED;
  expectRefusedUntouched(
    await call(name, args),
    /not on the OUTLOOK_SEND_AS_MAILBOXES list/
  );
});

test('read-only mode refuses a shared send before the handler', async () => {
  config.READ_ONLY = true;
  expectRefusedUntouched(
    await call('send-email', { ...SEND, sharedMailbox: SHARED }),
    /read-only/i
  );
});

test('a blank sharedMailbox is refused, not sent as the user', async () => {
  expectRefusedUntouched(
    await call('send-email', { ...SEND, sharedMailbox: '  ' }),
    /does not name a shared mailbox/
  );
});
