/**
 * Email headers functionality
 *
 * Retrieves email headers for forensics, spam analysis, delivery troubleshooting,
 * and threading reconstruction.
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { buildMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const { toolError } = require('../utils/tool-error');
const {
  codeSpan,
  formatDate,
  headerKey,
  headerLine,
  jsonText,
  inlineText,
  shortAddress,
} = require('../utils/response-formatter');
const {
  graphFailureError,
  FRESH_MESSAGE_ID_NEXT_STEP,
} = require('../utils/graph-failure');

/**
 * Important headers to highlight (in order of relevance)
 */
const IMPORTANT_HEADERS = [
  // Threading headers
  'Message-ID',
  'In-Reply-To',
  'References',
  // Authentication headers
  'Authentication-Results',
  'DKIM-Signature',
  'ARC-Authentication-Results',
  // Delivery chain
  'Received',
  'Received-SPF',
  // Spam/filtering
  'X-MS-Exchange-Organization-SCL',
  'X-MS-Exchange-Organization-AuthSource',
  'X-Forefront-Antispam-Report',
  'X-Microsoft-Antispam',
  // Content
  'Content-Type',
  'MIME-Version',
  // Custom headers
  'X-Mailer',
  'X-Originating-IP',
  'X-Priority',
];
const importantNames = new Set(IMPORTANT_HEADERS.map(headerKey));

function isImportant(header) {
  return importantNames.has(headerKey(header.name));
}

/**
 * Format headers as Markdown
 * @param {Array} headers - Array of {name, value} header objects
 * @param {object} options - Formatting options
 * @returns {string} - Markdown formatted headers
 */
function formatHeaders(headers, options = {}) {
  const { groupByType = false, includeAll = true } = options;

  if (!headers || headers.length === 0) {
    return '*No headers available*';
  }

  const output = [];

  if (groupByType) {
    // Group headers by category
    const groups = {
      Threading: [],
      Authentication: [],
      Delivery: [],
      'Spam/Security': [],
      Content: [],
      Other: [],
    };

    headers.forEach((h) => {
      const name = headerKey(h.name);
      if (['message-id', 'in-reply-to', 'references'].includes(name)) {
        groups.Threading.push(h);
      } else if (
        [
          'authentication-results',
          'dkim-signature',
          'arc-authentication-results',
          'received-spf',
        ].includes(name)
      ) {
        groups.Authentication.push(h);
      } else if (
        // Check SCL before Delivery, skipping "scl" in X-Disclaimer (#561).
        /(^|-)(antispam|scl)(-|$)/.test(name) ||
        name === 'x-spam-status'
      ) {
        groups['Spam/Security'].push(h);
      } else if (name === 'received' || /^x-ms-exchange(-|$)/.test(name)) {
        groups.Delivery.push(h);
      } else if (
        ['content-type', 'mime-version', 'content-transfer-encoding'].includes(
          name
        )
      ) {
        groups.Content.push(h);
      } else {
        groups.Other.push(h);
      }
    });

    for (const [groupName, groupHeaders] of Object.entries(groups)) {
      if (groupHeaders.length > 0) {
        output.push(`\n### ${groupName}`);
        groupHeaders.forEach((h) => output.push(headerLine(h, 500)));
      }
    }
  } else {
    // Simple list format
    const importantHeaders = [];
    const otherHeaders = [];

    headers.forEach((h) => {
      if (isImportant(h)) {
        importantHeaders.push(h);
      } else {
        otherHeaders.push(h);
      }
    });

    if (importantHeaders.length > 0) {
      output.push('## Key Headers\n');
      importantHeaders.forEach((h) => output.push(headerLine(h, 300)));
    }

    if (includeAll && otherHeaders.length > 0) {
      output.push('\n## All Other Headers\n');
      otherHeaders.forEach((h) => output.push(headerLine(h, 200)));
    }
  }

  return output.join('\n');
}

