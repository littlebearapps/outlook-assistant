/**
 * Conversation threading functionality
 *
 * Manages email conversation threads - listing, retrieving, and exporting.
 */
const path = require('path');
const {
  callGraphAPI,
  callGraphAPIRaw,
  callGraphAPIPaginated: _callGraphAPIPaginated,
} = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const { getEmailFields } = require('../utils/field-presets');
const { resolveFolderPath } = require('./folder-utils');
const { formatRefusal } = require('./export-formats');
const { conversationHtml } = require('./conversation-html');
const { saveAttachments } = require('./export');
const { buildMailboxPrefix } = require('../utils/mailbox');
const {
  writeClaimedFile,
  writeInDir,
  ensureOutputDir,
  makeClaimedDir,
  removeCreatedDirs,
  removeIfEmpty,
  confineOutputDir,
  OutputPathError,
} = require('../utils/safe-write');
const { clipText } = require('../utils/file-name');
const { escapeODataString } = require('../utils/odata-helpers');
const { readReceivedWindow } = require('../utils/date-filter');
const {
  formatEmailContent,
  codeSpan,
  formatEmailsAsCSV,
  stripHtml,
  VERBOSITY,
  DEFAULT_LIMITS,
} = require('../utils/response-formatter');
const { toolError, nextStepText } = require('../utils/tool-error');
const {
  failureDetails,
  localRefusal,
  isOwnError,
  isCancelled,
  graphFailureError,
  failureReason,
  batchNextSteps,
  batchFailureError,
  FRESH_MESSAGE_ID_NEXT_STEP,
  folderIdOptions,
} = require('../utils/graph-failure');
const { currentCall, runCancellable } = require('../utils/cancellation');
const { looksLikeFolderId } = require('../folder/resolve');
const { MAX_COUNT } = require('./count');

/** A 400 on a conversation read: the ID is likely stale or malformed. */
const CONVERSATION_ID_NEXT_STEP =
  'Take a current conversation ID from the conversation listing or `read-email`, then retry.';
// Note: buildFromFilter/buildToFilter from search.js use OData $filter which causes
// InefficientFilter on personal accounts with $orderby. Client-side filtering used instead.

/**
 * Format a date for filenames
 * @param {string} isoDate - ISO date string
 * @returns {string} - Formatted date string
 */
function formatDateForFilename(isoDate) {
  if (!isoDate) return 'unknown-date';
  const date = new Date(isoDate);
  return date.toISOString().split('T')[0];
}

/**
 * Sanitize string for filename
 * @param {string} str - String to sanitize
 * @param {number} maxLength - Max length
 * @returns {string} - Sanitized string
 */
function sanitizeForFilename(str, maxLength = 50) {
  if (!str) return 'untitled';
  const cleaned = str
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/\s+/g, '-')
    // Last, so a tab or line break between words is a "-" by now (#491).
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '');
  return clipText(cleaned, { units: maxLength }).trim();
}

/**
 * List conversations handler - groups emails by conversationId
 * @param {object} args - Tool arguments
 * @param {string} [args.folder] - Folder to search (default: inbox)
 * @param {number} [args.count] - Number of conversations to return (default: 20, max: 50)
 * @param {string} [args.outputVerbosity] - Output verbosity level
 * @returns {object} - MCP response with conversation list
 */
