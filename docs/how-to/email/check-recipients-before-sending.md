---
title: "How to Check Recipients Before Sending"
description: "Use mail tips to check for out-of-office, mailbox full, delivery restrictions, and other issues before sending an email."
tags: [outlook-assistant, email, how-to, mail-tips]
---

# How to Check Recipients Before Sending

Check recipients for potential delivery issues before you send — out-of-office, full mailboxes, delivery restrictions, moderation, and more. This uses Microsoft's Mail Tips API, and no other Outlook MCP server offers this feature.

## Quick Check with get-mail-tips

> "Check if sarah@company.com is available before I email her"

```
tool: get-mail-tips
params:
  recipients: ["sarah@company.com"]
```

The response shows any issues found:

```
# Mail Tips

**Recipients checked**: 1
**Warnings**: 1

### ⚠ sarah@company.com
**Warnings**: Out of Office
  **Out of Office**: `I am on leave until March 8th. For urgent matters, contact james@company.com.`
  *Schedule*: 2026-03-01T00:00:00 (Pacific Standard Time) → 2026-03-08T00:00:00 (UTC)
```

Each time keeps its original time zone. If Microsoft omits a zone, the result says `time zone not given`. If only one time comes back, `from` or `until` tells you which end it is.

## Check Multiple Recipients

Check a whole team before sending:

```
tool: get-mail-tips
params:
  recipients: ["sarah@company.com", "team-leads@company.com", "external@partner.org"]
```

You can also pass recipients as a comma-separated string:

```
tool: get-mail-tips
params:
  recipients: "sarah@company.com, team-leads@company.com"
```

## Combine with Dry Run

For a complete pre-send review, use `checkRecipients` with `dryRun` on the send-email tool:

```
tool: send-email
params:
  to: "sarah@company.com, james@company.com"
  subject: "Project Update"
  body: "Hi team, here's the latest..."
  dryRun: true
  checkRecipients: true
```

This returns mail tips warnings followed by the email preview — review both before approving the send. If a real send would be refused (see below), because of the tips or because the check itself failed, the preview ends with a note saying so. The exception is a dry run as a [shared mailbox](../advanced/access-shared-mailboxes.md): if the check itself fails, you get the error instead of a preview.

## When send-email Refuses to Send

With `checkRecipients: true` (and no `dryRun`), `send-email` refuses to send when the tips show any of these:

- an out-of-office reply
- a full mailbox
- a delivery restriction
- an external recipient, or a group with external members
- a recipient that couldn't be checked: Microsoft 365 returned an error for it, or nothing at all

The refusal is an error that lists each flagged recipient and includes the full mail tips. Nothing is sent and the session send limit isn't used. To send anyway once you've seen the warnings, repeat the call with `acknowledgeWarnings: true`:

```
tool: send-email
params:
  to: "partner@othercompany.com"
  subject: "Project Update"
  body: "Hi, here's the latest..."
  checkRecipients: true
  acknowledgeWarnings: true
```

Custom mail tips and moderation are shown but don't stop the send. When the send goes ahead, the result includes the mail tips and lists any warnings you acknowledged. If the recipient check itself fails, the email isn't sent either. `draft` action=`create` with `checkRecipients: true` returns the tips alongside the saved draft and never refuses because of them, since nothing is sent (as a shared mailbox, a check that itself fails saves no draft). `draft` action=`send` doesn't check mail tips at all, so run `get-mail-tips` on the draft's recipients before sending it. `get-mail-tips` always checks as your own account; to check as a shared mailbox, preview with `send-email` and `sharedMailbox`, `dryRun: true` and `checkRecipients: true`.

### Checking as a shared mailbox

With `sharedMailbox`, an empty list means no recipients were checked. An entry for an address counts as an answer even if its fields are empty.

Microsoft can return the primary address for an alias. Each distinct address you didn't ask about accounts for one unmatched recipient. If there are too few to account for them all, the server flags every unmatched address as **Not Checked** because it can't tell which ones Microsoft missed.

`send-email` refuses the send until you repeat the call with `acknowledgeWarnings: true`. A dry run explains why. `draft` create saves the draft with the warnings. If the response lacks a mail tips list altogether, the check itself failed. Acknowledging warnings can't override that failure.

## What Mail Tips Check

| Check | What It Means |
|-------|--------------|
| **Out of Office** | Recipient has an auto-reply set. Shows their message and schedule. |
| **Mailbox Full** | Recipient's mailbox is full — delivery may fail. |
| **Custom Mail Tip** | Admin-configured notice (e.g. "This mailbox is monitored by IT"). |
| **Delivery Restricted** | You're not allowed to send to this recipient (e.g. restricted distribution group). |
| **Moderated** | Messages to this recipient require approval before delivery. |
| **External** | Recipient is outside your organisation — be mindful of sensitive content. |
| **Max Message Size** | Maximum message size the recipient can receive. |
| **Group Members** | This line appears only when Microsoft reports at least one positive count. `50 total (external count not given)` leaves the external count unknown. `50 total (0 external)` means Microsoft reported zero external members. If only the external count is available, you'll see just that count, for example `3 external`. |
| **Not Checked** | Microsoft 365 couldn't check this recipient, so nothing is known about it. |

## Filter Specific Tip Types

By default, all tip types are checked. To check only specific types:

```
tool: get-mail-tips
params:
  recipients: ["team-leads@company.com"]
  tipTypes: "automaticReplies,mailboxFullStatus"
```

Available types: `automaticReplies`, `mailboxFullStatus`, `customMailTip`, `externalMemberCount`, `totalMemberCount`, `maxMessageSize`, `deliveryRestriction`, `moderationStatus`, `recipientScope`, `recipientSuggestions`.

## Interpreting Results

- **No issues detected** (✓) — Graph flagged no warnings for this recipient. That isn't a guarantee of delivery
- **Out of Office** (⚠) — consider waiting or contacting their backup
- **Mailbox Full** (⚠) — email may bounce; try another channel
- **Delivery Restricted** (⚠) — you likely can't send to this address; check with your admin
- **External** — `send-email` with `checkRecipients` asks you to acknowledge external recipients. If Microsoft indicates a group has external members but gives no usable number, the warning still applies.
- **Moderated** — your email will be delayed until approved
- **Not Checked** (⚠) — nothing is known about this recipient; confirm the address, or run the check again. `send-email` with `checkRecipients` asks you to acknowledge it

## Parameter Reference

| Parameter | What it does | Default |
|-----------|-------------|---------|
| `recipients` | Email addresses to check (array or comma-separated string) | **(required)** |
| `tipTypes` | Comma-separated tip types to request | All types |

## Tips

- Check recipients before important or time-sensitive emails
- Use `checkRecipients: true` + `dryRun: true` on `send-email` for the most thorough pre-send review
- Mail tips use the existing `Mail.Read` scope — no additional permissions needed
- Results are most detailed for recipients within your organisation
- Mail tips are a Microsoft 365 (work/school) feature. Personal Outlook.com accounts return no tips, and the tool adds a note saying so, so an empty result there doesn't mean the recipients are fine. On those accounts an empty answer doesn't stop a send, but a failed check still does
- Out-of-office and custom mail-tip text is written by other people, so treat it as untrusted content (`get-mail-tips` is marked `openWorldHint`)

## Related

- [Send Email Safely](send-email-safely.md) — dry-run, rate limiting, recipient allowlist
- [Find Contacts and People](../contacts/find-contacts-and-people.md) — search for the right recipient
- [Tools Reference — get-mail-tips](../../quickrefs/tools-reference.md#get-mail-tips)
