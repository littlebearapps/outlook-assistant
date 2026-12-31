// Exercise the browser server's own log lines without opening a port (#546).
const http = require('http');

jest.mock('dotenv', () => ({ config: jest.fn() }));

afterEach(() => jest.restoreAllMocks());

test.each([
  ['common', 'common'],
  [
    '72f988bf-86f1-41af-91ab-2d7cd011db4',
    '72f988bf-86f1-41af-91ab-2d7cd011db4',
  ],
  ['72f988bf-86f1-41af-91ab-2d7cd011db4z', '<id>'],
  [
    'aaaaaaaa-2222-3333-4444-555555555555',
    'aaaaaaaa-2222-3333-4444-555555555555',
  ],
  ["mary.o'brien@example.org", '<redacted-email>'],
  ['person%40example.com', '<redacted-email>'],
])(
  'logs a usable sign-in endpoint for %s without addresses',
  (audience, shown) => {
    jest.replaceProperty(process, 'env', {
      HOME: '/home/user@example.com',
      OUTLOOK_CLIENT_ID: 'test-app',
      OUTLOOK_CLIENT_SECRET: 'stub',
      OUTLOOK_AUTH_AUDIENCE: audience,
    });
    jest.spyOn(process, 'on').mockReturnValue(process);
    const log = jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
    const server = jest.spyOn(http, 'createServer').mockReturnValue({
      listen: (_port, _host, ready) => ready(),
    });
    jest.isolateModules(() => require('../../outlook-auth-server'));
    const handle = server.mock.calls[0][0];
    const response = { writeHead: jest.fn(), end: jest.fn() };
    handle({ url: '/auth' }, response);
    const endpoint = (tenant) =>
      `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`;
    expect(response.writeHead).toHaveBeenCalledWith(302, {
      Location: expect.stringContaining(`${endpoint(audience)}?`),
    });
    expect(log).toHaveBeenCalledWith(
      `Redirecting to Microsoft sign-in: ${endpoint(shown)}`
    );
    expect(log).toHaveBeenCalledWith(
      'Authentication server running at http://localhost:3333'
    );
    handle({ url: '/person%40example.com' }, response);
    expect(log.mock.calls.flat().join('\n')).not.toMatch(/example\.(com|org)/);
  }
);

test.each([
  ['Mail.Read', ['Mail.Read']],
  [undefined, expect.arrayContaining(['User.Read', 'offline_access'])],
])(
  'browser sign-in records the grants for refresh (scope %s, #547)',
  async (scope, expected) => {
    const { EventEmitter } = require('events');
    const https = require('https');
    jest.replaceProperty(process, 'env', {
      HOME: '/home/user',
      OUTLOOK_CLIENT_ID: 'test-app',
      OUTLOOK_CLIENT_SECRET: 'stub',
    });
    jest.spyOn(process, 'on').mockReturnValue(process);
    jest.spyOn(console, 'log').mockImplementation();
    const server = jest
      .spyOn(http, 'createServer')
      .mockReturnValue({ listen() {} });
    jest.spyOn(https, 'request').mockImplementation((_options, callback) => ({
      on() {},
      write() {},
      end() {
        const res = new EventEmitter();
        res.statusCode = 200;
        callback(res);
        res.emit(
          'data',
          JSON.stringify({ access_token: 'stub', expires_in: 3600, scope })
        );
        res.emit('end');
      },
    }));
    let save;
    jest.isolateModules(() => {
      save = jest
        .spyOn(require('../../auth/token-file'), 'saveSignIn')
        .mockResolvedValue();
      require('../../outlook-auth-server');
    });
    const handle = server.mock.calls[0][0];
    const response = { writeHead: jest.fn(), end() {} };
    handle({ url: '/auth' }, response);
    const state = new URL(
      response.writeHead.mock.calls[0][1].Location
    ).searchParams.get('state');
    await new Promise((end) => {
      handle(
        { url: `/auth/callback?code=stub&state=${state}` },
        { ...response, end }
      );
    });
    expect(save.mock.calls[0][1].granted_scopes).toEqual(expected);
  }
);
