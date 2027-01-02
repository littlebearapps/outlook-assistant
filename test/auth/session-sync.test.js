/**
 * Every server process and every sign-in shares one token file (#424). A
 * running process follows the file, and a refresh never overwrites a session
 * it didn't start from.
 *
 * Real files in a temporary HOME; only `https.request` is stubbed.
 */
jest.setTimeout(30_000);

const fs = require('fs');
const os = require('os');
const path = require('path');
const querystring = require('querystring');
const util = require('util');

const ORIGINAL_HOME = process.env.HOME;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-session-sync-'));
process.env.HOME = HOME;
process.env.OUTLOOK_CLIENT_ID = 'test-client-id';

const https = require('https');
const TokenStorage = require('../../auth/token-storage');
const { tokenStorage: shared } = require('../../auth');
const { handleCheckAuthStatus } = require('../../auth/tools');
const {
  withTokenFileLock,
  saveSignIn,
  saveRefresh,
} = require('../../auth/token-file');
const { writePrivateFile } = require('../../utils/private-file');

const TOKEN_PATH = path.join(HOME, '.outlook-assistant-tokens.json');
const LOCK_PATH = `${TOKEN_PATH}.lock`;
const HOUR = 3600 * 1000;

const session = (name, overrides = {}) => ({
  access_token: `access-${name}`,
  refresh_token: `refresh-${name}`,
  granted_scopes: [`Scope.${name}`],
  auth_method: 'device-code',
  expires_at: Date.now() + HOUR,
  ...overrides,
});
const expired = (name, overrides = {}) =>
  session(name, { expires_at: Date.now() - 1000, ...overrides });

const writeFile = (tokens) =>
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens));
/** As if the file was saved a while ago: a very new one is always read again. */
const ageFile = () => fs.utimesSync(TOKEN_PATH, new Date(0), new Date(0));
const readFile = () => JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));

/** Refresh tokens sent to the token endpoint, in order. */
let sent;
/** Called with each refresh token; returns { status, body }, maybe later. */
let answer;

/** Microsoft's answer to a refresh: a new pair, named after the old one. */
const rotated = (refreshToken) => ({
  status: 200,
  body: {
    access_token: `${refreshToken}>access`,
    refresh_token: `${refreshToken}>refresh`,
    expires_in: 3600,
  },
});
const rejected = () => ({
  status: 400,
  body: { error: 'invalid_grant', error_description: 'AADSTS70000: used' },
});