async function handleListConversations(args) {
  // An invalid date must not be ignored: that would widen the listing. (#402)
  const dates = readReceivedWindow(args);
  if (dates.error) return dates.error;
  const { receivedAfter, receivedBefore } = dates.window;
  const folder = args.folder || 'inbox';
  const count = Math.min(args.count || 20, MAX_COUNT);
  const verbosity = args.outputVerbosity || VERBOSITY.STANDARD;
  // Optional: scope to a shared/delegated mailbox instead of the signed-in user.
  const sharedMailbox = args.sharedMailbox || args.email || null;

  try {
    const accessToken = await ensureAuthenticated();

    // Get recent emails with conversation fields
    const selectFields = [
      'id',
      'subject',
      'from',
      'toRecipients',
      'receivedDateTime',
      'conversationId',
      'conversationIndex',
      'isRead',
      'hasAttachments',
      'bodyPreview',
    ].join(',');

    // resolveFolderPath handles well-known names, custom/localized names, nested
    // paths, and raw IDs, scoped to the signed-in user or the shared mailbox.
    const endpoint = await resolveFolderPath(
      accessToken,
      folder,
      sharedMailbox
    );
    const queryParams = {
      $select: selectFields,
      $orderby: 'receivedDateTime desc',
      $top: 200, // Get more to group
    };

    // Apply simple $filter conditions that Graph API supports on personal accounts
    // Complex filters (contains on subject, endswith on email) cause InefficientFilter
    // errors, so those are handled client-side after fetching.
    const serverFilterConditions = [];
    if (args.hasAttachments === true) {
      serverFilterConditions.push('hasAttachments eq true');
    }
    if (receivedAfter) {
      const afterDate = new Date(receivedAfter).toISOString();
      serverFilterConditions.push(`receivedDateTime ge ${afterDate}`);
    }
    if (receivedBefore) {
      const beforeDate = new Date(receivedBefore).toISOString();
      serverFilterConditions.push(`receivedDateTime le ${beforeDate}`);
    }

    if (serverFilterConditions.length > 0) {
      queryParams.$filter = serverFilterConditions.join(' and ');
    }

    const response = await callGraphAPI(
      accessToken,
      'GET',
      endpoint,
      null,
      queryParams
    );
    let messages = response.value || [];

    // Client-side filtering for conditions that cause InefficientFilter on personal accounts
    if (args.subject) {
      const subjectLower = args.subject.toLowerCase();
      messages = messages.filter((m) =>
        (m.subject || '').toLowerCase().includes(subjectLower)
      );
    }
    if (args.from) {
      const fromLower = args.from.toLowerCase();
      messages = messages.filter((m) => {
        const addr = (m.from?.emailAddress?.address || '').toLowerCase();
        const name = (m.from?.emailAddress?.name || '').toLowerCase();
        return addr.includes(fromLower) || name.includes(fromLower);
      });
    }
    if (args.to) {
      const toLower = args.to.toLowerCase();
      messages = messages.filter((m) =>
        (m.toRecipients || []).some((r) => {
          const addr = (r.emailAddress?.address || '').toLowerCase();
          const name = (r.emailAddress?.name || '').toLowerCase();
          return addr.includes(toLower) || name.includes(toLower);
        })
      );
    }

    // Group by conversationId
    const conversations = new Map();

    messages.forEach((msg) => {
      const convId = msg.conversationId;
      if (!conversations.has(convId)) {
        conversations.set(convId, {
          conversationId: convId,
          subject: msg.subject,
          messages: [],
          participants: new Set(),
          firstDate: msg.receivedDateTime,
          lastDate: msg.receivedDateTime,
          unreadCount: 0,
        });
      }

      const conv = conversations.get(convId);
      conv.messages.push(msg);
      // Messages arrive newest first, so each later one is the oldest so far.
      conv.firstDate = msg.receivedDateTime;
      if (msg.from?.emailAddress?.address) {
        conv.participants.add(msg.from.emailAddress.address);
      }
      if (!msg.isRead) {
        conv.unreadCount++;
      }
    });

    // Convert to array and sort by most recent
    const conversationList = Array.from(conversations.values())
      .sort((a, b) => new Date(b.lastDate) - new Date(a.lastDate))
      .slice(0, count);

    // Format output
    const output = [];
    output.push(`# Email Conversations\n`);
    output.push(`**Folder**: ${folder}`);
    output.push(`**Conversations**: ${conversationList.length}`);
    output.push(`**Total Messages Scanned**: ${messages.length}\n`);
    output.push('---\n');

    conversationList.forEach((conv, index) => {
      output.push(`## ${index + 1}. ${conv.subject || '(no subject)'}`);
      output.push(`- **Messages**: ${conv.messages.length}`);
      output.push(`- **Unread**: ${conv.unreadCount}`);
      output.push(
        `- **Participants**: ${Array.from(conv.participants).slice(0, 5).join(', ')}${conv.participants.size > 5 ? '...' : ''}`
      );
      output.push(
        `- **Date Range**: ${formatDateForFilename(conv.firstDate)} → ${formatDateForFilename(conv.lastDate)}`
      );
      output.push(`- **Conversation ID**: \`${conv.conversationId}\``);

      if (verbosity === VERBOSITY.FULL && conv.messages.length > 0) {
        output.push(
          `\n**Latest Preview**: ${conv.messages[0].bodyPreview?.substring(0, 100) || ''}...`
        );
      }
      output.push('');
    });

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: {
        folder,
        conversationCount: conversationList.length,
        totalMessagesScanned: messages.length,
      },
    };
  } catch (error) {
    // A 404/400 on a folder given as an ID names `folder` (P4).
    return graphFailureError(error, 'Error listing conversations', {
      sharedMailbox,
      refused: 'listing',
      ...folderIdOptions(looksLikeFolderId(folder), 'folder'),
    });
  }
}

// Upper bounds on the messages one conversation read/export will load. The
// inline read returns every message in the tool result, so it stops sooner.
const GET_CONVERSATION_MESSAGE_LIMIT = 100;
const EXPORT_CONVERSATION_MESSAGE_LIMIT = 1000;

/**
 * Fetch the messages in a conversation, oldest first (or newest first).
 *
 * Graph rejects `$filter=conversationId eq '…'` combined with `$orderby` on
 * personal Microsoft accounts (400 InefficientFilter), so the query carries no
 * `$orderby`: the pages are fetched and the messages are sorted here. Paging
 * stops once message `limit + 1` has been read, or if Graph repeats a
 * nextLink; either way the result is marked truncated. A nextLink alone
 * proves nothing: Graph sends one after any full page, even the last (#486).
 * @param {string} accessToken - Access token
 * @param {string} prefix - Mailbox prefix (`me` or `users/{mailbox}`)
 * @param {string} conversationId - Conversation ID
 * @param {string} selectFields - `$select` fields
 * @param {object} options
 * @param {number} options.limit - Most messages to load
 * @param {boolean} [options.newestFirst=false] - Sort newest first instead
 * @returns {Promise<{messages: Array<object>, truncated: boolean}>}
 */
