/**
 * Response formatting utilities for token-efficient MCP responses
 *
 * Provides:
 * - Markdown formatting (15% more token-efficient than JSON)
 * - Verbosity levels (minimal/standard/full)
 * - Truncation with metadata
 * - Response metadata (_meta blocks)
 */

/**
 * Verbosity levels for response formatting
 */
const VERBOSITY = {
  MINIMAL: 'minimal', // IDs + subject only (for batch operations)
  STANDARD: 'standard', // Key fields (default)
  FULL: 'full', // All available fields
};

/**
 * Default limits for token efficiency
 */
const DEFAULT_LIMITS = {
  listEmails: 25,
  searchEmails: 10,
  bodyPreviewLength: 100,
  batchExport: 25,
  maxBodyTruncation: 2000,
  // Cap on one body at outputVerbosity=full in a tool result (#279). About
  // 10,000 tokens, where Claude Code starts warning about MCP output, and well
  // under its 25,000-token default limit. File exports are never capped.
  maxFullBodyChars: 40000,
  maxTableRows: 50,
};

/**
 * Truncates text with metadata for long content
 * @param {string} text - Text to truncate
 * @param {number} maxChars - Maximum characters (default 2000)
 * @returns {object|string} - Truncated content with metadata or original text
 */
function truncateWithMeta(text, maxChars = DEFAULT_LIMITS.maxBodyTruncation) {
  if (!text || text.length <= maxChars) {
    return text;
  }

  return {
    content: text.substring(0, maxChars),
    _truncated: true,
    _fullLength: text.length,
  };
}

/**
 * Tells the caller how to get the rest of a truncated body, naming only real
 * parameters: read-email at outputVerbosity=full, then export for anything
 * longer than the full-body cap.
 * @param {object} email - Email object from Graph API
 * @param {number} shown - Characters shown
 * @param {number} fullLength - Characters in the whole body
 * @param {object} context
 * @param {boolean} context.atFull - Whether this was already full verbosity
 * @param {string} [context.sharedMailbox] - Mailbox the email came from, if shared
 * @returns {string} - Markdown note
 */
function bodyTruncationNote(
  email,
  shown,
  fullLength,
  { atFull, sharedMailbox }
) {
  const id = email.id ? `id=\`${email.id}\`` : 'the same id';
  const mailbox = sharedMailbox ? `, sharedMailbox=${sharedMailbox}` : '';
  const exportHint = `For the whole message, call export with target=message, ${id}${mailbox} and format=markdown (or eml), which writes it to a file.`;
  let note = `Body truncated at ${shown.toLocaleString('en-AU')} of ${fullLength.toLocaleString('en-AU')} characters.`;
  if (!atFull) {
    note += ` For more, call read-email with ${id}${mailbox} and outputVerbosity=full (up to ${DEFAULT_LIMITS.maxFullBodyChars.toLocaleString('en-AU')} characters).`;
    if (fullLength > DEFAULT_LIMITS.maxFullBodyChars) note += ` ${exportHint}`;
  } else {
    note += ` ${exportHint}`;
  }
  return `\n\n---\n_${note}_`;
}

/**
 * Formats a single email for list display (minimal verbosity)
 * @param {object} email - Email object from Graph API
 * @param {number} index - Index in list (1-based)
 * @returns {string} - Minimal format: ID, subject, from
 */
function formatEmailMinimal(email, index) {
  const from = email.from?.emailAddress?.address || 'unknown';
  return `${index}. ${email.id} | ${email.subject || '(no subject)'} | ${from}`;
}

/**
 * Formats a single email for list display (standard verbosity)
 * @param {object} email - Email object from Graph API
 * @param {number} index - Index in list (1-based)
 * @returns {string} - Standard markdown format
 */
function formatEmailStandard(email, index) {
  const from = email.from?.emailAddress || {
    name: 'Unknown',
    address: 'unknown',
  };
  const date = formatDate(email.receivedDateTime);
  const readStatus = email.isRead ? '' : '**[UNREAD]** ';
  const attachIcon = email.hasAttachments ? ' 📎' : '';

  return `${index}. ${readStatus}**${email.subject || '(no subject)'}**${attachIcon}
   From: ${from.name} <${from.address}>
   Date: ${date}
   ID: \`${email.id}\``;
}

/**
 * Formats a single email for list display (full verbosity)
 * @param {object} email - Email object from Graph API
 * @param {number} index - Index in list (1-based)
 * @returns {string} - Full markdown format with all fields
 */
