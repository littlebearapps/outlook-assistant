/**
 * A `deltaToken` is a URL the caller supplies and we GET with the user's
 * token, so it must be a messages delta link, and one naming another mailbox
 * needs the shared-mailbox opt-in like every other call (#438, #338). Both
 * are checked before sign-in.
 */
const https = require('https');

jest.mock('https');
jest.mock('../../auth');

const config = require('../../config');
const handleListEmailsDelta = require('../../email/delta');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { ensureAuthenticated } = require('../../auth');

const V1 = 'https://graph.microsoft.com/v1.0';
const GUID = '0f3c2a9e-5b1d-4c7a-9e2f-1a2b3c4d5e6f';
const TENANT = '1717622f-1d94-4d0c-9d74-709fad664b77';
const FOLDER = 'AQMkADNkNAAAgEMAAAA=';
const originalMode = config.SHARED_MAILBOX_MODE;

beforeEach(() => {
  jest.resetAllMocks();
  config.SHARED_MAILBOX_MODE = 'off';
  ensureAuthenticated.mockResolvedValue('token');
  // Graph answers every request with an empty page.
  https.request.mockImplementation((_url, _options, onResponse) => {
    const listeners = {};
    onResponse({
      statusCode: 200,
      headers: {},
      on: (event, fn) => {
        listeners[event] = fn;
      },
    });
    setImmediate(() => {
      listeners.data(Buffer.from('{"value":[]}'));
      listeners.end();
    });
    return { on: jest.fn(), write: jest.fn(), end: jest.fn() };
  });
});

afterEach(() => {
  config.SHARED_MAILBOX_MODE = originalMode;
});

/** Call search-emails as a client does: refusals are thrown or returned. */
const callTool = (args) =>
  createRequestHandler(TOOLS)({
    method: 'tools/call',
    params: { name: 'search-emails', arguments: { deltaMode: true, ...args } },
  });

const requested = () =>
  https.request.mock.calls.map(([url]) => new URL(url).href);

async function expectSent(deltaToken, args = {}) {
  const result = await handleListEmailsDelta({ deltaToken, ...args });
  expect(result.isError).toBeUndefined();
  expect(https.request).toHaveBeenCalledTimes(1);
}

async function expectRefused(deltaToken, message, args = {}) {
  const result = await callTool({ deltaToken, ...args });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(message);
  expect(result.content[0].text).toContain('Next step: ');
  expect(ensureAuthenticated).not.toHaveBeenCalled();
  expect(https.request).not.toHaveBeenCalled();
}

const NOT_DELTA = /not a messages delta link/;
const OPT_IN = /Shared-mailbox support is turned off/;

describe("links for the signed-in user's mailbox, opt-in off", () => {
  test.each([
    `${V1}/me/mailFolders/inbox/messages/delta?$deltatoken=abc`,
    `${V1}/me/mailFolders/${FOLDER}/messages/delta?$skiptoken=abc`,
    // The forms Microsoft's documentation shows Graph returning.
    `${V1}/me/mailfolders('${FOLDER}')/messages/delta?$deltatoken=abc`,
    `${V1}/me/mailFolders('${encodeURIComponent(FOLDER)}')/messages/delta?$skiptoken=abc`,
    `${V1}/me/mailFolders(%27${encodeURIComponent(FOLDER)}%27)/messages/delta?%24skiptoken=abc`,
    `${V1}/me/messages/delta?$deltatoken=abc`,
    `${V1}/me/messages/delta()?$deltatoken=abc`,
    `${V1}/me/messages/microsoft.graph.delta()?$deltatoken=abc`,
    'https://GRAPH.microsoft.com:443/v1.0/Me/MailFolders/Inbox/Messages/Delta?$deltatoken=abc',
    // The query is Graph's own and is not read here.
    `${V1}/me/messages/delta?$deltatoken=a/../users/b%2F%27`,
  ])('sends %s unchanged', async (token) => {
    await expectSent(token);
    expect(requested()).toEqual([new URL(token).href]);
  });

  test.each(['me/mailFolders/inbox/messages/delta', 'me/messages/delta'])(
    'sends the relative path %s',
    async (token) => {
      await expectSent(token);
      expect(requested()).toEqual([`${V1}/${token}`]);
    }
  );
});

