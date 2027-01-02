/**
 * The pending device code has an owner (#427): a sign-in that ends clears
 * only its own code. `device-code-complete` finishes the code this process
 * issued last, or else the one in the file other server processes share.
 *
 * Real files in a temporary HOME; only the device-code requests are stubbed.
 */
jest.setTimeout(30_000);

const fs = require('fs');
const os = require('os');
const path = require('path');

const ORIGINAL_HOME = process.env.HOME;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-pending-code-'));
process.env.HOME = HOME;
process.env.OUTLOOK_CLIENT_ID = 'test-client-id';
process.env.OUTLOOK_SHARED_MAILBOX = 'true';

const mockInitiate = jest.fn();
const mockPoll = jest.fn();
jest.mock('../../auth/device-code', () => ({
  ...jest.requireActual('../../auth/device-code'),
  initiateDeviceCodeFlow: mockInitiate,
  pollForToken: mockPoll,
}));

const { withTokenFileLock } = require('../../auth/token-file');
const { createRequestHandler } = require('../../request-handler');

const PENDING_PATH = path.join(HOME, '.outlook-assistant-pending-auth.json');
const TOKEN_PATH = path.join(HOME, '.outlook-assistant-tokens.json');

/** One server process: its own copy of the modules, so its own memory. */
function newServer() {
  let tools;
  jest.isolateModules(() => {
    tools = require('../../auth/tools');
  });
  const text = async (promise) => (await promise).content[0].text;
  const dispatch = createRequestHandler(tools.authTools);
  const call = (args) =>
    dispatch({
      method: 'tools/call',
      params: { name: 'auth', arguments: args },
      id: 1,
    });
  return {
    authenticate: (args = {}) =>
      text(call({ action: 'authenticate', force: true, ...args })),
    complete: () => text(call({ action: 'device-code-complete' })),
    call,
  };
}

const pendingCode = () =>
  fs.existsSync(PENDING_PATH)
    ? JSON.parse(fs.readFileSync(PENDING_PATH, 'utf8')).deviceCode
    : null;
const savedSession = () => JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
const savedToken = () => savedSession().access_token;

/** Polls by device code: { resolve, reject }. */
let polls;
let issued;
let now;

const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
/** Start `device-code-complete` and wait until it polls. */
async function startPoll(server, code) {
  const result = server.complete();
  for (let i = 0; i < 500 && !polls[code]; i++) await settle();
  expect(Object.keys(polls)).toContain(code);
  return { result, ...polls[code] };
}
const tokensFor = (code) => ({
  access_token: `access-${code}`,
  refresh_token: `refresh-${code}`,
  expires_in: 3600,
  scope: 'Mail.Read',
});
/** `device-code-complete` on this server polls `code` and signs in with it. */
async function finish(server, code) {
  const { result, resolve } = await startPoll(server, code);
  resolve();
  expect(await result).toMatch(/Authentication successful/);
  expect(savedToken()).toBe(`access-${code}`);
}
const scopeError = () =>
  Object.assign(new Error('AADSTS70011: invalid scope'), {
    oauth: { error: 'invalid_scope' },
  });

beforeEach(() => {
  polls = {};
  issued = 0;
  now = Date.now();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  // Codes are issued a second apart.
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  mockInitiate.mockReset().mockImplementation(() => {
    issued += 1;
    now += 1000;
    return Promise.resolve({
      userCode: `USER${issued}`,
      deviceCode: `code-${issued}`,
      verificationUri: 'https://microsoft.com/devicelogin',
      expiresIn: 900,
      interval: 0,
    });
  });
  mockPoll.mockReset().mockImplementation(
    (_clientId, code) =>
      new Promise((resolve, reject) => {
        polls[code] = { resolve: () => resolve(tokensFor(code)), reject };
      })
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const name of fs.readdirSync(HOME)) {
    fs.rmSync(path.join(HOME, name), { recursive: true });
  }
});