async function fetchConversationMessages(
  accessToken,
  prefix,
  conversationId,
  selectFields,
  { limit, newestFirst = false }
) {
  let messages = [];
  let truncated = false;
  const seenLinks = new Set();
  let url = `${prefix}/messages`;
  let queryParams = {
    $select: selectFields,
    $filter: `conversationId eq '${escapeODataString(String(conversationId))}'`,
    // One more than a round number, so a thread of exactly `limit` ends on a
    // page that isn't full and costs no extra request.
    $top: Math.min(100, limit) + 1,
  };

  while (url) {
    const response = await callGraphAPI(
      accessToken,
      'GET',
      url,
      null,
      queryParams
    );
    messages.push(...(response.value || []));
    const nextLink = response['@odata.nextLink'];
    if (messages.length > limit) {
      messages = messages.slice(0, limit);
      truncated = true;
      break;
    }
    if (nextLink && seenLinks.has(nextLink)) {
      truncated = true;
      break;
    }
    if (nextLink) seenLinks.add(nextLink);
    url = nextLink;
    queryParams = {}; // the nextLink already carries every parameter
  }

  return { messages: sortByReceivedDate(messages, newestFirst), truncated };
}

/**
 * Note added to output when a conversation hit a fetch limit.
 * @param {number} count - Messages loaded
 * @returns {string}
 */
function truncationNote(count) {
  return `**Note**: Conversation truncated at ${count} messages.`;
}

/**
 * Sort messages by receivedDateTime (stable; messages without a valid date
 * go last in either direction).
 * @param {Array<object>} messages - Messages to sort
 * @param {boolean} newestFirst - Sort newest first instead of oldest first
 * @returns {Array<object>} - New sorted array
 */
function sortByReceivedDate(messages, newestFirst) {
  const time = (msg) => {
    const t = Date.parse(msg.receivedDateTime);
    return Number.isNaN(t) ? null : t;
  };
  return [...messages].sort((a, b) => {
    const ta = time(a);
    const tb = time(b);
    if (ta === null || tb === null) return (ta === null) - (tb === null);
    return newestFirst ? tb - ta : ta - tb;
  });
}

/**
 * Get conversation handler - retrieves all messages in a thread
 * @param {object} args - Tool arguments
 * @param {string} args.conversationId - Conversation ID (required)
 * @param {boolean} [args.includeHeaders] - Include email headers
 * @param {string} [args.outputVerbosity] - Output verbosity level
 * @returns {object} - MCP response with conversation messages
 */
async function handleGetConversation(args) {
  const conversationId = args.conversationId;
  const includeHeaders = args.includeHeaders || false;
  const verbosity = args.outputVerbosity || VERBOSITY.STANDARD;
  const sharedMailbox = args.sharedMailbox || args.email || null;
  const prefix = buildMailboxPrefix(sharedMailbox);

  if (!conversationId) {
    return toolError('Conversation ID is required.');
  }

  try {
    const accessToken = await ensureAuthenticated();

    // Select appropriate fields
    const fieldPreset = includeHeaders ? 'forensic' : 'conversation';
    const selectFields = getEmailFields(fieldPreset);

    // Search all folders for messages with this conversation ID
    const { messages, truncated } = await fetchConversationMessages(
      accessToken,
      prefix,
      conversationId,
      selectFields,
      { limit: GET_CONVERSATION_MESSAGE_LIMIT }
    );

    if (messages.length === 0) {
      return toolError(
        `No messages found for conversation ID: ${conversationId}`
      );
    }

    // Format output
    const output = [];
    output.push(`# Email Conversation\n`);
    output.push(`**Subject**: ${messages[0].subject || '(no subject)'}`);
    output.push(`**Messages**: ${messages.length}`);
    output.push(`**Conversation ID**: \`${conversationId}\`\n`);
    if (truncated) output.push(`${truncationNote(messages.length)}\n`);
    output.push('---\n');

    messages.forEach((msg, index) => {
      output.push(`## Message ${index + 1} of ${messages.length}`);
      output.push(
        formatEmailContent(msg, verbosity, {
          includeHeaders,
          sharedMailbox,
          maxFullBodyChars: DEFAULT_LIMITS.maxFullBodyChars,
        })
      );
      output.push('\n---\n');
    });

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: {
        conversationId,
        messageCount: messages.length,
        subject: messages[0]?.subject,
        truncated,
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error getting conversation', {
      sharedMailbox,
      refused: 'read',
      byStatus: { 400: CONVERSATION_ID_NEXT_STEP },
    });
  }
}

/**
 * What one message's failure says about the messages after it:
 * - `stop`: a 401 or a 429, because every later request would fail the same
 *   way, and the client has already waited and retried a throttled one; or
 *   the client has cancelled the call, when nothing more is sent (#506);
 * - `outage`: any other kind that isn't about one message (a 403, an outage,
 *   a timeout, a full disk). Two of these in a row end a run;
 * - null, nothing: another 4xx, such as the 404 of a deleted message, or a
 *   refusal of our own about one file, such as one Graph sent no content for.
 *   A refused output folder does count.
 * @param {unknown} error - The failure, or null when the message worked
 * @returns {'stop'|'outage'|null}
 */