/** A promise and the function that resolves it. */
function gate() {
  let open;
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

function newProcess() {
  return new TokenStorage({
    tokenStorePath: TOKEN_PATH,
    refreshConflictWaitMs: 60,
  });
}

beforeEach(() => {
  sent = [];
  answer = rotated;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(https, 'request').mockImplementation((_url, _options, cb) => {
    let body;
    return {
      on() {},
      destroy() {},
      write(data) {
        body = data;
      },
      async end() {
        const refreshToken = querystring.parse(body).refresh_token;
        sent.push(refreshToken);
        const response = await answer(refreshToken);
        cb({
          statusCode: response.status,
          on(event, fn) {
            if (event === 'data') fn(JSON.stringify(response.body));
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
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(HOME, { recursive: true, force: true });
});

describe('following the file', () => {
  test('uses a new sign-in at the next call', async () => {
    writeFile(session('A'));
    const storage = newProcess();
    expect(await storage.getValidAccessToken()).toBe('access-A');

    writeFile(session('B'));
    expect(await storage.getValidAccessToken()).toBe('access-B');
    expect((await storage.getTokens()).granted_scopes).toEqual(['Scope.B']);
  });

  test('does not read the file again while it is unchanged', async () => {
    writeFile(session('A'));
    ageFile();
    const storage = newProcess();
    await storage.getValidAccessToken();
    const read = jest.spyOn(fs.promises, 'readFile');
    await storage.getValidAccessToken();
    await storage.getValidAccessToken();
    expect(read).not.toHaveBeenCalled();
  });

  test('a call that joins a check from before a sign-in checks again', async () => {
    writeFile(session('A'));
    ageFile();
    const storage = newProcess();
    await storage.getValidAccessToken();
    const { open, opened } = gate();
    const realStat = fs.promises.stat;
    const stat = jest
      .spyOn(fs.promises, 'stat')
      .mockImplementationOnce(async (...args) => {
        const before = await realStat(...args);
        await opened;
        return before;
      });
    const early = storage.getValidAccessToken();
    await saveSignIn(TOKEN_PATH, session('B'));
    const later = Array.from({ length: 20 }, () =>
      storage.getValidAccessToken()
    );
    open();
    await early;
    expect(new Set(await Promise.all(later))).toEqual(new Set(['access-B']));
    // The joined calls share one more check: its stat, and the load's.
    expect(stat.mock.calls.length).toBeLessThanOrEqual(3);
  });

  test('refreshes the new session, not the old one', async () => {
    writeFile(session('A'));
    const storage = newProcess();
    await storage.getValidAccessToken();
    storage.tokens.expires_at = Date.now() - 1000;

    writeFile(expired('B'));
    expect(await storage.getValidAccessToken()).toBe('refresh-B>access');
    expect(sent).toEqual(['refresh-B']);
    expect(readFile().granted_scopes).toEqual(['Scope.B']);
  });

  test('a deleted file means signed out', async () => {
    // `rm` of the token file is the documented way to sign out.
    writeFile(session('A'));
    const storage = newProcess();
    await storage.getValidAccessToken();
    fs.rmSync(TOKEN_PATH);
    expect(await storage.getValidAccessToken()).toBeNull();

    writeFile(session('B'));
    expect(await storage.getValidAccessToken()).toBe('access-B');
  });

  test.each([
    ['half-written', '{"access_token":"acc'],
    ['empty', ''],
    ['without tokens', '{}'],
  ])('a file that is %s keeps the working session', async (_label, text) => {
    writeFile(session('A'));
    const storage = newProcess();
    await storage.getValidAccessToken();
    fs.writeFileSync(TOKEN_PATH, text);
    expect(await storage.getValidAccessToken()).toBe('access-A');

    writeFile(session('B'));
    expect(await storage.getValidAccessToken()).toBe('access-B');
  });

  test('an unreadable file keeps the working session', async () => {
    writeFile(session('A'));
    const storage = newProcess();
    await storage.getValidAccessToken();
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    jest.spyOn(fs.promises, 'stat').mockRejectedValue(denied);
    expect(await storage.getValidAccessToken()).toBe('access-A');
  });

  test('a cold start waits out a write in progress', async () => {
    fs.writeFileSync(TOKEN_PATH, '{"access_token":"acc');
    setTimeout(() => writeFile(session('A')), 10);
    expect(await newProcess().getValidAccessToken()).toBe('access-A');
  });
});

/**
 * Two saves close together can leave the same inode, size and times: file
 * times move in ticks (4 ms on ext4, 2 s on FAT), and the second save may get
 * the inode the first one freed. Here every save within 2 s looks the same.
 */
describe('saves that leave the same file times and inode', () => {
  const TICK_NS = 2_000_000_000n;
  const coarse = (stat) => {
    stat.ino = 1n;
    stat.mtimeNs -= stat.mtimeNs % TICK_NS;
    stat.ctimeNs = stat.mtimeNs;
    return stat;
  };

  beforeEach(() => {
    const { stat } = fs.promises;
    const { statSync } = fs;
    jest
      .spyOn(fs.promises, 'stat')
      .mockImplementation(async (...args) => coarse(await stat(...args)));
    jest.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      const result = statSync(file, options);
      return options?.bigint ? coarse(result) : result;
    });
  });

  test('a new sign-in is used at the next call', async () => {
    writeFile(session('A'));
    const storage = newProcess();
    for (const name of ['A', 'B', 'C']) {
      await saveSignIn(TOKEN_PATH, session(name));
      expect(await storage.getValidAccessToken()).toBe(`access-${name}`);
    }
  });

  test('the old session is not refreshed', async () => {
    await saveSignIn(TOKEN_PATH, session('A'));
    const storage = newProcess();
    await storage.getValidAccessToken();
    storage.tokens.expires_at = Date.now() - 1000;
    await saveSignIn(TOKEN_PATH, expired('B'));
    expect(await storage.getValidAccessToken()).toBe('refresh-B>access');
    expect(sent).toEqual(['refresh-B']);
  });

  test('a refresh does not overwrite a sign-in saved while it checks', async () => {
    const old = expired('A');
    writeFile(old);
    const read = fs.promises.readFile;
    jest
      .spyOn(fs.promises, 'readFile')
      .mockImplementationOnce(async (...args) => {
        const before = await read(...args);
        writeFile(session('B'));
        return before;
      });
    const other = await saveRefresh(TOKEN_PATH, [old], session('A2'));
    expect(other?.tokens.access_token).toBe('access-B');
    expect(readFile().access_token).toBe('access-B');
  });
});

describe('a refresh never overwrites another session', () => {
  /** A process whose refresh of session A is waiting for its answer. */
  async function refreshInFlight(outcome = rotated) {
    writeFile(expired('A'));
    const { open, opened } = gate();
    answer = async (refreshToken) => {
      if (refreshToken !== 'refresh-A') return rotated(refreshToken);
      await opened;
      return outcome(refreshToken);
    };
    const storage = newProcess();
    const token = storage.getValidAccessToken();
    while (sent.length === 0) await new Promise(setImmediate);
    return { storage, token, finish: open };
  }

  test('a read overtaken by the refresh does not bring the old session back', async () => {
    const { storage, token, finish } = await refreshInFlight();
    const { open, opened } = gate();
    const read = fs.promises.readFile;
    let hasReadOld = false;
    jest
      .spyOn(fs.promises, 'readFile')
      .mockImplementationOnce(async (...args) => {
        const old = await read(...args);
        hasReadOld = true;
        await opened;
        return old;
      });
    const second = storage.getValidAccessToken();
    while (!hasReadOld) await new Promise(setImmediate);
    finish();
    expect(await token).toBe('refresh-A>access');
    open();
    expect(await second).toBe('refresh-A>access');
    expect(sent).toEqual(['refresh-A']); // Its refresh token is used up.
  });

  test('a sign-in that lands during the refresh wins', async () => {
    const { storage, token, finish } = await refreshInFlight();
    await saveSignIn(TOKEN_PATH, session('B'));
    finish();
    expect(await token).toBe('access-B');
    expect(readFile().access_token).toBe('access-B');
    expect(await storage.getValidAccessToken()).toBe('access-B');
  });

  test('a call made after the sign-in does not wait for the old refresh', async () => {
    const { storage, token, finish } = await refreshInFlight();
    await saveSignIn(TOKEN_PATH, session('B'));
    expect(await storage.getValidAccessToken()).toBe('access-B');
    finish();
    await token;
    expect(readFile().access_token).toBe('access-B');
  });

  test('a sign-in also wins when the old refresh is rejected', async () => {
    const { storage, token, finish } = await refreshInFlight(rejected);
    await saveSignIn(TOKEN_PATH, session('B'));
    finish();
    expect(await token).toBe('access-B');
    expect(await storage.getValidAccessToken()).toBe('access-B');
  });

  test('a newer session that has itself expired is refreshed', async () => {
    const { token, finish } = await refreshInFlight();
    await saveSignIn(TOKEN_PATH, expired('B'));
    finish();
    expect(await token).toBe('refresh-B>access');
    expect(readFile().refresh_token).toBe('refresh-B>refresh');
  });

  test('signing out during the refresh is not undone', async () => {
    const { storage, token, finish } = await refreshInFlight();
    fs.rmSync(TOKEN_PATH);
    finish();
    expect(await token).toBeNull();
    expect(fs.existsSync(TOKEN_PATH)).toBe(false);
    expect(await storage.getValidAccessToken()).toBeNull();
  });

  test('a damaged file is replaced by the refreshed session', async () => {
    const { token, finish } = await refreshInFlight();
    fs.writeFileSync(TOKEN_PATH, '{"access_tok');
    finish();
    expect(await token).toBe('refresh-A>access');
    expect(readFile().access_token).toBe('refresh-A>access');
  });

  // Without the lock (an unwritable folder), nothing else keeps others out.
  test('a sign-in saved between the check and the write wins', async () => {
    const old = expired('A');
    writeFile(old);
    const read = fs.promises.readFile;
    jest
      .spyOn(fs.promises, 'readFile')
      .mockImplementationOnce(async (...args) => {
        const before = await read(...args);
        writePrivateFile(TOKEN_PATH, JSON.stringify(session('B')));
        return before;
      });
    const other = await saveRefresh(TOKEN_PATH, [old], session('A2'));
    expect(other.tokens.access_token).toBe('access-B');
    expect(readFile().access_token).toBe('access-B');
  });

  test('a file that never stops changing is left alone', async () => {
    const old = expired('A');
    writeFile(old);
    const read = fs.promises.readFile;
    jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      const before = await read(...args);
      writePrivateFile(TOKEN_PATH, JSON.stringify(old));
      return before;
    });
    await expect(saveRefresh(TOKEN_PATH, [old], session('A2'))).rejects.toThrow(
      /kept changing/
    );
    expect(readFile().access_token).toBe('access-A');
  });

  test('a sign-in saved while the refresh waits to save still wins', async () => {
    const { token, finish } = await refreshInFlight();
    await withTokenFileLock(TOKEN_PATH, async () => {
      finish();
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
      writeFile(session('B'));
    });
    expect(await token).toBe('access-B');
    expect(readFile().access_token).toBe('access-B');
  });

  test('the old account is never handed out while the refresh waits to save', async () => {
    const { storage, token, finish } = await refreshInFlight();
    await saveSignIn(TOKEN_PATH, session('B'));
    expect(await storage.getValidAccessToken()).toBe('access-B');

    const used = new Set();
    await withTokenFileLock(TOKEN_PATH, async () => {
      finish();
      const until = Date.now() + 100;
      do {
        used.add(await storage.getValidAccessToken());
        await new Promise(setImmediate);
      } while (Date.now() < until);
    });
    expect([...used]).toEqual(['access-B']);
    expect(await token).toBe('access-B');
    expect(await storage.getValidAccessToken()).toBe('access-B');
  });
});

describe('when the token file cannot be read', () => {
  /** Reads fail, as for a file another user owns, until `restore`. */
  function unreadable() {
    const spy = jest
      .spyOn(fs.promises, 'readFile')
      .mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: 'EACCES' })
      );
    return () => spy.mockRestore();
  }

  test('a refresh leaves it alone: it may hold a newer sign-in', async () => {
    writeFile(session('A'));
    const storage = newProcess();
    await storage.getValidAccessToken();
    await saveSignIn(TOKEN_PATH, session('B'));
    const restore = unreadable();
    storage.tokens.expires_at = Date.now() - 1000;

    expect(await storage.getValidAccessToken()).toBe('refresh-A>access');
    expect(await storage.getValidAccessToken()).toBe('refresh-A>access');
    expect(sent).toEqual(['refresh-A']);
    expect(readFile().access_token).toBe('access-B');

    restore();
    expect(await storage.getValidAccessToken()).toBe('access-B');
  });

  test('the refresh is saved once it can be read, if nobody signed in', async () => {
    writeFile(session('A'));
    const storage = newProcess();
    await storage.getValidAccessToken();
    const restore = unreadable();
    storage.tokens.expires_at = Date.now() - 1000;
    await storage.getValidAccessToken();
    expect(readFile().access_token).toBe('access-A');
    restore();
    expect(await storage.getValidAccessToken()).toBe('refresh-A>access');
    expect(readFile().access_token).toBe('refresh-A>access');
  });

  test('a refresh that fails does not lose the session in memory', async () => {
    writeFile(session('A'));
    const storage = newProcess();
    await storage.getValidAccessToken();
    writeFile(session('A', { note: 'changed' }));
    unreadable();
    storage.tokens.expires_at = Date.now() - 1000;
    answer = () => ({ status: 503, body: {} });
    await expect(storage.getValidAccessToken()).rejects.toThrow(
      /is having problems/
    );
    answer = rotated;
    expect(await storage.getValidAccessToken()).toBe('refresh-A>access');
  });
});

describe('a reply without an access token', () => {
  test.each([
    ['nothing', {}],
    ['only an expiry', { expires_in: 3600 }],
    ['an empty one', { access_token: '', refresh_token: 'r' }],
    ['one that is not text', { access_token: { a: 1 }, expires_in: 3600 }],
  ])('is not saved (%s)', async (_name, body) => {
    writeFile(expired('A'));
    const storage = newProcess();
    answer = () => ({ status: 200, body });
    await expect(storage.getValidAccessToken()).rejects.toThrow(
      /is having problems/
    );
    expect(readFile().refresh_token).toBe('refresh-A');
    answer = rotated;
    expect(await storage.getValidAccessToken()).toBe('refresh-A>access');
  });

  test('a file it was saved to before is refreshed', async () => {
    writeFile({ refresh_token: 'refresh-A', expires_at: Date.now() + HOUR });
    expect(await newProcess().getValidAccessToken()).toBe('refresh-A>access');
  });
});

test('an error that echoes what was sent is masked', async () => {
  writeFile(expired('A', { auth_method: 'browser' }));
  const storage = newProcess();
  storage.config.clientSecret = 'My~Secret/Value';
  answer = (refreshToken) => ({
    status: 400,
    body: {
      error: 'invalid_client',
      error_description: `AADSTS7000215: got My~Secret/Value, My~Secret%2FValue and ${refreshToken}`,
    },
  });
  await storage.getTokens();
  const error = await storage.refreshAccessToken().catch((e) => e);
  expect(error.message).toMatch(/^AADSTS7000215: got /);
  expect(util.inspect(error)).not.toMatch(/My~Secret|refresh-A/);
});

describe('when the refreshed session cannot be saved', () => {
  /** Session A expires, and nothing can be written until `restore`. */
  async function refreshWithoutSaving(beforeFailure = () => {}) {
    writeFile(expired('A'));
    const realWrite = fs.writeFileSync;
    const full = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      full.mockImplementation(realWrite);
      beforeFailure();
      full.mockImplementation(() => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      });
      return fs.writeFileSync();
    });
    const storage = newProcess();
    const token = await storage.getValidAccessToken();
    return { storage, token, restore: () => full.mockRestore() };
  }

  test('it is used from memory, and not refreshed again at every call', async () => {
    const { storage, token } = await refreshWithoutSaving();
    expect(token).toBe('refresh-A>access');
    expect(await storage.getValidAccessToken()).toBe('refresh-A>access');
    expect(sent).toEqual(['refresh-A']);
    expect(readFile().access_token).toBe('access-A');
  });

  test('the next refresh starts from it and saves', async () => {
    const { storage, restore } = await refreshWithoutSaving();
    restore();
    storage.tokens.expires_at = Date.now() - 1000;
    expect(await storage.getValidAccessToken()).toBe(
      'refresh-A>refresh>access'
    );
    expect(sent).toEqual(['refresh-A', 'refresh-A>refresh']);
    expect(readFile().access_token).toBe('refresh-A>refresh>access');
  });

  test('a file touched without a new sign-in does not bring the old tokens back', async () => {
    const { storage, restore } = await refreshWithoutSaving();
    restore();
    writeFile(readFile());
    expect(await storage.getValidAccessToken()).toBe('refresh-A>access');
  });

  test('auth action=status uses it, not the used refresh token in the file', async () => {
    writeFile(expired('A'));
    shared.forgetCachedSession();
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    expect(await shared.getValidAccessToken()).toBe('refresh-A>access');
    const { text } = (await handleCheckAuthStatus()).content[0];
    expect(text).toMatch(/^Authenticated and ready/);
    expect(sent).toEqual(['refresh-A']);
    shared.forgetCachedSession();
  });

  test('it is saved at the next call that can', async () => {
    const { storage, restore } = await refreshWithoutSaving();
    restore();
    expect(await storage.getValidAccessToken()).toBe('refresh-A>access');
    expect(readFile().access_token).toBe('refresh-A>access');
    expect(sent).toEqual(['refresh-A']);
  });

  test('it survives a refresh that fails for another reason', async () => {
    const { storage } = await refreshWithoutSaving();
    storage.tokens.expires_at = Date.now() - 1000;
    answer = () => ({
      status: 503,
      body: { error: 'temporarily_unavailable' },
    });
    await expect(storage.getValidAccessToken()).rejects.toThrow(
      /is having problems/
    );
    answer = rotated;
    expect(await storage.getValidAccessToken()).toBe(
      'refresh-A>refresh>access'
    );
    expect(sent).toEqual([
      'refresh-A',
      'refresh-A>refresh',
      'refresh-A>refresh',
    ]);
  });

  test('it is dropped once Microsoft rejects its refresh token', async () => {
    const { storage } = await refreshWithoutSaving();
    storage.tokens.expires_at = Date.now() - 1000;
    answer = rejected;
    expect(await storage.getValidAccessToken()).toBeNull();
    answer = rotated;
    await storage.getValidAccessToken();
    expect(sent.at(-1)).toBe('refresh-A');
  });

  test('saving it while it is being refreshed does not lose the refresh', async () => {
    const { storage, restore } = await refreshWithoutSaving();
    storage.tokens.expires_at = Date.now() - 1000;
    const { open, opened } = gate();
    answer = async (refreshToken) => {
      await opened;
      return refreshToken === 'refresh-A>refresh' && sent.length === 2
        ? rotated(refreshToken)
        : rejected();
    };
    const token = storage.getValidAccessToken();
    while (sent.length === 1) await new Promise(setImmediate);
    restore();
    await storage.getTokens();
    expect(readFile().access_token).toBe('refresh-A>access');
    open();
    expect(await token).toBe('refresh-A>refresh>access');
    expect(readFile().access_token).toBe('refresh-A>refresh>access');
  });

  describe('a retried save that finishes after a newer refresh', () => {
    /**
     * The save of A>1 is retried but waits for the lock. Meanwhile A>1 is
     * refreshed to A>2, which can't be saved. Then the lock is released.
     */
    async function overtakenSave(beforeRelease = () => {}) {
      const { storage, restore } = await refreshWithoutSaving();
      restore();
      storage.tokens.expires_at = Date.now() - 1000;
      const second = 'refresh-A>refresh>access';
      const realWrite = fs.writeFileSync;
      const full = jest
        .spyOn(fs, 'writeFileSync')
        .mockImplementation((file, data, ...rest) => {
          if (String(data).includes(second)) {
            throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          }
          return realWrite(file, data, ...rest);
        });
      const realOpen = fs.openSync;
      let skipLock = false;
      jest.spyOn(fs, 'openSync').mockImplementation((file, ...rest) => {
        if (file === LOCK_PATH && skipLock) {
          skipLock = false;
          throw Object.assign(new Error('read-only'), { code: 'EROFS' });
        }
        return realOpen(file, ...rest);
      });
      fs.closeSync(realOpen(LOCK_PATH, 'wx'));
      const retried = storage.getTokens();
      await new Promise(setImmediate);
      answer = (refreshToken) => {
        skipLock = true; // Only for the save that follows this answer
        return rotated(refreshToken);
      };
      expect(await storage.refreshAccessToken()).toBe(second);
      beforeRelease();
      fs.rmSync(LOCK_PATH);
      await retried;
      return { storage, second, restore: () => full.mockRestore() };
    }

    test('does not bring the older tokens back', async () => {
      const { storage, second, restore } = await overtakenSave();
      expect(readFile().access_token).toBe('refresh-A>access');
      expect(await storage.getValidAccessToken()).toBe(second);
      restore();
      expect(await storage.getValidAccessToken()).toBe(second);
      expect(readFile().access_token).toBe(second);
      expect(sent).toEqual(['refresh-A', 'refresh-A>refresh']);
    });

    test('still gives way to a new sign-in', async () => {
      const { storage } = await overtakenSave(() => writeFile(session('B')));
      expect(await storage.getValidAccessToken()).toBe('access-B');
      expect(readFile().access_token).toBe('access-B');
    });

    test('still counts a deleted file as signed out', async () => {
      const { storage } = await overtakenSave(() => fs.rmSync(TOKEN_PATH));
      expect(await storage.getValidAccessToken()).toBeNull();
      expect(fs.existsSync(TOKEN_PATH)).toBe(false);
    });
  });

  test('a later sign-in replaces it', async () => {
    const { storage, restore } = await refreshWithoutSaving();
    restore();
    await saveSignIn(TOKEN_PATH, session('B'));
    expect(await storage.getValidAccessToken()).toBe('access-B');
  });

  test('a sign-in that landed in the meantime wins', async () => {
    const { storage, token } = await refreshWithoutSaving(() =>
      writeFile(session('B'))
    );
    expect(token).toBe('access-B');
    expect(await storage.getValidAccessToken()).toBe('access-B');
  });

  test('a file deleted in the meantime still means signed out', async () => {
    const { token } = await refreshWithoutSaving(() => fs.rmSync(TOKEN_PATH));
    expect(token).toBeNull();
  });
});