afterAll(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(HOME, { recursive: true, force: true });
});

/** The newer code is issued by the same process, or by another one. */
describe.each([
  ['one process', (first) => first],
  ['two processes', () => newServer()],
])('%s: an abandoned poll ends after a newer code was issued', (_n, other) => {
  let first;
  let second;
  let old;

  beforeEach(async () => {
    first = newServer();
    second = other(first);
    await first.authenticate();
    old = await startPoll(first, 'code-1');
    await second.authenticate();
    expect(pendingCode()).toBe('code-2');
  });

  /** Both processes can still finish the newer sign-in. */
  async function newerStillWorks(server) {
    expect(pendingCode()).toBe('code-2');
    const { result, resolve } = await startPoll(server, 'code-2');
    resolve();
    expect(await result).toMatch(/Authentication successful/);
    expect(savedToken()).toBe('access-code-2');
    expect(pendingCode()).toBe(null);
  }

  test.each([
    ['expires', 'Device code expired. Please restart'],
    ['is declined', 'Authentication was declined by the user.'],
    ['fails', 'read ECONNRESET'],
  ])('when it %s, the newer code stays', async (_name, message) => {
    old.reject(new Error(message));
    const text = await old.result;
    expect(text).toMatch(/Authentication failed/);
    expect(text).toMatch(/newer device code is waiting/);
    await newerStillWorks(second);
  });

  test('the process that polled the old code picks up the newer one', async () => {
    old.reject(new Error('Device code expired.'));
    await old.result;
    await newerStillWorks(first);
  });

  test('when it succeeds, its tokens are saved and the newer code stays', async () => {
    const issuedSecond = now;
    now += 5000; // Both codes were issued before either finished (#550).
    old.resolve();
    const text = await old.result;
    expect(text).toMatch(/Authentication successful/);
    expect(text).toMatch(/newer/);
    expect(savedToken()).toBe('access-code-1');
    now += 1000;
    await newerStillWorks(second);
    expect(JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'))).toMatchObject({
      sign_in_started_at: issuedSecond,
      sign_in_completed_at: now,
    });
  });

  test('a later sign-in and a third code both survive the old poll (#550)', async () => {
    await finish(second, 'code-2');
    await second.authenticate();
    old.resolve();
    const text = await old.result;
    expect(text).toMatch(/newer device-code sign-in/i);
    expect(text).toMatch(/newer device code is waiting/);
    expect(text).toMatch(/auth action=authenticate force=true/);
    expect(savedToken()).toBe('access-code-2');
    await finish(first, 'code-3');
  });
});

test.each(['browser', 'device-code'])(
  'reports replacing a %s sign-in completed during the poll (#550)',
  async (method) => {
    const first = newServer();
    const second = newServer();
    if (method === 'device-code') await first.authenticate();
    const started = now;
    await second.authenticate();
    const pending = await startPoll(second, `code-${issued}`);
    now += 1000;
    if (method === 'browser') {
      await first.authenticate({ method: 'browser' });
      fs.writeFileSync(
        TOKEN_PATH,
        JSON.stringify({
          access_token: 'browser',
          sign_in_started_at: started,
          sign_in_completed_at: now,
        })
      );
    } else {
      await finish(first, 'code-1');
    }
    pending.resolve();
    const text = await pending.result;
    expect(text).toMatch(/Authentication successful/);
    expect(savedToken()).toBe(`access-code-${issued}`);
    expect(text).toContain(`replaced a ${method} sign-in`);
    expect(text).toMatch(/completed.*auth action=about.*mailbox/i);
  }
);