function failureSign(error) {
  if (!error) return null;
  if (isCancelled(error)) return 'stop';
  const { status } = failureDetails(error);
  if (status === 401 || status === 429) return 'stop';
  const aboutOneMessage =
    Boolean(localRefusal(error)) ||
    (isOwnError(error) && !(error instanceof OutputPathError)) ||
    (status >= 400 && status < 500 && status !== 403 && status !== 408);
  return aboutOneMessage ? null : 'outage';
}

/**
 * Decides when a run of per-message requests should end early (#448). The
 * returned function takes each message's failure in turn, or null when it
 * worked, and says whether to stop: see `failureSign`.
 * @returns {(error: unknown) => boolean}
 */
function createStopRule() {
  let inARow = 0;
  return (error) => {
    const sign = failureSign(error);
    inARow = sign === 'outage' ? inARow + 1 : 0;
    return sign === 'stop' || inARow >= 2;
  };
}

/** `batchNextSteps` options for messages of a conversation that failed. */
const messageFailureOptions = (sharedMailbox) => ({
  sharedMailbox,
  refused: 'export',
  byStatus: {
    400: FRESH_MESSAGE_ID_NEXT_STEP,
    404: FRESH_MESSAGE_ID_NEXT_STEP,
  },
});

/**
 * Most messages of one export being downloaded or waiting to be saved. The
 * Graph client sends this many requests at once, for all tool calls together:
 * more would only queue in front of other calls. It also bounds the memory,
 * as messages that arrive before an earlier, slower one are kept until then.
 */
const MAX_DOWNLOADS = 4;

/**
 * Download messages' MIME a few at a time, to be taken in order (#264). No
 * more are started once a failure is known that the stop rule will end the
 * run at, even if that message's turn hasn't come.
 * @param {string} accessToken
 * @param {string} prefix - Mailbox resource prefix
 * @param {Array<object>} messages
 * @returns {{next: () => Promise<Buffer>, close: () => void}} `next` gives the
 *   next message's MIME or throws its failure; don't call it again once the
 *   stop rule has ended the run. `close` cuts off downloads still running.
 */
function downloadInOrder(accessToken, prefix, messages) {
  const outcomes = new Map(); // By index: a promise of {mime} or {error}
  const signs = [];
  const controller = new AbortController();
  const abort = () => controller.abort();
  const call = currentCall();
  const forgetCall = call?.onCancel(abort);
  if (call?.cancelled) abort();
  let started = 0;
  let taken = 0;
  let ending = false;

  const noteFailure = (index, error) => {
    const sign = failureSign(error);
    signs[index] = sign;
    ending ||=
      sign === 'stop' ||
      (sign === 'outage' &&
        [signs[index - 1], signs[index + 1]].includes('outage'));
  };
  // Never rejects: a failure may come long before its turn, or be dropped.
  const download = (index) =>
    // A call of its own, so that `close` can end it and nothing else.
    runCancellable(controller.signal, () =>
      callGraphAPIRaw(accessToken, messages[index].id, prefix)
    ).then(
      (mime) => ({ mime }),
      (error) => {
        noteFailure(index, error);
        return { error };
      }
    );

  return {
    async next() {
      const end = Math.min(taken + MAX_DOWNLOADS, messages.length);
      for (; started < end && !ending; started++) {
        outcomes.set(started, download(started));
      }
      const { mime, error } = await outcomes.get(taken);
      outcomes.delete(taken++);
      if (error) throw error;
      return mime;
    },
    close() {
      forgetCall?.();
      abort();
    },
  };
}

/**
 * Download each message's MIME and give it to `save`, in order. A message
 * that fails either way is recorded and the rest go on, until the stop rule
 * ends the run (#448).
 * @param {string} accessToken
 * @param {string} prefix - Mailbox resource prefix
 * @param {Array<object>} messages - In the order exported
 * @param {(mime: Buffer, msg: object, number: number) => void} save
 * @returns {Promise<{failed: Array<{number: number, emailId: string,
 *   cause: unknown}>, notTried: string[], stopped: boolean}>} `number` counts
 *   from 1; `stopped` says the stop rule ended the run, `notTried` holds the
 *   IDs of the messages after that point (none when it was the last one).
 *   Up to three of those may have been on their way; they are dropped, so
 *   the result is what a one-by-one export would give
 */
async function exportMime(accessToken, prefix, messages, save) {
  const failed = [];
  const shouldStop = createStopRule();
  const downloads = downloadInOrder(accessToken, prefix, messages);
  let tried = 0;
  let stopped = false;

  while (tried < messages.length && !stopped) {
    const msg = messages[tried++];
    try {
      save(await downloads.next(), msg, tried);
      stopped = shouldStop(null);
    } catch (cause) {
      failed.push({ number: tried, emailId: msg.id, cause });
      stopped = shouldStop(cause);
    }
  }
  downloads.close();
  const notTried = messages.slice(tried).map((m) => m.id);
  return { failed, notTried, stopped };
}

