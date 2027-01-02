/**
 * The token file records the client ID the tokens were issued to (#484). Once
 * that isn't the current one the session can't be renewed, so the user is
 * told why and asked to sign in, and the old refresh token isn't sent.
 *
 * Real files in a temporary HOME; only `https.request` is stubbed.
 */
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const querystring = require('querystring');

const ORIGINAL_ENV = { ...process.env };
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-client-id-'));
const OLD_ID = '11111111-2222-3333-4444-aaaaaaaaaaaa';
const NEW_ID = '99999999-2222-3333-4444-bbbbbbbbbbbb';
process.env.HOME = HOME;
process.env.OUTLOOK_DEBUG = 'true';
process.env.OUTLOOK_CLIENT_ID = NEW_ID;

jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
}));

const { tokenStorage } = require('../../auth');
const TokenStorage = require('../../auth/token-storage');
const { callGraphAPI } = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const TOKEN_PATH = path.join(HOME, '.outlook-assistant-tokens.json');
const MINUTE = 60 * 1000;

const writeSession = (overrides = {}) =>
  fs.writeFileSync(
    TOKEN_PATH,
    JSON.stringify({
      access_token: 'access-A',
      refresh_token: 'refresh-A',
      auth_method: 'device-code',
      granted_scopes: ['Mail.Read'],
      expires_at: Date.now() - 1000,
      a_later_field: 'kept',
      ...overrides,
    })
  );
const saved = () => JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));

async function call(name, args) {
  const result = await createRequestHandler(TOOLS)({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  return { text: result.content[0].text, isError: Boolean(result.isError) };
}

/** Forms sent to the sign-in service, and everything logged. */
let sent;
let logged;
/** Answers each form: [status, body]. */
let answer;

beforeEach(() => {
  process.env.OUTLOOK_CLIENT_ID = NEW_ID;
  sent = [];
  logged = '';
  const record = (...parts) => {
    logged += `${parts.map(String).join(' ')}\n`;
  };
  jest.spyOn(console, 'error').mockImplementation(record);
  jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    record(chunk);
    return true;
  });
  callGraphAPI.mockReset().mockResolvedValue({ mail: 'jane@example.com' });
  tokenStorage.forgetCachedSession();
  answer = (form) =>
    form.scope && !form.grant_type
      ? [
          200,
          {
            user_code: 'NEWCODE',
            device_code: 'device-code',
            verification_uri: 'https://microsoft.com/devicelogin',
            expires_in: 900,
            interval: 0.01,
          },
        ]
      : [
          200,
          {
            access_token: 'access-B',
            refresh_token: 'refresh-B',
            expires_in: 3600,
            scope: 'Mail.Read',
          },
        ];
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
        const [statusCode, reply] = answer(form);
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
  for (const name of fs.readdirSync(HOME)) fs.rmSync(path.join(HOME, name));
});

afterAll(() => {
  process.env = ORIGINAL_ENV;
  fs.rmSync(HOME, { recursive: true, force: true });
});

const CHANGED = /client\) ID has changed since the last sign-in/;

describe('an expired session issued to another client ID', () => {
  beforeEach(() => writeSession({ client_id: OLD_ID }));

  test.each([
    ['search-emails', { query: 'x' }],
    ['list-events', {}],
    ['send-email', { to: 'a@example.com', subject: 's', body: 'b' }],
    ['auth', { action: 'status' }],
  ])('%s %j says so and asks for a sign-in', async (name, args) => {
    const { text, isError } = await call(name, args);
    expect(isError).toBe(true);
    expect(text).toMatch(CHANGED);
    expect(text).toMatch(/Next step: .*action=authenticate/);
    expect(text).not.toMatch(/still signed in/i);
    expect(sent).toEqual([]);
    // The IDs appear neither in the answer nor in the logs.
    expect(text + logged).not.toMatch(/aaaaaaaaaaaa|bbbbbbbbbbbb/);
    expect(logged).toMatch(/CLIENT_ID_CHANGED/);
  });

  test('auth action=about says so, not "still signed in"', async () => {
    const { text } = await call('auth', { action: 'about' });
    expect(text).toMatch(CHANGED);
    expect(text).not.toMatch(/still signed in/i);
    expect(text).not.toMatch(/aaaaaaaaaaaa|bbbbbbbbbbbb/);
  });

  test('authenticate starts a sign-in without force, which ends it', async () => {
    const start = await call('auth', { action: 'authenticate' });
    expect(start.text).toContain('NEWCODE');
    const end = await call('auth', { action: 'device-code-complete' });
    expect(end.text).toMatch(/Authentication successful/);
    expect(saved()).toMatchObject({
      access_token: 'access-B',
      client_id: NEW_ID,
    });
    expect((await call('auth', { action: 'status' })).text).toMatch(
      /^Authenticated and ready/
    );
  });

  test('nothing is lost: with the earlier client ID it is renewed', async () => {
    const before = fs.readFileSync(TOKEN_PATH, 'utf8');
    await call('auth', { action: 'status' });
    expect(fs.readFileSync(TOKEN_PATH, 'utf8')).toBe(before);
    process.env.OUTLOOK_CLIENT_ID = OLD_ID;
    expect((await call('auth', { action: 'status' })).text).toMatch(
      /^Authenticated and ready/
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      client_id: OLD_ID,
      refresh_token: 'refresh-A',
    });
  });

  test('a sign-in another process saved meanwhile is used', async () => {
    await tokenStorage.getTokens();
    writeSession({
      access_token: 'access-C',
      refresh_token: 'refresh-C',
      expires_at: Date.now() + 60 * MINUTE,
      client_id: NEW_ID,
    });
    expect(await tokenStorage.refreshAccessToken()).toBe('access-C');
  });
});

