/**
 * MIME content retrieval functionality
 *
 * Retrieves raw MIME/EML content from emails for archival, forensics,
 * and forwarding to other systems.
 */
const { isUtf8 } = require('buffer');
const { callGraphAPIRaw } = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const { buildMailboxPrefix } = require('../utils/mailbox');
const { toolError } = require('../utils/tool-error');
const {
  graphFailureError,
  FRESH_MESSAGE_ID_NEXT_STEP,
} = require('../utils/graph-failure');
const { decodeWindows1252 } = require('../utils/windows-1252');

/**
 * The longest prefix of `text` that fits in `maxBytes` of UTF-8 without
 * splitting a character (which would render as U+FFFD).
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
function utf8Prefix(text, maxBytes) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // Step back over continuation bytes (10xxxxxx) to a character start.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

const CHARSET = /\bcharset\s*=\s*["']?([\w.:+-]+)/i;

/**
 * What decodes a charset by name; windows-1252 when it can't be used. Latin-1
 * and ASCII labels mean windows-1252 too, as in browsers.
 * @param {string} [charset]
 * @returns {(bytes: Buffer) => string}
 */
function decoderFor(charset) {
  // A UTF-16 label on 8-bit lines is a mistake: decoding by it would garble.
  if (charset && !/^utf-?16/i.test(charset)) {
    try {
      const decoder = new TextDecoder(charset, { ignoreBOM: true });
      if (decoder.encoding !== 'windows-1252') {
        return (bytes) => decoder.decode(bytes);
      }
    } catch {
      // Not a charset this runtime knows.
    }
  }
  return decodeWindows1252;
}

/**
 * A raw message as text, for showing only (#487): files and base64 use the
 * bytes. A message may hold 8-bit text in any charset, and each part its own,
 * so a line that isn't UTF-8 is read in the charset last declared above it
 * (before any, the first one in the message). Never throws.
 * @param {Buffer} bytes
 * @returns {string}
 */
function decodeMime(bytes) {
  if (isUtf8(bytes)) return bytes.toString('utf8');
  let decode = decoderFor(CHARSET.exec(bytes.toString('latin1'))?.[1]);
  const lines = [];
  let start = 0;
  while (start < bytes.length) {
    const newline = bytes.indexOf(0x0a, start);
    const end = newline === -1 ? bytes.length : newline + 1;
    const line = bytes.subarray(start, end);
    if (isUtf8(line)) {
      const text = line.toString('utf8');
      const declared = CHARSET.exec(text);
      if (declared) decode = decoderFor(declared[1]);
      lines.push(text);
    } else {
      lines.push(decode(line));
    }
    start = end;
  }
  return lines.join('');
}

/**
 * Parse MIME headers from raw content
 * @param {string} mimeContent - Raw MIME content
 * @returns {object} - Parsed headers and body boundary info
 */
