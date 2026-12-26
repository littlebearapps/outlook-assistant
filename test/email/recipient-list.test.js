/**
 * Stray commas in recipient strings are dropped once, so the addresses
 * checked, sent, saved and counted are the same. A blank string on draft
 * update still clears a list; a non-blank value with no address does not.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const handleSendEmail = require('../../email/send');
const handleDraft = require('../../email/draft');
const { handleGetMailTips } = require('../../email/mail-tips');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const dispatch = createRequestHandler(TOOLS);
const person = (address) => ({ emailAddress: { address } });

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
  callGraphAPI.mockResolvedValue({});
});

afterEach(() => {
  console.error.mockRestore();
});

const callsTo = (method, suffix) =>
  callGraphAPI.mock.calls.filter(
    ([, m, path]) => m === method && path.endsWith(suffix)
  );

const draftCall = (args) =>
  dispatch({
    method: 'tools/call',
    params: { name: 'draft', arguments: args },
    id: 1,
  });

describe('send-email recipient lists', () => {
  test('drops empty entries before checking, sending and counting', async () => {
    callGraphAPI.mockImplementation((_token, _method, path) => {
      if (path === 'me/getMailTips') {
        return Promise.resolve({
          value: [
            {
              emailAddress: { address: 'a@example.com' },
              mailboxFullStatus: false,
            },
            {
              emailAddress: { address: 'b@example.com' },
              mailboxFullStatus: false,
            },
            {
              emailAddress: { address: 'c@example.com' },
              mailboxFullStatus: false,
            },
          ],
        });
      }
      return Promise.resolve({});
    });

    const result = await handleSendEmail({
      to: ' a@example.com, ,',
      cc: 'b@example.com, ',
      bcc: ',c@example.com,,',
      subject: 'Hi',
      body: 'Hello',
      checkRecipients: true,
    });

    expect(result.isError).toBeUndefined();
    expect(callsTo('POST', '/getMailTips')[0][3].EmailAddresses).toEqual([
      'a@example.com',
      'b@example.com',
      'c@example.com',
    ]);
    const message = callsTo('POST', '/sendMail')[0][3].message;
    expect(message.toRecipients).toEqual([person('a@example.com')]);
    expect(message.ccRecipients).toEqual([person('b@example.com')]);
    expect(message.bccRecipients).toEqual([person('c@example.com')]);
    expect(result.content[0].text).toContain('Recipients: 1 + 1 CC + 1 BCC');
  });

  test.each(['   ', ',', ' , '])(
    'refuses to=%j with no address, dry run included',
    async (to) => {
      const result = await handleSendEmail({
        to,
        subject: 'Hi',
        body: 'Hello',
        dryRun: true,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('Recipient (to) is required.');
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );
});

describe('draft recipient lists', () => {
  test('create drops empty entries', async () => {
    callGraphAPI.mockResolvedValue({
      id: 'd-1',
      toRecipients: [person('a@example.com')],
      ccRecipients: [person('b@example.com')],
    });
    const result = await handleDraft({
      action: 'create',
      to: 'a@example.com, ',
      cc: ',b@example.com,,',
      subject: 'Hi',
      body: 'Hello',
    });
    expect(result.isError).toBeUndefined();
    const body = callsTo('POST', '/messages')[0][3];
    expect(body.toRecipients).toEqual([person('a@example.com')]);
    expect(body.ccRecipients).toEqual([person('b@example.com')]);
  });

  test('update drops empty entries instead of sending them', async () => {
    callGraphAPI.mockImplementation((_token, method) =>
      Promise.resolve(
        method === 'GET'
          ? { id: 'd-1', isDraft: true }
          : { id: 'd-1', toRecipients: [person('a@example.com')] }
      )
    );
    const result = await handleDraft({
      action: 'update',
      id: 'd-1',
      to: 'a@example.com,, b@example.com,',
    });
    expect(result.isError).toBeUndefined();
    expect(callsTo('PATCH', '/messages/d-1')[0][3]).toEqual({
      toRecipients: [person('a@example.com'), person('b@example.com')],
    });
  });

  test.each([',', ' , ', ', ,'])(
    'update refuses to=%j instead of clearing',
    async (value) => {
      const result = await handleDraft({
        action: 'update',
        id: 'd-1',
        to: value,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(
        'Recipient list (to) has no email address.'
      );
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test('update still clears a list with an empty string', async () => {
    callGraphAPI.mockImplementation((_token, method) =>
      Promise.resolve(
        method === 'GET' ? { id: 'd-1', isDraft: true } : { id: 'd-1' }
      )
    );
    const { isError } = await draftCall({
      action: 'update',
      id: 'd-1',
      to: '',
    });
    expect(isError).toBeUndefined();
    expect(callsTo('PATCH', '/messages/d-1')[0][3]).toEqual({
      toRecipients: [],
    });
  });

  test('forward drops empty entries', async () => {
    callGraphAPI.mockImplementation((_token, method, path) => {
      if (path.endsWith('/createForward')) {
        return Promise.resolve({
          id: 'd-2',
          toRecipients: [person('a@example.com')],
        });
      }
      if (method === 'PATCH') {
        return Promise.resolve({
          id: 'd-2',
          toRecipients: [person('a@example.com')],
        });
      }
      return Promise.resolve({});
    });
    const result = await handleDraft({
      action: 'forward',
      id: 'm-1',
      to: 'a@example.com, ',
    });
    expect(result.isError).toBeUndefined();
    expect(callsTo('POST', '/createForward')[0][3].toRecipients).toEqual([
      person('a@example.com'),
    ]);
  });
});

test('mail-tips check drops empty entries', async () => {
  callGraphAPI.mockResolvedValue({ value: [] });
  await handleGetMailTips({ recipients: 'a@example.com,, b@example.com,' });
  expect(callGraphAPI).toHaveBeenCalledWith(
    'test_token',
    'POST',
    'me/getMailTips',
    expect.objectContaining({
      EmailAddresses: ['a@example.com', 'b@example.com'],
    })
  );
});
