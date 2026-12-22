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
  'set OUTLOOK_SHARED_MAILBOX=read (read) or OUTLOOK_SHARED_MAILBOX=true ' +
  '(read and organise) in the MCP server environment, restart the server, then ' +
  're-authenticate with `auth action=authenticate force=true` so the token ' +
  'carries the shared-mailbox scopes.';

const SHARED_MAILBOX_DISABLED_NEXT_STEP =
  'Ask the user to enable it as described; do not retry the call until they have.';

const INVALID_MAILBOX_NEXT_STEP =
  "Pass the shared mailbox's full email address, or leave `sharedMailbox` out for the signed-in mailbox.";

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
 * Build the Graph resource prefix for a mailbox. A non-`me` mailbox requires
 * shared-mailbox support to be enabled (OUTLOOK_SHARED_MAILBOX).
 * @param {string|null} [mailbox] - Shared mailbox email address, or null/empty for the signed-in user
 * @returns {string} - `me` or `users/{mailbox}`
 * @throws {Error} If `mailbox` is invalid, or shared-mailbox support is off
 */
function buildMailboxPrefix(mailbox) {
  const prefix = validateMailboxPrefix(mailbox);
  if (prefix !== 'me') assertSharedMailboxEnabled();
  return prefix;
}

module.exports = {
  assertSharedMailboxEnabled,
  buildMailboxPrefix,
  validateMailboxPrefix,
  SHARED_MAILBOX_DISABLED_MESSAGE,
};
