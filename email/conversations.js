/**
 * Conversation threading functionality
 *
 * Manages email conversation threads - listing, retrieving, and exporting.
 */
const path = require('path');
const {
  callGraphAPI,
  callGraphAPIRaw,
  MAX_EMPTY_PAGES,
} = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const {
  getEmailFields,
  getReadFieldPreset,
  mergeFields,
} = require('../utils/field-presets');
const { fitThread, threadCutNote } = require('./thread-fit');
const { resolveFolderPath } = require('./folder-utils');
const { formatRefusal } = require('./export-formats');
const { conversationHtml } = require('./conversation-html');
const { createStopRule, exportInOrder } = require('./export-in-order');
const {
  saveAttachments,
  savedAttachmentLines,
  skippedName,
} = require('./export');
const { buildMailboxPrefix, namedMailbox } = require('../utils/mailbox');
const {
  writeClaimedFile,
  openClaimedFile,
  writeInDir,
  makeClaimedDir,
  removeCreatedDirs,
  removeIfEmpty,
  outputDirFor,
  openOutputDir,
  OutputPathError,
} = require('../utils/safe-write');
const { clipText, clipWithMark } = require('../utils/clip-text');
const { escapeODataString } = require('../utils/odata-helpers');
const { readReceivedWindow } = require('../utils/date-filter');
const { nearerSpan, spanOf, olderMail } = require('../utils/older-mail');
const {
  prepareEmailContent,
  formatDate,
  formatDateRangeDay,
  formatEmailAddress,
  shortAddress,
  codeSpan,
  inlineText,
  quoteBlock,
  formatEmailsAsCSV,
  stripHtml,
  VERBOSITY,
  DEFAULT_LIMITS,
} = require('../utils/response-formatter');
const { toolError, nextStepText } = require('../utils/tool-error');
const {
  graphFailureError,
  ownError,
  usableId,
  failureReason,
  batchNextSteps,
  batchFailureError,
  FRESH_MESSAGE_ID_NEXT_STEP,
  folderIdOptions,
} = require('../utils/graph-failure');
const { looksLikeFolderId, folderShown } = require('../folder/resolve');
const { unappliedNote } = require('./unapplied-filters');
const { MAX_COUNT } = require('./count');
const { searchCopied, trimSearchTerms } = require('./copied-text');
const {
  readForGrouping,
  activeWindowFilters,
  listParams,
} = require('./search');

/** A 400 on a conversation read: the ID is likely stale or malformed. */
const CONVERSATION_ID_NEXT_STEP =
  'Take a current conversation ID from the conversation listing or `read-email`, then retry.';

/**
 * Format a date for filenames
 * @param {string} isoDate - ISO date string
 * @returns {string} - Formatted date string
 */