describe('anything but a messages delta link is refused', () => {
  test.each([
    // Other Graph reads
    `${V1}/me`,
    `${V1}/me/contacts`,
    `${V1}/me/contacts/delta`,
    `${V1}/me/contacts?x=/messages/delta`,
    `${V1}/me/contacts#/messages/delta`,
    `${V1}/me/messages`,
    `${V1}/me/messages/${FOLDER}`,
    `${V1}/me/messages/delta/${FOLDER}`,
    `${V1}/me/mailFolders/inbox`,
    `${V1}/me/mailFolders/delta`,
    `${V1}/me/drive/root/delta`,
    `${V1}/users`,
    `${V1}/users/delta`,
    `${V1}/users/messages/delta`,
    `${V1}/users/me/messages/delta`,
    // A padded or blank user reads as the signed-in user once trimmed, but
    // would be sent as it is.
    `${V1}/users/%20me/messages/delta`,
    `${V1}/users/Me%20/mailFolders/inbox/messages/delta`,
    `${V1}/users/%C2%A0me/messages/delta`,
    `${V1}/users/%20/messages/delta`,
    `${V1}/users/%09/messages/delta`,
    `${V1}/users('%20')/messages/delta`,
    `${V1}/users('%20me')/messages/delta`,
    `${V1}/users('')/messages/delta`,
    `${V1}/users/%20someone%40example.com/messages/delta`,
    'users/ me/messages/delta',
    'users/ /messages/delta',
    `${V1}/groups/${GUID}/messages/delta`,
    'https://graph.microsoft.com/beta/me/messages/delta?$deltatoken=abc',
    'https://graph.microsoft.com/delta?token=abc',
    // Path tricks
    `${V1}//me/messages/delta`,
    `${V1}/me//messages/delta`,
    `${V1}/me/messages/delta/`,
    `${V1}/me/messages/delta/../../contacts`,
    `${V1}/me/messages/delta/%2e%2e/%2E%2E/contacts`,
    `${V1}/me\\messages\\delta\\..\\..\\contacts`,
    `${V1}/me/messages/%252e%252e/messages/delta`,
    `${V1}/me/mailFolders/%252e%252e/messages/delta`,
    `${V1}/me/mailFolders/a%2F..%2F..%2Fcontacts/messages/delta`,
    `${V1}/me/mailFolders('a')('b')/messages/delta`,
    `${V1}/me/messages%2Fdelta`,
    `${V1}/me/mailFolders/%E0%A4%A/messages/delta`,
    // Other hosts, schemes, ports and userinfo
    'https://attacker.example/v1.0/me/messages/delta',
    'https://graph.microsoft.com.attacker.example/v1.0/me/messages/delta',
    'https://graph.microsoft.com@attacker.example/v1.0/me/messages/delta',
    'https://user:pw@graph.microsoft.com/v1.0/me/messages/delta',
    'https://graph.microsoft.com:8443/v1.0/me/messages/delta',
    'http://graph.microsoft.com/v1.0/me/messages/delta',
    'https://',
    // Relative
    'me',
    'users',
    'me/contacts',
    '/me/messages/delta',
    'v1.0/me/messages/delta',
    'me/messages/delta?$deltatoken=abc',
    'me/messages/delta?x/../../../contacts',
    'me/../users/victim@contoso.com/mailFolders/inbox/messages/delta',
    'me/mailFolders/../messages/delta',
    'some-token',
  ])('%s', (token) => expectRefused(token, NOT_DELTA));

  test('also with the opt-in on', async () => {
    config.SHARED_MAILBOX_MODE = 'read';
    await expectRefused(`${V1}/users/${GUID}/contacts`, NOT_DELTA);
    await expectRefused(`${V1}/users/a%2Fb@x.com/messages/delta`, NOT_DELTA);
    await expectRefused(`${V1}/users('a@x.com')x/messages/delta`, NOT_DELTA);
  });

  test('the refusal does not repeat the token', async () => {
    const result = await callTool({ deltaToken: `${V1}/me/contacts/SECRET` });
    expect(result.content[0].text).not.toContain('SECRET');
  });
});

