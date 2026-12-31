const fs = require('fs').promises;
const path = require('path');
const https = require('https');
const querystring = require('querystring');
const {
  describeAuthError,
  authErrorLogLabel,
  clientSecretProblem,
  describeSecretProblem,
} = require('./auth-errors');
const {
  isServiceProblem,
  readReply,
  parseReply,
  requireAccessToken,
  signInScopes,
} = require('./sign-in-response');
const {
  wasRefused,
  shouldWait,
  noteRenewal,
  noteFailure,
} = require('./graph-refusal');
const { resolveClientId, isSameClientId } = require('./client-config');
const { ownError, isOwnError } = require('../utils/graph-failure');
const { getHomeDir } = require('../utils/home-dir');
const { log } = require('../utils/logger');
const {
  isTestMode,
  newTestSession,
  stateFileName,
  refuseNetworkInTestMode,
} = require('../utils/test-mode');
const {
  unreadableSignIn,
  fileStamp,
  isSameSession,
  isOtherSession,
  readTokenFile,
  saveSignIn,
  saveRefresh,
} = require('./token-file');

function storedGrants(tokens) {
  const grants = tokens?.granted_scopes;
  return Array.isArray(grants) && grants.length ? grants : null;
}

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
  const scopes =
    storedGrants(tokens) || signInScopes(tokens?.scope, configScopes);
  return scopes.includes('offline_access')
    ? scopes
    : [...scopes, 'offline_access'];
}

/**
 * No usable answer is not an expired session: signing in again wouldn't help
 * (#428).
 */
const STILL_SIGNED_IN_NEXT_STEP =
  'You are still signed in, so do not re-authenticate: wait a minute, then retry this call. If it keeps failing, check that this machine can reach login.microsoftonline.com (network, proxy or firewall); if it can, sign in again with `auth` action=authenticate, force=true.';

/**
 * How often one refresh may start again from a newer session found in the
 * token file. More than this and something else is wrong.
 */
const MAX_REFRESH_ROUNDS = 3;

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
  refuseNetworkInTestMode();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = ownError(
        "Microsoft's sign-in service did not answer in time, so the access token could not be renewed.",
        { nextStep: STILL_SIGNED_IN_NEXT_STEP }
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
        const done = (data) => {
          clearTimeout(timer);
          resolve({ statusCode: res.statusCode, data });
        };
        readReply(res, done, fail);
      }
    );
    req.on('error', fail);
    req.write(postData);
    req.end();
  });
}

/** The sign-in service couldn't be reached for a refresh. */
function unreachableError(cause) {
  const code = typeof cause.code === 'string' ? cause.code : undefined;
  const error = ownError(
    `Microsoft's sign-in service couldn't be reached${code ? ` (${code})` : ''}, so the access token could not be renewed.`,
    { nextStep: STILL_SIGNED_IN_NEXT_STEP, cause }
  );
  error.code = code;
  return error;
}

/** It answered a refresh, but neither renewed nor rejected the session. */
function serviceProblemError(statusCode) {
  return ownError(
    `Microsoft's sign-in service is having problems (${statusCode >= 400 ? `status ${statusCode}` : 'its reply was incomplete'}), so the access token could not be renewed.`,
    {
      nextStep: STILL_SIGNED_IN_NEXT_STEP,
      // Not a 401 or 403: elsewhere those mean Graph refused the token.
      status: isServiceProblem(statusCode) ? statusCode : undefined,
    }
  );
}

/**
 * `error.code` when the client ID has changed since the sign-in (#484). A
 * refresh token works only with the ID it was issued to, so the session can't
 * be renewed, but it is kept: the ID may be changed back.
 */
const CLIENT_ID_CHANGED = 'CLIENT_ID_CHANGED';

function clientIdChangedError() {
  const error = ownError(
    'The Azure Application (client) ID has changed since the last sign-in, so the access token could not be renewed.',
    {
      nextStep:
        'Sign in again with `auth` action=authenticate, then retry this call. If the change was a mistake, go back to the earlier client ID instead.',
    }
  );
  error.code = CLIENT_ID_CHANGED;
  return error;
}

/**
 * `error.code` when Microsoft refuses a refresh for the client secret (#528).
 * Browser sign-ins need it for every refresh, and that is up to this server,
 * not the auth server. The session is kept: it works again once that is fixed.
 */
const CLIENT_SECRET_REFUSED = 'CLIENT_SECRET_REFUSED';

