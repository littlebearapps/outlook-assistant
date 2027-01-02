const fsSync = require('fs');
const fs = fsSync.promises;
const https = require('https');
const os = require('os');
const path = require('path');
const querystring = require('querystring');
const TokenStorage = require('../../auth/token-storage');

jest.mock('https');

const TEST_HOME = fsSync.mkdtempSync(
  path.join(os.tmpdir(), 'oa-token-storage-')
);
process.env.HOME = TEST_HOME;
const tokenStorePath = path.join(TEST_HOME, '.outlook-assistant-tokens.json');

afterAll(() => fsSync.rmSync(TEST_HOME, { recursive: true, force: true }));

const baseConfig = {
  clientId: 'test-client-id',
  clientSecret: 'test-client-secret',
  redirectUri: 'http://localhost/callback',
  scopes: ['test_scope'],
  tokenEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  refreshTokenBuffer: 5 * 60 * 1000, // 5 minutes, matches TokenStorage default
};

describe('TokenStorage', () => {
  let tokenStorage;

  beforeEach(() => {
    jest.clearAllMocks();
    fsSync.rmSync(tokenStorePath, { force: true });

    tokenStorage = new TokenStorage(baseConfig);
    tokenStorage.tokens = null;
    tokenStorage._loadPromise = null;
    tokenStorage._refreshPromise = null;
  });

  describe('Constructor', () => {
    it('should initialize with default and provided config', () => {
      expect(tokenStorage.config.clientId).toBe('test-client-id');
      expect(tokenStorage.config.tokenStorePath).toBe(tokenStorePath);
      expect(tokenStorage.config.refreshTokenBuffer).toBe(5 * 60 * 1000);
    });

    it('should warn if client ID is missing', () => {
      const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation();
      new TokenStorage({ ...baseConfig, clientId: null });
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        'TokenStorage: OUTLOOK_CLIENT_ID is not configured. Token operations will fail.'
      );
      consoleWarnSpy.mockRestore();
    });
  });

  describe('_loadTokensFromFile', () => {
    it('should load and parse tokens if file exists', async () => {
      const mockTokens = {
        access_token: 'loaded_token',
        expires_at: Date.now() + 3600000,
      };
      fsSync.writeFileSync(tokenStorePath, JSON.stringify(mockTokens));
      const loaded = await tokenStorage._loadTokensFromFile();
      expect(loaded).toEqual(mockTokens);
      expect(tokenStorage.tokens).toEqual(mockTokens);
    });

    it('should return null silently if file does not exist (ENOENT)', async () => {
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
      const loaded = await tokenStorage._loadTokensFromFile();
      expect(loaded).toBeNull();
      expect(tokenStorage.tokens).toBeNull();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });

    it('reports a read failure without logging its detail (#547)', async () => {
      delete process.env.OUTLOOK_DEBUG;
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
      tokenStorage.config.tokenStorePath = TEST_HOME;
      await expect(tokenStorage._loadTokensFromFile()).rejects.toMatchObject({
        code: 'TOKEN_FILE_UNREADABLE',
        ownMessage: true,
        message: expect.stringContaining('EISDIR'),
        nextStep: expect.stringContaining('owner and permissions'),
      });
      expect(tokenStorage.tokens).toBeNull();
      // Default level: a short note only, never the error text (#278)
      expect(consoleErrorSpy.mock.calls).toEqual([
        ['auth=token-cache-unreadable'],
      ]);
      consoleErrorSpy.mockRestore();
    });

    it('logs the read error detail only under OUTLOOK_DEBUG', async () => {
      process.env.OUTLOOK_DEBUG = 'true';
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
      tokenStorage.config.tokenStorePath = TEST_HOME;
      try {
        await expect(tokenStorage._loadTokensFromFile()).rejects.toThrow(
          /EISDIR/
        );
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          expect.stringContaining('[debug] Error loading token cache: EISDIR')
        );
      } finally {
        delete process.env.OUTLOOK_DEBUG;
        consoleErrorSpy.mockRestore();
      }
    });
  });

  describe('_saveTokensToFile', () => {
    it('should write tokens to file', async () => {
      tokenStorage.tokens = { access_token: 'save_token' };
      await tokenStorage._saveTokensToFile();
      expect(JSON.parse(fsSync.readFileSync(tokenStorePath, 'utf8'))).toEqual({
        access_token: 'save_token',
      });
    });

    it('should return false silently if no tokens to save', async () => {
      tokenStorage.tokens = null;
      const result = await tokenStorage._saveTokensToFile();
      expect(result).toBe(false);
      expect(fsSync.existsSync(tokenStorePath)).toBe(false);
    });

    it('should throw error if the write fails', async () => {
      tokenStorage.tokens = { access_token: 'test_token' };
      const writeError = new Error('Disk full');
      jest.spyOn(fsSync, 'renameSync').mockImplementationOnce(() => {
        throw writeError;
      });
      await expect(tokenStorage._saveTokensToFile()).rejects.toThrow(
        writeError
      );
    });
  });

  describe('getTokens', () => {
    it('should return cached tokens if available', async () => {
      tokenStorage.tokens = { access_token: 'cached_token' };
      const tokens = await tokenStorage.getTokens();
      expect(tokens).toEqual({ access_token: 'cached_token' });
    });

    it('should load tokens from file if not cached', async () => {
      const mockFileTokens = { access_token: 'file_token' };
      fsSync.writeFileSync(tokenStorePath, JSON.stringify(mockFileTokens));
      const tokens = await tokenStorage.getTokens();
      expect(tokens).toEqual(mockFileTokens);
    });

    it('should only call _loadTokensFromFile once for concurrent calls', async () => {
      const mockFileTokens = { access_token: 'concurrent_load_token' };
      const readSpy = jest.spyOn(fs, 'readFile');
      fsSync.writeFileSync(tokenStorePath, JSON.stringify(mockFileTokens));
      // Saved a while ago: a very new file is always read again.
      fsSync.utimesSync(tokenStorePath, new Date(0), new Date(0));

      const promise1 = tokenStorage.getTokens();
      const promise2 = tokenStorage.getTokens();

      const [tokens1, tokens2] = await Promise.all([promise1, promise2]);

      expect(tokens1).toEqual(mockFileTokens);
      expect(tokens2).toEqual(mockFileTokens);
      expect(readSpy).toHaveBeenCalledTimes(1); // Crucial check
      readSpy.mockRestore();
    });
  });

  describe('getExpiryTime', () => {
    it('should return expires_at if tokens exist', () => {
      const expiry = Date.now() + 1000;
      tokenStorage.tokens = { expires_at: expiry };
      expect(tokenStorage.getExpiryTime()).toBe(expiry);
    });
    it('should return 0 if no tokens or expires_at', () => {
      tokenStorage.tokens = null;
      expect(tokenStorage.getExpiryTime()).toBe(0);
      tokenStorage.tokens = { access_token: 'no_expiry' };
      expect(tokenStorage.getExpiryTime()).toBe(0);
    });
  });

  describe('isTokenExpired', () => {
    it('should return true if no tokens or expires_at', () => {
      tokenStorage.tokens = null;
      expect(tokenStorage.isTokenExpired()).toBe(true);
      tokenStorage.tokens = { access_token: 'no_expiry_token' };
      expect(tokenStorage.isTokenExpired()).toBe(true);
    });

    it('should return true if token is past expiration time (considering buffer)', () => {
      tokenStorage.tokens = {
        expires_at: Date.now() - (baseConfig.refreshTokenBuffer + 1000),
      }; // Expired by 1s + buffer
      expect(tokenStorage.isTokenExpired()).toBe(true);
    });

    it('should return true if token is within buffer period', () => {
      tokenStorage.tokens = {
        expires_at: Date.now() + (baseConfig.refreshTokenBuffer - 1000),
      }; // Expires in buffer - 1s
      expect(tokenStorage.isTokenExpired()).toBe(true);
    });

    it('should return false if token is not expired and outside buffer', () => {
      tokenStorage.tokens = {
        expires_at: Date.now() + (baseConfig.refreshTokenBuffer + 60000),
      }; // Valid for 1 min + buffer
      expect(tokenStorage.isTokenExpired()).toBe(false);
    });
  });

  describe('exchangeCodeForTokens', () => {
    let mockHttpsRequest;
    const mockAuthCode = 'auth_code_123';

    beforeEach(() => {
      mockHttpsRequest = {
        on: jest.fn((event, cb) => {
          if (event === 'error') mockHttpsRequest.errorHandler = cb;
          return mockHttpsRequest;
        }),
        write: jest.fn(),
        end: jest.fn(),
      };
      https.request.mockImplementation((url, options, callback) => {
        mockHttpsRequest.callback = callback; // Store the callback for triggering
        return mockHttpsRequest;
      });
    });

    const mockSuccessfulTokenResponse = {
      access_token: 'new_access_token',
      refresh_token: 'new_refresh_token',
      expires_in: 3600,
      scope: 'test_scope',
      token_type: 'Bearer',
    };

    it('should successfully exchange code for tokens and save them', async () => {
      const saveSpy = jest.spyOn(tokenStorage, '_saveTokensToFile');

      // Start the exchange process
      const exchangePromise = tokenStorage.exchangeCodeForTokens(mockAuthCode);

      // Simulate successful HTTPS response
      const mockRes = {
        statusCode: 200,
        on: (event, cb) => {
          if (event === 'data') {
            cb(Buffer.from(JSON.stringify(mockSuccessfulTokenResponse)));
          }
          if (event === 'end') cb();
        },
      };
      mockHttpsRequest.callback(mockRes); // Trigger the https.request callback

      const tokens = await exchangePromise;

      expect(https.request).toHaveBeenCalledTimes(1);
      const requestArgs = https.request.mock.calls[0];
      expect(requestArgs[0]).toBe(baseConfig.tokenEndpoint); // URL
      expect(requestArgs[1].method).toBe('POST'); // options

      const requestBody = querystring.parse(
        mockHttpsRequest.write.mock.calls[0][0]
      );
      expect(requestBody.grant_type).toBe('authorization_code');
      expect(requestBody.code).toBe(mockAuthCode);
      expect(requestBody.client_id).toBe(baseConfig.clientId);

      expect(tokens.access_token).toBe('new_access_token');
      expect(tokenStorage.tokens.access_token).toBe('new_access_token');
      expect(tokenStorage.tokens.expires_at).toBeGreaterThan(Date.now());
      expect(saveSpy).toHaveBeenCalled();
    });

    it('should reject if saving exchanged token fails', async () => {
      const saveError = new Error('Disk space full');
      // Mock _saveTokensToFile to throw this error
      jest
        .spyOn(tokenStorage, '_saveTokensToFile')
        .mockRejectedValueOnce(saveError);

      const exchangePromise = tokenStorage.exchangeCodeForTokens(mockAuthCode);
      const mockRes = {
        // Simulate successful API response
        statusCode: 200,
        on: (event, cb) => {
          if (event === 'data') {
            cb(Buffer.from(JSON.stringify(mockSuccessfulTokenResponse)));
          }
          if (event === 'end') cb();
        },
      };
      mockHttpsRequest.callback(mockRes);

      await expect(exchangePromise).rejects.toThrow(
        `Tokens exchanged but failed to save: ${saveError.message}`
      );
      // Check that tokens were updated in memory before save attempt
      expect(tokenStorage.tokens.access_token).toBe(
        mockSuccessfulTokenResponse.access_token
      );
    });

    it('does not quote the raw token response when it cannot be parsed (#408)', async () => {
      const exchangePromise = tokenStorage.exchangeCodeForTokens(mockAuthCode);
      const mockRes = {
        statusCode: 200,
        on: (event, cb) => {
          if (event === 'data') {
            cb(Buffer.from('{"access_token":"secret body text"'));
          }
          if (event === 'end') cb();
        },
      };
      mockHttpsRequest.callback(mockRes);

      await expect(exchangePromise).rejects.toThrow(
        'Error processing token response (SyntaxError).'
      );
      await expect(exchangePromise).rejects.not.toThrow('secret body text');
      // The parser's own error quotes the body.
      await expect(exchangePromise).rejects.not.toHaveProperty('cause');
    });

    it('debug-logs only the status and field names of an unparseable response (#408)', async () => {
      process.env.OUTLOOK_DEBUG = 'true';
      const errorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      try {
        const exchangePromise =
          tokenStorage.exchangeCodeForTokens(mockAuthCode);
        const mockRes = {
          statusCode: 200,
          on: (event, cb) => {
            if (event === 'data') {
              cb(Buffer.from('{"access_token":"eyJsecret.body.text'));
            }
            if (event === 'end') cb();
          },
        };
        mockHttpsRequest.callback(mockRes);
        await expect(exchangePromise).rejects.toThrow();

        const logged = errorSpy.mock.calls
          .map((c) => c.map(String).join(' '))
          .join('\n');
        expect(logged).toContain('200');
        expect(logged).toContain('access_token');
        expect(logged).not.toContain('eyJsecret');
      } finally {
        delete process.env.OUTLOOK_DEBUG;
        errorSpy.mockRestore();
      }
    });

    it('should reject on token exchange API error', async () => {
      const errorResponse = {
        error: 'invalid_grant',
        error_description: 'Bad auth code',
      };
      const exchangePromise = tokenStorage.exchangeCodeForTokens(mockAuthCode);
      const mockRes = {
        statusCode: 400,
        on: (event, cb) => {
          if (event === 'data') cb(Buffer.from(JSON.stringify(errorResponse)));
          if (event === 'end') cb();
        },
      };
      mockHttpsRequest.callback(mockRes);

      await expect(exchangePromise).rejects.toThrow(
        errorResponse.error_description
      );
    });

    it('should reject on network error during token exchange', async () => {
      const networkError = new Error('Network fail');
      const exchangePromise = tokenStorage.exchangeCodeForTokens(mockAuthCode);

      // Simulate network error by calling the 'error' handler on the request object
      mockHttpsRequest.errorHandler(networkError);

      await expect(exchangePromise).rejects.toThrow('Network fail');
    });

    it('should reject if client ID or secret is missing', async () => {
      tokenStorage.config.clientId = null;
      await expect(
        tokenStorage.exchangeCodeForTokens(mockAuthCode)
      ).rejects.toThrow(
        'Client ID or Client Secret is not configured. Cannot exchange code for tokens.'
      );
    });
  });

  describe('refreshAccessToken', () => {
    let mockHttpsRequest;

    beforeEach(() => {
      mockHttpsRequest = {
        on: jest.fn((event, cb) => {
          if (event === 'error') mockHttpsRequest.errorHandler = cb;
          return mockHttpsRequest;
        }),
        write: jest.fn(),
        end: jest.fn(),
      };
      https.request.mockImplementation((url, options, callback) => {
        mockHttpsRequest.callback = callback;
        return mockHttpsRequest;
      });
      tokenStorage.tokens = {
        access_token: 'old_access_token',
        refresh_token: 'valid_refresh_token',
        expires_at: Date.now() - 7200000, // Expired 2 hours ago
      };
    });

    const mockSuccessfulRefreshResponse = {
      access_token: 'refreshed_access_token',
      // refresh_token: 'optional_new_refresh_token', // MS sometimes doesn't return new one
      expires_in: 3600,
    };

    it('should successfully refresh token and save', async () => {
      const saveSpy = jest.spyOn(tokenStorage, '_saveTokensToFile');
      const refreshPromise = tokenStorage.refreshAccessToken();

      const mockRes = {
        statusCode: 200,
        on: (event, cb) => {
          if (event === 'data') {
            cb(Buffer.from(JSON.stringify(mockSuccessfulRefreshResponse)));
          }
          if (event === 'end') cb();
        },
      };
      mockHttpsRequest.callback(mockRes);

      const accessToken = await refreshPromise;
      expect(accessToken).toBe('refreshed_access_token');
      expect(tokenStorage.tokens.access_token).toBe('refreshed_access_token');
      expect(tokenStorage.tokens.expires_at).toBeGreaterThan(Date.now());
      expect(saveSpy).toHaveBeenCalled();

      const requestBody = querystring.parse(
        mockHttpsRequest.write.mock.calls[0][0]
      );
      expect(requestBody.grant_type).toBe('refresh_token');
      expect(requestBody.refresh_token).toBe('valid_refresh_token');
    });

    it('should use the refreshed token even if saving it fails', async () => {
      const saveError = new Error('Failed to save disk');
      // Mock _saveTokensToFile to throw an error *after* a successful API response
      jest
        .spyOn(tokenStorage, '_saveTokensToFile')
        .mockRejectedValueOnce(saveError);

      const refreshPromise = tokenStorage.refreshAccessToken();
      const mockRes = {
        // Simulate successful API response
        statusCode: 200,
        on: (event, cb) => {
          if (event === 'data') {
            cb(Buffer.from(JSON.stringify(mockSuccessfulRefreshResponse)));
          }
          if (event === 'end') cb();
        },
      };
      mockHttpsRequest.callback(mockRes);

      // Signing in again would not help: the session itself is fine.
      expect(await refreshPromise).toBe(
        mockSuccessfulRefreshResponse.access_token
      );
      expect(tokenStorage.tokens.access_token).toBe(
        mockSuccessfulRefreshResponse.access_token
      );
    });

    it('should use existing refresh_token if new one is not in response', async () => {
      const refreshPromise = tokenStorage.refreshAccessToken();
      const mockRes = {
        statusCode: 200,
        on: (event, cb) => {
          // Response without a new refresh_token
          if (event === 'data') {
            cb(
              Buffer.from(
                JSON.stringify({
                  ...mockSuccessfulRefreshResponse,
                  refresh_token: undefined,
                })
              )
            );
          }
          if (event === 'end') cb();
        },
      };
      mockHttpsRequest.callback(mockRes);
      await refreshPromise;
      expect(tokenStorage.tokens.refresh_token).toBe('valid_refresh_token'); // Should remain the same
    });

    it('should update refresh_token if a new one is in response', async () => {
      const refreshPromise = tokenStorage.refreshAccessToken();
      const mockRes = {
        statusCode: 200,
        on: (event, cb) => {
          if (event === 'data') {
            cb(
              Buffer.from(
                JSON.stringify({
                  ...mockSuccessfulRefreshResponse,
                  refresh_token: 'new_returned_refresh_token',
                })
              )
            );
          }
          if (event === 'end') cb();
        },
      };
      mockHttpsRequest.callback(mockRes);
      await refreshPromise;
      expect(tokenStorage.tokens.refresh_token).toBe(
        'new_returned_refresh_token'
      );
    });

    it('should reject and clear promise on refresh API error', async () => {
      const errorResponse = {
        error: 'invalid_grant',
        error_description: 'Refresh token expired',
      };
      const refreshPromise = tokenStorage.refreshAccessToken();
      const mockRes = {
        statusCode: 400,
        on: (event, cb) => {
          if (event === 'data') cb(Buffer.from(JSON.stringify(errorResponse)));
          if (event === 'end') cb();
        },
      };
      mockHttpsRequest.callback(mockRes);

      await expect(refreshPromise).rejects.toThrow(
        errorResponse.error_description
      );
      expect(tokenStorage._refreshPromise).toBeNull();
    });

    it('should throw if no refresh token is available', async () => {
      tokenStorage.tokens.refresh_token = null;
      await expect(tokenStorage.refreshAccessToken()).rejects.toThrow(
        'No refresh token available to refresh the access token.'
      );
    });

    it('should handle concurrent refresh calls by returning the same promise', async () => {
      const promise1 = tokenStorage.refreshAccessToken();
      const promise2 = tokenStorage.refreshAccessToken();

      // Note: Due to implementation returning .then() wrapper, these may be different
      // promise objects but should resolve to the same value with only one HTTP call.

      // Simulate successful response for the single underlying HTTP request
      const mockRes = {
        statusCode: 200,
        on: (event, cb) => {
          if (event === 'data') {
            cb(Buffer.from(JSON.stringify(mockSuccessfulRefreshResponse)));
          }
          if (event === 'end') cb();
        },
      };
      mockHttpsRequest.callback(mockRes);

      const [accessToken1, accessToken2] = await Promise.all([
        promise1,
        promise2,
      ]);
      expect(accessToken1).toBe('refreshed_access_token');
      expect(accessToken2).toBe('refreshed_access_token');
      expect(https.request).toHaveBeenCalledTimes(1); // Crucial: only one actual HTTP request
      expect(tokenStorage._refreshPromise).toBeNull(); // Promise should be cleared after resolution
    });
  });

  describe('getValidAccessToken', () => {
    beforeEach(() => {
      // Ensure tokens are loaded for these tests, or mock _loadTokensFromFile / getTokens
      jest
        .spyOn(tokenStorage, 'getTokens')
        .mockImplementation(async () => tokenStorage.tokens);
    });

    it('should return existing token if valid and not near expiry', async () => {
      tokenStorage.tokens = {
        access_token: 'valid_token',
        expires_at: Date.now() + 3600000,
      }; // Expires in 1 hour
      const token = await tokenStorage.getValidAccessToken();
      expect(token).toBe('valid_token');
      expect(https.request).not.toHaveBeenCalled(); // No refresh attempt
    });

    it('should attempt refresh if token is expired and refresh token exists', async () => {
      tokenStorage.tokens = {
        access_token: 'expired_token',
        refresh_token: 'can_refresh',
        expires_at: Date.now() - 1000,
      };
      const refreshSpy = jest
        .spyOn(tokenStorage, 'refreshAccessToken')
        .mockResolvedValue('refreshed_token_from_spy');

      const token = await tokenStorage.getValidAccessToken();
      expect(refreshSpy).toHaveBeenCalled();
      expect(token).toBe('refreshed_token_from_spy');
    });

    it('should return null and clear tokens if refresh fails', async () => {
      tokenStorage.tokens = {
        access_token: 'expired_token_will_fail',
        refresh_token: 'will_fail_refresh',
        expires_at: Date.now() - 1000,
      };
      jest
        .spyOn(tokenStorage, 'refreshAccessToken')
        .mockRejectedValue(new Error('Refresh failed'));
      const saveSpy = jest.spyOn(tokenStorage, '_saveTokensToFile');

      const token = await tokenStorage.getValidAccessToken();
      expect(token).toBeNull();
      expect(tokenStorage.tokens).toBeNull(); // Tokens should be invalidated
      expect(saveSpy).toHaveBeenCalled(); // Invalidation should be persisted
    });

    it('should propagate error if saving nulled token fails after refresh failure', async () => {
      tokenStorage.tokens = {
        access_token: 'expired_token_save_fail',
        refresh_token: 'refresh_me',
        expires_at: Date.now() - 1000,
      };
      jest
        .spyOn(tokenStorage, 'refreshAccessToken')
        .mockRejectedValue(new Error('Refresh API down'));
      const saveError = new Error('Disk write error during null save');
      jest
        .spyOn(tokenStorage, '_saveTokensToFile')
        .mockRejectedValueOnce(saveError); // This is key

      await expect(tokenStorage.getValidAccessToken()).rejects.toThrow(
        saveError
      );
      expect(tokenStorage.tokens).toBeNull(); // Still nulled in memory
    });

    it('should return null and clear tokens if expired and no refresh token', async () => {
      tokenStorage.tokens = {
        access_token: 'expired_no_refresh',
        expires_at: Date.now() - 1000,
        // No refresh_token
      };
      const saveSpy = jest
        .spyOn(tokenStorage, '_saveTokensToFile')
        .mockResolvedValue(true); // Assume save works for this path
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();

      const token = await tokenStorage.getValidAccessToken();
      expect(token).toBeNull();
      // Outside a tool call the note is its own stderr line (#278)
      expect(consoleErrorSpy).toHaveBeenCalledWith('auth=no-refresh-token');
      expect(tokenStorage.tokens).toBeNull();
      expect(saveSpy).toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });

    it('should propagate error if saving nulled token fails (no refresh token path)', async () => {
      tokenStorage.tokens = {
        access_token: 'expired_no_refresh_save_fail',
        expires_at: Date.now() - 1000,
      };
      const saveError = new Error(
        'Disk write error during null save (no-refresh path)'
      );
      jest
        .spyOn(tokenStorage, '_saveTokensToFile')
        .mockRejectedValueOnce(saveError);

      await expect(tokenStorage.getValidAccessToken()).rejects.toThrow(
        saveError
      );
      expect(tokenStorage.tokens).toBeNull(); // Still nulled in memory
    });

    it('should return null if no tokens are loaded initially', async () => {
      tokenStorage.tokens = null; // Simulate no tokens loaded
      // Ensure getTokens returns the current null state for this specific test
      tokenStorage.getTokens.mockResolvedValue(null);

      const token = await tokenStorage.getValidAccessToken();
      expect(token).toBeNull();
    });
  });

  describe('clearTokens', () => {
    it('should set tokens to null and attempt to delete file', async () => {
      tokenStorage.tokens = { access_token: 'some_token' };
      fsSync.writeFileSync(tokenStorePath, '{}');

      await tokenStorage.clearTokens();

      expect(tokenStorage.tokens).toBeNull();
      expect(fsSync.existsSync(tokenStorePath)).toBe(false);
    });

    describe('debug logging (OUTLOOK_DEBUG)', () => {
      beforeEach(() => {
        process.env.OUTLOOK_DEBUG = 'true';
      });
      afterEach(() => {
        delete process.env.OUTLOOK_DEBUG;
      });

      it('should log if token file does not exist during unlink', async () => {
        // stderr, never stdout: stdout carries the MCP stdio protocol stream
        const consoleErrorSpy = jest
          .spyOn(console, 'error')
          .mockImplementation();
        const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();

        await tokenStorage.clearTokens();

        expect(consoleErrorSpy).toHaveBeenCalledWith(
          '[debug] Token file not found, nothing to delete.'
        );
        expect(consoleLogSpy).not.toHaveBeenCalled();
        consoleErrorSpy.mockRestore();
        consoleLogSpy.mockRestore();
      });

      it('should log error for other unlink errors', async () => {
        jest
          .spyOn(fs, 'unlink')
          .mockRejectedValueOnce(new Error('Deletion failed'));
        const consoleErrorSpy = jest
          .spyOn(console, 'error')
          .mockImplementation();

        await tokenStorage.clearTokens();

        expect(consoleErrorSpy).toHaveBeenCalledWith(
          expect.stringMatching(
            /^\[debug\] Error deleting token file: Error: Deletion failed/
          )
        );
        consoleErrorSpy.mockRestore();
      });
    });

    it('logs nothing about clearing by default', async () => {
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();

      await tokenStorage.clearTokens();

      expect(consoleErrorSpy).not.toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });
  });
});
// Adding a newline at the end of the file
