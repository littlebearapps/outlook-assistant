/**
 * A token endpoint that accepts the connection and never answers (#428). The
 * refresh gives up, the next call can try again, and the user is told the
 * sign-in service is unreachable, not that their session has expired.
 *
 * The silent endpoint is a real local TCP server, so the timeout is tested
 * from the connection onwards.
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ORIGINAL_HOME = process.env.HOME;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-refresh-timeout-'));
process.env.HOME = HOME;
process.env.OUTLOOK_CLIENT_ID = 'test-client-id';

const https = require('https');
const TokenStorage = require('../../auth/token-storage');
const { tokenStorage: shared } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const TOKEN_PATH = path.join(HOME, '.outlook-assistant-tokens.json');
const TIMEOUT_MS = 100;
const NEXT_STEP = /Next step: You are still signed in/;

let server;
let connections;

beforeAll(async () => {
  server = net.createServer((socket) => {
    connections.push(socket);
    socket.on('error', () => {});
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

const EXPIRED = {
  access_token: 'expired',
  refresh_token: 'refresh-1',
  auth_method: 'device-code',
  expires_at: Date.now() - 1000,
};

const silentEndpoint = () => `https://127.0.0.1:${server.address().port}/token`;

beforeEach(() => {
  connections = [];
  jest.spyOn(console, 'error').mockImplementation(() => {});
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(EXPIRED));
});

afterEach(() => {
  for (const socket of connections) socket.destroy();
  jest.restoreAllMocks();
});

function newStorage() {
  return new TokenStorage({
    clientId: 'id',
    tokenStorePath: TOKEN_PATH,
    tokenEndpoint: silentEndpoint(),
    tokenRequestTimeoutMs: TIMEOUT_MS,
  });
}

test('rejects every waiting caller with a sign-in-service error', async () => {
  const storage = newStorage();
  const results = await Promise.allSettled([
    storage.getValidAccessToken(),
    storage.getValidAccessToken(),
  ]);
  for (const { status, reason } of results) {
    expect(status).toBe('rejected');
    expect(reason.message).toMatch(/did not answer in time/);
    expect(reason.code).toBe('ETIMEDOUT');
  }
  expect(connections).toHaveLength(1);
});

test('leaves the token file alone and lets the next call try again', async () => {
  const storage = newStorage();
  await expect(storage.getValidAccessToken()).rejects.toThrow();
  expect(JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'))).toEqual(EXPIRED);

  jest.spyOn(https, 'request').mockImplementation((_url, _options, cb) => ({
    on() {},
    write() {},
    destroy() {},
    end() {
      cb({
        statusCode: 200,
        on(event, fn) {
          if (event === 'data') {
            fn(JSON.stringify({ access_token: 'fresh', expires_in: 3600 }));
          }
          if (event === 'end') fn();
        },
      });
    },
  }));
  await expect(storage.getValidAccessToken()).resolves.toBe('fresh');
});

test('an authorisation-code exchange gives up too', async () => {
  const storage = newStorage();
  storage.config.clientSecret = 'secret';
  await expect(storage.exchangeCodeForTokens('code')).rejects.toThrow(
    /did not answer in time/
  );
});

describe('through the tools', () => {
  const call = (name, args) =>
    createRequestHandler(TOOLS)({
      method: 'tools/call',
      params: { name, arguments: args },
      id: 1,
    });
  const textOf = (result) => result.content[0].text;

  beforeEach(() => {
    shared.tokens = null;
    shared.config.tokenEndpoint = silentEndpoint();
    shared.config.tokenRequestTimeoutMs = TIMEOUT_MS;
  });

  test.each([
    ['search-emails', { query: 'x' }],
    ['folders', { action: 'list' }],
    ['list-events', {}],
    ['manage-rules', { action: 'list' }],
    ['send-email', { to: 'a@example.com', subject: 's', body: 'b' }],
  ])('%s says to retry, not to sign in', async (name, args) => {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/did not answer in time/);
    expect(textOf(result)).toMatch(NEXT_STEP);
    expect(textOf(result)).not.toMatch(
      /Authentication required|action=authenticate/
    );
  });

  test('auth action=status is an error with a next step, not "Not authenticated"', async () => {
    // status builds its own TokenStorage; give it the error a real one throws.
    const error = await newStorage()
      .getValidAccessToken()
      .catch((e) => e);
    jest
      .spyOn(TokenStorage.prototype, 'getValidAccessToken')
      .mockRejectedValue(error);
    const result = await call('auth', { action: 'status' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(NEXT_STEP);
    expect(textOf(result)).not.toMatch(/Not authenticated/);
  });

  test('auth action=about says the user is still signed in', async () => {
    const text = textOf(await call('auth', { action: 'about' }));
    expect(text).toMatch(/Mailbox \| Couldn't read the mailbox \(ETIMEDOUT\)/);
    expect(text).toMatch(/Still signed in, so don't re-authenticate/);
  });
});