function parseMimeHeaders(mimeContent) {
  // Find the first blank line (separates headers from body)
  const headerEndIndex = mimeContent.indexOf('\r\n\r\n');
  if (headerEndIndex === -1) {
    return { headers: {}, headerSection: '', bodyStart: 0 };
  }

  const headerSection = mimeContent.substring(0, headerEndIndex);
  const headers = {};

  // Parse headers (handle folded headers)
  const lines = headerSection.split(/\r?\n/);
  let currentHeader = null;
  let currentValue = '';

  lines.forEach((line) => {
    if (line.startsWith(' ') || line.startsWith('\t')) {
      // Continuation of previous header
      currentValue += ` ${line.trim()}`;
    } else {
      // Save previous header
      if (currentHeader) {
        headers[currentHeader] = currentValue;
      }
      // Start new header
      const colonIndex = line.indexOf(':');
      if (colonIndex !== -1) {
        currentHeader = line.substring(0, colonIndex).trim();
        currentValue = line.substring(colonIndex + 1).trim();
      }
    }
  });

  // Save last header
  if (currentHeader) {
    headers[currentHeader] = currentValue;
  }

  return {
    headers,
    headerSection,
    bodyStart: headerEndIndex + 4,
  };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Get MIME content size info
 * @param {Buffer} raw - The message as received
 * @param {string} mimeContent - The same, as text
 * @returns {object} - Size information
 */
function getMimeStats(raw, mimeContent) {
  const bytes = raw.length;
  const lines = mimeContent.split(/\r?\n/).length;

  return {
    bytes,
    formattedSize: formatBytes(bytes),
    lines,
  };
}

/**
 * Get MIME content handler
 * @param {object} args - Tool arguments
 * @param {string} args.id - Email ID (required)
 * @param {boolean} [args.headersOnly] - Return only MIME headers (default: false)
 * @param {boolean} [args.base64] - Return content as base64 (for binary safety, default: false)
 * @param {number} [args.maxSize] - Max content size to return in bytes (default: 1MB, 0 = no limit)
 * @returns {object} - MCP response with MIME content
 */
/** Any other failure, by status and code only (#408). */
function mimeFailedError(error, args) {
  return graphFailureError(error, 'Failed to get MIME content', {
    sharedMailbox: args.sharedMailbox || args.email || null,
    refused: 'MIME read',
    byStatus: {
      400: FRESH_MESSAGE_ID_NEXT_STEP,
      404: FRESH_MESSAGE_ID_NEXT_STEP,
    },
  });
}

async function handleGetMimeContent(args) {
  const emailId = args.id;
  const headersOnly = args.headersOnly || false;
  const returnBase64 = args.base64 || false;
  const maxSize = args.maxSize !== undefined ? args.maxSize : 1024 * 1024; // 1MB default
  // Mailbox-scoped IDs: route to /users/{mailbox} for a shared/delegated mailbox.
  const prefix = buildMailboxPrefix(args.sharedMailbox || args.email || null);

  if (!emailId) {
    return toolError('Email ID is required.');
  }

  try {
    // Get access token
    const accessToken = await ensureAuthenticated();

    try {
      // Fetch raw MIME content
      const raw = await callGraphAPIRaw(accessToken, emailId, prefix);

      if (!raw?.length) {
        return toolError(
          `Failed to retrieve MIME content for email ${emailId}.`
        );
      }

      const mimeContent = decodeMime(raw);
      const stats = getMimeStats(raw, mimeContent);
      const parsed = parseMimeHeaders(mimeContent);

      // Check size limit
      if (maxSize > 0 && stats.bytes > maxSize) {
        if (headersOnly) {
          // Return just headers if over limit, themselves capped at
          // maxSize (#306): a large header block used to come back whole.
          const headerBytes = Buffer.byteLength(parsed.headerSection, 'utf8');
          const headerText =
            headerBytes > maxSize
              ? `${utf8Prefix(parsed.headerSection, maxSize)}\n… (headers cut at maxSize ${maxSize} bytes of ${headerBytes})`
              : parsed.headerSection;
          return {
            content: [
              {
                type: 'text',
                text:
                  `# MIME Content (Headers Only - Content Truncated)\n\n` +
                  `**Size**: ${stats.formattedSize} (exceeds ${maxSize} byte limit)\n` +
                  `**Lines**: ${stats.lines}\n\n` +
                  `## MIME Headers\n\n\`\`\`\n${headerText}\n\`\`\``,
              },
            ],
            _meta: {
              emailId,
              bytes: stats.bytes,
              lines: stats.lines,
              truncated: true,
              headersOnly: true,
            },
          };
        }

        return {
          content: [
            {
              type: 'text',
              text:
                `# MIME Content Too Large\n\n` +
                `**Size**: ${stats.formattedSize}\n` +
                `**Limit**: ${(maxSize / 1024).toFixed(0)} KB\n\n` +
                `Use \`headersOnly: true\` to get just headers, or increase \`maxSize\` parameter.\n\n` +
                `## MIME Headers Preview\n\n\`\`\`\n${parsed.headerSection.substring(0, 2000)}${parsed.headerSection.length > 2000 ? '\n...' : ''}\n\`\`\``,
            },
          ],
          _meta: {
            emailId,
            bytes: stats.bytes,
            lines: stats.lines,
            truncated: true,
            maxSizeExceeded: true,
          },
          isError: true,
        };
      }

      // Prepare content based on options
      let content;
      if (headersOnly) {
        content = parsed.headerSection;
      } else if (returnBase64) {
        content = raw.toString('base64');
      } else {
        content = mimeContent;
      }

      // Build response
      const output = [];
      output.push(`# MIME Content${headersOnly ? ' (Headers Only)' : ''}\n`);
      output.push(`**Size**: ${stats.formattedSize}`);
      output.push(`**Lines**: ${stats.lines}`);

      // Show key headers
      if (parsed.headers.Subject) {
        output.push(`**Subject**: ${parsed.headers.Subject}`);
      }
      if (parsed.headers.From) {
        output.push(`**From**: ${parsed.headers.From}`);
      }
      if (parsed.headers['Content-Type']) {
        output.push(
          `**Content-Type**: ${parsed.headers['Content-Type'].split(';')[0]}`
        );
      }

      // Only what is shown below counts: with headersOnly, not the body.
      const shown = headersOnly
        ? raw.subarray(0, Math.max(0, raw.indexOf('\r\n\r\n')))
        : raw;
      if (!returnBase64 && !isUtf8(shown)) {
        output.push(
          '**Note**: part of this message is not UTF-8, so some characters below may differ from the original. `base64: true` returns the exact bytes.'
        );
      }

      output.push('\n---\n');

      if (returnBase64) {
        output.push('## Base64 Encoded Content\n');
        output.push('```');
        output.push(content);
        output.push('```');
      } else {
        output.push('## Raw MIME Content\n');
        output.push('```');
        output.push(content);
        output.push('```');
      }

      return {
        content: [
          {
            type: 'text',
            text: output.join('\n'),
          },
        ],
        _meta: {
          emailId,
          bytes: stats.bytes,
          lines: stats.lines,
          format: returnBase64 ? 'base64' : 'raw',
          headersOnly,
          contentType: parsed.headers['Content-Type'] || 'unknown',
          messageId: parsed.headers['Message-ID'] || null,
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

      return mimeFailedError(error, args);
    }
  } catch (error) {
    return mimeFailedError(error, args);
  }
}

module.exports = {
  handleGetMimeContent,
  utf8Prefix,
  decodeMime,
  parseMimeHeaders,
  getMimeStats,
};
