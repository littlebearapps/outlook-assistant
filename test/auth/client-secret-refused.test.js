/**
 * Browser sign-ins are renewed with the Azure app's client secret, by the MCP
 * server, not the auth server (#528). When Microsoft refuses the refresh for
 * that, every tool names OUTLOOK_CLIENT_SECRET in this server's environment
 * instead of asking for a sign-in that lasts another hour.
 *
 * Real files in a temporary HOME; only `https.request` is stubbed.
 */
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const querystring = require('querystring');

const ORIGINAL_ENV = { ...process.env };
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-secret-refused-'));
const CLIENT_ID = '99999999-2222-3333-4444-bbbbbbbbbbbb';
const SECRET = 'My~Secret/Value';
process.env.HOME = HOME;
process.env.OUTLOOK_CLIENT_ID = CLIENT_ID;
delete process.env.OUTLOOK_CLIENT_SECRET;
delete process.env.MS_CLIENT_SECRET;

jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
}));

const config = require('../../config');
const { tokenStorage } = require('../../auth');
const TokenStorage = require('../../auth/token-storage');
const { callGraphAPI } = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const TOKEN_PATH = path.join(HOME, '.outlook-assistant-tokens.json');
/** What Microsoft's text holds that no answer may repeat. */
const RAW = 'Trace ID: raw-trace-text';

/** As the auth server saves it: without `auth_method`. */
const writeSession = (overrides = {}) =>
  fs.writeFileSync(
    TOKEN_PATH,
    JSON.stringify({
      access_token: 'access-A',
      refresh_token: 'refresh-A',
      client_id: CLIENT_ID,
      scope: 'Mail.Read',
      expires_at: Date.now() - 1000,
      ...overrides,
    })
  );
const setSecret = (secret) => {
  config.AUTH_CONFIG.clientSecret = secret;
  tokenStorage.config.clientSecret = secret;
};

const refused = (code, text, error = 'invalid_client') => [
  401,
  {
    error,
    error_description: `AADSTS${code}: ${text}\r\n${RAW}`,
    error_codes: [Number(code)],
  },
];
const MISSING = refused(
  '7000218',
  "The request body must contain the following parameter: 'client_assertion' or 'client_secret'."
);
const WRONG = refused(
  '7000215',
  `Invalid client secret provided: ${SECRET} for app '${CLIENT_ID}'.`
);
const EXPIRED = refused(
  '7000222',
  `The provided client secret keys for app '${CLIENT_ID}' are expired.`
);

