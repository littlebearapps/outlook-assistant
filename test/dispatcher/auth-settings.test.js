// Check sign-in settings through the dispatcher with no live requests (#549).
const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../../utils/graph-api', () => ({ callGraphAPI: jest.fn() }));
jest.mock('../../auth/device-code', () => ({
  initiateDeviceCodeFlow: jest.fn().mockResolvedValue({
    userCode: 'TESTCODE',
    deviceCode: 'test-device',
    verificationUri: 'https://example.com/device',
    expiresIn: 900,
    interval: 5,
  }),
}));

let home;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-auth-settings-'));
  jest.replaceProperty(process, 'env', {
    HOME: home,
    OUTLOOK_CLIENT_ID: '11111111-2222-3333-4444-555555555555',
  });
  jest.spyOn(console, 'warn').mockImplementation();
  jest.spyOn(console, 'error').mockImplementation();
  jest.resetModules();
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

async function auth(args) {
  const { createRequestHandler } = require('../../request-handler');
  const { authTools } = require('../../auth');
  const result = await createRequestHandler(authTools)({
    method: 'tools/call',
    params: { name: 'auth', arguments: args },
    id: 1,
  });
  expect(result.isError).not.toBe(true);
  return result.content[0].text;
}

describe('a session left over from before v3.3.0 (#551)', () => {
  const session = (name) =>
    JSON.stringify({ access_token: name, expires_at: Date.now() + 3600000 });
  const status = () => auth({ action: 'status' });
  let current;
  let legacy;
  let original;
  let mode;

  beforeEach(() => {
    current = path.join(home, '.outlook-assistant-tokens.json');
    legacy = path.join(home, '.outlook-mcp-tokens.json');
    original = session('old');
    fs.writeFileSync(legacy, original);
    mode = fs.statSync(legacy).mode;
  });

  async function expectSignedOut() {
    expect(await status()).toContain('Not authenticated');
    expect(fs.existsSync(current)).toBe(false);
    expect(fs.readFileSync(legacy, 'utf8')).toBe(original);
    expect(fs.statSync(legacy).mode).toBe(mode);
  }

  test('deleting the current file signs out even after a restart', async () => {
    fs.writeFileSync(current, session('current'));
    expect(await status()).toContain('Authenticated and ready');
    fs.unlinkSync(current);
    await expectSignedOut();

    jest.resetModules(); // Start with a new TokenStorage in the same home.
    await expectSignedOut();
  });

  test('the old file alone cannot sign in', expectSignedOut);
});

test.each([
  ['device_code', 1],
  [' DEVICE-Code ', 0],
  ['   ', 0],
])('OUTLOOK_AUTH_METHOD=%j starts device sign-in', async (method, warnings) => {
  process.env.OUTLOOK_AUTH_METHOD = method;
  const text = await auth({ action: 'authenticate', force: true });
  expect(text).toContain('TESTCODE');
  expect(text).not.toContain('localhost:3333');
  expect(console.warn).toHaveBeenCalledTimes(warnings);
});

test('a browser default still lets the caller choose device code', async () => {
  process.env.OUTLOOK_AUTH_METHOD = ' Browser ';
  const args = { action: 'authenticate', force: true };
  expect(await auth(args)).toContain('localhost:3333/auth?');
  expect(await auth({ ...args, method: 'device-code' })).toContain('TESTCODE');
  expect(console.warn).not.toHaveBeenCalled();
});

const tenant = '72f988bf-86f1-41af-91ab-2d7cd011db47';
test.each([
  [undefined, 'common'],
  ['organizations', 'organizations'],
  [tenant, tenant],
  ["mary.o'brien@example.org", '<redacted-email>'],
  ['wrong|value\nnext', 'wrong\\|value next'],
])('about shows audience %j in one cell', async (value, shown) => {
  if (value) process.env.OUTLOOK_AUTH_AUDIENCE = value;
  const text = await auth({ action: 'about' });
  expect(text).toContain(`| Audience | ${shown} |`);
  expect(text).not.toContain('example.org');
});

test('about clips and escapes the configured timezone in one cell (#444)', async () => {
  process.env.OUTLOOK_DEFAULT_TIMEZONE = `<zone>|\n${'a'.repeat(50)}`;
  const text = await auth({ action: 'about' });
  expect(text).toContain(`| Timezone | &lt;zone>\\| ${'a'.repeat(32)} |`);
});
