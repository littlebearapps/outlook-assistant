// Device-code advice through both real OAuth steps, with no network (#548).
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

jest.mock('../../utils/graph-api', () => ({ callGraphAPI: jest.fn() }));

const earlier = '11111111-2222-3333-4444-aaaaaaaaaaaa';
const supplied = '99999999-2222-3333-4444-bbbbbbbbbbbb';
const code = {
  user_code: 'TESTCODE',
  device_code: 'test-device',
  verification_uri: 'https://example.com/device',
  expires_in: 900,
  interval: 0.001,
};
const unsupported = { error: 'invalid_scope' };
const consent = { ...unsupported, error_codes: [65001] };
const refused = { error: 'invalid_client', error_description: 'AADSTS700016' };
const start = { action: 'authenticate', clientId: supplied };
const finish = { action: 'device-code-complete' };
let home;
let replies;
let requestIds;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-device-messages-'));
  jest.replaceProperty(process, 'env', { HOME: home });
  jest.spyOn(console, 'error').mockImplementation();
  jest.spyOn(console, 'warn').mockImplementation();
  jest.resetModules();
  replies = [];
  requestIds = [];
  jest.spyOn(https, 'request').mockImplementation((_url, _options, cb) => ({
    on() {},
    write(data) {
      requestIds.push(new URLSearchParams(data).get('client_id'));
    },
    end() {
      const body = replies.shift();
      cb({
        statusCode: body.error ? 400 : 200,
        on(event, fn) {
          if (event === 'data') fn(JSON.stringify(body));
          if (event === 'end') fn();
        },
      });
    },
  }));
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

async function auth(args, fails = false) {
  const { createRequestHandler } = require('../../request-handler');
  const { authTools } = require('../../auth');
  const result = await createRequestHandler(authTools)({
    method: 'tools/call',
    params: { name: 'auth', arguments: args },
    id: 1,
  });
  expect(Boolean(result.isError)).toBe(fails);
  return result.content[0].text;
}

function expectRecovery(text) {
  expect(text).toMatch(/saved your Azure Application \(client\) ID/i);
  expect(text).toMatch(/can.t be renewed|cannot be renewed/i);
  expect(text).toContain(`auth action=authenticate clientId=${earlier}`);
  expect(text).toMatch(/renew.*again.*without (?:finishing|completing)/i);
}