test('saving the same sign-in again gives no replacement warning (#550)', async () => {
  const first = newServer();
  await first.authenticate();
  const pending = await startPoll(first, 'code-1');
  now += 1000;
  const { signInId } = require('../../auth/pending-code');
  fs.writeFileSync(
    TOKEN_PATH,
    JSON.stringify({
      ...tokensFor('code-1'),
      sign_in_id: signInId({ deviceCode: 'code-1' }),
      sign_in_started_at: now - 1000,
      sign_in_completed_at: now,
    })
  );
  pending.resolve();
  expect(await pending.result).not.toMatch(/replaced|action=about/i);
});

test('a rejected shared scope does not replace a newer code of this process', async () => {
  const server = newServer();
  await server.authenticate();
  const old = await startPoll(server, 'code-1');
  await server.authenticate();
  old.reject(scopeError());
  expect(await old.result).toMatch(/newer device code is waiting/);
  expect(issued).toBe(2);
  expect(pendingCode()).toBe('code-2');
});

test('nor does it cost either of two processes its sign-in', async () => {
  const [first, second] = [newServer(), newServer()];
  await first.authenticate();
  const old = await startPoll(first, 'code-1');
  await second.authenticate();
  old.reject(scopeError());
  expect(await old.result).toContain('USER3'); // The base-scope code
  expect(pendingCode()).toBe('code-2');
  await finish(first, 'code-3');
  expect(pendingCode()).toBe('code-2');
  await finish(second, 'code-2');
});

test('the fallback can finish after the other process signs in (#550)', async () => {
  const [first, second] = [newServer(), newServer()];
  await first.authenticate();
  const started = now;
  const old = await startPoll(first, 'code-1');
  await second.authenticate();
  old.reject(scopeError());
  expect(await old.result).toContain('USER3');
  await finish(second, 'code-2');
  await finish(first, 'code-3');
  expect(savedSession().sign_in_started_at).toBe(started);
});

test('a fallback read after restart keeps the original sign-in start (#550)', async () => {
  const first = newServer();
  await first.authenticate();
  const started = now;
  const old = await startPoll(first, 'code-1');
  old.reject(scopeError());
  expect(await old.result).toContain('USER2');
  expect(pendingCode()).toBe('code-2');
  await finish(newServer(), 'code-2');
  expect(savedSession().sign_in_started_at).toBe(started);
  expect(pendingCode()).toBe(null);
});

test.each([
  ['this process', (first) => first, false],
  ['another one', () => newServer(), true],
])(
  'a code issued by %s while the base-scope code was requested is kept',
  async (_name, other, continues) => {
    const first = newServer();
    const second = other(first);
    await first.authenticate();
    const old = await startPoll(first, 'code-1');
    let answer;
    mockInitiate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () =>
            resolve({
              userCode: 'BASE',
              deviceCode: 'code-base',
              verificationUri: 'https://microsoft.com/devicelogin',
              expiresIn: 900,
              interval: 0,
            });
        })
    );
    old.reject(scopeError());
    while (!answer) await settle();
    await second.authenticate();
    answer();
    const text = await old.result;
    expect(text.includes('BASE')).toBe(continues);
    expect(/newer device code is waiting/.test(text)).toBe(!continues);
    expect(pendingCode()).toBe('code-2');
  }
);

test('starting over with the browser is not undone by a rejected scope', async () => {
  const server = newServer();
  await server.authenticate();
  const old = await startPoll(server, 'code-1');
  await server.authenticate({ method: 'browser' });
  old.reject(scopeError());
  expect(await old.result).toMatch(/Authentication failed/);
  expect(issued).toBe(1);
  expect(pendingCode()).toBe(null);
});

