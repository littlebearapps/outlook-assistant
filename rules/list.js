/**
 * List rules functionality
 */
const { readFullList } = require('../utils/graph-lists');
const { ensureAuthenticated } = require('../auth');
const { graphFailureError } = require('../utils/graph-failure');
const { countOf } = require('../utils/response-formatter');
const { exact, sectionLines, stateTags } = require('./format');

/**
 * List rules handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleListRules(args) {
  const includeDetails = args.includeDetails === true;

  try {
    const accessToken = await ensureAuthenticated();
    const rules = await getInboxRules(accessToken, { requireValue: false });
    const sortedRules = sortBySequence(rules);
    const formattedRules = formatRulesList(sortedRules, includeDetails);

    return {
      content: [
        {
          type: 'text',
          text: formattedRules,
        },
      ],
      _meta: {
        rules: sortedRules.map((r) => ({
          id: r.id,
          name: r.displayName,
          sequence: r.sequence,
          isEnabled: r.isEnabled,
        })),
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error listing rules', {
      refused: 'rule listing',
    });
  }
}

/**
 * Get all inbox rules
 * @param {string} accessToken - Access token
 * @param {{requireValue: boolean}} [options] - Only a plain listing accepts a missing list.
 * @returns {Promise<Array>} - Array of rule objects
 */
function getInboxRules(accessToken, options = { requireValue: true }) {
  // Personal account, 31 Dec 2026 (#558): $top=2 returned all six rules
  // without a link. A larger list could split two rules with the same name.
  return readFullList(
    accessToken,
    'me/mailFolders/inbox/messageRules',
    options
  );
}

/** A copy of the rules in the order they run. */
function sortBySequence(rules) {
  return [...rules].sort((a, b) => (a.sequence || 9999) - (b.sequence || 9999));
}

/**
 * "[2] Name (Disabled) - ID `AQ…`". The ID is always shown (#489): names can
 * repeat, and update, reorder and delete then need it (#441). Rule IDs are
 * short, unlike message IDs.
 */
function ruleLine(rule) {
  return `[${rule.sequence || 'N/A'}] ${exact(rule.displayName)}${stateTags(rule)} - ID \`${rule.id}\``;
}

/**
 * Format rules list for display
 * @param {Array} rules - Array of rule objects, in the order they run
 * @param {boolean} includeDetails - Whether to include detailed conditions and actions
 * @returns {string} - Formatted rules list
 */
function formatRulesList(rules, includeDetails) {
  if (!rules || rules.length === 0) {
    return 'No inbox rules found.\n\nTip: You can create rules using manage-rules with action=create. Rules are processed in order of their sequence number (lower numbers are processed first).';
  }

  if (includeDetails) {
    const detailedRules = rules.map((rule) =>
      [ruleLine(rule), ...sectionLines(rule)].join('\n   ')
    );

    return `Found ${countOf(rules.length, 'inbox rule')} (sorted by execution order):\n\n${detailedRules.join('\n\n')}\n\nRules are processed in order of their sequence number. You can change rule order using manage-rules with action=reorder.`;
  }

  const simpleRules = rules.map(ruleLine);

  return `Found ${countOf(rules.length, 'inbox rule')} (sorted by execution order):\n\n${simpleRules.join('\n')}\n\nTip: Use manage-rules with includeDetails=true to see conditions, actions, and exceptions for each rule.`;
}

/** Names can repeat, so check the details as well (#570). */
function ruleCheck(action) {
  return `The rule may have been ${action}. Run \`manage-rules action=list\` with \`includeDetails: true\` and check the names, IDs and settings before trying again.`;
}

module.exports = {
  ruleCheck,
  handleListRules,
  getInboxRules,
};