/**
 * Write each message to its own .eml file, in a new folder created with the
 * first one (never an existing folder, which could be a symlink).
 * @returns {Promise<object>} `exportMime` result, with the `folder` (null when
 *   no file was written), the `files` and their size in `bytes`
 */
async function writeEmlFiles(accessToken, prefix, messages, dir, folderBase) {
  let folder = null;
  let bytes = 0;
  const files = [];
  const created = []; // Folders made on the way to the export's own

  const run = await exportMime(
    accessToken,
    prefix,
    messages,
    (mime, msg, number) => {
      const date = formatDateForFilename(msg.receivedDateTime);
      const sender = sanitizeForFilename(
        msg.from?.emailAddress?.name || 'unknown',
        20
      );
      if (!folder) {
        created.push(...ensureOutputDir(dir));
        folder = makeClaimedDir(dir, folderBase);
      }
      files.push(
        writeClaimedFile(
          folder,
          `${number}_${date}_${sender}`,
          'eml',
          null,
          mime,
          'utf8'
        )
      );
      bytes += mime.length;
    }
  );
  if (files.length === 0) {
    if (folder) removeIfEmpty(folder);
    removeCreatedDirs(created);
    folder = null;
  }
  return { ...run, folder, files, bytes };
}

/**
 * The messages as one mbox: a "From " line, the message and a blank line
 * each. A message that can't be downloaded is left out (#510).
 * @returns {Promise<object>} `exportMime` result, with the `content` (empty
 *   when no message could be downloaded)
 */
async function buildMbox(accessToken, prefix, messages) {
  const parts = [];
  const run = await exportMime(accessToken, prefix, messages, (mime, msg) => {
    const from = msg.from?.emailAddress?.address || 'unknown@unknown.com';
    const msgDate = new Date(msg.receivedDateTime);
    const mboxDate = msgDate.toUTCString().replace('GMT', '+0000');
    parts.push(
      Buffer.from(`From ${from} ${mboxDate}\n`),
      escapeFromLines(mime),
      Buffer.from('\n\n')
    );
  });
  return { ...run, content: Buffer.concat(parts) };
}

/**
 * The messages an export wrote, each with its number: all of them, less those
 * an eml or mbox export is missing.
 * @param {Array<object>} messages - In the order exported
 * @param {object|null} mime - `exportMime` result
 * @returns {Array<{number: number, emailId: string, hasAttachments: boolean}>}
 */
function exportedMessages(messages, mime) {
  const missing = new Set([
    ...(mime?.failed || []).map((f) => f.emailId),
    ...(mime?.notTried || []),
  ]);
  return messages
    .map(({ id, hasAttachments }, i) => ({
      number: i + 1,
      emailId: id,
      hasAttachments: Boolean(hasAttachments),
    }))
    .filter(({ emailId }) => !missing.has(emailId));
}

/**
 * Escape the lines of a raw message that an mbox reader would take for the
 * start of the next one ("From " becomes ">From "). Works on bytes: latin1
 * maps each byte to one character and back, whatever the real charset (#487).
 * @param {Buffer} mime
 * @returns {Buffer}
 */
function escapeFromLines(mime) {
  const text = mime.toString('latin1');
  return Buffer.from(text.replace(/(?<=^|\n)From /g, '>From '), 'latin1');
}

/** How a result names one message of a conversation. */
const messageLabel = ({ number, emailId }) =>
  `Message ${number} (ID \`${emailId}\`)`;

/** Most failed messages a result lists one by one, as in a batch export. */
const MAX_FAILURE_LINES = 10;

/** "Messages 4 to 6 were not tried …", or '' when every one was. */
function notTriedText(messages, { notTried }) {
  if (notTried.length === 0) return '';
  const last = messages.length;
  const first = last - notTried.length + 1;
  const which =
    first === last
      ? `Message ${last} was`
      : `Messages ${first} to ${last} were`;
  return `${which} not tried after that failure.`;
}

/** The lines saying which messages an eml or mbox export is missing, and why. */
function missingMessagesText(messages, mime) {
  const lines = mime.failed
    .slice(0, MAX_FAILURE_LINES)
    .map((f) => `- ${messageLabel(f)}: ${failureReason(f.cause)}`);
  if (mime.failed.length > MAX_FAILURE_LINES) {
    lines.push(`- ... and ${mime.failed.length - MAX_FAILURE_LINES} more`);
  }
  const notTried = notTriedText(messages, mime);
  if (notTried) lines.push(`- ${notTried}`);
  lines.push(
    mime.folder
      ? '\nThe files listed above were kept. Exporting the conversation again writes every message to a new folder.'
      : '\nThe file listed above has the other messages. Exporting the conversation again writes a new file.'
  );
  return lines.join('\n');
}

/** The tool error for an eml or mbox export that wrote no file at all. */
function noMessageError(messages, mime, sharedMailbox) {
  const summary =
    messages.length === 1
      ? "Couldn't export the conversation's message; no file was written"
      : `Couldn't export any of the conversation's ${messages.length} messages; no file was written`;
  return batchFailureError(
    summary,
    mime.failed.map((f) => ({ label: messageLabel(f), error: f.cause })),
    messageFailureOptions(sharedMailbox),
    notTriedText(messages, mime)
  );
}