function formatEmailFull(email, index) {
  const from = email.from?.emailAddress || {
    name: 'Unknown',
    address: 'unknown',
  };
  const to = formatRecipients(email.toRecipients);
  const cc = formatRecipients(email.ccRecipients);
  const date = formatDate(email.receivedDateTime);
  const readStatus = email.isRead ? 'Read' : '**UNREAD**';
  const importance = email.importance || 'normal';
  const preview = email.bodyPreview
    ? truncateText(email.bodyPreview, DEFAULT_LIMITS.bodyPreviewLength)
    : '';

  let output = `### ${index}. ${email.subject || '(no subject)'}

| Field | Value |
|-------|-------|
| From | ${from.name} <${from.address}> |
| To | ${to} |
| Date | ${date} |
| Status | ${readStatus} |
| Importance | ${importance} |
| Attachments | ${email.hasAttachments ? 'Yes' : 'No'} |
| ID | \`${email.id}\` |`;

  if (cc) {
    output += `\n| CC | ${cc} |`;
  }

  if (preview) {
    output += `\n\n> ${preview}`;
  }

  return output;
}

/**
 * Formats an email list as Markdown
 * @param {Array} emails - Array of email objects from Graph API
 * @param {string} folder - Folder name
 * @param {string} verbosity - Verbosity level (minimal/standard/full)
 * @param {object} meta - Metadata (totalAvailable, hasMore)
 * @param {{countAtMax?: boolean, readCapped?: boolean, inUse?: {dates?: boolean, folder?: boolean, from?: boolean}}} [options]
 *   countAtMax: `count` is already at its maximum; readCapped: the search
 *   stopped at its read limit, so a higher `count` would read no further;
 *   inUse: narrowing filters already applied, left out of the advice (#368)
 * @returns {string} - Formatted Markdown string
 */
function formatEmailList(
  emails,
  folder,
  verbosity = VERBOSITY.STANDARD,
  meta = {},
  { countAtMax = false, readCapped = false, inUse = {} } = {}
) {
  if (!emails || emails.length === 0) {
    return `No emails found in ${folder}.`;
  }

  // Raising `count` is only advice worth giving below its maximum, and not
  // when the read limit, not `count`, stopped the search. (#368)
  const raise = countAtMax || readCapped ? '' : 'raise `count` (up to 50) or ';
  // Ways to narrow, leaving out those already in use. (#368)
  const narrowers = [
    inUse.dates
      ? 'a narrower date range'
      : 'a date range (`receivedAfter`/`receivedBefore`)',
    !inUse.folder && 'a `folder`',
    !inUse.from && 'a sender (`from`)',
  ].filter(Boolean);
  const narrowBy =
    narrowers.length > 1
      ? `${narrowers.slice(0, -1).join(', ')} or ${narrowers[narrowers.length - 1]}`
      : narrowers[0];
  const count = emails.length;
  let output = `## Emails in ${folder} (${count}${meta.totalAvailable ? `/${meta.totalAvailable}` : ''})\n\n`;

  // Format based on verbosity
  const formatFn =
    {
      [VERBOSITY.MINIMAL]: formatEmailMinimal,
      [VERBOSITY.STANDARD]: formatEmailStandard,
      [VERBOSITY.FULL]: formatEmailFull,
    }[verbosity] || formatEmailStandard;

  output += emails.map((email, i) => formatFn(email, i + 1)).join('\n\n');

  // Add metadata footer
  // There is no page cursor yet (#286): say what reaches the rest today.
  // A raw `searchExpression` takes no date window, so pointing at
  // `receivedAfter`/`receivedBefore` there would change nothing. (#329)
  if (meta.hasMore && meta.searchMetadata?.finalStrategy === 'raw-kql') {
    output += `\n\n---\n_More emails available. To see them, ${raise}add terms to the \`searchExpression\` (it takes no \`receivedAfter\`/\`receivedBefore\`)._`;
  } else if (meta.hasMore && meta.searchMetadata?.orderedWithinPage) {
    // A `query` answered by `$search` already reads past the window it was
    // given, so another `receivedBefore` would re-read the same messages.
    // (#261 follow-up)
    output += `\n\n---\n_More emails may match. To see them, ${raise}add words to \`query\` to narrow it._`;
  } else if (meta.hasMore && meta.searchMetadata?.sortRefused) {
    // The page is Graph's unsorted one, usually its oldest matches, so
    // paging back from the oldest date shown would skip mail. (#342)
    output += `\n\n---\n_More emails available. Graph refused to sort this search, so the ones shown are in date order but may not be the newest matches (an unsorted request usually returns the oldest). To see the rest, ${raise}set \`receivedAfter\`/\`receivedBefore\` around the dates you want._`;
  } else if (meta.hasMore && readCapped) {
    output += `\n\n---\n_More emails may match beyond the messages this search read. To see them, narrow the search: add ${narrowBy}._`;
  } else if (meta.hasMore && countAtMax) {
    output += `\n\n---\n_More emails available. \`count\` is already at its maximum of 50, so narrow the search to see them: for older mail, set \`receivedBefore\` to the oldest date shown, or add ${narrowBy}._`;
  } else if (meta.hasMore) {
    output += `\n\n---\n_More emails available. To see them, ${raise}narrow the date range with \`receivedAfter\`/\`receivedBefore\` (for older mail, set \`receivedBefore\` to the oldest date shown)._`;
  }

  return output;
}

