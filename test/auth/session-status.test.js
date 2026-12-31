// #547. Use the real dispatcher, token file and Graph client. Only HTTPS is stubbed.
const { EventEmitter } = require('events');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

const originalEnv = { ...process.env };
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-status-'));
process.env.HOME = home;
process.env.OUTLOOK_CLIENT_ID = '11111111-2222-3333-4444-555555555555';
process.env.OUTLOOK_SHARED_MAILBOX = 'true';

const { tokenStorage } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const dispatch = createRequestHandler(TOOLS);
const file = tokenStorage.config.tokenStorePath;
tokenStorage.config.refreshConflictWaitMs = 1;

async function call(name, args) {
  const result = await dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  return { text: result.content[0].text, isError: Boolean(result.isError) };
}
const auth = (action, args) => call('auth', { action, ...args });
const status = () => auth('status');
const about = () => auth('about');
const complete = () => auth('device-code-complete');
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));

let number = 0;
let session;
let graph;
let renewal;
let requests;
let scopes;
const save = (changes) =>
  fs.writeFileSync(file, JSON.stringify({ ...session, ...changes }));

function answer(headers, body) {
  if (headers.Authorization) {
    requests.push(headers.Authorization);
    return typeof graph === 'function' ? graph() : graph;
  }
  const form = new URLSearchParams(body);
  if (form.has('device_code')) return [200, session];
  if (!form.has('grant_type')) {
    return [
      200,
      {
        device_code: `device-${number}`,
        user_code: 'NEWCODE',
        verification_uri: 'https://example.com',
        expires_in: 900,
        interval: 0.001,
      },
    ];
  }
  scopes.push(form.get('scope'));
  return renewal;
}

beforeEach(() => {
  number++;
  session = {
    access_token: `access-${number}`,
    refresh_token: `refresh-${number}`,
    auth_method: 'device-code',
    expires_in: 3600,
    expires_at: Date.now() + 3600000,
  };
  requests = [];
  scopes = [];
  graph = [401, { error: { message: 'private response' } }];
  renewal = [200, { access_token: `renewed-${number}`, expires_in: 3600 }];
  tokenStorage.forgetCachedSession();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(https, 'request').mockImplementation((_url, { headers }, cb) => {
    const req = new EventEmitter();
    let body;
    req.write = (data) => {
      body = data;
    };
    req.destroy = () => {};
    req.end = () => {
      const [statusCode, reply] = answer(headers, body);
      if (statusCode === 'timeout') return;
      if (!statusCode) return req.emit('error', new Error('offline'));
      const res = new EventEmitter();
      res.statusCode = statusCode;
      cb(res);
      res.emit('data', JSON.stringify(reply));
      res.emit('end');
    };
    return req;
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const name of fs.readdirSync(home)) {
    fs.rmSync(path.join(home, name), { recursive: true });
  }
});
afterAll(() => {
  process.env = originalEnv;
  fs.rmSync(home, { recursive: true, force: true });
});

const refused = /Microsoft Graph refused the access token/i;
const batch = { action: 'flag', ids: ['A', 'B'] };
test.each([
  ['search-emails', {}, null],
  [
    'search-emails',
    {
      deltaMode: true,
      deltaToken:
        'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=x',
    },
    null,
  ],
  ['export', { target: 'mime', id: 'm' }, null],
  ['update-email', batch, null],
  [
    'update-email',
    batch,
    [
      200,
      {
        responses: [
          { id: '0', status: 401 },
          { id: '1', status: 401 },
        ],
      },
    ],
  ],
])(
  '%s %j 401 (reply %j) reaches status without a Graph probe',
  async (name, args, reply) => {
    save({ refresh_token: undefined });
    if (reply) graph = reply;
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain('private response');
    expect(requests.length).toBeGreaterThan(0);
    const count = requests.length;
    const { text } = await status();
    expect(text).toMatch(refused);
    expect(text).toMatch(/about.*authenticate.*force=true/s);
    expect(text).not.toMatch(/ready/i);
    expect(requests).toHaveLength(count);
    expect(scopes).toHaveLength(0);
  }
);

test('a success in the same unordered batch cannot clear a refusal', async () => {
  save({ refresh_token: undefined });
  graph = [
    200,
    {
      responses: [
        { id: '0', status: 401 },
        { id: '1', status: 200 },
      ],
    },
  ];
  await call('update-email', batch);
  expect((await status()).text).toMatch(refused);
  graph = [200, { mail: 'user@example.com' }];
  await about();
  expect((await status()).text).toMatch(/ready/);
});

test('a refusal on the next page also reaches status', async () => {
  save({ refresh_token: undefined });
  const next = 'https://graph.microsoft.com/v1.0/me/messages?$skip=1';
  graph = () =>
    requests.length === 1
      ? [200, { value: [], '@odata.nextLink': next }]
      : [401, {}];
  await call('search-emails', {});
  expect(requests).toHaveLength(2);
  expect((await status()).text).toMatch(refused);
});

test('one renewal after a 401, even if the replacement is refused, until Graph accepts it', async () => {
  save();
  await about();
  await Promise.all([about(), about()]);
  expect(requests).toEqual([
    `Bearer ${session.access_token}`,
    `Bearer renewed-${number}`,
    `Bearer renewed-${number}`,
  ]);
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 120000);
  expect((await status()).text).toMatch(refused);
  expect(scopes).toHaveLength(1);
  graph = [200, { mail: 'user@example.com' }];
  await about();
  expect((await status()).text).toMatch(/ready/);
  graph = [401, {}];
  await about();
  await status();
  expect(scopes).toHaveLength(2);
});