test.each([
  ['an hour', 60],
  // Within the time in which a session is normally renewed early.
  ['2 minutes', 2],
])('an access token good for %s keeps working', async (_name, minutes) => {
  writeSession({
    client_id: OLD_ID,
    expires_at: Date.now() + minutes * MINUTE,
  });
  expect(await tokenStorage.getValidAccessToken()).toBe('access-A');
  expect(sent).toEqual([]);
});

describe('while the access token of the earlier client ID still works', () => {
  const LINES = /client\) ID has changed since the last sign-in/g;
  const session = (client_id) =>
    writeSession({ client_id, expires_at: Date.now() + 60 * MINUTE });

  test.each(['status', 'about'])(
    'auth action=%s says so once',
    async (action) => {
      session(OLD_ID);
      const { text, isError } = await call('auth', { action });
      expect(isError).toBe(false);
      expect(text).toMatch(/Authenticated and ready|Mailbox \| jane@example/);
      expect(text.match(LINES)).toHaveLength(1);
      expect(text).toMatch(/action=authenticate force=true/);
      expect(text + logged).not.toMatch(/aaaaaaaaaaaa|bbbbbbbbbbbb/);
    }
  );

  test.each([
    ['the current ID', NEW_ID],
    ['none recorded', undefined],
  ])('nothing is said with %s', async (_name, id) => {
    session(id);
    for (const action of ['status', 'about']) {
      expect((await call('auth', { action })).text).not.toMatch(LINES);
    }
  });

  test('about says so during a Graph outage too', async () => {
    session(OLD_ID);
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error('API call failed with status 503: x'), {
        status: 503,
      })
    );
    const { text } = await call('auth', { action: 'about' });
    expect(text.match(LINES)).toHaveLength(1);
  });

  test('about says it once when that token has expired', async () => {
    writeSession({ client_id: OLD_ID });
    const { text } = await call('auth', { action: 'about' });
    expect(text.match(LINES)).toHaveLength(1);
  });
});

test('the same ID in another case or with spaces is not a change', async () => {
  writeSession({ client_id: ` ${NEW_ID.toUpperCase()} ` });
  expect(await tokenStorage.getValidAccessToken()).toBe('access-B');
});

test('with no client ID configured, status still says to supply one', async () => {
  writeSession({ client_id: OLD_ID });
  delete process.env.OUTLOOK_CLIENT_ID;
  answer = () => [400, { error: 'invalid_request' }];
  expect((await call('auth', { action: 'status' })).text).toMatch(
    /No Azure Application \(client\) ID is configured/
  );
});

describe('a token file without a client ID', () => {
  test('is refreshed with the current one, which is then recorded', async () => {
    writeSession();
    expect(await tokenStorage.getValidAccessToken()).toBe('access-B');
    expect(sent[0]).toMatchObject({
      client_id: NEW_ID,
      refresh_token: 'refresh-A',
    });
    expect(saved()).toMatchObject({
      client_id: NEW_ID,
      auth_method: 'device-code',
      granted_scopes: ['Mail.Read'],
      a_later_field: 'kept',
    });
  });

  test.each([
    ['rejected', [400, { error: 'invalid_grant' }]],
    ['not answered', [503, {}]],
  ])('gains none when the refresh is %s', async (_name, reply) => {
    writeSession();
    const before = fs.readFileSync(TOKEN_PATH, 'utf8');
    answer = () => reply;
    tokenStorage.config.refreshConflictWaitMs = 10;
    await tokenStorage.getValidAccessToken().catch(() => {});
    expect(fs.readFileSync(TOKEN_PATH, 'utf8')).toBe(before);
  });

  test('gains none while its access token is still good', async () => {
    writeSession({ expires_at: Date.now() + 60 * MINUTE });
    await tokenStorage.getValidAccessToken();
    expect(saved()).not.toHaveProperty('client_id');
  });
});

test('a code issued to the earlier client ID saves that one', async () => {
  process.env.OUTLOOK_CLIENT_ID = OLD_ID;
  await call('auth', { action: 'authenticate', force: true });
  process.env.OUTLOOK_CLIENT_ID = NEW_ID;
  await call('auth', { action: 'device-code-complete' });
  expect(sent.at(-1).client_id).toBe(OLD_ID);
  expect(saved().client_id).toBe(OLD_ID);
});

test('an exchanged authorisation code records it too', async () => {
  const started = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(started);
  const storage = new TokenStorage({
    tokenStorePath: TOKEN_PATH,
    clientSecret: 'secret',
  });
  const exchange = storage.exchangeCodeForTokens('code');
  clock.mockReturnValue(started + 100);
  await exchange;
  expect(saved().client_id).toBe(NEW_ID);
  expect(saved()).toMatchObject({
    sign_in_started_at: started,
    sign_in_completed_at: started + 100,
  });
});

test('refresh keeps the original sign-in times (#550)', async () => {
  const started = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(started);
  await call('auth', { action: 'authenticate', force: true });
  clock.mockReturnValue(started + 1000);
  await call('auth', { action: 'device-code-complete' });
  clock.mockReturnValue(started + 3600000);
  await call('auth', { action: 'status' });
  expect(sent.at(-1).grant_type).toBe('refresh_token');
  expect(saved()).toMatchObject({
    sign_in_started_at: started,
    sign_in_completed_at: started + 1000,
  });
});