test('a refresh response that cannot be parsed is never quoted', async () => {
  writeFile(expired('A'));
  const storage = newProcess();
  await storage.getTokens();
  jest.spyOn(JSON, 'stringify').mockReturnValueOnce('x{"SECRET');
  answer = () => ({ status: 200, body: {} });
  const error = await storage.refreshAccessToken().catch((e) => e);
  expect(error.message).toMatch(/its reply was incomplete/);
  expect(util.inspect(error)).not.toContain('SECRET');
});

describe('two processes refreshing at the same time', () => {
  test('end up on one session when both refreshes succeed', async () => {
    writeFile(expired('A'));
    let count = 0;
    answer = (refreshToken) => {
      count += 1;
      return rotated(`${count}:${refreshToken}`);
    };
    const [one, two] = [newProcess(), newProcess()];
    const tokens = await Promise.all([
      one.getValidAccessToken(),
      two.getValidAccessToken(),
    ]);
    const { access_token: saved } = readFile();
    expect(tokens).toEqual([saved, saved]);
    expect(await one.getValidAccessToken()).toBe(saved);
    expect(await two.getValidAccessToken()).toBe(saved);
  });

  test('the loser adopts the winner when a refresh token works once', async () => {
    writeFile(expired('A'));
    // Wait for the second request even if its file read is slow (#609).
    const second = gate();
    answer = async (refreshToken) => {
      if (sent.length === 2) {
        second.open();
        return rejected();
      }
      await second.opened;
      // The winner's answer arrives after the loser's rejection.
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      return rotated(refreshToken);
    };
    const tokens = await Promise.all([
      newProcess().getValidAccessToken(),
      newProcess().getValidAccessToken(),
    ]);
    expect(tokens).toEqual(['refresh-A>access', 'refresh-A>access']);
    expect(sent).toEqual(['refresh-A', 'refresh-A']);
  });

  test('a process uses what another has already refreshed', async () => {
    writeFile(expired('A'));
    const [one, two] = [newProcess(), newProcess()];
    await two.getTokens();
    await one.getValidAccessToken();
    expect(await two.getValidAccessToken()).toBe('refresh-A>access');
    expect(sent).toEqual(['refresh-A']);
  });
});

