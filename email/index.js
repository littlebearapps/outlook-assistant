/**
 * Email module for Outlook Assistant server
 *
 * Consolidated from 17 tools to 6 for token efficiency.
 */
const handleListEmails = require('./list');
const { handleSearchEmails, handleSearchByMessageId } = require('./search');
const handleReadEmail = require('./read');
const handleSendEmail = require('./send');
const handleMarkAsRead = require('./mark-as-read');
const {
  handleListAttachments,
  handleDownloadAttachment,
  handleGetAttachmentContent,
} = require('./attachments');
const { handleExportEmail, handleBatchExportEmails } = require('./export');
const handleListEmailsDelta = require('./delta');
const { handleGetEmailHeaders } = require('./headers');
const { handleGetMimeContent } = require('./mime');
const {
  handleListConversations,
  handleGetConversation,
  handleExportConversation,
} = require('./conversations');
const { withCount } = require('./count');
const { withUnappliedNote } = require('./unapplied-filters');
const { handleGetMailTips } = require('./mail-tips');
const handleDraft = require('./draft');

// Import flag handlers from advanced module
const { handleSetMessageFlag, handleClearMessageFlag } = require('../advanced');
const {
  BODY_FORMATS,
  BODY_FORMAT_DESCRIPTION,
} = require('../utils/body-format');
const { toolMetadata } = require('../utils/risk-classes');
const { toolError } = require('../utils/tool-error');
const { namedMailbox } = require('../utils/mailbox');

// Search and batch export use the same date window (#587).
const receivedAfterDescription =
  'Only mail received at or after this ISO 8601 date or time. Without Z or an offset, use OUTLOOK_DEFAULT_TIMEZONE. A day, month or year alone means its first instant. A repeated time means its first occurrence.';
const receivedBeforeDescription =
  'Only mail received at or before this ISO 8601 date or time. The whole second is included unless you give a non-zero fraction. Without Z or an offset, use OUTLOOK_DEFAULT_TIMEZONE. A day, month or year alone means its first instant. A repeated time means its last occurrence.';

/**
 * Which messages an `update-email` call means when it gives both `id` and
 * `ids`. An action uses only one of them, so a call where they disagree would
 * leave a message unchanged and still report success: it is refused.
 * @param {{action: string, id?: string, ids?: string[]}} args
 * @returns {{id?: string, ids?: string[], places?: number[], refusal?: object}}
 *   The IDs to send: spaces around them and blanks are dropped. places: where
 *   each of `ids` was in the caller's list, from 1, to name a failure by (#542)
 */
function messagesToUpdate({ action, id, ids }) {
  const given = (ids || [])
    .map((item, i) => ({ item: item.trim(), place: i + 1 }))
    .filter(({ item }) => item);
  const listed = given.map(({ item }) => item);
  const batch = { ids: listed, places: given.map(({ place }) => place) };
  const single = id?.trim();
  if (listed.length === 0) return single ? { id: single } : {};
  if (!single) return batch;
  if (action === 'mark-read' || action === 'mark-unread') {
    if (listed.every((item) => item === single)) return { id: single };
    return {
      refusal: toolError(
        `${action} changes one message, \`id\`, but \`ids\` names others too. Nothing was changed.`,
        {
          nextStep:
            'Pass `id`, leave `ids` out, and make the call once per message. `ids` works only with flag, unflag and complete.',
        }
      ),
    };
  }
  if (listed.includes(single)) return batch;
  return {
    refusal: toolError(
      "`id` names a message that isn't in `ids`. Nothing was changed.",
      {
        nextStep:
          'Pass every message in `ids` and leave `id` out, or pass `id` alone for one message.',
      }
    ),
  };
}

