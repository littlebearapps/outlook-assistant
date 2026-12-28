/**
 * Browser auth server console output (#278). It may tell the user where to
 * sign in, but never prints the client secret, the CSRF state or an
 * authorisation code, and Azure error descriptions are redacted. Also checks
 * that the tokens it saves are owner-only (#429).
 *
 * The token endpoint is stubbed by a preload, so nothing leaves the machine.
 * Spawns `outlook-auth-server.js` (fixed port 3333); skipped if the port is
 * already taken on this machine.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const ENTRY = path.join(__dirname, '..', '..', 'outlook-auth-server.js');
const CLIENT_ID = 'aaaaaaaa-2222-3333-4444-555555555555';
const SECRET = 'super-secret-client-value';
const ADDRESS = 'jane.doe@example.com';

/**
 * Sends every HTTPS request from the child to a local server instead, which
 * answers by authorisation code: `malformed` gets a 200 that isn't JSON,
 * `empty` a 200 without tokens, `refused` an OAuth error, `echo` an error that
 * repeats the secret and the code, `dropped` a reply cut off half way, and
 * anything else tokens. A request with no time limit gets an error (#428).
 */
const STUB = `
const http = require('http');
const https = require('https');
const querystring = require('querystring');
const REPLIES = {
  malformed: () => [200, 'x{"SECRET'],
  empty: () => [200, '{}'],
  refused: () => [400, JSON.stringify({ error: 'invalid_grant', error_description: 'AADSTS70000: code used', extra: 'SECRET' })],
  echo: (form) => [400, JSON.stringify({ error: 'invalid_client', error_description: 'AADSTS1: ' + form.client_secret + ' for ' + form.code })],
  wrongsecret: (form) => [401, JSON.stringify({ error: 'invalid_client', error_description: 'AADSTS7000215: Invalid <b>secret</b> ' + form.client_secret + ' raw-text' })],
  expiredsecret: () => [401, JSON.stringify({ error: 'invalid_client', error_description: 'AADSTS7000222: raw-text' })],
  untimed: () => [500, '{}'],
  tokens: () => [200, JSON.stringify({ access_token: 'stub-access', refresh_token: 'stub-refresh', expires_in: 3600 })],
};
const endpoint = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const form = querystring.parse(body);
  if (form.code === 'dropped') {
    res.writeHead(200, { 'Content-Length': 100 });
    res.write('{"access_token":', () => setTimeout(() => res.destroy(), 20));
    return;
  }
  const kind = req.headers['x-timed'] ? form.code.split('-')[0] : 'untimed';
  const [status, text] = (REPLIES[kind] || REPLIES.tokens)(form);
  res.writeHead(status);
  res.end(text);
});
endpoint.listen(0, '127.0.0.1');
https.request = ({ method, headers, signal }, cb) => http.request({
  host: '127.0.0.1',
  port: endpoint.address().port,
  method,
  headers: signal instanceof AbortSignal ? { ...headers, 'x-timed': '1' } : headers,
  signal,
}, cb);
// SIGUSR2 moves the child's clock on by 11 minutes.
const now = Date.now;
let ahead = 0;
Date.now = () => now() + ahead;
process.on('SIGUSR2', () => {
  ahead += 11 * 60 * 1000;
  console.log('clock moved');
});
`;

function portFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

function get(urlPath) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: 3333, path: urlPath }, (res) => {
        res.body = '';
        res.on('data', (chunk) => (res.body += chunk));
        res.on('end', () => resolve(res));
      })
      .on('error', reject);
  });
}