/**
 * Save the attachments of an exported conversation's messages (#452), each
 * named `<message number>_<attachment name>`. One request per message that
 * has any (Graph's `hasAttachments`, false when there are only inline
 * images), under the same stop rule as the messages.
 * @param {string} accessToken
 * @param {string} prefix - Mailbox resource prefix
 * @param {Array<object>} messages - In the order exported
 * @param {object|null} mime - `exportMime` result: messages it couldn't
 *   export are left out, and nothing is requested if it had to stop
 * @param {() => string} openFolder - Gives the folder, creating it if need
 *   be; called only once there is a file to write
 * @returns {Promise<object>} `failed` lists messages with an attachment that
 *   wasn't saved, `skipped` attachments that aren't files, and `notTried`
 *   messages never asked about
 */
async function saveThreadAttachments(
  accessToken,
  prefix,
  messages,
  mime,
  openFolder
) {
  const result = {
    folder: null,
    saved: [],
    skipped: [],
    failed: [],
    notTried: [],
  };
  const candidates = exportedMessages(messages, mime).filter(
    (msg) => msg.hasAttachments
  );
  const folder = () => (result.folder ??= openFolder());
  const claimed = new Set();
  const shouldStop = createStopRule();
  let stopped = Boolean(mime?.stopped);

  for (const { number, emailId } of candidates) {
    if (stopped) {
      result.notTried.push({ number, emailId });
      continue;
    }
    const outcome = await saveAttachments(
      accessToken,
      emailId,
      folder,
      prefix,
      claimed,
      String(number)
    );
    result.saved.push(...outcome.saved);
    result.skipped.push(...outcome.skipped.map((name) => ({ name, number })));
    if (outcome.error) {
      const { error, causes } = outcome;
      result.failed.push({ number, emailId, error, causes });
    }
    const nothingSaved = outcome.error && outcome.saved.length === 0;
    stopped = shouldStop(nothingSaved ? outcome.causes[0] : null);
  }
  if (result.folder && result.saved.length === 0) {
    removeIfEmpty(result.folder);
    result.folder = null;
  }
  return result;
}

/** `_meta` fields for a conversation's attachments, named as in a batch. */
function attachmentMeta(attachments) {
  const { folder, saved, skipped, failed, notTried } = attachments || {};
  return {
    attachmentsSaved: saved?.length || 0,
    ...(folder && { attachmentsFolder: folder }),
    ...(failed?.length > 0 && {
      attachmentErrors: failed.map(({ emailId, error }) => ({
        emailId,
        error,
      })),
    }),
    ...(skipped?.length > 0 && {
      attachmentsSkipped: skipped.map((s) => s.name),
    }),
    ...(notTried?.length > 0 && {
      attachmentsNotTried: notTried.map((n) => n.emailId),
    }),
  };
}

/** Most saved attachments a result lists by name. */
const MAX_ATTACHMENT_LINES = 50;

/** At most `limit` of `lines`, then how many were left out. */
function capLines(lines, limit) {
  if (lines.length <= limit) return lines;
  return [...lines.slice(0, limit), `- ... and ${lines.length - limit} more`];
}

/**
 * What the result says about a conversation's attachments: those saved, then
 * any that weren't and why.
 * @param {object} attachments - `saveThreadAttachments` result
 * @returns {string[]}
 */
function attachmentLines({ folder, saved, skipped, failed, notTried }) {
  const lines = [];
  if (saved.length > 0) {
    const total = saved.reduce((sum, att) => sum + att.size, 0);
    lines.push(
      `\n## Attachments (${saved.length}, ${formatSize(total)})\n`,
      `Saved in ${folder}, each named after its message's number:\n`,
      ...capLines(
        saved.map(
          (att) =>
            `- ${codeSpan(path.basename(att.path))} (${att.size.toLocaleString()} bytes)`
        ),
        MAX_ATTACHMENT_LINES
      )
    );
  }
  if (failed.length > 0) {
    lines.push(
      `\nSome or all attachments of ${failed.length} message(s) were not saved (the messages themselves were exported). To get them, use the \`attachments\` tool:\n`,
      ...capLines(
        failed.map((f) => `- ${messageLabel(f)}: ${f.error}`),
        MAX_FAILURE_LINES
      )
    );
  }
  if (notTried.length > 0) {
    const numbers = notTried.map((n) => n.number).join(', ');
    lines.push(
      `\nThe attachments of message${notTried.length === 1 ? '' : 's'} ${numbers} were not tried, because the export stopped early.`
    );
  }
  if (skipped.length > 0) {
    lines.push(
      `\n${skipped.length} attachment(s) were not saved because they aren't files (a forwarded item or a cloud link):\n`,
      ...capLines(
        skipped.map((s) => `- ${codeSpan(s.name)} (message ${s.number})`),
        MAX_FAILURE_LINES
      )
    );
  }
  return lines;
}

