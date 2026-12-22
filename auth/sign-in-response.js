/**
 * Replies from Microsoft's sign-in service, for the token refresh, the device
 * code flow and the browser auth server. Errors never quote the body, which
 * can hold tokens, and never repeat a secret the request sent.
 */
const querystring = require('querystring');

/** Form fields of a sign-in request that must not be logged or shown. */
const SECRET_FIELDS = ['client_secret', 'code', 'refresh_token', 'device_code'];

/** Matches a secret with any of its characters URL-encoded, in either case. */
function secretPattern(secret) {
  const characters = [...secret].map((char) => {
    if (/[A-Za-z0-9]/.test(char)) return char;
    const encoded = [...Buffer.from(char)]
      .map((byte) => {
        const hex = byte.toString(16).padStart(2, '0');
        return `%(?:${hex}|${hex.toUpperCase()})`;
      })
      .join('');
    return `(?:${char.replace(/[\\^$.*+?()[\]{}|/-]/, '\\$&')}|${encoded})`;
  });
  return new RegExp(characters.join(''), 'g');
}

/**
 * Replace known secrets in a text, URL-encoded or not.
 * @param {string} text
 * @param {Array<string|string[]|undefined>} secrets
 * @returns {string}
 */
function maskSecrets(text, secrets) {
  return secrets
    .flat() // A repeated form field is an array.
    .filter((secret) => typeof secret === 'string' && secret)
    .sort((a, b) => b.length - a.length) // One may contain another.
    .reduce(
      (masked, secret) => masked.replace(secretPattern(secret), '<redacted>'),
      text
    );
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
 * the body. In an error reply, secrets from the request are masked, except in
 * an OAuth error code (`invalid_grant`), which decides what happens next.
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

module.exports = { maskSecrets, readReply, parseReply, requireAccessToken };
