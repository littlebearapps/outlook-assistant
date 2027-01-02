---
tags:
  - mcp
---

# Tools Reference - Outlook Assistant

Quick reference for all 22 MCP tools across 9 modules. Each tool includes MCP safety annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).

Dates in results use `OUTLOOK_DEFAULT_TIMEZONE` (default `Australia/Melbourne`). For example, mail received at `2026-04-02T22:00:00Z` shows `3 Apr 2026, 9:00 am GMT+11:00`. Folder and conversation ranges show days such as `3 Apr 2026`. Timed calendar events and automatic-reply schedules also show UTC. Use `_meta` for exact values where available.

## Fields for another action

`folders`, `manage-rules`, `manage-contact`, `manage-category`, `manage-focused-inbox`, `attachments` and `update-email` check which fields the action takes. A change, including a preview, refuses a misplaced field before sign-in and says which action takes it. A successful read names unused fields above the result and in `_meta.unappliedFields`. For example, `manage-contact` list leaves `query` unapplied and search cannot filter by `folderName`. Only `attachments` download saves a file. Two documented exceptions still work with a note. A folder move accepts `sourceFolder` but locates each message by ID. Contact changes accept `count` but always handle one contact.

Leave unused fields out or pass `null`. Blank text, empty lists, false, zero and default values in unused fields count as left out where the schema accepts them. One exception is `isEnabled: false` (including `0`), which asks to disable a rule. Use `update` with `sequence` to change its priority too. The earlier checks on `draft`, `manage-event` and `mailbox-settings` still refuse misplaced fields, even on `mailbox-settings` get.

## Authentication (1 tool)

