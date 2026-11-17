/**
 * Read email functionality
 *
 * Token-efficient implementation with outputVerbosity support and Markdown formatting.
 */
const _config = require('../config'); // Reserved for future use
const { callGraphAPI } = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const {
  formatEmailContent,
  VERBOSITY,
  DEFAULT_LIMITS,
} = require('../utils/response-formatter');
const { getEmailFields } = require('../utils/field-presets');
const { buildMailboxPrefix } = require('../utils/mailbox');
const { toolError, authRequiredError } = require('../utils/tool-error');
const {
  failureDetails,
  failureLabel,
  localRefusal,
  accessError,
} = require('../utils/graph-failure');
const { log, redact } = require('../utils/logger');

const FRESH_ID_NEXT_STEP =
  'Use `search-emails` to find a current message ID, then retry. If the message belongs to a shared mailbox, pass the same `sharedMailbox`.';

const RETRY_NEXT_STEP =
  'This is often temporary (throttling, a timeout or a Microsoft Graph outage): wait a minute, then retry. If it keeps failing, run `auth` with action=about to check the account.';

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
 * Any other failure, by HTTP status and Graph code only (#408). The Graph
 * client's message carries the response body, which must never reach the
 * model; the detail goes to the debug log, redacted. Only the client's own
 * refusals (a bad ID, sent nowhere) are shown as they are.
 * @param {unknown} error - The failure
 * @returns {object} The tool error
 */
function readFailedError(error) {
  const refusal = localRefusal(error);
  if (refusal) {
    return toolError(`Failed to read email: ${refusal}`, {
      nextStep: FRESH_ID_NEXT_STEP,
    });
  }
  const { status, code } = failureDetails(error);
  const label = status || code ? ` (${failureLabel(error)})` : '';
  return toolError(`Failed to read email${label}.`, {
    nextStep: status === 400 ? FRESH_ID_NEXT_STEP : RETRY_NEXT_STEP,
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
    const endpoint = `${prefix}/messages/${emailId}`;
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
      } else if (status === 404) {
        // The status comes from the Graph client's error, never from other
        // text in the message (#341).
        return messageNotFoundError();
      } else {
        return readFailedError(error);
      }
    }
  } catch (error) {
    if (error?.message === 'Authentication required') {
      return authRequiredError();
    }

    log.debug(`Error accessing email: ${redact(error?.message || error)}`);
    return readFailedError(error);
  }
}

module.exports = handleReadEmail;
