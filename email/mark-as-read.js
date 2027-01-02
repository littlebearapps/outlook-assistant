/**
 * Mark email as read functionality
 */
const _config = require('../config'); // Reserved for future use
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { buildWriteMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const { toolError } = require('../utils/tool-error');
const {
  graphFailureError,
  nothingWritten,
  isGraphFailure,
  FRESH_MESSAGE_ID_NEXT_STEP,
} = require('../utils/graph-failure');

/** Any failure other than a foreign-mailbox ID, by status and code (#408). */
function markFailedError(error, args, isRead, attempted = false) {
  return graphFailureError(
    error,
    `Failed to mark email as ${isRead ? 'read' : 'unread'}`,
    {
      sharedMailbox: namedMailbox(args),
      refused: 'update',
      safeToRepeat: true,
      uncertainNextStep: attempted
        ? 'The read status may have been changed. Check it with `search-emails` using outputVerbosity=full in the same mailbox before trying again.'
        : undefined,
      byStatus: {
        400: FRESH_MESSAGE_ID_NEXT_STEP,
        404: FRESH_MESSAGE_ID_NEXT_STEP,
      },
    }
  );
}

/**
 * Mark email as read handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleMarkAsRead(args) {
  const emailId = args.id;
  const isRead = args.isRead !== undefined ? args.isRead : true; // Default to true
  const prefix = buildWriteMailboxPrefix(namedMailbox(args));

  if (!emailId) {
    // #376: `ids` is a batch parameter for the flag actions only.
    const nextStep =
      'Pass `id` with one message ID, once per message. `ids` (several messages) works only with flag, unflag and complete.';
    if (args.ids !== undefined) {
      const action = isRead ? 'mark-read' : 'mark-unread';
      return toolError(`${action} takes one message \`id\`, not \`ids\`.`, {
        nextStep,
      });
    }
    return toolError('Email ID is required.', { nextStep });
  }

  try {
    // Get access token
    const accessToken = await ensureAuthenticated();

    // Make API call to update email read status
    const endpoint = `${prefix}/messages/${idSegment(emailId)}`;
    const updateData = {
      isRead: isRead,
    };

    try {
      const _result = await callGraphAPI(
        accessToken,
        'PATCH',
        endpoint,
        updateData
      );

      const status = isRead ? 'read' : 'unread';

      return {
        content: [
          {
            type: 'text',
            text: `Email successfully marked as ${status}.`,
          },
        ],
      };
    } catch (error) {
      if (
        (!isGraphFailure(error) || nothingWritten(error)) &&
        String(error?.message).includes(
          "doesn't belong to the targeted mailbox"
        )
      ) {
        return toolError(
          `The email ID seems invalid or doesn't belong to your mailbox. Please try with a different email ID.`,
          { nextStep: FRESH_MESSAGE_ID_NEXT_STEP }
        );
      }
      // 401/403 by status (#408), never by matching text in the message.
      return markFailedError(error, args, isRead, true);
    }
  } catch (error) {
    return markFailedError(error, args, isRead);
  }
}

module.exports = handleMarkAsRead;
