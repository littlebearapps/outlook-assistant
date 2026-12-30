/**
 * Mailbox scoping helper.
 *
 * Every Graph path in this server is built as `${prefix}/...`. The prefix is
 * `me` for the signed-in account, or `users/{email}` for a shared/delegated
 * mailbox. Keeping the construction in one place is what lets the shared-mailbox
 * parameter be threaded through readers, writers, and folder resolution without
 * each call site re-deciding the shape.
 */

// Pragmatic SMTP address / UPN shape — deliberately not full RFC 5322. The
// point is to keep caller input inside a single Graph path segment, so only
// printable ASCII is accepted: RFC 5322 `atext` in the local part minus `#`
// (a URL fragment delimiter), and dot-separated letters/digits/hyphens in the
// domain. No whitespace, control characters, `/ ? # % \`, or non-ASCII
// look-alikes (full-width `／`, zero-width spaces). The tool schemas advertise
// an email address only, so bare user GUIDs are not accepted.
const MAILBOX_PATTERN =
  /^[A-Za-z0-9.!$&'*+=^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

const config = require('../config');
const { ownError } = require('./graph-failure');

const SHARED_MAILBOX_DISABLED_MESSAGE =
  'Shared-mailbox support is turned off. It is opt-in and work/school only: ' +
  'set OUTLOOK_SHARED_MAILBOX=read (read), OUTLOOK_SHARED_MAILBOX=true ' +
  '(read and organise) or OUTLOOK_SHARED_MAILBOX=send (also send and draft ' +
  'as the shared mailbox) in the MCP server environment, restart the server, then ' +
  're-authenticate with `auth action=authenticate force=true` so the token ' +
  'carries the shared-mailbox scopes.';

const SHARED_MAILBOX_DISABLED_NEXT_STEP =
  'Ask the user to enable it as described; do not retry the call until they have.';

const INVALID_MAILBOX_NEXT_STEP =
  "Pass the shared mailbox's full email address, or leave `sharedMailbox` out for the signed-in mailbox.";

const TWO_MAILBOXES_MESSAGE =
  '`sharedMailbox` and `email` name different mailboxes. Nothing was sent or changed.';

const TWO_MAILBOXES_NEXT_STEP =
  '`email` is another name for `sharedMailbox`: pass only one of them, with the mailbox the user means.';

const SHARED_MAILBOX_SEND_DISABLED_MESSAGE =
  'Sending and drafting as a shared mailbox is turned off. It is opt-in and ' +
  'work/school only: set OUTLOOK_SHARED_MAILBOX=send in the MCP server ' +
  'environment, restart the server, then re-authenticate with ' +
  '`auth action=authenticate force=true` so the token carries ' +
  'Mail.Send.Shared. Your account also needs Full Access to the shared ' +
  'mailbox in Exchange, plus "Send As" or "Send on Behalf" on it.';

const SHARED_MAILBOX_READ_ONLY_MESSAGE =
  'Changing a shared mailbox is turned off: with OUTLOOK_SHARED_MAILBOX=read ' +
  'this server only reads shared mailboxes. Nothing was changed.';

const SHARED_MAILBOX_READ_ONLY_NEXT_STEP =
  'Tell the user, and do not make the change another way or leave ' +
  '`sharedMailbox` out, which means their own mailbox. To allow changes, the ' +
  'user can set OUTLOOK_SHARED_MAILBOX=true (read and organise) or ' +
  'OUTLOOK_SHARED_MAILBOX=send (also send and draft as the shared mailbox) in ' +
  'the MCP server environment, restart the server, then re-authenticate with ' +
  '`auth action=authenticate force=true`.';

/** The modes that allow changes to a shared mailbox. */
const WRITE_MODES = new Set(['readwrite', 'send']);

const SEND_AS_NOT_LISTED_NEXT_STEP =
  'This refusal is final: do not retry as another mailbox. If the user wants to send as it, ask them to add it to OUTLOOK_SEND_AS_MAILBOXES and restart the server.';

const SHARED_MAILBOX_ME_NEXT_STEP =
  "Pass the shared mailbox's full email address, or leave `sharedMailbox` out to send or draft as the signed-in account.";

/**
 * The mailboxes send-email and draft may act as (OUTLOOK_SEND_AS_MAILBOXES),
 * lower-cased. Read per call, like the recipient allowlist.
 * @returns {string[]|null} - Exact addresses, or null when the variable is
 *   unset or blank (no extra restriction). A value with no address in it
 *   (e.g. " , ,") gives an empty list, which refuses every shared mailbox.
 */
function getSendAsMailboxes() {
  const raw = process.env.OUTLOOK_SEND_AS_MAILBOXES || '';
  if (!raw.trim()) return null;
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * How many entries of OUTLOOK_SEND_AS_MAILBOXES are addresses a call could
 * name, and what is wrong with the rest (#515). Counts only: an entry may be
 * someone's address, and this goes to the startup log and `auth about`.
 * @returns {{valid: number, problem: string|null}|null} null when unset or blank
 */
function checkSendAsMailboxes() {
  const list = getSendAsMailboxes();
  if (!list) return null;
  const valid = list.filter((entry) => MAILBOX_PATTERN.test(entry)).length;
  const invalid = list.length - valid;
  const fix = 'List full email addresses, separated by commas.';
  let problem = null;
  if (valid === 0) {
    problem = `OUTLOOK_SEND_AS_MAILBOXES has no valid address, so send-email and draft refuse every shared mailbox. ${fix}`;
  } else if (invalid > 0) {
    problem = `OUTLOOK_SEND_AS_MAILBOXES: ${invalid} of ${list.length} entries ${invalid === 1 ? 'is' : 'are'} not valid, so no mailbox matches ${invalid === 1 ? 'it' : 'them'}. ${fix}`;
  }
  return { valid, problem };
}

/**
 * Validate a mailbox and build its Graph resource prefix, WITHOUT checking
 * whether shared-mailbox support is enabled. Only use at validation sites;
 * any tool making Graph requests must call buildMailboxPrefix instead.
 * @param {string|null} [mailbox] - Shared mailbox email address, or null/empty for the signed-in user
 * @returns {string} - `me` or `users/{mailbox}`
 * @throws {Error} If `mailbox` is non-empty but not a plausible email address
 */
function validateMailboxPrefix(mailbox) {
  const trimmed = typeof mailbox === 'string' ? mailbox.trim() : mailbox;
  if (!trimmed) {
    return 'me';
  }
  if (trimmed === 'me') {
    return 'me';
  }
  if (!MAILBOX_PATTERN.test(trimmed)) {
    // Our own text: shown as it is, never taken for a Graph failure (#408).
    throw ownError(
      `Invalid mailbox "${mailbox}" — expected a shared mailbox email address (e.g. "team@contoso.com").`,
      { nextStep: INVALID_MAILBOX_NEXT_STEP }
    );
  }
  // Return the address raw: encoding happens exactly once, in the Graph
  // client (`callGraphAPI` / `callGraphAPIRaw` encode each path segment).
  // Pre-encoding here double-encoded addresses like `team+archive@…` into
  // `%252B`. The pattern above already confines the value to one segment.
  return `users/${trimmed}`;
}

/**
 * The mailbox a call names, for every tool that takes `sharedMailbox` and its
 * alias `email`. A blank or null one counts as left out, so it can't hide the
 * other. Call it before sign-in.
 * @param {object} args - Tool arguments
 * @returns {string|null} The address without spaces around it (or `me`), null
 *   when neither names one
 * @throws {Error} If they name two different mailboxes
 */
function namedMailbox({ sharedMailbox, email }) {
  const named = [sharedMailbox, email]
    .map((value) => (typeof value === 'string' ? value.trim() : value))
    .filter(Boolean);
  const [first = null, second = first] = named;
  if (String(first).toLowerCase() !== String(second).toLowerCase()) {
    throw ownError(TWO_MAILBOXES_MESSAGE, {
      nextStep: TWO_MAILBOXES_NEXT_STEP,
    });
  }
  return first;
}

/**
 * Refuse when shared-mailbox support is off. For a mailbox that isn't named
 * by address (an object ID in a delta link); otherwise buildMailboxPrefix.
 * @throws {Error} If OUTLOOK_SHARED_MAILBOX is not set
 */
function assertSharedMailboxEnabled() {
  if (config.SHARED_MAILBOX_MODE === 'off') {
    throw ownError(SHARED_MAILBOX_DISABLED_MESSAGE, {
      nextStep: SHARED_MAILBOX_DISABLED_NEXT_STEP,
    });
  }
}

/**
 * Build the Graph resource prefix for reading a mailbox. A non-`me` mailbox
 * requires shared-mailbox support to be enabled (OUTLOOK_SHARED_MAILBOX).
 * Anything that changes the mailbox uses buildWriteMailboxPrefix.
 * @param {string|null} [mailbox] - Shared mailbox email address, or null/empty for the signed-in user
 * @returns {string} - `me` or `users/{mailbox}`
 * @throws {Error} If `mailbox` is invalid, or shared-mailbox support is off
 */
function buildMailboxPrefix(mailbox) {
  const prefix = validateMailboxPrefix(mailbox);
  if (prefix !== 'me') assertSharedMailboxEnabled();
  return prefix;
}

/**
 * Build the Graph resource prefix for changing a mailbox: flags, categories,
 * moves, folders. A non-`me` mailbox requires a mode that allows changes,
 * whatever the token's scopes are. Call it before sign-in, so that a refused
 * change sends nothing, not even a folder lookup.
 * @param {string|null} [mailbox] - Shared mailbox email address, or null/empty for the signed-in user
 * @returns {string} - `me` or `users/{mailbox}`
 * @throws {Error} If `mailbox` is invalid, or changes to shared mailboxes are off
 */
function buildWriteMailboxPrefix(mailbox) {
  // With shared-mailbox support off, the same guidance as every other tool.
  const prefix = buildMailboxPrefix(mailbox);
  if (prefix !== 'me' && !WRITE_MODES.has(config.SHARED_MAILBOX_MODE)) {
    throw ownError(SHARED_MAILBOX_READ_ONLY_MESSAGE, {
      nextStep: SHARED_MAILBOX_READ_ONLY_NEXT_STEP,
    });
  }
  return prefix;
}

/**
 * Build the Graph resource prefix for sending or drafting. A non-`me`
 * mailbox requires OUTLOOK_SHARED_MAILBOX=send, the only mode that requests
 * Mail.Send.Shared.
 * @param {string|null} [mailbox] - Shared mailbox email address, or null/empty for the signed-in user
 * @returns {string} - `me` or `users/{mailbox}`
 * @throws {Error} If `mailbox` is invalid, or shared sending is off
 */
function buildSendMailboxPrefix(mailbox) {
  // With shared-mailbox support off, the same guidance as every other tool.
  const prefix = buildMailboxPrefix(mailbox);
  if (prefix !== 'me' && config.SHARED_MAILBOX_MODE !== 'send') {
    throw ownError(SHARED_MAILBOX_SEND_DISABLED_MESSAGE, {
      nextStep: SHARED_MAILBOX_DISABLED_NEXT_STEP,
    });
  }
  const allowed = getSendAsMailboxes();
  if (
    prefix !== 'me' &&
    allowed &&
    !allowed.includes(prefix.slice('users/'.length).toLowerCase())
  ) {
    // The list itself is not echoed back to the model.
    throw ownError(
      `Sending or drafting as ${prefix.slice('users/'.length)} is not allowed: it is not on the OUTLOOK_SEND_AS_MAILBOXES list.`,
      { nextStep: SEND_AS_NOT_LISTED_NEXT_STEP }
    );
  }
  return prefix;
}

/**
 * The mailbox send-email/draft act as, from `sharedMailbox`. These tools
 * take no `email` alias: on a compose tool it reads like a recipient (#422).
 * @param {object} args - Tool arguments
 * @returns {{prefix: string, sharedMailbox: string|null}} Graph prefix, and
 *   the shared address (null for the signed-in user)
 * @throws {Error} If the address is invalid, shared sending is off, the
 *   mailbox is not on OUTLOOK_SEND_AS_MAILBOXES, or `sharedMailbox` is given
 *   but names the signed-in account (blank or `me`)
 */
function resolveSendMailbox(args) {
  const given = args.sharedMailbox;
  const prefix = buildSendMailboxPrefix(given);
  // A call that names a shared mailbox must never go out as the user.
  if (prefix === 'me' && given !== undefined && given !== null) {
    throw ownError(
      `sharedMailbox "${given}" does not name a shared mailbox (blank and \`me\` mean the signed-in account).`,
      { nextStep: SHARED_MAILBOX_ME_NEXT_STEP }
    );
  }
  return {
    prefix,
    sharedMailbox: prefix === 'me' ? null : prefix.slice('users/'.length),
  };
}

/**
 * `from` for a message composed as a shared mailbox, or undefined for the
 * signed-in user. With "Send on Behalf" (no "Send As"), Exchange shows
 * "you on behalf of" this address.
 * @param {string|null} sharedMailbox
 * @returns {object|undefined}
 */
function sharedFrom(sharedMailbox) {
  return sharedMailbox
    ? { emailAddress: { address: sharedMailbox } }
    : undefined;
}

module.exports = {
  assertSharedMailboxEnabled,
  buildMailboxPrefix,
  buildSendMailboxPrefix,
  buildWriteMailboxPrefix,
  checkSendAsMailboxes,
  getSendAsMailboxes,
  namedMailbox,
  resolveSendMailbox,
  sharedFrom,
  validateMailboxPrefix,
  SHARED_MAILBOX_DISABLED_MESSAGE,
  SHARED_MAILBOX_READ_ONLY_MESSAGE,
  SHARED_MAILBOX_SEND_DISABLED_MESSAGE,
};
