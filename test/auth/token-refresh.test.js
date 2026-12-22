const https = require('https');
const TokenStorage = require('../../auth/token-storage');

jest.mock('https');

/**
 * Helper to mock an HTTPS POST response and capture the request body
 */
function mockHttpsResponse(statusCode, body) {
  let capturedPostData = '';
  const mockRes = {
    statusCode,
    on: jest.fn((event, cb) => {
      if (event === 'data') cb(JSON.stringify(body));
      if (event === 'end') cb();
      return mockRes;
    }),
  };
  const mockReq = {
    on: jest.fn(),
    write: jest.fn((data) => {
      capturedPostData = data;
    }),
    end: jest.fn(),
  };
  https.request.mockImplementationOnce((_url, _opts, cb) => {
    cb(mockRes);
    return mockReq;
  });
  return { getCapturedPostData: () => capturedPostData };
}

describe('TokenStorage.refreshAccessToken — client_secret handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    console.log.mockRestore();
    console.error.mockRestore();
    console.warn.mockRestore();
  });

  test('should NOT include client_secret for device-code tokens', async () => {
    const storage = new TokenStorage({
      clientId: 'test-client-id',
      clientSecret: 'test-secret',
      tokenEndpoint:
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      scopes: ['offline_access', 'User.Read'],
    });

    // Load device-code tokens
    storage.tokens = {
      access_token: 'expired_access',
      refresh_token: 'valid_refresh',
      expires_at: Date.now() - 60000, // Expired
      auth_method: 'device-code',
    };

    // Mock _saveTokensToFile
    storage._saveTokensToFile = jest.fn().mockResolvedValue(undefined);

    const { getCapturedPostData } = mockHttpsResponse(200, {
      access_token: 'new_access_token',
      refresh_token: 'new_refresh_token',
      expires_in: 3600,
    });

    await storage.refreshAccessToken();

    const postData = getCapturedPostData();
    // Should NOT contain client_secret
    expect(postData).not.toContain('client_secret');
    // Should contain other required fields
    expect(postData).toContain('client_id=test-client-id');
    expect(postData).toContain('grant_type=refresh_token');
    expect(postData).toContain('refresh_token=valid_refresh');
  });

  test('should include client_secret for browser-flow tokens', async () => {
    const storage = new TokenStorage({
      clientId: 'test-client-id',
      clientSecret: 'test-secret',
      tokenEndpoint:
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      scopes: ['offline_access', 'User.Read'],
    });

    // Load browser-flow tokens (no auth_method field)
    storage.tokens = {
      access_token: 'expired_access',
      refresh_token: 'valid_refresh',
      expires_at: Date.now() - 60000,
      // No auth_method — defaults to browser/confidential client
    };

    storage._saveTokensToFile = jest.fn().mockResolvedValue(undefined);

    const { getCapturedPostData } = mockHttpsResponse(200, {
      access_token: 'new_access_token',
      refresh_token: 'new_refresh_token',
      expires_in: 3600,
    });

    await storage.refreshAccessToken();

    const postData = getCapturedPostData();
    // SHOULD contain client_secret for browser flow
    expect(postData).toContain('client_secret=test-secret');
    expect(postData).toContain('client_id=test-client-id');
  });

  test('should include client_secret when auth_method is explicitly browser', async () => {
    const storage = new TokenStorage({
      clientId: 'test-client-id',
      clientSecret: 'test-secret',
      tokenEndpoint:
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      scopes: ['offline_access', 'User.Read'],
    });

    storage.tokens = {
      access_token: 'expired_access',
      refresh_token: 'valid_refresh',
      expires_at: Date.now() - 60000,
      auth_method: 'browser',
    };

    storage._saveTokensToFile = jest.fn().mockResolvedValue(undefined);

    const { getCapturedPostData } = mockHttpsResponse(200, {
      access_token: 'new_access_token',
      expires_in: 3600,
    });

    await storage.refreshAccessToken();

    const postData = getCapturedPostData();
    expect(postData).toContain('client_secret=test-secret');
  });

  test('should refresh using granted_scopes, not the full configured set', async () => {
    const storage = new TokenStorage({
      clientId: 'test-client-id',
      clientSecret: 'test-secret',
      tokenEndpoint:
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      // Configured (attempt) set includes .Shared ...
      scopes: [
        'offline_access',
        'User.Read',
        'Mail.Read',
        'Mail.Read.Shared',
        'Mail.ReadWrite.Shared',
      ],
    });

    // ... but the account only got base scopes granted (personal account)
    storage.tokens = {
      access_token: 'expired_access',
      refresh_token: 'valid_refresh',
      expires_at: Date.now() - 60000,
      auth_method: 'device-code',
      granted_scopes: ['offline_access', 'User.Read', 'Mail.Read'],
    };

    storage._saveTokensToFile = jest.fn().mockResolvedValue(undefined);

    const { getCapturedPostData } = mockHttpsResponse(200, {
      access_token: 'new_access_token',
      refresh_token: 'new_refresh_token',
      expires_in: 3600,
    });

    await storage.refreshAccessToken();

    const postData = getCapturedPostData();
    const params = new URLSearchParams(postData);
    const requestedScopes = params.get('scope');
    expect(requestedScopes).toBe('offline_access User.Read Mail.Read');
    // Must NOT re-request the .Shared scopes the account couldn't consent to
    expect(requestedScopes).not.toContain('Mail.Read.Shared');
    expect(requestedScopes).not.toContain('Mail.ReadWrite.Shared');
  });

  test('should request offline_access when refreshing a pre-existing token file (scope lacks it)', async () => {
    const storage = new TokenStorage({
      clientId: 'test-client-id',
      tokenEndpoint:
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      scopes: ['offline_access', 'User.Read', 'Mail.Read'],
    });

    // A token file written before granted_scopes existed: only `scope`, in
    // the form Microsoft returns it (no offline_access).
    storage.tokens = {
      access_token: 'expired_access',
      refresh_token: 'valid_refresh',
      expires_at: Date.now() - 60000,
      auth_method: 'device-code',
      scope:
        'Calendars.Read Calendars.ReadWrite Contacts.Read Contacts.ReadWrite MailboxSettings.ReadWrite Mail.Read Mail.ReadWrite Mail.Send People.Read User.Read',
    };
    storage._saveTokensToFile = jest.fn().mockResolvedValue(undefined);

    const { getCapturedPostData } = mockHttpsResponse(200, {
      access_token: 'new_access_token',
      refresh_token: 'rotated_refresh_token',
      expires_in: 3600,
    });

    await storage.refreshAccessToken();

    const requested = new URLSearchParams(getCapturedPostData())
      .get('scope')
      .split(' ');
    expect(requested).toContain('offline_access');
    expect(requested).toContain('Mail.ReadWrite');
    expect(storage._saveTokensToFile).toHaveBeenCalledWith(
      expect.objectContaining({
        tokens: expect.objectContaining({
          refresh_token: 'rotated_refresh_token',
        }),
      })
    );
  });

  test('should preserve auth_method after refresh', async () => {
    const storage = new TokenStorage({
      clientId: 'test-client-id',
      clientSecret: 'test-secret',
      tokenEndpoint:
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      scopes: ['offline_access', 'User.Read'],
    });

    storage.tokens = {
      access_token: 'expired_access',
      refresh_token: 'valid_refresh',
      expires_at: Date.now() - 60000,
      auth_method: 'device-code',
    };

    storage._saveTokensToFile = jest.fn().mockResolvedValue(undefined);

    mockHttpsResponse(200, {
      access_token: 'new_access_token',
      refresh_token: 'new_refresh_token',
      expires_in: 3600,
    });

    await storage.refreshAccessToken();

    // auth_method should still be device-code after refresh
    expect(storage.tokens.auth_method).toBe('device-code');
  });
});

