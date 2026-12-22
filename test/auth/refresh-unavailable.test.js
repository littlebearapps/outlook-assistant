/**
 * A token refresh that fails because the sign-in service is unreachable or
 * having problems says nothing about the session (#428): the user is told to
 * try again, not to sign in. Only a rejection by Microsoft is a sign-out.
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ORIGINAL_HOME = process.env.HOME;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-refresh-down-'));
process.env.HOME = HOME;
process.env.OUTLOOK_CLIENT_ID = 'test-client-id';

const https = require('https');
const { tokenStorage } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const TOKEN_PATH = path.join(HOME, '.outlook-assistant-tokens.json');

let server;
let reply;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => reply(res));
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
});

afterAll(() => {
  server.close();
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(HOME, { recursive: true, force: true });
});

/** A reply with this status and body. */
const send = (status, body) => (res) => {
  res.writeHead(status);
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
/** A socket error, as Node reports it. */
const socketError = (code) => {
  https.request.mockImplementation(() => {
    const handlers = {};
    return {
      on: (event, fn) => (handlers[event] = fn),
      write() {},
      destroy() {},
      end: () =>
        setImmediate(() =>
          handlers.error(Object.assign(new Error(`${code} x`), { code }))
        ),
    };
  });
};

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest
    .spyOn(https, 'request')
    .mockImplementation((_url, { method, headers }, cb) =>
      http.request(
        { host: '127.0.0.1', port: server.address().port, method, headers },
        cb
      )
    );
  tokenStorage.forgetCachedSession();
  fs.writeFileSync(
    TOKEN_PATH,
    JSON.stringify({
      access_token: 'expired',
      refresh_token: 'refresh-1',
      auth_method: 'device-code',
      expires_at: Date.now() - 1000,
    })
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.OUTLOOK_MAX_EMAILS_PER_SESSION;
});

async function call(name, args) {
  const result = await createRequestHandler(TOOLS)({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  return { text: result.content[0].text, isError: Boolean(result.isError) };
}

const UNREACHABLE = /couldn't be reached/;
const PROBLEMS = /is having problems/;
const NEXT_STEP = /Next step: You are still signed in, so do not re-auth/;
const SIGN_IN = /Authentication required|Not authenticated|action=authenticate/;

const FAILURES = [
  ['ENOTFOUND', () => socketError('ENOTFOUND'), UNREACHABLE],
  ['ECONNREFUSED', () => socketError('ECONNREFUSED'), UNREACHABLE],
  ['ECONNRESET', () => socketError('ECONNRESET'), UNREACHABLE],
  ['ENETUNREACH', () => socketError('ENETUNREACH'), UNREACHABLE],
  [
    'a connection dropped mid-reply',
    () => {
      reply = (res) => {
        res.writeHead(200, { 'Content-Length': 100 });
        res.write('{', () => res.destroy());
      };
    },
    UNREACHABLE,
  ],
  [
    'a 503 page',
    () => (reply = send(503, '<html>Service Unavailable</html>')),
    PROBLEMS,
  ],
  [
    'a 500 with an OAuth error',
    () => (reply = send(500, { error: 'server_error' })),
    PROBLEMS,
  ],
  ['a 429', () => (reply = send(429, {})), PROBLEMS],
  [
    'a 401 page from a proxy',
    () => (reply = send(401, '<html>Log in to the proxy</html>')),
    PROBLEMS,
  ],
  ['a 200 without tokens', () => (reply = send(200, {})), PROBLEMS],
  ['a 200 that is not JSON', () => (reply = send(200, 'x')), PROBLEMS],
];

describe.each(FAILURES)('%s', (_name, fail, message) => {
  test.each([
    ['search-emails', { query: 'x' }],
    ['list-events', {}],
    ['send-email', { to: 'a@example.com', subject: 's', body: 'b' }],
    ['auth', { action: 'status' }],
    ['auth', { action: 'authenticate' }],
  ])('%s %j says to try again, not to sign in', async (tool, args) => {
    fail();
    const { text, isError } = await call(tool, args);
    expect(isError).toBe(true);
    expect(text).toMatch(message);
    expect(text).toMatch(NEXT_STEP);
    expect(text).not.toMatch(SIGN_IN);
  });
});

test('auth action=about says still signed in, with the reason', async () => {
  socketError('ENOTFOUND');
  expect((await call('auth', { action: 'about' })).text).toMatch(
    /Couldn't read the mailbox \(ENOTFOUND\)\. Still signed in/
  );
  reply = send(503, 'x');
  https.request.mockImplementation((_url, { method, headers }, cb) =>
    http.request(
      { host: '127.0.0.1', port: server.address().port, method, headers },
      cb
    )
  );
  expect((await call('auth', { action: 'about' })).text).toMatch(
    /Couldn't read the mailbox \(503 ServiceUnavailable\)\. Still signed in/
  );
});

test('no session-limit slot is used up (#431)', async () => {
  process.env.OUTLOOK_MAX_EMAILS_PER_SESSION = '1';
  reply = send(503, 'x');
  const mail = { to: 'a@example.com', subject: 's', body: 'b' };
  for (let attempt = 0; attempt < 3; attempt++) {
    expect((await call('send-email', mail)).text).toMatch(PROBLEMS);
  }
});

test('the next call works once the service is back', async () => {
  reply = send(503, 'x');
  await call('auth', { action: 'status' });
  reply = send(200, { access_token: 'new', expires_in: 3600 });
  expect((await call('auth', { action: 'status' })).text).toMatch(
    /^Authenticated and ready/
  );
});

test('a rejected refresh token still says to sign in', async () => {
  reply = send(400, {
    error: 'invalid_grant',
    error_description: 'AADSTS700082: expired',
  });
  tokenStorage.config.refreshConflictWaitMs = 10;
  expect((await call('auth', { action: 'status' })).text).toBe(
    'Not authenticated'
  );
  expect((await call('list-events', {})).text).toMatch(
    /^Authentication required/
  );
});
