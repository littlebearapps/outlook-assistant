/**
 * Move emails functionality
 */
const { callGraphAPIBatch } = require('../utils/graph-api');
const config = require('../config');
const {
  codeSpan,
  inlineText,
  itemText,
} = require('../utils/response-formatter');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { resolveFolder } = require('./resolve');
const { buildWriteMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const { toolError, nextStepText } = require('../utils/tool-error');
const {
  graphFailureError,
  isOwnError,
  usableId,
  failureReason,
  batchNextSteps,
  failedItem,
  failureLines,
  batchFailureError,
} = require('../utils/graph-failure');
const { log, redact } = require('../utils/logger');

const EMAIL_IDS_NEXT_STEP =
  'Take message IDs from `search-emails` and pass them in `emailIds`, separated by commas.';

/** A failed move, as `failureLines` takes it. */
const emailFailure = ({ id, position, cause, unconfirmed }) =>
  failedItem('Email', position, id, cause, unconfirmed);

/**
 * Move emails handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleMoveEmails(args) {
  const emailIds = args.emailIds || '';
  const targetFolder = args.targetFolder || '';
  const targetFolderId = args.targetFolderId || '';
  const sourceFolder = args.sourceFolder || '';
  const sharedMailbox = namedMailbox(args);

  if (!emailIds) {
    return toolError('Email IDs are required.', {
      nextStep: EMAIL_IDS_NEXT_STEP,
    });
  }

  if (!targetFolder && !targetFolderId) {
    return toolError('Target folder is required.', {
      nextStep:
        'Pass `targetFolder` (name or "Parent/Child" path) or `targetFolderId`.',
    });
  }

  try {
    // Before sign-in and the folder lookup, so a refused change sends nothing.
    const prefix = buildWriteMailboxPrefix(sharedMailbox);
    const accessToken = await ensureAuthenticated();

    // Parse email IDs
    const ids = emailIds
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id);

    if (ids.length === 0) {
      return toolError('No valid email IDs provided.', {
        nextStep: EMAIL_IDS_NEXT_STEP,
      });
    }

    // Move emails
    const result = await moveEmailsToFolder(
      accessToken,
      prefix,
      ids,
      { name: targetFolder, id: targetFolderId, mailbox: sharedMailbox },
      sourceFolder
    );

    // The target folder didn't resolve: nothing was moved (#416).
    if (!result.results) {
      return toolError(result.message, { nextStep: result.nextStep });
    }
    const { successful, failed } = result.results;
    const failureOptions = {
      sharedMailbox,
      refused: 'move',
      // A lost answer to a batch leaves up to 20 moves unknown, and a moved
      // email has a new ID, so repeating the call isn't the next step (#245).
      uncertainNextStep:
        'An email whose move got no clear answer may have been moved all the same, which changes its ID: look in the target folder with `search-emails` first, and move only those still in the old folder.',
    };
    // Every email failed: an error with the failures' next step (#420).
    if (successful.length === 0 && failed.length > 0) {
      return {
        ...batchFailureError(
          ids.length === 1
            ? "Couldn't move the email"
            : `Couldn't move any of the ${ids.length} emails`,
          failed.map(emailFailure),
          failureOptions
        ),
        _meta: {
          moved: [],
          failed: failed.map(({ cause: _c, position: _p, ...f }) => f),
        },
      };
    }
    const step =
      failed.length > 0
        ? nextStepText(
            batchNextSteps(
              failed.map((f) => f.cause),
              failureOptions
            )
          )
        : '';

    return {
      content: [
        {
          type: 'text',
          text: step ? `${result.message}\n\n${step}` : result.message,
        },
      ],
      _meta: {
        // Graph assigns a NEW message ID on move (unless immutable IDs are
        // enabled) — surface the mapping so callers can keep addressing them.
        moved: successful,
        failed: failed.map(({ cause: _c, position: _p, ...f }) => f),
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error moving emails', {
      sharedMailbox,
      refused: 'move',
    });
  }
}

/**
 * Move emails to a folder
 * @param {string} accessToken - Access token
 * @param {string} prefix - `me` or `users/{mailbox}`, from buildWriteMailboxPrefix
 * @param {Array<string>} emailIds - Array of email IDs to move
 * @param {{name?: string, id?: string, mailbox?: string|null}} targetSpec - Target folder name/path or ID, plus optional shared mailbox
 * @param {string} sourceFolderName - Name of the source folder (optional)
 * @returns {Promise<object>} - Result object with status and message
 */
async function moveEmailsToFolder(
  accessToken,
  prefix,
  emailIds,
  targetSpec,
  _sourceFolderName
) {
  try {
    // Resolve the target folder (supports "Parent/Child" paths, aliases, and
    // explicit IDs — nested folders are now addressable). (#216)
    let target;
    try {
      // Its steps name this action's parameters (#416, live F5).
      target = await resolveFolder(accessToken, {
        ...targetSpec,
        forChange: true,
        params: { path: 'targetFolder', id: 'targetFolderId' },
      });
    } catch (resolveError) {
      // A Graph failure goes to the handler, reported by status (#408).
      if (!isOwnError(resolveError)) throw resolveError;
      return {
        success: false,
        message: resolveError.message,
        nextStep: resolveError.nextStep,
      };
    }
    const targetFolderId = target.id;
    const targetLabel = target.path;

    // Track successful and failed moves
    const results = {
      successful: [],
      failed: [],
    };

    const answers = await callGraphAPIBatch(
      accessToken,
      emailIds.map((emailId) => ({
        method: 'POST',
        path: `${prefix}/messages/${idSegment(emailId)}/move`,
        body: { destinationId: targetFolderId },
      }))
    );

    for (const [index, answer] of answers.entries()) {
      const { value: moved, error, unconfirmed } = answer;
      const emailId = emailIds[index];
      if (!error) {
        // The answer carries the moved message, whose id changes unless
        // immutable IDs are enabled — keep it, the old id is dead afterwards.
        results.successful.push({
          oldId: emailId,
          newId: usableId(moved) || (config.USE_IMMUTABLE_IDS ? emailId : null),
        });
      } else {
        log.debug(`Error moving email ${emailId}: ${redact(error?.message)}`);
        // Status and code only, never the Graph body (#408).
        results.failed.push({
          id: emailId,
          // Its place in `emailIds`, for the "Email N" lines (P6).
          position: index + 1,
          error: failureReason(error),
          ...(unconfirmed && { unconfirmed }),
          cause: error,
        });
      }
    }

    // Generate result message
    let message = '';

    if (results.successful.length > 0) {
      message += `Successfully moved ${results.successful.length} email(s) to "${inlineText(targetLabel)}".`;
      // Small batches: show the id mapping inline so the caller can address
      // the moved messages without a re-search.
      const known = results.successful.filter(({ newId }) => newId);
      if (known.length && results.successful.length <= 5) {
        message += '\n\nNew message IDs (old -> new):';
        for (const { oldId, newId } of known) {
          message += `\n- ${itemText(oldId)} -> ${inlineText(newId)}`;
        }
      }
      const unknown = results.successful.filter(({ newId }) => !newId);
      if (unknown.length) {
        const ids = unknown.map(({ oldId }) => codeSpan(oldId)).join(', ');
        message += `\n\nNew ID unknown for ${ids}. Use \`search-emails\` in the target folder to find the moved mail.`;
      }
    }

    if (results.failed.length > 0) {
      if (message) message += '\n\n';
      message += `Failed to move ${results.failed.length} email(s). Errors:\n`;
      message += failureLines(results.failed.map(emailFailure)).join('\n');
    }

    return {
      success: results.successful.length > 0,
      message,
      results,
    };
  } catch (error) {
    log.debug(`Error in moveEmailsToFolder: ${error.message}`);
    throw error;
  }
}

module.exports = handleMoveEmails;
