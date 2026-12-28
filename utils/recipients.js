/**
 * The one reading of a comma-separated recipient list, for send-email, draft
 * and the mail-tips check, so the addresses checked, sent and counted are the
 * same (#577). An array never gets here from send-email or draft: the
 * dispatcher refuses one for a text field.
 */
const { toolError } = require('./tool-error');

/**
 * The addresses in a list, without the blank entries stray commas leave.
 * @param {string|null|undefined} list - Comma-separated addresses
 * @returns {string[]}
 */
function splitAddresses(list) {
  return String(list ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean);
}

/**
 * A list as Graph recipient objects.
 * @param {string|null|undefined} list - Comma-separated addresses
 * @returns {Array<{emailAddress: {address: string}}>}
 */
function formatRecipients(list) {
  return splitAddresses(list).map((address) => ({ emailAddress: { address } }));
}

/**
 * Refuse a to, cc or bcc that holds only commas, else null. A blank one is
 * not refused here: it counts as left out, or on draft update clears the
 * list (#511), which "," must not do.
 * @param {{to?: string, cc?: string, bcc?: string}} lists
 * @param {{canClear?: boolean}} [options] - canClear: a blank clears the list
 * @returns {object|null} MCP tool error or null
 */
function refuseEmptyLists(lists, { canClear = false } = {}) {
  const field = ['to', 'cc', 'bcc'].find(
    (name) => lists[name]?.trim() && splitAddresses(lists[name]).length === 0
  );
  if (!field) return null;
  const otherwise = canClear
    ? ', leave it out to keep the list as it is, or pass "" to clear it.'
    : ', or leave it out.';
  return toolError(`Recipient list (${field}) has no email address.`, {
    nextStep: `Pass one or more addresses in ${field}${otherwise}`,
  });
}

/** What to do about a list that is needed and has no address. */
function addressNeededStep(field) {
  return `Pass at least one email address in \`${field}\`, separating several with commas.`;
}

module.exports = {
  splitAddresses,
  formatRecipients,
  refuseEmptyLists,
  addressNeededStep,
};