describe('the lock', () => {
  test('is removed after use, and after a failure', async () => {
    await saveSignIn(TOKEN_PATH, session('A'));
    await expect(
      withTokenFileLock(TOKEN_PATH, () => {
        expect(fs.existsSync(LOCK_PATH)).toBe(true);
        throw new Error('inside');
      })
    ).rejects.toThrow('inside');
    expect(fs.readdirSync(HOME)).toEqual([path.basename(TOKEN_PATH)]);
  });

  test('left behind by a crash is taken over', async () => {
    fs.writeFileSync(LOCK_PATH, '');
    const longAgo = new Date(Date.now() - 60 * 1000);
    fs.utimesSync(LOCK_PATH, longAgo, longAgo);
    await saveSignIn(TOKEN_PATH, session('A'));
    expect(readFile().access_token).toBe('access-A');
    expect(fs.existsSync(LOCK_PATH)).toBe(false);
  });

  test('dated in the future (the clock was set back) is taken over', async () => {
    fs.writeFileSync(LOCK_PATH, '');
    const later = new Date(Date.now() + HOUR);
    fs.utimesSync(LOCK_PATH, later, later);
    await saveSignIn(TOKEN_PATH, session('A'));
    expect(readFile().access_token).toBe('access-A');
    expect(fs.existsSync(LOCK_PATH)).toBe(false);
  });

  test('is skipped where no file can be created', async () => {
    const realOpen = fs.openSync;
    jest.spyOn(fs, 'openSync').mockImplementation((file, ...rest) => {
      if (file === LOCK_PATH) {
        throw Object.assign(new Error('read-only'), { code: 'EROFS' });
      }
      return realOpen(file, ...rest);
    });
    await saveSignIn(TOKEN_PATH, session('A'));
    expect(readFile().access_token).toBe('access-A');
  });
});