/**
 * Formats an email list as Markdown table (compact format)
 * @param {Array} emails - Array of email objects
 * @param {string} folder - Folder name
 * @param {object} meta - Metadata
 * @returns {string} - Markdown table
 */
function formatEmailListAsTable(emails, folder, meta = {}) {
  if (!emails || emails.length === 0) {
    return `No emails found in ${folder}.`;
  }

  let output = `## Emails in ${folder} (${emails.length}${meta.totalAvailable ? `/${meta.totalAvailable}` : ''})\n\n`;
  output += '| # | Status | Date | From | Subject | ID |\n';
  output += '|---|--------|------|------|---------|----|\n';

  const rows = emails.slice(0, DEFAULT_LIMITS.maxTableRows);
  rows.forEach((email, i) => {
    const from =
      email.from?.emailAddress?.name ||
      email.from?.emailAddress?.address ||
      'Unknown';
    const date = formatDateShort(email.receivedDateTime);
    const status = email.isRead ? '📖' : '📬';
    const subject = truncateText(email.subject || '(no subject)', 40);
    const shortId = `${email.id.substring(0, 20)}...`;

    output += `| ${i + 1} | ${status} | ${date} | ${truncateText(from, 20)} | ${subject} | \`${shortId}\` |\n`;
  });

  if (emails.length > DEFAULT_LIMITS.maxTableRows) {
    output += `\n_Showing ${DEFAULT_LIMITS.maxTableRows} of ${emails.length} emails._`;
  }

  if (meta.hasMore) {
    output += `\n\n---\n_More emails available._`;
  }

  return output;
}

/**
 * Formats a single email for reading (full content)
 * @param {object} email - Email object from Graph API
 * @param {string} verbosity - Verbosity level
 * @param {object} options - Additional options (includeHeaders,
 *   includeAllHeaders, sharedMailbox for hints, and maxFullBodyChars to cap
 *   the body at full verbosity; uncapped when omitted, as file exports need)
 * @returns {string} - Formatted Markdown string
 */
