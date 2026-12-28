/**
 * Parse recipient lists once for send-email, draft and the mail-tips check.
 * Commas separate addresses; blank entries from stray commas are dropped so
 * the addresses checked, sent and counted are the same.
 */

/**
 * @param {unknown} value - Comma-separated string, array, or JSON array string
 * @returns {string[]} Trimmed non-empty address strings
 */
function parseRecipientList(value) {
  if (value === undefined || value === null) return [];

  let entries;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) entries = parsed;
      } catch (_e) {
        // Fall through to comma-split
      }
    }
    if (!entries) entries = trimmed.split(',');
  } else if (Array.isArray(value)) {
    entries = value;
  } else {
    entries = [value];
  }

  return entries.map((entry) => String(entry).trim()).filter(Boolean);
}

/**
 * @param {unknown} value - Comma-separated string, array, or JSON array string
 * @returns {Array<{emailAddress: {address: string}}>}
 */
function formatRecipients(value) {
  return parseRecipientList(value).map((address) => ({
    emailAddress: { address },
  }));
}

/**
 * Whether a recipient value was given, is not blank, and contains no address.
 * A blank string is how draft update clears a list (#511); "," is not blank.
 * @param {unknown} value
 * @returns {boolean}
 */
function hasInvalidRecipientList(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string' && value.trim() === '') return false;
  return parseRecipientList(value).length === 0;
}

module.exports = {
  parseRecipientList,
  formatRecipients,
  hasInvalidRecipientList,
};
