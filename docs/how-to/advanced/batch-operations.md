---
title: "How to Perform Batch Email Operations"
description: "Flag, export, move, or categorise multiple emails at once using batch parameters."
tags: [outlook-assistant, advanced, how-to]
---

# How to Perform Batch Email Operations

Process multiple emails in a single operation — flag them, move them, export them, or apply categories in bulk.

> From v3.14.6, batch flag/unflag/complete, `apply-category` and `folders` move send up to 20 messages in one Microsoft Graph `$batch` request. Batches go one after another. `complete` reads the flags first, then writes only messages it could read that aren't already complete. `apply-category` with `add` or `remove` reads categories before writing them. A batch `export` reads up to four messages at once and keeps them in the order given.
>
> Each message succeeds or fails by itself, and the result lists the ones that failed. For flags, categories and moves, that is each message's place in the list you passed and its ID, or its place only after the first ten (`Messages 14 to 30: 404 ErrorItemNotFound`). An `export` lists the IDs of the first ten and counts the rest, which are in `_meta.failures`. If Microsoft Graph asks for a pause (`429`), only the messages it turned away are sent again. A message reported with "the change may or may not have been made" got no clear answer: check it before repeating the call. Check first if an automatic retry was refused. After a timeout, server error or dropped connection alone you can set the same flag or categories again. A moved email may be in the target folder under a new ID, so look there first. In the result's `_meta`, each of these carries `unconfirmed: true`; a failure without it changed nothing. With `apply-category` `add` or `remove`, a message that changes between the read and the write is read again and tried once more; if it changes again, the result says it was changed somewhere else and nothing was written, or, if the first try may have gone through, that the change may or may not have been made.

## Batch Flag Emails

Flag multiple emails for follow-up at once:

```
tool: update-email
params:
  action: "flag"
  ids: ["AAMkAGR1...", "AAMkAGR2...", "AAMkAGR3..."]
  dueDateTime: "2026-03-15T09:00:00"
```

A due date-time without a zone is read in your configured timezone
(`OUTLOOK_DEFAULT_TIMEZONE`); add `Z` or an offset such as `+11:00` to pin an
exact instant. See [Flag Emails for Follow-Up](../email/flag-emails-for-follow-up.md#set-a-due-date).

Batch unflag:

```
tool: update-email
params:
  action: "unflag"
  ids: ["AAMkAGR1...", "AAMkAGR2...", "AAMkAGR3..."]
```

Batch complete flagged emails:

```
tool: update-email
params:
  action: "complete"
  ids: ["AAMkAGR1...", "AAMkAGR2..."]
```

## Batch Move Emails

Move multiple emails to a folder:

```
tool: folders
params:
  action: "move"
  emailIds: "AAMkAGR1...,AAMkAGR2...,AAMkAGR3..."
  targetFolder: "Archive"
```

Note: `emailIds` in the folders tool is a comma-separated string, not an array.

## Batch Export Emails

Export multiple emails by ID:

```
tool: export
params:
  target: "messages"
  emailIds: ["AAMkAGR1...", "AAMkAGR2...", "AAMkAGR3..."]
  format: "markdown"
  outputDir: "~/Downloads/export/"
```

Or export by search criteria:

```
tool: export
params:
  target: "messages"
  searchQuery:
    from: "finance@company.com"
    receivedAfter: "2026-01-01"
    maxResults: 50
  format: "json"
  outputDir: "~/Documents/finance-export/"
```

A batch export takes at most 100 messages per call. Blank IDs are skipped. Without a non-blank ID, [give a search](../email/export-emails.md#batch-export-multiple-emails) with at least one non-blank field. A folder or `searchQuery.maxResults` alone selects the newest messages. For a search, omit `maxResults` for 25 or pass a whole number of at least 1 (capped at 100). When either limit leaves messages out, the result says so. Export the rest in another call, or split a search into date ranges with `receivedAfter`/`receivedBefore`.

One message that can't be read doesn't stop the export. It does stop early if your sign-in is refused, Microsoft throttles it or keeps failing, or you cancel. The result then says which messages it didn't try.

If only attachment requests stop, the export keeps saving messages. Retry the IDs in `_meta.attachmentsNotTried` with `includeAttachments: true` before moving on to older mail.

## Batch Apply Categories

Apply categories to multiple emails:

```
tool: apply-category
params:
  messageIds: ["AAMkAGR1...", "AAMkAGR2...", "AAMkAGR3..."]
  categories: ["Project Alpha", "Urgent"]
  action: "add"
```

Remove a category from multiple emails:

```
tool: apply-category
params:
  messageIds: ["AAMkAGR1...", "AAMkAGR2..."]
  categories: ["Urgent"]
  action: "remove"
```

## Batch Operations Summary

| Operation | Tool | ID parameter | Format |
|-----------|------|-------------|--------|
| Flag/unflag/complete | `update-email` | `ids` | Array of strings |
| Move to folder | `folders` | `emailIds` | Comma-separated string |
| Export | `export` | `emailIds` | Array of strings |
| Apply categories | `apply-category` | `messageIds` | Array of strings |

## Tips

- Use `search-emails` first to find the email IDs you want to process
- The `export` tool's `searchQuery` option lets you skip the search step entirely
- Combine search + batch for workflows: "Find all unread emails from Sarah and flag them for follow-up"
- Every batch operation above also accepts `sharedMailbox` (alias `email`) to work on a shared mailbox — see [Access Shared Mailboxes](access-shared-mailboxes.md)

## Related

- [Flag Emails for Follow-Up](../email/flag-emails-for-follow-up.md) — individual flag operations
- [Organise with Folders](../organise/organise-with-folders.md) — folder management
- [Export Emails](../email/export-emails.md) — single email export
- [Use Categories](../organise/use-categories.md) — category management
