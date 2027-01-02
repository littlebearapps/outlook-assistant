---
title: "How to Find Outlook Emails with Your AI Assistant"
description: "Ask your AI assistant to search your Outlook inbox by sender, subject, date range, or keywords — including across all folders."
tags: [outlook-assistant, email, how-to]
---

# How to Find Outlook Emails with Your AI Assistant

Search and filter your emails to find exactly what you need. With no search terms, Outlook Assistant lists your most recent messages.

Searches and conversation lists ignore spaces around `from`, `to` and `subject`. Blank values count as omitted. Spaces inside a name or subject still matter.

## List Recent Emails

Ask your AI assistant to show your latest emails:

> "Show me my recent emails"

```
tool: search-emails
```

With no parameters, this returns the 25 most recent emails from your inbox.

## Search by Sender

> "Find emails from sarah@company.com"

```
tool: search-emails
params:
  from: "sarah@company.com"
```

You can also search by partial name:

```
tool: search-emails
params:
  from: "Sarah"
```

`from` and `to` read the value in one of three ways (v3.14.3):

- **A domain** starts with `@` or is shaped like a hostname (`@company.com`, `company.com`), and matches any address containing it, subdomains included (`someone@mail.company.com`).
- **An address** (`sarah@company.com`) matches that address exactly (for `to` on a personal account, any recipient address containing it).
- **Anything else is a name**, matched against the display name or the address, dots and spaces included (`J. Smith`, `Acme Co.`).

## Search by Subject

> "Find emails about the quarterly report"

```
tool: search-emails
params:
  subject: "quarterly report"
```

The `subject` parameter uses an OData filter (`contains(subject, ...)`) which works reliably on both personal and work/school accounts. You can usually copy a subject or a name from a result: when the text as given finds nothing, the few characters a result writes differently, such as `&lt;` for `<`, are read back. If a subject had such text of its own as well, search for its other words.

## Search by Keywords

> "Search my emails for budget approval"

```
tool: search-emails
params:
  query: "budget approval"
```

The `query` parameter goes to Graph `$search`, which matches subject, body and sender on both work/school Microsoft 365 and personal Outlook.com accounts. It matches whole words or their beginnings: `inv` finds "invoice", while `voice` can find it through a subject match or a local scan, which both match parts of words. Results are sorted newest first (`_meta.searchMetadata.orderedWithinPage`).

A date window goes to Graph inside the `$search` (v3.14.6), so `query` with `receivedBefore` reaches mail from years ago, bodies included. Two limits:

- If `query` contains a quote, a bracket or a backslash, or Graph refuses the dates, the server checks the dates against up to 250 of the newest results. If only some fall within your dates and none pass the other filters, the note says how many fell within the window. If the search leaves part of the date window unchecked, a match in the body alone can be newer than the results shown. An earlier `receivedBefore` would read the same results from Graph, so the tool omits the paging date. In that case, copy the suggested UTC bounds into `searchExpression`, for example `invoice AND received<=2025-10-01T00:00:02Z`. The suggestion allows two seconds on each side for fractions Graph hides. Check matches near the edges against your original dates. Sending the dates this way has been tested on personal accounts only, not yet on Microsoft 365.
- `unreadOnly` and `hasAttachments` are always applied to the results, checking up to 250 distinct messages per search. When filtering `query` results locally, a repeated page link or ten consecutive pages that add no new messages and still link onwards stop that read. `partialCoverage` says when more remained.

Once the body search reads past `receivedAfter`, the result can give a safe `receivedBefore` for remaining subject matches. When a body search stops early, the result flags possible further matches and omits the total. Only a date safe for that search can appear in `nextReceivedBefore`. Ordinary lists, sender searches, date-only searches and raw `searchExpression` reads stop after 100 consecutive linked pages without a new message. Overlapping pages count each message ID once.

With `from`, `to` or `subject`, those go to Graph as a filter instead and `query` is matched against each result's subject, preview and sender. A message with the words only in its body isn't found that way; when nothing matches, the result says bodies weren't searched. To search bodies, use `query` without them.