| Tool | Actions | Safety | Key Parameters |
|------|---------|--------|----------------|
| `auth` | `status` (default), `authenticate`, `device-code-complete`, `about` | moderate write | `method` (`device-code` default, `browser`), `force` (`authenticate` reports a session that already works and starts no sign-in; `force=true`, or passing `clientId`, starts a new one. The old session can only renew with its original client ID), `clientId` (saves your Azure Application (client) ID to `~/.outlook-assistant-config.json` for clients that can't set `OUTLOOK_CLIENT_ID`; the env var wins). A saved client ID takes effect even if sign-in fails. Device codes survive a restart unless the reply says to finish in this session. |

`force=true` drops the pending code. A call already waiting on it can still sign you in while a newer code is waiting. If a code is discarded, check the sign-in the server kept with `auth action=status`. If a code replaces a sign-in completed meanwhile, check the mailbox with `auth action=about`. To switch accounts, finish only the new code.

After Graph refuses an access token, the next call can renew it early, at most once every ten minutes per server process for that sign-in. If Microsoft also refuses renewal, sign in again. If the sign-in service is temporarily unavailable, retry after a minute. `status` checks the local session without calling Graph. `about` checks the mailbox and shows the latest grants. If the saved sign-in is unreadable and there is no cached session, `authenticate` needs `force=true` even with `clientId`.

## Email (8 tools)

| Tool | Description | Safety | Key Parameters |
|------|-------------|--------|----------------|
| `search-emails` | Search, list, delta sync, conversations | read-only | `query`, `from`, `to`, `subject`, `hasAttachments`, `unreadOnly`, `receivedAfter`/`receivedBefore`, `folder` (name or nested path), `searchAllFolders`, `searchExpression`, `count` (default: list 25, search 10, conversations 20; max 50), `deltaMode`, `deltaToken`, `maxResults` (delta page size with `deltaMode`; otherwise another name for `count`), `conversationId`, `includeHeaders` (with `conversationId`), `groupByConversation`, `internetMessageId`, `outputVerbosity`, `sharedMailbox` (alias `email`) |
| `read-email` | Read content or forensic headers | read-only | `id`, `outputVerbosity` (body up to 2,000 characters, or 40,000 at `full`), `includeHeaders` (basic headers with the content), `headersMode`, `groupByType`, `importantOnly`, `raw` (headers as JSON; these three with `headersMode`), `sharedMailbox` (alias `email`) |
| `send-email` | Send email with safety controls | **destructive** | `to`, `subject`, `body`, `bodyFormat`, `dryRun`, `checkRecipients`, `acknowledgeWarnings`, `cc`, `bcc`, `importance`, `saveToSentItems`, `sharedMailbox` (needs `OUTLOOK_SHARED_MAILBOX=send`) |
| `draft` | Create, update, send, delete, reply, forward drafts | **destructive** | `action` (required), `id`, `to`, `cc`, `bcc`, `subject`, `body`, `bodyFormat`, `importance`, `comment`, `replaceThread`, `dryRun`, `checkRecipients`, `sharedMailbox` (needs `OUTLOOK_SHARED_MAILBOX=send`) |
| `get-mail-tips` | Pre-send recipient validation | read-only | `recipients`, `tipTypes` |
| `update-email` | Mark read/unread, flag/unflag/complete | idempotent | `action` (required), `id`, `ids`, `dueDateTime`, `startDateTime` (flag only), `sharedMailbox` (alias `email`) |
| `attachments` | List, view, or download attachments | moderate write | `action` (`list`/`view`/`download`), `messageId`, `attachmentId`, `outputDir` (download; absolute or `~/…`; default: a private folder in the system temp directory; `savePath` is a deprecated alias), `sharedMailbox` (alias `email`) |
| `export` | Export emails to various formats | **destructive** | `target` (`message`/`messages`/`conversation`/`mime`), `id`, `emailIds`, `searchQuery`/`query` (`folder`, `from`, `subject`, `receivedAfter`/`receivedBefore`, `maxResults`, no other fields; one OData filter, newest first), `conversationId`, `order` (conversation: `chronological` default, or `reverse`), `format`, `outputDir` (or `savePath` for a single message; absolute or `~/…`; a `savePath` ending in `/`, or naming an allowed folder itself, is a folder, created if missing), `overwrite` (replace an existing `savePath` file; default false), `includeAttachments` (save attached files separately; default true for `message` and `conversation`, false for `messages`, where `csv` puts them in a folder beside the file, numbered by row; `eml`/`mbox` conversations contain them, so only on request), `headersOnly`/`base64`/`maxSize` (`mime`), `sharedMailbox` (alias `email`) |

> **Search dates.** In `search-emails` (including grouped lists) and `export` with `searchQuery`, `receivedAfter` and `receivedBefore` use `OUTLOOK_DEFAULT_TIMEZONE` unless you give `Z` or an offset. A day, month or year alone means its first local instant. To include all of January, use `receivedAfter: "2026-01-01"` and `receivedBefore: "2026-01-31T23:59:59"`.
>
> **Batch exports.** `export target=messages` uses non-blank `emailIds` first. Otherwise, give at least one non-blank `searchQuery` field or a `query` (subject text). A folder or `maxResults` alone selects the newest mail. For a search, `maxResults` must be a whole number of at least 1 (default 25, capped at 100).
>
> **`sharedMailbox` is opt-in (work/school only).** Set `OUTLOOK_SHARED_MAILBOX=read` (read: `Mail.Read.Shared`) or `=true` (read and organise: adds `Mail.ReadWrite.Shared`) or `=send` (also send and draft as the shared mailbox: adds `Mail.Send.Shared`), restart, then run `auth action=authenticate force=true`. While it's unset, the server refuses calls for another mailbox, including `access-shared-mailbox`, before any request. On tools that also take `email`, except `access-shared-mailbox`, leaving both blank or giving `me` means your own mailbox; `send-email` and `draft` refuse a blank `sharedMailbox` and `me`. With `read`, every change to a shared mailbox (`update-email`, `apply-category`, `folders` create/move/delete) is refused the same way, dry runs included, whatever the token allows.
>
> **Viewing a text attachment.** `attachments` view checks for a UTF-8 or UTF-16 byte-order mark first, then checks the declared character set. Valid UTF-8 takes precedence over Windows-1252 and its aliases, including US-ASCII and ISO-8859-1. Without a byte-order mark, a UTF-16 label applies only to an even number of bytes containing a NUL or invalid UTF-8. With no usable declaration it tries UTF-8, then Windows-1252. If Graph omits the file content, check the attachment in Outlook. An empty file is reported as empty.
>
> **Downloads and exports stay in allowed folders.** Every output path must be absolute (a leading `~` means the home directory; relative paths are refused) and resolve to somewhere inside the system temp directory, `~/Downloads`, `~/Documents` or `OUTLOOK_EXPORT_DIR`, with no dot-prefixed name below them; anything else is refused. With no path given, files go into a private folder (`0700`) in the temp directory, because file names carry subjects and attachment names; the result gives the path. The exception is `export` with `target: "messages"`, which needs an `outputDir`. Server-chosen filenames are sanitised, written with exclusive create (an existing file or symlink is never overwritten or followed; a clash gets a numbered suffix) and confined to the chosen folder. An explicit `savePath` file is never replaced unless `overwrite: true` is passed, and never if it is a symlink, has other hard links, or is a dotfile or inside a dot-directory below the allowed folder. Files are created with mode `0600` and new folders `0700`; a replaced file keeps its mode. IDs containing `.` or `..` path segments are refused and never sent to Graph.
>
> **Sending as a shared mailbox needs `OUTLOOK_SHARED_MAILBOX=send`.** Only then do `send-email` and `draft` (create/update/send/delete, reply, reply-all, forward) accept `sharedMailbox`; in every other mode a call with it is refused before any request. Without `sharedMailbox` they act on the signed-in user's own mailbox. The mail goes out from the shared address, drafts stay in the shared mailbox, and sent mail is saved to its Sent Items by default (`send-email` can skip that with `saveToSentItems: false`, unless an Exchange admin setting keeps a copy anyway). The account needs Full Access to the mailbox plus one of two Exchange permissions, which decide how the mail shows: "Send As" makes the shared address the sender, "Send on Behalf" shows "you on behalf of" it; with neither, Graph answers 403. The allowlist, session limits and `dryRun` apply unchanged. With `checkRecipients: true`, Graph may return a primary address for an alias. Each distinct address outside the request accounts for one unmatched recipient. If there are too few, all unmatched addresses get a `notChecked` warning, even when other entries have no tips. An empty list flags everyone. `send-email` requires `acknowledgeWarnings: true` to proceed. `draft` create saves with warnings but stops if the check itself fails. `OUTLOOK_SEND_AS_MAILBOXES`, when set, limits which mailboxes can be sent as.

### search-emails modes

| Mode | Trigger | Description |
|------|---------|-------------|
| List | No search filters or other mode selected | Lists recent emails (like old `list-emails`) |
| Search | `query`, `from`, `to`, `subject`, a date filter, `unreadOnly: true`, `hasAttachments: true`, `searchExpression` (`kqlQuery`) or `searchAllFolders: true` | Searches messages in one folder or across folders |
| Delta | `deltaMode: true` | Incremental sync, returns `deltaToken` |
| Conversation list | `groupByConversation: true` | Groups by thread. A `count` of 0 uses the default of 20. Takes every filter but `query`, `searchExpression` and `kqlQuery`, which are refused |
| Conversation get | `conversationId` | Messages in a thread, oldest first (up to 100, and 80,000 characters in all, with a note when anything is cut to fit; `export target=conversation` takes up to 1000 messages, uncut) |
| Message-ID lookup | `internetMessageId` | Find up to 10 copies by RFC Message-ID header, counting each Graph ID once. A later page failure with matches sets `_meta.partialCoverage` |

Delta, conversation get and Message-ID lookup don't apply search filters, or `groupByConversation`: a note at the top of the result names any the call gave. If a call sets more than one of these three, `deltaMode` is used first, then `internetMessageId`, then `conversationId`.

> **Personal accounts**: The `query` and raw `searchExpression` (formerly `kqlQuery`, kept as a deprecated alias) parameters use Microsoft's `$search` API. Since v3.14.2 a `searchExpression` that uses `AND`/`OR`/`NOT`, grouping, `received>=…`, `hasattachment:`, `isread:`, `body:`, `cc:` or several words is sent as one double-quoted string, the form Graph reads as KQL, so it works on personal Outlook.com accounts (#333; before, Graph rejected it or answered a multi-word expression with recent mail, unfiltered). An expression made only of `from:`/`to:`/`subject:` terms is unchanged: it is sent as written, and where Graph rejects it (personal accounts do) or finds nothing it is run as OData filters (`raw-kql-translated`, v3.10.0), which match substrings and apply `receivedAfter`/`receivedBefore` and the boolean filters. That is reported as strategy `raw-kql-translated` (#217), close to the expression but not identical. Other expressions that find nothing end with no results, never an unfiltered listing. Since v3.14.2 `query` sends `$search` on its own (Graph rejects it with `$filter` or `$orderby`), with a date window inside it (v3.14.6), applies boolean filters to its results (reading at most 250), uses `from`/`to`/`subject` as the Graph filter with `query` matched locally, and falls back to a subject match when nothing passes, then to a scan of recent mail unless `$search` already read every match. `$search` across all folders leaves out Deleted Items and Junk Email. For `query`, if `$search` answers but nothing passes, `junk-and-deleted-search` checks both folders, even after 250 messages or a subject match. If Microsoft throttles the search (429) and asks for a wait over 60 seconds, the search stops and keeps earlier matches. The structured filters (`from`, `subject`, `to`, `receivedAfter`, `hasAttachments`, `unreadOnly`) cover every folder and remain the most direct route. See the [KQL reference](../how-to/advanced/kql-search-reference.md) for the tested matrix.

> **`query` vs `searchExpression`**: both reach Graph `$search`, which matches the entire message — body included — and returns it newest first, so a hit can match on body text alone. `query` sends its date window inside the `$search` (v3.14.6; not when it has a quote, bracket or backslash) and applies the boolean filters, and the exact dates, to those results (at most 250 read, `orderedWithinPage`; `partialCoverage` and `narrowedCandidates` when more remained), or with `from`/`to`/`subject` sends those as the Graph filter and matches `query` against subject, preview and sender; if nothing passes it falls back to a subject substring match with the filters applied server-side. A `searchExpression` replaces `from`, `to`, `subject` and `query`. Only the translated retry applies separate dates and booleans. A date alone in `searchExpression` means a UTC day, so use a full UTC time such as `invoice AND received>=2026-03-01T13:00:00Z` for the start of 2 March in Melbourne.

> **`to` scan cap**: personal Outlook.com rejects the server-side recipient filter, so `to` falls back to a local match over the 500 most recent messages (`OUTLOOK_SEARCH_SCAN_LIMIT`, max 5000). On a large archive that excludes older mail; pair `to` with `receivedAfter`/`receivedBefore` to reach it. The response discloses a truncated scan whether or not it matched. The same limit covers the local scan for a `query`, which runs only when an earlier step failed, when `$search` wasn't read to its end, or beside `from`/`to`/`subject`.

> **More results and long bodies**: list and search have no page cursor yet (#286). `_meta.hasMore: true` means the server saw more matches or Graph offered another page. "There may be more emails" means that page could be empty, since Graph offers one whenever a page is exactly full (#486). "More emails available" means another match was really seen. When a search combines matches from different steps, `count` applies to the combined list. The heading shows how many came back and `_meta.totalAvailable` is `null` (#565). To see more, raise `count` (1 to 50; a higher number is cut to 50 and the result says so, 0 or less is refused) or, for older mail, pass the exact `receivedBefore` the result gives (`_meta.nextReceivedBefore`; UTC, that second included, so the last email may appear again). The exception is a full page (`count` 50) from one second: the text then gives the second before it, which skips any others from that second, and `_meta` gives none. No date is given where paging back by it would skip mail: narrow `receivedAfter`/`receivedBefore` around the dates you want, or add terms to a raw `searchExpression`. A body cut at 2,000 characters names the `read-email` call with `outputVerbosity: full` (up to 40,000); anything longer can be written whole to a file with `export target=message`. A batch `export target=messages` takes at most 100 messages per call and says when some were left out.

> **Search metadata**: Only search mode returns `_meta.searchMetadata`, including empty results and `searchAllFolders: true` alone. Plain lists, delta sync, grouped lists (even with filters), conversation reads and Message-ID lookups omit it. `finalStrategy` names the rung that answered (`combined-search`, `single-term-*`, `junk-and-deleted-search`, `client-side-*`, `boolean-filters-only`, `raw-kql` for a `searchExpression` answered by `$search`, `raw-kql-translated`, `recent-emails`, `no-results` or `raw-kql-error`). The text and `droppedFilters` name any filters that did not apply, even when nothing matched. If any are listed, `filterApplied` is false and the results may be broader than requested. `orderedWithinPage` and `clientSideFilters` say that a `query` result was sorted and filtered locally (#261); `partialCoverage` with `narrowedCandidates` gives the number of messages checked when local filtering left results unread. When narrowing a `query`, a repeated page link or ten consecutive linked pages with no new messages stop that read. Ordinary reads follow fresh links even after ten empty pages. Overlapping pages of a `query` count each message once per read. Other matches may exist. Without `narrowedCandidates`, the text gives the reason, for example that message bodies were not searched for `query`. `foundIn` counts the displayed results confirmed in Junk Email or Deleted Items. Other results may also be there. `searchWindowUnreached` (with `searchResultsRead`) means none of the results read from the main `$search` fell within the dates supplied with `query`. A fallback answered and may include body matches from Junk Email or Deleted Items. `searchResultsRead` alone says the main search stopped with results still unchecked, even when no dates were specified. When the body search ran without your dates and left part of the window unchecked, the result omits the paging date. Put the dates in `searchExpression` to search bodies. `unsorted` says Graph did not sort the request, so the results are an unsorted page put in date order locally and, with `hasMore`, may not be the newest matches: either Graph refused the sort (`sortRefused` is then `true` too, #342), or it was a `to` search on an account where Graph accepts the recipient filter, which is sent without a sort (#435). `incomplete` says a request failed (including a 403 on a separate Junk Email or Deleted Items search) or Graph rejected the `searchExpression`, so an empty result is not proof that nothing matches. `candidatesScanned` (with `scanLimit` and `truncated`) discloses how many messages a client-side fallback examined, so a bounded scan never reads as a whole-mailbox answer; `kqlTranslatedTo` records the rewrite when a field-scoped `searchExpression` was translated. An empty search additionally reports in its guidance text how many messages any local narrowing pass looked at.

> **Delta sync** is designed for inbox monitoring workflows. The initial sync returns current emails and ends with a `deltaToken`. Use that token for new, modified and removed (deleted or moved) messages. With a token, `_meta.mailbox` reports `me`, an address or an object ID from the token. `maxResults` (1–200, default 100) sets the page size, sent as `Prefer: odata.maxpagesize` on every request; when a page returns a continuation token (`_meta.tokenType: "continuation"`), keep passing it back with the same `maxResults` until a delta token arrives. `_meta.syncType` is `initial` or `incremental` when the server knows the phase. It reports `unknown` for a continuation it no longer remembers, for example after a restart or once 200 newer continuation tokens have displaced it. At `outputVerbosity: "minimal"` each page lists changed messages as `ID | subject | sender` and removed ones by ID (#322); an updated message carries only the properties that changed, so it shows as `ID | changed: isRead` — read it by ID for the rest. See [Monitor Inbox with Delta Sync](../how-to/ai-agents/monitor-inbox-with-delta-sync.md).

### update-email actions

| Action | Description | Params |
|--------|-------------|--------|
| `mark-read` | Mark as read | `id` (single) |
| `mark-unread` | Mark as unread | `id` (single) |
| `flag` | Flag for follow-up | `id` or `ids` (batch), `dueDateTime`, `startDateTime` |
| `unflag` | Clear flag | `id` or `ids` (batch) |
| `complete` | Mark flag as complete | `id` or `ids` (batch) |

A call that gives both `id` and `ids` is refused before anything is changed when they disagree: for `mark-read` and `mark-unread`, when `ids` names any other message; for the flag actions, when `ids` leaves out the `id`. A blank `ids` counts as left out.

`ids` go out up to 20 per Graph `$batch` request, and the result names each message that failed by its place in the list and its ID (after the first ten failures, by place only). A failure with `unconfirmed: true` in `_meta.errors` got no clear answer. Without it, nothing was changed. After a timeout or outage you can set the same flag or categories again. If a retry was refused, check the affected messages first. `apply-category` and `folders` move name failures the same way; for a move, `unconfirmed` is in `_meta.failed` (look in the target folder first: a moved email has a new ID).

`complete` reads each flag first. Messages already complete stay unchanged, with or without a date, and count as successes with `alreadyComplete: true` in `_meta.results`. If a flag can't be read, that entry fails without a write. The others continue. On a personal account, Graph stored the UTC day of completion and cleared the start and due dates.

For `flag`, give `startDateTime` and `dueDateTime` as ISO 8601 times. A `Z` or ±hh:mm offset pins an exact instant, sent to Graph in UTC. Times without a zone use `OUTLOOK_DEFAULT_TIMEZONE` (default Australia/Melbourne). Before sign-in the server refuses date-only or unparseable values and a start later than the due time. Equal times are allowed. Two local times compare as written, even in a skipped hour. Across zones the server compares instants. With only `dueDateTime`, the start defaults to 09:00 on the due date in the configured timezone, or the due time if earlier. The reply shows local times with their offsets when the server recognises the configured timezone. Otherwise it can compare only two local times or two explicit instants.

> **`bodyFormat: text | html`** says how `body` is sent on `send-email`, `draft` (create, update, and the `body` or `comment` of reply, reply-all, forward), `create-event` and `manage-event` update. Left out, it's guessed: real HTML tags mean `html`; comparisons, addresses, code types and placeholders such as `<your name>` are `text`. Plain text keeps its line breaks, in event bodies and draft comments too. Dry runs and results show the format. It's refused on an update or a new draft without `body`, and on a reply or forward with neither `body` nor `comment`. See [Plain Text or HTML](../how-to/email/send-email-safely.md#plain-text-or-html).

### draft actions

| Action | Description | Required Params |
|--------|-------------|-----------------|
| `create` | Save new draft to Drafts folder | — (all optional) |
| `update` | Edit an existing draft (refuses non-drafts) | `id` and something to change |
| `send` | Send an existing draft (refuses non-drafts) | `id` |
| `delete` | Delete a draft to Recoverable Items (restorable for a limited time, depending on your account), skipping Deleted Items (refuses non-drafts) | `id` |
| `reply` | Create reply draft from message | `id` |
| `reply-all` | Create reply-all draft from message | `id` |
| `forward` | Create forward draft with new recipients | `id`, `to` |

> **Draft fields**: a field the action doesn't take is refused by name before any request. `send` and `delete` take only `id` and the optional `sharedMailbox`. On `update`, `to`/`cc`/`bcc` replace the whole list and a blank value clears it (leave a list out to keep it); a new `body` keeps the quoted thread of a reply or forward, or is refused if the thread can't be kept (`replaceThread: true` replaces it too). On `reply` and `reply-all`, `to`/`cc`/`bcc` are added to the people filled in from the message. Adding people requires reading the lists being changed. If an update returns `_meta.confirmed: false`, check the draft with `read-email` before editing it again. See [Create and Manage Drafts](../how-to/email/create-draft-emails.md#fields-each-action-takes).

> **Draft safety**: `dryRun: true` previews without saving (create only). `checkRecipients: true` returns the recipients' mail tips with the draft (create only; warnings never stop it, but as a shared mailbox a check that itself fails saves nothing; `send` checks no mail tips). The `send` action shares rate limits with `send-email`, so a `send-email` limit of `0` blocks it too. The recipient allowlist covers create, update, forward, reply, reply-all and send. With an allowlist, `send` leaves the draft unchanged if any list is unreadable or any recipient is blocked. The server tries to delete a new reply that fails the initial check or has a blocked address. After a successful check, an incomplete follow-up lookup leaves the draft unfinished and returns its ID. On work or school accounts, `send` also refuses a draft whose From or Sender is someone other than you or the `sharedMailbox` you pass. Shared drafts must be from that mailbox. The result names the From, including on personal accounts. Reply, reply-all and forward count towards the draft rate limit (a reply the allowlist refuses gives its slot back once its draft is deleted; no draft action uses a slot when sign-in fails or Graph rejects it outright; a timeout or server error keeps the slot used). `update`, `send` and `delete` check that the `id` points to an unsent draft. `send` and `delete` repeat the check before retrying. `send` also checks again if the last check is more than a second old when a request slot opens. An edit after the last check can still get through because Microsoft Graph has no conditional send. `comment` and `body` are mutually exclusive on reply/forward.

### Export formats

| Format | Use Case |
|--------|----------|
| `mime` / `eml` | Full MIME with headers — archival and forensics (for `target=conversation`, use `eml`) |
| `mbox` | Unix MBOX archive — `target=conversation` only |
| `markdown` | Human-readable — paste into documents |
| `json` | Structured data — programmatic processing |
| `html` | Formatted — visual archival of threads, `target=conversation` only; scripts don't run and nothing remote is loaded when it's opened |
| `csv` | Spreadsheet-friendly metadata export |

> **Partial exports**: `target=messages` exports and `eml`/`mbox` conversations read up to four messages at once and keep the order. A message that can't be read is reported and the rest go on. The export stops early when sign-in is refused, Graph throttles, or two failures in a row aren't about one message; `_meta.notTried` then has the IDs it didn't reach. `_meta.failures` has every one that failed, with the reason.
>
> In a batch, the same rule can stop attachment requests while message exports continue. Check `_meta.attachmentErrors` for failures and `_meta.attachmentsNotTried` for message IDs whose attachments weren't requested.

> **Content-type handling**: The `attachments` tool handles text and binary content types. Text attachments (text/\*, application/json, application/xml) are displayed inline; binary attachments require download. The `contentType` field is included in attachment listings. A `download` of a file returns the saved path in the text and exactly in `_meta.savedPath`; embedded items and cloud links are not saved, so they have no path.

## Calendar (3 tools)

| Tool | Description | Safety | Key Parameters |
|------|-------------|--------|----------------|
| `list-events` | List events, with each occurrence of a recurring event on its own and marked with its series ID: the next year by default, or any window, or by name (timed events show UTC and local time) | read-only | `count` (default 10, max 100), `startAfter`/`startBefore` (ISO 8601 with `Z` or ±hh:mm, normalised to UTC), `subject` (case-insensitive contains, ≤ 255 chars). The two dates are the window (at most five years; events that overlap it are included). `startAfter` alone covers the five years after it, `startBefore` alone the five years before it (newest first), `subject` alone five years ahead and then five years back. The result names the window searched and says when there may be more. Cancelled meetings keep their place in the list, count towards the limit and show a `Cancelled:` line. If a later read fails, the events already found are kept and the text says what is missing. `_meta` has `window`, `returned`, `mayHaveMore`, `incomplete` (only when events may be missing for that reason) and, per event, `id`, `type`, `seriesMasterId`, `start`, `end` (`isAllDay: true` on all-day events and `isCancelled: true` on cancelled meetings only). Invalid values return a tool error before any Graph call |
| `create-event` | Create new event | **destructive** (sends invitations) | `subject`, `start`, `end`, `attendees` (email strings are required attendees; `{email, type}` objects set `type` to `required`/`optional`/`resource`), `body`, `bodyFormat`, `dryRun` (preview who would be invited, with an external count, without creating anything). With `OUTLOOK_ALLOWED_RECIPIENTS` set, every attendee must be allowed or nothing is created. The session limit comes from `OUTLOOK_MAX_CREATE_EVENT_PER_SESSION` or, if unset, `OUTLOOK_MAX_EMAILS_PER_SESSION`. A limit of `0` blocks creates and updates that may send invitations. Dry runs still show previews. Times use configured timezone (default: Australia/Melbourne; override with `OUTLOOK_DEFAULT_TIMEZONE` env var) — omit `Z` suffix for local time, or pass `{dateTime, timeZone}` for another zone. |
| `manage-event` | Update, decline, cancel, or delete (delete removes the event and Graph doesn't document a guaranteed recovery path; deleting a meeting you organised that has attendees emails them a cancellation; use `cancel` with a `comment` to control the message) | **destructive** | `action` (`update`/`decline`/`cancel`/`delete`), `eventId` (or alias `id`; an occurrence's ID acts on that occurrence only), `scope` (`series`: act on every occurrence; required with a series ID, refused with any other), `comment` (decline/cancel; omitted if not given), `sendResponse` (decline only; `false` declines without notifying the organiser, and is refused on the other actions, which it can't keep quiet), `subject`/`start`/`end`/`attendees`/`body`/`bodyFormat`/`location`/`isOnlineMeeting`/`sensitivity`/`showAs`/`importance`/`categories`/`reminderMinutesBeforeStart` (update only — only the fields you pass are sent; `body` replaces the whole body and is refused on an online meeting, to keep its join link; `attendees` is a full replacement list of email strings or `{email, type}` objects, and an entry without a type keeps the type that address already has, new addresses being required; with `OUTLOOK_ALLOWED_RECIPIENTS` set, every address on the list must be allowed or the update is refused; adding an address or updating a meeting with unsent changes and attendees besides the organiser counts as one `create-event` call. Clearing the list, cancelling, declining and deleting never count; `attendees: []` clears the list, `null` counts as left out), `dryRun` (all actions; nothing is changed or sent: every action says who would or might be emailed and whether one occurrence or the whole series would change. Updates show additions, removals, type changes and the PATCH with resolved attendee types). A field that belongs to another action is refused by name, and nothing is sent |

`list-events` shows dates such as `All day: 2026-12-26 to 2026-12-28` for midnight UTC boundaries, with UTC alone on the Start and End lines. When an all-day event starts and ends at midnight, update replies show the actual days, for example `All day: 26 Dec 2026 to 28 Dec 2026`. The end in `_meta` remains the following midnight. If either time differs from midnight, `All day: yes` precedes the UTC and local times.

For `manage-event` update, pass `isOnlineMeeting: true` to make an event an online meeting. Microsoft ignores `false` once it's online. Remove the online meeting in Outlook. If Microsoft returns the opposite value, `_meta.notApplied` lists `isOnlineMeeting` and `_meta.fieldsChanged` lists only the other changes. The call reports an error if that was the only field. Don't repeat it, as attendees may already have received an update. If Microsoft omits the flag, `_meta.confirmed` is `false`. Check the event in Outlook.

Calendar previews count each address once. They warn when unsent changes mean that even a subject edit may send first invitations. When only `attendees` changes, additions and removals get mail and people whose type changes may get mail. The headline, `_meta.notified` and `_meta.external` include possible recipients. Rooms count as recipients and only count as external if the address was also an external person.

Above 25 people, the list shows every external person first and fills any remaining places up to 25 with internal people. An unknown external count means everyone is listed. Only a shortened list adds `_meta.recipients`, with `{address, type, external}` for everyone, including rooms and removals.

For `create-event` and `manage-event` update, use ISO 8601 for `start` and `end` when possible. A written date such as `1 March 2027 9:00 am` also works, and so does a date alone, which means midnight: neither tool can make an event all-day. Blank times, “tomorrow”, 30 February and `24:00` are refused before sign-in. Give each attendee one plain email address without a display name.

## Folder (1 tool)

| Tool | Actions | Safety | Key Parameters |
|------|---------|--------|----------------|
| `folders` | `list` (default), `create`, `move`, `stats`, `delete` | **destructive** | `includeItemCounts`, `includeChildren` (show as a tree) (list), `name`, `parentFolder`/`parentFolderId` (create), `emailIds` (comma-separated, up to 20 per Graph `$batch` request), `targetFolder`/`targetFolderId` (move; `sourceFolder` is accepted but ignored), `folder`/`folderId` (stats), `folderName`/`folderId` (delete), `dryRun` (delete: preview the items and subfolders that would be lost; system folders such as Inbox are refused however they're named, dry runs included), `outputVerbosity` (stats). Folders addressable by nested path (`Parent/Child`) or ID; `list` shows full paths and IDs by default, or an indented tree with IDs but without paths when `includeChildren: true`, and marks a folder whose path leads to another one (use its ID). A shortcut (`sent`, `spam`, …) that is also the name of another top-level folder is refused for create, move and delete. All actions accept `sharedMailbox` (alias `email`) |

A delete preview includes hidden subfolders, which `list` omits. When it finds any, `_meta.hiddenSubfolders` gives their count. With `_meta.partial: true`, the preview may understate the loss. On a listing, the same flag means some branches are incomplete.

## Rules (1 tool)

| Tool | Actions | Safety | Key Parameters |
|------|---------|--------|----------------|
| `manage-rules` | `list` (default), `create`, `update`, `reorder`, `delete` | **destructive** | `includeDetails` (list: conditions, actions and exceptions; every listing shows the rule IDs), `name` (or alias `displayName`) and `isEnabled` (create/update). Conditions: `fromAddresses`, `senderContains`, `sentToAddresses`, `recipientContains`, `containsSubject`, `bodyContains`, `bodyOrSubjectContains`, `hasAttachments`, `importance`, `sensitivity`, `sentToMe`, `sentOnlyToMe`, `sentCcMe`, `isAutomaticReply`. Exceptions: `exceptFromAddresses`, `exceptSenderContains`, `exceptSubjectContains`, `exceptBodyContains`, `exceptHasAttachments`. Actions: `moveToFolder`/`copyToFolder` (name, nested path like `Triage/Delete`, or ID; a rule or update with a folder that can't be found is refused whole), `forwardTo`/`redirectTo` (a rule with any address blocked by `OUTLOOK_ALLOWED_RECIPIENTS` is refused whole; a rule that already has one can't be turned on, or have its conditions, exceptions or sequence changed while it is on), `assignCategories`, `markAsRead`, `markImportance`, `deleteMessage` (to Deleted Items), `stopProcessingRules`. On `update`, conditions, actions and exceptions are each replaced whole when you send any of that kind; `false` (or `""`, for text) for something the rule has is refused unless the call replaces that kind anyway (leave it out or send `null` to keep it). Also `dryRun` (create/update; doesn't count towards the rate limit), `ruleId` or `ruleName` (update, reorder, delete; a name several rules share is refused, listing their IDs), `sequence` (a whole number from 1; reorder lists the resulting rule order). Create, update, reorder and delete count towards `OUTLOOK_MAX_MANAGE_RULES_PER_SESSION` (else `OUTLOOK_MAX_EMAILS_PER_SESSION`; `0` blocks them) |

An incomplete rule list stops updates, reordering and deletion by name. Creation and deletion by ID can proceed, though sign-in or access errors still stop deletion. A create preview warns if it couldn't check for a duplicate name. If the rule list fails to confirm the new sequence, `_meta.confirmed: false` means you should check the order with `list` before repeating it.

## Contacts (2 tools)

| Tool | Description | Safety | Key Parameters |
|------|-------------|--------|----------------|
| `manage-contact` | Full CRUD: `list` (default), `list-folders`, `search`, `get`, `create`, `update`, `delete` | **destructive** | `action`, `query` (search), `id` (get/update/delete), `displayName`, `firstName`/`lastName`, `email`, `emails`, `mobilePhone`, `companyName`, `jobTitle`, `notes` (create/update), `count` (list: default 50, max 100; search: default 25, max 50; below 1 or a fraction is refused, higher is cut and the result says so), `skip` (list paging, from 0), `folder` (list: contact folder ID from `list-folders`) or `folderName` (list: exact folder name, any case; a shared name is refused with the IDs), `outputVerbosity` (list/search), `dryRun` (delete: preview which contact would be removed). `update` changes only the fields given: `""` clears `firstName`, `lastName`, `mobilePhone`, `companyName`, `jobTitle` or `notes`, `emails: []` removes every address, and `null` counts as left out. `get` shows every filled-in field, with notes up to 40,000 characters (`_meta.notesCut` when longer); `list` and `search` show name, addresses, phone numbers, job title, company and ID (`minimal`: name, addresses and ID), and `full` adds the other fields with notes up to 200 characters. `displayName` alone leaves `firstName` and `lastName` as they are; when either of them is given without `displayName`, Outlook rebuilds the display name as first and last name, and the result says what it is now; `companyName` alone, or clearing the only one of the two, keeps it (read first, as for `email`). On `update`, `email` replaces only the first address and keeps the others (read first; nothing is written if that read fails), while `emails` replaces every address. `list-folders` shows each folder's name, ID and parent path, 5 levels deep. `search` takes a name, a whole email address, or part of one with its `@`. If Graph's own search finds nothing, refuses or can't answer, the first 2,000 contacts by name are matched locally by name and address, and the result says when it stopped there or when more match than `count` |
| `search-people` | Relevance-based search (People API) | read-only | `query`, `count` (default 25, max 50; below 1 or a fraction is refused, higher is cut and the result says so) |

## Categories (3 tools)

| Tool | Description | Safety | Key Parameters |
|------|-------------|--------|----------------|
| `manage-category` | CRUD: `list` (default), `create`, `update`/`set` (deprecated alias; the result says so), `delete`. An update Outlook accepts but stores nothing of is an error | **destructive** (`delete`) | `action`, `displayName`, `color` (create/update), `id` (update/delete, or deprecated alias `categoryId`), `outputVerbosity` (list) |
| `apply-category` | Apply/add/remove categories on messages (`messageIds`: up to 20 messages per Graph `$batch` request). Any name is applied; names missing from the mailbox's master list are noted (shown without a colour; `manage-category` manages the signed-in account only) | idempotent | `messageId`/`messageIds`, `categories`, `action` (`set`, the default, replaces every category on the message; `add` and `remove` change only the ones named), `sharedMailbox` (alias `email`) |
| `manage-focused-inbox` | Focused Inbox overrides: `list` (default), `set`, `delete` | **destructive** (`delete`) | `action`, `emailAddress` (one plain address for `set`, saved text for `delete`, surrounding spaces ignored), `name`, `classifyAs` (set only), `outputVerbosity` (list) |

An incomplete override list stops a Focused Inbox change. `apply-category` only reports missing names when it can check the entire master list.

### Category colours

`preset0`-`preset24`: Red, Orange, Brown, Yellow, Green, Teal, Olive, Blue, Purple, etc.

## Settings (1 tool)

| Tool | Actions | Safety | Key Parameters |
|------|---------|--------|----------------|
| `mailbox-settings` | `get` (default), `set-auto-replies`, `set-working-hours` | **destructive** (auto-replies reach external senders), idempotent | `section`, `enabled`, `startDateTime` and `endDateTime` (both or neither; a half, reversed or unreadable schedule is refused, as is one with `enabled: false`), `internalReplyMessage`, `externalReplyMessage`, `externalAudience`, `dryRun` (set-auto-replies: preview who would get replies, the schedule and message lengths), `startTime`, `endTime`, `daysOfWeek`, `timeZone`. A schedule time without `Z` or an offset is read in `OUTLOOK_DEFAULT_TIMEZONE`, and the result says so; a date alone is refused. Scheduled auto-reply times are shown as the UTC instant plus a labelled local time. A field that belongs to another action is refused by name and nothing changes: `startTime`, `endTime`, `daysOfWeek` and `timeZone` are for `set-working-hours` only. When a change can't be read back, the result says so and `_meta.confirmed` is `false`: check with `get` before repeating it |

For `set-working-hours`, pass only the fields to change. Use 24-hour times such as `9:00` or `09:00`. Outlook stores whole minutes. The start must precede the end, so pass both together when moving the whole day. `daysOfWeek: []` clears the week.

The [working hours result](../how-to/settings/configure-working-hours.md#check-the-result) compares the requested fields with what Outlook stored. A partial match succeeds with the differences in `_meta.notApplied`. If nothing matched, the call reports an error. Don't repeat it unchanged. Time zone names the server can't compare are shown together without a warning.

## Advanced (2 tools)

| Tool | Description | Safety | Key Parameters |
|------|-------------|--------|----------------|
| `access-shared-mailbox` | Read shared mailbox (incl. custom subfolders) or enumerate its folder tree (to send or draft as it, use `send-email`/`draft` with `sharedMailbox`) | read-only | `sharedMailbox` (or alias `email`), `folder` (name/path), `folderId`, `listFolders`, `count` (positive integer, default 25, capped at 50 for messages, validated even with `listFolders`), `outputVerbosity` (one-line preview up to 80 characters at standard or 100 at full, none at minimal) |
| `find-meeting-rooms` | Search meeting rooms (Microsoft 365 work or school only). Reads up to 10 pages from Graph `places` (needs `Place.Read.All`, not requested yet, #337). If Graph denies that permission before returning any rooms, beta `findRooms` lists names and addresses for up to 100 rooms. Only `query` applies to that list. | read-only | `query`, `building`, `floor`, `capacity`, `outputVerbosity` |

If a later page fails, the search keeps matches and sets `_meta.truncated: true` and `_meta.searchFailure` (for example, `500 InternalServerError`). The ten-page limit also sets `_meta.truncated` when more pages remain. The beta fallback also sets it for a next page link or at least 100 rooms. In an incomplete list, zero matches means none of the rooms read matched. A 403 on a later page calls for a permission check. A 401 calls for sign-in and a 429 gives a wait time. Neither triggers the fallback.

## Safety Annotations

All four hints are set explicitly on every tool, and derived from the risk-class map in `utils/risk-classes.js`, so every tool and action is classified on purpose. Annotations are hints: your MCP client decides whether to prompt, and a client set to auto-approve a tool, or running in a mode that skips prompts, won't ask. `destructiveHint` covers deletes, and also anything that reaches other people or keeps acting after the call (sends, invitations, cancellations, inbox rules, automatic replies).

| Category | Tools | Client Behaviour |
|----------|-------|------------------|
| **Read-only** (7) | `search-emails`, `read-email`, `list-events`, `search-people`, `access-shared-mailbox`, `find-meeting-rooms`, `get-mail-tips` | May be auto-approved by clients that support annotations |
| **Destructive** (11) | `send-email`, `draft`, `create-event`, `manage-event`, `manage-rules`, `mailbox-settings`, `folders`, `manage-contact`, `manage-category`, `manage-focused-inbox`, `export` (can replace a local file with `overwrite: true`) | Clients that honour the hint prompt for confirmation |
| **Other writes** (4) | `auth`, `update-email`, `apply-category`, `attachments` | Your client's normal approval settings |

`idempotentHint: true` (repeating the call has no further effect) is set on every read-only tool and on `update-email`, `apply-category` and `mailbox-settings`.

`send-email` and `create-event` also carry `_meta["anthropic/requiresUserInteraction"]`, so Claude Code asks before every call to them, dry runs included, even in auto-accept or bypass modes. Other clients ignore it.

> **Errors**: every failed tool call returns `isError: true` with a message that says what went wrong and, usually, a "Next step". A call to a tool that doesn't exist is a JSON-RPC error (`-32602`), not a tool result. Signed out? The message names `auth` with `action=authenticate`.

> **Plugin skill and safety hook**: the Outlook Assistant plugin adds the `using-outlook-assistant` skill and a hook that asks before calls that reach other people, delete something, keep acting (rules, forwarding, automatic replies) or export email to a file, with a plain-English reason. See the [plugin README](../../plugins/outlook-assistant/README.md#skill-and-safety-hook) and [Supported Clients and Their Limits](../how-to/getting-started/supported-clients.md).

> **Read-only mode**: with `OUTLOOK_READ_ONLY=true` the server refuses every tool call or action that isn't a read before it runs, whatever the client's approval settings. That includes `dryRun` previews, `export` and `attachments action=download`; `auth` sign-in still works. See the [README's environment variables](../../README.md#environment-variables).

> **`dryRun` only where it previews**: `send-email`, `draft` create, `create-event`, every `manage-event` action, `manage-rules` create/update, `mailbox-settings` set-auto-replies, and `folders` and `manage-contact` delete. `dryRun: true` on any other call is refused before it runs (`dryRun is not supported for …; nothing was changed.`, or `Unknown parameter: 'dryRun'` on a tool without previews), so a preview never makes the change for real.

> **`openWorldHint: true`** is set on tools that return content authored by external/untrusted parties (`search-emails`, `read-email`, `list-events`, `get-mail-tips`, `search-people`, `access-shared-mailbox`, `attachments`, `export`, `draft`, `send-email`, `manage-event`, `manage-contact`) or that reach other people (`send-email`, `draft`, `create-event`, `manage-event`, `manage-rules`, `mailbox-settings`), signalling MCP clients to apply appropriate caution (e.g. prompt-injection defences).

## send-email Safety Controls

| Control | Config | Default |
|---------|--------|---------|
| Pre-send mail tips | `checkRecipients: true` param. Sending stops for out-of-office replies, full mailboxes, delivery restrictions, external or unchecked recipients and groups with external members | Disabled |
| Send despite mail-tip warnings | `acknowledgeWarnings: true` param (with `checkRecipients`) | `false` |
| Dry-run preview | `dryRun: true` param | Disabled |
| Session rate limit | `OUTLOOK_MAX_SEND_EMAIL_PER_SESSION` env, else `OUTLOOK_MAX_EMAILS_PER_SESSION` (shared with `draft action=send`) | No limit when unset; `0` blocks |
| Recipient allowlist | `OUTLOOK_ALLOWED_RECIPIENTS` env. Also covers `draft`, rule forwards, `create-event` attendees and `manage-event` update attendees; not cancel/decline messages or `mailbox-settings` automatic replies. Anything that isn't a single plain address is refused while it's set | Allow all |

### get-mail-tips

Check recipients before sending — detects out-of-office, mailbox full, delivery restrictions, moderation, external recipients, group member counts, and max message size. Uses `POST /me/getMailTips` (existing `Mail.Read` scope).

| Tip Type | What It Checks |
|----------|---------------|
| `automaticReplies` | Out-of-office message and schedule. Each time keeps its own zone or says `time zone not given`. |
| `mailboxFullStatus` | Whether mailbox is full (delivery may fail) |
| `customMailTip` | Admin-configured notices |
| `deliveryRestriction` | Whether you're allowed to send to this recipient |
| `moderationStatus` | Whether messages require approval |
| `recipientScope` | Internal vs external recipient |
| `maxMessageSize` | Maximum message size limit |
| `totalMemberCount` | Group size (total members) |
| `externalMemberCount` | How many group members are external |
| `recipientSuggestions` | Suggested recipients (requested, but not shown in the result) |

These are the names you pass in `tipTypes`. Graph's response uses some different field names (`mailboxFull`, `deliveryRestricted`, `isModerated`), and both forms are recognised. `_meta.issues` lists each flagged condition per recipient as `{address, type}`, with `type` one of `outOfOffice`, `mailboxFull`, `customTip`, `deliveryRestricted`, `moderated`, `external`, `externalMembers` or `notChecked` (Graph returned an error, or nothing, for that recipient). Mail tips are Microsoft 365 only; personal accounts return none.

Only the group counts Graph supplies are shown. For example, `50 total (external count not given)` leaves the external count unknown. `3 external` alone gives no total. The group line appears only when at least one count is positive. An explicit zero can appear beside it. A warning about external members still applies if their count cannot be displayed.

## Output Verbosity

| Level | Description |
|-------|-------------|
| `minimal` | Essential fields only (token efficient) |
| `standard` | Common fields (default) |
| `full` | All available fields (`read-email` and thread bodies, each in a code fence, up to 40,000 characters, a whole thread up to 80,000; `standard` stops a body at 2,000) |

## draft Safety Controls

| Control | Config | Default |
|---------|--------|---------|
| Dry-run preview | `dryRun: true` param (create only; refused on other actions) | Disabled |
| Pre-save mail tips | `checkRecipients: true` param (create only; the tips are returned with the saved draft and never stop it, but as a shared mailbox a check that itself fails saves nothing). `send` checks no mail tips: use `get-mail-tips` first | Disabled |
| Session rate limit (create/update/reply/reply-all/forward) | `OUTLOOK_MAX_DRAFT_PER_SESSION` env, else `OUTLOOK_MAX_EMAILS_PER_SESSION` | No limit when unset; `0` blocks |
| Session rate limit (send) | Counts towards the `send-email` limit (`OUTLOOK_MAX_SEND_EMAIL_PER_SESSION`, else `OUTLOOK_MAX_EMAILS_PER_SESSION`) | No limit when unset; `0` blocks |
| Recipient allowlist | `OUTLOOK_ALLOWED_RECIPIENTS` env: create, update, forward, reply and reply-all (the server tries to delete a refused reply draft); send re-checks the draft's current to/cc/bcc | Allow all |
| Drafts-only guard (update/send/delete) | Always on | Non-drafts refused |
| Sender check (send) | Always on | Work or school accounts refuse another sender. Shared drafts must be from the named mailbox. Personal accounts only report who sent the draft, when Graph returns it |

## Common Patterns

```
// Preview a draft without saving it
draft(action: "create", to: "sarah@company.com", subject: "Project Update", body: "Hi Sarah...", dryRun: true)

// Save draft, then update it
draft(action: "create", to: "sarah@company.com", subject: "Draft", body: "...")
draft(action: "update", id: "draft-id", subject: "Updated Subject", body: "Better content...")

// Send a draft
draft(action: "send", id: "draft-id")

// Reply to an email as a draft
draft(action: "reply", id: "message-id", comment: "Thanks for the update!")
draft(action: "reply", id: "message-id", cc: "marcus@company.com", comment: "Copying in Marcus.")

// Clear a recipient list
draft(action: "update", id: "draft-id", cc: "")

// Forward as draft with recipients
draft(action: "forward", id: "message-id", to: "colleague@company.com", comment: "FYI")

// List recent emails
search-emails(folder: "inbox", count: 10)

// Search with filters
search-emails(from: "boss@company.com", receivedAfter: "2024-01-01")

// Check recipients before sending
get-mail-tips(recipients: ["sarah@company.com", "team@company.com"])

// Preview email with recipient check
send-email(to: "...", subject: "...", body: "...", dryRun: true, checkRecipients: true)

// Preview email before sending
send-email(to: "...", subject: "...", body: "...", dryRun: true)

// Get forensic headers
read-email(id: "...", headersMode: true, importantOnly: true)

// Export conversation to markdown
export(target: "conversation", conversationId: "...", format: "markdown", outputDir: "~/Downloads")

// The next 10 events, up to a year ahead (default)
list-events(count: 10)

// Every event in a window (soonest first)
list-events(startAfter: "2026-01-01T00:00:00Z", startBefore: "2026-02-01T00:00:00Z")

// "standup" in the subject: the next five years first, then the past five
list-events(subject: "standup", count: 5)

// Set out-of-office
mailbox-settings(action: "set-auto-replies", enabled: true, internalReplyMessage: "I'm away...")

// Flag email for follow-up (Z/offset = exact instant; no zone = configured timezone)
update-email(action: "flag", id: "...", dueDateTime: "2026-03-01T09:00:00Z")
update-email(action: "flag", id: "...", dueDateTime: "2026-03-01T17:00:00")

// Access shared mailbox (needs OUTLOOK_SHARED_MAILBOX)
access-shared-mailbox(sharedMailbox: "team@company.com", folder: "inbox")

// Discover a shared mailbox's custom subfolders (names, paths, IDs)
access-shared-mailbox(sharedMailbox: "team@company.com", listFolders: true, outputVerbosity: "full")

// Read a custom subfolder of a shared mailbox by path
access-shared-mailbox(sharedMailbox: "team@company.com", folder: "Inbox/Vendors/Acme")

// List a shared mailbox's folder hierarchy via the folders tool
folders(action: "list", sharedMailbox: "team@company.com", includeChildren: true)

// Search within a shared mailbox's custom folder
search-emails(sharedMailbox: "team@company.com", folder: "Archiv", query: "invoice")

// Delta sync (initial — returns emails + deltaToken)
search-emails(deltaMode: true, maxResults: 50)

// Delta sync paging (continuation token from the previous page, same page size)
search-emails(deltaMode: true, deltaToken: "continuation-token...", maxResults: 50)

// Delta sync (incremental — returns only changes)
search-emails(deltaMode: true, deltaToken: "previous-token...", maxResults: 50)
```
