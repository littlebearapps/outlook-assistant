/**
 * Settings that don't do what they look like are named at startup (#458).
 * `node index.js` is started for real, outside test mode (which hides the
 * safety-belt warning), with an empty HOME, and ends when stdin closes.
 */
jest.setTimeout(60_000);

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ENTRY = path.join(__dirname, '..', 'index.js');

function startupLines(extraEnv) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-startup-'));
  const env = { PATH: process.env.PATH, HOME: home, ...extraEnv };
  try {
    const run = spawnSync(process.execPath, [ENTRY], {
      env,
      input: '',
      encoding: 'utf8',
      timeout: 30_000,
      killSignal: 'SIGKILL',
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    return run.stderr;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test.each([
  [['-e', 'require("./auth")'], ''],
  [['index.js', '--version'], require('../package.json').version],
])('starts without HOME or USERPROFILE with %j', (args, expected) => {
  const run = spawnSync(process.execPath, args, {
    cwd: path.dirname(ENTRY),
    // Skip migration and supply the ID so no sign-in file is read (#549).
    env: {
      PATH: process.env.PATH,
      USE_TEST_MODE: 'true',
      OUTLOOK_CLIENT_ID: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (run.error) throw run.error;
  expect(run.stderr).toBe('');
  expect(run.status).toBe(0);
  expect(run.stdout.trim()).toBe(expected);
});

test('a missing system account explains how to set a home directory', () => {
  jest.replaceProperty(process, 'env', { USE_TEST_MODE: 'true' });
  jest.spyOn(os, 'homedir').mockImplementation(() => {
    throw new Error('uv_os_homedir failed');
  });
  try {
    expect(() => jest.isolateModules(() => require('../config'))).toThrow(
      /Cannot determine home directory.*HOME or USERPROFILE/
    );
  } finally {
    jest.restoreAllMocks();
  }
});

test('an unknown sign-in method warns once on stderr and names the fallback', () => {
  const stderr = startupLines({ OUTLOOK_AUTH_METHOD: 'device_code' });
  expect(stderr.match(/OUTLOOK_AUTH_METHOD/g)).toHaveLength(1);
  expect(stderr).toMatch(/OUTLOOK_AUTH_METHOD="device_code".*device-code/);
});

const NO_BELTS = 'Safety belts not configured';
const EMPTY_LIST =
  'OUTLOOK_ALLOWED_RECIPIENTS is set but names no address or domain, so it restricts nothing';

test.each([
  ['OUTLOOK_AUTH_AUDIENCE', 'person@example.com'],
  ['OUTLOOK_AUTH_METHOD', 'person@example.com'],
  ['OUTLOOK_REQUEST_TIMEOUT_MS', "o'brien@example.com"],
  ['OUTLOOK_READ_ONLY', `${'long'.repeat(12)}@example.com`],
  ['OUTLOOK_SHARED_MAILBOX', "mary'@example.com"],
])('%s masks addresses before shortening values (#546)', (name, value) => {
  const warn = jest.spyOn(console, 'warn').mockImplementation();
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    [name]: value,
  });
  try {
    jest.isolateModules(() => require('../config'));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`${name}="<redacted-email>"`)
    );
  } finally {
    env.restore();
    warn.mockRestore();
  }
});

test('startup names only the actions blocked by each limit (#546)', () => {
  const stderr = startupLines({
    OUTLOOK_MAX_DRAFT_PER_SESSION: '0',
    OUTLOOK_MAX_MANAGE_RULES_PER_SESSION: 'invalid',
  });
  expect(stderr).toMatch(/draft create, update, reply, reply-all and forward/);
  expect(stderr).toMatch(/manage-rules create, update, reorder and delete/);
  expect(stderr).toMatch(/dry runs/i);
});

describe('recipient allowlist', () => {
  test.each([' , ', ',', '  '])('%j is reported as no allowlist', (value) => {
    const stderr = startupLines({ OUTLOOK_ALLOWED_RECIPIENTS: value });
    expect(stderr).toContain(EMPTY_LIST);
    expect(stderr).toContain(NO_BELTS);
  });

  test('a session limit does not hide an allowlist that does nothing', () => {
    const stderr = startupLines({
      OUTLOOK_ALLOWED_RECIPIENTS: ' , ',
      OUTLOOK_MAX_EMAILS_PER_SESSION: '5',
    });
    expect(stderr).toContain(EMPTY_LIST);
    expect(stderr).not.toContain(NO_BELTS);
  });

  test('a working allowlist brings no warning', () => {
    const stderr = startupLines({
      OUTLOOK_ALLOWED_RECIPIENTS: ', example.com',
    });
    expect(stderr).not.toMatch(/OUTLOOK_ALLOWED_RECIPIENTS|Safety belts/);
  });

  test('unset: only the general warning', () => {
    const stderr = startupLines({});
    expect(stderr).toContain(NO_BELTS);
    expect(stderr).not.toContain(EMPTY_LIST);
  });
});

test('a limit of 0 says that adding attendees counts as create-event', () => {
  expect(startupLines({ OUTLOOK_MAX_EMAILS_PER_SESSION: '0' })).toMatch(
    /Session limits block .*create-event and manage-event updates that add attendees/
  );
});

describe('OUTLOOK_SEARCH_SCAN_LIMIT', () => {
  test.each(['0', 'lots'])('%j is reported', (value) => {
    expect(startupLines({ OUTLOOK_SEARCH_SCAN_LIMIT: value })).toContain(
      'OUTLOOK_SEARCH_SCAN_LIMIT is not a whole number from 1 to 5000, so the local search scan reads up to 500 messages.'
    );
  });

  test('a usable value is not', () => {
    expect(startupLines({ OUTLOOK_SEARCH_SCAN_LIMIT: '800' })).not.toContain(
      'OUTLOOK_SEARCH_SCAN_LIMIT'
    );
  });
});

describe('OUTLOOK_SEND_AS_MAILBOXES (#515)', () => {
  const NAME = 'OUTLOOK_SEND_AS_MAILBOXES';
  const lines = (mode, list) =>
    startupLines({
      ...(mode && { OUTLOOK_SHARED_MAILBOX: mode }),
      OUTLOOK_SEND_AS_MAILBOXES: list,
    })
      .split('\n')
      .filter((line) => line.includes(NAME));

  test.each([undefined, 'read', 'true', 'nonsense'])(
    'OUTLOOK_SHARED_MAILBOX=%s: the list is reported as having no effect',
    (mode) => {
      const [line, ...rest] = lines(mode, 'team@example.com');
      expect(line).toMatch(
        /valid addresses: 1\) but has no effect.*OUTLOOK_SHARED_MAILBOX=send/
      );
      expect(line).not.toContain('example.com');
      expect(rest).toEqual([]);
    }
  );

  test.each(['nonsense', ',', ' , ,', '@example.com', 'a@x.co;b@x.co'])(
    'send mode with %j: nothing valid, so every shared mailbox is refused',
    (list) => {
      const [line, ...rest] = lines('send', list);
      expect(line).toMatch(
        /no valid address, so send-email and draft refuse every shared mailbox/
      );
      expect(line).not.toMatch(/nonsense|example\.com|x\.co/);
      expect(rest).toEqual([]);
    }
  );

  test('invalid entries among valid ones are counted, never shown', () => {
    const [line, ...rest] = lines(
      'send',
      'team@example.com, secret-typo, Boss <boss@example.com>,'
    );
    expect(line).toContain('2 of 3 entries are not valid');
    expect(line).not.toMatch(/secret-typo|boss|example\.com/i);
    expect(rest).toEqual([]);
  });

  test('both problems are reported', () => {
    expect(lines('read', 'secret-typo')).toHaveLength(2);
  });

  test.each(['', '   '])('a blank value (%j) counts as unset', (list) => {
    expect(lines('send', list)).toEqual([]);
    expect(lines(undefined, list)).toEqual([]);
  });

  test('a working list brings no warning', () => {
    expect(lines('send', 'Team@Example.com, b@example.com,')).toEqual([]);
  });
});