// Runtime client ID (`auth action=authenticate clientId=…`): with no env var,
// TokenStorage resolves the ID saved in ~/.outlook-assistant-config.json on
// each use, so the long-lived singleton picks it up without a restart.
describe('TokenStorage — client ID resolved lazily (saved config file)', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { saveClientId } = require('../../auth/client-config');

  const SAVED_ID = '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d';
  const originalEnv = process.env;
  let testHome;

  const deviceCodeTokens = () => ({
    access_token: 'expired_access',
    refresh_token: 'valid_refresh',
    expires_at: Date.now() - 60000,
    auth_method: 'device-code',
  });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-token-refresh-'));
    process.env = { ...originalEnv, HOME: testHome };
    delete process.env.OUTLOOK_CLIENT_ID;
    delete process.env.MS_CLIENT_ID;
  });

  afterEach(() => {
    process.env = originalEnv;
    fs.rmSync(testHome, { recursive: true, force: true });
    console.log.mockRestore();
    console.error.mockRestore();
    console.warn.mockRestore();
  });

  const newStorage = (extra = {}) =>
    new TokenStorage({
      tokenStorePath: path.join(testHome, '.outlook-assistant-tokens.json'),
      tokenEndpoint:
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      scopes: ['offline_access', 'User.Read'],
      ...extra,
    });

  test('refresh uses an ID saved after construction, with env empty', async () => {
    const storage = newStorage();
    // Nothing resolved at construction → warned once
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('OUTLOOK_CLIENT_ID is not configured')
    );

    saveClientId(SAVED_ID);
    storage.tokens = deviceCodeTokens();
    storage._saveTokensToFile = jest.fn().mockResolvedValue(undefined);
    const { getCapturedPostData } = mockHttpsResponse(200, {
      access_token: 'new_access_token',
      expires_in: 3600,
    });

    await storage.refreshAccessToken();

    expect(getCapturedPostData()).toContain(`client_id=${SAVED_ID}`);
    expect(getCapturedPostData()).not.toContain('client_secret');
  });

  test('does not warn when a saved ID resolves', () => {
    saveClientId(SAVED_ID);
    newStorage();
    expect(console.warn).not.toHaveBeenCalled();
  });

  test('env var beats the saved ID', async () => {
    saveClientId(SAVED_ID);
    process.env.OUTLOOK_CLIENT_ID = 'env-client-id';
    const storage = newStorage();
    storage.tokens = deviceCodeTokens();
    storage._saveTokensToFile = jest.fn().mockResolvedValue(undefined);
    const { getCapturedPostData } = mockHttpsResponse(200, {
      access_token: 'new_access_token',
      expires_in: 3600,
    });

    await storage.refreshAccessToken();

    expect(getCapturedPostData()).toContain('client_id=env-client-id');
  });

  test('an explicitly passed clientId still wins', async () => {
    saveClientId(SAVED_ID);
    process.env.OUTLOOK_CLIENT_ID = 'env-client-id';
    const storage = newStorage({ clientId: 'explicit-id' });
    storage.tokens = deviceCodeTokens();
    storage._saveTokensToFile = jest.fn().mockResolvedValue(undefined);
    const { getCapturedPostData } = mockHttpsResponse(200, {
      access_token: 'new_access_token',
      expires_in: 3600,
    });

    await storage.refreshAccessToken();

    expect(getCapturedPostData()).toContain('client_id=explicit-id');
  });
});
