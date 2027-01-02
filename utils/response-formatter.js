/**
 * Response formatting utilities for token-efficient MCP responses
 *
 * Provides:
 * - Markdown formatting (15% more token-efficient than JSON)
 * - Verbosity levels (minimal/standard/full)
 * - Truncation with metadata
 * - Response metadata (_meta blocks)
 */
const { formatMoment, formatDay } = require('./datetime');
const { WINDOWS_1252 } = require('./windows-1252');
const { characterCount, clipText, wellFormed } = require('./clip-text');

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
  // Cap on everything a thread read puts in the chat, headers included, at
  // every verbosity (#526; email/thread-fit.js): about 20,000 tokens of
  // English, under that same limit.
  maxThreadChars: 80000,
  // Where a recipient or header list stops when that thread needs the room
  shortListChars: 500,
  maxTableRows: 50,
};

/**
 * How much of a body is shown, counted in whole characters. (#529)
 * @param {string} shown - The part shown
 * @param {number} total - `characterCount` of the whole body
 * @returns {string}
 */
function truncatedAt(shown, total) {
  return `Body truncated at ${formatNumber(characterCount(shown))} of ${formatNumber(total)} characters.`;
}

/**
 * Tells the caller how to get the rest of a truncated body, naming only real
 * parameters: read-email at outputVerbosity=full, then export for anything
 * longer than the full-body cap.
 * @param {object} email - Email object from Graph API
 * @param {string} cutAt - How much is shown, from `truncatedAt`
 * @param {string} body - The whole body
 * @param {object} context
 * @param {boolean} context.atFull - Whether this was already full verbosity
 * @param {string} [context.sharedMailbox] - Mailbox the email came from, if shared
 * @returns {string} - Markdown note
 */
function bodyTruncationNote(email, cutAt, body, { atFull, sharedMailbox }) {
  const id = email.id ? `id=\`${email.id}\`` : 'the same id';
  const mailbox = sharedMailbox ? `, sharedMailbox=${sharedMailbox}` : '';
  const exportHint = `For the whole message, call export with target=message, ${id}${mailbox} and format=markdown (or eml), which writes it to a file.`;
  let note = cutAt;
  if (!atFull) {
    note += ` For more, call read-email with ${id}${mailbox} and outputVerbosity=full (up to ${formatNumber(DEFAULT_LIMITS.maxFullBodyChars)} characters).`;
    // The limits themselves are in UTF-16 units, as `length` is
    if (body.length > DEFAULT_LIMITS.maxFullBodyChars) note += ` ${exportHint}`;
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
  // Graph leaves `from` out for a draft without a sender. (#526)
  const from =
    email.from === undefined
      ? '(no sender)'
      : shortAddress(email.from) || 'unknown';
  return `${index}. ${email.id} | ${inlineText(email.subject) || '(no subject)'} | ${inlineText(from)}`;
}

/**
 * A property Graph didn't send is not an empty one: the layouts below leave
 * its line out, so that a default is never read as a fact. (#526)
 */
const given = (value, line) => (value === undefined ? '' : line);

/**
 * Formats a single email for list display (standard verbosity)
 * @param {object} email - Email object from Graph API
 * @param {number} index - Index in list (1-based)
 * @returns {string} - Standard markdown format
 */
function formatEmailStandard(email, index) {
  const from = formatEmailAddress(email.from?.emailAddress);
  const readStatus =
    email.isRead === undefined || email.isRead ? '' : '**[UNREAD]** ';
  const attachIcon = email.hasAttachments ? ' 📎' : '';

  return `${index}. ${readStatus}**${inlineText(email.subject) || '(no subject)'}**${attachIcon}
${given(email.from, `   From: ${inlineText(from)}\n`)}${given(email.receivedDateTime, `   Date: ${formatDate(email.receivedDateTime)}\n`)}   ID: \`${email.id}\``;
}

/**
 * Formats a single email for list display (full verbosity)
 * @param {object} email - Email object from Graph API
 * @param {number} index - Index in list (1-based)
 * @returns {string} - Full markdown format with all fields
 */
function formatEmailFull(email, index) {
  const from = formatEmailAddress(email.from?.emailAddress);
  const to = formatRecipients(email.toRecipients);
  const cc = formatRecipients(email.ccRecipients);
  const rows = [
    given(email.from, `From | ${tableCell(inlineText(from))}`),
    given(email.toRecipients, `To | ${tableCell(inlineText(to))}`),
    given(
      email.receivedDateTime,
      `Date | ${tableCell(formatDate(email.receivedDateTime))}`
    ),
    given(email.isRead, `Status | ${email.isRead ? 'Read' : '**UNREAD**'}`),
    given(email.importance, `Importance | ${email.importance || 'normal'}`),
    given(
      email.hasAttachments,
      `Attachments | ${email.hasAttachments ? 'Yes' : 'No'}`
    ),
    `ID | \`${email.id}\``,
    cc && `CC | ${tableCell(inlineText(cc))}`,
  ].filter(Boolean);
  const preview = bodyPreviewLine(email.bodyPreview);

  let output = `### ${index}. ${inlineText(email.subject) || '(no subject)'}

| Field | Value |
|-------|-------|
${rows.map((row) => `| ${row} |`).join('\n')}`;

  if (preview) {
    output += `\n\n${quoteBlock(preview)}`;
  }

  return output;
}

/**
 * Formats an email list as Markdown
 * @param {Array} emails - Array of email objects from Graph API
 * @param {string} folder - Folder name
 * @param {string} verbosity - Verbosity level (minimal/standard/full)
 * @param {object} meta - Metadata (totalAvailable, hasMore)
 * @param {{countAtMax?: boolean, readCapped?: boolean, bodySearchWithoutDates?: boolean, moreSeen?: boolean, older?: object|null, sentItems?: boolean, inUse?: {dates?: boolean, folder?: boolean, from?: boolean, to?: boolean}}} [options]
 *   countAtMax: `count` is already at its maximum; readCapped: the search
 *   stopped at its read limit, so a higher `count` would read no further;
 *   moreSeen: an email past those shown was read, so more certainly exist.
 *   Without it `hasMore` rests on a next-page link, which Graph also sends
 *   when nothing is left (#486), so the footer says only that there may be;
 *   older: how to reach older mail (`olderMail`, #530), left out where a date
 *   would skip mail: the list joins two reads with unread mail between them
 *   (#435), or is a `query` whose dates don't go to Graph (#339);
 *   sentItems: the folder is Sent Items, where `from` matches only the
 *   mailbox itself, so the advice names a recipient (`to`) instead (#117);
 *   inUse: narrowing filters already applied, left out of the advice (#368)
 * @returns {string} - Formatted Markdown string
 */
function formatEmailList(
  emails,
  folder,
  verbosity = VERBOSITY.STANDARD,
  meta = {},
  {
    countAtMax = false,
    readCapped = false,
    bodySearchWithoutDates = false,
    moreSeen = false,
    older = null,
    sentItems = false,
    inUse = {},
  } = {}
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
    // Everything in Sent Items is from the mailbox itself (#117).
    sentItems
      ? !inUse.to && 'a recipient (`to`)'
      : !inUse.from && 'a sender (`from`)',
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
  const more = moreSeen
    ? 'More emails available.'
    : 'There may be more emails.';
  const them = moreSeen ? 'them' : 'any';
  const rest = moreSeen ? 'the rest' : 'any others';
  const back = older ? `for older mail, ${older.advice}` : '';
  // There is no page cursor yet (#286): say what reaches the rest today.
  // A raw `searchExpression` takes no date window, so pointing at
  // `receivedAfter`/`receivedBefore` there would change nothing. (#329)
  if (meta.hasMore && meta.searchMetadata?.finalStrategy === 'raw-kql') {
    output += `\n\n---\n_${more} To see ${them}, ${raise}add terms to the \`searchExpression\` (it takes no \`receivedAfter\`/\`receivedBefore\`)._`;
  } else if (meta.hasMore && older?.raiseOnly) {
    output += `\n\n---\n_${more} To see ${them}, ${older.advice}._`;
  } else if (
    meta.hasMore &&
    (meta.searchMetadata?.orderedWithinPage || bodySearchWithoutDates)
  ) {
    // A `query` or its fallback. When its dates don't go to Graph (a
    // quote or bracket in it), an earlier `receivedBefore` would re-read the
    // same messages, so it isn't suggested. (#261 follow-up, #339)
    const dated = back ? `${back}, or ` : '';
    output += `\n\n---\n_More emails may match. To see them, ${raise}${dated}add words to \`query\` to narrow it._`;
  } else if (meta.hasMore && meta.searchMetadata?.sortRefused) {
    // The page is Graph's unsorted one, usually its oldest matches, so
    // paging back from the oldest date shown would skip mail. (#342)
    output += `\n\n---\n_${more} Graph refused to sort this search, so the ones shown are in date order but may not be the newest matches (an unsorted request usually returns the oldest). To see ${rest}, ${raise}set \`receivedAfter\`/\`receivedBefore\` around the dates you want._`;
  } else if (meta.hasMore && meta.searchMetadata?.unsorted) {
    // The same for a `to` filter Graph accepted: it is sent without a sort,
    // so nothing was refused, but the page is still Graph's choice. (#435)
    output += `\n\n---\n_${more} A search by recipient (\`to\`) is not sorted by Graph, so the ones shown are in date order but may not be the newest matches. To see ${rest}, ${raise}set \`receivedAfter\`/\`receivedBefore\` around the dates you want._`;
  } else if (meta.hasMore && readCapped) {
    output += `\n\n---\n_More emails may match beyond the messages this search read. To see them, narrow the search: ${back ? `${back}, or ` : ''}add ${narrowBy}._`;
  } else if (meta.hasMore && countAtMax) {
    output += `\n\n---\n_${more} \`count\` is already at its maximum of 50, so narrow the search to see ${them}: ${back ? `${back}, or ` : ''}add ${narrowBy}._`;
  } else if (meta.hasMore) {
    output += `\n\n---\n_${more} To see ${them}, ${raise}${back || 'narrow the date range with `receivedAfter`/`receivedBefore`'}._`;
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
    const date = tableCell(formatDate(email.receivedDateTime));
    const status = email.isRead ? '📖' : '📬';
    const subject = truncateText(email.subject || '(no subject)', 40);
    const shortId = `${clipText(email.id, { units: 20 })}...`;

    output += `| ${i + 1} | ${status} | ${date} | ${tableCell(inlineText(truncateText(from, 20)))} | ${tableCell(inlineText(subject))} | \`${shortId}\` |\n`;
  });

  if (emails.length > DEFAULT_LIMITS.maxTableRows) {
    output += `\n_Showing ${DEFAULT_LIMITS.maxTableRows} of ${emails.length} emails._`;
  }

  if (meta.hasMore) {
    output += `\n\n---\n_There may be more emails._`;
  }

  return output;
}

