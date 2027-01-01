---
title: "How to Flag Emails for Follow-Up"
description: "Mark emails as read or unread, flag them for follow-up with due dates, and bulk-flag multiple messages."
tags: [outlook-assistant, email, how-to]
---

# How to Flag Emails for Follow-Up

Manage email read status and follow-up flags to stay on top of important messages.

Only `flag` takes `startDateTime` and `dueDateTime`. Supplying either time on another action stops the call before sign-in.

## Mark an Email as Read

> "Mark that email as read"

```
tool: update-email
params:
  action: "mark-read"
  id: "AAMkAGR..."
```

## Mark an Email as Unread

> "Mark it as unread — I need to come back to that"

```
tool: update-email
params:
  action: "mark-unread"
  id: "AAMkAGR..."
```

`mark-read` and `mark-unread` change one message per call. If `ids` names other messages as well, the call is refused and nothing is changed: repeat it with each `id`.

## Flag an Email for Follow-Up

> "Flag that email for follow-up"

```
tool: update-email
params:
  action: "flag"
  id: "AAMkAGR..."
```

## Set a Due Date

> "Flag it with a due date of next Friday"

```
tool: update-email
params:
  action: "flag"
  id: "AAMkAGR..."
  dueDateTime: "2026-03-06T17:00:00"
```

A date-time without a zone, like the one above, is read in your configured
timezone (`OUTLOOK_DEFAULT_TIMEZONE`, default Australia/Melbourne), so this is
5 pm Melbourne time. Add `Z` (UTC) or an offset such as `+11:00` to pin an exact
instant instead: `"2026-03-06T06:00:00Z"` and `"2026-03-06T17:00:00+11:00"` are
both 5 pm on 6 March in Melbourne. Date-only values (`"2026-03-06"`) and free
text are refused before anything changes.

When you give only a due date, the start defaults to 9 am on the due date in
your configured timezone (or to the due time, if that is earlier). Add a start
date to define your own follow-up window:

```
tool: update-email
params:
  action: "flag"
  id: "AAMkAGR..."
  startDateTime: "2026-03-04T09:00:00"
  dueDateTime: "2026-03-06T17:00:00"
```

The start may equal the due time. A later start stops the call before
sign-in. The server compares two local times as written, even if the clocks
skip an hour. Across time zones it compares instants.
If it doesn't recognise your timezone, it can only compare times in the
same zone. The reply shows both times in your configured timezone with their
offsets. In Melbourne the due time above appears as `6 Mar 2026, 5:00 pm GMT+11:00`.

## Mark a Flag as Complete

> "Mark that flagged email as done"

```
tool: update-email
params:
  action: "complete"
  id: "AAMkAGR..."
```

The server checks each flag before marking it complete. An already completed
message counts as a success (`alreadyComplete: true` in `_meta.results`)
and keeps any existing date. If the flag can't be read, that message stays
unchanged and the result lists it as a failure.

On a personal Outlook account, Microsoft Graph dropped the start and due
dates and kept only the UTC day of completion. For example, 8 am on
2 December in Melbourne was recorded as 1 December.

## Clear a Flag

> "Remove the flag from that email"

```
tool: update-email
params:
  action: "unflag"
  id: "AAMkAGR..."
```

## Bulk Operations

Flag, unflag, or complete multiple emails at once using `ids`:

```
tool: update-email
params:
  action: "flag"
  ids: ["AAMkAGR1...", "AAMkAGR2...", "AAMkAGR3..."]
  dueDateTime: "2026-03-15T09:00:00"
```

Use either `id` or `ids`. A call with both is refused, and changes nothing, unless the `id` is in the list too.

Each message succeeds or fails by itself, and the result lists the ones that failed. If it says a change "may or may not have been made", check that message in Outlook before you repeat the call.

See [Batch Operations](../advanced/batch-operations.md) for more bulk workflows.

## Parameter Reference

| Parameter | What it does | Used with |
|-----------|-------------|-----------|
| `action` | `mark-read`, `mark-unread`, `flag`, `unflag`, `complete` | All |
| `id` | Single email ID | All actions |
| `ids` | Array of email IDs (batch) | `flag`, `unflag`, `complete` |
| `dueDateTime` | Follow-up due date-time (ISO 8601; `Z`/offset = exact instant, no zone = configured timezone) | `flag` |
| `startDateTime` | Follow-up start date-time (same format, at or before the due time, defaults to 9 am or the due time if earlier) | `flag` |
| `sharedMailbox` | Shared mailbox the messages belong to (alias `email`; needs `OUTLOOK_SHARED_MAILBOX=true` or `send`) | All actions |

## Tips

- Use `search-emails` with `unreadOnly: true` to find unread emails
- Flags sync to Outlook's task/to-do list — flagged emails appear in Microsoft To Do
- Dates use ISO 8601 with a time: `2026-03-15T09:00:00` (configured timezone), `2026-03-15T09:00:00Z` (UTC) or `2026-03-15T09:00:00+11:00` (offset)
- Flagging or marking messages in a shared mailbox works the same way with `sharedMailbox` set — see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md)

## Related

- [Find Emails](find-emails.md) — search for emails to flag
- [Batch Operations](../advanced/batch-operations.md) — bulk flag operations
- [Tools Reference — update-email](../../quickrefs/tools-reference.md#email-8-tools)
