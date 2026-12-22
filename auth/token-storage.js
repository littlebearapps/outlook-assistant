const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const https = require('https');
const querystring = require('querystring');
const { describeAuthError, authErrorLogLabel } = require('./auth-errors');
const { resolveClientId } = require('./client-config');
const { ownError, isOwnError } = require('../utils/graph-failure');
const { log } = require('../utils/logger');
const { writePrivateFile, restrictToOwner } = require('../utils/private-file');

/**
 * Decide which scopes a refresh request should use. Prefer the scopes that were
 * actually GRANTED (so a base-only fallback never re-requests `.Shared` on
 * refresh and gets logged out ~1h later). Falls back to the parsed `scope`
 * string, then to the configured scopes for back-compat with token files
 * written before granted_scopes existed.
 *
 * `offline_access` is always included. Microsoft's token responses list only
 * the scopes the access token is valid for — `offline_access` is not among
 * them — and the token endpoint issues a new refresh_token only when
 * `offline_access` is requested. Refreshing with the bare granted list would
 * stop refresh-token rotation and eventually log the user out.
 * @param {object|null} tokens - Stored token object
 * @param {string[]} configScopes - Configured scope set (back-compat fallback)
 * @returns {string[]} - Scopes to send in the refresh request
 */
function resolveRefreshScopes(tokens, configScopes) {
  let scopes = configScopes;
  if (tokens) {
    if (Array.isArray(tokens.granted_scopes) && tokens.granted_scopes.length) {
      scopes = tokens.granted_scopes;
    } else if (typeof tokens.scope === 'string' && tokens.scope.trim()) {
      scopes = tokens.scope.split(' ').filter(Boolean);
    }
  }
  return scopes.includes('offline_access')
    ? scopes
    : [...scopes, 'offline_access'];
}

/** A timeout is not an expired session: signing in again wouldn't help (#428). */
const TOKEN_TIMEOUT_NEXT_STEP =
  'You are still signed in, so do not re-authenticate: wait a minute, then retry this call. If it keeps failing, check that this machine can reach login.microsoftonline.com (network, proxy or firewall).';

/**
 * How long a token request may take, connecting included. The same limit as
 * the device-code requests (#213).
 */
const TOKEN_REQUEST_TIMEOUT_MS = 15000;

/**
 * POST a form to the token endpoint. Always settles: without a limit, an
 * endpoint that accepts the connection and never answers would hang every
 * later call that needs a token (#428).
 * @param {string} url
 * @param {string} postData - URL-encoded form data
 * @param {number} timeoutMs - Limit for the whole request
 * @returns {Promise<{statusCode: number, data: string}>}
 * @throws {Error} The socket error, or our own (`ownError`) on a timeout;
 *   both timeouts have code `ETIMEDOUT`
 */
function postTokenRequest(url, postData, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = ownError(
        "Microsoft's sign-in service did not answer in time, so the access token could not be renewed.",
        { nextStep: TOKEN_TIMEOUT_NEXT_STEP }
      );
      error.code = 'ETIMEDOUT';
      reject(error);
      req.destroy(error);
    }, timeoutMs);
    const fail = (error) => {
      clearTimeout(timer);
      reject(error);
    };

    const req = https.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(postData),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('error', fail);
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ statusCode: res.statusCode, data });
        });
      }
    );
    req.on('error', fail);
    req.write(postData);
    req.end();
  });
}

class TokenStorage {
  constructor(config) {
    this.config = {
      tokenStorePath: path.join(
        process.env.HOME || process.env.USERPROFILE,
        '.outlook-assistant-tokens.json'
      ),
      // No default clientId: when none is passed, getClientId() resolves it on
      // every use (env → saved ~/.outlook-assistant-config.json), so an ID
      // saved at runtime via the auth tool takes effect without a restart.
      clientSecret:
        process.env.OUTLOOK_CLIENT_SECRET || process.env.MS_CLIENT_SECRET,
      redirectUri:
        process.env.MS_REDIRECT_URI || 'http://localhost:3333/auth/callback',
      scopes: (
        process.env.MS_SCOPES || 'offline_access User.Read Mail.Read'
      ).split(' '),
      tokenEndpoint:
        process.env.MS_TOKEN_ENDPOINT ||
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      refreshTokenBuffer: 5 * 60 * 1000, // 5 minutes buffer for token refresh
      tokenRequestTimeoutMs: TOKEN_REQUEST_TIMEOUT_MS,
      ...config, // Allow overriding default config
    };
    this.tokens = null;
    this._loadPromise = null;
    this._refreshPromise = null;

    // Migrate tokens from old path (.outlook-mcp-tokens.json) if present
    const homeDir = process.env.HOME || process.env.USERPROFILE;
    if (homeDir) {
      const oldTokenPath = path.join(homeDir, '.outlook-mcp-tokens.json');
      if (
        oldTokenPath !== this.config.tokenStorePath &&
        fsSync.existsSync(oldTokenPath) &&
        !fsSync.existsSync(this.config.tokenStorePath)
      ) {
        try {
          // A rename keeps the old mode, usually 0644 (#429).
          restrictToOwner(oldTokenPath);
          fsSync.renameSync(oldTokenPath, this.config.tokenStorePath);
          console.error(
            '[auth] Migrated tokens: .outlook-mcp-tokens.json → .outlook-assistant-tokens.json'
          );
        } catch {
          // Ignore migration errors — user can re-authenticate
        }
      }
    }

    if (!this.getClientId()) {
      console.warn(
        'TokenStorage: OUTLOOK_CLIENT_ID is not configured. Token operations will fail.'
      );
    }
    // client_secret is only required for browser flow (confidential client).
    // Device code flow (public client) does not use client_secret.
  }