async function call(name, args) {
  const result = await createRequestHandler(TOOLS)({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  return { text: result.content[0].text, isError: Boolean(result.isError) };
}

/** Forms sent to the sign-in service, everything logged, and the answer. */
let sent;
let logged;
let answer;

beforeEach(() => {
  sent = [];
  logged = '';
  setSecret('');
  jest.spyOn(console, 'error').mockImplementation((...parts) => {
    logged += `${parts.map(String).join(' ')}\n`;
  });
  callGraphAPI.mockReset().mockResolvedValue({ mail: 'jane@example.com' });
  tokenStorage.forgetCachedSession();
  tokenStorage.config.refreshConflictWaitMs = 10;
  writeSession();
  jest.spyOn(https, 'request').mockImplementation((_url, _options, cb) => {
    let body;
    return {
      on() {},
      destroy() {},
      write(data) {
        body = data;
      },
      end() {
        const form = querystring.parse(body);
        sent.push(form);
        const [statusCode, reply] = form.grant_type
          ? answer(form)
          : [
              200,
              {
                user_code: 'NEWCODE',
                device_code: 'device-code',
                verification_uri: 'https://microsoft.com/devicelogin',
                expires_in: 900,
                interval: 0.01,
              },
            ];
        cb({
          statusCode,
          on(event, fn) {
            if (event === 'data') fn(JSON.stringify(reply));
            if (event === 'end') fn();
          },
        });
      },
    };
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.OUTLOOK_DEBUG;
  delete process.env.OUTLOOK_MAX_EMAILS_PER_SESSION;
  for (const name of fs.readdirSync(HOME)) fs.rmSync(path.join(HOME, name));
});

afterAll(() => {
  process.env = ORIGINAL_ENV;
  fs.rmSync(HOME, { recursive: true, force: true });
});

const NAMES_IT = /OUTLOOK_CLIENT_SECRET/;
const SIGN_IN_ONLY = /Authentication required|Not authenticated/;

const CASES = [
  ['no secret set', '', MISSING, /is not set for this MCP server/],
  ['a wrong secret', SECRET, WRONG, /did not accept/],
  ['an expired secret', SECRET, EXPIRED, /has expired/],
  [
    'none, personal account',
    '',
    refused(
      '70002',
      "The provided request must include a 'client_secret' input parameter."
    ),
    /is not set/,
  ],
  [
    'wrong, personal account',
    SECRET,
    refused('70002', 'Error validating credentials.'),
    /did not accept/,
  ],
  [
    'invalid_client without a code',
    SECRET,
    [400, { error: 'invalid_client' }],
    /did not accept/,
  ],
];

describe.each(CASES)('%s', (_name, secret, reply, message) => {
  beforeEach(() => {
    setSecret(secret);
    answer = () => reply;
  });

  test.each([
    ['search-emails', { query: 'x' }],
    ['list-events', {}],
    ['send-email', { to: 'a@example.com', subject: 's', body: 'b' }],
    ['auth', { action: 'status' }],
  ])('%s %j names the setting', async (name, args) => {
    const { text, isError } = await call(name, args);
    expect(isError).toBe(true);
    expect(text).toMatch(message);
    expect(text).toMatch(
      /Next step: Set OUTLOOK_CLIENT_SECRET in the environment of this MCP server/
    );
    expect(text).toMatch(/method=device-code/);
    expect(text).not.toMatch(SIGN_IN_ONLY);
    expect(text).not.toContain(RAW);
  });

  test('auth action=about does too, not "still signed in"', async () => {
    const { text } = await call('auth', { action: 'about' });
    const row = text.split('\n').find((line) => line.startsWith('| Mailbox'));
    expect(row).toMatch(message);
    expect(row).toMatch(NAMES_IT);
    expect(text).not.toMatch(/still signed in|Not authenticated/i);
    expect(text).not.toContain(RAW);
  });

  test('a sign-in starts without force', async () => {
    const { text, isError } = await call('auth', { action: 'authenticate' });
    expect(isError).toBe(false);
    expect(text).toContain('NEWCODE');
    expect(text).not.toMatch(/Already signed in/);
  });

  test('so does a browser sign-in', async () => {
    const { text } = await call('auth', {
      action: 'authenticate',
      method: 'browser',
    });
    expect(text).toContain('http://localhost:3333/auth?');
    // Or the user would sign in for just another hour.
    expect(text).toMatch(message);
    expect(text.match(/OUTLOOK_CLIENT_SECRET/g)).toHaveLength(1);
    expect(text).toMatch(/about an hour/);
    expect(text).toMatch(/method=device-code, which needs no secret/);
    expect(text).not.toContain(RAW);
  });

  test('neither the secret nor the tokens are shown or logged', async () => {
    process.env.OUTLOOK_DEBUG = 'true';
    const { text } = await call('auth', { action: 'status' });
    expect(text + logged).not.toMatch(/My~Secret|refresh-A|access-A/);
    expect(text).not.toContain(CLIENT_ID);
  });

  test('the session is kept, and works once the setting is right', async () => {
    const before = fs.readFileSync(TOKEN_PATH, 'utf8');
    await call('auth', { action: 'status' });
    expect(fs.readFileSync(TOKEN_PATH, 'utf8')).toBe(before);
    const restarted = new TokenStorage({
      tokenStorePath: TOKEN_PATH,
      clientSecret: 'right',
    });
    answer = (form) =>
      form.client_secret === 'right'
        ? [200, { access_token: 'access-B', expires_in: 3600 }]
        : reply;
    expect(await restarted.getValidAccessToken()).toBe('access-B');
    // The other process now uses it, still without the secret.
    expect((await call('auth', { action: 'status' })).text).toMatch(
      /^Authenticated and ready/
    );
  });
});

test('the default log line gives the code only', async () => {
  answer = () => WRONG;
  setSecret(SECRET);
  await call('search-emails', { query: 'x' });
  expect(logged).toMatch(/refresh-failed:AADSTS7000215/);
  expect(logged).not.toMatch(/Invalid client secret|My~Secret/);
});

test('no session-limit slot is used up', async () => {
  process.env.OUTLOOK_MAX_EMAILS_PER_SESSION = '1';
  answer = () => MISSING;
  const mail = { to: 'a@example.com', subject: 's', body: 'b' };
  for (let attempt = 0; attempt < 3; attempt++) {
    expect((await call('send-email', mail)).text).toMatch(NAMES_IT);
  }
});

describe('what is still a sign-out', () => {
  test.each([
    ['an expired session', refused('700082', 'expired', 'invalid_grant')],
    [
      'an expired session behind AADSTS70002',
      refused('70002', 'x AADSTS70008: expired', 'invalid_grant'),
    ],
    // A device-code session saved before v3.5 doesn't say so (#144); signing
    // in again records it.
    ['a public app sent a secret', refused('700025', 'Client is public')],
    ['the same', refused('90023', 'Public clients can’t', 'invalid_request')],
  ])('%s', async (_name, reply) => {
    setSecret(SECRET);
    answer = () => reply;
    expect((await call('auth', { action: 'status' })).text).toBe(
      'Not authenticated'
    );
    expect((await call('list-events', {})).text).toMatch(
      /^Authentication required/
    );
  });

  test('a device-code session is never told to set a secret', async () => {
    writeSession({ auth_method: 'device-code' });
    answer = () => MISSING;
    for (const [name, args] of [
      ['auth', { action: 'status' }],
      ['auth', { action: 'about' }],
      ['list-events', {}],
    ]) {
      expect((await call(name, args)).text).not.toMatch(NAMES_IT);
    }
    expect(sent[0]).not.toHaveProperty('client_secret');
  });
});

test('a session another process has renewed meanwhile is used', async () => {
  answer = () => {
    writeSession({
      access_token: 'access-C',
      refresh_token: 'refresh-C',
      expires_at: Date.now() + 3600 * 1000,
    });
    return MISSING;
  };
  expect(await tokenStorage.getValidAccessToken()).toBe('access-C');
});

describe('starting a browser sign-in', () => {
  const start = async () =>
    (
      await call('auth', {
        action: 'authenticate',
        method: 'browser',
        force: true,
      })
    ).text;

  test('warns when this server has no secret to renew it with', async () => {
    expect(await start()).toMatch(
      /OUTLOOK_CLIENT_SECRET is not set for this MCP server/
    );
  });

  test('says nothing when it has', async () => {
    setSecret(SECRET);
    expect(await start()).not.toMatch(NAMES_IT);
  });
});