> **Personal accounts**: Microsoft's `$search` API takes no other filters. Outlook Assistant handles this automatically — if `$search` finds nothing it looks for the words in subjects, and unless `$search` already read every match a local scan can also check the subject, preview and sender of recent messages (500, or `OUTLOOK_SEARCH_SCAN_LIMIT`). For the most direct results on personal accounts, use the structured filter parameters below. See [Account Compatibility](../../../README.md#account-compatibility) for details.

## Filter by Date Range

> "Show me emails from January 2026"

```
tool: search-emails
params:
  receivedAfter: "2026-01-01"
  receivedBefore: "2026-01-31T23:59:59"
```

Both bounds include the time you give. Without a zone, `search-emails` (including grouped conversations) and `export` with `searchQuery` use `OUTLOOK_DEFAULT_TIMEZONE`. In Melbourne, this example starts at `2025-12-31T13:00:00Z` and includes the whole second at `2026-01-31T12:59:59Z`. A non-zero fraction in `receivedBefore` sets a more precise end, rounded up to the next millisecond if needed.

A day, month or year alone means its first local instant, usually midnight. So `receivedBefore: "2026-02-01"` would include the first second of February. When midnight repeats, a date alone uses the first midnight. For an explicit time that occurs twice, `receivedAfter` uses the first occurrence and `receivedBefore` the second. A time the clocks skip moves to the first instant after the gap.

Use `Z` or an offset to specify an exact instant. You can use a space or `T` before the time. For example, `2026-01-01 10:00+1000` and `2026-01-01T10:00+10:00` both mean midnight UTC on 1 January. An impossible date such as `2026-02-30` or offset such as `+99:00` stops the search before it starts.

## Find Unread Emails Only

> "Show me my unread emails"

```
tool: search-emails
params:
  unreadOnly: true
```

## Find Emails with Attachments

> "Find emails with attachments from this month"

```
tool: search-emails
params:
  hasAttachments: true
  receivedAfter: "2026-03-01"
```

## Search a Specific Folder

By default, searches look in the inbox. To search another folder:

> "Show me my sent emails to john@company.com"

```
tool: search-emails
params:
  folder: "sentitems"
  to: "john@company.com"
```

Common folder names: `inbox`, `sentitems`, `drafts`, `deleteditems`, `archive`, `junkemail`.

You can also search custom folders by display name, including nested folders addressed with a `/` path (v3.9.0) — each segment is resolved from its parent:

```
tool: search-emails
params:
  folder: "Projects/Client A"
  subject: "proposal"
```

### Searching Sent Items

When searching Sent Items, use `to:` to filter by recipient (since you are the sender of all emails in Sent Items). A `from` search there still runs, and the result adds a hint pointing at `to`:

```
tool: search-emails
params:
  folder: "sentitems"
  to: "client@example.com"
```

Other useful filters for Sent Items:

```
tool: search-emails
params:
  folder: "sentitems"
  subject: "invoice"
  receivedAfter: "2026-01-01"
  hasAttachments: true
```

> **Personal accounts**: Free-text `query` searches use Microsoft's `$search` API, which takes no other filters. Use structured filters (`subject`, `receivedAfter`, `hasAttachments`) for the most reliable results in any folder. These use `$filter` which works consistently across both personal and work accounts.
>
> `to` is the exception: personal accounts reject the server-side recipient filter, so it is matched **locally over the 500 most recent messages** (`OUTLOOK_SEARCH_SCAN_LIMIT`, max 5000). On a large mailbox that excludes older mail, so pair `to` with `receivedAfter`/`receivedBefore` to reach further back. Since v3.11.1 the response says so whenever that scan was truncated, whether or not it matched; since v3.14.3 it says "the scan stopped at its limit", and a higher `count` won't help: set the `receivedBefore` it gives or name a `folder`, or raise the setting.

## Search Across All Folders

> "Search all my folders for the contract document"

```
tool: search-emails
params:
  query: "contract document"
  searchAllFolders: true
```

