/**
 * Which environment variable supplies the client secret (#426). Browser
 * sign-in accepts the legacy MS_CLIENT_SECRET, so the refresh that follows
 * has to send it too: an empty client_secret fails with AADSTS7000218 and
 * signs the user out after an hour.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const querystring = require('querystring');

const SAVED_ENV = { ...process.env };
let home;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-client-secret-'));
  process.env.HOME = home;
  process.env.OUTLOOK_CLIENT_ID = 'test-client-id';
  delete process.env.USE_TEST_MODE;
  delete process.env.OUTLOOK_CLIENT_SECRET;
  delete process.env.MS_CLIENT_SECRET;
  jest.resetModules();
});

afterEach(() => {
  process.env = { ...SAVED_ENV };
  fs.rmSync(home, { recursive: true, force: true });
  jest.restoreAllMocks();
});

const secret = () => require('../../config').AUTH_CONFIG.clientSecret;

test('uses OUTLOOK_CLIENT_SECRET when both are set', () => {
  process.env.OUTLOOK_CLIENT_SECRET = 'new-name';
  process.env.MS_CLIENT_SECRET = 'legacy-name';
  expect(secret()).toBe('new-name');
});

test('falls back to the legacy MS_CLIENT_SECRET', () => {
  process.env.MS_CLIENT_SECRET = 'legacy-name';
  expect(secret()).toBe('legacy-name');
});

test('is an empty string when neither is set', () => {
  expect(secret()).toBe('');
});

test('a browser-flow refresh through the shared session sends MS_CLIENT_SECRET', async () => {
  process.env.MS_CLIENT_SECRET = 'legacy-name';
  fs.writeFileSync(
    path.join(home, '.outlook-assistant-tokens.json'),
    JSON.stringify({
      access_token: 'old',
      refresh_token: 'r1',
      expires_at: Date.now() - 1000,
    })
  );
  let body;
  const https = require('https');
  jest.spyOn(https, 'request').mockImplementation((_url, _options, cb) => ({
    on() {},
    write(data) {
      body = querystring.parse(data);
    },
    end() {
      cb({
        statusCode: 200,
        on(event, fn) {
          if (event === 'data') {
            fn(JSON.stringify({ access_token: 'new', expires_in: 3600 }));
          }
          if (event === 'end') fn();
        },
      });
    },
  }));

  const { ensureAuthenticated } = require('../../auth');
  await expect(ensureAuthenticated()).resolves.toBe('new');
  expect(body.client_secret).toBe('legacy-name');
});
