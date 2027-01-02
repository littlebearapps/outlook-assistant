/**
 * Device Code Flow for Microsoft OAuth2
 *
 * Enables authentication without browser redirect — ideal for
 * headless/remote environments (SSH, VPS, containers).
 *
 * The user gets a short code, visits the URL Microsoft returns
 * (https://login.microsoft.com/device) on any device, and enters it. No auth
 * server or port forwarding needed.
 */
const https = require('https');
const querystring = require('querystring');
const config = require('../config');
const {
  isServiceProblem,
  readReply,
  parseReply,
  requireAccessToken,
} = require('./sign-in-response');
const { ownError } = require('../utils/graph-failure');
const { refuseNetworkInTestMode } = require('../utils/test-mode');

// Fail fast if the OAuth endpoint is unreachable (e.g. blocked outbound
// egress in a sandboxed connector) instead of hanging indefinitely. (#213)
// Covers the whole request: `req.setTimeout` would start only once connected.
const REQUEST_TIMEOUT_MS = 15000;

/**
 * POST helper for OAuth2 endpoints
 * @param {string} url - Full URL to POST to
 * @param {string} postData - URL-encoded form data
 * @returns {Promise<{statusCode: number, body: object}>}
 */
function postRequest(url, postData) {
  refuseNetworkInTestMode();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(
        'Device code request timed out — network egress to login.microsoftonline.com may be blocked.'
      );
      reject(error);
      req.destroy(error);
    }, REQUEST_TIMEOUT_MS);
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
        const { statusCode } = res;
        const done = (data) => {
          clearTimeout(timer);
          try {
            resolve({
              statusCode,
              // An outage page needn't be JSON (#547).
              body: isServiceProblem(statusCode)
                ? { error: 'temporarily_unavailable' }
                : parseReply(data, statusCode, postData),
            });
          } catch (error) {
            reject(error);
          }
        };
        readReply(res, done, fail);
      }
    );
    req.on('error', fail);
    req.write(postData);
    req.end();
  });
}

/**
 * Initiates the device code flow by requesting a device code from Azure.
 * @param {string} clientId - Azure app client ID
 * @param {string[]} scopes - OAuth2 scopes to request
 * @returns {Promise<{userCode: string, verificationUri: string, deviceCode: string, expiresIn: number, interval: number, message: string}>}
 */
async function initiateDeviceCodeFlow(clientId, scopes) {
  const postData = querystring.stringify({
    client_id: clientId,
    scope: scopes.join(' '),
  });

  const endpoint = config.AUTH_CONFIG.deviceCodeEndpoint;
  const { statusCode, body } = await postRequest(endpoint, postData);

  if (body.error === 'temporarily_unavailable') {
    throw ownError("Microsoft's sign-in service is having problems.", {
      nextStep:
        'Wait a minute and try again with the same call, including any `force` or `clientId` you supplied.',
    });
  }
  if (statusCode < 200 || statusCode >= 300) {
    const error = new Error(
      body.error_description ||
        `Device code request failed with status ${statusCode}`
    );
    // Same classification payload as pollForToken, so a scope rejection at
    // initiation can be recognised by isScopeConsentError.
    error.oauth = {
      error: body.error,
      error_codes: body.error_codes,
      suberror: body.suberror,
      error_description: body.error_description,
    };
    throw error;
  }

  if (
    !body.device_code ||
    !body.user_code ||
    !body.verification_uri ||
    !(body.expires_in > 0)
  ) {
    throw new Error(
      "Microsoft's sign-in service sent an incomplete reply to the device-code request. Try again in a minute."
    );
  }

  return {
    userCode: body.user_code,
    verificationUri: body.verification_uri,
    deviceCode: body.device_code,
    expiresIn: body.expires_in,
    interval: body.interval || 5,
    message: body.message,
  };
}

/**
 * Polls the token endpoint until the user completes authentication.
 * @param {string} clientId - Azure app client ID
 * @param {string} deviceCode - Device code from initiateDeviceCodeFlow
 * @param {number} interval - Polling interval in seconds
 * @param {number} expiresIn - Seconds until the device code expires
 * @returns {Promise<{access_token: string, refresh_token: string, expires_in: number, scope: string, token_type: string}>}
 */