describe('two processes that each show a code', () => {
  let first;
  let second;

  beforeEach(async () => {
    [first, second] = [newServer(), newServer()];
    await first.authenticate();
    await second.authenticate();
  });

  test('each finishes its own, the first one first', async () => {
    await finish(first, 'code-1');
    expect(pendingCode()).toBe('code-2');
    await finish(second, 'code-2');
    expect(pendingCode()).toBe(null);
  });

  test('the second finishes first and keeps its session (#550)', async () => {
    await finish(second, 'code-2');
    expect(pendingCode()).toBe(null);
    mockPoll.mockResolvedValueOnce(tokensFor('code-1'));
    const result = await first.call({ action: 'device-code-complete' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/newer device-code sign-in/i);
    expect(savedToken()).toBe('access-code-2');
    expect(await first.complete()).toMatch(/No pending device code flow/);
  });

  test.each([
    ['declined', 'Authentication was declined by the user.'],
    ['expired', 'Device code expired.'],
  ])(
    'one that is %s points to the other, for the next call',
    async (_name, message) => {
      const { result, reject } = await startPoll(first, 'code-1');
      reject(new Error(message));
      expect(await result).toMatch(/newer device code is waiting/);
      await finish(first, 'code-2');
    }
  );

  test('so does one that had expired before the call', async () => {
    now += 899.5 * 1000; // code-1 is a second older than code-2.
    const text = await first.complete();
    expect(text).toMatch(/Device code has expired/);
    expect(text).toMatch(/newer device code is waiting/);
    expect(mockPoll).not.toHaveBeenCalled();
    await finish(first, 'code-2');
  });

  test('a restarted process uses the file', async () => {
    await finish(newServer(), 'code-2');
  });
});

describe('a code another process has finished with is not polled again', () => {
  let first;
  let second;

  beforeEach(async () => {
    [first, second] = [newServer(), newServer()];
    await first.authenticate();
    await finish(second, 'code-1');
    mockPoll.mockClear();
  });

  test('and the reply says that sign-in worked (#490)', async () => {
    expect(await first.complete()).toMatch(/Sign-in already worked/);
    expect(mockPoll).not.toHaveBeenCalled();
  });

  test('also after the session was refreshed', async () => {
    const session = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
    fs.writeFileSync(
      TOKEN_PATH,
      JSON.stringify({ ...session, access_token: 'x', refresh_token: 'y' })
    );
    expect(await first.complete()).toMatch(/Sign-in already worked/);
    expect(mockPoll).not.toHaveBeenCalled();
  });

  test.each([
    ['another sign-in replaced it', { sign_in_id: 'other' }],
    ['it has no ID, as from an older version', { sign_in_id: undefined }],
  ])('but not when %s', async (_name, change) => {
    const session = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
    // The own code ends here too, so that nothing is pending.
    await first.complete();
    fs.writeFileSync(TOKEN_PATH, JSON.stringify({ ...session, ...change }));
    expect(await first.complete()).toMatch(/No pending device code flow/);
  });

  test('nor after signing out', async () => {
    await first.complete();
    fs.rmSync(TOKEN_PATH);
    expect(await first.complete()).toMatch(/No pending device code flow/);
  });

  test('nor after starting over', async () => {
    await first.authenticate({ method: 'browser' });
    expect(await first.complete()).toMatch(/No pending device code flow/);
  });

  test('a newer one in the file is used instead', async () => {
    await second.authenticate();
    await finish(first, 'code-2');
    expect(polls['code-2']).toBeDefined();
    expect(mockPoll).toHaveBeenCalledTimes(1);
  });
});

describe('a completed sign-in is not lost', () => {
  test('when the lock file cannot be removed', async () => {
    const server = newServer();
    await server.authenticate();
    const { rmSync } = fs;
    jest.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (String(file).endsWith('.lock')) {
        throw Object.assign(new Error('in use'), { code: 'EPERM' });
      }
      return rmSync(file, options);
    });
    await finish(server, 'code-1');
  });

  test('the tokens are saved before the code is cleared', async () => {
    const server = newServer();
    await server.authenticate();
    const { result, resolve } = await startPoll(server, 'code-1');
    // Clearing has to wait for another process.
    await withTokenFileLock(PENDING_PATH, async () => {
      resolve();
      for (let i = 0; i < 500 && !fs.existsSync(TOKEN_PATH); i++) {
        await settle();
      }
      expect(savedToken()).toBe('access-code-1');
      expect(pendingCode()).toBe('code-1');
      // Used, though still in the file.
      mockPoll.mockClear();
    });
    expect(await result).toMatch(/Authentication successful/);
    expect(pendingCode()).toBe(null);
  });

  test('a used code left in the file by a crash is not polled', async () => {
    const server = newServer();
    await server.authenticate();
    const file = fs.readFileSync(PENDING_PATH, 'utf8');
    await finish(server, 'code-1');
    fs.writeFileSync(PENDING_PATH, file);
    mockPoll.mockClear();
    expect(await newServer().complete()).toMatch(/No pending device code flow/);
    expect(mockPoll).not.toHaveBeenCalled();
    expect(pendingCode()).toBe(null);
  });

  test('the device code itself is not kept with the tokens', async () => {
    const server = newServer();
    await server.authenticate();
    const { result, resolve } = await startPoll(server, 'code-1');
    resolve();
    await result;
    const { access_token, refresh_token, ...rest } = JSON.parse(
      fs.readFileSync(TOKEN_PATH, 'utf8')
    );
    expect(access_token && refresh_token).toBeTruthy();
    expect(JSON.stringify(rest)).not.toContain('code-1');
  });
});

