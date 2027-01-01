/**
 * draft action=send checks who the draft is from (#476). A draft whose From
 * or Sender is another mailbox goes out as that mailbox, while the call and
 * the plugin hook say "you": it is refused, naming the sender. Ordinary
 * drafts, the account's own aliases included, still go out.
 *
 * Modules are reloaded per test: the own addresses are remembered per token.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const WORK = {
  id: '6ea91a8d-e32e-41a1-b7bd-d2d185eed0e0',
  displayName: 'Megan Bowen',
  mail: 'megan@contoso.com',
  userPrincipalName: 'megan.bowen@corp.contoso.com',
  proxyAddresses: [
    'SMTP:megan@contoso.com',
    'smtp:m.bowen@contoso.com',
    'x500:/o=ExchangeLabs/ou=Group/cn=Recipients/cn=megan',
  ],
};
// What /me returns for a personal account: a 16-digit hex ID, no aliases.
const PERSONAL = {
  id: '0123456789abcdef',
  displayName: 'Megan Bowen',
  mail: 'megan@gmail.example',
  userPrincipalName: 'megan@gmail.example',
};
const SHARED = 'team@contoso.com';
const person = (address, name) => ({ emailAddress: { name, address } });

let handleDraft;
let callGraphAPI;
let ensureAuthenticated;
let savedAllowlist;

function load(mode = 'off') {
  jest.resetModules();
  require('../../config').SHARED_MAILBOX_MODE = mode;
  handleDraft = require('../../email/draft');
  ({ callGraphAPI } = require('../../utils/graph-api'));
  ({ ensureAuthenticated } = require('../../auth'));
  ensureAuthenticated.mockResolvedValue('test_token');
}

beforeEach(() => {
  savedAllowlist = process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  jest.spyOn(console, 'error').mockImplementation();
  load();
});

afterEach(() => {
  if (savedAllowlist === undefined) {
    delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  } else process.env.OUTLOOK_ALLOWED_RECIPIENTS = savedAllowlist;
  console.error.mockRestore();
});

/** Graph with one draft carrying `fields`, for the account `me`. */
function graph(fields, me = WORK) {
  callGraphAPI.mockImplementation((_t, method, path) => {
    if (path === 'me') {
      return me instanceof Error ? Promise.reject(me) : Promise.resolve(me);
    }
    if (method !== 'GET') return Promise.resolve({});
    return Promise.resolve({
      id: 'd-1',
      isDraft: true,
      subject: 'Plans',
      toRecipients: [person('alice@example.com')],
      ccRecipients: [],
      bccRecipients: [],
      ...fields,
    });
  });
}

function graphError(status, code) {
  const error = new Error(
    `API call failed with status ${status}: {"error":{"code":"${code}"}}`
  );
  error.status = status;
  error.graphCode = code;
  return error;
}

const send = (args = {}) => handleDraft({ action: 'send', id: 'd-1', ...args });
const calls = () => callGraphAPI.mock.calls.map(([, m, p]) => `${m} ${p}`);
const SENT = ['GET me/messages/d-1', 'POST me/messages/d-1/send'];
const SENT_AFTER_CHECK = [SENT[0], 'GET me', ...SENT];

