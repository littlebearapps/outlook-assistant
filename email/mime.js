/**
 * MIME content retrieval functionality
 *
 * Retrieves raw MIME/EML content from emails for archival, forensics,
 * and forwarding to other systems.
 */
const { isUtf8 } = require('buffer');
const { callGraphAPIRaw } = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const { buildMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const { toolError } = require('../utils/tool-error');
const {
  codeBlock,
  headerKey,
  inlineText,
} = require('../utils/response-formatter');
const {
  graphFailureError,
  FRESH_MESSAGE_ID_NEXT_STEP,
} = require('../utils/graph-failure');
const { CHARSET, decoderFor } = require('../utils/text-decoder');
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

// A raw message has 8-bit lines, even with a UTF-16 label (#487, #564).
const mimeDecoder = (charset) => decoderFor(charset) || decodeWindows1252;

/**
 * A raw message as text, for showing only (#487): files and base64 use the
 * bytes. A message may hold 8-bit text in any charset, and each part its own,
 * so a line that isn't UTF-8 is read in the charset last declared above it
 * (before any, the first one in the message). Never throws.
 * @param {Buffer} bytes
 * @param {Buffer} [charsetSource] - Where to look for the first declaration
 * @returns {string}
 */
function decodeMime(bytes, charsetSource = bytes) {
  if (isUtf8(bytes)) return bytes.toString('utf8');
  let decode = mimeDecoder(CHARSET.exec(charsetSource.toString('latin1'))?.[1]);
  const lines = [];
  let start = 0;
  while (start < bytes.length) {
    const newline = bytes.indexOf(0x0a, start);
    const end = newline === -1 ? bytes.length : newline + 1;
    const line = bytes.subarray(start, end);
    if (isUtf8(line)) {
      const text = line.toString('utf8');
      const declared = CHARSET.exec(text);
      if (declared) decode = mimeDecoder(declared[1]);
      lines.push(text);
    } else {
      lines.push(decode(line));
    }
    start = end;
  }
  return lines.join('');
}

// Use the same blank line for both the original bytes and the text (#560).
function headerBoundary(content) {
  const crlf = content.indexOf('\r\n\r\n');
  const lf = content.indexOf('\n\n');
  if (lf !== -1 && (crlf === -1 || lf < crlf)) {
    return { end: lf, bodyStart: lf + 2 };
  }
  return crlf === -1
    ? { end: 0, bodyStart: 0 }
    : { end: crlf, bodyStart: crlf + 4 };
}

/**
 * Parse MIME headers from raw content
 * @param {string} mimeContent - Raw MIME content
 * @returns {object} - Parsed headers and body boundary info
 */
function parseMimeHeaders(mimeContent) {
  // Even __proto__ is a header name. Repeats stay in headerSection (#561).
  const headers = Object.create(null);
  const { end, bodyStart } = headerBoundary(mimeContent);
  const headerSection = mimeContent.substring(0, end);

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
        currentHeader = headerKey(line.substring(0, colonIndex).trim());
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
    bodyStart,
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
 * @returns {object} - Size information
 */
function getMimeStats(raw) {
  const bytes = raw.length;
  // Both LF and CRLF add one line, including a final empty one (#560).
  let lines = 1;
  for (let i = 0; i < bytes; i++) {
    if (raw[i] === 0x0a) lines++;
  }

  return {
    bytes,
    formattedSize: formatBytes(bytes),
    lines,
  };
}

// A refused message may have a huge header too. Only finish the UTF-8
// character at the cut, and look for a charset in the first 64 KiB (#560).
function limitedHeaders(raw, headers, limit) {
  const bytes = Math.floor(limit);
  let end = bytes;
  while (end < bytes + 3 && (headers[end] & 0xc0) === 0x80) end++;
  let text = decodeMime(headers.subarray(0, end), raw.subarray(0, 64 * 1024));
  // In other charsets the cut can leave half a character, shown as U+FFFD.
  // With the bytes after it, that one reads as something else.
  if (text.endsWith('\uFFFD') && !isUtf8(headers.subarray(0, end))) {
    const more = headers.subarray(0, end + 4);
    if (!decodeMime(more, raw.subarray(0, 64 * 1024)).startsWith(text)) {
      text = text.slice(0, -1);
    }
  }
  const content = utf8Prefix(text, bytes);
  return { content, cut: headers.length > limit || content !== text };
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
    sharedMailbox: namedMailbox(args),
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
  const prefix = buildMailboxPrefix(namedMailbox(args));

  if (!emailId) {
    return toolError('Email ID is required.', {
      nextStep: FRESH_MESSAGE_ID_NEXT_STEP,
    });
  }

  try {
    // Get access token
    const accessToken = await ensureAuthenticated();

    try {
      // Fetch raw MIME content
      const raw = await callGraphAPIRaw(accessToken, emailId, prefix);

      const overLimit = maxSize > 0 && raw.length > maxSize;
      const stats = getMimeStats(raw);
      const selected =
        headersOnly || overLimit
          ? raw.subarray(0, headerBoundary(raw).end)
          : raw;
      if (overLimit && !headersOnly) {
        const { content, cut } = limitedHeaders(raw, selected, 2000);
        const preview = cut ? `${content}\n...` : content;
        return {
          ...toolError(
            `# MIME Content Too Large\n\n` +
              `**Size**: ${stats.formattedSize}\n` +
              `**Limit**: ${(maxSize / 1024).toFixed(0)} KB`,
            {
              nextStep:
                'Use `headersOnly: true` to get just headers, or increase `maxSize`.\n\n' +
                `## MIME Headers Preview\n\n${codeBlock(preview)}`,
            }
          ),
          _meta: {
            emailId,
            bytes: stats.bytes,
            lines: stats.lines,
            truncated: true,
            maxSizeExceeded: true,
          },
        };
      }

      const shown = overLimit ? selected.subarray(0, maxSize) : selected;
      const encoded = returnBase64 ? shown.toString('base64') : null;
      const format = returnBase64 ? 'base64' : 'raw';
      const rawHeading = overLimit ? 'MIME Headers' : 'Raw MIME Content';
      const heading = returnBase64 ? 'Base64 Encoded Content' : rawHeading;

      if (overLimit) {
        const { content, cut } = returnBase64
          ? { content: encoded, cut: selected.length > shown.length }
          : limitedHeaders(raw, selected, maxSize);
        const note = cut
          ? `\n\n… (headers cut at maxSize ${maxSize} bytes)`
          : '';
        return {
          content: [
            {
              type: 'text',
              text:
                `# MIME Content (Headers Only - Content Truncated)\n\n` +
                `**Size**: ${stats.formattedSize} (exceeds ${maxSize} byte limit)\n` +
                `**Lines**: ${stats.lines}\n\n` +
                `## ${heading}\n\n${codeBlock(content)}${note}`,
            },
          ],
          _meta: {
            emailId,
            bytes: stats.bytes,
            lines: stats.lines,
            truncated: true,
            headersOnly: true,
            format,
          },
        };
      }

      const mimeContent = decodeMime(raw);
      const parsed = parseMimeHeaders(mimeContent);
      const content =
        encoded ?? (headersOnly ? parsed.headerSection : mimeContent);

      // Build response
      const output = [];
      output.push(`# MIME Content${headersOnly ? ' (Headers Only)' : ''}\n`);
      output.push(`**Size**: ${stats.formattedSize}`);
      output.push(`**Lines**: ${stats.lines}`);

      // Show key headers
      const { subject, from, 'content-type': contentType } = parsed.headers;
      if (subject) {
        output.push(`**Subject**: ${inlineText(subject)}`);
      }
      if (from) {
        output.push(`**From**: ${inlineText(from)}`);
      }
      if (contentType) {
        output.push(
          `**Content-Type**: ${inlineText(contentType.split(';')[0])}`
        );
      }

      // Only what is shown below counts: with headersOnly, not the body.
      if (!returnBase64 && !isUtf8(shown)) {
        output.push(
          '**Note**: part of this message is not UTF-8, so some characters below may differ from the original. `base64: true` returns the exact bytes.'
        );
      }

      output.push('\n---\n');

      output.push(`## ${heading}\n`, codeBlock(content));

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
          format,
          headersOnly,
          contentType: contentType || 'unknown',
          messageId: parsed.headers['message-id'] || null,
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
