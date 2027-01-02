---
title: "How to Export Emails"
description: "Save emails and conversation threads to your local machine in Markdown, EML, MBOX, JSON, HTML, or CSV formats."
tags: [outlook-assistant, email, how-to]
---

# How to Export Emails

Save individual emails, batches, or entire conversation threads to disk in various formats for archiving, analysis, or migration.

Without `outputDir` (or `savePath` for a single message), single-message and conversation exports go to [a private folder in your system's temp directory](#the-default-folder). A batch export (`target: "messages"`) needs an `outputDir`.

Exports can only be written inside your system's temp directory, `~/Downloads`, `~/Documents`, or a folder you name in `OUTLOOK_EXPORT_DIR` (see [Where exports can be written](#where-exports-can-be-written)).

## Export a Single Email

> "Export that email as markdown"

```
tool: export
params:
  target: "message"
  id: "AAMkAGR..."
  format: "markdown"
  savePath: "~/Downloads/email-export.md"
```

Attached files go in the same folder unless you pass `includeAttachments: false`. The result lists up to 50 names as saved on disk, including the message prefix and any number added to avoid a clash. `_meta.attachmentsSaved` gives the count and `_meta.attachmentPaths` gives every full path. The result names skipped forwarded items and cloud links, also listed in `_meta.attachmentsSkipped`. If Microsoft omits the attachment list, the export keeps the message and reports the failure in `_meta.attachmentsError`.

The result, Markdown files and HTML conversations show dates in `OUTLOOK_DEFAULT_TIMEZONE`, for example `2 Mar 2026, 9:30 am GMT+11:00`. File names still use UTC. CSV, JSON and original mail files keep their source dates.

## Export as EML (For Archiving)

EML is the standard email archive format, importable into any email client:

```
tool: export
params:
  target: "message"
  id: "AAMkAGR..."
  format: "eml"
  savePath: "~/Downloads/email.eml"
```

An `eml` file is the message exactly as Microsoft sends it, byte for byte, whatever character set the sender used. (Before v3.14.5, characters in older character sets such as ISO-8859-1 could be damaged; export those messages again.) An `mbox` file adds only the line that separates messages and a `>` in front of body lines that start with `From `.

If Microsoft returns zero bytes for a message, the export reports a failure and leaves any existing file intact, even with `overwrite: true`. Retry the download. If it is still empty, open the message in Outlook. Batch and conversation exports list the missing message and continue with the rest. If every download is empty, the call returns an error and creates no file or folder.

To let the server name the file, give a folder as `savePath`: an existing directory, or any path ending in `/` (such as `~/Downloads/contracts/`), which is created (`0700`) if it doesn't exist yet. The file inside gets a new, unique name. `~/Downloads`, `~/Documents`, your `OUTLOOK_EXPORT_DIR` folder and the temp directory are always folders, and so is any folder one of them is in: `savePath: "~/Downloads"` works with or without the `/`, and the folder is created if it doesn't exist yet. Any other path that doesn't exist yet is the name of the file, unless it ends in `/`, `/.` or `/..`.

## Export a Full Conversation Thread

> "Export the entire thread about the contract review"

```
tool: export
params:
  target: "conversation"
  conversationId: "AAQkAGR..."
  format: "markdown"
  outputDir: "~/Downloads/contract-thread/"
```

Control message order:

```
tool: export
params:
  target: "conversation"
  conversationId: "AAQkAGR..."
  format: "mbox"
  outputDir: "~/Downloads/contract-thread/"
  order: "chronological"
```

A conversation export includes up to 1000 messages (beyond that the result says the conversation was truncated). Conversation files are named `<date>_<subject>_conversation.<ext>`; `eml` writes one file per message into a new `<date>_<subject>_conversation/` directory. Exporting the same thread again never overwrites the earlier export or follows a symlink: since v3.12.1 the new copy gets a `-1` (then `-2`, ...) suffix.

If some messages of an `eml` or `mbox` export can't be downloaded, for example because one was deleted in the meantime, the others are still exported. The result says "Partly Exported" and which messages are missing and why. One missing message doesn't stop the rest. The export stops early when Microsoft throttles it, when your sign-in is refused, or after two failures in a row that aren't about one message (a server or network error, or access denied), and then says which messages it didn't try. If no message can be downloaded, no file is written and the result is an error. (Before v3.14.6, one missing message made a whole `mbox` export fail.) The other formats read the whole thread before writing their file, so if that fails, no file is written.

### Attachments in a conversation export

Attached files are saved too, unless you pass `includeAttachments: false`. They go into a folder next to the export, `<date>_<subject>_conversation_attachments/`, and each name starts with its message's number in the export: `3_invoice.pdf` came with message 3 (counting from the newest if you pass `order: "reverse"`). Attachments with the same name don't overwrite each other.

- **`eml` and `mbox` files already contain their attachments**, so no separate copies are made. To get them as well, pass `includeAttachments: true` (for `eml` they go into the same folder as the messages).
- **The result lists up to 50 saved file names.** It also names up to ten skipped forwarded items and cloud links with their message numbers. `_meta.attachmentsSkipped` contains all the skipped names.
- **If some attachments can't be saved**, the export itself is kept, and the result says which messages they belong to and why.
- **Messages with only inline images** count as having no attachments, as Microsoft reports them.

The server sets no byte limit on a conversation export. Allow time and disk space for the whole thread, including attachments. `eml` and `mbox` download up to four messages at once and write them in thread order. The thread list keeps the ID, subject, sender, received time and attachment flag for each message. For `mbox`, it also keeps the sent time. Large individual messages can still use a lot of memory.

If the received time is missing or unreadable, the `From ` line that separates messages in an `mbox` file uses the sent time. If both are missing or unreadable, it uses midnight UTC on 1 January 1970 as a placeholder. Messages without a readable received time still come last in either order.

The `mbox` file grows one message at a time, so the whole archive no longer has to fit in memory. Wait for the export result before opening it. If a write fails, you cancel the call or the server shuts down while writing the archive, the server removes the unfinished file. If the file has moved or the filesystem cannot identify it, an empty file may remain. A forced kill or power loss can still leave an incomplete file.

## Batch Export Multiple Emails

Export a list of specific emails:

```
tool: export
params:
  target: "messages"
  emailIds: ["AAMkAGR1...", "AAMkAGR2...", "AAMkAGR3..."]
  format: "markdown"
  outputDir: "~/Downloads/batch-export/"
```

The export skips blank entries in `emailIds` and reports how many it skipped. It counts repeated IDs once. If any IDs remain, only those messages are exported. In that case the server ignores the search limit and needs no timezone for search dates. An invalid date such as `2026-02-30` still stops the call.

If you omit `emailIds` or every ID is blank, give at least one search field. Empty text and whitespace alone count as blank. The export ignores blank text fields and stops before sign-in if nothing remains. You can pass `query: "budget"` as a subject search when `searchQuery.subject` is missing or blank. Spaces around the sender and the subject are ignored.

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

As in [email searches](find-emails.md#filter-by-date-range), `searchQuery.receivedAfter` and `searchQuery.receivedBefore` use `OUTLOOK_DEFAULT_TIMEZONE` unless you give `Z` or an offset. A day, month or year alone means its first local instant.

For the newest messages, give just `searchQuery.folder` (up to 25 messages from that folder) or just `searchQuery.maxResults` (from the Inbox). A search needs a whole number of at least 1 for `maxResults`. Zero, negative numbers, fractions and blank strings are refused. Omit it for 25. Higher limits are capped at 100.

A batch export covers at most 100 messages per call. Failed messages count towards that limit. Check the Successful row for how many were saved. When a limit leaves messages out, the result says so. Export the remaining IDs in another call, or run the search again with the `searchQuery.receivedBefore` it gives (that second is included, so the last message may be exported again). It gives no date if any messages failed or if the export didn't try some messages or their attachments. Export those by ID first where possible. If Graph omits an ID, the export counts that message as failed, identifies it by position and makes no request for it. Retry the search for that message. A search that matches nothing says "No emails matched the search query; nothing was exported."

Overlapping search pages count each message ID once towards `maxResults`. If a search page fails, Graph repeats a page link or ten consecutive pages add no new IDs and still link onwards, the export saves the matches already found. The result says the search was cut short, gives the reason in `_meta.searchFailure` and sets `_meta.partialCoverage` to `true`. The total counts only the matches found so far. Repeating the search can save another copy of those messages. If the search stops before finding any matches, the call returns an error and writes nothing.

One message that can't be exported, such as a deleted one, doesn't stop the rest: the result lists it under "Failed Exports". From v3.14.6, up to four messages are read at once in every format, and the export stops early when Microsoft throttles it, when your sign-in is refused, or after two failures in a row that aren't about one message (a server or network error, or access denied). What was exported by then is kept, and the result says "Stopped Early" and which messages it didn't try (`_meta.notTried` has their IDs). To get the rest, fix the cause, then pass those IDs and the failed ones as `emailIds` in another call. The text lists the first ten failures; `_meta.failures` has them all.

With `includeAttachments: true`, the same stop rule applies separately to attachment lists. Only messages with attachments count towards two failures in a row. The export keeps saving messages even if it stops asking for attachments. A later request may already have started, so the reply lists the first ten message IDs whose attachments it did not try. Check `_meta.attachmentErrors` for failures and `_meta.attachmentsNotTried` for all the IDs to export again with `includeAttachments: true`.

Forwarded items and cloud links are skipped because they aren't files. In every batch format, including CSV, the result names the first ten with their message IDs and counts the rest. `_meta.attachmentsSkipped` lists them all as `{emailId, name}` pairs.

## Export as CSV (For Spreadsheets)

CSV exports email metadata (subject, from, to, dates) without body content — ideal for importing into Excel or Google Sheets:

```
tool: export
params:
  target: "messages"
  searchQuery:
    from: "finance@company.com"
    receivedAfter: "2026-01-01"
  format: "csv"
  outputDir: "~/Documents/finance-audit/"
```

Batch CSV exports produce a single aggregated file with one row per email.

With `includeAttachments: true`, the emails' attached files are saved too, in a folder named after the CSV: `batch_export_<time>_attachments/`. Each name starts with its email's row, so `3_invoice.pdf` came with the third email in the file (not counting the header row). The CSV is written first and kept whatever happens to the attachments. The result, and `_meta`, say which attachments couldn't be saved, which aren't files (forwarded items and cloud links), and which emails weren't tried because Microsoft throttled the export or stopped answering. Before v3.14.7, a CSV batch ignored `includeAttachments`.

To guard against spreadsheet formulas, the export adds an apostrophe (`'`) when a value starts with `=`, `+`, `-`, `@` or their full-width forms `＝`, `＋`, `－`, `＠`. A Japanese subject that genuinely starts with one of these characters also gains an apostrophe. A leading tab or line break gets one too.

Some spreadsheets split cells on semicolons or tabs. Inside a value, the export also adds an apostrophe just after a semicolon, tab or line break if one of the eight characters follows, even with quotes in between.

| In the email | Value in the CSV |
|--------------|------------|
| `=1+2` | `'=1+2` |
| `＝予算` | `'＝予算` |
| `memo;=1+2` | `memo;'=1+2` |
| `memo;"=1+2"` | `memo;'"=1+2"` |
| `memo;"＋1"` | `memo;'"＋1"` |
| `価格＝100` | unchanged |
| `a；＝1` | unchanged (a full-width semicolon doesn't split cells) |
| `Thanks ;-)` | `Thanks ;'-)` |
| `Re: Q3; = plan` | unchanged (there's a space after the semicolon) |

Nothing else in the text changes. This covers commas, semicolons and tabs. If you import the file by hand, choose the comma as the separator, and don't choose another one, such as `|`, or an option that trims spaces. We test this by parsing the files, not in Excel itself.

## Get Raw MIME Content

For developers or forensic analysis:

```
tool: export
params:
  target: "mime"
  id: "AAMkAGR..."
```

This returns the raw RFC 822 content in the reply. Add `headersOnly: true` for just the headers or `base64: true` for the exact bytes in encoded form. Together they return base64 of the original header bytes up to the blank line separating them from the body. Plain text output converts older character sets to readable text.

`maxSize` sets the limit in bytes (default 1 MB, 0 for no limit). A larger message returns an error with a header preview unless you ask for `headersOnly: true`. With both header and base64 options, the server takes at most `maxSize` header bytes before encoding them. Any notice that the headers were cut appears after the code block. For messages over the limit, the server looks for the initial character set in the first 64 KiB only.

The MIME summary reads `Subject`, `From` and `Content-Type` regardless of capitalisation. The same applies to the full content type and Message-ID in `_meta.contentType` and `_meta.messageId`. The raw headers keep their original spelling and order.

## Export from a Shared Mailbox

Every target accepts `sharedMailbox` (alias `email`). Pass it whenever the IDs, conversation or search come from a shared mailbox. Without it, ID- and conversation-based exports look in your own mailbox and fail with `404 ErrorInvalidMailboxItemId`, while search-based exports search your own mailbox instead, so they return nothing or matches from the wrong mailbox:

```
tool: export
params:
  target: "messages"
  sharedMailbox: "support@company.com"
  searchQuery:
    folder: "Inbox/Escalated"
    receivedAfter: "2026-09-01"
  format: "markdown"
  outputDir: "~/Downloads/support-export/"
```

This needs the opt-in `OUTLOOK_SHARED_MAILBOX` setting on a work/school account — see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md).

## Choose the Right Format

| Format | Best for | File type |
|--------|---------|-----------|
| `markdown` | Reading, sharing, AI processing | `.md` |
| `eml` | Archiving, importing to other clients | `.eml` |
| `mbox` | Bulk archiving (one file, many messages) | `.mbox` |
| `json` | Programmatic processing, data analysis | `.json` |
| `html` | Viewing in a browser with formatting | `.html` |
| `csv` | Spreadsheet import, bulk metadata analysis | `.csv` |
| `target: "mime"` | Raw email content, forensics | returned in the response, no file (`format: "mime"` is an alias for `eml`) |

A `markdown` file from `message` or `messages` ends with a list of all the message's headers and their complete values, which often adds 10 to 20 KB. Line breaks inside a value become spaces; for the headers exactly as sent, use `eml`. (Before v3.14.5, values were cut at 60 characters and batch exports listed only the main headers.)

In a `markdown` file each body is a quote: every line starts with `>`, so you can see where one message ends and the next begins. Image and link syntax and HTML tags in an email are written so that they show as text (`!\[`, `]\(`, `]\:`, `&lt;`). Web addresses in the text still work as links. For the text exactly as sent, use `json` or `eml`.

Not every target takes every format:

| Target | Formats |
|--------|---------|
| `message` | `mime` (or `eml`), `markdown`, `json`, `csv` |
| `messages` (batch, by IDs or search) | `mime` (or `eml`), `markdown`, `json`, `csv` |
| `conversation` | `eml`, `mbox`, `markdown`, `json`, `html`, `csv` |

An `html` export made with v3.14.4 or later is safe to open in a browser (don't open ones from earlier versions; export the conversation again): scripts in a message never run, and remote images, fonts and styles are not loaded, so opening the file contacts nobody. Each formatted message sits in its own frame, sized from its text; scroll it, or drag its bottom corner if your browser shows a handle, to see more. Remote pictures and inline attachments show their description only. Links are still live: a plain click opens nothing in the page but can contact the link's site, and Ctrl-click, Cmd-click or middle-click opens it in a new tab, so treat them like links in any email. Open the message in Outlook to see it exactly as sent.

Without a `format`, these targets write `markdown`. Any other pair is refused before anything is fetched or written, and the error lists the formats that target can write. `target: "mime"` ignores `format`: it returns raw MIME and writes no file.

## Parameter Reference

| Parameter | What it does | Used with |
|-----------|-------------|-----------|
| `target` | `message`, `messages`, `conversation`, or `mime` | All |
| `id` | Email ID | `message`, `mime` |
| `format` | Output format (see table above) | `message`, `messages`, `conversation` |
| `savePath` | File path, or a folder (an existing directory, or, created if missing, a path ending in `/` or one of the [allowed folders](#where-exports-can-be-written) itself) for a single export | `message` |
| `overwrite` | Replace an existing file at `savePath` (default: false) | `message` |
| `outputDir` | Directory for the export (also accepted for `message`, where it is always treated as a directory) | `message`, `messages`, `conversation` |
| `emailIds` | Array of message IDs. Non-blank IDs take precedence over a search | `messages` |
| `searchQuery` | Search criteria for batch export (`folder`, `from`, `subject`, `receivedAfter`, `receivedBefore`, `maxResults`; any other field is refused) | `messages` |
| `query` | Subject text when `searchQuery.subject` is missing or blank | `messages` |
| `conversationId` | Thread ID | `conversation` |
| `order` | `chronological` or `reverse` | `conversation` |
| `includeAttachments` | Save attachments as separate files | `message` (default: true), `messages` (default: false), `conversation` (default: true, except `eml` and `mbox`, which contain them) |
| `sharedMailbox` | Shared mailbox to export from (alias `email`) | All |
| `headersOnly`, `base64`, `maxSize` | Raw MIME options | `mime` |

## Output Filenames

Batch export names each file `<message-timestamp>_<subject>.<ext>`, e.g.
`2023-06-15T01-26-00_Another_transfer.json`. If Microsoft gives no received time,
the name starts with `undated`.

The **time** matters: before v3.11.1 the name used the date only, so two messages
from the same day sharing a subject — an ordinary same-day reply chain — resolved
to one path and the second silently overwrote the first, while the summary still
reported `Failed 0`.

Two guarantees now hold:

- **Nothing is overwritten.** If a name is already taken, on disk or by another
  message in the same batch, the exporter appends `-1`, `-2`, ... rather than
  clobbering (before v3.12.1 batch export used `_2`, `_3`, ...). A note in the
  output tells you when that happened.
- **Every exported ID is accounted for.** `_meta.manifest` maps each exported
  message ID to the path actually written, in the order you gave them, so you can
  reconcile without listing the directory. An ID given twice is exported once, and
  the result says so. Failed messages are counted and listed separately. A `csv`
  export is one file, so it has no manifest:

  ```json
  { "emailId": "AAMk...", "filePath": "/Users/you/Downloads/export/2023-06-15T01-26-00_Another_transfer.json" }
  ```

Attachment files are named `<message tag>_<attachment name>` (in a conversation export, `<message number>_<attachment name>`; in a CSV batch, `<row number>_<attachment name>`) and are never overwritten either.

- **Files stay in the output directory.** Every name the exporter chooses is built from sanitised parts and written with exclusive create, so it can't escape the output directory, overwrite an existing file or follow a planted symlink (v3.12.0). A long name is shortened to 240 bytes, keeping its extension.
- **An explicit file path is never replaced unless you ask.** If you pass a file path as `savePath` for a single message, that exact path is used for a new file. If a file is already there, the export is refused and the file is left alone; pass `overwrite: true` to replace it. Even with `overwrite: true`, a symlink (wherever it points), a file with other hard links, a dotfile or a file inside a dot-directory below the allowed folder is never replaced. A replaced file keeps its previous permissions.
- **Exported files are private.** New files are created readable and writable only by you (mode `0600`), and folders the export creates are `0700`, whatever your umask. Folders that already existed keep their permissions.

## Where exports can be written

Every export path (`savePath`, `outputDir`, and the `attachments` tool's `outputDir`) must be absolute, or start with `~/` for your home directory (for example `~/Downloads/report.md`). A relative path such as `report.md` is refused, because it would land in whatever folder the server happens to run from; leave the path out to use [the default folder](#the-default-folder) (a batch export has none and needs an `outputDir`). The path must be inside one of:

- your system's temp directory (on macOS this is a per-user folder under `/var/folders`, not `/tmp`, so a `/tmp/…` path is refused there)
- `~/Downloads`
- `~/Documents`
- the folder named in `OUTLOOK_EXPORT_DIR`, if you set it

The path is resolved first, so `..` and symlinked folders count as wherever they really lead. A `savePath` that is itself a symlink to a file isn't followed: it's refused, with or without `overwrite: true`. Nothing is written to a dotfile or into a dot-directory (a name starting with `.`) below those folders; a dot in the `OUTLOOK_EXPORT_DIR` folder itself (for example `~/.mail-exports`) is fine. Anything else is refused with an error that lists the allowed folders.

An output folder that doesn't exist is created when the first file is written, so a call that is refused, fails or finds nothing leaves no empty folder behind. An `outputDir` that is really a file is refused before anything is fetched. So is any path in or at one of the folders above when a file has taken that folder's place, such as a file called `Downloads` in your home directory. That file is never replaced or deleted, not even with `overwrite: true`: move or rename it, then export again.

### The default folder

With no path given, exports and attachment downloads go into a folder of their own in the temp directory, such as `/tmp/outlook-assistant-3f9c2a71b0de/`. Only you can open it (mode `0700`). File names carry subjects and attachment names, and on a computer with several users anyone can list `/tmp`, so files saved straight into it would show them. Before v3.14.7 they were saved there.

- A single export gives the full path of the message file and lists up to 50 attachment names in the same folder. A conversation export gives its output folder and an attachment download gives the full path of the file. To save more files in the same place, pass the folder containing the file as `outputDir`.
- All such files go into one folder until the server restarts; then a new one is made. If the folder has been removed, replaced or opened to others in the meantime, the next export makes a new one too.
- Nothing is deleted for you: the files stay until your system clears its temp directory, which can be at the next restart. Pass `outputDir` for anything you want to keep.
- A path you give is used as it is. `outputDir: "/tmp"` still writes straight into `/tmp`, where others can see the names.

To export somewhere else, set `OUTLOOK_EXPORT_DIR` to an absolute path (a leading `~` is expanded) in your MCP client's `env` block for the server, then restart the server:

```json
"env": {
  "OUTLOOK_EXPORT_DIR": "/Users/you/Mail Archive"
}
```

## Tips

- Use `markdown` format for AI-readable exports
- Use `csv` format to get email metadata into a spreadsheet for analysis
- Use `mbox` for archiving entire conversations in a single file
- Combine with `search-emails` to find emails first, then export the IDs
- The `searchQuery` option in batch mode saves a step — no need to search first

## Related

- [Find Emails](find-emails.md) — search for emails to export
- [Read Email Threads](read-email-threads.md) — read before exporting
- [Work with Attachments](work-with-attachments.md) — download attachments separately
- [Tools Reference — export](../../quickrefs/tools-reference.md#email-8-tools)