test('a successful renewal is used and another sign-in does not inherit refusals', async () => {
  save();
  await about();
  expect((await status()).text).toMatch(/ready/);
  expect(requests).toHaveLength(1);
  expect(scopes).toHaveLength(1);
  await about();
  save({ access_token: 'different' });
  expect((await status()).text).toMatch(/ready/);
  expect(scopes).toHaveLength(1);
});

test.each([
  ['no answer', {}, [0]],
  ['outage', {}, [503, {}]],
  [
    'secret',
    { auth_method: 'browser' },
    [
      401,
      {
        error: 'invalid_client',
        error_description: 'AADSTS7000215: invalid client secret',
      },
    ],
  ],
  ['client ID', { client_id: 'other-app' }, [400, {}]],
])(
  '%s leaves the refused token usable without repeated renewals',
  async (reason, changes, reply) => {
    save(changes);
    renewal = reply;
    await about();
    const warning = (await status()).text;
    expect(warning).toMatch(refused);
    if (reason === 'client ID') {
      expect(warning).toMatch(/client\) ID has changed/);
    }
    if (reason === 'client ID' || reason === 'secret') {
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 120000);
    }
    await about();
    expect((await status()).text).toMatch(refused);
    expect(scopes).toHaveLength(reason === 'client ID' ? 0 : 1);
    graph = [200, { mail: 'user@example.com' }];
    await about();
    expect(requests).toEqual(Array(3).fill(`Bearer ${session.access_token}`));
    expect((await status()).text).toMatch(/ready/);
  }
);

test('the first successful call with a renewed token allows a later renewal', async () => {
  save();
  await about();
  graph = [200, { mail: 'user@example.com' }];
  await about();
  graph = [401, {}];
  await about();
  renewal[1].access_token = 'next';
  expect((await status()).text).toMatch(/ready/);
  expect(scopes).toHaveLength(2);
});

test.each(['expired', 'refused'])(
  'a later call can renew the same %s session after invalid_grant (#72)',
  async (kind) => {
    save(kind === 'expired' ? { expires_at: 1 } : {});
    if (kind === 'refused') await about();
    const before = fs.readFileSync(file, 'utf8');
    renewal = [400, { error: 'invalid_grant' }];
    expect((await status()).text).toMatch(/Not authenticated/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    renewal = [200, { access_token: `recovered-${number}`, expires_in: 3600 }];
    graph = [200, { mail: 'user@example.com' }];
    expect((await about()).text).toContain('user@example.com');
    expect(requests.at(-1)).toBe(`Bearer recovered-${number}`);
    expect(scopes).toHaveLength(2);
  }
);

test.each([
  ['unreachable', [0]],
  ['timeout', ['timeout']],
  ['service failure', [503, {}]],
  ['temporary OAuth error', [400, { error: 'temporarily_unavailable' }]],
])(
  'after a 401 and %s, retry at most once per minute',
  async (_label, reply) => {
    save();
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    jest.replaceProperty(tokenStorage.config, 'tokenRequestTimeoutMs', 10);
    await about();
    renewal = reply;
    expect((await status()).text).toMatch(refused);
    clock.mockReturnValue(start + 59999);
    expect((await status()).text).toMatch(refused);
    expect(scopes).toHaveLength(1);
    clock.mockReturnValue(start + 60000);
    await Promise.all([status(), status()]);
    expect(scopes).toHaveLength(2);
    renewal = [200, { access_token: `back-${number}`, expires_in: 3600 }];
    clock.mockReturnValue(start + 119999);
    expect((await status()).text).toMatch(refused);
    expect(scopes).toHaveLength(2);
    clock.mockReturnValue(start + 120000);
    expect((await status()).text).toMatch(/ready/);
    expect(scopes).toHaveLength(3);
    expect(requests).toHaveLength(1);
  }
);

test('invalid_grant after a 401 reports sign-out while Microsoft keeps rejecting renewal', async () => {
  save();
  renewal = [400, { error: 'invalid_grant' }];
  await about();
  expect((await status()).text).toMatch(/Not authenticated/);
  expect((await call('search-emails', {})).text).toMatch(
    /Authentication required/
  );
  expect(scopes).toHaveLength(2);
  expect(requests).toHaveLength(1);
});

function unreadable() {
  fs.rmSync(file, { force: true });
  fs.mkdirSync(file);
}

test.each(['status', 'about', 'authenticate', 'search-emails'])(
  '%s reports a real token file read failure',
  async (action) => {
    unreadable();
    const result =
      action === 'search-emails' ? await call(action, {}) : await auth(action);
    expect(result.text).toMatch(/saved sign-in.*read.*EISDIR/i);
    expect(result.text).toMatch(
      /owner and permissions.*~\/.outlook-assistant-tokens.json/i
    );
    expect(result.text).not.toContain(home);
    expect(result.text).not.toMatch(
      /not authenticated|authentication required|not signed in/i
    );
    if (action === 'about') {
      expect(result.text).toMatch(/\*\*Granted scopes\*\*: unknown/);
      expect(result.text).toMatch(/Shared mailboxes \| Enabled[^|]*unknown/);
    } else {
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/Next step:/);
    }
    expect(https.request).not.toHaveBeenCalled();
  }
);

