/**
 * Azure AD (AADSTS) error translation.
 *
 * Microsoft's identity platform returns accurate but unfriendly errors: the
 * error_description is a wall of prose ending in a correlation ID, and the
 * single most common setup mistake — pasting the client secret's *ID* instead
 * of its *Value* — surfaces only as `AADSTS7000215: Invalid client secret
 * provided`. (#69)
 *
 * This module maps known codes to actionable remediation text. It only ever
 * *adds* to the original message; the raw Azure error is always preserved so
 * that searching for the code still works.
 */

// AADSTS500200 mentions personal accounts to say they aren't supported (#548).
const PERSONAL_ONLY =
  /\bAADSTS9002331\b|\b(?:is configured for (?:use by )?|accepts |supports )(?:Microsoft Account users|personal (?:Microsoft )?accounts) only\b/i;

/**
 * Known Azure error signatures and their remediation hints.
 * Ordered most-specific first; every matching entry contributes a hint.
 */
const AUTH_ERROR_HINTS = [
  {
    // The Secret ID vs Secret Value mistake. First row of docs/troubleshooting.md.
    test: /AADSTS7000215/i,
    hint:
      'Invalid client secret. The usual cause is pasting the **Secret ID** (a UUID like `a1b2c3d4-…`) instead of the **Secret Value** (a longer string with mixed case and symbols). ' +
      'In Azure → App registrations → your app → Certificates & secrets → Client secrets, copy the *Value* column into `OUTLOOK_CLIENT_SECRET`. ' +
      'The Secret Value is shown only once, when the secret is created — if you have navigated away it can no longer be read, so create a new secret. ' +
      'Check the Expires column too: an expired secret can give this error as well as AADSTS7000222. ' +
      'See docs/guides/azure-setup.md#4-create-a-client-secret.',
  },
  {
    test: /AADSTS7000222/i,
    hint: 'The client secret has expired. In Azure → App registrations → your app → Certificates & secrets, create a new one and copy its *Value* into `OUTLOOK_CLIENT_SECRET`.',
  },
  {
    test: PERSONAL_ONLY,
    hint: 'This app registration appears to accept personal Microsoft accounts only. Set `OUTLOOK_AUTH_AUDIENCE=consumers` (or the correct tenant GUID) in your MCP env and retry.',
  },
  {
    test: /AADSTS7000218|unauthorized_client|invalid_client/i,
    // invalid_client can also mean the secret, app ID or audience is wrong.
    notWhen: (msg) =>
      /AADSTS7000215|AADSTS7000222|AADSTS700016|AADSTS500200/i.test(msg) ||
      PERSONAL_ONLY.test(msg),
    hint: "Enable 'Allow public client flows' under Azure → App registration → Authentication → Advanced settings, and add the `nativeclient` redirect URI (Mobile and desktop applications platform).",
  },
  {
    test: /AADSTS700016/i,
    hint: 'The application was not found in this directory. Check `OUTLOOK_CLIENT_ID` matches the Application (client) ID in Azure, and that `OUTLOOK_AUTH_AUDIENCE` targets the right tenant.',
  },
  {
    test: /invalid_grant|AADSTS700082|AADSTS50173/i,
    refreshOnly: true,
    hint: 'The refresh token is expired or has been revoked (refresh tokens last ~90 days). Re-authenticate with the `auth` tool: `action=authenticate`, then `action=device-code-complete`.',
  },
];

/** Normalise an Error or string into a searchable message. */
function toMessage(input) {
  if (input === null || input === undefined) return '';
  if (input instanceof Error) return input.message || String(input);
  if (typeof input === 'object' && input.message) return String(input.message);
  return String(input);
}

/**
 * Return remediation hints for a Microsoft auth error.
 * @param {Error|string|null|undefined} input - Error or error_description
 * @param {object} [options]
 * @param {boolean} [options.deviceCode] - No refresh token was sent (#548).
 * @returns {string[]} - Zero or more hints; empty when the error is unknown
 */
function getAuthErrorHints(input, { deviceCode = false } = {}) {
  const msg = toMessage(input);
  if (!msg) return [];
  return AUTH_ERROR_HINTS.filter(
    (e) =>
      !(deviceCode && e.refreshOnly) && e.test.test(msg) && !e.notWhen?.(msg)
  ).map((e) => e.hint);
}