const ADDRESS = 'someone@example.com';
/** The ways a link can name another mailbox. */
const OTHER_MAILBOX = [
  `${V1}/users/${ADDRESS}/mailFolders/inbox/messages/delta?$deltatoken=a`,
  `${V1}/users/someone%40example.com/messages/delta?$deltatoken=a`,
  `${V1}/users('${ADDRESS}')/mailFolders('${FOLDER}')/messages/delta?$deltatoken=a`,
  `${V1}/users(%27someone%40example.com%27)/messages/delta?$deltatoken=a`,
  `${V1}/%75sers/${ADDRESS}/messages/delta?$deltatoken=a`,
];
/** By object ID: Graph can return these for a shared mailbox. */
const OTHER_BY_ID = [
  `${V1}/users/${GUID}/mailFolders/inbox/messages/delta?$deltatoken=a`,
  `${V1}/users('${GUID}')/mailFolders('${FOLDER}')/messages/delta?$deltatoken=a`,
  `${V1}/Users('${GUID}@${TENANT}')/mailFolders('${FOLDER}')/messages/delta?$deltatoken=a`,
  `${V1}/users/${GUID.toUpperCase()}%40${TENANT}/messages/delta?$deltatoken=a`,
];

describe('a link naming another mailbox follows the opt-in (#338)', () => {
  test.each([...OTHER_MAILBOX, ...OTHER_BY_ID])('off: refuses %s', (token) =>
    expectRefused(token, OPT_IN)
  );

  test.each(['off', 'read', 'readwrite'])(
    'opt-in %s: refuses a full link that climbs to it',
    async (mode) => {
      config.SHARED_MAILBOX_MODE = mode;
      await expectRefused(
        `${V1}/me/../users/${ADDRESS}/messages/delta?$deltatoken=a`,
        NOT_DELTA
      );
    }
  );

  test('off: refuses a relative path to another mailbox', () =>
    expectRefused(`users/${ADDRESS}/messages/delta`, OPT_IN));

  describe.each(['read', 'readwrite'])('opt-in %s', (mode) => {
    beforeEach(() => {
      config.SHARED_MAILBOX_MODE = mode;
    });

    test.each([...OTHER_MAILBOX, ...OTHER_BY_ID])(
      'continues %s for its mailbox',
      async (token) => {
        await expectSent(token, { sharedMailbox: 'Someone@Example.com' });
        expect(requested()).toEqual([new URL(token).href]);
      }
    );
  });

  describe('opt-in on, another mailbox than the call names', () => {
    beforeEach(() => {
      config.SHARED_MAILBOX_MODE = 'read';
    });

    test.each(OTHER_MAILBOX)('refuses %s', async (token) => {
      const result = await callTool({
        deltaToken: token,
        sharedMailbox: 'team@example.com',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/mailbox mismatch/i);
      expect(https.request).not.toHaveBeenCalled();
      expect(ensureAuthenticated).not.toHaveBeenCalled();
    });

    test("an apostrophe in the address is OData-escaped in Graph's form", () =>
      expectSent(
        `${V1}/users('o''brien@example.com')/messages/delta?$deltatoken=a`,
        {
          sharedMailbox: "o'brien@example.com",
        }
      ));
  });
});

test.each([
  ['me', undefined, 'me'],
  ['users/Team%40example.com', 'team@example.com', 'Team@example.com'],
  [`users/${GUID}`, undefined, GUID],
  [`users('${GUID}@${TENANT}')`, 'team@example.com', `${GUID}@${TENANT}`],
])(
  'delta reports the mailbox read from %s (#564)',
  async (path, sharedMailbox, expected) => {
    config.SHARED_MAILBOX_MODE = 'read';
    const deltaToken = `${V1}/${path}/mailFolders/inbox/messages/delta?$deltatoken=a`;
    const result = await callTool({ deltaToken, sharedMailbox });
    expect(result.isError).toBeFalsy();
    expect(requested()).toEqual([new URL(deltaToken).href]);
    expect(result._meta.mailbox).toBe(expected);
    if (sharedMailbox && path.includes(GUID)) {
      expect(result.content[0].text).not.toContain(sharedMailbox);
    }
  }
);
