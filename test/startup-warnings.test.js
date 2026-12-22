/**
 * Settings that don't do what they look like are named at startup (#458).
 * `node index.js` is started for real, outside test mode (which hides the
 * safety-belt warning), with an empty HOME, and ends when stdin closes.
 */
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
      timeout: 15000,
      killSignal: 'SIGKILL',
    });
    expect(run.status).toBe(0);
    return run.stderr;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const NO_BELTS = 'Safety belts not configured';
const EMPTY_LIST =
  'OUTLOOK_ALLOWED_RECIPIENTS is set but names no address or domain, so it restricts nothing';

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