describe('when the file cannot be written', () => {
  /** Every write fails, as on a full disk. */
  const fullDisk = () =>
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });

  test('the code in memory is used', async () => {
    const server = newServer();
    const full = fullDisk();
    await server.authenticate();
    expect(pendingCode()).toBe(null);
    full.mockRestore();
    const { result, resolve } = await startPoll(server, 'code-1');
    resolve();
    expect(await result).toMatch(/Authentication successful/);
    expect(await server.complete()).toMatch(/Sign-in already worked/);
  });

  test('it beats an older one left in the file', async () => {
    const [first, second] = [newServer(), newServer()];
    await first.authenticate();
    const full = fullDisk();
    // Without force, which would delete the older one first.
    await second.authenticate({ force: false });
    full.mockRestore();
    expect(pendingCode()).toBe('code-1');
    const { result, resolve } = await startPoll(second, 'code-2');
    resolve();
    await result;
    // It wasn't this sign-in's to clear.
    expect(pendingCode()).toBe('code-1');
  });

  test("and stays this process's own, whatever another saves later", async () => {
    const [first, second] = [newServer(), newServer()];
    const full = fullDisk();
    await first.authenticate();
    full.mockRestore();
    await second.authenticate();
    await finish(first, 'code-1');
    expect(pendingCode()).toBe('code-2');
  });
});

test('a damaged file does not hide the code in memory', async () => {
  const server = newServer();
  await server.authenticate();
  fs.writeFileSync(PENDING_PATH, '{"deviceCode');
  const { result, resolve } = await startPoll(server, 'code-1');
  resolve();
  expect(await result).toMatch(/Authentication successful/);
});

test.each(['{}', 'null', '[]', '{"deviceCode":1}'])(
  'a file holding %s is no pending code',
  async (content) => {
    fs.writeFileSync(PENDING_PATH, content);
    expect(await newServer().complete()).toMatch(/No pending device code flow/);
    expect(mockPoll).not.toHaveBeenCalled();
  }
);

test('a code that expired in memory is cleared, and only that one', async () => {
  const server = newServer();
  await server.authenticate();
  now += 901 * 1000;
  expect(await server.complete()).toMatch(/Device code has expired/);
  expect(pendingCode()).toBe(null);
});

test('a newer file from an older version, without expiresIn, is mentioned', async () => {
  const server = newServer();
  await server.authenticate();
  const { result, reject } = await startPoll(server, 'code-1');
  fs.writeFileSync(
    PENDING_PATH,
    JSON.stringify({
      deviceCode: 'code-old-version',
      interval: 0,
      expiresAt: now + 5000 + 900 * 1000,
    })
  );
  reject(new Error('Device code expired.'));
  expect(await result).toMatch(/newer device code is waiting/);
  await finish(server, 'code-old-version');
});

