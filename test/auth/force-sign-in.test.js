/**
 * `auth action=authenticate` with and without `force` (#430). Without it, a
 * session that works is reported and kept. With it, any pending device code
 * is dropped and a new sign-in starts, but the old session keeps working
 * until the new one is completed.
 */
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

const ORIGINAL_HOME = process.env.HOME;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-force-'));
process.env.HOME = HOME;
process.env.OUTLOOK_CLIENT_ID = '11111111-2222-3333-4444-555555555555';

jest.mock('../../auth/device-code', () => ({
  ...jest.requireActual('../../auth/device-code'),
  initiateDeviceCodeFlow: jest.fn(),
  pollForToken: jest.fn(),
}));
jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
}));

const { ensureAuthenticated, tokenStorage } = require('../../auth');
const { withTokenFileLock } = require('../../auth/token-file');
const {
  initiateDeviceCodeFlow,
  pollForToken,
} = require('../../auth/device-code');
const { callGraphAPI } = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const TOKEN_PATH = path.join(HOME, '.outlook-assistant-tokens.json');
const PENDING_PATH = path.join(HOME, '.outlook-assistant-pending-auth.json');

async function auth(args) {
  const result = await createRequestHandler(TOOLS)({
    method: 'tools/call',
    params: { name: 'auth', arguments: args },
    id: 1,
  });
  return { text: result.content[0].text, isError: Boolean(result.isError) };
}

const signedIn = (overrides = {}) =>
  fs.writeFileSync(
    TOKEN_PATH,
    JSON.stringify({
      access_token: 'access-A',
      refresh_token: 'refresh-A',
      expires_at: Date.now() + 3600 * 1000,
      ...overrides,
    })
  );
const pending = (deviceCode) =>
  fs.writeFileSync(
    PENDING_PATH,
    JSON.stringify({
      deviceCode,
      interval: 0,
      expiresAt: Date.now() + 900 * 1000,
    })
  );
const pendingCode = () =>
  JSON.parse(fs.readFileSync(PENDING_PATH, 'utf8')).deviceCode;

const savedEnv = { ...process.env };

beforeEach(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  tokenStorage.forgetCachedSession();
  callGraphAPI.mockReset().mockResolvedValue({
    displayName: 'Jane',
    mail: 'jane@example.com',
  });
  initiateDeviceCodeFlow.mockReset().mockResolvedValue({
    userCode: 'NEWCODE',
    deviceCode: 'new-device-code',
    verificationUri: 'https://microsoft.com/devicelogin',
    expiresIn: 900,
    interval: 0,
  });
  pollForToken.mockReset().mockResolvedValue({
    access_token: 'access-B',
    refresh_token: 'refresh-B',
    expires_in: 3600,
    scope: 'Mail.Read',
  });
});

afterEach(async () => {
  // Clear any code still held in memory.
  pollForToken.mockRejectedValue(new Error('cleanup'));
  await auth({ action: 'device-code-complete' });
  jest.restoreAllMocks();
  process.env = { ...savedEnv };
  for (const name of fs.readdirSync(HOME)) fs.rmSync(path.join(HOME, name));
});

afterAll(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(HOME, { recursive: true, force: true });
});