describe('changing the saved client ID', () => {
  beforeEach(() => {
    require('../../auth/client-config').saveClientId(earlier);
    fs.writeFileSync(
      path.join(home, '.outlook-assistant-tokens.json'),
      JSON.stringify({
        client_id: earlier,
        auth_method: 'device-code',
        access_token: 'old',
        refresh_token: 'renew',
        expires_at: Date.now() - 1000,
      })
    );
  });

  test('the error explains how to restore renewal without finishing sign-in', async () => {
    replies.push(refused, code, { access_token: 'renewed', expires_in: 3600 });
    const text = await auth(start, true);
    expect(text).toContain('AADSTS700016');
    expect(require('../../auth/client-config').loadSavedClientId()).toBe(
      supplied
    );
    expect(await auth({ action: 'status' }, true)).toMatch(/ID has changed/);
    expectRecovery(text);
    await auth({ ...start, clientId: earlier });
    expect(await auth({ action: 'status' })).toMatch(/Authenticated and ready/);
  });

  test.each(['expiry', 'request failure', 'poll failure'])(
    'restoring the original ID keeps renewal after %s',
    async (outcome) => {
      replies.push(refused);
      expectRecovery(await auth(start, true));
      const restore = { ...start, clientId: earlier.toUpperCase() };
      if (outcome !== 'request failure') {
        replies.push(code);
        await auth(restore);
        jest.resetModules();
      }
      if (outcome === 'expiry') {
        jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 901000);
      } else {
        replies.push(refused);
      }
      const text = await auth(
        outcome === 'request failure' ? restore : finish,
        true
      );
      expect(text).toMatch(/saved session.*still in place.*can renew/i);
      expect(text).not.toMatch(/go back|can.t be renewed|clientId=/i);
      expect(text).not.toContain(supplied);
      replies.push({ access_token: 'renewed', expires_in: 3600 });
      expect(await auth({ action: 'status' })).toMatch(
        /Authenticated and ready/
      );
    }
  );

  test.each(['missing', 'legacy', 'unrelated'])(
    'no renewal advice when the session is %s',
    async (kind) => {
      const file = path.join(home, '.outlook-assistant-tokens.json');
      if (kind === 'missing') fs.unlinkSync(file);
      else {
        fs.writeFileSync(
          file,
          JSON.stringify({
            refresh_token: 'renew',
            client_id:
              kind === 'legacy'
                ? undefined
                : 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          })
        );
      }
      replies.push(refused);
      const text = await auth(start, true);
      expect(text).toMatch(/Saved your Azure Application/);
      expect(text).toContain(`auth action=authenticate clientId=${earlier}`);
      expect(text).not.toMatch(/session|renew/i);
    }
  );

  test.each([
    ['a refresh token', { access_token: 'access', auth_method: 'device-code' }],
    ['the browser client secret', { refresh_token: 'renew' }],
  ])(
    'a matching session without %s cannot promise renewal',
    async (_missing, session) => {
      replies.push(code, refused);
      await auth(start);
      fs.writeFileSync(
        path.join(home, '.outlook-assistant-tokens.json'),
        JSON.stringify({ client_id: supplied, ...session })
      );
      const text = await auth(finish, true);
      expect(text).not.toMatch(/renew|go back|clientId=/i);
    }
  );

  test.each(['none', 'request', 'poll'])(
    'the advice survives restart (fallback at %s)',
    async (fallback) => {
      process.env.OUTLOOK_SHARED_MAILBOX = 'send';
      if (fallback === 'request') replies.push(unsupported);
      replies.push(code);
      const issued = await auth(start);
      if (fallback === 'poll') {
        replies.push(unsupported, { ...code, device_code: 'replacement' });
        expect(await auth(finish)).toContain('TESTCODE');
      }
      jest.resetModules();
      replies.push(refused);
      expectRecovery(await auth(finish, true));
      expect(issued).toMatch(/Saved your Azure Application/);
    }
  );

  test('a failed fallback request still knows the earlier ID', async () => {
    process.env.OUTLOOK_SHARED_MAILBOX = 'send';
    replies.push(code, unsupported, consent);
    await auth(start);
    const text = await auth(finish, true);
    expectRecovery(text);
    expect(text).toMatch(/approve every requested permission/i);
    expect(text).not.toContain('.Shared');
  });

  test.each(['browser', 'device-code'])(
    'the saved file disappears before %s sign-in starts',
    async (method) => {
      const { renameSync } = fs;
      jest.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
        renameSync(from, to);
        fs.unlinkSync(to);
      });
      const text = await auth({ ...start, method }, true);
      expect(text).toContain('not configured');
      expectRecovery(text);
      expect(https.request).not.toHaveBeenCalled();
    }
  );

  test('a restart with the earlier ID in the environment keeps it private', async () => {
    replies.push(code, refused);
    await auth(start);
    jest.resetModules();
    process.env.OUTLOOK_CLIENT_ID = earlier;
    const text = await auth(finish, true);
    expect(text).not.toContain(earlier);
    expect(text).toMatch(/earlier ID.*already in (effect|use)/i);
  });

  test('expiry after a restart still explains the change', async () => {
    replies.push(code);
    await auth(start);
    jest.resetModules();
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 901000);
    expectRecovery(await auth(finish, true));
    expect(https.request).toHaveBeenCalledTimes(1);
  });

  test.each([false, true])('same ID (env %s) has no warning', async (env) => {
    if (env) process.env.OUTLOOK_CLIENT_ID = earlier;
    replies.push(code, refused);
    const issued = await auth({ ...start, clientId: earlier.toUpperCase() });
    const text = await auth(finish, true);
    expect(issued + text).not.toMatch(
      /Saved your Azure|clientId=|aaaaaaaaaaaa/i
    );
  });
});

