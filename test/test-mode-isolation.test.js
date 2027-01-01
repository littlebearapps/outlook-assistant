/**
 * Test mode is isolated (#425): with a real session on the machine, no tool
 * reaches the network, and the real token, pending sign-in and client ID
 * files are neither read nor written.
 *
 * Every tool and action runs in-process through the dispatcher, with the
 * network and file access watched.
 */
jest.setTimeout(60_000);

const { spawnSync } = require('child_process');
const fs = require('fs');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const { takenArgs } = require('./helpers/action-args');

const SAVED_ENV = { ...process.env };
const ROOT = path.join(__dirname, '..');
const HOUR = 3600 * 1000;

const REAL_FILES = {
  '.outlook-assistant-tokens.json': {
    access_token: 'REAL-ACCESS-TOKEN',
    refresh_token: 'REAL-REFRESH-TOKEN',
    granted_scopes: ['Real.Scope'],
    expires_at: Date.now() + HOUR,
  },
  '.outlook-assistant-pending-auth.json': {
    deviceCode: 'REAL-DEVICE-CODE',
    interval: 0,
    expiresAt: Date.now() + HOUR,
  },
  '.outlook-assistant-config.json': {
    clientId: '11111111-2222-3333-4444-555555555555',
  },
};
const TEST_TOKENS = '.outlook-assistant-test-tokens.json';

let home;
/** Host names or targets of every connection attempted. */
let connections;
/** File system calls on the real sign-in files. */
let touched;

function writeRealFiles(names = Object.keys(REAL_FILES)) {
  for (const name of names) {
    fs.writeFileSync(path.join(home, name), JSON.stringify(REAL_FILES[name]));
  }
}

function watch() {
  const block = (target) => {
    connections.push(String(target?.hostname || target?.host || target));
    throw new Error('network blocked by the test');
  };
  jest.spyOn(https, 'request').mockImplementation(block);
  jest.spyOn(net.Socket.prototype, 'connect').mockImplementation(block);
  const isReal = (file) =>
    path.dirname(String(file)) === home &&
    !path.basename(String(file)).startsWith('.outlook-assistant-test-');
  for (const [target, methods] of [
    [fs, ['openSync', 'readFileSync', 'writeFileSync', 'renameSync']],
    [fs, ['unlinkSync', 'rmSync', 'chmodSync']],
    [fs.promises, ['readFile', 'writeFile', 'stat', 'unlink']],
  ]) {
    for (const method of methods) {
      const real = target[method];
      jest.spyOn(target, method).mockImplementation((file, ...rest) => {
        if (isReal(file)) touched.push(`${method} ${path.basename(file)}`);
        return real.call(target, file, ...rest);
      });
    }
  }
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-test-mode-'));
  connections = [];
  touched = [];
  process.env = { ...SAVED_ENV, HOME: home, USE_TEST_MODE: 'true' };
  delete process.env.OUTLOOK_CLIENT_ID;
  delete process.env.MS_CLIENT_ID;
  jest.resetModules();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  process.env = { ...SAVED_ENV };
  fs.rmSync(home, { recursive: true, force: true });
});

function dispatcher() {
  const { createRequestHandler } = require('../request-handler');
  const { TOOLS } = require('../tools');
  const handle = createRequestHandler(TOOLS);
  return {
    TOOLS,
    call: (name, args = {}) =>
      handle({
        method: 'tools/call',
        params: { name, arguments: args },
        id: 1,
      }),
  };
}

function expectIsolated() {
  expect(connections).toEqual([]);
  expect(touched).toEqual([]);
}

function expectRealFilesUnchanged() {
  for (const [name, content] of Object.entries(REAL_FILES)) {
    expect(JSON.parse(fs.readFileSync(path.join(home, name), 'utf8'))).toEqual(
      content
    );
  }
}

/** A plausible value for a schema property, so validation passes. */
function sampleValue(name, schema) {
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === 'boolean') return false;
  if (type === 'number' || type === 'integer') return schema.minimum ?? 1;
  if (type === 'array') {
    return [sampleValue(name, schema.items || { type: 'string' })];
  }
  if (type === 'object') return {};
  if (/mail|recipient|attendee|^to$|^cc$|^bcc$/i.test(name)) {
    return 'a@example.com';
  }
  if (/date|time|start|end|after|before/i.test(name)) {
    return '2026-01-01T09:00:00';
  }
  return 'x';
}

test('no tool or action reaches the network or the real files', async () => {
  writeRealFiles();
  watch();
  const { TOOLS, call } = dispatcher();
  await call('auth', { action: 'authenticate' });

  let ok = 0;
  for (const tool of TOOLS) {
    const properties = tool.inputSchema?.properties || {};
    for (const action of properties.action?.enum || [undefined]) {
      const args = {};
      for (const [name, schema] of Object.entries(properties)) {
        if (['email', 'sharedMailbox', 'id', 'kqlQuery'].includes(name)) {
          continue;
        }
        args[name] = sampleValue(name, schema);
      }
      const only = action ? { action } : {};
      const all = takenArgs(tool.name, action, { ...args, ...only });
      for (const params of [only, all]) {
        const result = await call(tool.name, params);
        if (!result.isError) ok++;
      }
    }
  }
  // Enough calls got through to the mock mailbox for this to mean something.
  expect(ok).toBeGreaterThanOrEqual(25);
  expectIsolated();
  jest.restoreAllMocks();
  expectRealFilesUnchanged();
}, 30000);

