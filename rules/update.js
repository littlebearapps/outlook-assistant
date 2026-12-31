/**
 * Update rule functionality
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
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
  removedLines,
  ruleAfterWrite,
  warningLines,
} = require('./format');
const { getInboxRules, ruleCheck } = require('./list');
const { LIST_RULES_STEP, findRule, duplicateNameWarning } = require('./lookup');
const { refuseRemovals } = require('./removals');
const {
  alreadySo,
  alreadyText,
  nothingToSend,
  refuseStoredForwarding,
} = require('./stored-forwarding');
const {
  buildConditions,
  buildActions,
  buildExceptions,
  checkRuleRecipients,
  checkRuleValues,
  ruleFolderNextStep,
} = require('./rule-builder');
const { toolError } = require('../utils/tool-error');
const { graphFailureError } = require('../utils/graph-failure');

/** Dry-run notes only, left out of a real update's result (#376). */
const CONDITIONS_REPLACED = 'Conditions replaced (not merged).';
const ACTIONS_REPLACED = 'Actions replaced (not merged).';
const EXCEPTIONS_REPLACED = 'Exceptions replaced (not merged).';

/** A 400 on a rule write: Graph refused the rule's shape (#408). */
const RULE_REFUSED_NEXT_STEP =
  'Microsoft Graph refused the rule as sent: check each condition and action value (addresses, folder, categories), preview it with dryRun: true, then retry.';
const {
  sequenceRefusal,
  readBackRules,
  pickStoredSequence,
  renumberNote,
  describeSequence,
  describeUnlistedSequence,
  DRY_RUN_SEQUENCE_NOTE,
} = require('./sequence');