test('a fallback uses the pending client ID after the configured ID changes', async () => {
  process.env.OUTLOOK_SHARED_MAILBOX = 'send';
  replies.push(
    code,
    unsupported,
    { ...code, device_code: 'replacement' },
    refused
  );
  await auth(start);
  require('../../auth/client-config').saveClientId(earlier);
  jest.resetModules();
  expect(await auth(finish)).toContain('TESTCODE');
  await auth(finish, true);
  expect(requestIds).toEqual([supplied, supplied, supplied, supplied]);
});

test('first ID saved gives a way to supply another', async () => {
  replies.push(refused);
  const text = await auth(start, true);
  expect(text).toMatch(/Saved your Azure Application/);
  expect(text).toContain('auth action=authenticate clientId=<id>');
  expect(text).not.toMatch(/earlier session/i);
});

describe.each(['request', 'poll'])('at the code %s', (step) => {
  async function failure(body, fallback = false) {
    process.env.OUTLOOK_CLIENT_ID ||= earlier;
    if (fallback) replies.push(unsupported);
    if (step === 'poll') replies.push(code);
    replies.push(body);
    const request = { action: 'authenticate', force: true };
    if (step === 'poll') await auth(request);
    const expected = 1 + Number(fallback) + Number(step === 'poll');
    const text = await auth(step === 'poll' ? finish : request, true);
    expect(https.request).toHaveBeenCalledTimes(expected);
    expect(text).not.toContain(process.env.OUTLOOK_CLIENT_ID);
    return text;
  }

  test.each(['off', 'full', 'base'])(
    'consent wins over invalid_scope (%s)',
    async (scopes) => {
      if (scopes !== 'off') process.env.OUTLOOK_SHARED_MAILBOX = 'send';
      const text = await failure(consent, scopes === 'base');
      expect(text.match(/AADSTS65001/g)).toHaveLength(1);
      expect(text).toMatch(/approve every requested permission/i);
      expect(text).toMatch(/administrator.*grant consent/i);
      if (scopes === 'full') {
        expect(text).toContain('Mail.Read.Shared');
        expect(text).toContain('Mail.ReadWrite.Shared');
        expect(text).toContain('Mail.Send.Shared');
      } else {
        expect(text).not.toContain('.Shared');
      }
    }
  );

  test.each([undefined, 'AADSTS7000218'])(
    'one public client hint for invalid_client with description %s',
    async (description) => {
      const text = await failure({
        error: 'invalid_client',
        error_description: description,
      });
      expect(text.match(/Allow public client flows/g)).toHaveLength(1);
    }
  );

  test('invalid_grant never suggests a refresh token expired', async () => {
    const text = await failure({ error: 'invalid_grant' });
    expect(text).not.toMatch(/refresh token/i);
  });

  test('consent advice replaces the description just once', async () => {
    const text = await failure({
      error: 'invalid_grant',
      error_description: 'AADSTS65001: consent required for user@example.com',
    });
    expect(text.match(/AADSTS65001/g)).toHaveLength(1);
    expect(text).toMatch(/approve every requested permission/i);
    expect(text).not.toMatch(/user@example.com|refresh token/i);
  });

  test.each([supplied, '11111111-2222-3333-4444-555555555555'])(
    'the supplied ID %s and Microsoft support IDs stay readable',
    async (id) => {
      const trace = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
      const correlation = '78df889b-5db4-4164-afc8-c95bdc84fa4a';
      const request = { ...start, clientId: id };
      if (step === 'poll') {
        replies.push(code);
        await auth(request);
      }
      replies.push({
        ...refused,
        error_description: `AADSTS700016: Application with identifier '${id}' was not found in the directory 'Contoso'. User 'user@example.com'. Trace ID: ${trace} Correlation ID: ${correlation} Timestamp: 2026-12-31 09:00:00Z`,
      });
      const text = await auth(step === 'poll' ? finish : request, true);
      expect(text).toContain(`identifier '${id}'`);
      expect(text).toContain(`Trace ID: ${trace}`);
      expect(text).toContain(`Correlation ID: ${correlation}`);
      expect(text).not.toContain('user@example.com');
    }
  );

  test('a differently cased environment ID is still masked', async () => {
    const text = await failure({
      ...refused,
      error_description: `AADSTS700016: application '${earlier.toUpperCase()}' not found`,
    });
    expect(text.toLowerCase()).not.toContain(earlier);
  });

  test('an app lookup error cannot echo the environment ID', async () => {
    const text = await failure({
      ...refused,
      error_description: `AADSTS700016: application '${earlier}' not found`,
    });
    expect(text).toContain('OUTLOOK_CLIENT_ID');
    expect(text).not.toMatch(/public client flows/i);
  });

  test('an all-digit environment GUID stays out of errors and logs', async () => {
    const id = '11111111-2222-3333-4444-555555555555';
    process.env.OUTLOOK_DEBUG = 'true';
    process.env.OUTLOOK_CLIENT_ID = id;
    const text = await failure({
      ...refused,
      error_description: `AADSTS700016: application '${id}' not found`,
    });
    expect(text + console.error.mock.calls.flat().join(' ')).not.toContain(id);
  });

  test('personal accounts refused gets no consumers hint', async () => {
    const text = await failure({
      error: 'invalid_request',
      error_description:
        "AADSTS500200: User account 'user@example.com' is a personal Microsoft account. Personal Microsoft accounts are not supported for this application unless explicitly invited to an organization.",
    });
    expect(text).toContain('AADSTS500200');
    expect(text).not.toContain('OUTLOOK_AUTH_AUDIENCE=consumers');
  });

  test.each([
    "Application 'app' is configured for use by Microsoft Account users only.",
    'The app accepts personal Microsoft accounts only.',
  ])('the consumers hint recognises %s', async (description) => {
    const text = await failure({
      error: 'invalid_client',
      error_description: description,
    });
    expect(text).toContain('OUTLOOK_AUTH_AUDIENCE=consumers');
    expect(text).not.toMatch(/public client flows/i);
  });
});