/**
 * Get email headers handler
 * @param {object} args - Tool arguments
 * @param {string} args.id - Email ID (required)
 * @param {boolean} [args.groupByType] - Group headers by category (default: false)
 * @param {boolean} [args.importantOnly] - Show only important headers (default: false)
 * @param {boolean} [args.raw] - Return raw JSON instead of formatted (default: false)
 * @returns {object} - MCP response with headers
 */
/** Any other failure, by status and code only (#408). */
function headersFailedError(error, args) {
  return graphFailureError(error, 'Failed to get email headers', {
    sharedMailbox: namedMailbox(args),
    refused: 'header read',
    byStatus: {
      400: FRESH_MESSAGE_ID_NEXT_STEP,
      404: FRESH_MESSAGE_ID_NEXT_STEP,
    },
  });
}

async function handleGetEmailHeaders(args) {
  const emailId = args.id;
  const groupByType = args.groupByType || false;
  const importantOnly = args.importantOnly || false;
  const raw = args.raw || false;
  // Shared-mailbox message IDs aren't resolvable under /me — route to the
  // owning mailbox when a sharedMailbox/email is supplied.
  const prefix = buildMailboxPrefix(namedMailbox(args));

  if (!emailId) {
    return toolError('Email ID is required.');
  }

  try {
    // Get access token
    const accessToken = await ensureAuthenticated();

    // Request headers plus threading metadata
    const selectFields = [
      'id',
      'subject',
      'from',
      'internetMessageHeaders',
      'internetMessageId',
      'conversationId',
      'conversationIndex',
      'receivedDateTime',
      'sentDateTime',
    ].join(',');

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
        return toolError(`Email with ID ${emailId} not found.`, {
          nextStep: FRESH_MESSAGE_ID_NEXT_STEP,
        });
      }

      const headers = email.internetMessageHeaders || [];

      const filteredHeaders = importantOnly
        ? headers.filter(isImportant)
        : headers;

      // Return raw JSON if requested
      if (raw) {
        return {
          content: [
            {
              type: 'text',
              text: jsonText({
                id: email.id,
                subject: email.subject,
                internetMessageId: email.internetMessageId,
                conversationId: email.conversationId,
                headers: filteredHeaders,
              }),
            },
          ],
          _meta: {
            emailId: email.id,
            headerCount: filteredHeaders.length,
            format: 'json',
          },
        };
      }

      // Build formatted output
      const output = [];
      output.push(`# Email Headers\n`);
      output.push(
        `**Subject**: ${inlineText(email.subject) || '(no subject)'}`
      );
      output.push(
        `**From**: ${inlineText(shortAddress(email.from)) || 'unknown'}`
      );
      output.push(`**Received**: ${formatDate(email.receivedDateTime)}`);
      output.push(
        `**Message-ID**: ${codeSpan(email.internetMessageId || 'not available')}`
      );
      output.push(
        `**Conversation-ID**: \`${email.conversationId || 'not available'}\``
      );
      output.push(`\n---\n`);
      output.push(`**Total Headers**: ${headers.length}`);
      if (importantOnly) {
        output.push(` (showing ${filteredHeaders.length} important headers)`);
      }
      output.push('\n');

      output.push(
        formatHeaders(filteredHeaders, {
          groupByType: groupByType,
          includeAll: !importantOnly,
        })
      );

      return {
        content: [
          {
            type: 'text',
            text: output.join('\n'),
          },
        ],
        _meta: {
          emailId: email.id,
          internetMessageId: email.internetMessageId,
          conversationId: email.conversationId,
          headerCount: headers.length,
          displayedHeaders: filteredHeaders.length,
        },
      };
    } catch (error) {
      if (
        String(error?.message).includes(
          "doesn't belong to the targeted mailbox"
        )
      ) {
        return toolError(
          `The email ID seems invalid or doesn't belong to your mailbox.`,
          { nextStep: FRESH_MESSAGE_ID_NEXT_STEP }
        );
      }

      return headersFailedError(error, args);
    }
  } catch (error) {
    return headersFailedError(error, args);
  }
}

module.exports = {
  handleGetEmailHeaders,
  formatHeaders,
  IMPORTANT_HEADERS,
};