test('passing a client ID without force also checks for an unreadable sign-in', async () => {
  unreadable();
  const result = await auth('authenticate', {
    clientId: process.env.OUTLOOK_CLIENT_ID,
  });
  expect(result.text).toContain('EISDIR');
  expect(https.request).not.toHaveBeenCalled();
});

if (process.getuid?.() > 0) {
  test('EACCES stops an ordinary sign-in but force can replace the file', async () => {
    save();
    fs.chmodSync(file, 0);
    expect((await auth('authenticate')).text).toMatch(/EACCES/);
    expect(https.request).not.toHaveBeenCalled();
    expect((await auth('authenticate', { force: true })).text).toContain(
      'NEWCODE'
    );
    expect((await complete()).text).toMatch(/Authentication successful/);
    expect((await status()).text).toMatch(/ready/);
  });
}

test('a cached session survives a read failure', async () => {
  save();
  await status();
  unreadable();
  expect((await status()).text).toMatch(/ready/);
});

test.each(['invalid_grant', '401', 'outage', 'unreadable', '401 then outage'])(
  'used code after %s does not promise access',
  async (problem) => {
    if (problem === 'invalid_grant' || problem === 'outage') {
      session.expires_in = 1;
    }
    await auth('authenticate', { force: true });
    expect((await complete()).text).toMatch(/Authentication successful/);
    if (problem === 'unreadable') unreadable();
    if (problem === '401 then outage') {
      await about();
      renewal = [503, {}];
      expect((await status()).text).toMatch(refused);
    }
    if (problem === '401') {
      await about();
      await about();
    }
    if (problem === 'invalid_grant') {
      renewal = [400, { error: 'invalid_grant' }];
      expect((await status()).text).toMatch(/Not authenticated/);
    }
    if (problem === 'outage') renewal = [503, {}];
    const result = await complete();
    expect(result.text).not.toMatch(/already worked|now use Outlook/);
    expect(result.isError).toBe(true);
    if (problem.startsWith('401')) {
      expect(result.text).toMatch(refused);
      expect(result.text).not.toMatch(/has ended/);
      expect(result).toEqual(await status());
    }
    if (problem.endsWith('outage')) {
      expect(result.text).toMatch(/having problems.*retry/s);
    } else if (problem === 'unreadable') expect(result.text).toMatch(/EISDIR/);
    else if (problem === 'invalid_grant') {
      expect(result.text).toMatch(
        /code.*used.*session.*ended.*action=authenticate/is
      );
    }
  }
);

const grants = ['Mail.Read.Shared', 'Mail.ReadWrite.Shared'];
test.each([true, false])(
  'about displays the latest scopes without narrowing the next request (legacy file: %s)',
  async (legacy) => {
    save({
      expires_at: 1,
      scope: grants.join(' '),
      granted_scopes: legacy ? undefined : grants,
    });
    renewal[1].scope = 'Mail.Read.Shared';
    renewal[1].expires_in = 1;
    graph = [200, { mail: 'user@example.com' }];
    const { text } = await about();
    expect(text).toMatch(/\*\*Granted scopes\*\*: Mail.Read.Shared$/m);
    expect(text).toMatch(/Mail.ReadWrite.Shared not granted/);
    expect(read().scope).toBe('Mail.Read.Shared');
    const requested = [...grants, 'offline_access'];
    expect(read().granted_scopes).toEqual(legacy ? requested : grants);
    renewal[1].scope = '   ';
    await status();
    expect(read().scope).toBe('Mail.Read.Shared');
    expect(scopes).toEqual([requested.join(' '), requested.join(' ')]);
  }
);

test.each([400, 401, 503])(
  'temporarily_unavailable at %i gives retry advice and recovers',
  async (code) => {
    save({ expires_at: 1 });
    renewal = [code, { error: 'temporarily_unavailable' }];
    const { text, isError } = await call('search-emails', {});
    expect(isError).toBe(true);
    expect(text).toMatch(
      /sign-in service is having problems.*Next step: .*retry/s
    );
    expect(text).not.toMatch(/Authentication required/);
    renewal = [200, { access_token: 'back', expires_in: 3600 }];
    expect((await status()).text).toMatch(/ready/);
  }
);
