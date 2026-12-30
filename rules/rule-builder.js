/**
 * Shared rule builder utilities for creating and updating mail rules.
 * Converts flat MCP tool parameters into Microsoft Graph API rule objects.
 */
const { resolveFolder, looksLikeFolderId } = require('../folder/resolve');
const { checkRecipientAllowlist } = require('../utils/safety');
const { toolError } = require('../utils/tool-error');
const {
  failureDetails,
  isOwnError,
  ownError,
  shortLabel,
} = require('../utils/graph-failure');

/** A forward/redirect the allowlist refuses: final, never routed around. */
const ALLOWLIST_NEXT_STEP =
  'Use only allowed recipients, or ask the user to add these to OUTLOOK_ALLOWED_RECIPIENTS.';

const VALID_IMPORTANCE = ['low', 'normal', 'high'];
const VALID_SENSITIVITY = ['normal', 'personal', 'private', 'confidential'];

/**
 * Parse a comma-separated string into a trimmed, non-empty array.
 * @param {string} str - Comma-separated values
 * @returns {string[]}
 */
function parseCommaSeparated(str) {
  if (!str) return [];
  return str
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Convert a comma-separated email string into Graph API recipient objects.
 * @param {string} emailString - Comma-separated email addresses
 * @returns {Array<{emailAddress: {address: string}}>}
 */
function formatRecipientObjects(emailString) {
  return parseCommaSeparated(emailString).map((email) => ({
    emailAddress: { address: email },
  }));
}

/**
 * Set a comma-separated text list on `target`, or record the parameter as
 * dropped when it holds no value (",", " , "). An empty list is never sent:
 * Graph would store a rule without that condition (#423).
 */
function setTextList(target, key, raw, param, dropped) {
  if (!raw) return;
  const values = parseCommaSeparated(String(raw));
  if (values.length > 0) target[key] = values;
  else dropped.push(param);
}

/** As `setTextList`, for address lists (recipient objects). */
function setAddressList(target, key, raw, param, dropped) {
  if (!raw) return;
  const recipients = formatRecipientObjects(String(raw));
  if (recipients.length > 0) target[key] = recipients;
  else dropped.push(param);
}

/**
 * Build a Graph API conditions object from flat tool parameters.
 * `dropped` names every condition parameter that was given but produced no
 * condition (an empty list, an invalid enum value). create/update refuse
 * the rule when it isn't empty: a rule saved without a condition the caller
 * asked for matches more mail than intended, and one with no conditions at
 * all matches every incoming message (#423).
 * @param {object} args - Tool arguments
 * @returns {{ conditions: object, warnings: string[], dropped: string[] }}
 */
function buildConditions(args) {
  const conditions = {};
  const warnings = [];
  const dropped = [];

  // String collections (comma-separated → array with OR logic)
  setTextList(
    conditions,
    'subjectContains',
    args.containsSubject,
    'containsSubject',
    dropped
  );
  setTextList(
    conditions,
    'bodyContains',
    args.bodyContains,
    'bodyContains',
    dropped
  );
  setTextList(
    conditions,
    'bodyOrSubjectContains',
    args.bodyOrSubjectContains,
    'bodyOrSubjectContains',
    dropped
  );
  setTextList(
    conditions,
    'senderContains',
    args.senderContains,
    'senderContains',
    dropped
  );
  setTextList(
    conditions,
    'recipientContains',
    args.recipientContains,
    'recipientContains',
    dropped
  );

  // Recipient collections (comma-separated emails → recipient objects)
  setAddressList(
    conditions,
    'fromAddresses',
    args.fromAddresses,
    'fromAddresses',
    dropped
  );
  setAddressList(
    conditions,
    'sentToAddresses',
    args.sentToAddresses,
    'sentToAddresses',
    dropped
  );

  // Boolean conditions
  if (args.hasAttachments === true) conditions.hasAttachments = true;
  if (args.sentToMe === true) conditions.sentToMe = true;
  if (args.sentOnlyToMe === true) conditions.sentOnlyToMe = true;
  if (args.sentCcMe === true) conditions.sentCcMe = true;
  if (args.isAutomaticReply === true) conditions.isAutomaticReply = true;

  // Enum conditions
  if (args.importance) {
    if (!VALID_IMPORTANCE.includes(args.importance)) {
      warnings.push(
        `Invalid importance "${args.importance}". Must be: ${VALID_IMPORTANCE.join(', ')}`
      );
      dropped.push('importance');
    } else {
      conditions.importance = args.importance;
    }
  }
  if (args.sensitivity) {
    if (!VALID_SENSITIVITY.includes(args.sensitivity)) {
      warnings.push(
        `Invalid sensitivity "${args.sensitivity}". Must be: ${VALID_SENSITIVITY.join(', ')}`
      );
      dropped.push('sensitivity');
    } else {
      conditions.sensitivity = args.sensitivity;
    }
  }

  return { conditions, warnings, dropped };
}

/**
 * Action parameters given with no usable value: an empty category or
 * address list, an invalid `markImportance` (#423 review). Folder actions
 * are not covered here: they need Graph, and create/update refuse a rule
 * with a folder that didn't resolve once buildActions has looked (#440).
 * @param {object} args - Tool arguments
 * @returns {{ dropped: string[], warnings: string[] }}
 */
function droppedActions(args) {
  const dropped = [];
  const warnings = [];
  if (
    args.assignCategories &&
    parseCommaSeparated(String(args.assignCategories)).length === 0
  ) {
    dropped.push('assignCategories');
  }
  for (const param of RECIPIENT_ACTIONS) {
    if (
      args[param] &&
      formatRecipientObjects(String(args[param])).length === 0
    ) {
      dropped.push(param);
    }
  }
  if (args.markImportance && !VALID_IMPORTANCE.includes(args.markImportance)) {
    dropped.push('markImportance');
    warnings.push(
      `Invalid markImportance "${args.markImportance}". Must be: ${VALID_IMPORTANCE.join(', ')}`
    );
  }
  return { dropped, warnings };
}

/**
 * The refusal for a rule with a condition, exception or action parameter
 * that produced nothing (#423), or null. Runs before sign-in and any Graph
 * request, for dry runs too, so a preview never shows a rule that would
 * match all mail or lose its actions.
 * @param {object} args - Tool arguments
 * @param {{ operation?: 'create'|'update', dryRun?: boolean }} [options]
 * @returns {object|null} tool error, or null when nothing was dropped
 */
function checkRuleValues(args, { operation = 'create', dryRun } = {}) {
  const conditions = buildConditions(args);
  const matching = [...conditions.dropped, ...buildExceptions(args).dropped];
  const actions = droppedActions(args);
  const dropped = [...matching, ...actions.dropped];
  if (dropped.length === 0) return null;

  const isUpdate = operation === 'update';
  const names = dropped.map((p) => `\`${p}\``).join(', ');
  const subject = isUpdate ? 'Rule update' : 'Rule';
  const lead = dryRun
    ? `DRY RUN — ${subject.toLowerCase()} would be refused`
    : `${subject} refused`;
  const only = dropped.length === 1;
  const details = [...conditions.warnings, ...actions.warnings]
    .map((w) => ` ${w}.`)
    .join('');
  const reasons = [];
  if (matching.length > 0) {
    reasons.push(
      isUpdate
        ? 'conditions and exceptions are replaced whole, so the rule would match more mail than asked for'
        : 'a rule saved without a condition or exception matches more mail than asked for, and one with no conditions matches every incoming message'
    );
  }
  if (actions.dropped.length > 0) {
    reasons.push(
      isUpdate
        ? 'actions are replaced whole, so the rule would lose the actions it has and not do what was asked'
        : 'a rule saved without an action would not do what was asked'
    );
  }
  return toolError(
    `${lead}: ${names} ${only ? 'has' : 'have'} no usable value.${details} Nothing was ${isUpdate ? 'changed' : 'created'}: ${reasons.join('; ')}.`,
    {
      nextStep: `Give ${only ? 'that parameter a real value' : 'those parameters real values'} (text, category names or addresses separated by commas; importance and markImportance: ${VALID_IMPORTANCE.join(', ')}; sensitivity: ${VALID_SENSITIVITY.join(', ')}) or leave ${only ? 'it' : 'them'} out, then retry.`,
    }
  );
}

/**
 * Where to find a folder when the resolver gave no step of its own, naming
 * the one rule parameter used (review).
 * @param {string} param - e.g. `moveToFolder`
 */
function folderHint(param) {
  return `Use \`folders\` action=list to see folders (with IDs and full paths), then pass its path (e.g. "Parent/Child") or ID in \`${param}\`.`;
}

/**
 * Resolve a rule's target folder (ID, well-known alias, nested path such as
 * "Triage/Delete", or bare name) to a folder ID with the shared resolver. (#248)
 * Not-found and ambiguous folders become a warning, for which create/update
 * refuse the whole rule, whatever other actions it has (#440); any other failure
 * (auth, network, Graph outage) is rethrown rather than misreported.
 * @param {string} accessToken - Graph API access token
 * @param {string} folder - Folder ID, alias, path, or name
 * @param {string} label - Warning prefix, e.g. "Target folder"
 * @param {string} param - The rule parameter, e.g. `moveToFolder`
 * @returns {Promise<{ folderId?: string, folderName?: string, warning?: string, nextStep?: string, stepKind?: string }>} stepKind: the kind of next step it needs, when it isn't `list` (#539)
 */
async function resolveRuleFolder(accessToken, folder, label, param) {
  // The resolver's steps name the rule parameter, which takes a path or an
  // ID (#416, live F5).
  const params = { path: param };
  const spec = looksLikeFolderId(folder)
    ? { id: folder.trim(), params }
    : { name: folder, params, forChange: true };
  try {
    const resolved = await resolveFolder(accessToken, spec);
    return { folderId: resolved.id, folderName: resolved.path };
  } catch (error) {
    const own = isOwnError(error);
    const message = own ? error.message : '';
    // The resolver's own next step (#416), kept apart from the message so a
    // refused rule can show one step of its own.
    const nextStep = (own && error.nextStep) || folderHint(param);
    // Decided by the resolver's kind of refusal, not its wording (review).
    if (own && ['ambiguous', 'idOnly'].includes(error.stepKind)) {
      return {
        warning: `${label} "${folder}" not found as a single folder. ${message}`,
        nextStep,
        stepKind: error.stepKind,
      };
    }
    if (own && error.stepKind === 'blankPart') {
      const warning = `${label} not found. ${message}`;
      return { warning, nextStep, stepKind: error.stepKind };
    }
    // A Graph 400/404 (the resolver passes one on for an ID, P4) by status
    // and code only, never its body (#408), inside the sentence (P5). A 400
    // is Graph refusing the ID itself, not a missing folder.
    const { status } = failureDetails(error);
    if (status === 400 || status === 404) {
      const what = status === 400 ? "isn't a valid folder ID" : 'not found';
      return {
        warning: `${label} "${folder}" ${what} (${shortLabel(error)}).`,
        nextStep,
      };
    }
    // Not found, or a name or path it can't use (an empty segment).
    if (own && (error.stepKind === 'list' || error.stepKind === 'pathOrId')) {
      // The resolver's own reason follows when it adds something (an empty
      // path segment), not a second "not found".
      const plainNotFound = /^Folder ".*" not found\.$/s.test(message);
      const reason = plainNotFound ? '' : ` ${message}`;
      return { warning: `${label} "${folder}" not found.${reason}`, nextStep };
    }
    throw error;
  }
}

/**
 * Build a Graph API actions object from flat tool parameters.
 * Async because folder resolution requires API calls.
 * @param {object} args - Tool arguments
 * @param {string} accessToken - Graph API access token
 * @returns {Promise<{ actions: object, warnings: string[], folderErrors: string[], failedFolderParams: string[], idOnlyParams: string[], blankPartParams: string[], folderNames: Object<string, string> }>} folderNames: each folder's path, by its ID
 */
async function buildActions(args, accessToken) {
  const actions = {};
  const warnings = [];
  // Folders that didn't resolve, without their next steps, and their
  // parameters: create/update refuse the rule with these and
  // ruleFolderNextStep (#416, #440).
  const folderErrors = [];
  const failedFolderParams = [];
  const idOnlyParams = [];
  const blankPartParams = [];
  const folderNames = {};

  // Folder-based actions (ID, alias, nested path or name → ID)
  const folderActions = [
    ['moveToFolder', 'Target folder'],
    ['copyToFolder', 'Copy-to folder'],
  ];
  for (const [param, label] of folderActions) {
    if (args[param]) {
      const { folderId, folderName, warning, nextStep, stepKind } =
        await resolveRuleFolder(accessToken, args[param], label, param);
      if (folderId) {
        actions[param] = folderId;
        folderNames[folderId] = folderName;
      } else {
        folderErrors.push(warning);
        failedFolderParams.push(param);
        if (stepKind === 'idOnly') idOnlyParams.push(param);
        if (stepKind === 'blankPart') blankPartParams.push(param);
        warnings.push(`${warning} ${nextStep}`);
      }
    }
  }

  // Boolean actions
  if (args.markAsRead === true) actions.markAsRead = true;
  if (args.stopProcessingRules === true) actions.stopProcessingRules = true;
  if (args.deleteMessage === true) {
    actions.delete = true;
    warnings.push(
      'While it is on, this rule moves matching messages to Deleted Items.'
    );
  }

  // Enum actions
  if (args.markImportance) {
    if (!VALID_IMPORTANCE.includes(args.markImportance)) {
      warnings.push(
        `Invalid markImportance "${args.markImportance}". Must be: ${VALID_IMPORTANCE.join(', ')}`
      );
    } else {
      actions.markImportance = args.markImportance;
    }
  }

  // Recipient-based actions (comma-separated emails → recipient objects).
  // create/update refuse blocked recipients up front (checkRuleRecipients);
  // this is the backstop, so a blocked forward is never silently dropped.
  if (args.forwardTo) {
    const recipients = formatRecipientObjects(args.forwardTo);
    if (recipients.length > 0) {
      if (checkRecipientAllowlist(recipients)) {
        throw ownError(
          `forwardTo recipients blocked by OUTLOOK_ALLOWED_RECIPIENTS: ${args.forwardTo}`,
          { nextStep: ALLOWLIST_NEXT_STEP }
        );
      }
      actions.forwardTo = recipients;
      warnings.push(
        `While it is on, this rule forwards all matching emails to: ${args.forwardTo}. Verify these addresses are correct.`
      );
    }
  }
  if (args.redirectTo) {
    const recipients = formatRecipientObjects(args.redirectTo);
    if (recipients.length > 0) {
      if (checkRecipientAllowlist(recipients)) {
        throw ownError(
          `redirectTo recipients blocked by OUTLOOK_ALLOWED_RECIPIENTS: ${args.redirectTo}`,
          { nextStep: ALLOWLIST_NEXT_STEP }
        );
      }
      actions.redirectTo = recipients;
      warnings.push(
        `While it is on, this rule redirects all matching emails to: ${args.redirectTo}. The original sender will appear as the sender.`
      );
    }
  }

  // Category actions
  // Never an empty list: create/update refuse one up front (#423).
  if (args.assignCategories) {
    const categories = parseCommaSeparated(String(args.assignCategories));
    if (categories.length > 0) actions.assignCategories = categories;
  }

  return {
    actions,
    warnings,
    folderErrors,
    failedFolderParams,
    idOnlyParams,
    blankPartParams,
    folderNames,
  };
}

/** Rule actions that send matching mail to other people. */
const RECIPIENT_ACTIONS = ['forwardTo', 'redirectTo'];

/**
 * Refuse a rule whose forwardTo/redirectTo includes an address that
 * OUTLOOK_ALLOWED_RECIPIENTS blocks. The whole rule (or update) is refused,
 * never saved with the blocked forwarding dropped, and a dry run reports the
 * refusal too. Needs no Graph call, so it runs before sign-in. (#273)
 * @param {object} args - Tool arguments
 * @param {{operation?: 'create'|'update', dryRun?: boolean}} [options]
 * @returns {object|null} - toolError naming the blocked addresses, or null
 */
function checkRuleRecipients(args, { operation = 'create', dryRun } = {}) {
  const blocked = [];
  for (const param of RECIPIENT_ACTIONS) {
    const addresses = formatRecipientObjects(args[param])
      .filter((recipient) => checkRecipientAllowlist([recipient]))
      .map((recipient) => recipient.emailAddress.address);
    if (addresses.length > 0) {
      blocked.push(`${param}: ${addresses.join(', ')}`);
    }
  }
  if (blocked.length === 0) return null;

  const subject = operation === 'update' ? 'Rule update' : 'Rule';
  const lead = dryRun
    ? `DRY RUN — ${subject.toLowerCase()} would be refused`
    : `${subject} refused`;
  const outcome = operation === 'update' ? 'changed' : 'created';
  return toolError(
    `${lead}: OUTLOOK_ALLOWED_RECIPIENTS does not allow ${blocked.join('; ')}. Nothing was ${outcome}; a rule is refused whole rather than saved without the blocked forwarding.`,
    {
      nextStep:
        'Remove the blocked addresses from forwardTo/redirectTo and retry, or ask the user to add them to OUTLOOK_ALLOWED_RECIPIENTS in the server configuration and restart the server.',
    }
  );
}

/**
 * Build a Graph API exceptions object from except* prefixed parameters.
 * @param {object} args - Tool arguments
 * `dropped` names each except* parameter given with no usable value (#423).
 * @returns {{ exceptions: object, warnings: string[], dropped: string[] }}
 */
function buildExceptions(args) {
  const exceptions = {};
  const warnings = [];
  const dropped = [];

  setAddressList(
    exceptions,
    'fromAddresses',
    args.exceptFromAddresses,
    'exceptFromAddresses',
    dropped
  );
  setTextList(
    exceptions,
    'subjectContains',
    args.exceptSubjectContains,
    'exceptSubjectContains',
    dropped
  );
  setTextList(
    exceptions,
    'senderContains',
    args.exceptSenderContains,
    'exceptSenderContains',
    dropped
  );
  setTextList(
    exceptions,
    'bodyContains',
    args.exceptBodyContains,
    'exceptBodyContains',
    dropped
  );
  if (args.exceptHasAttachments === true) {
    exceptions.hasAttachments = true;
  }

  return { exceptions, warnings, dropped };
}

/**
 * Check if any condition was provided in the args.
 * @param {object} args - Tool arguments
 * @returns {boolean}
 */
function hasAnyCondition(args) {
  return Boolean(
    args.fromAddresses ||
    args.containsSubject ||
    args.hasAttachments === true ||
    args.bodyContains ||
    args.bodyOrSubjectContains ||
    args.senderContains ||
    args.recipientContains ||
    args.sentToAddresses ||
    args.importance ||
    args.sensitivity ||
    args.sentToMe === true ||
    args.sentOnlyToMe === true ||
    args.sentCcMe === true ||
    args.isAutomaticReply === true
  );
}

/**
 * Check if any action was provided in the args.
 * @param {object} args - Tool arguments
 * @returns {boolean}
 */
function hasAnyAction(args) {
  return Boolean(
    args.moveToFolder ||
    args.copyToFolder ||
    args.markAsRead === true ||
    args.markImportance ||
    args.forwardTo ||
    args.redirectTo ||
    args.assignCategories ||
    args.stopProcessingRules === true ||
    args.deleteMessage === true
  );
}

/**
 * The next step when a rule's folder action didn't resolve and nothing was
 * saved (#416), naming only the folder parameters that failed (N4).
 * @param {string[]} params - e.g. ['moveToFolder']
 * @param {string[]} [idOnly] - Those of them that need an ID (#539)
 * @param {string[]} [blankPart] - Those with a slash or space too many
 * @returns {string}
 */
function ruleFolderNextStep(params, idOnly = [], blankPart = []) {
  const names = (list) => list.map((p) => `\`${p}\``).join(' and ');
  const others = params.filter(
    (p) => !idOnly.includes(p) && !blankPart.includes(p)
  );
  const steps = ['Nothing was saved.'];
  if (others.length > 1) {
    steps.push(
      `Run \`folders\` action=list to find the folders, then retry with their paths (e.g. "Parent/Child") or IDs in ${names(others)}.`
    );
  } else if (others.length > 0) {
    steps.push(
      `Run \`folders\` action=list to find the folder, then retry with its path (e.g. "Parent/Child") or ID in ${names(others)}.`
    );
  }
  if (idOnly.length > 0) {
    steps.push(
      `Ask which folder is meant if it isn't clear, then give its ID in ${names(idOnly)}, not its path.`
    );
  }
  if (blankPart.length > 0) {
    steps.push(
      `Give the path without the extra slash or space (e.g. "Parent/Child"), or, if the folder's name really has it, its ID in ${names(blankPart)}.`
    );
  }
  return steps.join(' ');
}

module.exports = {
  ruleFolderNextStep,
  VALID_IMPORTANCE,
  VALID_SENSITIVITY,
  parseCommaSeparated,
  formatRecipientObjects,
  buildConditions,
  buildActions,
  buildExceptions,
  checkRuleRecipients,
  checkRuleValues,
  hasAnyCondition,
  hasAnyAction,
};