describe('an ordinary draft still goes out', () => {
  test.each([
    ['no from or sender', {}],
    ['null from and sender', { from: null, sender: null }],
    ['an empty address', { from: person('', ''), sender: person('', '') }],
    ['no emailAddress', { from: {}, sender: {} }],
  ])('%s: sent with no further request', async (_label, fields) => {
    graph(fields);
    const result = await send();
    expect(result.isError).toBeUndefined();
    expect(calls()).toEqual(SENT);
    expect(result.content[0].text).toContain('**From**: your own account');
  });

  test('asks for from and sender in the look-up it already makes', async () => {
    graph({});
    await send();
    const fields = callGraphAPI.mock.calls[0][4].$select.split(',');
    expect(fields).toEqual(expect.arrayContaining(['from', 'sender']));
  });

  test.each([
    ['the primary address', 'megan@contoso.com'],
    ['another case', 'Megan@CONTOSO.com'],
    ['an alias', 'm.bowen@contoso.com'],
    ['the sign-in name', 'megan.bowen@corp.contoso.com'],
    ['an X.500 address', '/O=EXCHANGELABS/OU=GROUP/CN=RECIPIENTS/CN=MEGAN'],
  ])('from %s', async (_label, address) => {
    graph({
      from: person(address, 'Megan'),
      sender: person('megan@contoso.com'),
    });
    const result = await send();
    expect(result.isError).toBeUndefined();
    expect(calls()).toEqual(SENT_AFTER_CHECK);
  });

  // Graph sometimes gives an internal X.500 address for your own messages.
  test("an unknown X.500 address under the account's own name", async () => {
    const own = person('/O=EXCHANGELABS/CN=1c2ee2e6-MEGAN', 'Megan Bowen');
    graph({ from: own, sender: own });
    const result = await send();
    expect(result.isError).toBeUndefined();
    // Matched by name only, so the raw address is shown as well.
    expect(result.content[0].text).toContain(
      '**From**: Megan Bowen (/O=EXCHANGELABS/CN=1c2ee2e6-MEGAN)\n'
    );
  });

  test('an X.500 Sender matched by name is shown next to From', async () => {
    graph({
      from: person('megan@contoso.com', 'Megan Bowen'),
      sender: person('/O=EXCHANGELABS/CN=77-OTHER', 'Megan Bowen'),
    });
    const result = await send();
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain(
      '**From**: megan@contoso.com (sender: Megan Bowen (/O=EXCHANGELABS/CN=77-OTHER))'
    );
  });

  test('the result names the address it was sent from', async () => {
    graph({ from: person('m.bowen@contoso.com') });
    const result = await send();
    expect(result.content[0].text).toMatch(/^Draft sent successfully\./);
    expect(result.content[0].text).toContain('**From**: m.bowen@contoso.com');
  });

  test('the account is looked up once per token', async () => {
    graph({ from: person('megan@contoso.com') });
    await send();
    await send();
    expect(calls()).toEqual([...SENT_AFTER_CHECK, ...SENT]);
    expect(calls().filter((c) => c === 'GET me')).toHaveLength(1);
    ensureAuthenticated.mockResolvedValue('other_account_token');
    await send();
    expect(calls().filter((c) => c === 'GET me')).toHaveLength(2);
  });
});

describe('a personal account', () => {
  // Its aliases can't be read, and it can't send as another person: with a
  // non-Microsoft primary address, From and Sender differ on ordinary mail.
  test.each([PERSONAL.id, '00000000-0000-0000-0123-456789abcdef'])(
    'sends from an alias /me does not list (id %s)',
    async (id) => {
      graph(
        {
          from: person('megan@outlook.example'),
          sender: person('outlook_ABC123@outlook.example'),
        },
        { ...PERSONAL, id }
      );
      const result = await send();
      expect(result.isError).toBeUndefined();
      expect(calls()).toEqual(SENT_AFTER_CHECK);
      expect(result.content[0].text).toContain(
        '**From**: megan@outlook.example'
      );
    }
  );
});

