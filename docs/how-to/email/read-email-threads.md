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

The response includes the subject, sender, recipients, date, and body content.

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

This groups the 200 most recent messages in the folder into threads, most recently active first, with the subject, message and unread counts, participants, dates and conversation ID of each. It lists 20 threads unless you pass `count` (up to 50). Add `outputVerbosity: "full"` for a preview of the latest message.

## Read an Entire Thread

Once you have a conversation ID, get all messages in the thread:

> "Show me the full thread for that conversation"

```
tool: search-emails
params:
  conversationId: "AAQkAGR..."
```

Messages are returned in chronological order (oldest first) so you can follow the discussion. Up to 100 messages are returned; a longer thread ends with a "Conversation truncated at 100 messages" note, so export it with `export target: "conversation"` (up to 1000 messages) to get the rest.

`outputVerbosity` works as it does for a single message: `minimal` gives each message's preview, `standard` its body up to 2,000 characters, and `full` up to 40,000. One read returns at most 80,000 characters in all. In a longer thread the longest bodies are cut to fit, so every message still shows its beginning; if that isn't enough, long recipient lists are shortened (`… and 480 more`), and then the oldest messages are left out. A note at the top says what was cut. To get the rest, read one message with `read-email`, or export the whole thread, which has no such limit.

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
- Use `groupByConversation: true` to get a bird's-eye view of your inbox threads
- Use `outputVerbosity: "minimal"` when you're scanning multiple emails and only need subject lines
- For a message or thread from a shared mailbox, pass the same `sharedMailbox` (alias `email`) to `read-email` and `search-emails` that you found it with, or the ID won't be found — see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md)

## Related

- [Find Emails](find-emails.md) — search to find the email you want to read
- [Investigate Email Headers](../advanced/investigate-email-headers.md) — forensic header analysis
- [Export Emails](export-emails.md) — save emails to files
- [Tools Reference — read-email](../../quickrefs/tools-reference.md#email-8-tools)
