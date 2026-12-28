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
const { oneLine } = require('../utils/response-formatter');
const { toolError } = require('../utils/tool-error');

/**
 * The refusal for a requested sequence that Graph can't store, or null. It
 * is a whole number of at least 1; null means left out. (#446)
 * @param {number|null} [sequence]
 * @param {{required?: boolean}} [options] - reorder needs one
 */
function sequenceRefusal(sequence, { required = false } = {}) {
  const missing = sequence === undefined || sequence === null;
  if (missing ? !required : Number.isInteger(sequence) && sequence >= 1) {
    return null;
  }
  return toolError(
    missing
      ? '`sequence` is required.'
      : '`sequence` must be a whole number of at least 1.',
    {
      nextStep:
        'Pass a whole number from 1 up. Lower numbers run first (higher priority).',
    }
  );
}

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
 * Read the rule list around a write, or null when it can't be read (the
 * failure goes to the debug log). A GET, so it never counts against the
 * manage-rules session limit.
 * @param {string} accessToken
 * @returns {Promise<Array|null>}
 */
async function readBackRules(accessToken) {
  try {
    return await getInboxRules(accessToken);
  } catch (error) {
    log.debug(`Reading the rule list failed: ${redact(error?.message)}`);
    return null;
  }
}

const READ_BACK_FAILED_NOTE =
  "Couldn't list the rules afterwards to confirm it: Exchange may renumber rules, so the stored sequence can differ from the one requested and other rules may have been renumbered. Run `manage-rules` action=`list` to check the order and tell the user about any change.";

/**
 * Words for a sequence change whose rule list couldn't be read back after
 * the write (#323, #410): the number from Graph's reply, if any, and one
 * note covering both what that number means and the other rules.
 * @param {StoredSequence} result - From `pickStoredSequence` with no listing
 * @param {number} requested
 * @returns {{number: string|null, note: string}} as `describeSequence`
 */
function describeUnlistedSequence(result, requested) {
  if (result.stored === null) {
    return { number: null, note: ` ${READ_BACK_FAILED_NOTE}` };
  }
  const number =
    result.stored !== requested
      ? `${result.stored} (requested ${requested}; Exchange renumbers rules)`
      : `${result.stored}`;
  return {
    number,
    note: ` That number comes from Graph's reply to the change. ${READ_BACK_FAILED_NOTE}`,
  };
}

/**
 * Which other rules Exchange renumbered when one rule's sequence changed
 * (#307, #410): each rule but `ruleId` whose number differs between the
 * listings before and after the write. Without a listing after the write,
 * `describeUnlistedSequence` gives the one note instead.
 * @param {Array} before - Rules read before the write
 * @param {Array} after - Rules read after the write
 * @param {string} ruleId - The rule that was changed
 * @returns {string} A sentence to append (no leading space)
 */
function renumberNote(before, after, ruleId) {
  const was = new Map(before.map((r) => [r.id, r.sequence]));
  const moved = after.filter(
    (r) => r.id !== ruleId && was.has(r.id) && was.get(r.id) !== r.sequence
  );
  if (moved.length === 0) return 'No other rule was renumbered.';
  const list = moved
    .map((r) => `"${oneLine(r.displayName)}" ${was.get(r.id)} → ${r.sequence}`)
    .join('; ');
  return `Renumbered by Exchange: ${list}. Tell the user; deleting a rule later doesn't shift them back.`;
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
  sequenceRefusal,
  storedSequence,
  pickStoredSequence,
  readBackRules,
  renumberNote,
  describeSequence,
  describeUnlistedSequence,
  RENUMBER_NOTE,
  CHECK_ORDER,
  DRY_RUN_SEQUENCE_NOTE,
};