test.each([
  ['folders', { action: 'create', name: 'New' }],
  ['folders', { action: 'create', name: 'New', parentFolder: 'Inbox' }],
  [
    'manage-rules',
    { action: 'create', name: 'New', sentToMe: true, markAsRead: true },
  ],
  ['manage-contact', { action: 'create', displayName: 'Jo' }],
  ['manage-category', { action: 'create', displayName: 'Plans' }],
  ['manage-focused-inbox', { action: 'set', emailAddress: 'jo@example.com' }],
  [
    'create-event',
    { subject: 'Plans', start: '2027-01-01T10:00', end: '2027-01-01T11:00' },
  ],
  ['draft', { action: 'create', subject: 'Plans' }],
  ['draft', { action: 'reply', id: 'm' }],
  ['draft', { action: 'reply-all', id: 'm' }],
  ['draft', { action: 'forward', id: 'm', to: 'jo@example.com' }],
])('%s %j gets an ID in test mode (#570)', async (name, args) => {
  watch();
  const { call } = dispatcher();
  await call('auth', { action: 'authenticate' });
  const result = await call(name, args);
  expectIsolated();
  expect(JSON.stringify(result)).toContain('simulated-item-id');
  expect(result.isError).toBeFalsy();
});

test('$batch, paging, MIME and full URLs use mock data whatever the token', async () => {
  watch();
  const graph = require('../utils/graph-api');
  const token = 'REAL-ACCESS-TOKEN';
  expect((await graph.callGraphAPI(token, 'GET', 'me/messages')).value).toEqual(
    expect.any(Array)
  );
  expect(
    (await graph.callGraphAPIPaginated(token, 'GET', 'me/messages')).value
  ).toEqual(expect.any(Array));
  await graph.callGraphAPI(
    token,
    'GET',
    'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=x'
  );
  await graph.callGraphAPI(token, 'POST', 'me/sendMail', { message: {} });
  const [batched] = await graph.callGraphAPIBatch(token, [
    { method: 'GET', path: 'me/messages' },
    { method: 'GET', path: 'me/messages/x' },
  ]);
  expect(batched.value.value).toEqual(expect.any(Array));
  expect(String(await graph.callGraphAPIRaw(token, 'x'))).toContain(
    'MIME-Version'
  );
  expectIsolated();
});

test('a real session does not count as signed in', async () => {
  writeRealFiles();
  watch();
  const { call } = dispatcher();
  const signedOut = await call('search-emails', { query: 'x' });
  expect(signedOut.content[0].text).toMatch(/Authentication required/);

  await call('auth', { action: 'authenticate' });
  const result = await call('search-emails', { query: 'x' });
  expect(result.isError).toBeFalsy();
  const about = await call('auth', { action: 'about' });
  expect(about.content[0].text).not.toMatch(/Real\.Scope/);
  expect(fs.existsSync(path.join(home, TEST_TOKENS))).toBe(true);
  expectIsolated();
});

test('an expired test session is renewed without a request', async () => {
  fs.writeFileSync(
    path.join(home, TEST_TOKENS),
    JSON.stringify({
      access_token: 'test_access_token_old',
      refresh_token: 'test_refresh_token_old',
      expires_at: Date.now() - HOUR,
    })
  );
  watch();
  const { call } = dispatcher();
  const result = await call('search-emails', { query: 'x' });
  expect(result.isError).toBeFalsy();
  const status = await call('auth', { action: 'status' });
  expect(status.content[0].text).toMatch(/Authenticated and ready/);
  expectIsolated();
});

test('a legacy token file is not migrated into the test session', () => {
  const legacy = path.join(home, '.outlook-mcp-tokens.json');
  fs.writeFileSync(legacy, '{"access_token":"REAL"}');
  require('../auth');
  expect(fs.existsSync(legacy)).toBe(true);
  expect(fs.existsSync(path.join(home, TEST_TOKENS))).toBe(false);
});

test('a client ID saved in test mode does not touch the real one', () => {
  writeRealFiles();
  watch();
  const clientConfig = require('../auth/client-config');
  expect(clientConfig.resolveClientId()).toBe('');
  const id = '99999999-2222-3333-4444-555555555555';
  clientConfig.saveClientId(id);
  expect(clientConfig.resolveClientId()).toBe(id);
  expectIsolated();
  jest.restoreAllMocks();
  expectRealFilesUnchanged();
});

test('sign-in requests are refused if any code path gets that far', async () => {
  watch();
  const deviceCode = require('../auth/device-code');
  await expect(
    deviceCode.initiateDeviceCodeFlow('id', ['Mail.Read'])
  ).rejects.toThrow(/test mode/i);
  await expect(deviceCode.pollForToken('id', 'code', 0, 60)).rejects.toThrow(
    /test mode/i
  );
  const TokenStorage = require('../auth/token-storage');
  const storage = new TokenStorage({ clientId: 'id', clientSecret: 's' });
  await expect(storage.exchangeCodeForTokens('code')).rejects.toThrow(
    /test mode/i
  );
  expectIsolated();
});

test('the browser auth server does not start', () => {
  const run = spawnSync(
    process.execPath,
    [path.join(ROOT, 'outlook-auth-server.js')],
    { cwd: home, env: process.env, encoding: 'utf8', timeout: 30_000 }
  );
  expect(run.status).toBe(1);
  expect(run.stderr).toMatch(/USE_TEST_MODE/);
});