test('a write failure warns about restart and the code still works here', async () => {
  jest
    .spyOn(require('../../utils/private-file'), 'writePrivateFile')
    .mockImplementationOnce(() => {
      throw Object.assign(new Error('read only'), { code: 'EACCES' });
    });
  replies.push(code, { access_token: 'signed-in', expires_in: 3600 });
  const text = await auth(start);
  expect(text).toContain('TESTCODE');
  expect(
    fs.existsSync(path.join(home, '.outlook-assistant-pending-auth.json'))
  ).toBe(false);
  expect(text).toMatch(/only until this server restarts/i);
  expect(text).toMatch(/finish.*this session/i);
  expect(await auth(finish)).toMatch(/Authentication successful/);
});

test("a fallback kept in memory leaves the other server's code on disk", async () => {
  process.env.OUTLOOK_SHARED_MAILBOX = 'send';
  replies.push(code, unsupported, { ...code, device_code: 'replacement' });
  expect(await auth(start)).not.toContain('only until this server restarts');
  const file = path.join(home, '.outlook-assistant-pending-auth.json');
  const other = { deviceCode: 'other', expiresAt: Date.now() + 901000 };
  fs.writeFileSync(file, JSON.stringify(other));
  const text = await auth(finish);
  expect(text).toContain('TESTCODE');
  expect(text).toMatch(/only until this server restarts/i);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(other);
});

test.each([true, false])(
  'a newer code does not hide the hint for the failed one (session %s)',
  async (session) => {
    if (session) {
      fs.writeFileSync(
        path.join(home, '.outlook-assistant-tokens.json'),
        JSON.stringify({
          client_id: earlier,
          auth_method: 'device-code',
          refresh_token: 'renew',
        })
      );
    }
    require('../../auth/client-config').saveClientId(earlier);
    replies.push(code, refused);
    await auth(start);
    const file = path.join(home, '.outlook-assistant-pending-auth.json');
    const other = { deviceCode: 'other', expiresAt: Date.now() + 901000 };
    fs.writeFileSync(file, JSON.stringify(other));
    const text = await auth(finish, true);
    expect(text).toMatch(/newer device code/);
    expect(text).toContain('OUTLOOK_CLIENT_ID');
    if (session) expectRecovery(text);
    else {
      expect(text).toContain(`auth action=authenticate clientId=${earlier}`);
      expect(text).not.toMatch(/renew|session/i);
    }
  }
);