describe('a draft from someone else is refused before sending', () => {
  const OTHER = person('ceo@contoso.com', 'The CEO');
  const ME = person('megan@contoso.com', 'Megan Bowen');
  test.each([
    ['from', { from: OTHER, sender: OTHER }],
    ['from, with you as sender (on behalf)', { from: OTHER, sender: ME }],
    ['from, with no sender', { from: OTHER }],
    ['sender only', { from: ME, sender: OTHER }],
    ['sender, with no from', { sender: OTHER }],
  ])('%s', async (_label, fields) => {
    graph(fields);
    const result = await send();
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain('Draft not sent');
    expect(text).toContain('ceo@contoso.com');
    expect(text).toContain('Next step:');
    expect(calls()).toEqual(['GET me/messages/d-1', 'GET me']);
  });

  test("an X.500 address under someone else's name, shown with it", async () => {
    graph({ from: person('/O=EXCHANGELABS/CN=99-TEAM', 'Team Box') });
    const result = await send();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      'Team Box (/O=EXCHANGELABS/CN=99-TEAM)'
    );
    expect(calls()).not.toContain(SENT[1]);
  });

  test("a colleague's address under your own display name", async () => {
    graph({ from: person('megan@fabrikam.com', 'Megan Bowen') });
    expect((await send()).isError).toBe(true);
  });

  test('the shared mailbox is suggested only with sending on', async () => {
    graph({ from: person(SHARED) });
    expect((await send()).content[0].text).not.toContain('sharedMailbox');
    load('send');
    graph({ from: person(SHARED) });
    const result = await send();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`sharedMailbox=${SHARED}`);
    expect(calls()).not.toContain(SENT[1]);
  });

  test('it uses no session slot', async () => {
    process.env.OUTLOOK_MAX_SEND_EMAIL_PER_SESSION = '1';
    try {
      graph({ from: OTHER });
      expect((await send()).isError).toBe(true);
      graph({ from: ME });
      expect((await send()).isError).toBeUndefined();
    } finally {
      delete process.env.OUTLOOK_MAX_SEND_EMAIL_PER_SESSION;
    }
  });

  test('a blocked recipient is refused without looking the account up', async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'partner.test';
    graph({ from: ME });
    const result = await send();
    expect(result.content[0].text).toContain('OUTLOOK_ALLOWED_RECIPIENTS');
    expect(calls()).toEqual(['GET me/messages/d-1']);
  });
});

describe("when the account's own address can't be read", () => {
  test.each([
    ['an outage', graphError(503, 'ServiceUnavailable'), /503/],
    ['a 403', graphError(403, 'ErrorAccessDenied'), /403/],
    ['no address', { id: WORK.id }, /could not be read/],
    ['an empty answer', null, /could not be read/],
  ])('%s: not sent, and says so', async (_label, me, reason) => {
    graph({ from: person('megan@contoso.com') }, me);
    const result = await send();
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toMatch(/not sent/i);
    expect(text).toMatch(reason);
    expect(text).toContain('its From is megan@contoso.com');
    expect(text).toContain('Next step:');
    // Nothing was sent, so "check Sent Items" would mislead.
    expect(text).not.toContain('Sent Items');
    expect(calls()).not.toContain(SENT[1]);
  });

  test('a draft with no From needs no address and is sent', async () => {
    graph({}, graphError(503, 'ServiceUnavailable'));
    expect((await send()).isError).toBeUndefined();
  });

  test('the failure is not remembered', async () => {
    graph({ from: person('megan@contoso.com') }, graphError(503, 'X'));
    expect((await send()).isError).toBe(true);
    graph({ from: person('megan@contoso.com') });
    expect((await send()).isError).toBeUndefined();
  });
});

describe('a shared draft also checks its Sender', () => {
  const SHARED_CALLS = [
    `GET users/${SHARED}/messages/d-1`,
    `POST users/${SHARED}/messages/d-1/send`,
  ];
  beforeEach(() => load('send'));

  test.each([
    ['the mailbox', person(SHARED)],
    ['the mailbox in another case', person('Team@Contoso.com')],
    ['not set', undefined],
  ])('sender %s: sent with no further request', async (_label, sender) => {
    graph({ from: person(SHARED), sender });
    const result = await send({ sharedMailbox: SHARED });
    expect(result.isError).toBeUndefined();
    expect(calls()).toEqual(SHARED_CALLS);
    expect(result.content[0].text).toContain(`**From**: ${SHARED}`);
  });

  test('you as sender (Send on Behalf): sent, naming both', async () => {
    graph({ from: person(SHARED), sender: person('m.bowen@contoso.com') });
    const result = await send({ sharedMailbox: SHARED });
    expect(result.isError).toBeUndefined();
    expect(calls()).toEqual([SHARED_CALLS[0], 'GET me', ...SHARED_CALLS]);
    expect(result.content[0].text).toContain(
      `**From**: ${SHARED} (sender: m.bowen@contoso.com)`
    );
  });

  test('a third person as sender: refused', async () => {
    graph({ from: person(SHARED), sender: person('ceo@contoso.com') });
    const result = await send({ sharedMailbox: SHARED });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ceo@contoso.com');
    expect(calls()).toEqual([SHARED_CALLS[0], 'GET me']);
  });
});