test('a code saved while the old one waits to be cleared is kept', async () => {
  const server = newServer();
  await server.authenticate();
  const old = await startPoll(server, 'code-1');
  await withTokenFileLock(PENDING_PATH, async () => {
    old.reject(new Error('Device code expired.'));
    await settle();
    fs.writeFileSync(
      PENDING_PATH,
      JSON.stringify({ deviceCode: 'code-2', expiresAt: now + 905 * 1000 })
    );
  });
  expect(await old.result).toMatch(/newer device code is waiting/);
  expect(pendingCode()).toBe('code-2');
});

test('no lock file is left behind', async () => {
  const server = newServer();
  await server.authenticate();
  const { result, resolve } = await startPoll(server, 'code-1');
  resolve();
  await result;
  expect(fs.readdirSync(HOME)).toEqual(['.outlook-assistant-tokens.json']);
});

describe('two calls that poll the same code (#490)', () => {
  // As pollForToken reports them.
  const usedCode = (error = 'invalid_grant') =>
    Object.assign(
      new Error('AADSTS54005: already redeemed'),
      error === 'expired_token' ? { code: error } : { oauth: { error } }
    );
  let calls;

  beforeEach(() => {
    calls = [];
    mockPoll.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          calls.push({ resolve: () => resolve(tokensFor('code-1')), reject });
        })
    );
  });

  /** Two calls polling code-1: [{ result, resolve, reject }, …]. */
  async function twoPolls(first, second) {
    await first.authenticate();
    const results = [];
    for (const server of [first, second]) {
      results.push(server.complete());
      while (calls.length < results.length) await settle();
    }
    return calls.map((poll, i) => ({ ...poll, result: results[i] }));
  }

  describe.each([
    ['in one process', (first) => first],
    ['in two processes', () => newServer()],
  ])('%s', (_name, other) => {
    let winner;
    let loser;

    beforeEach(async () => {
      const first = newServer();
      [winner, loser] = await twoPolls(first, other(first));
    });

    test.each(['invalid_grant', 'expired_token', 'bad_verification_code'])(
      'both report success when one is told %s',
      async (error) => {
        winner.resolve();
        await winner.result;
        loser.reject(usedCode(error));
        expect(await loser.result).toMatch(/Authentication successful/);
        expect(savedToken()).toBe('access-code-1');
      }
    );

    test.each(['invalid_grant', 'expired_token', 'bad_verification_code'])(
      'also when it is told %s before the tokens are saved',
      async (error) => {
        loser.reject(usedCode(error));
        await settle();
        winner.resolve();
        expect(await loser.result).toMatch(/Authentication successful/);
        expect(await winner.result).toMatch(/Authentication successful/);
      }
    );

    test('a refusal stays one when neither signs in', async () => {
      for (const poll of [winner, loser]) {
        poll.reject(usedCode());
        expect(await poll.result).toMatch(/Authentication failed: AADSTS54005/);
      }
    });

    test('and so does one while a different sign-in is saved', async () => {
      // From another code, the browser, or a refresh of the old session.
      fs.writeFileSync(
        TOKEN_PATH,
        JSON.stringify({ access_token: 'other', sign_in_id: 'other' })
      );
      loser.reject(usedCode());
      expect(await loser.result).toMatch(/Authentication failed/);
      expect(savedToken()).toBe('other');
    });
  });

  test('tokens that could not be saved are not reported as success', async () => {
    const server = newServer();
    const [winner, loser] = await twoPolls(server, server);
    const full = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    winner.resolve();
    expect(await winner.result).toMatch(/Authentication failed: disk full/);
    loser.reject(usedCode());
    expect(await loser.result).toMatch(/Authentication failed/);
    full.mockRestore();
  });
});
