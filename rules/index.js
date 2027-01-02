/**
 * Email rules management module for Outlook Assistant server
 */
const { handleListRules, getInboxRules, ruleCheck } = require('./list');
const handleCreateRule = require('./create');
const handleUpdateRule = require('./update');
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const {
  checkRateLimit,
  peekRateLimit,
  writeWithSlot,
} = require('../utils/safety');
const { toolMetadata } = require('../utils/risk-classes');
const { toolError } = require('../utils/tool-error');
const { graphFailureError } = require('../utils/graph-failure');

/** A 404 on a rule: it was deleted or renamed since it was looked up. */
const RULE_GONE_NEXT_STEP =
  'The rule may have been deleted or renamed: run manage-rules action=list for current names and IDs, then retry.';
const {
  sequenceRefusal,
  pickStoredSequence,
  describeSequence,
  readBackRules,
  renumberNote,
  describeUnlistedSequence,
} = require('./sequence');
const { LIST_RULES_STEP, findRule } = require('./lookup');
const {
  alreadySo,
  nothingToSend,
  refuseStoredForwarding,
} = require('./stored-forwarding');
const { exact, quoted } = require('./format');
const { classifyFailure } = require('../utils/graph-failure');
const { log } = require('../utils/logger');

/**
 * Delete rule handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleDeleteRule(args) {
  const { ruleName, ruleId } = args;

  if (!ruleName && !ruleId) {
    return toolError('Either ruleName or ruleId is required.', {
      nextStep: LIST_RULES_STEP,
    });
  }

  // A blocked or used-up limit refuses before any Graph read (#376).
  const limitError = peekRateLimit('manage-rules');
  if (limitError) return limitError;

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    // Find the rule by ID or name, so the reply names it (#376) and an
    // unknown rule uses up no slot (#279). With an ID the DELETE doesn't need
    // the list, so if listing fails (not for sign-in or access) the delete
    // goes ahead by ID even if the list stopped partway through (#558).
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
      const found = findRule(rules, { ruleId, ruleName });
      if (found.error) return found.error;
      rule = found.rule;
    }
    const resolvedId = rule.id;
    const deletedLabel = rule.displayName
      ? `rule ${quoted(rule.displayName)}`
      : `the rule with ID "${resolvedId}"`;

    // Checked only once there is a rule to delete, so a bad call doesn't
    // use up a slot (#279)
    const rateLimitError = checkRateLimit('manage-rules');
    if (rateLimitError) return rateLimitError;

    uncertainNextStep = ruleCheck('deleted');
    await writeWithSlot('manage-rules', () =>
      callGraphAPI(
        accessToken,
        'DELETE',
        `me/mailFolders/inbox/messageRules/${idSegment(resolvedId)}`
      )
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
      uncertainNextStep,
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
  const { ruleName, ruleId, sequence } = args;

  if (!ruleName && !ruleId) {
    return toolError('Either ruleName or ruleId is required.', {
      nextStep: LIST_RULES_STEP,
    });
  }

  const sequenceError = sequenceRefusal(sequence, { required: true });
  if (sequenceError) return sequenceError;

  // A blocked or used-up limit refuses before any Graph read (#376).
  const limitError = peekRateLimit('manage-rules');
  if (limitError) return limitError;

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();
    const rules = await getInboxRules(accessToken);

    const { rule, error: lookupError } = findRule(rules, { ruleId, ruleName });
    if (lookupError) return lookupError;

    const forwardingError = refuseStoredForwarding({ sequence }, rule);
    if (forwardingError) return forwardingError;
    const already = alreadySo({ sequence }, rule);
    if (already.length > 0) return nothingToSend(rule, already);

    // Reordering is a write, so it shares the manage-rules limit (#273)
    const rateLimitError = checkRateLimit('manage-rules');
    if (rateLimitError) return rateLimitError;

    // Graph returns the updated rule
    uncertainNextStep = ruleCheck('reordered');
    const patched = await writeWithSlot('manage-rules', () =>
      callGraphAPI(
        accessToken,
        'PATCH',
        `me/mailFolders/inbox/messageRules/${idSegment(rule.id)}`,
        { sequence }
      )
    );

    // Exchange may renumber other rules to make room, and deleting a rule
    // later doesn't shift them back (#307), so show the resulting order.
    // The listing is read after the PATCH, so its number for this rule is
    // the one to report; the PATCH response is the fallback (#372).
    const after = await readBackRules(accessToken);
    const stored = pickStoredSequence(after, rule.id, patched);
    const confirmed = stored.source === 'listing';
    let order = '';
    if (confirmed) {
      const lines = [...after]
        .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
        .map((r) => `${r.sequence}: ${exact(r.displayName)}`);
      order = `\n\nRule order now (sequence: name):\n${lines.join('\n')}\n\n${renumberNote(rules, after, rule.id)}`;
    }

    // Report what Exchange stored, never the number we asked for (#372).
    // The reorder succeeded either way; a failed listing says so plainly in
    // one note rather than dropping the renumbering check (#323, #410).
    const { number, note } = after
      ? describeSequence(stored, sequence)
      : describeUnlistedSequence(stored, sequence);
    const summary = number
      ? `Successfully updated the sequence of rule ${quoted(rule.displayName)} to ${number}.${note}`
      : `Updated the sequence of rule ${quoted(rule.displayName)} (requested ${sequence}), but couldn't confirm the stored number.${note}`;

    return {
      content: [
        {
          type: 'text',
          text: `${summary}${order}`,
        },
      ],
      ...(!confirmed && { _meta: { confirmed } }),
    };
  } catch (error) {
    return graphFailureError(error, 'Error updating rule sequence', {
      safeToRepeat: true,
      refused: 'rule update',
      uncertainNextStep,
      byStatus: { 404: RULE_GONE_NEXT_STEP },
    });
  }
}

// Consolidated rules tool definition
const rulesTools = [
  {
    name: 'manage-rules',
    description:
      'Server-side inbox rules (destructive: covers `delete`; `dryRun` previews create/update). Rules run whichever client is open. action=`list` (default) returns rules with id/name/sequence; `includeDetails: true` adds what each does. action=`create` builds a rule from condition params (14, e.g. fromAddresses, containsSubject, hasAttachments, importance), action params (9, e.g. moveToFolder/copyToFolder — name, path like `Triage/Delete`, or ID — forwardTo, redirectTo, assignCategories, markAsRead, deleteMessage) and `except*` exceptions. action=`update` patches fields, `reorder` changes priority via `sequence` (lower runs first) and `delete` removes a rule, each by `ruleId` or an unshared `ruleName`. The recipient allowlist covers forwardTo/redirectTo, and recipients already in a rule when it is turned on, moved or matches differently. There is no `permanentDelete` action. Changes count towards a session limit (`OUTLOOK_MAX_MANAGE_RULES_PER_SESSION`, else `OUTLOOK_MAX_EMAILS_PER_SESSION`); 0 refuses them.',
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
        // No minimum here so unused 0 still works on list and delete (#605).
        // sequenceRefusal checks the actions that use it (#446).
        sequence: {
          type: 'integer',
          description:
            'Execution order, a whole number from 1, lower = higher priority (action=create default: auto, action=update optional, action=reorder required)',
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
            'Folder to move matching emails to: a name, a nested path like `Triage/Delete`, a well-known name (e.g. `archive`; refused if another top-level folder is also called that), or a folder ID (action=create/update)',
        },
        copyToFolder: {
          type: 'string',
          description:
            'Folder to copy matching emails to: a name, a nested path like `Projects/Backup`, a well-known name (refused if another top-level folder is also called that), or a folder ID (action=create/update)',
        },
        markAsRead: {
          type: 'boolean',
          description:
            "Mark matching emails as read (action=create/update). On update, false can't remove it from a rule that has it.",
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
            "Stop evaluating subsequent rules (action=create/update). On update, false can't remove it from a rule that has it.",
        },
        deleteMessage: {
          type: 'boolean',
          description:
            "Move matching emails to Deleted Items (action=create/update). On update, false can't remove it from a rule that has it.",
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
          description:
            "Exclude emails with attachments (action=create/update). On update, false can't remove it from a rule that has it.",
        },

        // === Update + Reorder + Delete params ===
        ruleName: {
          type: 'string',
          description:
            'Exact name of existing rule (action=update/reorder/delete). Refused if several rules share it; the refusal lists their IDs.',
        },
        ruleId: {
          type: 'string',
          description:
            'ID of existing rule (action=update/reorder/delete). Takes precedence over `ruleName`.',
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