/** Let the child's console output arrive. */
function pause(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

let child;
let output = '';
let home;
let tokenPath;
let available = true;

beforeAll(async () => {
  available = await portFree(3333);
  if (!available) return;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-auth-server-'));
  tokenPath = path.join(home, '.outlook-assistant-tokens.json');
  fs.writeFileSync(tokenPath, '{"access_token":"old"}');
  fs.chmodSync(tokenPath, 0o644);
  const stub = path.join(home, 'stub-https.js');
  fs.writeFileSync(stub, STUB);
  child = spawn(process.execPath, ['--require', stub, ENTRY], {
    cwd: home, // no stray .env picked up by dotenv
    env: {
      ...process.env,
      HOME: home,
      OUTLOOK_CLIENT_ID: CLIENT_ID,
      OUTLOOK_CLIENT_SECRET: SECRET,
    },
  });
  const collect = (chunk) => {
    output += chunk.toString();
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`auth server did not start:\n${output}`)),
      10000
    );
    child.stdout.on('data', () => {
      if (output.includes('Authentication server running')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}, 15000);

afterAll(() => {
  if (child) child.kill('SIGKILL');
  if (home) fs.rmSync(home, { recursive: true, force: true });
});

test('sign-in redirect is announced without the state or secret', async () => {
  if (!available) return;
  const res = await get('/auth');
  expect(res.statusCode).toBe(302);
  const state = new URL(res.headers.location).searchParams.get('state');
  await pause(100);
  expect(output).toMatch(/Redirecting to Microsoft sign-in/);
  expect(output).not.toContain(state);
  expect(output).not.toContain(SECRET);
});

const OTHER_ID = '99999999-8888-7777-6666-555555555555';

test.each([
  ['another app', `client_id=${OTHER_ID}`],
  ['one of two', `client_id=${CLIENT_ID}&client_id=${OTHER_ID}`],
  ['markup', `client_id=${encodeURIComponent('<b>x</b>')}`],
])(
  'a link for a different client ID is refused: %s (#513)',
  async (_name, query) => {
    if (!available) return;
    output = '';
    const res = await get(`/auth?${query}`);
    expect(res.statusCode).toBe(400);
    expect(res.headers.location).toBeUndefined();
    expect(res.body).toMatch(/different Azure app/);
    expect(res.body).toMatch(/OUTLOOK_CLIENT_ID/);
    await pause(100);
    expect(output).toMatch(/different client ID/);
    expect(res.body + output).not.toContain(OTHER_ID);
    expect(res.body + output).not.toContain(CLIENT_ID);
    expect(res.body).not.toContain('<b>x');
  }
);

test.each([
  ['the same ID', `?client_id=${CLIENT_ID}`],
  ['the same ID in capitals', `?client_id=${CLIENT_ID.toUpperCase()}`],
  ['a blank ID', '?client_id='],
  ['no ID', ''],
])(
  "sign-in uses the auth server's own client ID: %s (#513)",
  async (_name, query) => {
    if (!available) return;
    const res = await get(`/auth${query}`);
    expect(res.statusCode).toBe(302);
    const sent = new URL(res.headers.location).searchParams;
    expect(sent.get('client_id')).toBe(CLIENT_ID);
  }
);

test('an Azure error description is redacted', async () => {
  if (!available) return;
  const description = `AADSTS50020: User account ${ADDRESS} does not exist in tenant`;
  const res = await get(
    `/auth/callback?error=access_denied&error_description=${encodeURIComponent(description)}`
  );
  expect(res.statusCode).toBe(400);
  await pause(100);
  expect(output).toContain('AADSTS50020');
  expect(output).not.toContain(ADDRESS);
});

test('a callback with a code never prints the code', async () => {
  if (!available) return;
  const res = await get(
    '/auth/callback?code=0.AXoA-auth-code-value&state=bogus'
  );
  expect(res.statusCode).toBe(403);
  await pause(100);
  expect(output).not.toContain('0.AXoA-auth-code-value');
});

test('a completed sign-in saves the tokens with mode 0600 (#429)', async () => {
  if (!available) return;
  const auth = await get('/auth');
  const state = new URL(auth.headers.location).searchParams.get('state');
  const res = await get(`/auth/callback?code=auth-code&state=${state}`);
  expect(res.statusCode).toBe(200);
  expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8'))).toMatchObject({
    access_token: 'stub-access',
    client_id: CLIENT_ID, // Which app the tokens belong to (#484)
  });
  await pause(100);
  expect(output).not.toContain(CLIENT_ID);
  if (process.platform !== 'win32') {
    expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
  }
});

