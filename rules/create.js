/**
 * Create rule functionality
 */
const { callGraphAPI } = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const {
  checkRateLimit,
  peekRateLimit,
  writeWithSlot,
} = require('../utils/safety');
const {
  describeRule,
  describeWritten,
  quoted,
  ruleAfterWrite,
  warningLines,
} = require('./format');
const { ruleCheck } = require('./list');
const { duplicateNameWarning } = require('./lookup');
const {
  buildConditions,
  buildActions,
  buildExceptions,
  checkRuleRecipients,
  checkRuleValues,
  ruleFolderNextStep,
  hasAnyCondition,
  hasAnyAction,
} = require('./rule-builder');
const { toolError } = require('../utils/tool-error');
const { graphFailureError, missingIdError } = require('../utils/graph-failure');

/** A 400 on a rule write: Graph refused the rule's shape (#408). */
const RULE_REFUSED_NEXT_STEP =
  'Microsoft Graph refused the rule as sent: check each condition and action value (addresses, folder, categories), preview it with dryRun: true, then retry.';
const {
  sequenceRefusal,
  readBackRules,
  pickStoredSequence,
  describeSequence,
  DRY_RUN_SEQUENCE_NOTE,
} = require('./sequence');

/**
 * Create rule handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleCreateRule(args) {
  const { name, isEnabled = true, sequence, dryRun } = args;

  const sequenceError = sequenceRefusal(sequence);
  if (sequenceError) return sequenceError;

  if (!name) {
    return toolError('Rule name is required.', {
      nextStep: 'Pass the new rule name as `name`.',
    });
  }

  if (!hasAnyCondition(args)) {
    return toolError(
      'At least one condition is required. Available conditions: fromAddresses, containsSubject, bodyContains, bodyOrSubjectContains, senderContains, recipientContains, sentToAddresses, hasAttachments, importance, sensitivity, sentToMe, sentOnlyToMe, sentCcMe, isAutomaticReply.',
      {
        nextStep:
          'Specify which messages the rule should match, for example with containsSubject.',
      }
    );
  }

  // A condition, exception or action that parsed to nothing refuses the
  // rule, dry runs included: it would be saved matching more mail (or all
  // of it), or not doing what was asked (#423).
  const conditionError = checkRuleValues(args, { dryRun });
  if (conditionError) return conditionError;

  if (!hasAnyAction(args)) {
    return toolError(
      'At least one action is required. Available actions: moveToFolder, copyToFolder, markAsRead, markImportance, forwardTo, redirectTo, assignCategories, stopProcessingRules, deleteMessage.',
      {
        nextStep:
          'Specify what the rule should do with matching messages, for example with moveToFolder.',
      }
    );
  }

  // Refuse the whole rule if the allowlist blocks any forwarding (#273)
  const recipientError = checkRuleRecipients(args, { dryRun });
  if (recipientError) return recipientError;

  // A blocked or used-up limit refuses before any Graph read (#376); dry
  // runs still preview.
  if (!dryRun) {
    const limitError = peekRateLimit('manage-rules');
    if (limitError) return limitError;
  }

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    // Build rule components
    const { conditions, warnings: condWarnings } = buildConditions(args);
    // Last line of defence, before any Graph request: never send a rule
    // with no conditions (#423). checkRuleValues refuses every known case.
    if (Object.keys(conditions).length === 0) {
      return toolError(
        `${dryRun ? 'DRY RUN — rule would be refused' : 'Rule refused'}: it has no conditions, so it would apply to every incoming message. Nothing was created.`,
        {
          nextStep: 'Add at least one condition with a real value, then retry.',
        }
      );
    }
    const {
      actions,
      warnings: actWarnings,
      folderErrors,
      failedFolderParams,
      idOnlyParams,
      blankPartParams,
      folderNames,
    } = await buildActions(args, accessToken);
    const { exceptions, warnings: excWarnings } = buildExceptions(args);

    const allWarnings = [...condWarnings, ...actWarnings, ...excWarnings];

    // Any folder that didn't resolve refuses the whole rule, dry runs
    // included, whatever other actions it has (#440). Decided by the folders
    // that failed, never by warning text: a 400 reads "isn't a valid folder
    // ID", not "not found" (P5 review).
    if (folderErrors.length > 0) {
      return toolError(folderErrors.join('\n'), {
        nextStep: ruleFolderNextStep(
          failedFolderParams,
          idOnlyParams,
          blankPartParams
        ),
      });
    }

    // The rules there now: for an automatic sequence, and for a dry run's
    // name check (#441). A real create checks the name in the list it reads
    // back afterwards, so it makes no extra request.
    const existingRules =
      !sequence || dryRun ? await readBackRules(accessToken) : null;

    // Determine sequence
    let ruleSequence = sequence;
    if (!ruleSequence) {
      const highestSequence = Math.max(
        0,
        ...(existingRules || []).map((r) => r.sequence || 0)
      );
      ruleSequence = Math.max(highestSequence + 1, 100);
    }

    // Build the rule object
    const rule = {
      displayName: name,
      isEnabled: isEnabled === true,
      sequence: ruleSequence,
      conditions,
      actions,
    };

    // Add exceptions if any were specified
    if (Object.keys(exceptions).length > 0) {
      rule.exceptions = exceptions;
    }

    // Dry-run: preview without creating
    if (dryRun) {
      const warned = warningLines(rule).map((line) => `${line}\n\n`);
      const preview = describeRule(rule, folderNames);
      let text = `Rule preview (not created):\n\n${warned.join('')}${preview}`;
      const notes = [
        ...allWarnings,
        duplicateNameWarning(existingRules, name),
        DRY_RUN_SEQUENCE_NOTE,
      ].filter(Boolean);
      text += `\n\nWarnings:\n${notes.map((w) => `- ${w}`).join('\n')}`;
      return {
        content: [{ type: 'text', text }],
      };
    }

    // Rate limit only real writes, so a dry run never uses up a slot (#273)
    const rateLimitError = checkRateLimit('manage-rules');
    if (rateLimitError) return rateLimitError;

    // Create the rule
    uncertainNextStep = ruleCheck('created');
    const response = await writeWithSlot('manage-rules', () =>
      callGraphAPI(
        accessToken,
        'POST',
        'me/mailFolders/inbox/messageRules',
        rule
      )
    );

    const missing = missingIdError(response, 'a rule', uncertainNextStep);
    if (missing) return missing;

    // F-43: include the rule ID. update/reorder/delete accept ruleName,
    // but refuse one that several rules share (#441).
    // Report what Exchange stored, read back from the rule list, never
    // the number we asked for (#372). An automatic number isn't quoted.
    const after = await readBackRules(accessToken);
    const stored = pickStoredSequence(after, response.id, response);
    const { number, note } = describeSequence(
      stored,
      sequence ? ruleSequence : undefined
    );
    const created = number
      ? `Successfully created rule ${quoted(name)} with sequence ${number}.${note}`
      : `Successfully created rule ${quoted(name)}.${note}`;
    const written = ruleAfterWrite(response, rule);
    let text = `${created}\n\n**ID**: ${response.id}`;
    text += `\n\n${describeWritten(written, folderNames)}`;
    const duplicate = duplicateNameWarning(
      after || existingRules,
      name,
      response.id
    );
    if (duplicate) allWarnings.push(duplicate);
    if (allWarnings.length > 0) {
      text += `\n\nNotes:\n${allWarnings.map((w) => `- ${w}`).join('\n')}`;
    }
    if (!sequence) {
      text +=
        "\n\nTip: You can specify a 'sequence' parameter when creating rules to control their execution order. Lower sequence numbers run first.";
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        ruleId: response.id,
        ...(stored.source !== 'listing' && { confirmed: false }),
      },
    };
  } catch (error) {
    // Status and code only: a 400 body is not echoed (#408).
    return graphFailureError(error, 'Error creating rule', {
      refused: 'rule creation',
      uncertainNextStep,
      byStatus: { 400: RULE_REFUSED_NEXT_STEP },
    });
  }
}

module.exports = handleCreateRule;