function formatEmailContent(
  email,
  verbosity = VERBOSITY.STANDARD,
  options = {}
) {
  const from = formatEmailAddress(email.from?.emailAddress);
  const to = formatRecipients(email.toRecipients);
  const cc = formatRecipients(email.ccRecipients);
  const bcc = formatRecipients(email.bccRecipients);
  const date = formatDate(email.receivedDateTime);

  let output = `# ${email.subject || '(no subject)'}

**From:** ${from}`;

  if (to) output += `\n**To:** ${to}`;

  output += `\n**Date:** ${date}`;

  if (cc) output += `\n**CC:** ${cc}`;
  if (bcc) output += `\n**BCC:** ${bcc}`;

  output += `\n**Importance:** ${email.importance || 'normal'}`;
  output += `\n**Attachments:** ${email.hasAttachments ? 'Yes' : 'No'}`;

  if (verbosity === VERBOSITY.FULL) {
    output += `\n**ID:** \`${email.id}\``;
    if (email.conversationId) {
      output += `\n**Conversation ID:** \`${email.conversationId}\``;
    }
    if (email.internetMessageId) {
      output += `\n**Message-ID:** \`${email.internetMessageId}\``;
    }
  }

  output += '\n\n---\n\n';

  // Body content
  let body;
  if (verbosity === VERBOSITY.MINIMAL) {
    // At minimal verbosity, show bodyPreview only
    body = email.bodyPreview || '_(Body omitted at minimal verbosity)_';
  } else if (email.body) {
    body =
      email.body.contentType === 'html'
        ? stripHtml(email.body.content)
        : email.body.content;
  } else {
    body = email.bodyPreview || 'No content';
  }

  // F-16: strip tracking-pixel zero-width chars before returning. These
  // serve no purpose for AI consumption and can run into the hundreds
  // per message, bloating token usage.
  body = stripZeroWidth(body);

  // Truncate if needed: standard always, full only when a cap is given
  const maxChars =
    verbosity === VERBOSITY.FULL
      ? options.maxFullBodyChars
      : DEFAULT_LIMITS.maxBodyTruncation;
  const truncated = maxChars ? truncateWithMeta(body, maxChars) : body;
  if (truncated && typeof truncated === 'object') {
    output += truncated.content;
    output += bodyTruncationNote(email, maxChars, truncated._fullLength, {
      atFull: verbosity === VERBOSITY.FULL,
      sharedMailbox: options.sharedMailbox,
    });
  } else {
    output += body;
  }

  // Headers if requested
  if (options.includeHeaders && email.internetMessageHeaders) {
    output += formatEmailHeaders(
      email.internetMessageHeaders,
      options.includeAllHeaders
    );
  }

  return output;
}

/**
 * Formats one or more emails as a CSV string with a header row.
 * Accepts a single email object or an array of email objects.
 * Only exports metadata columns - no body content.
 * @param {object|object[]} emails - Single email or array of emails from Graph API
 * @returns {string} - CSV string with header row and one row per email
 */