test('a response that cannot be parsed is never quoted', async () => {
  if (!available) return;
  const auth = await get('/auth');
  const state = new URL(auth.headers.location).searchParams.get('state');
  const res = await get(`/auth/callback?code=malformed&state=${state}`);
  expect(res.statusCode).toBe(500);
  await pause(100);
  expect(res.body + output).toMatch(/could not be read/);
  expect(res.body + output).not.toContain('SECRET');
});

test('a refused exchange reports the OAuth error, not the response body', async () => {
  if (!available) return;
  const auth = await get('/auth');
  const state = new URL(auth.headers.location).searchParams.get('state');
  const res = await get(`/auth/callback?code=refused&state=${state}`);
  expect(res.statusCode).toBe(500);
  await pause(100);
  expect(output).toMatch(
    /failed with status 400: invalid_grant: AADSTS70000: code used/
  );
  expect(res.body + output).not.toContain('SECRET');
});

/** Finish a sign-in with this authorisation code. */
async function callback(code) {
  const auth = await get('/auth');
  const state = new URL(auth.headers.location).searchParams.get('state');
  return get(`/auth/callback?code=${code}&state=${state}`);
}

test('a secret or code echoed in the error is masked', async () => {
  if (!available) return;
  const res = await callback('echo-1234-auth-code');
  expect(res.statusCode).toBe(500);
  await pause(100);
  expect(output).toMatch(/invalid_client: AADSTS1: \S+ for /);
  expect(res.body + output).not.toContain(SECRET);
  expect(res.body + output).not.toContain('echo-1234-auth-code');
});

test.each([
  ['wrongsecret', /did not accept .*AADSTS7000215/],
  ['expiredsecret', /has expired .*AADSTS7000222/],
])(
  'the page explains a refused client secret: %s (#528)',
  async (code, message) => {
    if (!available) return;
    output = '';
    const res = await callback(code);
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatch(message);
    expect(res.body).toMatch(/Set OUTLOOK_CLIENT_SECRET .*the auth server/);
    expect(res.body).toMatch(/MCP server needs the same secret/);
    // Our own text only, never the reply.
    expect(res.body).not.toMatch(/raw-text|<b>|&lt;b/);
    await pause(100);
    expect(output).toMatch(/AADSTS70002/);
    expect(res.body + output).not.toContain(SECRET);
  }
);

test('any other refusal keeps the general page', async () => {
  if (!available) return;
  const res = await callback('refused');
  expect(res.body).toContain('Please try authenticating again');
  expect(res.body).not.toMatch(/OUTLOOK_CLIENT_SECRET|code used/);
});

test('the same for an error on the callback itself', async () => {
  if (!available) return;
  output = '';
  const res = await get(
    `/auth/callback?error=server_error&error_description=${encodeURIComponent(`bad ${SECRET}`)}`
  );
  await pause(100);
  expect(res.body).toContain('server_error');
  expect(res.body + output).not.toContain(SECRET);
});

test('a reply without tokens is a failure, and nothing is saved', async () => {
  if (!available) return;
  const before = fs.readFileSync(tokenPath, 'utf8');
  const res = await callback('empty');
  expect(res.statusCode).toBe(500);
  expect(res.body).not.toContain('Authentication Successful');
  expect(fs.readFileSync(tokenPath, 'utf8')).toBe(before);
});

test('a connection dropped mid-reply shows the error page', async () => {
  if (!available) return;
  const res = await Promise.race([callback('dropped'), pause(2000)]);
  expect(res?.statusCode).toBe(500);
});

test('a sign-in state is refused once it is 10 minutes old (#458)', async () => {
  if (!available) return;
  const auth = await get('/auth');
  const state = new URL(auth.headers.location).searchParams.get('state');
  child.kill('SIGUSR2');
  while (!output.includes('clock moved')) await pause(10);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await get(`/auth/callback?code=auth-code&state=${state}`);
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('invalid or expired');
  }
});