A local scan for a filter such as `to` checks up to 500 recent messages by default (`OUTLOOK_SEARCH_SCAN_LIMIT`). With `searchAllFolders: true`, that limit applies across all folders combined. Newer mail elsewhere can push an older inbox match out of the scan. If the result says the scan stopped early, try the inbox alone. Multi-word queries also match when the words aren't adjacent in the subject, and a complete search that finds nothing reports that it searched **all folders**.

> **`$search` and all folders**: a `query` or `searchExpression` answered by Graph `$search` across all folders leaves out Deleted Items and Junk Email (measured on a personal mailbox). For `query`, if `$search` answers but no result passes the filters, Outlook Assistant searches both folders separately, bodies included. This also happens after 250 messages or a subject match. If Microsoft throttles the search (429) and asks for a wait over 60 seconds, the search stops and keeps earlier matches. If Graph refuses either extra search with a 403, the result names the folder, keeps matches from other steps and sets `_meta.searchMetadata.incomplete`. Check access to that folder. The newest matches appear once each, up to `count`. The note and `_meta.searchMetadata.foundIn` identify confirmed locations only. Other results may also be in those folders. If the first `$search` found a match, or for a `searchExpression`, name the folder to search inside it. Whether that covers sub-folders of Deleted Items hasn't been tested. The structured filters (`from`, `to`, `subject`, dates) do cover every folder. Since v3.14.2 a boolean `searchExpression` (`invoice OR receipt`, `subject:… AND received>=…`) works on personal accounts; one made only of `from:`/`to:`/`subject:` terms is answered by filters there, as before.

## Combine Filters

Filters stack — use multiple parameters together:

> "Find unread emails from Sarah with attachments received this week"

```
tool: search-emails
params:
  from: "Sarah"
  unreadOnly: true
  hasAttachments: true
  receivedAfter: "2026-02-24"
```

If Graph rejects a combined filter, Outlook Assistant checks the remaining terms locally.

`searchExpression` replaces `from`, `to`, `subject` and `query`. Only the translated retry (`raw-kql-translated`) applies separate dates, `unreadOnly` and `hasAttachments`. The text and `_meta.searchMetadata.droppedFilters` name the filters left out, even when nothing matched. Put all terms in the expression or leave out `searchExpression` to combine the separate filters.

## Control the Number of Results

```
tool: search-emails
params:
  count: 10
```

| Mode | Default count | Maximum |
|------|--------------|---------|
| List (no search terms or filters) | 25 | 50 |
| Search (any term, date, or a filter set to `true`, or `searchAllFolders`) | 10 | 50 |
| Threads (`groupByConversation`) | 20 | 50 |

A higher `count` is cut to 50 and the result says so. Plain lists and searches refuse zero. With `groupByConversation: true`, `count: 0` uses the default of 20 threads. All three modes refuse negative numbers.

There is no page cursor. When there may be more, the result says so: raise `count` (up to 50) or, for older mail, repeat the search with the `receivedBefore` it gives, for example `receivedBefore: "2026-03-01T10:00:31Z"`. Copy that exact value from the advice or `_meta.nextReceivedBefore`. The list shows local time in `OUTLOOK_DEFAULT_TIMEZONE` (for example `2 Mar 2026, 9:30 am GMT+11:00`) and omits seconds. `receivedBefore` includes the whole second it names, so the last email may appear again. With a `query`, Microsoft describes its search results as sorted by the date sent; on the personal accounts we tested they came by the date received. If yours come by the date sent, going back by date could skip an email that arrived long after it was sent, so when you need every match, search one date range at a time with `receivedAfter` and `receivedBefore`. If a full page arrived in one second, the result says so, and how to go on. Once `count` is 50, or when a locally filtered search stopped at its 250-message read limit, a higher `count` can't help, so the result says to narrow the search instead: that date, a folder or a sender. Sometimes only the newest and the oldest matches were read; the result then asks for both `receivedAfter` and `receivedBefore` around the dates you expect. A raw `searchExpression` ignores those two parameters (the response lists them in `droppedFilters`), so put the full UTC time in the expression, for example `invoice AND received>=2026-03-01T13:00:00Z`.

