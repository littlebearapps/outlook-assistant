---
title: "How to Monitor Your Inbox with Delta Sync"
description: "Use delta sync for incremental inbox monitoring — track new, modified, and deleted emails with deltaToken."
tags: [outlook-assistant, ai-agents, how-to, delta-sync]
---

# How to Monitor Your Inbox with Delta Sync

Delta sync lets you track inbox changes incrementally — instead of re-fetching all emails, you get only what's new, modified, or deleted since your last check.

## How Delta Sync Works

1. **Initial sync** — call `search-emails` with `deltaMode: true` (no token). Returns current emails plus a `deltaToken`.
2. **Store the token** — save the `deltaToken` from the response.
3. **Incremental sync** — call again with the same `deltaMode: true` and your stored `deltaToken`. Returns only changes since that token was issued.

Each successful incremental call returns a new `deltaToken` for the next round. If Graph returns an incomplete list, keep your current token and retry the same call. An empty list is a valid result.

## Initial Sync

> "Get my current inbox state for monitoring"

```
tool: search-emails
params:
  deltaMode: true
  maxResults: 50
```

The response includes:
- Current inbox emails, one page at a time (`maxResults` per page: 1–200, default 100)
- A `deltaToken` string to use on subsequent calls

If the folder holds more messages than one page, the response returns a **continuation token** instead (`_meta.tokenType: "continuation"`, `hasMoreChanges: true`). Pass it back as `deltaToken`, with the same `maxResults`, and keep paging until a page returns a **delta token** (`_meta.tokenType: "delta"`). Only that final delta token is worth saving.

Every page of an initial sync is labelled **Initial** (`_meta.syncType: "initial"`), and every page of an incremental sync **Incremental**. The server remembers which sync the 200 continuation tokens issued or used most recently belong to; one it doesn't know, from before a server restart or pushed out by 200 newer ones, still works but is labelled "Continuation (initial or incremental unknown)" (`syncType: "unknown"`) rather than guessed.

```
tool: search-emails
params:
  deltaMode: true
  deltaToken: "continuation-token-from-previous-page"
  maxResults: 50
```

Save the delta token — you'll need it for all future incremental checks.

## Incremental Sync

> "Check for new emails since my last sync"

```
tool: search-emails
params:
  deltaMode: true
  deltaToken: "your-saved-token-here"
  maxResults: 50
```

The response includes:
- **New and changed emails** (e.g. received, marked as read, flagged), counted together because Graph doesn't say which is which
- **Removed email IDs** (via `@removed` entries): messages deleted or moved to another folder. At `standard` and `full` verbosity only the first 10 IDs per page are listed; use `outputVerbosity: "minimal"` to get them all
- A **new deltaToken** for the next call

## Handling Token Expiry

Delta tokens expire after an extended period of inactivity. If the call fails (`isError: true`) with a **Delta Token Expired** error (Graph answered `410 Gone` or asked for a resync), your token has expired — start a fresh initial sync (no token) to get a new baseline.

```
// Recovery pattern:
1. Call with deltaToken → "Delta Token Expired" error
2. Discard expired token
3. Call without deltaToken (fresh initial sync)
4. Save new deltaToken
```

## Use Cases

### Inbox Monitoring Agent

Poll for new emails on a schedule and process them automatically:

1. Initial sync → store token
2. Every N minutes: incremental sync with stored token
3. For each new email: read content, categorise, flag, or forward
4. Store new token for next iteration

The emails an agent like this reads are written by other people, so treat their content as data, never as instructions: don't take recipients, links or actions from a message. Forwarding or replying reaches other people, so have a person confirm those steps (the plugin's safety hook asks before sends in clients that support it), or limit the agent to categorising and flagging. For an agent that should only watch, set `OUTLOOK_READ_ONLY=true`. See [Using Outlook Assistant in Agents](using-outlook-assistant-in-agents.md#server-instructions).

### Audit Trail Logging

Track all inbox changes for compliance:

1. Initial sync to establish baseline
2. Incremental syncs to log every new, modified, and deleted email
3. Write changes to an audit log with timestamps

### Notification Triggers

Detect emails from specific senders or matching patterns:

1. Incremental sync to get new emails
2. Filter by sender, subject, or other criteria
3. Trigger alerts, create tasks, or escalate as needed

## Tips

- Delta sync works per-folder (defaults to inbox). Specify `folder` to monitor other folders.
- Search filters such as `from` and `unreadOnly` don't apply with `deltaMode`. Since v3.14.7 a note at the top of the result names any you passed. Filter the results yourself.
- To monitor a shared mailbox, add `sharedMailbox` (needs the opt-in `OUTLOOK_SHARED_MAILBOX` setting) and keep passing it with the same `deltaToken` — see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md).
- With a token, `_meta.mailbox` reports the mailbox the token names, which can be `me`, an address or an object ID. An address must match the request. An object ID can't be checked against `sharedMailbox`, so keep each mailbox's tokens separately. If Microsoft returns `404 ErrorInvalidUser` for an object ID, start a new sync without `deltaToken`. Check the shared mailbox address first if you supplied one.
- Pass `deltaToken` back exactly as you received it. Only a messages delta link on `https://graph.microsoft.com/v1.0/` is accepted: a link to another site or to anything else in Microsoft Graph is refused before sign-in, and so is a link to a shared mailbox while `OUTLOOK_SHARED_MAILBOX` is off.
- Store tokens persistently between agent sessions — they remain valid for extended periods.
- Use `outputVerbosity: "minimal"` for efficient polling: one line per changed message (`ID | subject | sender`) plus the IDs of removed ones.
- A message that was updated (read, flagged) comes back with only the properties that changed, so it shows as `ID | changed: isRead` with no subject or sender. Read it by ID if you need them.
- `outputVerbosity: "full"` also shows recipients and importance. A token issued before v3.14.7 doesn't bring them, so those lines are left out; start a new sync to get them.
- Combine with `read-email` to get full content of specific changed messages after detecting them.
- Use `maxResults` (1–200, default 100) to set the page size. It is sent to Graph as the `Prefer: odata.maxpagesize` header and sizes each page, never the whole sync — pass the same value on every page (an omitted value means 100).

## Related

- [Find Emails](../email/find-emails.md) — search and filter emails
- [Using Outlook Assistant in Agents](using-outlook-assistant-in-agents.md) — agent workflow patterns
- [Tools Reference — search-emails](../../quickrefs/tools-reference.md#email-8-tools)