describe('without force', () => {
  test('a working session is reported, and no sign-in starts', async () => {
    signedIn();
    const { text, isError } = await auth({ action: 'authenticate' });
    expect(isError).toBe(false);
    expect(text).toMatch(/Already signed in as Jane <jane@example\.com>/);
    expect(text).toMatch(/force=true/);
    expect(initiateDeviceCodeFlow).not.toHaveBeenCalled();
    expect(fs.existsSync(PENDING_PATH)).toBe(false);
  });

  test('the same for the browser method', async () => {
    signedIn();
    const { text } = await auth({ action: 'authenticate', method: 'browser' });
    expect(text).toMatch(/Already signed in/);
    expect(text).not.toMatch(/localhost:3333/);
  });

  test('signs in when nobody is signed in', async () => {
    const { text } = await auth({ action: 'authenticate' });
    expect(text).toContain('NEWCODE');
  });

  test('signs in when Microsoft Graph rejects the token', async () => {
    // Tools then say "sign in with action=authenticate"; that has to work.
    signedIn();
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error('UNAUTHORIZED'), { status: 401 })
    );
    const { text } = await auth({ action: 'authenticate' });
    expect(text).toContain('NEWCODE');
  });

  test('a Graph outage does not count as signed out', async () => {
    signedIn();
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error('API call failed with status 503: x'), {
        status: 503,
      })
    );
    const { text } = await auth({ action: 'authenticate' });
    expect(text).toMatch(/Already signed in, so/);
    expect(initiateDeviceCodeFlow).not.toHaveBeenCalled();
  });

  test('a new client ID needs a new sign-in', async () => {
    signedIn();
    delete process.env.OUTLOOK_CLIENT_ID;
    const { text } = await auth({
      action: 'authenticate',
      clientId: '99999999-2222-3333-4444-555555555555',
    });
    expect(text).toContain('NEWCODE');
  });

  test('so does the same client ID again, if the first code went unused', async () => {
    signedIn();
    delete process.env.OUTLOOK_CLIENT_ID;
    const args = {
      action: 'authenticate',
      clientId: '99999999-2222-3333-4444-555555555555',
    };
    await auth(args);
    initiateDeviceCodeFlow.mockClear();
    const { text } = await auth(args);
    expect(text).toContain('NEWCODE');
    expect(initiateDeviceCodeFlow).toHaveBeenCalledTimes(1);
  });

  test('"Already signed in" covers a client ID changed in the environment', async () => {
    signedIn();
    const { text } = await auth({ action: 'authenticate' });
    expect(text).toMatch(/changed client ID/);
  });
});

