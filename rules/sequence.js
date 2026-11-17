/**
 * Rule sequence reporting (#372).
 *
 * Exchange decides where a rule ends up: it renumbers rules (a rule created
 * with sequence 100 can be stored as 6) and doesn't echo the request back
 * reliably. Replies report the sequence Graph returned, and say plainly
 * when they can't.
 */

/** The sequence Graph returned for a rule, or null when it has none. */
function storedSequence(rule) {
  const value = rule?.sequence;
  return Number.isInteger(value) && value > 0 ? value : null;
}

const RENUMBER_NOTE =
  'Exchange may renumber rules, so the stored sequence can differ from the one requested.';

const CHECK_ORDER = 'Run `manage-rules` action=`list` to see the rule order.';

const DRY_RUN_SEQUENCE_NOTE =
  'The sequence shown is the one that will be requested. Exchange may store a different number and renumber other rules.';

module.exports = {
  storedSequence,
  RENUMBER_NOTE,
  CHECK_ORDER,
  DRY_RUN_SEQUENCE_NOTE,
};