/** A byte count for the result: "812 B", "4.2 KB" or "1.30 MB". */
function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Export conversation handler - exports entire thread to various formats
 * @param {object} args - Tool arguments
 * @param {string} args.conversationId - Conversation ID (required)
 * @param {string} [args.format] - Export format (eml, mbox, markdown, json, html)
 * @param {string} [args.outputDir] - Output directory (required)
 * @param {boolean} [args.includeAttachments] - Save attachments beside the
 *   export (default: true; for eml and mbox, whose files hold the attachments
 *   already, only when true is passed)
 * @param {string} [args.order] - Message order: 'chronological' or 'reverse' (default: chronological)
 * @returns {object} - MCP response with export status
 */
async function handleExportConversation(args) {
  const conversationId = args.conversationId;
  const format = (args.format || 'markdown').toLowerCase();
  // F-29: default outputDir to os.tmpdir() to match target=message
  // behaviour. Previously conversation export rejected calls without
  // outputDir, inconsistent with the other export targets.
  const outputDir = args.outputDir || require('os').tmpdir();
  const attachmentsInside = ['eml', 'mbox'].includes(format);
  const includeAttachments = args.includeAttachments ?? !attachmentsInside;
  const order = args.order || 'chronological';
  const sharedMailbox = args.sharedMailbox || args.email || null;
  const prefix = buildMailboxPrefix(sharedMailbox);

  // A format this target can't write is refused before anything else (#447).
  const refusal = formatRefusal('conversation', format);
  if (refusal) return refusal;

  if (!conversationId) {
    return toolError('Conversation ID is required.');
  }

  // Resolve and check the directory before fetching anything; write only to
  // the resolved path.
  let resolvedDir;
  try {
    resolvedDir = confineOutputDir(outputDir);
  } catch (error) {
    if (!(error instanceof OutputPathError)) throw error;
    return toolError(error.message, { nextStep: error.nextStep });
  }

  try {
    const accessToken = await ensureAuthenticated();

    // Get all messages in conversation
    const { messages, truncated } = await fetchConversationMessages(
      accessToken,
      prefix,
      conversationId,
      getEmailFields('export'),
      {
        limit: EXPORT_CONVERSATION_MESSAGE_LIMIT,
        newestFirst: order === 'reverse',
      }
    );

    if (messages.length === 0) {
      return toolError(
        `No messages found for conversation ID: ${conversationId}`
      );
    }

    // Generate filename base
    const subject = sanitizeForFilename(messages[0].subject);
    const date = formatDateForFilename(messages[0].receivedDateTime);
    const filenameBase = `${date}_${subject}_conversation`;

    // Every file is written exclusively (never overwrites, never follows a
    // symlink); a name already taken gets a -1, -2, … suffix. The folder is
    // created only now that there is something to write (#451).
    const writeExport = (dir, base, extension, content) =>
      writeInDir(dir, () =>
        writeClaimedFile(dir, base, extension, null, content, 'utf8')
      );

    const exportedFiles = [];
    const exportStats = { messages: messages.length, bytes: 0 };
    // eml and mbox: any messages the export is missing, and eml's folder
    let mime = null;

    switch (format) {
      case 'eml': {
        // One .eml file per message, into a directory this export creates.
        mime = await writeEmlFiles(
          accessToken,
          prefix,
          messages,
          resolvedDir,
          filenameBase
        );
        if (mime.files.length === 0) {
          return noMessageError(messages, mime, sharedMailbox);
        }
        exportStats.bytes = mime.bytes;
        exportedFiles.push(...mime.files);
        break;
      }

      case 'mbox': {
        // All messages in one file, written once they are downloaded.
        mime = await buildMbox(accessToken, prefix, messages);
        const { content } = mime;
        if (content.length === 0) {
          return noMessageError(messages, mime, sharedMailbox);
        }
        exportedFiles.push(
          writeExport(resolvedDir, filenameBase, 'mbox', content)
        );
        exportStats.bytes = content.length;
        break;
      }

      case 'markdown': {
        // Export as threaded Markdown document
        const mdContent = [];

        mdContent.push(
          `# Email Conversation: ${messages[0].subject || '(no subject)'}\n`
        );
        mdContent.push(`**Exported**: ${new Date().toISOString()}`);
        mdContent.push(`**Messages**: ${messages.length}`);
        mdContent.push(`**Conversation ID**: \`${conversationId}\`\n`);
        mdContent.push('---\n');

        for (let i = 0; i < messages.length; i++) {
          const msg = messages[i];
          mdContent.push(`## Message ${i + 1}/${messages.length}\n`);
          mdContent.push(
            `**From**: ${msg.from?.emailAddress?.name || ''} <${msg.from?.emailAddress?.address || ''}>`
          );
          mdContent.push(
            `**To**: ${msg.toRecipients?.map((r) => r.emailAddress?.address).join(', ') || ''}`
          );
          if (msg.ccRecipients?.length) {
            mdContent.push(
              `**CC**: ${msg.ccRecipients.map((r) => r.emailAddress?.address).join(', ')}`
            );
          }
          mdContent.push(`**Date**: ${msg.receivedDateTime}`);
          mdContent.push(`**Subject**: ${msg.subject || '(no subject)'}\n`);

          // Body content
          if (msg.body?.content) {
            if (msg.body.contentType === 'html') {
              mdContent.push(stripHtml(msg.body.content));
            } else {
              mdContent.push(msg.body.content);
            }
          }

          if (msg.hasAttachments) {
            mdContent.push(
              `\n*[${msg.hasAttachments ? 'Has attachments' : 'No attachments'}]*`
            );
          }

          mdContent.push('\n---\n');
        }

        const content = mdContent.join('\n');
        const mdPath = writeExport(resolvedDir, filenameBase, 'md', content);
        exportStats.bytes = Buffer.byteLength(content, 'utf8');
        exportedFiles.push(mdPath);
        break;
      }

      case 'json': {
        // Export as JSON
        const jsonContent = JSON.stringify(
          {
            conversationId,
            subject: messages[0].subject,
            exportedAt: new Date().toISOString(),
            messageCount: messages.length,
            messages: messages,
          },
          null,
          2
        );

        const jsonPath = writeExport(
          resolvedDir,
          filenameBase,
          'json',
          jsonContent
        );
        exportStats.bytes = Buffer.byteLength(jsonContent, 'utf8');
        exportedFiles.push(jsonPath);
        break;
      }

      case 'html': {
        // One self-contained page; message content can't run or load anything
        // in it (#453).
        const content = conversationHtml(messages, new Date().toISOString());
        const htmlPath = writeExport(
          resolvedDir,
          filenameBase,
          'html',
          content
        );
        exportStats.bytes = Buffer.byteLength(content, 'utf8');
        exportedFiles.push(htmlPath);
        break;
      }

      case 'csv': {
        // Export as CSV
        const csvContent = formatEmailsAsCSV(messages);
        const csvPath = writeExport(
          resolvedDir,
          filenameBase,
          'csv',
          csvContent
        );
        exportStats.bytes = Buffer.byteLength(csvContent, 'utf8');
        exportedFiles.push(csvPath);
        break;
      }
    }

    // After the export itself, which an attachment failure can't undo (#452).
    const attachments = includeAttachments
      ? await saveThreadAttachments(accessToken, prefix, messages, mime, () => {
          if (mime?.folder) return mime.folder;
          const { name } = path.parse(exportedFiles[0]);
          return makeClaimedDir(resolvedDir, `${name}_attachments`);
        })
      : null;

    // Format result
    const failed = mime?.failed || [];
    const notTried = mime?.notTried || [];
    const exportedCount = messages.length - failed.length - notTried.length;
    const partial = exportedCount < messages.length;

    const output = [];
    output.push(`# Conversation ${partial ? 'Partly ' : ''}Exported\n`);
    output.push(`**Subject**: ${messages[0].subject || '(no subject)'}`);
    output.push(`**Format**: ${format.toUpperCase()}`);
    output.push(
      partial
        ? `**Messages**: ${exportedCount} of ${messages.length} exported`
        : `**Messages**: ${messages.length}`
    );
    if (truncated) output.push(truncationNote(exportStats.messages));
    output.push(`**Total Size**: ${formatSize(exportStats.bytes)}`);
    output.push(`**Output Directory**: ${mime?.folder || resolvedDir}\n`);
    output.push('## Exported Files\n');
    exportedFiles.forEach((f) =>
      output.push(`- ${codeSpan(path.basename(f))}`)
    );
    if (partial) {
      output.push(
        `\n## Not Exported (${messages.length - exportedCount})\n`,
        missingMessagesText(messages, mime)
      );
    }
    if (attachments) output.push(...attachmentLines(attachments));
    else if (
      args.includeAttachments !== false &&
      exportedMessages(messages, mime).some((msg) => msg.hasAttachments)
    ) {
      output.push(
        `\nAttachments are inside the .${format} file${format === 'eml' ? 's' : ''}. For separate copies, pass \`includeAttachments: true\`.`
      );
    }
    // One step for messages and attachments together, as in a batch export.
    const nextStep = nextStepText(
      batchNextSteps(
        [...failed, ...(attachments?.failed || [])].flatMap(
          (f) => f.causes || [f.cause]
        ),
        messageFailureOptions(sharedMailbox)
      )
    );
    if (nextStep) output.push('', nextStep);

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: {
        conversationId,
        format,
        messageCount: exportStats.messages,
        bytes: exportStats.bytes,
        files: exportedFiles,
        truncated,
        successful: exportedCount,
        failed: failed.length,
        ...(mime?.folder && { folder: mime.folder }),
        ...(failed.length > 0 && {
          failures: failed.map(({ emailId, cause }) => ({
            emailId,
            error: failureReason(cause),
          })),
        }),
        ...(notTried.length > 0 && { notTried }),
        ...attachmentMeta(attachments),
      },
    };
  } catch (error) {
    if (error instanceof OutputPathError) {
      return toolError(error.message, { nextStep: error.nextStep });
    }
    // Graph failures by status and code; a file-write failure by its errno
    // code, without the local path (#408).
    return graphFailureError(error, 'Error exporting conversation', {
      sharedMailbox,
      refused: 'export',
      byStatus: { 400: CONVERSATION_ID_NEXT_STEP },
    });
  }
}

module.exports = {
  handleListConversations,
  handleGetConversation,
  handleExportConversation,
};