![Search results with email list](../../assets/screenshots/find-emails-01.png)

## Track Inbox Changes (Delta Sync)

Monitor your inbox for new, modified, or deleted emails since your last check:

> "Check for new emails since my last sync"

```
tool: search-emails
params:
  deltaMode: true
```

On the first call, this returns current emails and a `deltaToken`. A large folder arrives over several pages (`maxResults` per page, 1–200, default 100): while a page returns a continuation token, pass it back with the same `maxResults` until a delta token is returned. Pass that delta token on subsequent calls to get only changes:

```
tool: search-emails
params:
  deltaMode: true
  deltaToken: "previous-token-here"
```

A delta sync returns every change in one folder. Search filters such as `from` or `unreadOnly` are not applied, and a note at the top names any you gave.

Delta sync is useful for inbox monitoring workflows, audit trails, and notification triggers. See [Monitor Your Inbox with Delta Sync](../ai-agents/monitor-inbox-with-delta-sync.md) for agent integration patterns.

## Parameter Reference

| Parameter | What it does | Example |
|-----------|-------------|---------|
| `query` | Free-text search over subject, body and sender (see above for how it combines with other filters) | `"budget approval"` |
| `from` | Filter by sender email or name | `"sarah@company.com"` |
| `to` | Filter by recipient | `"team@company.com"` |
| `subject` | Filter by subject line | `"quarterly report"` |
| `folder` | Which folder to search | `"sentitems"` |
| `unreadOnly` | Only unread messages | `true` |
| `hasAttachments` | Only messages with attachments | `true` |
| `receivedAfter` | Received at or after this date or time (ISO 8601) | `"2026-01-01"` |
| `receivedBefore` | Received at or before this date or time | `"2026-01-31T23:59:59"` |
| `searchAllFolders` | Search every folder | `true` |
| `count` | Number of results to return, 1 to 50. With `groupByConversation`, 0 uses the default of 20 threads | `10` |
| `searchExpression` | Raw Graph `$search` expression for advanced queries (formerly `kqlQuery`) — see the [KQL Search Reference](../advanced/kql-search-reference.md) for personal-account support | `"subject:\"quarterly report\""` |
| `outputVerbosity` | Detail level: minimal, standard, full | `"minimal"` |
| `sharedMailbox` | Search a shared mailbox instead of your own (alias `email`; opt-in, work/school only) | `"support@company.com"` |

## When a Search Is Incomplete

If a request to Microsoft Graph fails part-way, the search keeps what it had already read and marks the result partial: a **Partial coverage** note says how many messages were checked, and an empty result starts `Search incomplete:` instead of claiming nothing matches (v3.14.3). For a temporary failure, run the search again after any wait the note names. If no request succeeded, the result is an error that says nothing was searched, with a `Next step`. See [Troubleshooting](../../troubleshooting.md) for each message.

## Tips

- No query parameters = list mode (most recent emails first)
- Use `outputVerbosity: "minimal"` when you just need IDs, subject lines and senders (dates need `standard`)
- For advanced queries, see the [KQL Search Reference](../advanced/kql-search-reference.md)
- Combine `from` + `receivedAfter` for the most targeted searches
- To search a shared mailbox, add `sharedMailbox` — every mode works, including `folder` paths and `searchAllFolders`. It needs the opt-in `OUTLOOK_SHARED_MAILBOX` setting; see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md)
- **Personal accounts (Outlook.com)**: Outlook Assistant automatically tries multiple search strategies if `$search` fails or nothing passes your filters, but `subject`, `from`, `to`, and date range filters give the most direct results. See [Account Compatibility](../../../README.md#account-compatibility)

## Related

- [Connect Outlook to Your AI Assistant](../getting-started/connect-outlook-to-claude.md) — set up Outlook Assistant first if you haven't connected yet
- [Read Email Threads](read-email-threads.md) — read an email after finding it
- [Export Emails](export-emails.md) — save search results to disk
- [KQL Search Reference](../advanced/kql-search-reference.md) — advanced query patterns
- [Tools Reference — search-emails](../../quickrefs/tools-reference.md#email-8-tools)
