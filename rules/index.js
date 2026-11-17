/**
 * Email rules management module for Outlook Assistant server
 */
const { handleListRules, getInboxRules } = require('./list');
const handleCreateRule = require('./create');
const handleUpdateRule = require('./update');
const { callGraphAPI } = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const { checkRateLimit, peekRateLimit } = require('../utils/safety');
const { toolMetadata } = require('../utils/risk-classes');
const { toolError } = require('../utils/tool-error');
const { graphFailureError } = require('../utils/graph-failure');

/** A 404 on a rule: it was deleted or renamed since it was looked up. */
const RULE_GONE_NEXT_STEP =
  'The rule may have been deleted or renamed: run manage-rules action=list for current names and IDs, then retry.';
const { pickStoredSequence, describeSequence } = require('./sequence');
const { classifyFailure } = require('../utils/graph-failure');
const { log } = require('../utils/logger');

/** Next step for a rule that isn't there (#376). */
const LIST_RULES_STEP =
  'Run `manage-rules` action=list to see the rules, their exact names and IDs.';

/**
 * Delete rule handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleDeleteRule(args) {
  const { ruleName, ruleId } = args;

  if (!ruleName && !ruleId) {
    return toolError('Either ruleName or ruleId is required.');
  }

  // A blocked or used-up limit refuses before any Graph read (#376).
  const limitError = peekRateLimit('manage-rules');
  if (limitError) return limitError;

  try {
    const accessToken = await ensureAuthenticated();

    // Find the rule by ID or name, so the reply names it (#376) and an
    // unknown rule uses up no slot (#279). With an ID the DELETE doesn't need
    // the list, so if listing fails (not for sign-in or access) the delete
    // goes ahead by ID, as it did before.
    let rules = null;
    try {
      rules = await getInboxRules(accessToken);
    } catch (listError) {
      if (
        !ruleId ||
        listError.message === 'Authentication required' ||
        classifyFailure(listError) !== 'failure'
      ) {
        throw listError;
      }
      log.debug('Listing rules failed; deleting by ID without the name');
    }
    let rule = { id: ruleId };
    if (rules) {
      rule = ruleId
        ? rules.find((r) => r.id === ruleId)
        : rules.find((r) => r.displayName === ruleName);
    }
    if (!rule) {
      return ruleId
        ? toolError(`Rule with ID "${ruleId}" not found.`, {
            nextStep: LIST_RULES_STEP,
          })
        : toolError(`Rule with name "${ruleName}" not found.`, {
            nextStep: LIST_RULES_STEP,
          });
    }
    const resolvedId = rule.id;
    const deletedLabel = rule.displayName
      ? `rule "${rule.displayName}"`
      : `the rule with ID "${resolvedId}"`;

    // Checked only once there is a rule to delete, so a bad call doesn't
    // use up a slot (#279)
    const rateLimitError = checkRateLimit('manage-rules');
    if (rateLimitError) return rateLimitError;

    await callGraphAPI(
      accessToken,
      'DELETE',
      `me/mailFolders/inbox/messageRules/${resolvedId}`
    );

    return {
      content: [
        {
          type: 'text',
          text: `Successfully deleted ${deletedLabel}.`,
        },
      ],
    };
  } catch (error) {
    return graphFailureError(error, 'Error deleting rule', {
      refused: 'rule deletion',
      byStatus: { 404: RULE_GONE_NEXT_STEP },
    });
  }
}

/**
 * Edit rule sequence handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleEditRuleSequence(args) {
  const { ruleName, sequence } = args;

  if (!ruleName) {
    return toolError(
      'Rule name is required. Please specify the exact name of an existing rule.'
    );
  }

  if (!sequence || isNaN(sequence) || sequence < 1) {
    return toolError(
      'A positive sequence number is required. Lower numbers run first (higher priority).'
    );
  }

  // A blocked or used-up limit refuses before any Graph read (#376).
  const limitError = peekRateLimit('manage-rules');
  if (limitError) return limitError;

  try {
    const accessToken = await ensureAuthenticated();
    const rules = await getInboxRules(accessToken);

    const rule = rules.find((r) => r.displayName === ruleName);
    if (!rule) {
      return toolError(`Rule with name "${ruleName}" not found.`, {
        nextStep: LIST_RULES_STEP,
      });
    }

    // Reordering is a write, so it shares the manage-rules limit (#273)
    const rateLimitError = checkRateLimit('manage-rules');
    if (rateLimitError) return rateLimitError;

    // Graph returns the updated rule
    const patched = await callGraphAPI(
      accessToken,
      'PATCH',
      `me/mailFolders/inbox/messageRules/${rule.id}`,
      { sequence }
    );

    // Exchange may renumber other rules to make room, and deleting a rule
    // later doesn't shift them back (#307), so show the resulting order.
    // The listing is read after the PATCH, so its number for this rule is
    // the one to report; the PATCH response is the fallback (#372).
    let order = '';
    let after = null;
    try {
      after = await getInboxRules(accessToken);
      const before = new Map(rules.map((r) => [r.id, r.sequence]));
      const lines = [...after]
        .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
        .map((r) => `${r.sequence}: ${r.displayName}`);
      const moved = after.filter(
        (r) => r.id !== rule.id && before.get(r.id) !== r.sequence
      );
      const movedNote =
        moved.length > 0
          ? `\n\nRenumbered by Exchange: ${moved.map((r) => `"${r.displayName}" ${before.get(r.id)} → ${r.sequence}`).join('; ')}. Tell the user; deleting a rule later doesn't shift them back.`
          : '\n\nNo other rule was renumbered.';
      order = `\n\nRule order now (sequence: name):\n${lines.join('\n')}${movedNote}`;
    } catch (_error) {
      // The reorder succeeded, but say so plainly rather than dropping the
      // renumbering check without a word (#323).
      order =
        "\n\nCouldn't list the rules afterwards, so other rules may have been renumbered by Exchange. Run `manage-rules` action=`list` to check the order and tell the user about any change.";
    }

    // Report what Exchange stored, never the number we asked for (#372).
    // A failed listing already says to run action=list.
    const { number, note } = describeSequence(
      pickStoredSequence(after, rule.id, patched),
      sequence,
      { checkOrder: after !== null }
    );
    const summary = number
      ? `Successfully updated the sequence of rule "${ruleName}" to ${number}.${note}`
      : `Updated the sequence of rule "${ruleName}" (requested ${sequence}), but couldn't confirm the stored number.${note}`;

    return {
      content: [
        {
          type: 'text',
          text: `${summary}${order}`,
        },
      ],
    };
  } catch (error) {
    return graphFailureError(error, 'Error updating rule sequence', {
      refused: 'rule update',
      byStatus: { 404: RULE_GONE_NEXT_STEP },
    });
  }
}

// Consolidated rules tool definition
const rulesTools = [
  {
    name: 'manage-rules',
    description:
      'Server-side inbox rules (destructive: covers `delete`; `dryRun` previews create/update). Rules run on the Exchange server whichever client is open. action=`list` (default) returns rules with id/name/sequence; `includeDetails: true` adds conditions/actions/exceptions. action=`create` builds a rule from condition params (12, e.g. fromAddresses, containsSubject, bodyContains, hasAttachments, importance, sensitivity), action params (9, e.g. moveToFolder/copyToFolder — folder name, nested path like `Triage/Delete`, or ID — forwardTo, redirectTo, assignCategories, markAsRead, delete) and optional `except*` exceptions. action=`update` patches fields by `ruleId` or `ruleName`. action=`reorder` changes priority via `sequence` (lower runs first). action=`delete` removes a rule. The recipient allowlist applies to forwardTo/redirectTo. There is no `permanentDelete` action. Changes count against the session limit (`OUTLOOK_MAX_MANAGE_RULES_PER_SESSION`, else `OUTLOOK_MAX_EMAILS_PER_SESSION`); 0 refuses them.',
    ...toolMetadata('manage-rules', 'Inbox Rules'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'update', 'reorder', 'delete'],
          description: 'Action to perform (default: list)',
        },

        // === List params ===
        includeDetails: {
          type: 'boolean',
          description:
            'Include detailed conditions, actions, and exceptions (action=list)',
        },

        // === Create + Update shared params ===
        name: {
          type: 'string',
          description:
            'Rule name (action=create required, action=update to rename)',
        },
        displayName: {
          type: 'string',
          description:
            "Alias for `name` (matches Graph's own `displayName` field).",
        },
        dryRun: {
          type: 'boolean',
          description:
            'Preview only (action=create or update): shows the rule without creating or changing it. Other actions refuse dryRun and change nothing. Default false.',
        },
        isEnabled: {
          type: 'boolean',
          description:
            'Enable/disable rule (action=create default: true, action=update)',
        },
        sequence: {
          type: 'number',
          description:
            'Execution order, lower = higher priority (action=create default: auto, action=reorder required)',
        },

        // --- Conditions (comma-separated strings become OR arrays) ---
        fromAddresses: {
          type: 'string',
          description:
            'Comma-separated sender emails to match (action=create/update)',
        },
        containsSubject: {
          type: 'string',
          description:
            'Comma-separated subject keywords (OR logic). e.g. "invoice, receipt, payment" (action=create/update)',
        },
        bodyContains: {
          type: 'string',
          description:
            'Comma-separated body text keywords (OR logic) (action=create/update)',
        },
        bodyOrSubjectContains: {
          type: 'string',
          description:
            'Comma-separated keywords matching body OR subject (OR logic) (action=create/update)',
        },
        senderContains: {
          type: 'string',
          description:
            'Comma-separated partial sender matches (action=create/update)',
        },
        recipientContains: {
          type: 'string',
          description:
            'Comma-separated partial recipient matches (action=create/update)',
        },
        sentToAddresses: {
          type: 'string',
          description:
            'Comma-separated recipient emails to match (action=create/update)',
        },
        hasAttachments: {
          type: 'boolean',
          description: 'Match emails with attachments (action=create/update)',
        },
        importance: {
          type: 'string',
          enum: ['low', 'normal', 'high'],
          description:
            'Match emails with this importance (action=create/update)',
        },
        sensitivity: {
          type: 'string',
          enum: ['normal', 'personal', 'private', 'confidential'],
          description:
            'Match emails with this sensitivity (action=create/update)',
        },
        sentToMe: {
          type: 'boolean',
          description: 'Match emails sent to me (action=create/update)',
        },
        sentOnlyToMe: {
          type: 'boolean',
          description:
            'Match emails where I am the only recipient (action=create/update)',
        },
        sentCcMe: {
          type: 'boolean',
          description: 'Match emails where I am in CC (action=create/update)',
        },
        isAutomaticReply: {
          type: 'boolean',
          description: 'Match automatic reply emails (action=create/update)',
        },

        // --- Actions ---
        moveToFolder: {
          type: 'string',
          description:
            'Folder to move matching emails to: a name, a nested path like `Triage/Delete`, a well-known name (e.g. `archive`), or a folder ID (action=create/update)',
        },
        copyToFolder: {
          type: 'string',
          description:
            'Folder to copy matching emails to: a name, a nested path like `Projects/Backup`, a well-known name, or a folder ID (action=create/update)',
        },
        markAsRead: {
          type: 'boolean',
          description: 'Mark matching emails as read (action=create/update)',
        },
        markImportance: {
          type: 'string',
          enum: ['low', 'normal', 'high'],
          description:
            'Set importance on matching emails (action=create/update)',
        },
        forwardTo: {
          type: 'string',
          description:
            'Comma-separated emails to forward matching messages to (action=create/update)',
        },
        redirectTo: {
          type: 'string',
          description:
            'Comma-separated emails to redirect matching messages to (action=create/update)',
        },
        assignCategories: {
          type: 'string',
          description:
            'Comma-separated Outlook categories to assign (action=create/update)',
        },
        stopProcessingRules: {
          type: 'boolean',
          description:
            'Stop evaluating subsequent rules (action=create/update)',
        },
        deleteMessage: {
          type: 'boolean',
          description:
            'Move matching emails to Deleted Items (action=create/update)',
        },

        // --- Exceptions (rule skipped when these match) ---
        exceptFromAddresses: {
          type: 'string',
          description:
            'Comma-separated sender emails to exclude (action=create/update)',
        },
        exceptSubjectContains: {
          type: 'string',
          description:
            'Comma-separated subject keywords to exclude (action=create/update)',
        },
        exceptSenderContains: {
          type: 'string',
          description:
            'Comma-separated partial sender matches to exclude (action=create/update)',
        },
        exceptBodyContains: {
          type: 'string',
          description:
            'Comma-separated body keywords to exclude (action=create/update)',
        },
        exceptHasAttachments: {
          type: 'boolean',
          description: 'Exclude emails with attachments (action=create/update)',
        },

        // === Update + Reorder + Delete params ===
        ruleName: {
          type: 'string',
          description: 'Name of existing rule (action=update/reorder/delete)',
        },
        ruleId: {
          type: 'string',
          description: 'ID of existing rule (action=update/delete)',
        },
      },
      additionalProperties: false,
      required: [],
    },
    handler: async (args) => {
      const action = args.action || 'list';
      // F-41: accept Graph's own `displayName` as alias for `name`.
      if (args.displayName && !args.name) {
        args = { ...args, name: args.displayName };
      }
      switch (action) {
        case 'create':
          return handleCreateRule(args);
        case 'update':
          return handleUpdateRule(args);
        case 'reorder':
          return handleEditRuleSequence(args);
        case 'delete':
          return handleDeleteRule(args);
        case 'list':
          return handleListRules(args);
        default:
          return toolError(
            `Unknown action '${action}'. Valid actions: list, create, update, reorder, delete.`
          );
      }
    },
  },
];

module.exports = {
  rulesTools,
  handleListRules,
  handleCreateRule,
  handleUpdateRule,
  handleEditRuleSequence,
  handleDeleteRule,
};