/** `make`, called at most once, when first needed. */
function once(make) {
  let made;
  return () => (made ??= make());
}

/**
 * Read a single email once, to be shown with its body at one length or
 * several (a long thread shortens its bodies to fit, see email/thread-fit.js).
 * @param {object} email - Email object from Graph API
 * @param {string} verbosity - Verbosity level
 * @param {object} options - See `formatEmailContent`
 * @returns {(shorter?: {maxBodyChars?: number, shortLists?: boolean}) => {text: string, bodyCut: boolean, recipientsCut: boolean, headersCut: boolean}}
 *   Gives the usual text when called with nothing. `maxBodyChars` stops the
 *   body there if that is shorter, with only a short note under it: the caller
 *   says how to get the rest. `shortLists` shortens long recipient and header
 *   lists. The flags say what isn't all there.
 */
function prepareEmailContent(
  email,
  verbosity = VERBOSITY.STANDARD,
  options = {}
) {
  const atFull = verbosity === VERBOSITY.FULL;
  const headWith = (listChars) => {
    const to = formatRecipients(email.toRecipients, listChars);
    const cc = formatRecipients(email.ccRecipients, listChars);
    const bcc = formatRecipients(email.bccRecipients, listChars);
    const from = formatEmailAddress(email.from?.emailAddress);

    const fields = [
      given(
        email.from,
        `**From:** ${inlineText(truncateText(from, listChars))}`
      ),
      to && `**To:** ${inlineText(to)}`,
      given(
        email.receivedDateTime,
        `**Date:** ${formatDate(email.receivedDateTime)}`
      ),
      cc && `**CC:** ${inlineText(cc)}`,
      bcc && `**BCC:** ${inlineText(bcc)}`,
      given(
        email.importance,
        `**Importance:** ${email.importance || 'normal'}`
      ),
      given(
        email.hasAttachments,
        `**Attachments:** ${email.hasAttachments ? 'Yes' : 'No'}`
      ),
      atFull && `**ID:** \`${email.id}\``,
      atFull &&
        email.conversationId &&
        `**Conversation ID:** \`${email.conversationId}\``,
      atFull &&
        email.internetMessageId &&
        `**Message-ID:** ${codeSpan(email.internetMessageId)}`,
    ].filter(Boolean);
    return `# ${inlineText(email.subject) || '(no subject)'}\n\n${fields.join('\n')}\n\n---\n\n`;
  };

  // Body content
  // F-16, #370: invisible padding (tracking zero-widths, newsletter
  // preheader runs) is removed before the cap, so it can't use up the body
  // budget: stripHtml does it for HTML, cleanBodyText for plain text and
  // bodyPreview. A body that was all padding gets the placeholder.
  let body;
  let placeholder = ''; // shown in place of a body, in words of our own
  let previewNote = '';
  if (verbosity !== VERBOSITY.MINIMAL && email.body) {
    body =
      email.body.contentType === 'html'
        ? stripHtml(email.body.content)
        : cleanBodyText(email.body.content);
    if (!body) placeholder = 'No content';
  } else {
    // Graph's preview is about the first 255 characters: say so, or it reads
    // as the whole message. (#526)
    body = cleanBodyText(email.bodyPreview);
    if (body) {
      previewNote =
        verbosity === VERBOSITY.MINIMAL
          ? '\n\n_(Preview only: `outputVerbosity: standard` shows the body)_'
          : '\n\n_(Preview only: the body was not returned)_';
    } else {
      placeholder =
        verbosity === VERBOSITY.MINIMAL
          ? '_(Body omitted at minimal verbosity)_'
          : 'No content';
    }
  }

  body = body || '';
  // The body is marked as the sender's text, so that nothing in it reads as
  // another message or as part of this layout.
  const asBody = options.forFile ? quoteBlock : fencedBody;

  // Headers if requested
  const headersWith = (listChars) =>
    options.includeHeaders && email.internetMessageHeaders
      ? formatEmailHeaders(
          email.internetMessageHeaders,
          options.includeAllHeaders,
          listChars
        )
      : '';

  // Standard always has a cap, full only when one is given
  const usualCap =
    (atFull ? options.maxFullBodyChars : DEFAULT_LIMITS.maxBodyTruncation) ||
    Infinity;

  const layout = (listChars) => ({
    head: headWith(listChars),
    headers: headersWith(listChars),
  });
  const usual = layout(Infinity);
  const short = once(() => layout(DEFAULT_LIMITS.shortListChars));
  // Counted once: a long thread is rendered at many lengths.
  const total = once(() => characterCount(body));

  return ({ maxBodyChars = Infinity, shortLists = false } = {}) => {
    const { head, headers } = shortLists ? short() : usual;
    const cap = Math.min(usualCap, maxBodyChars);
    const bodyCut = body.length > cap;
    let shown;
    if (bodyCut) {
      // Cut first, so that the cut can't leave the fence open
      const start = clipText(body, { units: cap });
      const cutAt = truncatedAt(start, total());
      shown = asBody(start);
      shown +=
        maxBodyChars === Infinity
          ? bodyTruncationNote(email, cutAt, body, {
              atFull,
              sharedMailbox: options.sharedMailbox,
            })
          : `\n\n_${cutAt}${atFull ? '' : ` id=\`${email.id}\``}_`;
    } else {
      shown = placeholder || asBody(wellFormed(body));
    }
    return {
      text: `${head}${shown}${previewNote}${headers}`,
      bodyCut,
      recipientsCut: head !== usual.head,
      headersCut: headers !== usual.headers,
    };
  };
}

/**
 * Formats a single email for reading (full content)
 * @param {object} email - Email object from Graph API
 * @param {string} verbosity - Verbosity level
 * @param {object} options - Additional options (includeHeaders,
 *   includeAllHeaders, sharedMailbox for hints, maxFullBodyChars to cap the
 *   body at full verbosity; uncapped when omitted, as file exports need; and
 *   forFile, for a Markdown file: the body is a quote there, not a fence)
 * @returns {string} - Formatted Markdown string
 */
function formatEmailContent(email, verbosity, options) {
  return prepareEmailContent(email, verbosity, options)().text;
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

/** Compare header names without changing the spelling shown (#561). */
function headerKey(name) {
  return String(name ?? '').toLowerCase();
}

/**
 * Formats email headers for legal/forensic use
 * @param {Array} headers - Array of header objects
 * @param {boolean} includeAll - Every header with its whole value, for a
 *   file (#491); otherwise the important ones, values cut at 60 characters
 * @param {number} maxChars - Where to stop a long list; see `joinWithin`
 * @returns {string} - Formatted headers section
 */
function formatEmailHeaders(headers, includeAll = false, maxChars = Infinity) {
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
  ].map(headerKey);

  const filteredHeaders = includeAll
    ? headers
    : headers.filter((h) => {
        const name = headerKey(h.name);
        return importantHeaders.some((prefix) => name.startsWith(prefix));
      });

  if (filteredHeaders.length === 0) return '';

  const lines = filteredHeaders.map((h) =>
    headerLine(h, includeAll ? Infinity : 60)
  );
  return `\n\n---\n\n## Email Headers (Legal/Forensic)\n\n${joinWithin(lines, '\n', maxChars)}\n`;
}

/**
 * One email header as a list item. A list, not a table: no way of writing
 * `\|` in a table's code span shows right in marked, remark-gfm and
 * markdown-it alike (#500).
 * @param {{name: string, value: string}} header
 * @param {number} maxLength - Longest value shown
 * @returns {string}
 */
function headerLine({ name, value }, maxLength) {
  const shown = truncateText(oneLine(value), maxLength);
  return `- ${codeSpan(name)}: ${shown ? codeSpan(shown) : '(empty)'}`;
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

// The configured zone can be arbitrary text. Cut it only for display (#444).
function inlineTimeZone(zone) {
  const configured = zone === require('../config').DEFAULT_TIMEZONE;
  return inlineText(configured ? clipText(zone, { units: 40 }) : zone);
}

// A fallback can be arbitrary Graph text. Tables also need tableCell (#587).
const formatDate = (value) => inlineText(formatMoment(value));
const formatDateRangeDay = (value) => inlineText(formatDay(value));
const formatNumber = (value) => value.toLocaleString('en-AU');

/**
 * Formats an email address object
 */
function formatEmailAddress(addr) {
  const name = addr?.name?.trim();
  const address = addr?.address?.trim();
  if (!address) return name || 'Unknown';
  return name ? `${name} <${address}>` : address;
}

/** Address-only lists can still show a name when that's all we have (#564). */
function shortAddress(person) {
  const who = person?.emailAddress;
  return who?.address?.trim() || who?.name?.trim() || '';
}

/**
 * Join as many items as fit in `maxChars`, at least one, and say how many
 * more there are.
 */
function joinWithin(items, separator, maxChars) {
  if (maxChars === Infinity) return items.join(separator);
  const first = [truncateText(items[0], maxChars)];
  let length = first[0].length;
  for (const item of items.slice(1)) {
    length += separator.length + item.length;
    if (length > maxChars) break;
    first.push(item);
  }
  const more = items.length - first.length;
  if (more > 0) first.push(`… and ${more} more`);
  return first.join(separator);
}

/**
 * Formats recipient array to string
 * @param {Array<object>} recipients
 * @param {number} [maxChars] - Where to stop a long list; see `joinWithin`
 */
function formatRecipients(recipients, maxChars = Infinity) {
  if (!recipients || recipients.length === 0) return '';
  const people = recipients.map((r) => formatEmailAddress(r?.emailAddress));
  return joinWithin(people, ', ', maxChars);
}

/**
 * Truncates text to specified length
 */
function truncateText(text, maxLength) {
  if (!text) return '';
  if (text.length <= maxLength) return wellFormed(text);
  return `${clipText(text, { units: maxLength - 3 })}...`;
}

/**
 * Text from someone else (a header, an attachment's name) on one line: line
 * breaks and other control characters become a space.
 * @param {string} text
 * @returns {string}
 */
function oneLine(text) {
  return (
    String(text ?? '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ')
      .trim()
  );
}

/**
 * What Markdown would read as an image, a link or an HTML tag. A `<` that
 * starts a web, mail or email address or a Message-ID in brackets, or that no
 * tag can start with (`3 < 4`), is left alone.
 */
const MARKUP =
  /<(?=[A-Za-z/!?])(?!https?:\/\/|mailto:|[\w.+'=$%#~*&-]+@|\w[\w./+'-]*@)|!\[|\](?=\()/g;

/**
 * How it is written instead. `<` is an entity, because a backslash can become
 * part of a web address in front of it. `asStored` reads these back.
 */
const MARKUP_AS_TEXT = { '<': '&lt;', '![': '!\\[', ']': ']\\' };

/** `text` with that markup written so that Markdown shows it as text. */
function escapeMarkup(text) {
  return text.replace(MARKUP, (found) => MARKUP_AS_TEXT[found]);
}

/** The same for `[name]: address`, which counts only where a block starts. */
const escapeDefinitions = (text) => text.replace(/\](?=:)/g, ']\\');

/** Text whose backticks all belong to code spans, as in "Fix `foo`". */
const WHOLE_CODE_SPANS = /^[^`\\]*(?:`[^`\\]+`(?!`)[^`\\]*)*$/;
/** What Markdown can read before a code span. */
const BEFORE_CODE_SPANS = /<|:\/\/|www\.|mailto:/i;

/**
 * Text from someone else (a subject, a name) for a line of a result or a
 * Markdown file: on one line, and shown as text. Most text, square brackets
 * included, comes back as it was; a backtick is an entity unless the line has
 * only whole code spans and nothing Markdown reads before them. Cut the text
 * to length first; in a table, put the outcome through `tableCell`. Where the
 * text comes first in a paragraph or a list item, use `itemText`, or put
 * something in front, such as the `**` of bold.
 * @param {string} text
 * @returns {string} '' when there is nothing to show
 */
function inlineText(text) {
  const line = oneLine(text);
  const kept = WHOLE_CODE_SPANS.test(line) && !BEFORE_CODE_SPANS.test(line);
  return escapeMarkup(kept ? line : line.replace(/`/g, '&#96;'));
}

/**
 * `inlineText` for the start of a paragraph or a list item, where a link
 * definition could begin.
 * @param {string} text
 * @returns {string}
 */
function itemText(text) {
  return escapeDefinitions(inlineText(text));
}

const AS_STORED = { '&lt;': '<', '&#96;': '`', '!\\[': '![', ']\\': ']' };

/**
 * The text behind what `inlineText` shows, for one copied from a result into
 * a search. Only what `inlineText` writes is changed. Text can hold the same
 * characters itself, so the outcome is a reading of it, not the only one.
 * @param {string} text
 * @returns {string}
 */
function asStored(text) {
  return text?.replace(
    /&lt;(?=[A-Za-z/!?])|&#96;|!\\\[|\]\\(?=\()/g,
    (found) => AS_STORED[found]
  );
}

/** JSON's own escape for the character that ends or starts the markup. */
const MARKUP_IN_JSON = { '<': '\\u003c', '![': '!\\u005b', ']': '\\u005d' };

/**
 * A value as indented JSON for a result. Markup in its strings is escaped the
 * way JSON has for any character, so it parses to the same value.
 * @param {*} value
 * @returns {string}
 */
function jsonText(value) {
  return JSON.stringify(value, null, 2).replace(
    MARKUP,
    (found) => MARKUP_IN_JSON[found]
  );
}

/**
 * Text from someone else as a Markdown quote: every line is marked, so none
 * reads as our own heading or separator, and markup in it shows as text. Web
 * addresses still work as links.
 * @param {string} text
 * @returns {string}
 */
function quoteBlock(text) {
  return escapeDefinitions(escapeMarkup(String(text ?? '')))
    .split(/\r\n?|[\n\v\f\x85\u2028\u2029]/)
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n');
}

/** The most backticks `text` has in a row. */
function longestBacktickRun(text) {
  let longest = 0;
  for (const [run] of text.matchAll(/`+/g)) {
    longest = Math.max(longest, run.length);
  }
  return longest;
}

/**
 * A Markdown code span that `text` can't close or run out of: one line, in
 * more backticks than it has in a row itself.
 * @param {string} text
 * @returns {string}
 */
function codeSpan(text) {
  const line = oneLine(text);
  const fence = '`'.repeat(longestBacktickRun(line) + 1);
  // A backtick at either end needs a space, which Markdown doesn't show.
  const pad = /^`|`$/.test(line) ? ' ' : '';
  return `${fence}${pad}${line}${pad}${fence}`;
}

/**
 * A fenced code block that `text` can't close, with `text` exactly as it is.
 * @param {string} text
 * @returns {string}
 */
function codeBlock(text) {
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1));
  return `${fence}\n${text}\n${fence}`;
}

/**
 * A body in a fence, for a result. The fence is longer than any run of
 * backticks in it, so a run of thousands would triple the length: one over 50
 * is shown shortened, which no ordinary mail has.
 * @param {string} text
 * @returns {string}
 */
function fencedBody(text) {
  return codeBlock(text.replace(/`{51,}/g, `${'`'.repeat(50)}…`));
}

/**
 * Text as one cell of a Markdown table: one line, with every `|` escaped so
 * it can't end the cell. Backslashes in front of a `|` are doubled, or some
 * renderers would read them as escaping each other and not the `|` (#500).
 * Cut the text to length first, so the cut can't split an escape. In a code
 * span, backslashes in front of a `|` show doubled (Markdown has no way round
 * it); a list has no such limit.
 * @param {string} text
 * @returns {string}
 */
function tableCell(text) {
  return oneLine(text).replace(/\\+\|?|\|/g, (run) =>
    run.endsWith('|') ? `${run.slice(0, -1).repeat(2)}\\|` : run
  );
}

const HTML_ENTITIES = {
  // The names HTML also takes in capitals (#421)
  AMP: '&',
  LT: '<',
  GT: '>',
  QUOT: '"',
  COPY: '\u00A9',
  REG: '\u00AE',
  TRADE: '\u2122',
  // A no-break space, so `layoutText` can tell an `&nbsp;` line from an
  // empty one; it shows as a plain space.
  nbsp: '\u00A0',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  // Invisible padding written as entities (#370), decoded with the rest.
  zwj: '\u200D',
  zwnj: '\u200C',
  lrm: '\u200E',
  rlm: '\u200F',
  shy: '\u00AD',
  // The named references mail commonly uses (#414, fifth live pass P2).
  // Names are case-sensitive, as in HTML; any other stays as text.
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
  rsquo: '\u2019',
  lsquo: '\u2018',
  sbquo: '\u201A',
  rdquo: '\u201D',
  ldquo: '\u201C',
  bdquo: '\u201E',
  lsaquo: '\u2039',
  rsaquo: '\u203A',
  laquo: '\u00AB',
  raquo: '\u00BB',
  mdash: '\u2014',
  ndash: '\u2013',
  minus: '\u2212',
  hellip: '\u2026',
  bull: '\u2022',
  middot: '\u00B7',
  dagger: '\u2020',
  Dagger: '\u2021',
  permil: '\u2030',
  prime: '\u2032',
  Prime: '\u2033',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  euro: '\u20AC',
  pound: '\u00A3',
  yen: '\u00A5',
  cent: '\u00A2',
  curren: '\u00A4',
  sect: '\u00A7',
  para: '\u00B6',
  deg: '\u00B0',
  plusmn: '\u00B1',
  times: '\u00D7',
  divide: '\u00F7',
  frac12: '\u00BD',
  frac14: '\u00BC',
  frac34: '\u00BE',
  sup1: '\u00B9',
  sup2: '\u00B2',
  sup3: '\u00B3',
  micro: '\u00B5',
  ordf: '\u00AA',
  ordm: '\u00BA',
  iexcl: '\u00A1',
  iquest: '\u00BF',
  uml: '\u00A8',
  acute: '\u00B4',
  cedil: '\u00B8',
  macr: '\u00AF',
  not: '\u00AC',
  brvbar: '\u00A6',
  larr: '\u2190',
  uarr: '\u2191',
  rarr: '\u2192',
  darr: '\u2193',
  harr: '\u2194',
  hearts: '\u2665',
  spades: '\u2660',
  clubs: '\u2663',
  diams: '\u2666',
  szlig: '\u00DF',
  ETH: '\u00D0',
  eth: '\u00F0',
  THORN: '\u00DE',
  thorn: '\u00FE',
  oelig: '\u0153',
  OElig: '\u0152',
  scaron: '\u0161',
  Scaron: '\u0160',
  yuml: '\u00FF',
  Yuml: '\u0178',
  fnof: '\u0192',
  circ: '\u02C6',
  tilde: '\u02DC',
};
// Latin-1 letters with an accent, &Agrave; to &yuml;: the base letter and
// the combining accent, composed.
const ACCENTS = {
  grave: ['AEIOUaeiou', '\u0300'],
  acute: ['AEIOUYaeiouy', '\u0301'],
  circ: ['AEIOUaeiou', '\u0302'],
  tilde: ['ANOano', '\u0303'],
  uml: ['AEIOUaeiou', '\u0308'],
};
for (const [accent, [letters, mark]] of Object.entries(ACCENTS)) {
  for (const letter of letters) {
    HTML_ENTITIES[letter + accent] = (letter + mark).normalize('NFC');
  }
}
Object.assign(HTML_ENTITIES, {
  aring: '\u00E5',
  Aring: '\u00C5',
  aelig: '\u00E6',
  AElig: '\u00C6',
  ccedil: '\u00E7',
  Ccedil: '\u00C7',
  oslash: '\u00F8',
  Oslash: '\u00D8',
});
/**
 * A named reference (a bounded name, looked up in HTML_ENTITIES) or a decimal
 * or hex numeric one, with or without its semicolon. Each match starts at an
 * `&`, takes one run of characters and never gives any back, so the replace
 * stays linear.
 */
const HTML_ENTITY_RE =
  /&(?:([a-zA-Z][a-zA-Z0-9]{1,31})|#(?:[xX]([0-9a-fA-F]+)|(\d+)))(;?)/g;

/**
 * Whether HTML reads a name without its semicolon (#421): the Latin-1 ones,
 * from the first HTML versions, and never `&apos`.
 */
function semicolonOptional(name) {
  return name !== 'apos' && HTML_ENTITIES[name] <= '\u00FF';
}

/** Only these '<'s can start a tag. Keep comparisons and hearts (#564). */
const TAG_RE = /<(?:(\/?)([a-z][^\s/<>]*)|[!?]|\/(?=[^<>]*>))/gi;

function nextTag(text, pos) {
  TAG_RE.lastIndex = pos;
  return TAG_RE.exec(text);
}

/** Only a quote opening an attribute value can protect a '>' (#564). */
function tagEnd(html, pos, name) {
  // Declarations and malformed closing tags have no attributes.
  while (name && pos < html.length) {
    while (pos < html.length && /[\s/]/.test(html[pos])) pos++;
    if (pos === html.length || /[<>]/.test(html[pos])) return pos;
    // The first character belongs to the name, even '=' (as in tagAttributes).
    pos++;
    while (pos < html.length && !/[\s/=<>]/.test(html[pos])) pos++;
    while (pos < html.length && /\s/.test(html[pos])) pos++;
    if (html[pos] !== '=') continue;
    pos++;
    while (pos < html.length && /\s/.test(html[pos])) pos++;
    const quote = html[pos];
    if (quote === '"' || quote === "'") {
      // Stop before the next possible tag, so an unclosed value never
      // scans through later tags. Comparisons like "a < b" are fine (#564).
      let close = pos + 1;
      let firstGt = -1;
      while (close < html.length && html[close] !== quote) {
        if (html[close] === '<' && /[a-z/!?]/i.test(html[close + 1])) break;
        if (html[close] === '>' && firstGt === -1) firstGt = close;
        close++;
      }
      if (html[close] !== quote) break;
      // A quote starting a word after '>' can belong to the link text (#564).
      if (firstGt !== -1 && !endsTagName(html[close + 1])) return firstGt;
      pos = close + 1;
    } else {
      while (pos < html.length && !/[\s<>]/.test(html[pos])) pos++;
    }
  }
  while (pos < html.length && !/[<>]/.test(html[pos])) pos++;
  return pos;
}

/** Never rescan a quoted run, even if the tag itself never ends (#564). */
function* tags(text) {
  let pos = 0;
  let match;
  while ((match = nextTag(text, pos))) {
    const { index } = match;
    const gt = tagEnd(text, index + match[0].length, match[2]);
    if (text[gt] === '>') {
      pos = gt + 1;
      yield { index, end: pos, slash: match[1], name: match[2] };
    } else {
      pos = gt;
      yield { index, end: index + 1 };
    }
  }
}

/**
 * Remove each tag, keeping its layout mark if it has one. For a nested
 * fragment such as `<scr<script>ipt>` or an unterminated tag, drop just
 * its opening '<'. A stray '<' joined to a name when a tag goes mustn't
 * reassemble into markup either (#564).
 */
function removeTags(text, mark) {
  let out = '';
  let copied = 0;
  let plain = true;
  for (const { index, end, slash, name } of tags(text)) {
    out += text.slice(copied, index);
    if (name) {
      plain = false;
      out += mark(text.slice(index, end), slash, name);
    }
    copied = end;
  }
  out += text.slice(copied);
  // Consume the whole run even on a miss, so many literal '<'s stay linear.
  const marked = out.replace(
    /<+(\/?[a-z]|[!?])?/gi,
    (run, start) => start || run
  );
  return { marked, plain };
}

/**
 * Elements whose content is never body text (#414): CSS, scripts, the
 * document head and title, MSO `<xml>` settings and inert templates.
 */
const HIDDEN_ELEMENTS = ['style', 'script', 'head', 'title', 'xml', 'template'];

/** Whether `ch` ends a tag name: whitespace, `/`, `>` or the end. */
function endsTagName(ch) {
  return ch === undefined || ch === '/' || ch === '>' || /\s/.test(ch);
}

/**
 * `indexOf` for a scan that only moves forward: each needle's last answer is
 * kept, and reused while the scan hasn't passed it (a miss stays a miss).
 * With non-decreasing `from` values each needle crosses the text once, so
 * many unterminated openers can't make the scan quadratic.
 * @param {string} text
 * @returns {(needle: string, from: number) => number}
 */
function forwardFinder(text) {
  const last = new Map();
  return (needle, from) => {
    const hit = last.get(needle);
    if (hit !== undefined && (hit === -1 || hit >= from)) return hit;
    const found = text.indexOf(needle, from);
    last.set(needle, found);
    return found;
  };
}

/**
 * Removes markup that is never shown as text, before tags are stripped and
 * before the body cap (#414), in one forward scan (linear time):
 * - comments, MSO conditional comments (`<!--[if mso]>…<![endif]-->`)
 *   included, so CSS hidden in them can't fill the body budget. A comment
 *   ends at the first `-->` or `--!>`, as in browsers; a `-->` straight after it
 *   (whitespace between) goes too, for a comment that comments out another.
 *   An unterminated comment ends at the next `>` (only the `<!--` goes when
 *   there is none), so it can't swallow the body;
 * - `<style>`, `<script>`, `<head>`, `<title>`, `<xml>` and `<template>`
 *   with their content, a self-closing slash ignored (none is a void
 *   element). One with no closing tag loses only its opening tag;
 *   a `<head>` with no `</head>` ends at `<body`.
 * Downlevel-revealed content (`<![if !mso]>…<![endif]>`,
 * `<!--[if !mso]><!-->…<!--<![endif]-->`) is shown by every other client,
 * so it is kept: its markers are ordinary tags to `removeTags`.
 * @param {string} html
 * @returns {string}
 */
function removeHiddenMarkup(html) {
  // ASCII-only lowering keeps every index the same as in `html`.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const find = forwardFinder(lower);

  const findTag = (prefix, from) => {
    let at = find(prefix, from);
    while (at !== -1 && !endsTagName(lower[at + prefix.length])) {
      at = find(prefix, at + 1);
    }
    return at;
  };

  const commentEnd = (lt) => {
    const start = lt + 4;
    if (lower[start] === '>') return start + 1; // <!-->
    if (lower.startsWith('->', start)) return start + 2; // <!--->
    // `--!>` also ends a comment in browsers; the earlier of the two wins.
    const dash = find('-->', start);
    const bang = find('--!>', start);
    const useBang = bang !== -1 && (dash === -1 || bang < dash);
    const close = useBang ? bang : dash;
    if (close === -1) {
      const gt = find('>', start);
      return gt === -1 ? start : gt + 1;
    }
    let end = close + (useBang ? 4 : 3);
    let k = end;
    while (k < lower.length && /\s/.test(lower[k])) k++;
    if (lower.startsWith('-->', k)) end = k + 3;
    return end;
  };

  const elementEnd = (boundary, name) => {
    // Even a malformed opener or close ends at the next '>' here (#414).
    const gt = find('>', boundary);
    if (gt === -1) return -1;
    // None of these is a void element, so HTML ignores a self-closing
    // slash (`<script src=…/>` still runs to `</script>`).
    const close = findTag(`</${name}`, gt + 1);
    if (name === 'head') {
      const body = findTag('<body', gt + 1);
      if (body !== -1 && (close === -1 || body < close)) return body;
    }
    if (close === -1) return gt + 1; // unclosed: drop the opening tag only
    const closeGt = find('>', tagEnd(lower, close + 2 + name.length, name));
    return closeGt === -1 ? lower.length : closeGt + 1;
  };

  let out = '';
  let copied = 0;
  let pos = 0;
  let match;
  while ((match = nextTag(lower, pos))) {
    const lt = match.index;
    let end = -1;
    if (lower.startsWith('<!--', lt)) {
      end = commentEnd(lt);
    } else {
      const [, slash, name] = match;
      const afterName = lt + match[0].length;
      pos = tagEnd(lower, afterName, name);
      // A script or style can itself contain what looks like a tag or
      // comment. Jump straight to its close (#414, #564).
      if (
        !slash &&
        HIDDEN_ELEMENTS.includes(name) &&
        endsTagName(lower[afterName])
      ) {
        end = elementEnd(pos, name);
      }
    }
    if (end === -1) continue;
    out += html.slice(copied, lt);
    copied = pos = end;
  }
  return out + html.slice(copied);
}

/**
 * One entity, decoded as a browser shows it (#414, fifth live pass P2; #421):
 * - a name in HTML_ENTITIES; any other stays as text. Without its semicolon
 *   it is read only where HTML would in an attribute too, not before `=`, a
 *   letter or a digit, so an address in the text keeps `&copy=2`. (In text a
 *   browser reads even that as ©.)
 * - a number, astral emoji (`&#127945;`) included, and &#128;–&#159; as
 *   windows-1252. U+FFFD for NUL, surrogates and anything past U+10FFFF.
 *   Nothing for a control character other than white space: it shows as
 *   nothing, and the layout marks are controls, so a reference can't fake one.
 */
function decodeEntity(entity, name, hex, dec, semicolon, offset, text) {
  if (name) {
    if (!Object.hasOwn(HTML_ENTITIES, name)) return entity;
    // The name ran as far as letters and digits go
    const read =
      semicolon ||
      (semicolonOptional(name) && text[offset + entity.length] !== '=');
    return read ? HTML_ENTITIES[name] : entity;
  }
  let cp = hex ? parseInt(hex, 16) : Number(dec);
  if (cp >= 0x80 && cp <= 0x9f) cp = WINDOWS_1252[cp - 0x80];
  if (cp === null) return '';
  if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return '\uFFFD';
  }
  if (cp === 0x0c) return ' '; // a form feed is white space in HTML
  const control = cp < 0x20 || cp === 0x7f;
  if (control && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) return '';
  return String.fromCodePoint(cp);
}

/**
 * Strips HTML tags (simple implementation), in linear time.
 * Comments, CSS, scripts and the head go first, content and all
 * (`removeHiddenMarkup`, #414). Layout tags then leave a mark
 * (`markLayout`) and every tag goes (`removeTags`). Entities are decoded
 * after tag removal, in a single pass, so `&amp;lt;` becomes `&lt;`, not
 * `<`, and `&amp;#8203;` stays the text `&#8203;`. Invisible preheader
 * padding goes (`stripZeroWidth`, #370), the marks and whitespace become
 * the text's line breaks and spaces (`layoutText`), blank runs are tidied
 * (`cleanBodyText`) and, as HTML whitespace at the ends means nothing, the
 * result is trimmed.
 */
function stripHtml(html) {
  if (!html) return '';
  const visible = removeHiddenMarkup(html.replace(LAYOUT_MARK_RE, ''));
  // A body with no tags at all (alerts, cron mail sent as text/html) has
  // nothing to lay out by: its line breaks are kept, as plain text (review).
  const { marked, plain } = markLayout(visible);
  // Line breaks inside <pre> stay as MARK.PRE_NEWLINE through
  // cleanBodyText, so its blank-line tidy can't squeeze them.
  return cleanBodyText(
    layoutText(stripZeroWidth(marked.replace(HTML_ENTITY_RE, decodeEntity)), {
      keepLineBreaks: plain,
    })
  )
    .replace(PRE_NEWLINE_RE, '\n')
    .trim();
}

/**
 * Marks `stripHtml` puts where layout tags stood (#414): control characters
 * no email text uses, removed from the input first so the source can't
 * fake one.
 */
const MARK = {
  BR: '\u0001', // a line break, always
  BLOCK: '\u0002', // ends a line that has text in it
  PARA: '\u0003', // as BLOCK, then a blank line
  CELL: '\u0004', // a space between table cells
  PRE_OPEN: '\u0005',
  PRE_CLOSE: '\u0006',
  PRE_NEWLINE: '\u0007', // a line break inside <pre>, restored last
  // A list item (#414, P11): as BLOCK, then its bullet before the next
  // text. ITEM_LEVEL marks after it indent the bullet one level each, and
  // digit marks (ITEM_DIGIT + 0–9) make it "N. " in place of "- ".
  ITEM: '\u0008',
  ITEM_LEVEL: '\u000E',
  // `</li>` or a list's end: a bullet still waiting for text is dropped, so
  // an icon-only item lends it to nothing after it (review).
  ITEM_END: '\u000F',
  ITEM_DIGIT: 0x10, // code point of the mark for digit 0 (to 0x19 for 9)
  // After ITEM, before its digits (Q2): the number's style, when not
  // decimal, and its sign. ITEM_NO_MARKER (`list-style-type: none`) takes no
  // digits.
  ITEM_LOWER_ALPHA: '\u001A',
  ITEM_UPPER_ALPHA: '\u001B',
  ITEM_LOWER_ROMAN: '\u001C',
  ITEM_UPPER_ROMAN: '\u001D',
  ITEM_NO_MARKER: '\u001E',
  ITEM_MINUS: '\u001F',
  // Where a list opens and closes, so a nested list's end restores the
  // enclosing item's hanging indent (I2): DEL and a C1 control, which no
  // reference can decode to (decodeEntity).
  LIST_OPEN: '\u007F',
  LIST_CLOSE: '\u0080',
};
// The marks are control characters on purpose: never tab, line feed or
// carriage return, and a reference to one is dropped (decodeEntity).
// eslint-disable-next-line no-control-regex
const LAYOUT_MARK_RE = /[\u0001-\u0008\u000E-\u001F\u007F\u0080]/g;
// eslint-disable-next-line no-control-regex
const PRE_NEWLINE_RE = /\u0007/g;

/**
 * Block-level elements: a line break where each one opens and closes, as a
 * browser starts a new line there (#414, fourth live pass N1). Any element
 * not listed (span, a, b, i, strong, em, font, img, …) is inline, and the
 * text on either side joins, as it does on screen.
 */
const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'caption',
  'center',
  'dd',
  'details',
  'dialog',
  'dir',
  'div',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'legend',
  'li',
  'main',
  'menu',
  'nav',
  'section',
  'summary',
  'tbody',
  'tfoot',
  'thead',
  'tr',
]);
/** Blocks that end with a blank line after them (they open with a line break). */
const PARA_TAGS = new Set(['p', 'table', 'ul', 'ol', 'dl']);

/** The mark for one tag, or nothing if it has none. */
function layoutMark(slash, name) {
  if (name === 'br') return MARK.BR;
  if (name === 'td' || name === 'th') return MARK.CELL;
  if (name === 'pre') return slash ? MARK.PRE_CLOSE : MARK.PRE_OPEN;
  if (PARA_TAGS.has(name)) return slash ? MARK.PARA : MARK.BLOCK;
  if (BLOCK_TAGS.has(name)) return MARK.BLOCK;
  return '';
}

/**
 * A tag's attributes, read as HTML reads them (Q2): names lower-cased,
 * values double-quoted, single-quoted or bare, the first of a repeated name
 * kept, so `type=` inside another attribute's quoted value is not one. One
 * forward scan of the tag (linear); a quote with no closing one runs to the
 * tag's end.
 * @param {string} tag - One complete tag, `<…>`
 * @returns {Map<string, string>}
 */
function tagAttributes(tag) {
  const attrs = new Map();
  const n = tag.length - 1; // the closing '>'
  const space = (ch) => /\s/.test(ch);
  let i = 1;
  while (i < n && !space(tag[i]) && tag[i] !== '/') i++; // the tag name
  while (i < n) {
    while (i < n && (space(tag[i]) || tag[i] === '/')) i++;
    if (i >= n) break;
    let j = i + 1; // a name may start with '='
    while (j < n && !space(tag[j]) && tag[j] !== '/' && tag[j] !== '=') j++;
    const name = tag.slice(i, j).toLowerCase();
    let k = j;
    while (k < n && space(tag[k])) k++;
    let value = '';
    if (tag[k] === '=') {
      k++;
      while (k < n && space(tag[k])) k++;
      const quote = tag[k];
      if (quote === '"' || quote === "'") {
        let close = tag.indexOf(quote, k + 1);
        if (close === -1 || close > n) close = n;
        value = tag.slice(k + 1, close);
        k = close + 1;
      } else {
        const from = k;
        while (k < n && !space(tag[k])) k++;
        value = tag.slice(from, k);
      }
      j = k;
    }
    if (!attrs.has(name)) attrs.set(name, value);
    i = j;
  }
  return attrs;
}

/**
 * An integer attribute (`start`, `value`), as HTML parses one: leading
 * spaces, a sign, then digits. Null when there is none, or more than nine
 * digits.
 */
function integerAttribute(value) {
  const match = /^\s*([+-]?)(\d{1,9})(?!\d)/.exec(value ?? '');
  if (!match) return null;
  return match[1] === '-' ? -Number(match[2]) : Number(match[2]);
}

/** `<ol type>` values (case-sensitive, as in HTML). */
const OL_TYPE_STYLES = {
  1: 'decimal',
  a: 'lower-alpha',
  A: 'upper-alpha',
  i: 'lower-roman',
  I: 'upper-roman',
};
/** `<ul type>` values (any case). */
const UL_TYPE_STYLES = {
  disc: 'bullet',
  circle: 'bullet',
  square: 'bullet',
  none: 'none',
};
/** The CSS `list-style-type` keywords shown: anything else is the list's default. */
const CSS_LIST_STYLES = {
  decimal: 'decimal',
  'lower-alpha': 'lower-alpha',
  'lower-latin': 'lower-alpha',
  'upper-alpha': 'upper-alpha',
  'upper-latin': 'upper-alpha',
  'lower-roman': 'lower-roman',
  'upper-roman': 'upper-roman',
  none: 'none',
  disc: 'bullet',
  circle: 'bullet',
  square: 'bullet',
};

/** CSS keywords any property takes, which name no list style. */
const CSS_WIDE_KEYWORDS = new Set([
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
]);

/** `table[key]` for a key it has itself, else undefined. */
function own(table, key) {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * The style a list's items get (Q2): `bullet`, `none`, `decimal`,
 * `lower-alpha`, `upper-alpha`, `lower-roman` or `upper-roman`. CSS in the
 * `style` attribute wins over `type`, and the last declaration wins; a
 * `list-style` shorthand counts when it names a style. An unknown style is
 * the list's default (decimal for `<ol>`, a bullet for `<ul>`). Deliberately
 * simpler than CSS: a shorthand naming no style changes nothing.
 * @param {string} name - `ol` or `ul`
 * @param {Map<string, string>} attrs
 * @returns {string}
 */
function listStyle(name, attrs) {
  const fallback = name === 'ol' ? 'decimal' : 'bullet';
  const type = (attrs.get('type') ?? '').trim();
  let style =
    name === 'ol'
      ? own(OL_TYPE_STYLES, type)
      : own(UL_TYPE_STYLES, type.toLowerCase());
  for (const declaration of (attrs.get('style') ?? '').split(';')) {
    const colon = declaration.indexOf(':');
    if (colon === -1) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration
      .slice(colon + 1)
      .toLowerCase()
      .replace(/!\s*important\s*$/, '')
      .trim();
    if (property === 'list-style-type') {
      // An empty value is invalid CSS, and `inherit` and the like are
      // left to the list's own default or `type`.
      if (value && !CSS_WIDE_KEYWORDS.has(value)) {
        style = own(CSS_LIST_STYLES, value) ?? fallback;
      }
    } else if (property === 'list-style') {
      const words = value.split(/\s+/);
      const named = words.find((w) => w !== 'none' && own(CSS_LIST_STYLES, w));
      if (named) style = CSS_LIST_STYLES[named];
      else if (words.includes('none')) style = 'none';
    }
  }
  return style ?? fallback;
}

/**
 * How many items each list owns, by the order the lists open, for
 * `reversed` (Q2): one pass over the tags, nesting as `markLayout` does.
 * @param {string} html
 * @returns {number[]}
 */
function countListItems(html) {
  const counts = [];
  const open = [];
  for (const { slash, name: rawName } of tags(html)) {
    const name = rawName?.toLowerCase();
    if (name === 'ul' || name === 'ol') {
      if (slash) open.pop();
      else {
        open.push(counts.length);
        counts.push(0);
      }
    } else if (name === 'li' && !slash && open.length > 0) {
      counts[open[open.length - 1]]++;
    }
  }
  return counts;
}

/**
 * One list, as `markLayout` tracks it: its style and its next number,
 * from `start` (an `<ol>`'s), counting down if `reversed`.
 * @param {string} tag
 * @param {string} name - `ol` or `ul`
 */
function openList(tag, name) {
  const attrs = tagAttributes(tag);
  const ordered = name === 'ol';
  const reversed = ordered && attrs.has('reversed');
  const start = ordered ? integerAttribute(attrs.get('start')) : null;
  return {
    ordered,
    style: listStyle(name, attrs),
    reversed,
    next: start ?? 1,
    hasStart: start !== null,
  };
}

/** Deepest indent a list item's bullet gets, in levels of two spaces. */
const MAX_LIST_INDENT = 8;

/** The style marks for a list's numbers (decimal has none). */
const STYLE_MARKS = {
  decimal: '',
  'lower-alpha': MARK.ITEM_LOWER_ALPHA,
  'upper-alpha': MARK.ITEM_UPPER_ALPHA,
  'lower-roman': MARK.ITEM_LOWER_ROMAN,
  'upper-roman': MARK.ITEM_UPPER_ROMAN,
};

/** The marks that open one list item (`MARK.ITEM`), from its `<li>` tag. */
function itemMarks(lists, tag) {
  const list = lists[lists.length - 1];
  // Capped, so deeply nested lists can't make the output quadratic.
  const depth = Math.min(lists.length - 1, MAX_LIST_INDENT);
  const levels = MARK.ITEM_LEVEL.repeat(Math.max(0, depth));
  if (!list || list.style === 'bullet') return MARK.ITEM + levels;
  if (list.style === 'none') return MARK.ITEM + levels + MARK.ITEM_NO_MARKER;
  if (list.ordered && tag.length > 4) {
    const value = integerAttribute(tagAttributes(tag).get('value'));
    if (value !== null) list.next = value;
  }
  const number = list.next;
  list.next += list.reversed ? -1 : 1;
  const digits = String(Math.abs(number)).replace(/\d/g, (d) =>
    String.fromCharCode(MARK.ITEM_DIGIT + Number(d))
  );
  return (
    MARK.ITEM +
    levels +
    STYLE_MARKS[list.style] +
    (number < 0 ? MARK.ITEM_MINUS : '') +
    digits
  );
}

/**
 * Puts a mark (`MARK`) in place of each layout tag. A list nested in
 * another list (inside its `<li>`) closes with a line break, not a blank
 * line, as browsers give nested lists no margin (review). Each `<li>` gets
 * its marker (P11, Q2): "- ", or in an `<ol>` its number from `start`,
 * `reversed` and `<li value>`, in the list's style ("1. ", "a. ", "iv. ",
 * none), indented two spaces per level of nesting.
 */
function markLayout(html) {
  const lists = [];
  // Only a reversed list needs its items counted first.
  const counts = /reversed/i.test(html) ? countListItems(html) : null;
  let opened = 0;
  return removeTags(html, (tag, slash, rawName) => {
    const name = rawName.toLowerCase();
    if (name === 'ul' || name === 'ol') {
      if (!slash) {
        const list = openList(tag, name);
        if (list.reversed && !list.hasStart) list.next = counts[opened];
        opened++;
        lists.push(list);
        return MARK.LIST_OPEN + MARK.BLOCK;
      }
      // A closing tag with no list open closes nothing.
      const close = lists.pop() ? MARK.LIST_CLOSE : '';
      return (
        MARK.ITEM_END + close + (lists.length > 0 ? MARK.BLOCK : MARK.PARA)
      );
    }
    if (name === 'li') {
      return slash ? MARK.ITEM_END + MARK.BLOCK : itemMarks(lists, tag);
    }
    return layoutMark(slash, name);
  });
}

/** Spaces a browser collapses, and the no-break and padding spaces. */
const LAYOUT_SPACE = new Set([' ', '\t', ' ', ' ', ' ', '　']);
for (let cp = 0x2000; cp <= 0x200a; cp++) {
  LAYOUT_SPACE.add(String.fromCharCode(cp));
}

/** Whether `ch` is one of the `MARK` characters (PRE_NEWLINE aside). */
function isMark(ch) {
  return (
    (ch >= '\u0001' && ch <= '\u0006') ||
    ch === MARK.ITEM ||
    (ch >= MARK.ITEM_LEVEL && ch <= MARK.ITEM_MINUS) ||
    ch === MARK.LIST_OPEN ||
    ch === MARK.LIST_CLOSE
  );
}

/** What each style mark after `MARK.ITEM` says about the item's number. */
const MARK_STYLES = {
  [MARK.ITEM_LOWER_ALPHA]: 'lower-alpha',
  [MARK.ITEM_UPPER_ALPHA]: 'upper-alpha',
  [MARK.ITEM_LOWER_ROMAN]: 'lower-roman',
  [MARK.ITEM_UPPER_ROMAN]: 'upper-roman',
};

/** Adds one of the marks after `MARK.ITEM` to the item it describes. */
function addItemMark(item, ch) {
  if (!item) return;
  const code = ch.charCodeAt(0);
  if (ch === MARK.ITEM_LEVEL) item.level++;
  else if (ch === MARK.ITEM_NO_MARKER) item.noMarker = true;
  else if (ch === MARK.ITEM_MINUS) item.number += '-';
  else if (code <= MARK.ITEM_DIGIT + 9) {
    item.number += String(code - MARK.ITEM_DIGIT);
  } else item.style = MARK_STYLES[ch];
}

const ROMAN_NUMERALS = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
];

/**
 * An item's number in its list's style (Q2): letters run a … z, aa, ab …
 * and numerals i to mmmcmxcix, as in CSS; outside that (zero, negative, past
 * 3999 for numerals) the number is decimal, as browsers show it.
 * @param {number} number
 * @param {string} [style]
 * @returns {string}
 */
function itemLabel(number, style) {
  let label = '';
  if (style?.endsWith('alpha') && number >= 1) {
    for (let n = number; n > 0; n = Math.floor((n - 1) / 26)) {
      label = String.fromCharCode(97 + ((n - 1) % 26)) + label;
    }
  } else if (style?.endsWith('roman') && number >= 1 && number <= 3999) {
    let n = number;
    for (const [value, numeral] of ROMAN_NUMERALS) {
      for (; n >= value; n -= value) label += numeral;
    }
  } else {
    return String(number);
  }
  return style.startsWith('upper') ? label.toUpperCase() : label;
}

/** A list item's marker, from what its marks said: its indent included. */
function bullet(item) {
  const indent = '  '.repeat(item.level);
  if (item.noMarker) return indent;
  if (!item.number) return `${indent}- `;
  return `${indent}${itemLabel(Number(item.number), item.style)}. `;
}

/**
 * Turns marks and whitespace into the text's line breaks and spaces, as a
 * browser lays them out (#414, N1, P11), in one linear pass. Each run of
 * marks and whitespace between two pieces of text becomes:
 * - line breaks, if a mark breaks the line there: a `<br>` always adds
 *   one; a block boundary or list item ends a line only if it has text (so
 *   nested blocks add one, not one each), and `</p>`, `</pre>` (I1),
 *   `</table>` and lists leave a blank line (line breaks a `<pre>` ends
 *   with count towards it). A line holding only `&nbsp;` counts as text, so
 *   an `&nbsp;` spacer block keeps paragraphs apart;
 * - else one space, if it had any space, source line break or cell
 *   boundary (empty cells, `&nbsp;`, indentation and a paragraph
 *   hard-wrapped in the source collapse, as on screen), and only between
 *   two pieces of text on one line (Q1);
 * - else nothing.
 * Lines therefore carry no leading or trailing spaces, except a list
 * item's indent: its marker ("- ", "N. ", "a. ", "iv. " or none, two spaces
 * per nesting level) goes before the item's first text, and the item's
 * later lines, a `<pre>`'s and those after a nested list included, are
 * indented to line up under that text (I2). Inside `<pre>`,
 * the source's spaces and line breaks are kept as they are, blank lines
 * too.
 *
 * Deliberately simpler than a browser (review): every `</p>` leaves a blank
 * line, though Outlook's `<p class=MsoNormal>` paragraphs have no margin
 * and show as single lines, and `&nbsp;` collapses like a space, so
 * `&nbsp;` indentation and alignment are not kept. Both read well enough
 * as plain text.
 * With `keepLineBreaks` (a body with no tags), a run's source line breaks
 * stay line breaks (two or more make one blank line), as in plain text.
 * @param {string} text - Tag-free text with marks
 * @param {{keepLineBreaks?: boolean}} [options]
 * @returns {string}
 */
function layoutText(text, { keepLineBreaks = false } = {}) {
  const source = text.replace(/\r\n?/g, '\n');
  const n = source.length;
  let out = '';
  let pre = 0;
  // Whether the output's current line has something on it.
  let lineOpen = false;
  // The list item whose bullet goes before the next text, if any.
  let item = null;
  // Inside an item, the indent that lines its later lines up under its
  // text (I2); empty outside one.
  let hang = '';
  // Each open list's current item hang, so the end of a nested list
  // restores the enclosing item's.
  const hangs = [];
  // The line breaks the last text inside <pre> ended with (up to 2).
  let preTail = 0;
  const inRun = (ch) =>
    isMark(ch) || (pre === 0 && (ch === '\n' || LAYOUT_SPACE.has(ch)));
  let i = 0;
  while (i < n) {
    let j = i;
    while (j < n && !inRun(source[j])) j++;
    if (j > i) {
      const chunk = source.slice(i, j);
      if (item) {
        const marker = bullet(item);
        out += marker;
        hang = ' '.repeat(marker.length);
        if (hangs.length > 0) hangs[hangs.length - 1] = hang;
        item = null;
      } else if (!lineOpen && !(pre > 0 && chunk[0] === '\n')) {
        out += hang;
      }
      if (pre === 0) {
        out += chunk;
      } else if (hang) {
        // Every line of a <pre> in an item hangs too, its own spaces kept;
        // an empty line stays empty.
        out += chunk.replace(
          /\n([^\n])?/g,
          (_m, next) => MARK.PRE_NEWLINE + (next ? hang + next : '')
        );
      } else {
        out += chunk.replace(/\n/g, MARK.PRE_NEWLINE);
      }
      lineOpen = source[j - 1] !== '\n';
      preTail = 0;
      while (
        pre > 0 &&
        preTail < 2 &&
        chunk[chunk.length - 1 - preTail] === '\n'
      ) {
        preTail++;
      }
    }
    if (j >= n) break;

    let breaks = 0;
    let sourceBreaks = 0;
    let spaced = false;
    let open = lineOpen;
    let openedPre = false;
    let closedPre = false;
    let k = j;
    for (; k < n && inRun(source[k]); k++) {
      const ch = source[k];
      if (!isMark(ch)) {
        // A source line break is a space on screen (P11).
        spaced = true;
        if (ch === '\n') sourceBreaks++;
        // &nbsp; and the like are visible text to a line, unlike spaces.
        if (ch !== ' ' && ch !== '\t' && ch !== '\n') open = true;
      } else if (ch === MARK.BR) {
        breaks++;
        open = false;
      } else if (ch === MARK.CELL) {
        spaced = true;
      } else if (ch === MARK.ITEM_END) {
        item = null;
        hang = '';
        if (hangs.length > 0) hangs[hangs.length - 1] = '';
      } else if (ch === MARK.LIST_OPEN) {
        hangs.push('');
      } else if (ch === MARK.LIST_CLOSE) {
        hangs.pop();
        hang = hangs.length > 0 ? hangs[hangs.length - 1] : '';
      } else if (ch >= MARK.ITEM_LEVEL) {
        addItemMark(item, ch);
      } else {
        if (open) {
          breaks++;
          open = false;
        }
        if (ch === MARK.ITEM) {
          item = { level: 0, number: '' };
          hang = '';
        }
        if (ch === MARK.PARA) breaks = Math.max(breaks, 2);
        if (ch === MARK.PRE_OPEN) {
          pre++;
          openedPre = true;
        } else if (ch === MARK.PRE_CLOSE && pre > 0) {
          // A blank line after it, as after </p> (I1).
          pre--;
          closedPre = true;
          breaks = Math.max(breaks, 2);
        }
      }
    }
    if (keepLineBreaks) breaks = Math.max(breaks, sourceBreaks);
    // The line breaks a closed <pre> ended with count towards that blank
    // line: a browser shows no empty line for the last one (Q1).
    if (closedPre) breaks = Math.min(breaks, 2) - preTail;
    // A browser drops the line break straight after <pre>.
    if (openedPre && pre > 0 && source[k] === '\n') k++;
    if (breaks > 0) {
      out += breaks > 1 ? '\n\n' : '\n';
      lineOpen = false;
    } else if (
      spaced &&
      !item &&
      lineOpen &&
      k < n &&
      !(pre > 0 && source[k] === '\n')
    ) {
      // A space only between two pieces of text on one line (Q1): never at
      // the start or the end of one.
      out += ' ';
    }
    i = k;
  }
  return out;
}

// Invisible characters mailers use as padding (F-16, #370): soft hyphen,
// combining grapheme joiner, Mongolian vowel separator, zero-width space,
// non-joiner and joiner, LRM/RLM, word joiner and invisible operators, BOM.
// Patterns, not class contents: CGJ is a combining mark, so it sits outside
// the class (eslint no-misleading-character-class).
const INVISIBLE =
  '(?:[\\u00AD\\u180E\\u200B-\\u200F\\u2060-\\u2064\\uFEFF]|\\u034F)';
// The ones real text can need: a lone ZWNJ, ZWJ or CGJ between two letters,
// marks or emoji (Persian and Indic words, emoji ZWJ sequences) is kept.
const JOINER = '(?:[\\u200C\\u200D]|\\u034F)';
// Horizontal spaces, including the no-break and figure spaces padding mixes in.
const HSPACE = ' \\t\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u3000';
// Two or more invisible characters, with any spaces between and after them.
// The two sets are disjoint and a match can only start on an invisible
// character, so this stays linear.
const PADDING_RUN_RE = new RegExp(
  `${INVISIBLE}(?:[${HSPACE}]*${INVISIBLE})+[${HSPACE}]*`,
  'gu'
);
const HSPACE_ONE = new RegExp(`[${HSPACE}]`, 'u');
const LINE_EDGE_ONE = new RegExp(`[${HSPACE}\\n\\r]`, 'u');
const BLANK_LINE_RE = new RegExp(`^[${HSPACE}]+$`, 'gmu');
const ALWAYS_INVISIBLE_RE =
  /[\u00AD\u180E\u200B\u200E\u200F\u2060-\u2064\uFEFF]/g;
// Letters, marks (which include the emoji variation selector U+FE0F and
// viramas) and emoji; before a joiner, also a skin-tone modifier. A joiner
// right after a mark is kept whatever follows (Malayalam chillu: consonant,
// virama, ZWJ, then often a space).
const JOINABLE = '\\p{L}\\p{M}\\p{Extended_Pictographic}';
const STRAY_JOINER_RE = new RegExp(
  `(?<![${JOINABLE}\\p{Emoji_Modifier}])${JOINER}|(?<!\\p{M})${JOINER}(?![${JOINABLE}])`,
  'gu'
);

/**
 * Removes invisible padding characters and their HTML entity forms (F-16,
 * #370). Mailers inject hundreds of these (Gmail-clipping workarounds,
 * newsletter preheader padding such as CGJ, space, ZWNJ, space, repeated):
 * they say nothing and used to fill most of read-email's 2,000-character
 * body budget.
 *
 * - A run of two or more, with any spaces between, becomes one space where
 *   it separated two words, otherwise nothing.
 * - Soft hyphens, zero-width spaces, LRM/RLM, word joiners, invisible
 *   operators and BOMs are removed wherever they are.
 * - A lone ZWNJ, ZWJ or CGJ is kept between two letters, marks or emoji
 *   (Persian and Indic words, emoji ZWJ sequences), and straight after a
 *   combining mark whatever follows (a Malayalam chillu, a word-final virama
 *   with ZWNJ); removed elsewhere.
 *
 * Characters only: entity forms are decoded by `stripHtml`, as plain text is
 * not HTML.
 * @param {string} text
 * @returns {string}
 */
function stripZeroWidth(text) {
  if (!text) return text;
  return text
    .replace(PADDING_RUN_RE, (run, offset, whole) => {
      if (!HSPACE_ONE.test(run)) return '';
      const atEdge = (ch) => ch === undefined || LINE_EDGE_ONE.test(ch);
      return atEdge(whole[offset - 1]) || atEdge(whole[offset + run.length])
        ? ''
        : ' ';
    })
    .replace(ALWAYS_INVISIBLE_RE, '')
    .replace(STRAY_JOINER_RE, '');
}

/**
 * Body text as read-email shows it, before the length cap: line endings made
 * `\n`, invisible padding removed (`stripZeroWidth`), lines left holding only
 * spaces emptied, no more than one blank line in a row, and blank lines at
 * the start and whitespace at the end dropped. Spacing inside lines, the
 * first line's indent included, is kept, so plain-text layout survives.
 * @param {string} text
 * @returns {string}
 */
function cleanBodyText(text) {
  if (!text) return text;
  return stripZeroWidth(text.replace(/\r\n?/g, '\n'))
    .replace(BLANK_LINE_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+/, '')
    .trimEnd();
}

/** Cut before escaping, as the same preview can go in a quote or a table. */
function bodyPreviewLine(text, limit = DEFAULT_LIMITS.bodyPreviewLength) {
  return oneLine(truncateText(cleanBodyText(text), limit));
}

// Some spreadsheet locales may also read full-width signs as formulas.
const FORMULA_CHARS = '=+\\-@＝＋－＠';
const FORMULA_AT_START = new RegExp(`^[${FORMULA_CHARS}\t\r\n]`);

/**
 * Where a cell could start inside a value: after a semicolon or a tab when a
 * spreadsheet splits on those, or after a line break when it does (the quotes
 * around the value then no longer count). Quotes straight after it are
 * skipped, because a doubled quote opens and closes an empty string there.
 */
const FORMULA_IN_VALUE = new RegExp(`([;\t\r\n])(?="*[${FORMULA_CHARS}])`, 'g');

/**
 * One CSV value. An apostrophe goes before anything a spreadsheet could take
 * for a formula: at the start, and where the file is split on semicolons or
 * tabs instead of commas (#590). Nothing else in the text changes.
 * @param {unknown} value
 * @returns {string}
 */
function escapeCSV(value) {
  if (value === null || value === undefined) return '';
  const str = String(value).replace(FORMULA_IN_VALUE, "$1'");
  const needsQuoting =
    str.includes(',') ||
    str.includes('"') ||
    str.includes('\n') ||
    str.includes('\r');
  if (FORMULA_AT_START.test(str)) {
    return `"` + `'${str.replace(/"/g, '""')}"`;
  }
  if (needsQuoting) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * "1 event", "2 events": a count with its noun, pluralised with an "s"
 * (#376: "Found 1 events").
 * @param {number} count
 * @param {string} noun - Singular form
 * @returns {string}
 */
function countOf(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

module.exports = {
  VERBOSITY,
  countOf,
  DEFAULT_LIMITS,
  formatEmailMinimal,
  formatEmailStandard,
  formatEmailFull,
  formatEmailList,
  formatEmailListAsTable,
  prepareEmailContent,
  formatEmailContent,
  formatEmailsAsCSV,
  formatEmailHeaders,
  createResponseMeta,
  wrapMcpResponse,
  formatDate,
  formatDateRangeDay,
  formatNumber,
  bodyPreviewLine,
  formatEmailAddress,
  shortAddress,
  formatRecipients,
  truncateText,
  oneLine,
  codeSpan,
  codeBlock,
  inlineText,
  inlineTimeZone,
  itemText,
  asStored,
  jsonText,
  quoteBlock,
  headerKey,
  headerLine,
  tableCell,
  htmlTags: tags,
  layoutMark,
  stripHtml,
  stripZeroWidth,
  escapeCSV,
};
