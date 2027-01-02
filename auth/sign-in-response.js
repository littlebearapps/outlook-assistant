/**
 * Replies from Microsoft's sign-in service, for the token refresh, the device
 * code flow and the browser auth server. Errors never quote the body, which
 * can hold tokens, and never repeat a secret the request sent.
 */
const querystring = require('querystring');

/** Statuses that say "try again later", not "sign in again". */
const isServiceProblem = (statusCode) =>
  statusCode >= 500 || statusCode === 429 || statusCode === 408;

/** Form fields of a sign-in request that must not be logged or shown. */
const SECRET_FIELDS = ['client_secret', 'code', 'refresh_token', 'device_code'];

/** Longest error text to search for secrets; real ones are far shorter. */
const MAX_ERROR_TEXT = 5000;

/**
 * Where a secret ends if it starts at a position of the text, or -1. Any of
 * its characters may be URL-encoded, in either case. Compares text rather
 * than building a pattern from the secret.
 */
function secretFinder(text, secret) {
  const characters = [...secret].map((char) => ({
    char,
    encoded: [...Buffer.from(char)]
      .map((byte) => `%${byte.toString(16).padStart(2, '0')}`)
      .join(''),
  }));
  return (start) => {
    // A "%" can be a plain character or the start of an encoded one, so both
    // readings are followed, and the longest one counts.
    let ends = new Set([start]);
    for (const { char, encoded } of characters) {
      const next = new Set();
      for (const end of ends) {
        if (text.startsWith(char, end)) next.add(end + char.length);
        const after = end + encoded.length;
        if (text.slice(end, after).toLowerCase() === encoded) next.add(after);
      }
      if (next.size === 0) return -1;
      ends = next;
    }
    return Math.max(...ends);
  };
}

/**
 * Replace known secrets in a text, URL-encoded or not. Every secret is looked
 * for at every position of the original text, and matches that overlap are
 * hidden together, so one match can't leave part of another showing.
 * @param {string} text
 * @param {Array<string|string[]|undefined>} secrets
 * @returns {string}
 */
function maskSecrets(text, secrets) {
  const finders = secrets
    .flat() // A repeated form field is an array.
    .filter((secret) => typeof secret === 'string' && secret)
    .map((secret) => secretFinder(text, secret));

  let masked = '';
  let hiddenUntil = 0;
  for (let position = 0; position < text.length; position++) {
    const end = Math.max(-1, ...finders.map((find) => find(position)));
    if (position >= hiddenUntil) {
      masked += end === -1 ? text[position] : '<redacted>';
    }
    hiddenUntil = Math.max(hiddenUntil, end);
  }
  return masked;
}

/**
 * Collect a response's body. A connection closed part-way is an error: the
 * response then never ends (#428).
 * @param {import('http').IncomingMessage} res
 * @param {(data: string) => void} onEnd
 * @param {(error: Error) => void} onError - May also be called after `onEnd`
 */
function readReply(res, onEnd, onError) {
  let data = '';
  let ended = false;
  res.on('data', (chunk) => (data += chunk));
  res.on('error', onError);
  res.on('end', () => {
    ended = true;
    onEnd(data);
  });
  res.on('close', () => {
    if (ended) return;
    const error = new Error(
      "The connection to Microsoft's sign-in service closed before the reply was complete."
    );
    error.code = 'ECONNRESET';
    onError(error);
  });
}

/**
 * Parse a reply. The error never includes the parser's message, which quotes
 * the body. In an error reply, secrets from the request are masked and very
 * long texts left out. An OAuth error code (`invalid_grant`) is kept as it
 * is, because it decides what happens next.
 * @param {string} data
 * @param {number} statusCode
 * @param {string} postData - The form that was sent
 * @returns {object}
 */
function parseReply(data, statusCode, postData) {
  const sent = querystring.parse(postData);
  const secrets = SECRET_FIELDS.map((field) => sent[field]);
  const failed = statusCode < 200 || statusCode >= 300;
  let body;
  try {
    body = JSON.parse(data, (key, value) => {
      if (!failed || typeof value !== 'string') return value;
      if (key === 'error' && /^[a-z_]+$/.test(value)) return value;
      if (value.length > MAX_ERROR_TEXT) return '<long text left out>';
      return maskSecrets(value, secrets);
    });
  } catch {
    // Reported below.
  }
  if (body && typeof body === 'object') return body;
  throw new Error(
    `Microsoft's sign-in service sent a response that could not be read (status ${statusCode}).`
  );
}

/**
 * Check that a successful token reply holds an access token, before it is
 * saved over a session that works.
 * @param {object} body
 * @returns {object} The same body
 */
function requireAccessToken(body) {
  if (typeof body.access_token === 'string' && body.access_token) return body;
  throw new Error(
    "Microsoft's sign-in service sent a reply without an access token."
  );
}

// A sign-in without a scope list keeps the request as its refresh list (#547).
function signInScopes(scope, requested) {
  return typeof scope === 'string' && scope.trim()
    ? scope.split(' ').filter(Boolean)
    : requested;
}

module.exports = {
  isServiceProblem,
  maskSecrets,
  readReply,
  parseReply,
  requireAccessToken,
  signInScopes,
};