/**
 * Append any known remediation hints to an auth error message.
 * Returns the message unchanged when nothing is known, so callers can use this
 * unconditionally without polluting unrelated errors.
 * @param {Error|string} input
 * @returns {string}
 */
function describeAuthError(input) {
  const msg = toMessage(input);
  const hints = getAuthErrorHints(msg);
  if (!hints.length) return msg;
  return [msg, '', 'Suggested fixes:', ...hints.map((h) => `- ${h}`)].join(
    '\n'
  );
}

/**
 * Short, PII-free label for the default log level (#278): `label` plus the
 * first AADSTS code (or a network error code) found, never the description,
 * which can carry the user's address.
 * @param {string} label - e.g. 'refresh-failed'
 * @param {Error|string|null|undefined} input
 * @returns {string} - e.g. 'refresh-failed:AADSTS70008'
 */
function authErrorLogLabel(label, input) {
  const aadsts = toMessage(input).match(/AADSTS\d+/);
  if (aadsts) return `${label}:${aadsts[0]}`;
  const code = input && input.code;
  return typeof code === 'string' && /^[A-Z][A-Z_]{1,30}$/.test(code)
    ? `${label}:${code}`
    : label;
}

/** Microsoft's codes for a client secret it needs and didn't get, or refused. */
const SECRET_CODES = ['7000215', '7000218', '7000222'];

/**
 * Whether a sign-in reply refuses the app's client secret: a setting to fix,
 * not a sign-out (#528). Only for requests that need one (never device code).
 * A public app that was sent a secret (AADSTS700025, AADSTS90023) is not one
 * of these: signing in again is what fixes that.
 * @param {object} reply - The parsed OAuth error
 * @param {unknown} secret - The secret that was sent, if any
 * @returns {{kind: 'missing'|'wrong'|'expired', code?: string}|null}
 */
function clientSecretProblem(reply, secret) {
  // Old replies put AADSTS70002 before the code for an expired session.
  if (reply.error === 'invalid_grant') return null;
  const codes = [
    ...[reply.error_codes].flat().map(String),
    ...Array.from(
      String(reply.error_description).matchAll(/AADSTS(\d+)/g),
      (match) => match[1]
    ),
  ].filter((code) => /^\d+$/.test(code));
  let code = SECRET_CODES.find((known) => codes.includes(known));
  if (!code) {
    // Personal accounts get AADSTS70002 for both, with invalid_client.
    if (reply.error !== 'invalid_client') return null;
    if (codes.length > 0 && !codes.includes('70002')) return null;
    if (codes.length > 0) code = '70002';
  }
  let kind = 'wrong';
  if (!secret) kind = 'missing';
  else if (code === '7000222') kind = 'expired';
  return { kind, code: code && `AADSTS${code}` };
}

/**
 * What to tell the user about `clientSecretProblem`, in our own words: never
 * Microsoft's text, which can quote what was sent.
 * @param {{kind: string, code?: string}} problem
 * @param {string} process - Whose environment has the secret, e.g. "the auth
 *   server"
 * @returns {{message: string, fix: string}} Plain text
 */
function describeSecretProblem({ kind, code }, process) {
  const label = code ? ` (${code})` : '';
  const messages = {
    missing: `this sign-in needs the Azure app's client secret, and OUTLOOK_CLIENT_SECRET is not set for ${process}${label}.`,
    wrong: `Microsoft did not accept the OUTLOOK_CLIENT_SECRET set for ${process}${label}.`,
    expired: `the OUTLOOK_CLIENT_SECRET set for ${process} has expired${label}.`,
  };
  const value =
    kind === 'missing'
      ? "the client secret's Value (not its Secret ID)"
      : "the Value (not the Secret ID) of a client secret that hasn't expired, from Azure > App registrations > the app > Certificates & secrets";
  return {
    message: messages[kind],
    fix: `Set OUTLOOK_CLIENT_SECRET in the environment of ${process} to ${value}, and restart it.`,
  };
}

module.exports = {
  clientSecretProblem,
  describeSecretProblem,
  getAuthErrorHints,
  describeAuthError,
  authErrorLogLabel,
  AUTH_ERROR_HINTS,
};