function formatEmailsAsCSV(emails) {
  const CSV_HEADERS = [
    'id',
    'subject',
    'from',
    'to',
    'cc',
    'receivedDateTime',
    'isRead',
    'importance',
    'hasAttachments',
  ];

  const emailList = Array.isArray(emails) ? emails : [emails];

  const rows = emailList.map((email) => {
    const from = formatEmailAddress(email.from?.emailAddress);
    const to = formatRecipients(email.toRecipients);
    const cc = formatRecipients(email.ccRecipients);

    return [
      email.id || '',
      email.subject || '',
      from,
      to,
      cc,
      email.receivedDateTime || '',
      email.isRead != null ? String(email.isRead) : '',
      email.importance || '',
      email.hasAttachments != null ? String(email.hasAttachments) : '',
    ].map(escapeCSV);
  });

  return [CSV_HEADERS.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

/**
 * Formats email headers for legal/forensic use
 * @param {Array} headers - Array of header objects
 * @param {boolean} includeAll - Include all headers (not just important ones)
 * @returns {string} - Formatted headers section
 */
function formatEmailHeaders(headers, includeAll = false) {
  if (!headers || headers.length === 0) return '';

  const importantHeaders = [
    'Message-ID',
    'Date',
    'Received',
    'DKIM-Signature',
    'Authentication-Results',
    'X-MS-Exchange-Organization-AuthSource',
    'X-MS-Exchange-Organization-AuthAs',
    'Return-Path',
    'X-Originating-IP',
    'X-MS-Has-Attach',
    'SPF',
    'DMARC',
  ];

  const filteredHeaders = includeAll
    ? headers
    : headers.filter((h) =>
        importantHeaders.some((ih) =>
          h.name.toLowerCase().startsWith(ih.toLowerCase())
        )
      );

  if (filteredHeaders.length === 0) return '';

  let output = '\n\n---\n\n## Email Headers (Legal/Forensic)\n\n';
  output += '| Header | Value |\n|--------|-------|\n';

  filteredHeaders.forEach((h) => {
    const value = truncateText(h.value, 60);
    output += `| ${h.name} | \`${value}\` |\n`;
  });

  return output;
}

/**
 * Creates a response metadata block
 * @param {object} data - Response data
 * @returns {object} - Metadata object
 */
function createResponseMeta(data) {
  return {
    returned: data.returned || 0,
    totalAvailable: data.totalAvailable || null,
    hasMore: data.hasMore || false,
    verbosity: data.verbosity || VERBOSITY.STANDARD,
    truncated: data.truncated || false,
  };
}

/**
 * Wraps response content with MCP format
 * @param {string} text - Response text
 * @param {object} meta - Optional metadata
 * @returns {object} - MCP response object
 */
function wrapMcpResponse(text, meta = null) {
  const response = {
    content: [{ type: 'text', text }],
  };

  if (meta) {
    response._meta = meta;
  }

  return response;
}

// ============ Helper Functions ============

/**
 * Formats a date string
 */
function formatDate(dateStr) {
  if (!dateStr) return 'Unknown';
  const date = new Date(dateStr);
  return date.toLocaleString('en-AU', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

/**
 * Formats a date string (short version for tables)
 */
function formatDateShort(dateStr) {
  if (!dateStr) return 'Unknown';
  const date = new Date(dateStr);
  return date.toLocaleDateString('en-AU', {
    day: '2-digit',
    month: 'short',
  });
}

/**
 * Formats an email address object
 */
function formatEmailAddress(addr) {
  if (!addr) return 'Unknown';
  return `${addr.name || addr.address} <${addr.address}>`;
}

/**
 * Formats recipient array to string
 */
function formatRecipients(recipients) {
  if (!recipients || recipients.length === 0) return '';
  return recipients.map((r) => formatEmailAddress(r.emailAddress)).join(', ');
}

/**
 * Truncates text to specified length
 */
function truncateText(text, maxLength) {
  if (!text) return '';
  if (text.length <= maxLength) return text;
  return `${text.substring(0, maxLength - 3)}...`;
}

const HTML_ENTITIES = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
};

/**
 * Removes tags in one linear scan: `<…>` with no `<` inside is dropped
 * whole, and any other `<` (nested fragments such as `<scr<script>ipt>`,
 * or an unterminated tag) is dropped on its own, so no markup can
 * reassemble. A scanner rather than a repeated regex replace keeps deeply
 * nested input like `<<<…x…>>>` linear.
 * @param {string} text - HTML fragment
 * @returns {string} - Text with no `<` remaining
 */
function removeTags(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, lt);
    // Scan only to the next '<' or '>', so each character is visited once.
    let j = lt + 1;
    while (j < text.length && text[j] !== '<' && text[j] !== '>') j++;
    i = text[j] === '>' ? j + 1 : lt + 1;
  }
  return out;
}

/**
 * Strips HTML tags (simple implementation), in linear time.
 * Entities are decoded after tag removal, in a single pass, so `&amp;lt;`
 * becomes `&lt;`, not `<`.
 */
function stripHtml(html) {
  if (!html) return '';
  return removeTags(
    html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n')
  )
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#39);/g, (_, e) => HTML_ENTITIES[e])
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Strip zero-width characters and their HTML entity equivalents
 * (F-16). Mailers inject hundreds of these to defeat Gmail clipping
 * and threading; they bloat token usage and confuse AI consumers
 * without adding any signal. Removes:
 *
 *   - U+200B..U+200F (zero-width space, joiner, non-joiner, RTL/LTR
 *     marks)
 *   - U+FEFF (BOM)
 *   - U+2060 (word joiner)
 *   - HTML decimal entities: &#8203;..&#8207;, &#8288;, &#65279;
 *   - HTML named entities: &zwj;, &zwnj;, &lrm;, &rlm;
 */
function stripZeroWidth(text) {
  if (!text) return text;
  return text
    .replace(/[\u200B-\u200F\u2060\uFEFF]+/g, '')
    .replace(/&#(8203|8204|8205|8206|8207|8288|65279);/g, '')
    .replace(/&(zwj|zwnj|lrm|rlm);/g, '');
}

function escapeCSV(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  const needsQuoting =
    str.includes(',') ||
    str.includes('"') ||
    str.includes('\n') ||
    str.includes('\r');
  const formulaChars = ['=', '+', '-', '@', '\t', '\r', '\n'];
  const isFormula = formulaChars.some((ch) => str.startsWith(ch));

  if (isFormula) {
    return `"` + `'${str.replace(/"/g, '""')}"`;
  }
  if (needsQuoting) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

module.exports = {
  VERBOSITY,
  DEFAULT_LIMITS,
  truncateWithMeta,
  formatEmailMinimal,
  formatEmailStandard,
  formatEmailFull,
  formatEmailList,
  formatEmailListAsTable,
  formatEmailContent,
  formatEmailsAsCSV,
  formatEmailHeaders,
  createResponseMeta,
  wrapMcpResponse,
  formatDate,
  formatDateShort,
  formatEmailAddress,
  formatRecipients,
  truncateText,
  stripHtml,
  stripZeroWidth,
  escapeCSV,
};