test('device-code-complete switches the running process to the new account', async () => {
  jest.resetModules();
  jest.doMock('../../auth/device-code', () => ({
    ...jest.requireActual('../../auth/device-code'),
    pollForToken: jest.fn().mockResolvedValue({
      access_token: 'access-B',
      refresh_token: 'refresh-B',
      expires_in: 3600,
      scope: 'Mail.Read Mail.Read.Shared',
    }),
  }));
  try {
    writeFile(session('A'));
    const { ensureAuthenticated, tokenStorage } = require('../../auth');
    const { handleDeviceCodeComplete } = require('../../auth/tools');
    expect(await ensureAuthenticated()).toBe('access-A');

    fs.writeFileSync(
      path.join(HOME, '.outlook-assistant-pending-auth.json'),
      JSON.stringify({
        deviceCode: 'code',
        interval: 0,
        expiresAt: Date.now() + HOUR,
      })
    );
    const result = await handleDeviceCodeComplete();
    expect(result.isError).toBeFalsy();
    expect(await ensureAuthenticated()).toBe('access-B');

    tokenStorage.tokens.expires_at = Date.now() - 1000;
    expect(await ensureAuthenticated()).toBe('refresh-B>access');
    expect(readFile().granted_scopes).toEqual([
      'Mail.Read',
      'Mail.Read.Shared',
    ]);
  } finally {
    jest.dontMock('../../auth/device-code');
  }
});
