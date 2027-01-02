---
title: "How to Send Email Safely"
description: "Compose and send emails with dry-run preview, and understand the safety controls that prevent accidental sends."
tags: [outlook-assistant, email, how-to]
---

# How to Send Email Safely

Compose and send emails through your AI assistant with built-in safety controls: dry-run preview, rate limiting, and an optional recipient allowlist.

## Check Recipients Before Sending

Before sending to unfamiliar recipients or large groups, check for potential issues:

> "Check if sarah@company.com and team@company.com are available before I send"

```
tool: get-mail-tips
params:
  recipients: ["sarah@company.com", "team@company.com"]
```

This checks for out-of-office, full mailboxes, delivery restrictions, moderation, external recipients, and group sizes. See [Check Recipients Before Sending](check-recipients-before-sending.md) for the full guide.

You can also combine this with dry-run for a complete pre-send review:

```
tool: send-email
params:
  to: "sarah@company.com"
  subject: "Project Update"
  body: "Hi Sarah..."
  dryRun: true
  checkRecipients: true
```

Without `dryRun`, `checkRecipients: true` refuses to send when the tips show an out-of-office reply, a full mailbox, a delivery restriction, an external recipient, a group with external members or a recipient that couldn't be checked. The error lists what was flagged; nothing is sent. Once you've seen the warnings, repeat the call with `acknowledgeWarnings: true` to send anyway. Personal Outlook.com accounts return no tips, and no warnings is not proof the email will be delivered. See [When send-email Refuses to Send](check-recipients-before-sending.md#when-send-email-refuses-to-send).

## Preview Before Sending (Dry Run)

Always preview first to check the email looks right:

> "Draft an email to sarah@company.com about the project update — don't send it yet"

```
tool: send-email
params:
  to: "sarah@company.com"
  subject: "Project Alpha Update"
  body: "Hi Sarah,\n\nHere's the latest on Project Alpha..."
  dryRun: true
```

The dry run shows exactly what will be sent — recipients, subject, body and its format — without actually sending. Review it, then ask your AI assistant to send.

![Dry-run preview with send confirmation](../../assets/screenshots/send-email-safely-01.png)

## Send an Email

> "Send an email to sarah@company.com about the meeting tomorrow"

```
tool: send-email
params:
  to: "sarah@company.com"
  subject: "Meeting Tomorrow"
  body: "Hi Sarah,\n\nJust confirming our meeting tomorrow at 10am.\n\nCheers"
```

`send-email` is marked as destructive, so clients that honour MCP annotations (such as Claude Code with its default permissions) ask for your confirmation before sending, even without dry run. Whether you're asked depends on your client and its permission settings — see [Confirmation Prompt](#confirmation-prompt) below.

If you cancel the call while the email is still waiting its turn, it isn't sent later (v3.14.6). Once the request is on its way to Microsoft, cancelling can't stop it, and the email may arrive in Sent Items a little later. If you requested a copy, look there before sending again. A missing copy never proves the email wasn't sent.

## Send to Multiple Recipients

Use commas to separate addresses:

```
tool: send-email
params:
  to: "sarah@company.com, james@company.com"
  cc: "manager@company.com"
  subject: "Team Update"
  body: "Hi team,\n\n..."
```

| Field | Purpose |
|-------|---------|
| `to` | Primary recipients |
| `cc` | Carbon copy — visible to all |
| `bcc` | Blind carbon copy — hidden from other recipients |

A stray comma does no harm: `"sarah@company.com, "` is one recipient, and the addresses checked, sent and counted are the same (v3.14.7). A `to` with no address in it is refused, dry runs included. So is a `cc` or `bcc` that holds only commas; a blank one counts as left out.

## Set Email Importance

```
tool: send-email
params:
  to: "team@company.com"
  subject: "Urgent: Server outage"
  body: "..."
  importance: "high"
```

Options: `normal` (default), `high`, `low`.

## Safety Controls

### Confirmation Prompt

`send-email` carries the MCP `destructiveHint` annotation. Annotations are hints: the server sets them, and your MCP client decides what to do with them. Clients that honour them prompt before a destructive tool runs, but a client can also be configured to auto-approve the tool or to run in a mode that skips prompts, and then the email is sent without asking. Keep `send-email` and `draft` on "ask" in your client's permission settings if you want to approve every send.

In Claude Code, `send-email` (and `create-event`) also carry the `anthropic/requiresUserInteraction` flag, so Claude Code asks before every call, dry runs included, even in auto-accept or bypass modes. Other clients ignore this flag. `draft` doesn't carry it, so `draft action=send` follows your normal permission settings.

If you installed the Outlook Assistant plugin, its safety hook (unless its confirmation level is `off`) also asks before `send-email` and `draft action=send`, with a plain-English reason such as "Sends an email to sarah@company.com, subject 'Project Update'. It can't be unsent." Dry-run previews pass without a prompt from the hook. The plugin's `using-outlook-assistant` skill tells your assistant to draft first and send only when you ask. The hook runs in Claude Code, GitHub Copilot and (with limits) Cursor; see [Supported Clients and Their Limits](../getting-started/supported-clients.md) and the [plugin README](../../../plugins/outlook-assistant/README.md#skill-and-safety-hook).

On the server side, `send-email` offers `dryRun` previews and enforces the session rate limit and the recipient allowlist below, whatever your client does.

### Read-Only Mode

To rule out sending altogether, set:

```
OUTLOOK_READ_ONLY=true
```

The server then refuses every call that would change something, including `send-email`, every `draft` action and `dryRun` previews, before anything reaches Microsoft. Reads still work. Remove it and restart the server to send again.

### Rate Limiting

Set a per-session send limit to prevent runaway sends:

```
OUTLOOK_MAX_EMAILS_PER_SESSION=10
```

Add this to your MCP server environment variables. Once the limit is reached, further sends are refused with a "Rate limit reached" error until the server restarts. Sending a draft (`draft action=send`) counts towards the same limit. The value is also the default cap for `draft` create/update/reply/reply-all/forward, `manage-rules` changes and `create-event`, each counted separately (dry runs don't count). A `manage-event` update counts once towards `create-event` if it adds attendees or may send previously unsent invitations. Cancellations, declines and deletes are exempt. Only a call that sent or changed something, or may have, counts: a clear refusal or a sign-in failure doesn't count. A timeout (including 408) or a server error (5xx) counts even if an automatic retry gets a 4xx. Set `OUTLOOK_MAX_<TOOL>_PER_SESSION` (for example `OUTLOOK_MAX_SEND_EMAIL_PER_SESSION`) to override one tool.

> **`0` means blocked, not unlimited.** Leave the setting unset for no limit. Since v3.14.1, `0` and invalid values block only the actions that count towards that limit. Dry runs, deleting drafts and listing rules never count. Before v3.14.1, `0` meant no limit. To let the AI write drafts but never send, set `OUTLOOK_MAX_SEND_EMAIL_PER_SESSION=0` and `OUTLOOK_MAX_DRAFT_PER_SESSION=20`. `auth action=about` lists each tool's limit, and the server tells the AI which actions are blocked.

### Recipient Allowlist

Restrict who your AI assistant can send to:

```
OUTLOOK_ALLOWED_RECIPIENTS=company.com,partner.org
```

With this set, emails can only be sent to addresses ending in `@company.com` or `@partner.org`. Sends to any other domain are blocked. An entry with an `@` (for example `boss@partner.org`) allows that one address.

Each recipient must be a single plain address. While the allowlist is set, a string such as `someone@other.org;alice@company.com` or `Alice <alice@company.com>` is refused, even though it ends with an allowed domain: separate addresses with commas and leave out display names.

The allowlist applies to:

- `send-email`: `to`, `cc` and `bcc`
- `draft`: create, update and forward; reply and reply-all (the people you add, and the recipients Graph fills in; the server tries to delete a reply draft that fails the check and reports the outcome); and the draft's current recipients when you send it
- `manage-rules`: `forwardTo` and `redirectTo`, and the recipients a rule already has when a call [turns it on or changes what it matches](../organise/create-inbox-rules.md#forwarding-a-rule-already-has)
- `create-event`: every attendee, rooms included
- `manage-event` action=`update`: the whole attendee list you set

It does **not** apply to cancellation messages (`manage-event` cancel, or deleting a meeting you organised), decline responses (`manage-event` decline), updates sent to attendees already on an event when you change other fields, or automatic replies set with `mailbox-settings`, including replies to external senders. A refused call changes nothing, and a `dryRun` reports the same refusal.

![Safety configuration with allowed recipients and rate limiting](../../assets/screenshots/send-email-safely-02.png)

### Save to Sent Items

By default, sent emails appear in your Sent Items folder. To suppress:

```
tool: send-email
params:
  to: "..."
  subject: "..."
  body: "..."
  saveToSentItems: false
```

With this setting, a send can succeed without leaving any copy in Sent Items. If the connection drops, the request times out or Graph returns a server error, tell the user that sending again could deliver two copies. Let them decide whether to send again.

## Parameter Reference

| Parameter | What it does | Default |
|-----------|-------------|---------|
| `to` | Recipient addresses (comma-separated) | **(required)** |
| `subject` | Email subject line | **(required)** |
| `body` | Email body (plain text or HTML) | **(required)** |
| `bodyFormat` | `text` or `html`: see [Plain Text or HTML](#plain-text-or-html) | guessed from `body` |
| `cc` | CC addresses (comma-separated) | — |
| `bcc` | BCC addresses (comma-separated) | — |
| `importance` | `normal`, `high`, or `low` | `normal` |
| `dryRun` | Preview without sending | `false` |
| `checkRecipients` | Check recipients for issues before sending; flagged sends are refused | `false` |
| `acknowledgeWarnings` | Send anyway after `checkRecipients` flagged recipients (use only once you've seen the warnings) | `false` |
| `saveToSentItems` | Save to Sent Items folder | `true` |
| `sharedMailbox` | Send as this shared mailbox (needs `OUTLOOK_SHARED_MAILBOX=send`, see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md#send-and-draft-as-a-shared-mailbox)) | your own mailbox |

## Plain Text or HTML

`bodyFormat` says how `body` is sent:

- `text`: shown exactly as written, line breaks included. Any tags are visible.
- `html`: tags are rendered. A new line in the body isn't a line break; use `<br>` or `<p>`.

Leave it out and the format is guessed: HTML tags such as `<p>`, `<br>`, `<b>`, `<u>` or `<a href="…">` mean HTML, and anything else is plain text. Comparisons (`if a<b then`), addresses (`<name@example.com>`), code types (`List<String>`) and placeholders (`<your name>`) count as text. A tag that needs an end tag and has none, such as a lone `<b>`, also counts as text. The dry run and the result show the format and say when it was guessed.

Set `bodyFormat` when a guess could go wrong, for example when you write about HTML in plain text. It works the same on `draft` (its `comment` included), `create-event` and `manage-event` update. Markdown isn't converted.

## Draft Before Sending

For important emails, consider saving as a draft first — then review in Outlook before sending:

```
tool: draft
params:
  action: "create"
  to: "sarah@company.com"
  subject: "Project Update"
  body: "Hi Sarah..."
```

Then send when ready: `draft(action: "send", id: "draft-id")`. See [Create and Manage Email Drafts](create-draft-emails.md) for the full guide.

## Tips

- Use `checkRecipients: true` with `dryRun: true` for a complete pre-send review
- For emails that need careful review, use the `draft` tool instead — it saves a real draft in Outlook
- Always use `dryRun: true` for important emails to review before sending
- Set `OUTLOOK_MAX_EMAILS_PER_SESSION` to prevent accidental bulk sends (`0` blocks sending entirely; unset means no limit)
- Use `OUTLOOK_ALLOWED_RECIPIENTS` in shared or automated environments
- HTML is supported in the body: pass `bodyFormat: "html"` for formatted emails

## Related

- [Create and Manage Email Drafts](create-draft-emails.md) — save drafts for review before sending
- [Check Recipients Before Sending](check-recipients-before-sending.md) — full mail tips guide
- [Find Emails](find-emails.md) — search for emails to reply to
- [Read Email Threads](read-email-threads.md) — read a thread before replying
- [Batch Operations](../advanced/batch-operations.md) — bulk email operations
- [Tools Reference — send-email](../../quickrefs/tools-reference.md#email-8-tools)