describe('with force', () => {
  const force = { action: 'authenticate', force: true };

  describe('a device code still being polled when starting over (#550)', () => {
    let start;
    let clock;
    let finish;
    let result;

    beforeEach(async () => {
      process.env.OUTLOOK_DEBUG = 'true';
      start = Date.now();
      clock = jest.spyOn(Date, 'now').mockReturnValue(start);
      signedIn();
      expect(await ensureAuthenticated()).toBe('access-A');
      await auth(force);
      await new Promise((polling) => {
        pollForToken.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = () =>
                resolve({
                  access_token: 'discarded-access',
                  refresh_token: 'discarded-refresh',
                  expires_in: 3600,
                });
              polling();
            })
        );
        result = auth({ action: 'device-code-complete' });
      });
      clock.mockReturnValue(start + 100);
      await auth({ ...force, method: 'browser' });
      clock.mockReturnValue(start + 200);
    });

    test.each([
      ['after the code', 150],
      ['before the code but completed after the drop', -50],
    ])('keeps a browser sign-in started %s', async (_name, offset) => {
      signedIn({
        access_token: 'browser',
        sign_in_started_at: start + offset,
        sign_in_completed_at: start + 200,
      });
      const before = fs.readFileSync(TOKEN_PATH, 'utf8');
      const write = jest.spyOn(fs, 'writeFileSync');
      finish();
      const { text, isError } = await result;
      expect(isError).toBe(true);
      expect(text).toMatch(/older device code/i);
      expect(text).toMatch(/newer browser sign-in/i);
      expect(text).toMatch(/kept.*auth action=status/i);
      expect(text).not.toMatch(/in use/i);
      expect(text).toMatch(/auth action=authenticate force=true.*finish only/i);
      expect(text + JSON.stringify(console.error.mock.calls)).not.toContain(
        'discarded-'
      );
      expect(write).not.toHaveBeenCalled();
      expect(fs.readFileSync(TOKEN_PATH, 'utf8')).toBe(before);
      expect(fs.existsSync(PENDING_PATH)).toBe(false);
      await auth({ action: 'about' });
      expect(callGraphAPI.mock.calls.at(-1)[0]).toBe('browser');
    });

    test.each([
      ['future start', 300, -10],
      ['future completion', -100, 300],
      ['both in the future', 300, 400],
      ['older session', -100, -10],
    ])('ignores unreliable sign-in times (%s)', async (_kind, began, ended) => {
      signedIn({
        sign_in_started_at: start + began,
        sign_in_completed_at: start + ended,
      });
      finish();
      const { text, isError } = await result;
      expect(isError).toBe(false);
      expect(text).not.toMatch(/replaced|action=about/i);
      expect(JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8')).access_token).toBe(
        'discarded-access'
      );
    });

    test('checks the session saved while waiting for the lock (#550)', async () => {
      await withTokenFileLock(TOKEN_PATH, async () => {
        const { openSync } = fs;
        await new Promise((waiting) => {
          jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
            if (file === `${TOKEN_PATH}.lock`) waiting();
            return openSync(file, ...args);
          });
          finish();
        });
        signedIn({
          access_token: 'browser',
          sign_in_started_at: start + 150,
          sign_in_completed_at: start + 200,
        });
      });
      expect((await result).isError).toBe(true);
      expect(await ensureAuthenticated()).toBe('browser');
    });

    test.each(['legacy', 'deleted', 'damaged', 'unreadable', 'earlier'])(
      'still saves when no later sign-in is known (%s)',
      async (kind) => {
        if (kind === 'deleted') fs.rmSync(TOKEN_PATH);
        if (kind === 'damaged') fs.writeFileSync(TOKEN_PATH, '{');
        if (kind === 'earlier') {
          signedIn({
            sign_in_started_at: start - 100,
            sign_in_completed_at: start + 50,
          });
        }
        if (kind === 'unreadable') {
          jest
            .spyOn(fs.promises, 'readFile')
            .mockRejectedValue(
              Object.assign(new Error('permission denied'), { code: 'EACCES' })
            );
        }
        finish();
        expect((await result).isError).toBe(false);
        expect(JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'))).toMatchObject({
          access_token: 'discarded-access',
          sign_in_started_at: start,
          sign_in_completed_at: start + 200,
        });
      }
    );
  });

  test('starts a sign-in over a working session', async () => {
    signedIn();
    const { text } = await auth(force);
    expect(text).toContain('NEWCODE');
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('keeps the old session usable', async () => {
    signedIn();
    expect(await ensureAuthenticated()).toBe('access-A');
    const before = fs.readFileSync(TOKEN_PATH, 'utf8');
    await auth(force);
    // Never completed: nothing is lost.
    expect(fs.readFileSync(TOKEN_PATH, 'utf8')).toBe(before);
    expect(await ensureAuthenticated()).toBe('access-A');
  });

  describe('when the old session is only in memory', () => {
    const TOKENS = JSON.stringify({
      access_token: 'access-A2',
      refresh_token: 'refresh-A2',
      expires_in: 3600,
    });
    let posts;

    /** Session A is refreshed to A2, which the full disk can't take. */
    async function unsavedSession(times) {
      signedIn({ expires_at: Date.now() - 1000, ...times });
      posts = 0;
      jest.spyOn(https, 'request').mockImplementation((_url, _options, cb) => ({
        on() {},
        write() {},
        end() {
          posts += 1;
          cb({
            statusCode: posts === 1 ? 200 : 400, // Single-use refresh token
            on(event, fn) {
              if (event === 'data') {
                fn(posts === 1 ? TOKENS : '{"error":"invalid_grant"}');
              }
              if (event === 'end') fn();
            },
          });
        },
      }));
      const full = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      });
      expect(await ensureAuthenticated()).toBe('access-A2');
      return () => full.mockRestore();
    }

    test('discarding an older code keeps the unsaved refresh (#550)', async () => {
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      await auth(force);
      let finish;
      let result;
      await new Promise((polling) => {
        pollForToken.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = () =>
                resolve({ access_token: 'late', expires_in: 3600 });
              polling();
            })
        );
        result = auth({ action: 'device-code-complete' });
      });
      clock.mockReturnValue(now + 100);
      await auth({ ...force, method: 'browser' });
      clock.mockReturnValue(now + 200);
      const restore = await unsavedSession({
        sign_in_started_at: now + 100,
        sign_in_completed_at: now + 200,
      });
      finish();
      expect((await result).text).toMatch(/discarded/);
      restore();
      await auth({ action: 'about' });
      expect(callGraphAPI.mock.calls.at(-1)?.[0]).toBe('access-A2');
      expect(posts).toBe(1);
    });

    test('it works until the new sign-in is completed, and not after', async () => {
      const restore = await unsavedSession();
      expect((await auth(force)).text).toContain('NEWCODE');
      expect((await auth(force)).text).toContain('NEWCODE');
      expect(initiateDeviceCodeFlow).toHaveBeenCalledTimes(2);
      expect(await ensureAuthenticated()).toBe('access-A2');
      expect(posts).toBe(1);

      restore();
      await auth({ action: 'device-code-complete' });
      expect(await ensureAuthenticated()).toBe('access-B');
      expect(JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'))).toMatchObject({
        access_token: 'access-B',
      });
    });

    test('it still works if the new sign-in cannot be saved either', async () => {
      await unsavedSession();
      await auth(force);
      expect((await auth({ action: 'device-code-complete' })).isError).toBe(
        true
      );
      expect(await ensureAuthenticated()).toBe('access-A2');
    });

    test('a browser sign-in saved by the auth server replaces it', async () => {
      const restore = await unsavedSession();
      await auth({ ...force, method: 'browser' });
      restore();
      signedIn({ access_token: 'access-B', refresh_token: 'refresh-B' });
      expect(await ensureAuthenticated()).toBe('access-B');
    });

    test('the same when the file can no longer be read', async () => {
      signedIn();
      await ensureAuthenticated();
      const denied = jest
        .spyOn(fs.promises, 'readFile')
        .mockRejectedValue(
          Object.assign(new Error('permission denied'), { code: 'EACCES' })
        );
      await auth(force);
      expect(await ensureAuthenticated()).toBe('access-A');
      denied.mockRestore();
      await auth({ action: 'device-code-complete' });
      expect(await ensureAuthenticated()).toBe('access-B');
    });
  });

  test('an incomplete device-code reply is refused, with nothing pending', async () => {
    initiateDeviceCodeFlow.mockImplementation(
      jest.requireActual('../../auth/device-code').initiateDeviceCodeFlow
    );
    jest.spyOn(https, 'request').mockImplementation((_url, _options, cb) => ({
      on() {},
      write() {},
      end() {
        cb({
          statusCode: 200,
          on(event, fn) {
            if (event === 'data') fn('{"expires_in":900}');
            if (event === 'end') fn();
          },
        });
      },
    }));
    const { text, isError } = await auth(force);
    expect(isError).toBe(true);
    expect(text).toMatch(/incomplete reply/);
    expect(text).not.toMatch(/undefined|NaN/);
    expect(fs.existsSync(PENDING_PATH)).toBe(false);
  });

  test('the new session replaces the old one once completed', async () => {
    signedIn();
    await ensureAuthenticated();
    await auth(force);
    await auth({ action: 'device-code-complete' });
    expect(await ensureAuthenticated()).toBe('access-B');
  });

  test('replaces a pending device code', async () => {
    pending('old-device-code');
    await auth(force);
    expect(pendingCode()).toBe('new-device-code');
  });

  test('drops the pending code even when no new one can be had', async () => {
    pending('old-device-code');
    initiateDeviceCodeFlow.mockRejectedValue(new Error('timed out'));
    expect((await auth(force)).isError).toBe(true);
    expect(fs.existsSync(PENDING_PATH)).toBe(false);
    const { text } = await auth({ action: 'device-code-complete' });
    expect(text).toMatch(/No pending device code flow/);
    expect(pollForToken).not.toHaveBeenCalled();
  });

  test('drops a pending device code for a browser sign-in', async () => {
    pending('old-device-code');
    const { text } = await auth({ ...force, method: 'browser' });
    expect(text).toContain('localhost:3333');
    expect(fs.existsSync(PENDING_PATH)).toBe(false);
  });

  test('a refused client ID changes nothing', async () => {
    pending('old-device-code');
    const { isError } = await auth({ ...force, clientId: 'not-a-guid' });
    expect(isError).toBe(true);
    expect(pendingCode()).toBe('old-device-code');
  });
});
