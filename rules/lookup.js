/**
 * Finding the rule a call names, and rules that share a name (#441).
 *
 * Exchange lets several rules have the same name. `ruleName` matches exactly
 * (case and spaces included), and a name that fits more than one rule is
 * refused: acting on whichever Graph lists first could change the wrong one.
 */
const { toolError } = require('../utils/tool-error');
const { quoted } = require('./format');

/** Next step for a rule that isn't there (#376). */
const LIST_RULES_STEP =
  'Run `manage-rules` action=list to see the rules, their exact names and IDs.';

/** "ID `AQ…` (sequence 3, disabled)", enough to tell same-named rules apart. */
function ruleSummary(rule) {
  return `ID \`${rule.id}\` (sequence ${rule.sequence ?? 'unknown'}, ${rule.isEnabled === false ? 'disabled' : 'enabled'})`;
}

/**
 * The rule a call names: by `ruleId` when given, else by `ruleName`.
 * @param {Array} rules - The mailbox's rules
 * @param {{ruleId?: string, ruleName?: string}} args
 * @returns {{rule: object}|{error: object}} error: the tool error to return
 *   when no rule matches, or when several share the name
 */
function findRule(rules, { ruleId, ruleName }) {
  if (ruleId) {
    const rule = rules.find((r) => r.id === ruleId);
    if (rule) return { rule };
    return {
      error: toolError(`Rule with ID "${ruleId}" not found.`, {
        nextStep: LIST_RULES_STEP,
      }),
    };
  }

  const matches = rules.filter((r) => r.displayName === ruleName);
  if (matches.length === 1) return { rule: matches[0] };
  if (matches.length === 0) {
    return {
      error: toolError(`Rule with name ${quoted(ruleName)} not found.`, {
        nextStep: LIST_RULES_STEP,
      }),
    };
  }
  const lines = matches.map((r) => `- ${ruleSummary(r)}`);
  return {
    error: toolError(
      `${matches.length} rules are named ${quoted(ruleName)}, so nothing was changed:\n${lines.join('\n')}`,
      {
        nextStep:
          'Call again with the `ruleId` of the one you mean. `manage-rules` action=list with includeDetails: true shows what each ID does; if it is still unclear, ask the user.',
      }
    ),
  };
}

/**
 * Warning for a create or rename that leaves several rules with one name.
 * @param {Array|null} rules - The mailbox's rules (null: couldn't be read)
 * @param {string} name - The new name
 * @param {string} [ownId] - The rule being named, left out of the matches
 * @returns {string|null} null when the name is free
 */
function duplicateNameWarning(rules, name, ownId) {
  if (!rules) {
    return "The rule list couldn't be read, so whether another rule already has this name couldn't be checked.";
  }
  const taken = rules.filter((r) => r.displayName === name && r.id !== ownId);
  if (taken.length === 0) return null;
  const who =
    taken.length === 1 ? 'Another rule is' : `${taken.length} rules are`;
  return `${who} already named ${quoted(name)}: ${taken.map(ruleSummary).join('; ')}. To update, reorder or delete any of them, pass \`ruleId\`.`;
}

module.exports = { LIST_RULES_STEP, findRule, duplicateNameWarning };
