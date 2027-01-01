// Exercise the CLI through a pipe, including real dispatcher errors (#555).
const { spawnSync } = require('child_process');
const path = require('path');
const os = require('os');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');

useScratchTmpdir();

const SCRIPT = path.join(__dirname, '../../scripts/e2e-stdio.js');
const FAKE = path.join(__dirname, '../helpers/fake-stdio-server.js');

function run(args, extra = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    env: {
      ...process.env,
      HOME: os.tmpdir(),
      USE_TEST_MODE: 'true',
      E2E_SERVER: '',
      ...extra,
    },
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

test.each([
  ['read-email', { isError: true }],
  ['no-such-tool', { error: { code: -32602 } }],
])(
  '%s errors keep their envelope and fail unless expected',
  (name, error) => {
    for (const flags of [[], ['--expect-error']]) {
      const result = run([...flags, name, '{}']);
      expect(JSON.parse(result.stdout)).toMatchObject(error);
      expect(result.status).toBe(flags.length ? 0 : 1);
    }
  },
  30000
);

test.each([
  [],
  ['--expect-error'],
  ['--unknown'],
  ['auth', 'bad'],
  ['auth', ''],
  ['auth', 'null'],
  ['auth', '[]'],
  ['auth', '1'],
  ['auth', '{}', 'extra'],
])('bad usage (%#) exits 2', (...args) => {
  const result = run(args);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('usage:');
});

test('prints one whole large UTF-8 result and closes stdin', () => {
  const result = run(['large', '{}'], { E2E_SERVER: FAKE, E2E_VERBOSE: '1' });
  expect(result.status).toBe(0);
  const line = JSON.stringify({
    content: [{ type: 'text', text: '📧'.padEnd(2000000, 'x') }],
    _meta: { full: true },
  });
  expect(result.stdout.length).toBe(line.length + 1);
  expect(result.stdout === `${line}\n`).toBe(true);
  expect(result.stderr).toContain('stdin closed');
});

test('a good reply fails --expect-error even if the server hangs on shutdown', () => {
  const result = run(['--expect-error', 'linger'], { E2E_SERVER: FAKE });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('{"content":[]}\n');
});

test('an early exit fails promptly even with --expect-error', () => {
  const result = run(['--expect-error', 'quit'], { E2E_SERVER: FAKE });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(/before.*reply/i);
}, 15000);

test('a timeout fails even with --expect-error', () => {
  const result = run(['--expect-error', 'silent'], {
    E2E_SERVER: FAKE,
    E2E_TIMEOUT_MS: '500',
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(/timeout/i);
}, 15000);
