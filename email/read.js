/**
 * Read email functionality
 *
 * Token-efficient implementation with outputVerbosity support and Markdown formatting.
 */
const _config = require('../config'); // Reserved for future use
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const {
  formatEmailContent,
  VERBOSITY,
  DEFAULT_LIMITS,
} = require('../utils/response-formatter');
const { getEmailFields } = require('../utils/field-presets');
const { buildMailboxPrefix } = require('../utils/mailbox');
const { toolError } = require('../utils/tool-error');
const {
  failureDetails,
  failureLabel,
  accessError,
  graphFailureError,
  isUnknownMailbox,
  RETRY_NEXT_STEP,
  FRESH_MESSAGE_ID_NEXT_STEP: FRESH_ID_NEXT_STEP,
} = require('../utils/graph-failure');
const { log, redact } = require('../utils/logger');

function messageNotFoundError() {
  return toolError(
    'That message was not found; it may have been moved or deleted.',
    { nextStep: FRESH_ID_NEXT_STEP }
  );
}

function invalidMessageIdError() {
  return toolError('That message ID is invalid.', {
    nextStep: FRESH_ID_NEXT_STEP,
  });
}

/**
 * Any other failure, by HTTP status and Graph code only (#408): see
 * `graphFailureError`. A 400 or the client's own refusal (a bad ID, sent
 * nowhere) points at a fresh ID; everything else at a retry.
 * @param {unknown} error - The failure
 * @param {string|null} sharedMailbox - The shared mailbox read, if any
 * @returns {object} The tool error
 */
function readFailedError(error, sharedMailbox) {
  return graphFailureError(error, 'Failed to read email', {
    sharedMailbox,
    nextStep: RETRY_NEXT_STEP,
    byStatus: { 400: FRESH_ID_NEXT_STEP },
  });
}

/**
 * Get field preset based on verbosity and options
 * @param {string} verbosity - Verbosity level
 * @param {boolean} includeHeaders - Whether headers are requested
 * @returns {string} - Field preset name
 */
function getReadFieldPreset(verbosity, includeHeaders) {
  if (includeHeaders) {
    return 'forensic'; // Includes internetMessageHeaders
  }
  switch (verbosity) {
    case VERBOSITY.MINIMAL:
      return 'read-minimal'; // Includes bodyPreview + toRecipients
    case VERBOSITY.FULL:
      return 'read'; // Full read fields
    case VERBOSITY.STANDARD:
    default:
      return 'read'; // Standard uses full read fields
  }
}

/**
 * Read email handler
 * @param {object} args - Tool arguments
 * @param {string} args.id - Email ID (required)
 * @param {string} [args.outputVerbosity] - minimal, standard, or full (default: standard)
 * @param {boolean} [args.includeHeaders] - Include email headers for legal/forensic use
 * @returns {object} - MCP response with Markdown formatted content
 */
async function handleReadEmail(args) {
  const emailId = args.id;
  const verbosity = args.outputVerbosity || VERBOSITY.STANDARD;
  const includeHeaders = args.includeHeaders || false;
  // Message IDs are mailbox-scoped: an ID issued by a shared/delegated mailbox
  // is not resolvable under /me. Route to /users/{mailbox} when supplied.
  const sharedMailbox = args.sharedMailbox || args.email || null;
  const prefix = buildMailboxPrefix(sharedMailbox);

  if (!emailId) {
    return toolError('Email ID is required.');
  }

  try {
    // Get access token
    const accessToken = await ensureAuthenticated();

    // Select fields based on verbosity and options
    const fieldPreset = getReadFieldPreset(verbosity, includeHeaders);
    const selectFields = getEmailFields(fieldPreset);

    // Make API call to get email details
    const endpoint = `${prefix}/messages/${idSegment(emailId)}`;
    const queryParams = {
      $select: selectFields,
    };

    try {
      const email = await callGraphAPI(
        accessToken,
        'GET',
        endpoint,
        null,
        queryParams
      );

      if (!email) {
        return messageNotFoundError();
      }

      // Format using shared formatter (returns Markdown)
      const formattedOutput = formatEmailContent(email, verbosity, {
        includeHeaders: includeHeaders,
        includeAllHeaders: false, // Only important headers by default
        sharedMailbox,
        maxFullBodyChars: DEFAULT_LIMITS.maxFullBodyChars,
      });

      return {
        content: [
          {
            type: 'text',
            text: formattedOutput,
          },
        ],
        _meta: {
          emailId: email.id,
          conversationId: email.conversationId,
          internetMessageId: email.internetMessageId,
          verbosity: verbosity,
        },
      };
    } catch (error) {
      const { status, code, message } = failureDetails(error);
      log.debug(
        `Error reading email (${failureLabel(error)}): ${redact(message || error)}`
      );

      const denied = accessError(error, sharedMailbox, 'read');
      if (denied) return denied;

      // Improved error handling with more specific messages
      if (message.includes("doesn't belong to the targeted mailbox")) {
        return toolError(
          `The email ID seems invalid or doesn't belong to your mailbox. Please try with a different email ID.`,
          { nextStep: FRESH_ID_NEXT_STEP }
        );
      } else if (status === 400 && code === 'ErrorInvalidIdMalformed') {
        return invalidMessageIdError();
      } else if (status === 404 && !isUnknownMailbox(error, sharedMailbox)) {
        // The status comes from the Graph client's error, never from other
        // text in the message (#341).
        return messageNotFoundError();
      } else {
        return readFailedError(error, sharedMailbox);
      }
    }
  } catch (error) {
    return readFailedError(error, sharedMailbox);
  }
}

module.exports = handleReadEmail;