async function pollForToken(clientId, deviceCode, interval, expiresIn) {
  const endpoint = config.AUTH_CONFIG.tokenEndpoint;
  const deadline = Date.now() + expiresIn * 1000;
  let pollInterval = interval;

  while (Date.now() < deadline) {
    await new Promise((resolve) => {
      setTimeout(resolve, Math.min(pollInterval * 1000, deadline - Date.now()));
    });
    if (Date.now() >= deadline) break;

    const postData = querystring.stringify({
      client_id: clientId,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
    });

    const { statusCode, body } = await postRequest(endpoint, postData);

    // A temporary refusal leaves the code valid until its usual expiry (#547).
    if (
      body.error === 'temporarily_unavailable' ||
      body.error === 'slow_down'
    ) {
      pollInterval += 5;
      continue;
    }
    if (statusCode >= 200 && statusCode < 300) {
      return requireAccessToken(body);
    }

    switch (body.error) {
      case 'authorization_pending':
        // User hasn't completed auth yet — keep polling
        break;
      case 'authorization_declined':
        throw new Error('Authentication was declined by the user.');
      case 'expired_token':
        throw Object.assign(
          new Error(
            'Device code expired. Please restart the authentication process.'
          ),
          { code: body.error }
        );
      default: {
        // Attach the raw OAuth payload so callers (e.g. handleDeviceCodeComplete)
        // can classify the failure — notably scope-consent rejections that should
        // trigger a base-scopes fallback. Keep the existing message text.
        const e = new Error(
          body.error_description ||
            `Token polling failed: ${body.error || `status ${statusCode}`}`
        );
        e.oauth = {
          error: body.error,
          error_codes: body.error_codes,
          suberror: body.suberror,
          error_description: body.error_description,
        };
        throw e;
      }
    }
  }

  throw new Error(
    'Device code expired. Please restart the authentication process.'
  );
}

// AADSTS codes meaning "this scope value isn't supported for this account" —
// the only signals that justify a SILENT, DURABLE downgrade to base scopes:
//   650053 — "The application asked for scope '<x>' that doesn't exist on the
//             resource" (the personal-account `.Shared` rejection)
//   70011  — invalid scope value
// Deliberately NOT here:
//   65001  — consent required (remediable: user/admin consent) → see
//             isConsentRequiredError; must not silently strip capability
//   28000  — generic invalid request, not scope-specific
//   invalid_grant (bare) — MFA/conditional access, revoked grant, tenant policy
const SCOPE_UNSUPPORTED_AADSTS_CODES = ['650053', '70011'];
const CONSENT_REQUIRED_AADSTS_CODES = ['65001'];

/**
 * Does `err` carry one of `codes` in `oauth.error_codes` (array) or as an
 * `AADSTS<code>` substring in `oauth.error_description` / `err.message`?
 * @param {Error & {oauth?: object}} err
 * @param {string[]} codes
 * @returns {boolean}
 */
// The OAuth error payload is attacker-influencable HTTP data — fields may
// arrive as arrays or objects instead of strings. Coerce before substring
// checks so `includes` is always String.prototype.includes.
function asString(value) {
  return typeof value === 'string' ? value : '';
}

function hasAadstsCode(err, codes) {
  const oauth = err.oauth || {};
  if (Array.isArray(oauth.error_codes)) {
    const found = oauth.error_codes.map(String);
    if (found.some((c) => codes.includes(c))) {
      return true;
    }
  }
  const haystack = `${asString(oauth.error_description)} ${asString(err.message)}`;
  // Whole-code match: `AADSTS70011` must not match `AADSTS700110`.
  return codes.some((code) =>
    new RegExp(`AADSTS${code}(?!\\d)`).test(haystack)
  );
}

/**
 * Predicate: is this a "requested scope isn't supported for this account"
 * rejection that warrants falling back to base scopes? Deliberately narrow —
 * a false positive silently and permanently strips shared-mailbox access.
 * @param {Error & {oauth?: object}} err
 * @returns {boolean}
 */
function isScopeConsentError(err) {
  if (!err) {
    return false;
  }
  // Consent-required takes precedence: it is remediable, so it must surface
  // rather than silently downgrade the scope set.
  if (isConsentRequiredError(err)) {
    return false;
  }
  const oauth = err.oauth || {};
  return (
    oauth.error === 'invalid_scope' ||
    hasAadstsCode(err, SCOPE_UNSUPPORTED_AADSTS_CODES)
  );
}

/**
 * Predicate: consent required (AADSTS65001). Remediable via user/admin consent
 * — surface it, never downgrade the scope set.
 * @param {Error & {oauth?: object}} err
 * @returns {boolean}
 */
function isConsentRequiredError(err) {
  return Boolean(err) && hasAadstsCode(err, CONSENT_REQUIRED_AADSTS_CODES);
}

module.exports = {
  initiateDeviceCodeFlow,
  pollForToken,
  isScopeConsentError,
  isConsentRequiredError,
};