  /**
   * Client ID for token requests: an explicitly configured value wins,
   * otherwise it is resolved now (OUTLOOK_CLIENT_ID → MS_CLIENT_ID → saved).
   * @returns {string}
   */
  getClientId() {
    return this.config.clientId || resolveClientId();
  }

  async _loadTokensFromFile() {
    try {
      const tokenData = await fs.readFile(this.config.tokenStorePath, 'utf8');
      this.tokens = JSON.parse(tokenData);
      return this.tokens;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        log.note('auth', 'token-cache-unreadable');
        log.debug('Error loading token cache:', error.message);
      }
      this.tokens = null;
      return null;
    }
  }

  async _saveTokensToFile() {
    if (!this.tokens) {
      return false;
    }
    try {
      writePrivateFile(
        this.config.tokenStorePath,
        JSON.stringify(this.tokens, null, 2)
      );
    } catch (error) {
      log.note('auth', 'token-cache-save-failed');
      log.debug('Error saving token cache:', error.message);
      throw error;
    }
  }

  async getTokens() {
    if (this.tokens) {
      return this.tokens;
    }
    if (!this._loadPromise) {
      this._loadPromise = this._loadTokensFromFile().finally(() => {
        this._loadPromise = null; // Reset promise once completed
      });
    }
    return this._loadPromise;
  }

  getExpiryTime() {
    return this.tokens && this.tokens.expires_at ? this.tokens.expires_at : 0;
  }

  isTokenExpired() {
    if (!this.tokens || !this.tokens.expires_at) {
      return true; // No token or no expiry means it's effectively expired or invalid
    }
    // Check if current time is past expiry time, considering a buffer
    return (
      Date.now() >= this.tokens.expires_at - this.config.refreshTokenBuffer
    );
  }

  async getValidAccessToken() {
    await this.getTokens(); // Ensure tokens are loaded

    if (!this.tokens || !this.tokens.access_token) {
      log.debug('No access token available.');
      return null;
    }

    if (this.isTokenExpired()) {
      log.debug(
        'Access token expired or nearing expiration. Attempting refresh.'
      );
      if (this.tokens.refresh_token) {
        try {
          return await this.refreshAccessToken();
        } catch (refreshError) {
          log.note('auth', authErrorLogLabel('refresh-failed', refreshError));
          log.debug('Failed to refresh access token:', refreshError);
          // No answer says nothing about the session, so it is kept (#428).
          if (isOwnError(refreshError)) throw refreshError;
          // Drop the in-memory tokens so callers re-authenticate. The save
          // below is intentionally a no-op — `_saveTokensToFile` returns early
          // when `tokens` is null — which is the behaviour we want: a transient
          // network failure must not erase a still-valid refresh token from
          // disk. The next process start reloads it and retries. (#72)
          this.tokens = null;
          await this._saveTokensToFile();
          return null;
        }
      } else {
        log.note('auth', 'no-refresh-token');
        log.debug('No refresh token available. Cannot refresh access token.');
        // Same as above: clears memory, leaves the file alone. (#72)
        this.tokens = null;
        await this._saveTokensToFile();
        return null;
      }
    }
    return this.tokens.access_token;
  }

  async refreshAccessToken() {
    if (!this.tokens || !this.tokens.refresh_token) {
      throw new Error(
        'No refresh token available to refresh the access token.'
      );
    }

    // Prevent multiple concurrent refresh attempts
    if (this._refreshPromise) {
      log.debug('Refresh already in progress, returning existing promise.');
      return this._refreshPromise.then((tokens) => tokens.access_token);
    }

    // Device code flow is a public client flow — Microsoft rejects client_secret
    // in refresh requests for tokens obtained via device code.
    // Browser flow (confidential client) requires client_secret.
    const isDeviceCode = this.tokens.auth_method === 'device-code';
    log.debug(
      `Attempting to refresh access token (auth_method: ${this.tokens.auth_method || 'browser'})...`
    );

    const refreshParams = {
      client_id: this.getClientId(),
      grant_type: 'refresh_token',
      refresh_token: this.tokens.refresh_token,
      // Use the GRANTED scopes, not the full configured set. After a base-only
      // fallback, re-requesting `.Shared` here would fail and log the user out.
      scope: resolveRefreshScopes(this.tokens, this.config.scopes).join(' '),
    };
    if (!isDeviceCode) {
      refreshParams.client_secret = this.config.clientSecret;
    }
    this._refreshPromise = this._requestRefresh(
      querystring.stringify(refreshParams)
    ).finally(() => {
      this._refreshPromise = null;
    });

    return this._refreshPromise.then((tokens) => tokens.access_token);
  }

  /**
   * Send the refresh request, then update and save the tokens.
   * @param {string} postData - URL-encoded form data
   * @returns {Promise<object>} The refreshed tokens
   */
  async _requestRefresh(postData) {
    try {
      const { statusCode, data } = await postTokenRequest(
        this.config.tokenEndpoint,
        postData,
        this.config.tokenRequestTimeoutMs
      );
      const responseBody = JSON.parse(data);
      if (statusCode < 200 || statusCode >= 300) {
        log.debug('Error refreshing token:', responseBody);
        throw new Error(
          describeAuthError(
            responseBody.error_description ||
              `Token refresh failed with status ${statusCode}`
          )
        );
      }
      this.tokens.access_token = responseBody.access_token;
      // Microsoft may or may not return a new refresh token.
      if (responseBody.refresh_token) {
        this.tokens.refresh_token = responseBody.refresh_token;
      }
      this.tokens.expires_in = responseBody.expires_in;
      this.tokens.expires_at = Date.now() + responseBody.expires_in * 1000;
      try {
        await this._saveTokensToFile();
      } catch (saveError) {
        throw new Error(
          `Access token refreshed but failed to save: ${saveError.message}`,
          { cause: saveError }
        );
      }
      log.debug('Access token refreshed and saved successfully.');
      return this.tokens;
    } catch (error) {
      log.debug('Error refreshing or saving tokens:', error);
      throw error;
    }
  }

  async exchangeCodeForTokens(authCode) {
    const clientId = this.getClientId();
    if (!clientId || !this.config.clientSecret) {
      throw new Error(
        'Client ID or Client Secret is not configured. Cannot exchange code for tokens.'
      );
    }
    log.debug('Exchanging authorization code for tokens...');
    const requestedScopes = this.config.scopes;
    const postData = querystring.stringify({
      client_id: clientId,
      client_secret: this.config.clientSecret,
      grant_type: 'authorization_code',
      code: authCode,
      redirect_uri: this.config.redirectUri,
      scope: requestedScopes.join(' '),
    });

    const { statusCode, data } = await postTokenRequest(
      this.config.tokenEndpoint,
      postData,
      this.config.tokenRequestTimeoutMs
    );
    let responseBody;
    try {
      responseBody = JSON.parse(data);
    } catch (e) {
      // Never log or show the raw response or a parse message that quotes it:
      // it can hold tokens, and a truncated one may slip past redact()
      // (#408). Status, error type and field names only.
      const fields = [...data.matchAll(/"([A-Za-z_]+)"\s*:/g)].map((m) => m[1]);
      log.debug(
        `Error processing token exchange response: ${e.name} (status ${statusCode}; fields: ${fields.join(', ') || 'none'})`
      );
      throw new Error(`Error processing token response (${e.name}).`, {
        cause: e,
      });
    }
    if (statusCode < 200 || statusCode >= 300) {
      log.debug('Error exchanging code for tokens:', responseBody);
      throw new Error(
        describeAuthError(
          responseBody.error_description ||
            `Token exchange failed with status ${statusCode}`
        )
      );
    }
    this.tokens = {
      access_token: responseBody.access_token,
      refresh_token: responseBody.refresh_token,
      expires_in: responseBody.expires_in,
      expires_at: Date.now() + responseBody.expires_in * 1000,
      scope: responseBody.scope,
      // Persist granted scopes so refresh re-requests exactly what was
      // granted (mirrors the device-code path). If the token response omits
      // `scope`, fall back to what we requested.
      granted_scopes:
        typeof responseBody.scope === 'string' && responseBody.scope.trim()
          ? responseBody.scope.split(' ').filter(Boolean)
          : requestedScopes,
      token_type: responseBody.token_type,
    };
    try {
      await this._saveTokensToFile();
    } catch (saveError) {
      log.debug('Failed to save exchanged tokens:', saveError);
      // The tokens are in memory but not on disk: say it didn't fully work.
      throw new Error(
        `Tokens exchanged but failed to save: ${saveError.message}`,
        { cause: saveError }
      );
    }
    log.debug('Tokens exchanged and saved successfully.');
    return this.tokens;
  }

  // Utility to clear tokens, e.g., for logout or forcing re-auth
  async clearTokens() {
    this.tokens = null;
    try {
      await fs.unlink(this.config.tokenStorePath);
      log.debug('Token file deleted successfully.');
    } catch (error) {
      if (error.code === 'ENOENT') {
        log.debug('Token file not found, nothing to delete.');
      } else {
        log.debug('Error deleting token file:', error);
      }
    }
  }
}

module.exports = TokenStorage;
module.exports.resolveRefreshScopes = resolveRefreshScopes;
// Adding a newline at the end of the file as requested by Gemini Code Assist