function clientSecretError(problem) {
  const { message, fix } = describeSecretProblem(problem, 'this MCP server');
  const error = ownError(`The access token could not be renewed: ${message}`, {
    nextStep: `${fix} The auth server's own copy doesn't count here. The session is kept, so it then works without a new sign-in. Or sign in with a device code, which needs no secret (the Azure app must allow public client flows): call \`auth\` with action=authenticate, method=device-code. The user changes the setting: don't ask for the secret in the chat.`,
  });
  error.code = CLIENT_SECRET_REFUSED;
  return error;
}

class TokenStorage {
  constructor(config) {
    this.config = {
      tokenStorePath: path.join(getHomeDir(), stateFileName('tokens')),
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
      // Wait for another process to save, after Microsoft says the refresh
      // token was already used (#424).
      refreshConflictWaitMs: 500,
      ...config, // Allow overriding default config
    };
    this.tokens = null;
    // Version of the token file `tokens` came from: null after our own save or
    // when the file was too new to tell (read it again next time), undefined
    // while `tokens` isn't from the file.
    this._stamp = undefined;
    // Earlier versions of `tokens` that the file may still hold, because
    // refreshes couldn't be saved. Empty once saved.
    this._supersedes = [];
    this._loadPromise = null;
    this._nextLoadPromise = null;
    this._refreshPromise = null;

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

  /**
   * Whether a session was issued to a client ID other than the current one.
   * Token files saved before v3.14.5 don't say, so those never are.
   * @param {object} session
   * @returns {boolean}
   */
  _isForOtherClient(session) {
    const current = this.getClientId();
    return (
      Boolean(current) &&
      typeof session.client_id === 'string' &&
      session.client_id.trim() !== '' &&
      !isSameClientId(session.client_id, current)
    );
  }

  /** Whether the client ID has changed since the current session began. */
  isClientIdChanged() {
    return Boolean(this.tokens) && this._isForOtherClient(this.tokens);
  }

  /** Use a session read from the token file or just saved to it, or none. */
  _adopt({ tokens = null, stamp, supersedes = [] }) {
    this.tokens = tokens;
    this._stamp = stamp;
    this._supersedes = supersedes;
  }

  /** Whether `tokens` is a refresh that couldn't be saved. */
  _isUnsaved() {
    return Boolean(this.tokens) && this._supersedes.length > 0;
  }

  /**
   * Use what the token file holds, unless that is only an earlier version of
   * `tokens`.
   * @param {object} file - See `readTokenFile`
   */
  _follow(file) {
    if (this.tokens && file.tokens && isSameSession(this.tokens, file.tokens)) {
      this._adopt({ tokens: this.tokens, stamp: file.stamp });
    } else if (
      this._isUnsaved() &&
      file.tokens &&
      !isOtherSession(file.tokens, this._supersedes)
    ) {
      this._stamp = file.stamp;
    } else {
      this._adopt(file);
    }
  }

  /**
   * Bring `tokens` into line with the token file. A missing file means signed
   * out: deleting it is the documented way to sign out. A file that can't be
   * read or parsed says nothing about the session, so a working one is kept.
   * @returns {Promise<object|null>}
   */
  async _loadTokensFromFile() {
    let before;
    let file;
    do {
      before = this.tokens;
      file = await readTokenFile(this.config.tokenStorePath);
      // A refresh or sign-in finished meanwhile: this may be what it replaced.
    } while (this.tokens !== before);
    if (file.problem) {
      log.note('auth', 'token-cache-unreadable');
      log.debug(
        'Error loading token cache:',
        file.unreadable ? file.unreadable.code : file.problem
      );
      if (file.unreadable && !this.tokens) {
        throw unreadableSignIn(file.unreadable.code);
      }
    } else {
      this._follow(file);
    }
    return this.tokens;
  }

  /**
   * Save a session and use it from then on. A device code keeps a newer
   * sign-in (#550). A refresh passes the sessions it replaces: if the file
   * holds another by now (a new sign-in, or another process's refresh), that
   * one is adopted instead, and if the file is gone the user has signed out
   * (#424). Until the save is done, `this.tokens` stays as it was: it may
   * already be a newer sign-in. If it changes meanwhile, it stays after too.
   * @param {object} [options]
   * @param {object} [options.tokens] - Default: the current session
   * @param {object[]} [options.replaces]
   * @param {object} [options.pending] - The device-code poll
   * @returns {Promise<boolean>} false when `tokens` was not saved
   */
  async _saveTokensToFile({ tokens = this.tokens, replaces, pending } = {}) {
    if (!tokens) {
      return false;
    }
    const before = this.tokens;
    const filePath = this.config.tokenStorePath;
    try {
      const other = replaces
        ? await saveRefresh(filePath, replaces, tokens)
        : await saveSignIn(filePath, tokens, pending);
      if (other) {
        this._follow(other);
        return false;
      }
    } catch (error) {
      log.note('auth', 'token-cache-save-failed');
      log.debug('Error saving token cache:', error.message);
      throw error;
    }
    if (!before || (this.tokens && isSameSession(this.tokens, before))) {
      this._adopt({ tokens, stamp: null });
    } else {
      this._stamp = null; // The next call compares it with the file.
    }
    return true;
  }

  /** Whether the token file is still the version `tokens` came from. */
  async _isCurrent() {
    if (!this.tokens) return false;
    if (this._stamp === undefined) return true;
    if (this._stamp === null) return false;
    try {
      return (await fileStamp(this.config.tokenStorePath)) === this._stamp;
    } catch {
      return false; // Loading decides what a missing file means.
    }
  }

  /** Follow the token file, and save a refresh that couldn't be saved before. */
  async _syncWithFile() {
    if (!(await this._isCurrent())) await this._loadTokensFromFile();
    if (this._isUnsaved()) {
      try {
        await this._saveTokensToFile({
          replaces: [this.tokens, ...this._supersedes],
        });
      } catch {
        // Logged there. Still good in memory; the next call tries again.
      }
    }
    return this.tokens;
  }

  _startLoad() {
    this._loadPromise = this._syncWithFile().finally(() => {
      this._loadPromise = null;
    });
    return this._loadPromise;
  }

  /**
   * The current session. Checked against the token file on every call (one
   * `stat`), so a new sign-in or another process's refresh is used at once.
   * A check already under way may have looked before a sign-in was saved, so
   * calls made meanwhile share one more check after it.
   * @returns {Promise<object|null>}
   */
  getTokens() {
    if (!this._loadPromise) return this._startLoad();
    if (!this._nextLoadPromise) {
      const next = () => {
        this._nextLoadPromise = null;
        return this._loadPromise || this._startLoad();
      };
      this._nextLoadPromise = this._loadPromise.then(next, next);
    }
    return this._nextLoadPromise;
  }

  /**
   * Forget the in-memory session, so the next call reads the token file. The
   * file is not touched.
   */
  forgetCachedSession() {
    this._adopt({ stamp: undefined });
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

    const { access_token: accessToken, refresh_token: refreshToken } =
      this.tokens || {};
    if (!accessToken && !refreshToken) {
      log.debug('No access token available.');
      return null;
    }

    const session = this.tokens;
    const unexpired = accessToken && Date.now() < session.expires_at;
    const refused = unexpired && wasRefused(accessToken);
    const due = this.isTokenExpired();
    if (unexpired && (shouldWait(session, due) || (refused && !refreshToken))) {
      return accessToken;
    }
    if (refused || !accessToken || due) {
      // It can't be renewed early, so use up what is left of it (#484).
      if (
        accessToken &&
        Date.now() < this.tokens.expires_at &&
        this._isForOtherClient(this.tokens)
      ) {
        return accessToken;
      }
      log.debug('Access token due for renewal. Attempting refresh.');
      if (this.tokens.refresh_token) {
        try {
          return await this.refreshAccessToken();
        } catch (refreshError) {
          log.note('auth', authErrorLogLabel('refresh-failed', refreshError));
          log.debug('Failed to refresh access token:', refreshError);
          // A stray 401 mustn't disable a token that can still work (#547).
          if (
            refused &&
            this.tokens === session &&
            Date.now() < session.expires_at
          ) {
            let problem;
            if (refreshError.oauthError === 'invalid_grant') {
              // This can be a passing policy decision. Never show its body.
              problem = 'invalid_grant';
            } else if (
              isOwnError(refreshError) &&
              refreshError.code !== CLIENT_ID_CHANGED &&
              refreshError.code !== CLIENT_SECRET_REFUSED
            ) {
              problem = refreshError;
            }
            noteFailure(session, problem);
            return accessToken;
          }
          // No answer says nothing about the session, so it is kept (#428).
          if (isOwnError(refreshError)) throw refreshError;
          if (refreshError.secretProblem) {
            throw clientSecretError(refreshError.secretProblem);
          }
          // Unless Microsoft has rejected it, a session from the file is
          // kept: the file may be unreadable by now, or hold only an older,
          // already used refresh token.
          if (
            this._stamp !== undefined &&
            refreshError.oauthError !== 'invalid_grant'
          ) {
            return null;
          }
          // Drop the in-memory tokens so callers re-authenticate. The save
          // below is intentionally a no-op — `_saveTokensToFile` returns early
          // when `tokens` is null — which is the behaviour we want: a transient
          // network failure must not erase a still-valid refresh token from
          // disk. The next call reloads it and retries. (#72)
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

    this._refreshPromise = this._refreshSession().finally(() => {
      this._refreshPromise = null;
    });
    return this._refreshPromise.then((tokens) => tokens.access_token);
  }

  /**
   * Refresh the current session. When the token file turns out to hold
   * another one, use that instead, refreshing it in turn if it has expired.
   * @returns {Promise<object>} The session to use
   */
  async _refreshSession() {
    for (let round = 0; round < MAX_REFRESH_ROUNDS; round++) {
      const session = this.tokens;
      const replaces =
        this._stamp === undefined ? undefined : [session, ...this._supersedes];
      try {
        // A late Graph success can clear the refusal during renewal (#547).
        const early =
          wasRefused(session.access_token) && !this.isTokenExpired();
        const refreshed = await this._requestRefresh(session);
        if (await this._saveRefreshed(refreshed, session, replaces)) {
          if (early) noteRenewal(session, refreshed.access_token);
          return refreshed;
        }
        log.debug('The token file changed during the refresh; following it.');
      } catch (error) {
        if (!replaces || !(await this._adoptNewerSession(replaces, error))) {
          throw error;
        }
      }
      if (!this.tokens) {
        throw new Error('Signed out while the access token was refreshed.');
      }
      if (!this.isTokenExpired()) return this.tokens;
      if (!this.tokens.refresh_token) {
        throw new Error('The newer session has expired.');
      }
    }
    throw new Error('The token file kept changing during the refresh.');
  }

  /**
   * Save a refreshed session; see `_saveTokensToFile`. If nothing can be
   * written it is still good, so it is used from memory, unless the file or
   * another call has moved on to a different session meanwhile.
   * @param {object} refreshed
   * @param {object} session - What was refreshed
   * @param {object[]} [replaces] - Sessions the file may hold, if it held any
   * @returns {Promise<boolean>} Whether to use `refreshed`, not `this.tokens`
   */
  async _saveRefreshed(refreshed, session, replaces) {
    try {
      const saved = await this._saveTokensToFile({
        tokens: refreshed,
        replaces,
      });
      return saved !== false;
    } catch {
      // Logged by _saveTokensToFile.
    }
    let stamp;
    if (replaces) {
      const file = await readTokenFile(this.config.tokenStorePath);
      if (file.missing || isOtherSession(file.tokens, replaces)) {
        this._adopt(file);
        return false;
      }
      stamp = file.stamp ?? null;
    }
    if (!this.tokens || !isSameSession(this.tokens, session)) return false;
    this._adopt({ tokens: refreshed, stamp, supersedes: replaces });
    return true;
  }

  /**
   * After a failed refresh: use the session in the token file if it isn't the
   * one that failed. A rejected refresh token may just have been used by
   * another process that hasn't saved its answer yet, so look twice.
   * @param {object[]} failed - That session, and its earlier versions
   * @param {Error} error
   * @returns {Promise<boolean>} Whether another session was adopted
   */
  async _adoptNewerSession(failed, error) {
    const waits =
      error.oauthError === 'invalid_grant'
        ? [0, this.config.refreshConflictWaitMs]
        : [0];
    for (const wait of waits) {
      if (wait > 0) {
        await new Promise((resolve) => {
          setTimeout(resolve, wait);
        });
      }
      const file = await readTokenFile(this.config.tokenStorePath);
      if (isOtherSession(file.tokens, failed)) {
        this._adopt(file);
        return true;
      }
    }
    return false;
  }

  /**
   * Ask Microsoft for a new access token.
   * @param {object} session - Tokens with a refresh token (not changed)
   * @returns {Promise<object>} The refreshed tokens
   */
  async _requestRefresh(session) {
    if (isTestMode()) return { ...session, ...newTestSession() };
    if (this._isForOtherClient(session)) throw clientIdChangedError();
    const clientId = this.getClientId();

    // Device code flow is a public client flow — Microsoft rejects client_secret
    // in refresh requests for tokens obtained via device code.
    // Browser flow (confidential client) requires client_secret.
    const isDeviceCode = session.auth_method === 'device-code';
    log.debug(
      `Attempting to refresh access token (auth_method: ${session.auth_method || 'browser'})...`
    );
    const requestedScopes = resolveRefreshScopes(session, this.config.scopes);
    const refreshParams = {
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: session.refresh_token,
      // Use the GRANTED scopes, not the full configured set. After a base-only
      // fallback, re-requesting `.Shared` here would fail and log the user out.
      scope: requestedScopes.join(' '),
    };
    if (!isDeviceCode) {
      refreshParams.client_secret = this.config.clientSecret;
    }

    const postData = querystring.stringify(refreshParams);
    const { statusCode, data } = await postTokenRequest(
      this.config.tokenEndpoint,
      postData,
      this.config.tokenRequestTimeoutMs
    ).catch((error) => {
      throw isOwnError(error) ? error : unreachableError(error);
    });
    if (isServiceProblem(statusCode)) throw serviceProblemError(statusCode);
    let responseBody;
    try {
      responseBody = parseReply(data, statusCode, postData);
      if (statusCode < 300) requireAccessToken(responseBody);
    } catch (error) {
      log.debug('Unusable refresh reply:', error.message);
      throw serviceProblemError(statusCode);
    }
    if (responseBody.error === 'temporarily_unavailable') {
      throw serviceProblemError(statusCode);
    }
    if (statusCode < 200 || statusCode >= 300) {
      log.debug('Error refreshing token:', responseBody);
      const text =
        responseBody.error_description ||
        `Token refresh failed with status ${statusCode}`;
      const secretProblem = isDeviceCode
        ? null
        : clientSecretProblem(responseBody, this.config.clientSecret);
      const error = new Error(
        secretProblem
          ? `${text}\n\n${describeSecretProblem(secretProblem, 'this MCP server').fix}`
          : describeAuthError(text)
      );
      error.oauthError = responseBody.error;
      if (secretProblem) error.secretProblem = secretProblem;
      throw error;
    }
    return {
      ...session,
      // Record what this token allows without narrowing future requests (#547).
      scope:
        typeof responseBody.scope === 'string' && responseBody.scope.trim()
          ? responseBody.scope
          : session.scope,
      granted_scopes: storedGrants(session) || requestedScopes,
      access_token: responseBody.access_token,
      // Microsoft may or may not return a new refresh token.
      refresh_token: responseBody.refresh_token || session.refresh_token,
      client_id: clientId, // Microsoft has just accepted it for this session
      expires_in: responseBody.expires_in,
      expires_at: Date.now() + responseBody.expires_in * 1000,
    };
  }

  async exchangeCodeForTokens(authCode) {
    const startedAt = Date.now();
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
      // eslint-disable-next-line preserve-caught-error -- it quotes the body
      throw new Error(`Error processing token response (${e.name}).`);
    }
    if (statusCode < 200 || statusCode >= 300) {
      responseBody = parseReply(data, statusCode, postData); // Masked
      log.debug('Error exchanging code for tokens:', responseBody);
      throw new Error(
        describeAuthError(
          responseBody.error_description ||
            `Token exchange failed with status ${statusCode}`
        )
      );
    }
    requireAccessToken(responseBody);
    this.tokens = {
      access_token: responseBody.access_token,
      refresh_token: responseBody.refresh_token,
      expires_in: responseBody.expires_in,
      expires_at: Date.now() + responseBody.expires_in * 1000,
      scope: responseBody.scope,
      // Persist granted scopes so refresh re-requests exactly what was
      // granted (mirrors the device-code path). If the token response omits
      // `scope`, fall back to what we requested.
      granted_scopes: signInScopes(responseBody.scope, requestedScopes),
      token_type: responseBody.token_type,
      client_id: clientId,
      sign_in_started_at: startedAt,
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
    this.forgetCachedSession();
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
module.exports.CLIENT_ID_CHANGED = CLIENT_ID_CHANGED;
module.exports.CLIENT_SECRET_REFUSED = CLIENT_SECRET_REFUSED;
// Adding a newline at the end of the file as requested by Gemini Code Assist