/**
 * Update rule handler — modify an existing rule by name or ID.
 * Conditions, actions, and exceptions use replace semantics (not merge).
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleUpdateRule(args) {
  const { ruleName, ruleId, name, isEnabled, sequence, dryRun } = args;

  if (!ruleName && !ruleId) {
    return toolError(
      'Either ruleName or ruleId is required to identify the rule to update.',
      { nextStep: LIST_RULES_STEP }
    );
  }

  const sequenceError = sequenceRefusal(sequence);
  if (sequenceError) return sequenceError;

  // Refuse the whole update if the allowlist blocks any forwarding (#273)
  const recipientError = checkRuleRecipients(args, {
    operation: 'update',
    dryRun,
  });
  if (recipientError) return recipientError;

  // A condition, exception or action that parsed to nothing refuses the
  // update: each set is replaced whole, so the rule would match more mail
  // or lose its actions (#423).
  const conditionError = checkRuleValues(args, {
    operation: 'update',
    dryRun,
  });
  if (conditionError) return conditionError;

  // A blocked or used-up limit refuses before any Graph read (#376); dry
  // runs still preview.
  if (!dryRun) {
    const limitError = peekRateLimit('manage-rules');
    if (limitError) return limitError;
  }

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    const rules = await getInboxRules(accessToken);
    const found = findRule(rules, { ruleId, ruleName });
    if (found.error) return found.error;
    const currentRule = found.rule;
    const resolvedId = currentRule.id;
    // Both before any folder is looked up, dry runs included. This one first:
    // it says what the other would, which can't be followed on such a rule.
    const forwardingError = refuseStoredForwarding(args, currentRule);
    if (forwardingError) return forwardingError;
    // (#540)
    const removalError = refuseRemovals(args, currentRule);
    if (removalError) return removalError;
    const currentName = quoted(currentRule.displayName);

    // Build PATCH payload — only include fields the user provided
    const patch = {};
    const allWarnings = [];

    if (name) {
      patch.displayName = name;
      const duplicate = duplicateNameWarning(rules, name, resolvedId);
      // Keeping a name it already has isn't news.
      if (duplicate && name !== currentRule.displayName) {
        allWarnings.push(duplicate);
      }
    }
    const already = alreadySo(args, currentRule);
    if (isEnabled !== undefined && !already.includes('isEnabled')) {
      patch.isEnabled = isEnabled;
    }
    if (sequence && !already.includes('sequence')) patch.sequence = sequence;

    // Build conditions if any condition param was provided
    const { conditions, warnings: condWarnings } = buildConditions(args);
    if (Object.keys(conditions).length > 0) {
      patch.conditions = conditions;
      // Shown only in the dry-run preview, so it no longer says to use one
      // (#376); a real update leaves these notes out.
      allWarnings.push(CONDITIONS_REPLACED);
    }
    allWarnings.push(...condWarnings);

    // Build actions if any action param was provided
    const {
      actions,
      warnings: actWarnings,
      folderErrors,
      failedFolderParams,
      idOnlyParams,
      blankPartParams,
      folderNames,
    } = await buildActions(args, accessToken);
    // Any folder that didn't resolve refuses the whole update, dry runs
    // included: actions are replaced whole, so the rule would lose the ones
    // it has (#440). Decided by the folders that failed, never by warning
    // text: a 400 reads "isn't a valid folder ID", not "not found" (P5
    // review).
    if (folderErrors.length > 0) {
      return toolError(folderErrors.join('\n'), {
        nextStep: ruleFolderNextStep(
          failedFolderParams,
          idOnlyParams,
          blankPartParams
        ),
      });
    }
    if (Object.keys(actions).length > 0) {
      patch.actions = actions;
      allWarnings.push(ACTIONS_REPLACED);
    }
    allWarnings.push(...actWarnings);

    // Build exceptions if any except* param was provided
    const { exceptions, warnings: excWarnings } = buildExceptions(args);
    if (Object.keys(exceptions).length > 0) {
      patch.exceptions = exceptions;
      allWarnings.push(EXCEPTIONS_REPLACED);
    }
    allWarnings.push(...excWarnings);

    // Check that something is actually being changed
    if (Object.keys(patch).length === 0) {
      if (already.length === 0) {
        return toolError(`No changes specified for rule ${currentName}.`, {
          nextStep:
            'Provide at least one parameter to update (name, isEnabled, sequence, conditions, actions or exceptions).',
        });
      }
      if (!dryRun) return nothingToSend(currentRule, already);
      allWarnings.push(
        `${alreadyText(currentRule, already)}, so nothing would be sent.`
      );
    }

    // Graph replaces each section sent whole, and keeps the others (measured)
    const updatedRule = { ...currentRule, ...patch };

    // Dry-run: show before/after preview
    if (dryRun) {
      const currentPreview = describeRule(currentRule, folderNames);
      const updatedPreview = describeRule(updatedRule, folderNames);

      let text = `Update preview for ${currentName} (not applied):\n\n`;
      // First, so a long rule can't bury them
      for (const line of [
        ...warningLines(updatedRule, currentRule),
        ...removedLines(currentRule, updatedRule, folderNames),
      ]) {
        text += `${line}\n\n`;
      }
      text += `CURRENT:\n${currentPreview}\n\n`;
      text += `AFTER UPDATE:\n${updatedPreview}`;
      const notes = patch.sequence
        ? [...allWarnings, DRY_RUN_SEQUENCE_NOTE]
        : allWarnings;
      if (notes.length > 0) {
        text += `\n\nWarnings:\n${notes.map((w) => `- ${w}`).join('\n')}`;
      }
      return {
        content: [{ type: 'text', text }],
      };
    }

    // Rate limit only real writes, so a dry run never uses up a slot (#273)
    const rateLimitError = checkRateLimit('manage-rules');
    if (rateLimitError) return rateLimitError;

    // Execute PATCH; Graph returns the updated rule
    uncertainNextStep = ruleCheck('changed');
    const updated = await writeWithSlot('manage-rules', () =>
      callGraphAPI(
        accessToken,
        'PATCH',
        `me/mailFolders/inbox/messageRules/${idSegment(resolvedId)}`,
        patch
      )
    );

    // Report what Exchange stored, read back from the rule list, never the
    // number we asked for (#372). Only when the sequence was changed.
    // The same listing names any other rule Exchange renumbered (#410).
    // Without it, one note covers both the number and the other rules.
    let sequenceReport = null;
    let confirmed = true;
    if (patch.sequence) {
      const after = await readBackRules(accessToken);
      const stored = pickStoredSequence(after, resolvedId, updated);
      confirmed = stored.source === 'listing';
      sequenceReport = after
        ? describeSequence(stored, patch.sequence)
        : describeUnlistedSequence(stored, patch.sequence);
      if (confirmed) {
        sequenceReport.note += `\n\n${renumberNote(rules, after, resolvedId)}`;
      }
    }

    const changedFields = Object.keys(patch)
      .map((k) => {
        if (k === 'displayName') {
          return `name: ${currentName} → ${quoted(patch.displayName)}`;
        }
        if (k === 'isEnabled') {
          // Show explicit before/after to remove the F-45 ambiguity:
          // previously rendered as bare "enabled"/"disabled" with no
          // indication of direction, so callers couldn't tell whether
          // the rule was enabled or whether the action just succeeded.
          return `isEnabled: ${currentRule.isEnabled} → ${patch.isEnabled}`;
        }
        if (k === 'sequence') {
          return sequenceReport.number
            ? `sequence: ${currentRule.sequence} → ${sequenceReport.number}`
            : `sequence: ${currentRule.sequence} → not confirmed (requested ${patch.sequence})`;
        }
        if (k === 'conditions') return 'conditions updated';
        if (k === 'actions') return 'actions updated';
        if (k === 'exceptions') return 'exceptions updated';
        return k;
      })
      .join(', ');

    let text = `Successfully updated rule ${currentName}: ${changedFields}.`;
    if (sequenceReport) text += sequenceReport.note;
    const written = ruleAfterWrite(updated, updatedRule);
    for (const line of removedLines(currentRule, written.rule, folderNames)) {
      text += `\n\n${line}`;
    }
    text += `\n\n${describeWritten(written, folderNames)}`;
    // Filter out the replace/merge info warnings from the response since the update is done
    const relevantWarnings = allWarnings.filter(
      (w) =>
        w !== CONDITIONS_REPLACED &&
        w !== ACTIONS_REPLACED &&
        w !== EXCEPTIONS_REPLACED
    );
    if (relevantWarnings.length > 0) {
      text += `\n\nNotes:\n${relevantWarnings.map((w) => `- ${w}`).join('\n')}`;
    }

    return {
      content: [{ type: 'text', text }],
      ...(!confirmed && { _meta: { confirmed } }),
    };
  } catch (error) {
    // Status and code only: a 400 body is not echoed (#408).
    return graphFailureError(error, 'Error updating rule', {
      refused: 'rule update',
      safeToRepeat: true,
      uncertainNextStep,
      byStatus: { 400: RULE_REFUSED_NEXT_STEP },
    });
  }
}

module.exports = handleUpdateRule;