function formatDateForFilename(isoDate) {
  if (!isoDate) return 'unknown-date';
  const date = new Date(isoDate);
  // An unreadable date must not stop the export before it can show it (#587).
  if (Number.isNaN(date.getTime())) return 'unknown-date';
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

/** What a grouped listing reads of each message, the matchers' fields included. */
const GROUPED_FIELDS = [
  'id',
  'subject',
  'from',
  'toRecipients',
  'receivedDateTime',
  'conversationId',
  'isRead',
  'hasAttachments',
  'bodyPreview',
].join(',');

/** The free-text parameters: only an ordinary search takes these. */
const UNGROUPED_PARAMS = ['query', 'searchExpression', 'kqlQuery'];

/**
 * Sort messages into threads.
 * @param {Array<object>} messages - Newest first
 * @returns {Array<object>} Threads, most recently active first
 */
function groupIntoThreads(messages) {
  const threads = new Map();
  for (const msg of messages) {
    const thread = threads.get(msg.conversationId);
    if (thread) thread.push(msg);
    else threads.set(msg.conversationId, [msg]);
  }
  return [...threads.values()];
}

/**
 * Everyone who sent or was sent a message, each once whatever the case of the
 * address, senders first: only the first few are shown, and in Sent Items the
 * recipients are who the thread is with (#531).
 * @param {Array<object>} messages
 * @returns {string[]} Addresses or names as first seen
 */
function participantsOf(messages) {
  const people = new Map();
  for (const person of [
    ...messages.map((msg) => msg.from),
    ...messages.flatMap((msg) => msg.toRecipients || []),
  ]) {
    const address = shortAddress(person);
    const key = address.toLowerCase();
    if (address && !people.has(key)) people.set(key, address);
  }
  return [...people.values()];
}

/**
 * For a listing made two ways (`searchCopied`): what either read left out was
 * not checked, whichever one is shown.
 */
function noteBothReads(result, both) {
  const partial = both.filter((read) => read.more);
  if (partial.length === 0 && !both.some((read) => read.failure)) return result;
  return {
    ...result,
    read: Math.max(...both.map(({ read }) => read)),
    more: partial.length > 0,
    unsorted: result.unsorted || partial.some((read) => read.unsorted),
    // A date has to reach all of it: none does if one read gives none.
    span: partial.every(({ span }) => span)
      ? partial.reduce((span, read) => nearerSpan(span, read.span), null)
      : null,
    atScanLimit: partial.some((read) => read.atScanLimit),
    failure: both.find((read) => read.failure)?.failure || null,
  };
}

/**
 * List conversations handler - groups emails by conversationId
 * @param {object} args - Tool arguments: the filters of an ordinary search,
 *   but for free text, which is refused
 * @param {string} [args.folder] - Folder to search (default: inbox)
 * @param {number} [args.count] - Number of conversations to return (default: 20, max: 50)
 * @param {string} [args.outputVerbosity] - Output verbosity level
 * @returns {object} - MCP response with conversation list
 */
async function handleListConversations(args) {
  // Ignoring these would list every recent thread as though it matched. (#531)
  const refused = UNGROUPED_PARAMS.filter((name) =>
    String(args[name] ?? '').trim()
  );
  if (refused.length > 0) {
    return toolError(
      `\`groupByConversation\` does not take ${listParams(refused)}. Nothing was searched.`,
      {
        nextStep:
          'Filter the threads by `subject`, `from`, `to`, dates, `unreadOnly` or `hasAttachments`; or search without `groupByConversation`, then open the thread of a result (`read-email` with `outputVerbosity: full` gives its conversation ID).',
      }
    );
  }
  // An invalid date must not be ignored: that would widen the listing. (#402)
  const dates = readReceivedWindow(args);
  if (dates.error) return dates.error;
  const folder = args.folder || 'inbox';
  const allFolders = Boolean(args.searchAllFolders);
  const scope = allFolders ? 'all folders' : folderShown(args.folder) || folder;
  const count = Math.min(args.count || 20, MAX_COUNT);
  const verbosity = args.outputVerbosity || VERBOSITY.STANDARD;
  // Optional: scope to a shared/delegated mailbox instead of the signed-in user.
  const sharedMailbox = namedMailbox(args);
  const searchTerms = trimSearchTerms(args);
  const filterTerms = {
    hasAttachments: args.hasAttachments,
    unreadOnly: args.unreadOnly,
    ...dates.window,
  };
  // Refuses a shared mailbox that isn't switched on, before sign-in (#338).
  const prefix = buildMailboxPrefix(sharedMailbox);

  try {
    const accessToken = await ensureAuthenticated();

    // resolveFolderPath handles well-known names, custom/localized names, nested
    // paths, and raw IDs, scoped to the signed-in user or the shared mailbox.
    const endpoint = allFolders
      ? `${prefix}/messages`
      : await resolveFolderPath(accessToken, folder, sharedMailbox);
    const { messages, read, more, unsorted, span, atScanLimit, failure } =
      await searchCopied(
        searchTerms,
        Object.keys(searchTerms),
        (terms) =>
          readForGrouping(
            accessToken,
            endpoint,
            terms,
            filterTerms,
            GROUPED_FIELDS
          ),
        (result) => result.failure?.throttled || result.messages.length > 0,
        noteBothReads
      );
    const threads = groupIntoThreads(messages);
    const listed = threads.slice(0, count);

    // Format output
    const output = [];
    output.push(`# Email Conversations\n`);
    output.push(`**Folder**: ${scope}`);
    output.push(
      `**Conversations**: ${listed.length}${threads.length > listed.length ? ` of ${threads.length}` : ''}`
    );
    output.push(`**Total Messages Scanned**: ${read}`);
    output.push(`**Messages Matched**: ${messages.length}\n`);

    const filters = [
      ...Object.keys(searchTerms).filter((name) => searchTerms[name]),
      ...activeWindowFilters(filterTerms),
    ];
    if (threads.length === 0) {
      const complete = !more && !failure;
      const where = complete ? `"${scope}"` : 'the mail that was read';
      output.push(
        filters.length > 0
          ? `No conversations match ${listParams(filters)} in ${where}.${complete ? ' Every message there was checked.' : ''}\n`
          : `No conversations found in ${where}.\n`
      );
    } else if (filters.length > 0 || more) {
      output.push(
        `_Each thread's counts, dates and participants cover only ${filters.length > 0 ? 'its matching messages' : 'the messages read'}; pass its ID as \`conversationId\` for the whole thread._\n`
      );
    }

    // What is left out, and the one date that reaches all of it: threads come
    // by their newest message, so those left out by `count` go on from the
    // last one listed, which is never older than the end of the read. (#530)
    const cut = threads.length > listed.length;
    // No date after an unsorted read that left any out: it could skip mail.
    const older = olderMail(
      cut && !(unsorted && (more || failure))
        ? spanOf(
            listed.map((thread) => thread[0]),
            { of: 'the newest emails of the threads listed' }
          )
        : span,
      {
        raise: '',
        repeated:
          listed.length > 0
            ? ', and a conversation listed here may appear again if it has an older matching message'
            : '',
      }
    );
    const notes = [];
    if (failure) {
      notes.push(
        `> **Partial coverage**: A request to Microsoft Graph failed (${failure.label}), so these results may be incomplete. ${failure.advice}.`
      );
    }
    if (more && unsorted) {
      notes.push(
        `> **Partial coverage**: Microsoft Graph has more matches than the ${read} read and does not sort a search by recipient, so newer ones may be missing too. Set \`receivedAfter\` and \`receivedBefore\` around the dates you expect.`
      );
    } else if (more) {
      const reach = !cut && older ? ` To reach it, ${older.advice}.` : '';
      const setting = atScanLimit
        ? ' The limit is the `OUTLOOK_SEARCH_SCAN_LIMIT` setting, which the user can raise.'
        : '';
      notes.push(
        `> **Partial coverage**: Only the ${read} newest messages were read, so older mail was not checked.${reach}${setting}`
      );
    }
    if (cut) {
      const left = threads.length - listed.length;
      // When the threads listed all end in one second, a date skips the others
      // from it: only given, saying so, once `count` can't go higher.
      const steps = [
        count < MAX_COUNT ? 'raise `count` (up to 50)' : 'narrow the filters',
        (older?.before || count >= MAX_COUNT) && older?.advice,
      ].filter(Boolean);
      notes.push(
        `> **Note**: ${left} more conversation${left === 1 ? '' : 's'} matched. To list ${left === 1 ? 'it' : 'them'}, ${steps.join(', or ')}.`
      );
    }
    for (const note of notes) output.push(`${note}\n`);
    output.push('---\n');

    listed.forEach((thread, index) => {
      const participants = participantsOf(thread);
      const [latest] = thread;
      output.push(
        `## ${index + 1}. ${inlineText(latest.subject) || '(no subject)'}`
      );
      output.push(`- **Messages**: ${thread.length}`);
      output.push(
        `- **Unread**: ${thread.filter((msg) => !msg.isRead).length}`
      );
      output.push(
        `- **Participants**: ${inlineText(participants.slice(0, 5).join(', '))}${participants.length > 5 ? '...' : ''}`
      );
      output.push(
        `- **Date Range**: ${formatDateRangeDay(thread.at(-1).receivedDateTime)} → ${formatDateRangeDay(latest.receivedDateTime)}`
      );
      output.push(`- **Conversation ID**: \`${latest.conversationId}\``);

      const preview = latest.bodyPreview;
      if (verbosity === VERBOSITY.FULL && preview) {
        output.push(
          `\n**Latest Preview**: ${inlineText(clipWithMark(preview, 100))}`
        );
      }
      output.push('');
    });

    const text = output.join('\n');
    return {
      content: [{ type: 'text', text }],
      _meta: {
        folder: allFolders ? 'all folders' : folder,
        conversationCount: listed.length,
        conversationsMatched: threads.length,
        totalMessagesScanned: read,
        messagesMatched: messages.length,
        ...(more && { hasMore: true }),
        ...((more || failure) && { partialCoverage: true }),
        ...(more && unsorted && { unsorted: true }),
        // Only when the text gives it, as in a search (#530).
        ...(older?.before &&
          text.includes(older.setting) && { nextReceivedBefore: older.before }),
      },
    };
  } catch (error) {
    // A 404/400 on a folder given as an ID names `folder` (P4).
    return graphFailureError(error, 'Error listing conversations', {
      sharedMailbox,
      refused: 'listing',
      ...folderIdOptions(!allFolders && looksLikeFolderId(folder), 'folder'),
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
  const seenIds = new Set();
  let emptyPages = 0;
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
    if (!Array.isArray(response?.value)) {
      truncated = true;
      break;
    }
    const before = messages.length;
    for (const row of response.value) {
      const id = usableId(row);
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);
      messages.push(row);
    }
    emptyPages = messages.length === before ? emptyPages + 1 : 0;
    const nextLink = response['@odata.nextLink'];
    if (messages.length > limit) {
      messages = messages.slice(0, limit);
      truncated = true;
      break;
    }
    if (
      nextLink &&
      (seenLinks.has(nextLink) || emptyPages === MAX_EMPTY_PAGES)
    ) {
      truncated = true;
      break;
    }
    if (nextLink) seenLinks.add(nextLink);
    url = nextLink;
    queryParams = {}; // the nextLink already carries every parameter
  }

  if (truncated && !messages.length) {
    throw ownError('Microsoft Graph returned an incomplete list of messages.', {
      nextStep: 'Retry the call or check the conversation in Outlook.',
    });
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

/** Above the messages of a thread: whose words are in the fences. */
const SENDERS_TEXT =
  "_The text between code fences is each sender's own, not part of this layout._\n";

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
  const sharedMailbox = namedMailbox(args);
  const prefix = buildMailboxPrefix(sharedMailbox);

  if (!conversationId) {
    return toolError('Conversation ID is required.');
  }

  try {
    const accessToken = await ensureAuthenticated();

    // Select appropriate fields
    const selectFields = getEmailFields(
      getReadFieldPreset(verbosity, includeHeaders)
    );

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
        `No messages found for conversation ID: ${conversationId}`,
        { nextStep: CONVERSATION_ID_NEXT_STEP }
      );
    }

    // Format output
    const intro = [
      `# Email Conversation\n`,
      `**Subject**: ${inlineText(messages[0].subject) || '(no subject)'}`,
      `**Messages**: ${messages.length}`,
      `**Conversation ID**: \`${conversationId}\`\n`,
      SENDERS_TEXT,
    ];
    const unapplied = unappliedNote('conversationId', args);
    if (unapplied) intro.push(`${unapplied}\n`);
    if (truncated) intro.push(`${truncationNote(messages.length)}\n`);

    const startOf = (cuts) => {
      const note =
        cuts && `${threadCutNote(cuts, conversationId, sharedMailbox)}\n`;
      return [...intro, ...(note ? [note] : []), '---\n\n'].join('\n');
    };

    const prepared = messages.map((msg, index) => {
      const render = prepareEmailContent(
        // The conversation ID is at the top, once for the whole thread.
        { ...msg, conversationId: undefined },
        verbosity,
        {
          includeHeaders,
          sharedMailbox,
          maxFullBodyChars: DEFAULT_LIMITS.maxFullBodyChars,
        }
      );
      const heading = `## Message ${index + 1} of ${messages.length}`;
      return (options) => {
        const shown = render(options);
        return { ...shown, text: `${heading}\n${shown.text}\n\n---\n\n` };
      };
    });
    const { text, cuts } = fitThread(
      prepared,
      DEFAULT_LIMITS.maxThreadChars,
      startOf
    );

    return {
      content: [
        {
          type: 'text',
          text,
        },
      ],
      _meta: {
        conversationId,
        messageCount: messages.length,
        subject: messages[0]?.subject,
        bodiesCut: cuts.bodies,
        messagesLeftOut: cuts.messages,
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
 * Write each message to its own .eml file, in a new folder created with the
 * first one (never an existing folder, which could be a symlink).
 * @returns {Promise<object>} `exportInOrder` result, with the `folder` (null when
 *   no file was written), the `files` and their size in `bytes`
 */
async function writeEmlFiles(accessToken, prefix, messages, dir, folderBase) {
  let folder = null;
  let bytes = 0;
  const files = [];
  const created = []; // Folders made on the way to the export's own

  const run = await exportInOrder(
    messages,
    (msg) => callGraphAPIRaw(accessToken, msg.id, prefix),
    (mime, msg, number) => {
      const date = formatDateForFilename(msg.receivedDateTime);
      const sender = sanitizeForFilename(
        msg.from?.emailAddress?.name || 'unknown',
        20
      );
      if (!folder) {
        const opened = openOutputDir(dir);
        created.push(...opened.created);
        folder = makeClaimedDir(opened.folder, folderBase);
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

// Shutdown can cut several archives short while downloads are pending (#560).
const openArchives = new Set();
function discardOpenArchives() {
  // The first export into a shared folder removes it once the others are gone.
  for (const discard of [...openArchives].reverse()) discard();
}

/**
 * The messages as one mbox: a "From " line, the message and a blank line
 * each. A message that can't be downloaded is left out (#510).
 * Write each one as it arrives in order, keeping only the current downloads
 * in memory (#560).
 */
async function writeMbox(accessToken, prefix, messages, dir, base) {
  let file;
  let created = [];
  let bytes = 0;
  const discard = () => {
    file?.discard();
    removeCreatedDirs(created);
  };
  const append = (data) => {
    file.append(data);
    bytes += data.length;
  };
  const save = (mime, msg) => {
    if (!file) {
      const opened = openOutputDir(dir);
      created = opened.created;
      file = openClaimedFile(opened.folder, base, 'mbox');
      openArchives.add(discard);
      if (openArchives.size === 1) process.once('exit', discardOpenArchives);
    }
    const from = msg.from?.emailAddress?.address || 'unknown@unknown.com';
    // Only the separator needs a date, even for undated mail (#562, #587).
    let ms = Date.parse(msg.receivedDateTime);
    if (Number.isNaN(ms)) ms = Date.parse(msg.sentDateTime);
    const msgDate = new Date(Number.isNaN(ms) ? 0 : ms);
    const mboxDate = msgDate.toUTCString().replace('GMT', '+0000');
    append(Buffer.from(`From ${from} ${mboxDate}\n`));
    append(escapeFromLines(mime));
    append(Buffer.from('\n\n'));
  };

  try {
    const run = await exportInOrder(
      messages,
      (msg) => callGraphAPIRaw(accessToken, msg.id, prefix),
      save,
      { singleFile: true }
    );
    file?.close();
    return { ...run, files: file ? [file.path] : [], bytes };
  } catch (error) {
    discard();
    throw error;
  } finally {
    openArchives.delete(discard);
    if (!openArchives.size) process.removeListener('exit', discardOpenArchives);
  }
}

/**
 * The messages an export wrote, each with its number: all of them, less those
 * an eml or mbox export is missing.
 * @param {Array<object>} messages - In the order exported
 * @param {object|null} mime - `exportInOrder` result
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
  emailId ? `Message ${number} (ID ${codeSpan(emailId)})` : `Message ${number}`;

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

/** Every failed and untried message for `_meta`; the text lists only some. */
function missingMeta(mime) {
  const { failed = [], notTried = [] } = mime || {};
  return {
    ...(failed.length > 0 && {
      failures: failed.map(({ emailId, cause }) => ({
        emailId,
        error: failureReason(cause),
      })),
    }),
    ...(notTried.length > 0 && { notTried }),
  };
}

/** The tool error for an eml or mbox export that wrote no file at all. */
function noMessageError(messages, mime, sharedMailbox) {
  const summary =
    messages.length === 1
      ? "Couldn't export the conversation's message; no file was written"
      : `Couldn't export any of the conversation's ${messages.length} messages; no file was written`;
  return {
    ...batchFailureError(
      summary,
      mime.failed.map((f) => ({ label: messageLabel(f), error: f.cause })),
      messageFailureOptions(sharedMailbox),
      notTriedText(messages, mime)
    ),
    _meta: {
      successful: 0,
      failed: mime.failed.length,
      ...missingMeta(mime),
    },
  };
}

/**
 * Save the attachments of an exported conversation's messages (#452), each
 * named `<message number>_<attachment name>`. One request per message that
 * has any (Graph's `hasAttachments`, false when there are only inline
 * images), under the same stop rule as the messages.
 * @param {string} accessToken
 * @param {string} prefix - Mailbox resource prefix
 * @param {Array<object>} messages - In the order exported
 * @param {object|null} mime - `exportInOrder` result: messages it couldn't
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
      `Saved in ${codeSpan(folder)}, each named after its message's number:\n`,
      ...savedAttachmentLines(saved)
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
        skipped.map((s) => `- ${skippedName(s.name)} (message ${s.number})`),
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
 * @param {string} [args.outputDir] - Output directory (default: a private
 *   folder in the system temp directory)
 * @param {boolean} [args.includeAttachments] - Save attachments beside the
 *   export (default: true; for eml and mbox, whose files hold the attachments
 *   already, only when true is passed)
 * @param {string} [args.order] - Message order: 'chronological' or 'reverse' (default: chronological)
 * @returns {object} - MCP response with export status
 */
async function handleExportConversation(args) {
  const conversationId = args.conversationId;
  const format = (args.format || 'markdown').toLowerCase();
  const attachmentsInside = ['eml', 'mbox'].includes(format);
  const includeAttachments = args.includeAttachments ?? !attachmentsInside;
  const order = args.order || 'chronological';
  const sharedMailbox = namedMailbox(args);
  const prefix = buildMailboxPrefix(sharedMailbox);

  // A format this target can't write is refused before anything else (#447).
  const refusal = formatRefusal('conversation', format);
  if (refusal) return refusal;

  if (!conversationId) {
    return toolError('Conversation ID is required.', {
      nextStep:
        'Find the thread with `search-emails` and groupByConversation=true, then pass its `conversationId`.',
    });
  }

  // Resolve and check the directory before fetching anything; write only to
  // the resolved path. Without one, the default is the same as for
  // target=message (F-29).
  let resolvedDir;
  try {
    resolvedDir = outputDirFor(args.outputDir);
  } catch (error) {
    if (!(error instanceof OutputPathError)) throw error;
    return toolError(error.message, { nextStep: error.nextStep });
  }

  try {
    const accessToken = await ensureAuthenticated();

    const preset = format === 'csv' ? 'export-csv' : 'export';
    const { messages, truncated } = await fetchConversationMessages(
      accessToken,
      prefix,
      conversationId,
      format === 'mbox'
        ? mergeFields('export-mime', ['sentDateTime'])
        : getEmailFields(attachmentsInside ? 'export-mime' : preset),
      {
        limit: EXPORT_CONVERSATION_MESSAGE_LIMIT,
        newestFirst: order === 'reverse',
      }
    );

    if (messages.length === 0) {
      return toolError(
        `No messages found for conversation ID: ${conversationId}`,
        { nextStep: CONVERSATION_ID_NEXT_STEP }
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
      writeInDir(dir, (folder) =>
        writeClaimedFile(folder, base, extension, null, content, 'utf8')
      );

    const exportedFiles = [];
    const exportStats = { messages: messages.length, bytes: 0 };
    // eml and mbox: any messages the export is missing, and eml's folder
    let mime = null;

    switch (format) {
      case 'eml':
      case 'mbox': {
        const write = format === 'eml' ? writeEmlFiles : writeMbox;
        mime = await write(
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

      case 'markdown': {
        // Export as threaded Markdown document
        const mdContent = [];

        mdContent.push(
          `# Email Conversation: ${inlineText(messages[0].subject) || '(no subject)'}\n`
        );
        mdContent.push(`**Exported**: ${formatDate(new Date().toISOString())}`);
        mdContent.push(`**Messages**: ${messages.length}`);
        mdContent.push(`**Conversation ID**: \`${conversationId}\`\n`);
        mdContent.push('---\n');

        for (let i = 0; i < messages.length; i++) {
          const msg = messages[i];
          mdContent.push(`## Message ${i + 1}/${messages.length}\n`);
          if (msg.from !== undefined) {
            mdContent.push(
              `**From**: ${inlineText(formatEmailAddress(msg.from?.emailAddress))}`
            );
          }
          if (msg.toRecipients !== undefined) {
            mdContent.push(
              `**To**: ${inlineText(msg.toRecipients?.map(shortAddress).filter(Boolean).join(', '))}`
            );
          }
          if (msg.ccRecipients?.length) {
            mdContent.push(
              `**CC**: ${inlineText(msg.ccRecipients.map(shortAddress).filter(Boolean).join(', '))}`
            );
          }
          mdContent.push(`**Date**: ${formatDate(msg.receivedDateTime)}`);
          mdContent.push(
            `**Subject**: ${inlineText(msg.subject) || '(no subject)'}\n`
          );

          // Body content
          if (msg.body?.content) {
            if (msg.body.contentType === 'html') {
              mdContent.push(quoteBlock(stripHtml(msg.body.content)));
            } else {
              mdContent.push(quoteBlock(msg.body.content));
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
          const { dir, name } = path.parse(exportedFiles[0]);
          return makeClaimedDir(dir, `${name}_attachments`);
        })
      : null;

    // Format result
    const failed = mime?.failed || [];
    const notTried = mime?.notTried || [];
    const exportedCount = messages.length - failed.length - notTried.length;
    const partial = exportedCount < messages.length;

    const output = [];
    output.push(`# Conversation ${partial ? 'Partly ' : ''}Exported\n`);
    output.push(
      `**Subject**: ${inlineText(messages[0].subject) || '(no subject)'}`
    );
    output.push(`**Format**: ${format.toUpperCase()}`);
    output.push(
      partial
        ? `**Messages**: ${exportedCount} of ${messages.length} exported`
        : `**Messages**: ${messages.length}`
    );
    if (truncated) output.push(truncationNote(exportStats.messages));
    output.push(`**Total Size**: ${formatSize(exportStats.bytes)}`);
    output.push(
      `**Output Directory**: ${codeSpan(mime?.folder || path.dirname(exportedFiles[0]))}\n`
    );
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
        ...missingMeta(mime),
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
