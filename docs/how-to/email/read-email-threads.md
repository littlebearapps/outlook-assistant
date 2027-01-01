---
title: "How to Read Email Threads"
description: "Read individual emails and full conversation threads, with options for body content, previews, and forensic headers."
tags: [outlook-assistant, email, how-to]
---

# How to Read Email Threads

Read the content of individual emails or view entire conversation threads grouped together.

## Read a Specific Email

Once you have an email ID (from a search or listing), read its full content:

> "Read that email from Sarah"

```
tool: read-email
params:
  id: "AAMkAGR..."
```

The response includes the subject, sender, recipients, date, and body content. The body is shown in a code fence (between two lines of backticks) as plain text, so you can tell it from the tool's own headings and notes.

## Control How Much Detail You See

| Level | What you get |
|-------|-------------|
| `minimal` | Subject, sender, To, CC and BCC recipients, date, importance, whether it has attachments, and Outlook's short preview of the body, marked as a preview |
| `standard` | The same details, with the body up to 2,000 characters (default) |
| `full` | The same as `standard`, plus the email ID, conversation ID and Message-ID, with a body up to 40,000 characters |

A cut body ends with a note naming the call that gets the rest: `read-email` with `outputVerbosity: full`, or for a body over 40,000 characters, `export` with `target: "message"`, which writes the whole message to a file.

```
tool: read-email
params:
  id: "AAMkAGR..."
  outputVerbosity: "full"
```

## Browse Conversation Threads

To see your inbox grouped by conversation instead of individual messages:

> "Show me my recent email threads"

```
tool: search-emails
params:
  groupByConversation: true
```

A thread’s date range uses local days such as `2 Mar 2026` in `OUTLOOK_DEFAULT_TIMEZONE`. Individual messages also show the time and offset.

This groups the 200 newest messages in the folder into threads, most recently active first, with the subject, message and unread counts, participants, dates and conversation ID of each. Participants are the senders and then the To recipients, each once (the first five are shown). It lists 20 threads unless you pass `count` (up to 50). Add `outputVerbosity: "full"` for a preview of the latest message.

To list only some threads, add the filters an ordinary search takes:

> "Show me unread threads with attachments from example.com"

```
tool: search-emails
params:
  groupByConversation: true
  from: "@example.com"
  unreadOnly: true
  hasAttachments: true
```

| Parameter | With `groupByConversation` |
|-----------|----------------------------|
| `from`, `to`, `subject`, `hasAttachments`, `unreadOnly`, `receivedAfter`, `receivedBefore` | Applied as in an ordinary search. A thread is listed when at least one message in it matches |
| `folder`, `searchAllFolders`, `sharedMailbox` (alias `email`) | Choose where to look (default: the inbox) |
| `count` (or `maxResults`), `outputVerbosity` | How many threads to list, and in how much detail |
| `query`, `searchExpression`, `kqlQuery` | Refused by name: use the filters above, or search without grouping |

The lines at the top say how complete the list is:

- **Conversations**: `20 of 63` means 43 more threads matched. Raise `count`, or use the `receivedBefore` the result gives.
- **Total Messages Scanned**: how many messages were read. Microsoft Graph applies the filters first, so with a filter this can be small, or 0, in a full folder.
- **Messages Matched**: how many of those match. It differs from the number above when Graph refuses a filter (`to`, on personal accounts) or the sort: the newest 500 messages are then checked here, not 200 (`OUTLOOK_SEARCH_SCAN_LIMIT` changes that).
- **Partial coverage**: some mail was not read. When older mail is left, the result usually gives the exact `receivedBefore` that reaches it, also in `_meta.nextReceivedBefore`; a conversation already listed may appear again if it has an older matching message. It may give none when a request failed (run the call again) or when Graph has over 200 matches for `to` (it doesn't sort those, so the newest may be missing: set `receivedAfter` and `receivedBefore` around the dates you expect).

With a filter, each thread's counts, dates and participants cover its matching messages only. Read the thread by its conversation ID to see all of it.

## Read an Entire Thread

Once you have a conversation ID, get all messages in the thread:

> "Show me the full thread for that conversation"

```
tool: search-emails
params:
  conversationId: "AAQkAGR..."
```

Messages are returned in chronological order (oldest first) so you can follow the discussion. Each message has its own `## Message 1 of 5` heading, with its body in a code fence below: a heading or separator inside a fence belongs to that email. Up to 100 messages are returned; for a longer thread, a note at the top says "Conversation truncated at 100 messages", so export it with `export target: "conversation"` (up to 1000 messages) to get the rest.

The conversation is read across all folders, without search filters. If the call also has some, such as `from` or `unreadOnly`, a note at the top names those that were not applied.

`outputVerbosity` works as it does for a single message: `minimal` gives each message's preview, `standard` its body up to 2,000 characters, and `full` up to 40,000. One read returns at most 80,000 characters in all. In a longer thread the longest bodies are cut to fit, so every message still shows its beginning; if that isn't enough, long recipient lists are shortened (`… and 480 more`), and then the oldest messages are left out. A note at the top says what was cut. To get the rest, read one message with `read-email`, or export the whole thread, which has no such limit (`format: "json"` keeps every recipient and email header).

## Include Headers with Email Content

To see basic email headers alongside the body:

```
tool: read-email
params:
  id: "AAMkAGR..."
  includeHeaders: true
```

For forensic header analysis (DKIM, SPF, delivery chain), see [Investigate Email Headers](../advanced/investigate-email-headers.md).

## Tips

- Search first with `search-emails`, then read with `read-email` using the returned ID
- Use `groupByConversation: true` to get a bird's-eye view of your inbox threads, or with `folder: "sent"` to see who you have written to
- Use `outputVerbosity: "minimal"` when you're scanning multiple emails and only need subject lines
- For a message or thread from a shared mailbox, pass the same `sharedMailbox` (alias `email`) to `read-email` and `search-emails` that you found it with, or the ID won't be found — see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md)

## Related

- [Find Emails](find-emails.md) — search to find the email you want to read
- [Investigate Email Headers](../advanced/investigate-email-headers.md) — forensic header analysis
- [Export Emails](export-emails.md) — save emails to files
- [Tools Reference — read-email](../../quickrefs/tools-reference.md#email-8-tools)