// Consolidated email tool definitions (17 → 6)
const emailTools = [
  {
    name: 'search-emails',
    description:
      'Search, list, sync or group emails by thread (read-only). No params: recent emails in `folder` (default `inbox`). `query`/`from`/`to`/`subject`/date filters: search, combined as an OData filter. `searchExpression` (deprecated alias `kqlQuery`): a raw Graph `$search` expression. `deltaMode: true`: current state and a `deltaToken` for later changes. `groupByConversation: true`: conversation threads. `conversationId`: the messages in one thread. `internetMessageId`: up to 10 emails with that RFC Message-ID. `sharedMailbox` (alias `email`) searches a shared/delegated mailbox, custom folders and nested paths included. Graph `$search` takes no other filter: a `query` that needs one is answered by OData filters or local matching, and a `searchExpression` reports the filters it could not apply. Only search mode returns `_meta.searchMetadata`, which names the strategy that answered, with or without matches. Returns up to `count` messages (id/subject/from/receivedDateTime/preview); `outputVerbosity` expands them.',
    ...toolMetadata('search-emails', 'Search Emails'),
    inputSchema: {
      type: 'object',
      properties: {
        // Mode selectors (all optional — defaults to list mode)
        deltaMode: {
          type: 'boolean',
          description:
            'Enable delta sync mode. Returns only changes since last sync. Use deltaToken for subsequent calls; an initial sync larger than `maxResults` arrives over several pages, each returning a continuation token to pass back until a delta token is returned. Search filters are not applied, and the result names any that were given. Honors `sharedMailbox`/`email` (and custom `folder` paths) to sync within a shared/delegated mailbox. In `_meta.changesSummary` after the first sync, `updated` counts new and changed messages together (Graph does not say which) and `deleted` counts messages moved out of the folder or deleted.',
        },
        internetMessageId: {
          type: 'string',
          description:
            'Look up email by Message-ID header (e.g. <abc123@example.com>). Returns up to 10 matches across all folders. A partial result says when a later page failed. Search filters are not applied, and the result names any that were given. Honours `sharedMailbox`/`email` to look up within a shared/delegated mailbox.',
        },
        conversationId: {
          type: 'string',
          description:
            'Get the messages in a conversation thread by conversationId, oldest first (up to 100; a longer thread is marked truncated — use `export target=conversation` for up to 1000). At most 80,000 characters in all: to fit, long bodies and recipient lists are shortened, then the oldest messages left out, and a note says what. Search filters are not applied, and the result names any that were given. Honors `sharedMailbox`/`email` to thread within a shared/delegated mailbox.',
        },
        groupByConversation: {
          type: 'boolean',
          description:
            'List conversations (threads) and not individual emails. Applies `from`, `to`, `subject`, `hasAttachments`, `unreadOnly`, `receivedAfter`, `receivedBefore`, `folder`, `searchAllFolders` and `sharedMailbox`/`email` as a search does; a thread is listed when a message in it matches. `query`, `searchExpression` and `kqlQuery` are refused. Reads at most 200 matching messages, newest first, with two exceptions: when Graph refuses a filter (`to`, on personal accounts) or the sort, the newest 500 messages (`OUTLOOK_SEARCH_SCAN_LIMIT`) are checked locally and every match counts; and over 200 matches for a `to` that Graph applies (Microsoft 365) come in no set order, so the newest may be missing. The result says when some were not read.',
        },
        // Search/list params
        query: {
          type: 'string',
          description:
            "Free-text search. Omit for list mode. Alone or with only date and boolean filters, it is sent to Graph `$search`, which matches subject, body and sender. It matches whole words or their beginnings. The date window is sent inside that `$search`, unless `query` has a quote, bracket or backslash; boolean filters are applied to its results, newest first, checking up to 250 messages per search. With `from`, `to` or `subject`, those go to Graph as a filter and `query` is matched against each result's subject, preview and sender. If nothing passes, this falls back to a subject substring match (all words must appear in the subject) with the filters applied server-side. With `searchAllFolders`, if `$search` answers but no result passes, Junk Email and Deleted Items are searched separately, even after 250 messages or a subject match. The response names the strategy used and says when coverage was partial.",
        },
        searchExpression: {
          type: 'string',
          description:
            'Raw Microsoft Graph `$search` expression (KQL), e.g. `invoice OR receipt`. It replaces `from`, `to`, `subject` and `query`. A date alone means a UTC day, so use a full UTC time such as `subject:"tax invoice" AND received>=2026-03-01T13:00:00Z` for the start of 2 March in Melbourne. Sent as one double-quoted string (unchanged if already quoted, otherwise wrapped with `"` and `\\` escaped). Separate `receivedAfter`, `receivedBefore`, `hasAttachments` and `unreadOnly` are listed in `droppedFilters` and do not apply. Operators are upper-case (`AND`, `OR`, `NOT`). Terms match whole words or their beginnings. Results are newest first. With `searchAllFolders: true`, Graph leaves out Deleted Items and Junk Email. An expression made only of `from:`, `to:` and `subject:` terms is sent as written. If Graph refuses it (personal accounts do) or finds nothing, OData filters retry it with substring matching and separate date and boolean filters (`raw-kql-translated`). No other expression is retried on a miss.',
        },
        kqlQuery: {
          type: 'string',
          description:
            'DEPRECATED alias for `searchExpression` (this was never full KQL — it is a Graph `$search` expression).',
        },
        folder: {
          type: 'string',
          description:
            "Email folder (default: 'inbox'). Accepts a well-known name ('sent', 'junk': always Outlook's own folder), a custom/localized display name, a nested path like `Inbox/Subfolder`, or a folder ID.",
        },
        sharedMailbox: {
          type: 'string',
          description:
            'Email address of a shared/delegated mailbox to search (default: the signed-in account). Combine with `folder` (incl. custom subfolders/paths) or `searchAllFolders`. Work/school only; needs the server opt-in setting OUTLOOK_SHARED_MAILBOX (otherwise the call is refused with setup guidance).',
        },
        email: {
          type: 'string',
          description: 'Alias for `sharedMailbox`.',
        },
        from: {
          type: 'string',
          description: 'Filter by sender email/name',
        },
        to: {
          type: 'string',
          description:
            'Filter by recipient email/name. Personal Outlook.com accounts reject the server-side recipient filter, in which case this is matched locally over the 500 most recent messages only (raise with `OUTLOOK_SEARCH_SCAN_LIMIT`). On a large archive, pair `to` with `receivedAfter`/`receivedBefore` to reach older mail; the response says so when the scan was truncated.',
        },
        subject: {
          type: 'string',
          description: 'Filter by subject',
        },
        hasAttachments: {
          type: 'boolean',
          description: 'Filter to emails with attachments',
        },
        unreadOnly: {
          type: 'boolean',
          description: 'Filter to unread emails only',
        },
        receivedAfter: {
          type: 'string',
          description: receivedAfterDescription,
        },
        receivedBefore: {
          type: 'string',
          description: `${receivedBeforeDescription} For older mail, pass the value a result gives (\`_meta.nextReceivedBefore\`) unchanged.`,
        },
        searchAllFolders: {
          type: 'boolean',
          description: 'Search across all mail folders',
        },
        // No `minimum` or `maximum`: a client that checks schemas would refuse
        // the call. count.js cuts a higher number to 50 and refuses less than
        // 1 for a list or search; a delta sync, conversation or
        // internetMessageId lookup ignores `count`, filler 0 included. (#437)
        count: {
          type: 'number',
          description:
            'Number of results, 1 to 50 (list default: 25, search default: 10, conversations default: 20). With `groupByConversation`, 0 also means 20. A higher number is cut to 50 and the result says so. There is no page cursor: when the result says there may be more emails, raise `count` or pass the `receivedBefore` it gives.',
        },
        outputVerbosity: {
          type: 'string',
          enum: ['minimal', 'standard', 'full'],
          description:
            'Output detail level (default: standard). Received times use OUTLOOK_DEFAULT_TIMEZONE. For paging, copy the exact receivedBefore value given.',
        },
        // Delta mode params
        deltaToken: {
          type: 'string',
          description:
            'Token from previous delta call for incremental sync (deltaMode only). Pass it exactly as returned: only a Microsoft Graph messages delta link is accepted. The token is authoritative — it encodes its own mailbox and folder, so `folder` is ignored. A token that names a different mailbox by address is rejected; one that names it by object ID cannot be compared with `sharedMailbox` and is followed. A token for a shared mailbox needs the server opt-in setting OUTLOOK_SHARED_MAILBOX.',
        },
        maxResults: {
          type: 'number',
          description:
            'Delta sync page size with `deltaMode`; another name for `count` in a list, search or conversation listing. With `deltaMode`: 1-200, default 100, sent to Graph as the `Prefer: odata.maxpagesize` header. It sizes each page, not the whole sync: while a page returns a continuation token, keep calling with that token until a delta token is returned, and pass the same `maxResults` on every page (an omitted value means 100).',
        },
        // Conversation params
        includeHeaders: {
          type: 'boolean',
          description:
            'Include email headers for each message (conversationId only)',
        },
      },
      additionalProperties: false,
      required: [],
    },
    handler: async (args) => {
      // Route to appropriate handler based on mode
      if (args.deltaMode) {
        const changes = await handleListEmailsDelta(args);
        return withUnappliedNote(changes, 'deltaMode', args);
      }
      if (args.internetMessageId) {
        const found = await handleSearchByMessageId({
          messageId: args.internetMessageId,
          outputVerbosity: args.outputVerbosity,
          sharedMailbox: namedMailbox(args),
        });
        return withUnappliedNote(found, 'internetMessageId', args);
      }
      if (args.conversationId) {
        return handleGetConversation(args);
      }
      // `maxResults` sizes delta pages; here it is another name for `count`.
      const countNames = ['count', 'maxResults'];
      if (args.groupByConversation) {
        // 0 has always meant the default here.
        const grouped = {
          ...args,
          count: args.count || undefined,
          maxResults: args.maxResults || undefined,
        };
        return withCount(handleListConversations, grouped, countNames);
      }
      // Blank terms alone keep list mode and its default count (#569).
      if (
        [
          args.query,
          args.from,
          args.to,
          args.subject,
          args.searchExpression,
          args.kqlQuery,
        ].some((term) => term && /\S/.test(term)) ||
        args.hasAttachments ||
        args.unreadOnly ||
        args.receivedAfter ||
        args.receivedBefore ||
        args.searchAllFolders
      ) {
        return withCount(handleSearchEmails, args, countNames);
      }
      // Default: list mode
      return withCount(handleListEmails, args, countNames);
    },
  },
  {
    name: 'read-email',
    description:
      'Read a single email by id (read-only). Returns subject, from/to/cc/bcc, date and the body as plain text in a code fence (HTML tags removed, so formatting and link addresses are lost): up to 2,000 characters by default, up to 40,000 with `outputVerbosity: full`; a cut body ends with a note on how to get the rest. With `headersMode: true`: returns RFC-822 forensic headers in place of the body (DKIM, SPF, DMARC, Received chain, Message-ID, Authentication-Results) — `importantOnly: true` for the security-relevant subset, `groupByType: true` for a category-bucketed view, `raw: true` for JSON. With `includeHeaders: true` (non-headers-mode): adds basic headers alongside the body. **If the id came from a shared/delegated mailbox (e.g. via `search-emails` or `access-shared-mailbox` with `sharedMailbox` set), you MUST pass the same `sharedMailbox` (or alias `email`) here** — message IDs are mailbox-scoped, and reading a shared-mailbox id without it fails with 404 ErrorInvalidMailboxItemId.',
    ...toolMetadata('read-email', 'Read Email'),
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'ID of the email to read',
        },
        sharedMailbox: {
          type: 'string',
          description:
            'Email address of the shared/delegated mailbox the id belongs to. Required when the id was obtained from a shared mailbox — message IDs are mailbox-scoped and reading without it returns 404 ErrorInvalidMailboxItemId. Requires delegate access + Mail.Read.Shared. Work/school only; needs the server opt-in setting OUTLOOK_SHARED_MAILBOX (otherwise the call is refused with setup guidance).',
        },
        email: {
          type: 'string',
          description: 'Alias for `sharedMailbox`.',
        },
        headersMode: {
          type: 'boolean',
          description:
            'Return forensic headers in place of the email content (default: false)',
        },
        includeHeaders: {
          type: 'boolean',
          description:
            'Include basic headers alongside email content (default: false)',
        },
        outputVerbosity: {
          type: 'string',
          enum: ['minimal', 'standard', 'full'],
          description:
            'Output detail level (default: standard). minimal: body preview only; standard: body up to 2,000 characters; full: adds IDs, body up to 40,000 characters. For a longer body, export it with `export` target=message.',
        },
        // Headers mode params
        groupByType: {
          type: 'boolean',
          description:
            'Group headers by category (headersMode only, default: false)',
        },
        importantOnly: {
          type: 'boolean',
          description:
            'Show only important headers (headersMode only, default: false)',
        },
        raw: {
          type: 'boolean',
          description:
            'Return the headers as raw JSON, not Markdown (headersMode only, default: false)',
        },
      },
      additionalProperties: false,
      required: ['id'],
    },
    handler: async (args) => {
      if (args.headersMode) {
        return handleGetEmailHeaders(args);
      }
      return handleReadEmail(args);
    },
  },
  {
    name: 'send-email',
    description:
      'Compose and send an email immediately (destructive: sends external comms). Safety controls: `dryRun: true` returns the composed message for review without sending; `checkRecipients: true` runs `get-mail-tips` first and returns its warnings. If the tips show an out-of-office reply, a full mailbox, a delivery restriction, external recipients, groups with external members or recipients Graph could not check, the send is refused until repeated with `acknowledgeWarnings: true`. Personal Outlook.com accounts return no tips, and no warnings is not proof of delivery. Subject to the session limit (`OUTLOOK_MAX_SEND_EMAIL_PER_SESSION`, else `OUTLOOK_MAX_EMAILS_PER_SESSION`; 0 refuses every send) and recipient allowlist (`OUTLOOK_ALLOWED_RECIPIENTS`) when configured; both refuse before any Graph request. A `draft` can be reviewed in Outlook before sending. Recipients: comma-separated string. `sharedMailbox` sends as a shared mailbox, with the same checks.',
    ...toolMetadata('send-email', 'Send Email'),
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Comma-separated recipient email addresses',
        },
        cc: {
          type: 'string',
          description: 'Comma-separated CC email addresses',
        },
        bcc: {
          type: 'string',
          description: 'Comma-separated BCC email addresses',
        },
        subject: {
          type: 'string',
          description:
            'Email subject. Saved as given: for `&lt;`, `&#96;`, `!\\[` or `]\\(` in a subject copied from a result, write `<`, a backtick, `![` or `](`.',
        },
        body: {
          type: 'string',
          description: 'Email body (plain text or HTML)',
        },
        bodyFormat: {
          type: 'string',
          enum: BODY_FORMATS,
          description: BODY_FORMAT_DESCRIPTION,
        },
        importance: {
          type: 'string',
          enum: ['normal', 'high', 'low'],
          description: 'Email importance (default: normal)',
        },
        saveToSentItems: {
          type: 'boolean',
          description: 'Save to sent items (default: true)',
        },
        dryRun: {
          type: 'boolean',
          description:
            'Preview email without sending (default: false). Returns composed email for review.',
        },
        checkRecipients: {
          type: 'boolean',
          description:
            'Check recipients with mail tips before sending (default: false). Out-of-office, mailbox full, delivery restrictions, external recipients, groups with external members or recipients Graph could not check refuse the send unless acknowledgeWarnings=true. Combine with dryRun=true for pre-send review.',
        },
        acknowledgeWarnings: {
          type: 'boolean',
          default: false,
          description:
            'Send even though checkRecipients flagged an out-of-office reply, a full mailbox, a delivery restriction, external recipients, groups with external members or recipients Graph could not check (default: false). Without it those warnings refuse the send. Pass only after the user has seen the warnings. No effect without checkRecipients.',
        },
        sharedMailbox: {
          type: 'string',
          // Not blank, 0 or false: a call that names a shared mailbox must never
          // go out as the signed-in user (#422).
          minLength: 1,
          description:
            'Email address of a shared mailbox to send as (default: the signed-in account). The mail goes out from that address, and its sent copy is saved in that mailbox\'s Sent Items; saveToSentItems: false skips that, unless an Exchange admin setting keeps a copy anyway. Work/school only; needs the server opt-in setting OUTLOOK_SHARED_MAILBOX=send (otherwise the call is refused with setup guidance) and Exchange permissions on the mailbox: Full Access, plus "Send As" (the shared address is the sender) or "Send on Behalf" ("you on behalf of" it). Without them, Graph answers 403 and the email is not sent. When OUTLOOK_SEND_AS_MAILBOXES is set, only a mailbox on that list is accepted.',
        },
      },
      additionalProperties: false,
      required: ['to', 'subject', 'body'],
    },
    handler: handleSendEmail,
  },
  {
    name: 'draft',
    description:
      'Manage drafts (destructive, includes `send` and `delete`). Misplaced fields are refused by name. action=`create` saves a draft and returns its id. action=`update` changes only the fields passed: `to`/`cc`/`bcc` replace that list ("" clears it), and `body` replaces your text but keeps the quoted thread of a reply or forward, or is refused (see `replaceThread`). action=`send` counts against the `send-email` session limit (0 refuses every send). action=`delete` moves a draft to Recoverable Items. update/send/delete refuse any `id` that is not an unsent draft. action=`reply`/`reply-all`/`forward` creates a draft from a message `id`; `comment` goes above the quoted original (not with `body`). Replies add `to`/`cc`/`bcc` to the original\'s people; forward needs `to`. The recipient allowlist (OUTLOOK_ALLOWED_RECIPIENTS) covers every action but delete. If a new reply fails this check, the server tries to delete it and reports the outcome. `sharedMailbox`: act in and as a shared mailbox. Returns the draft or a status.',
    ...toolMetadata('draft', 'Draft Operations'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'create',
            'update',
            'send',
            'delete',
            'reply',
            'reply-all',
            'forward',
          ],
          description: 'Action to perform (required)',
        },
        id: {
          type: 'string',
          description:
            'Draft or message ID. Required for every action but create. send and delete take only id and optional sharedMailbox. update/send/delete need a draft ID; reply/reply-all/forward take any message ID.',
        },
        to: {
          type: 'string',
          description:
            'Comma-separated recipient email addresses (required for forward). `update` replaces the whole list and a blank value CLEARS it, so omit it to keep the list. `reply`/`reply-all` add these people to the ones filled in from the message.',
        },
        cc: {
          type: 'string',
          description:
            'Comma-separated CC email addresses. `update` replaces the whole list and a blank value CLEARS it, so omit it to keep the list. `reply`/`reply-all` add these people.',
        },
        bcc: {
          type: 'string',
          description:
            'Comma-separated BCC email addresses. `update` replaces the whole list and a blank value CLEARS it, so omit it to keep the list. `reply`/`reply-all` add these people.',
        },
        subject: {
          type: 'string',
          description:
            'Email subject. On `reply`, `reply-all` and `forward` it replaces the RE:/FW: one filled in. Saved as given: for `&lt;`, `&#96;`, `!\\[` or `]\\(` in a subject copied from a result, write `<`, a backtick, `![` or `](`.',
        },
        body: {
          type: 'string',
          description:
            'Email body (plain text or HTML). On `update` of a reply or forward, pass only your own text: it replaces the text above the quoted thread, and the thread is kept.',
        },
        bodyFormat: {
          type: 'string',
          enum: BODY_FORMATS,
          description: `${BODY_FORMAT_DESCRIPTION} Applies to \`comment\` too. Needs a \`body\` or \`comment\`: a call without one is refused.`,
        },
        importance: {
          type: 'string',
          enum: ['normal', 'high', 'low'],
          description: 'Email importance (default: normal)',
        },
        comment: {
          type: 'string',
          description:
            'Text for reply/reply-all/forward, plain or HTML, put above the quoted original. Cannot combine with body.',
        },
        replaceThread: {
          type: 'boolean',
          description:
            'action=update with `body`: true replaces the whole body, quoted thread included. Default false: the thread is kept, and the update is refused if it cannot be told apart from the rest.',
        },
        dryRun: {
          type: 'boolean',
          description:
            'Preview only (action=create): shows the draft without saving it. Other actions refuse dryRun and change nothing. Default false.',
        },
        checkRecipients: {
          type: 'boolean',
          description:
            'Check recipients for out-of-office, delivery restrictions before saving (action=create only, default: false)',
        },
        sharedMailbox: {
          type: 'string',
          // Not blank, 0 or false: a call that names a shared mailbox must never
          // go out as the signed-in user (#422).
          minLength: 1,
          description:
            'Email address of a shared mailbox to draft in and send as (default: the signed-in account). Drafts are created in, updated in, sent from and deleted from that mailbox\'s Drafts; reply/reply-all/forward take a message id from that mailbox. Pass it on every call for those ids. `update` with it also sets From to that mailbox. Work/school only; needs the server opt-in setting OUTLOOK_SHARED_MAILBOX=send (otherwise the call is refused with setup guidance) and Exchange permissions on the mailbox: Full Access, plus "Send As" (the shared address is the sender) or "Send on Behalf" ("you on behalf of" it). Without them, Graph answers 403. When OUTLOOK_SEND_AS_MAILBOXES is set, only a mailbox on that list is accepted.',
        },
      },
      additionalProperties: false,
      required: ['action'],
    },
    handler: handleDraft,
  },
  {
    name: 'update-email',
    description:
      'Update message state without modifying content (idempotent — safe to retry). action=`mark-read`/`mark-unread` sets `isRead` on a single message by `id`. action=`flag` sets a follow-up flag with optional `dueDateTime` and `startDateTime`. Give ISO 8601 times. `Z` and ±hh:mm offsets specify an instant. Times without a zone and displayed times use OUTLOOK_DEFAULT_TIMEZONE. Invalid or date-only values and a start after the due time are refused before sign-in. With only `dueDateTime`, the start is 09:00 on the due date, or the due time if earlier. action=`unflag` clears the flag. action=`complete` checks each flag before marking it done. It skips completed flags and reports unreadable flags as failures. Flag/unflag/complete take `id` (single) or `ids` (batch: up to 20 messages per Graph `$batch` request). `sharedMailbox` (alias `email`) updates messages in a shared/delegated mailbox (default: the signed-in account; needs Mail.ReadWrite.Shared and delegate access). Returns a status per message.',
    ...toolMetadata('update-email', 'Update Email'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['mark-read', 'mark-unread', 'flag', 'unflag', 'complete'],
          description: 'Action to perform (required)',
        },
        id: {
          type: 'string',
          description:
            'Single message ID (required for mark-read/mark-unread; flag actions take `id` or `ids`). Refused with an `ids` that names other messages (mark-read/mark-unread) or leaves this one out (flag actions).',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Array of message IDs for batch flag/unflag/complete operations. mark-read/mark-unread change one message per call, by `id`.',
        },
        // Flag params
        dueDateTime: {
          type: 'string',
          description:
            'Due date/time for follow-up (action=flag). ISO 8601 with a time: "2026-03-01T09:00:00Z" or "2026-03-01T09:00:00+10:00" is that exact instant; "2026-03-01T09:00:00" (no zone) is read in the default timezone (OUTLOOK_DEFAULT_TIMEZONE).',
        },
        startDateTime: {
          type: 'string',
          description:
            'Start date/time for follow-up (action=flag), at or before dueDateTime in the same format. Defaults to 09:00 on the due date in the default timezone (capped at the due time) when only dueDateTime is given.',
        },
        sharedMailbox: {
          type: 'string',
          description:
            'Email address of the shared/delegated mailbox whose message(s) to update (default: the signed-in account). Requires delegate access + Mail.ReadWrite.Shared. Work/school only; needs the server opt-in setting OUTLOOK_SHARED_MAILBOX=true or send (otherwise, read mode included, the call is refused with setup guidance).',
        },
        email: {
          type: 'string',
          description: 'Alias for `sharedMailbox`.',
        },
      },
      additionalProperties: false,
      required: ['action'],
    },
    handler: async (args) => {
      const { id, ids, places, refusal } = messagesToUpdate(args);
      if (refusal) return refusal;
      const sharedMailbox = namedMailbox(args);
      switch (args.action) {
        case 'mark-read':
          return handleMarkAsRead({
            id,
            ids,
            isRead: true,
            sharedMailbox,
          });
        case 'mark-unread':
          return handleMarkAsRead({
            id,
            ids,
            isRead: false,
            sharedMailbox,
          });
        case 'flag':
          return handleSetMessageFlag({
            messageId: id,
            messageIds: ids,
            places,
            dueDateTime: args.dueDateTime,
            startDateTime: args.startDateTime,
            sharedMailbox,
          });
        case 'unflag':
          return handleClearMessageFlag({
            messageId: id,
            messageIds: ids,
            places,
            markComplete: false,
            sharedMailbox,
          });
        case 'complete':
          return handleClearMessageFlag({
            messageId: id,
            messageIds: ids,
            places,
            markComplete: true,
            sharedMailbox,
          });
        default:
          return toolError(
            "Invalid action. Use 'mark-read', 'mark-unread', 'flag', 'unflag', or 'complete'."
          );
      }
    },
  },
  {
    name: 'attachments',
    description:
      'Inspect or retrieve email attachments. action=`list` (default) returns metadata for all attachments on `messageId` (id, name, contentType, size, isInline) — read-only. action=`view` returns inline content for text/JSON/XML attachments via `attachmentId`; binary types require download. action=`download` saves a file attachment under a new, unique name in `outputDir` (default: a private folder in the system temp directory; auto-created; must be inside the temp directory, ~/Downloads, ~/Documents or OUTLOOK_EXPORT_DIR) and returns the saved file path, also in `_meta.savedPath`; embedded items and cloud links are not saved. `messageId` is required for all actions; `attachmentId` is required for view/download. If `messageId` came from a shared/delegated mailbox, pass the same `sharedMailbox` (or alias `email`) — attachment IDs are scoped to the message and fail under /me otherwise.',
    ...toolMetadata('attachments', 'Attachments'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'view', 'download'],
          description: 'Action to perform (default: list)',
        },
        messageId: {
          type: 'string',
          description: 'Email message ID (required)',
        },
        attachmentId: {
          type: 'string',
          description: 'Attachment ID (action=view/download, required)',
        },
        sharedMailbox: {
          type: 'string',
          description:
            'Email address of the shared/delegated mailbox the messageId belongs to. Required when the message came from a shared mailbox. Requires delegate access + Mail.Read.Shared. Work/school only; needs the server opt-in setting OUTLOOK_SHARED_MAILBOX (otherwise the call is refused with setup guidance).',
        },
        email: {
          type: 'string',
          description: 'Alias for `sharedMailbox`.',
        },
        outputDir: {
          type: 'string',
          description:
            'Absolute directory (or ~/…) to save the file in (action=download, default: a private folder in the system temp directory). Auto-created if missing. Must be inside the system temp directory, ~/Downloads, ~/Documents or OUTLOOK_EXPORT_DIR, with no dot-prefixed folder names.',
        },
        savePath: {
          type: 'string',
          description:
            'DEPRECATED alias for `outputDir`. Will be removed in a future release.',
        },
      },
      additionalProperties: false,
      required: ['messageId'],
    },
    handler: async (args) => {
      const action = args.action || 'list';
      switch (action) {
        case 'view':
          return handleGetAttachmentContent(args);
        case 'download':
          return handleDownloadAttachment(args);
        case 'list':
          return handleListAttachments(args);
        default:
          return toolError(
            `Unknown action '${action}'. Valid actions: list, view, download.`
          );
      }
    },
  },
  {
    name: 'export',
    description:
      'Export emails. target=`message` (default) exports one email by `id` (mime/eml/markdown/json/csv) to `savePath`: a folder (or path ending in `/`, created if missing) gets a unique file name. An existing file is replaced only with `overwrite: true`. target=`messages` needs non-blank IDs (`emailIds`) or search criteria (`searchQuery`/`query`). Up to 100 messages per call in `outputDir`. target=`conversation` exports a thread (up to 1000 messages) by `conversationId` into `outputDir` (eml/mbox/markdown/json/html/csv; `order: "reverse"` for newest first). target=`mime` returns raw RFC-822 MIME for `id` (`headersOnly`, `base64`, `maxSize`, default 1MB). Files are written only inside the system temp directory (default: a private folder), ~/Downloads, ~/Documents or OUTLOOK_EXPORT_DIR, never to dot-prefixed names. Pass `sharedMailbox` (alias `email`) when the IDs come from a shared mailbox. For file exports, `includeAttachments` defaults to false for batches and eml or mbox conversations, true otherwise.',
    ...toolMetadata('export', 'Export Emails'),
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['message', 'messages', 'conversation', 'mime'],
          description: 'Export target (default: message)',
        },
        // Single message export
        id: {
          type: 'string',
          description: 'Email ID (target=message/mime, required)',
        },
        format: {
          type: 'string',
          enum: ['mime', 'eml', 'markdown', 'json', 'mbox', 'html', 'csv'],
          description:
            'Export format (default: markdown). target=message: mime/eml/markdown/json/csv. target=messages: mime/eml/markdown/json/csv (csv: one file for all; otherwise one file per message). target=conversation: eml/mbox/markdown/json/html/csv. For these three, any other format is refused before anything is fetched or written. target=mime ignores `format`: it returns raw MIME and writes no file. mime is an alias for eml (same RFC822 bytes, .eml extension on disk).',
        },
        savePath: {
          type: 'string',
          description:
            'Absolute file path or directory, or one starting with ~/ (target=message). Relative paths are refused. Must be inside the system temp directory, ~/Downloads, ~/Documents or OUTLOOK_EXPORT_DIR; one of those itself is always a folder, created if missing. An existing file is not replaced unless overwrite is true.',
        },
        overwrite: {
          type: 'boolean',
          description:
            'Replace an existing file at savePath (target=message, default: false). Never replaces a symlink, a hard-linked file, a dotfile, or a file in a dot-directory below the allowed folder.',
        },
        includeAttachments: {
          type: 'boolean',
          description:
            'Save attached files separately. Default: true for target=message and target=conversation, false for target=messages. A single message lists up to 50 names on disk and every full path in `_meta.attachmentPaths`. A conversation or CSV batch gets an attachment folder beside its file, with names starting with the message or row number. Conversation eml and mbox files already contain attachments, so separate copies need `includeAttachments: true`. Forwarded items and cloud links are skipped. Batch results list the first 10 with message IDs and give every `{emailId, name}` in `_meta.attachmentsSkipped`. For one message or a conversation that field holds names only. Messages with only inline images count as having no attachments.',
        },
        // Batch export
        emailIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Message IDs for target=messages. Blank entries are ignored. Non-blank IDs take precedence over a search. At most 100 per call, counted once each. The result says how many were left out.',
        },
        searchQuery: {
          type: 'object',
          properties: {
            folder: {
              type: 'string',
              description:
                'Folder to search (default: inbox): a well-known name, display name, `Parent/Child` path or folder ID',
            },
            from: {
              type: 'string',
              description:
                'Sender to match: a full address (exact), a domain such as `example.com`, or a name or other text matched against the sender name and address',
            },
            subject: {
              type: 'string',
              description: 'Text the subject must contain',
            },
            receivedAfter: {
              type: 'string',
              description: receivedAfterDescription,
            },
            receivedBefore: {
              type: 'string',
              description: receivedBeforeDescription,
            },
            maxResults: {
              type: 'number',
              description:
                'For a search, give a whole number of at least 1 (default 25, capped at 100), newest messages first. Ignored when exporting by ID.',
            },
          },
          additionalProperties: false,
          description:
            'Search for target=messages when no non-blank emailIds are given. Blank text fields are ignored. Give at least one field or a query. A folder or maxResults alone selects the newest mail (default folder Inbox).',
        },
        query: {
          type: 'string',
          description:
            'Subject text for target=messages when searchQuery.subject is blank or absent. A blank query is ignored.',
        },
        outputDir: {
          type: 'string',
          description:
            'Absolute output directory, or one starting with ~/ (target=messages, required; target=message/conversation, default: a private folder in the system temp directory). Must be inside the system temp directory, ~/Downloads, ~/Documents or OUTLOOK_EXPORT_DIR.',
        },
        // Conversation export
        conversationId: {
          type: 'string',
          description: 'Conversation ID (target=conversation, required)',
        },
        order: {
          type: 'string',
          enum: ['chronological', 'reverse'],
          description:
            'Message order (target=conversation, default: chronological)',
        },
        sharedMailbox: {
          type: 'string',
          description:
            'Email address of a shared/delegated mailbox to export from (default: the signed-in account). Applies to all targets (message/messages/conversation/mime) — pass it whenever the id(s)/conversationId/searchQuery belong to a shared mailbox. Requires delegate access + Mail.Read.Shared. Work/school only; needs the server opt-in setting OUTLOOK_SHARED_MAILBOX (otherwise the call is refused with setup guidance).',
        },
        email: {
          type: 'string',
          description: 'Alias for `sharedMailbox`.',
        },
        // MIME params
        headersOnly: {
          type: 'boolean',
          description: 'MIME headers only, no body (target=mime)',
        },
        base64: {
          type: 'boolean',
          description: 'Return base64 encoded (target=mime)',
        },
        maxSize: {
          type: 'number',
          description:
            'Max content size in bytes (target=mime, default: 1MB, 0 = no limit)',
        },
      },
      additionalProperties: false,
      required: [],
    },
    handler: async (args) => {
      const target = args.target || 'message';
      switch (target) {
        case 'messages':
          return handleBatchExportEmails(args);
        case 'conversation':
          return handleExportConversation(args);
        case 'mime':
          return handleGetMimeContent(args);
        case 'message':
          return handleExportEmail(args);
        default:
          return toolError(
            `Unknown export target '${target}'. Valid targets: message, messages, conversation, mime.`
          );
      }
    },
  },
  {
    name: 'get-mail-tips',
    description:
      'Pre-send recipient validation via Graph `POST /me/getMailTips` (read-only; uses the existing `Mail.Read` scope — no extra permissions). Returns per-recipient tips covering automatic replies (out-of-office), mailbox full status, custom admin mail tips, delivery restrictions, moderation requirements, external-vs-internal scope, max message size, and group member counts (total + external). Use ahead of `send-email` or `draft` action=`create` to catch issues like OOO replies or external-recipient warnings before the message goes out; `send-email`/`draft` accept `checkRecipients: true` to invoke this automatically. Accepts either a comma-separated string or an array of addresses; `tipTypes` filters which tips are requested (defaults to all).',
    ...toolMetadata('get-mail-tips', 'Mail Tips'),
    inputSchema: {
      type: 'object',
      properties: {
        recipients: {
          oneOf: [
            {
              type: 'array',
              items: { type: 'string' },
              description: 'Array of email addresses to check',
            },
            {
              type: 'string',
              description: 'Comma-separated email addresses to check',
            },
          ],
          description: 'Email addresses to check for mail tips',
        },
        tipTypes: {
          type: 'string',
          description:
            'Comma-separated tip types to request (default: all). Options: automaticReplies, mailboxFullStatus, customMailTip, externalMemberCount, totalMemberCount, maxMessageSize, deliveryRestriction, moderationStatus, recipientScope, recipientSuggestions',
        },
      },
      additionalProperties: false,
      required: ['recipients'],
    },
    handler: handleGetMailTips,
  },
];

module.exports = {
  emailTools,
  handleDraft,
  handleListEmails,
  handleSearchEmails,
  handleSearchByMessageId,
  handleReadEmail,
  handleSendEmail,
  handleMarkAsRead,
  handleListAttachments,
  handleDownloadAttachment,
  handleGetAttachmentContent,
  handleExportEmail,
  handleBatchExportEmails,
  handleListEmailsDelta,
  handleGetEmailHeaders,
  handleGetMimeContent,
  handleListConversations,
  handleGetConversation,
  handleExportConversation,
  handleGetMailTips,
};
