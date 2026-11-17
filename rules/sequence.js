/**
 * Rule sequence reporting (#372).
 *
 * Exchange decides where a rule ends up: it renumbers rules (a rule created
 * with sequence 100 can be stored as 6), and Graph's reply to the write may
 * just echo the number that was asked for. Replies report the number read
 * back from the rule list after the write, fall back to Graph's reply only
 * when that fails (and say so), and say plainly when they have neither.
 */
const { getInboxRules } = require('./list');
const { log, redact } = require('../utils/logger');

/** The sequence on a rule object, or null when it has none. */
function storedSequence(rule) {
  const value = rule?.sequence;
  return Number.isInteger(value) && value > 0 ? value : null;
}

const RENUMBER_NOTE =
  'Exchange may renumber rules, so the stored sequence can differ from the one requested.';

const CHECK_ORDER = 'Run `manage-rules` action=`list` to see the rule order.';

const FROM_REPLY_NOTE =
  "That number comes from Graph's reply to the change; the rule list couldn't be read back to confirm it.";

const DRY_RUN_SEQUENCE_NOTE =
  'The sequence shown is the one that will be requested. Exchange may store a different number and renumber other rules.';

/**
 * Where a rule's sequence came from: the rule list read after the write
 * (`listing`), Graph's reply to the write (`reply`), or nowhere.
 * @typedef {{stored: number|null, source: 'listing'|'reply'|null}} StoredSequence
 */

/**
 * Pick the stored sequence: the listing's number for this rule, else the
 * reply's.
 * @param {Array|null} listing - Rules read after the write (null: not read)
 * @param {string} ruleId
 * @param {object} reply - Graph's reply to the POST/PATCH
 * @returns {StoredSequence}
 */
function pickStoredSequence(listing, ruleId, reply) {
  const listed = storedSequence(listing?.find((r) => r.id === ruleId));
  if (listed !== null) return { stored: listed, source: 'listing' };
  const replied = storedSequence(reply);
  if (replied !== null) return { stored: replied, source: 'reply' };
  return { stored: null, source: null };
}

/**
 * Read the rule list after a write and pick the stored sequence. A GET, so
 * it never counts against the manage-rules session limit.
 * @param {string} accessToken
 * @param {string} ruleId
 * @param {object} reply - Graph's reply to the POST/PATCH
 * @returns {Promise<StoredSequence>}
 */
async function readBackSequence(accessToken, ruleId, reply) {
  let listing = null;
  try {
    listing = await getInboxRules(accessToken);
  } catch (error) {
    log.debug(`Rule read-back failed: ${redact(error?.message)}`);
  }
  return pickStoredSequence(listing, ruleId, reply);
}

/**
 * Words for a stored sequence.
 * @param {StoredSequence} result
 * @param {number} [requested] - The number the caller asked for (omit when
 *   it was chosen automatically, so it is never quoted)
 * @param {{checkOrder?: boolean}} [options] - checkOrder: false when the
 *   reply already says to run action=list
 * @returns {{number: string|null, note: string}} number: e.g. "7 (requested
 *   20; Exchange renumbers rules)", or null when unknown; note: '' or a
 *   sentence to append (with a leading space)
 */
function describeSequence(result, requested, { checkOrder = true } = {}) {
  const check = checkOrder ? ` ${CHECK_ORDER}` : '';
  if (result.stored === null) {
    return { number: null, note: ` ${RENUMBER_NOTE}${check}` };
  }
  const number =
    requested !== undefined && result.stored !== requested
      ? `${result.stored} (requested ${requested}; Exchange renumbers rules)`
      : `${result.stored}`;
  const note =
    result.source === 'reply'
      ? ` ${FROM_REPLY_NOTE} ${RENUMBER_NOTE}${check}`
      : '';
  return { number, note };
}

module.exports = {
  storedSequence,
  pickStoredSequence,
  readBackSequence,
  describeSequence,
  RENUMBER_NOTE,
  CHECK_ORDER,
  DRY_RUN_SEQUENCE_NOTE,
};
