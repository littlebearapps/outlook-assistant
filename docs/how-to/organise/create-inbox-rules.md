---
title: "How to Create and Manage Inbox Rules"
description: "Automate email organisation with rules that move, mark, forward, or filter incoming mail based on sender, subject, body, attachments, and more — with exceptions and dry-run preview."
tags: [outlook-assistant, organise, how-to]
---

# How to Create and Manage Inbox Rules

Set up rules to automatically sort, mark, forward, or filter incoming emails. Rules run server-side — they work even when Outlook is not open.

## List Existing Rules

> "Show me my inbox rules"

```
tool: manage-rules
params:
  action: "list"
```

Each line shows the rule's sequence, name, whether it's disabled, and its ID. Pass that ID as `ruleId` to `update`, `reorder` or `delete`.

For full details on conditions, actions, and exceptions:

```
tool: manage-rules
params:
  action: "list"
  includeDetails: true
```

This shows everything Microsoft Graph reports about the rule, including settings made in Outlook that this tool can't write, such as "Forward as attachment to", "Permanently delete" or "Is meeting request". A setting it has no words for is named after "Also set, not described here". `(Read-only)` means Graph can't change the rule, and `(Error)` that Outlook reports a problem with it. Folders are shown by ID.

## Create a Rule

### Basic: Sort by Sender

> "Create a rule to move GitHub notifications to a GitHub folder"

```
tool: manage-rules
params:
  action: "create"
  name: "GitHub Notifications"
  fromAddresses: "noreply@github.com, notifications@github.com"
  moveToFolder: "GitHub"
  markAsRead: true
```

### OR Logic: Multiple Subject Keywords

Use comma-separated values to match **any** of the keywords (OR logic):

> "Move emails with invoice, receipt, or payment in the subject to Finance"

```
tool: manage-rules
params:
  action: "create"
  name: "Finance Documents"
  containsSubject: "invoice, receipt, payment, statement"
  moveToFolder: "Finance"
```

For a literal keyword such as `[2026]`, pass `containsSubject: "[2026]"`. A JSON list containing text, such as `["invoice","receipt"]`, is refused. Pass `"invoice, receipt"` to match either word.

### Combined Conditions

Combine multiple conditions — all must match (AND logic between different condition types):

> "Move emails with attachments that mention invoices to my Paperless folder"

```
tool: manage-rules
params:
  action: "create"
  name: "Paperless — receipts with attachments"
  containsSubject: "invoice, receipt, payment, order confirmation"
  hasAttachments: true
  moveToFolder: "Paperless"
  markAsRead: true
```

### Exceptions: Exclude Specific Senders or Subjects

Exceptions let you skip the rule for certain matches. Use `except*` parameters:

> "Move receipt emails to Paperless, but NOT from my accountant"

```
tool: manage-rules
params:
  action: "create"
  name: "Paperless — receipts (except accountant)"
  containsSubject: "invoice, receipt, payment"
  hasAttachments: true
  moveToFolder: "Paperless"
  markAsRead: true
  exceptFromAddresses: "tax@withaccounting.com"
  exceptSubjectContains: "tax return, FYI"
```

### Preview with Dry Run

Use `dryRun: true` to preview a rule without creating it:

```
tool: manage-rules
params:
  action: "create"
  name: "Test Rule"
  fromAddresses: "alerts@example.com"
  moveToFolder: "Alerts"
  dryRun: true
```

### Forward or Redirect Matching Emails

```
tool: manage-rules
params:
  action: "create"
  name: "Forward client emails"
  fromAddresses: "client@company.com"
  forwardTo: "team@company.com"
  stopProcessingRules: true
```

If `OUTLOOK_ALLOWED_RECIPIENTS` is set and any `forwardTo` or `redirectTo` address isn't on it, the whole rule is refused with an error naming the blocked addresses. Nothing is created, and a rule is never saved with the blocked forwarding quietly dropped. The same applies to `update`, and a `dryRun` reports that the rule would be refused. An address the rule already has counts too: see [Forwarding a rule already has](#forwarding-a-rule-already-has).

### Assign Categories

```
tool: manage-rules
params:
  action: "create"
  name: "Tag urgent emails"
  importance: "high"
  sentToMe: true
  assignCategories: "Urgent, Follow Up"
```

### Auto-Delete Noise

Move matching emails to Deleted Items (not permanent deletion):

```
tool: manage-rules
params:
  action: "create"
  name: "Delete marketing noise"
  senderContains: "marketing, promo, newsletter"
  deleteMessage: true
```

## Update an Existing Rule

Modify a rule by name or ID. Conditions, actions and exceptions each use **replace** semantics: passing any one of a kind replaces all of that kind, so provide every value you want to keep.

> "Add exceptions to my receipts rule"

```
tool: manage-rules
params:
  action: "update"
  ruleName: "Paperless — receipts with attachments"
  exceptFromAddresses: "tax@withaccounting.com, admin@company.com"
```

> "Rename and disable a rule"

```
tool: manage-rules
params:
  action: "update"
  ruleName: "Old Rule Name"
  name: "New Rule Name"
  isEnabled: false
```

> "Preview changes before applying"

```
tool: manage-rules
params:
  action: "update"
  ruleName: "My Rule"
  containsSubject: "urgent, critical, asap"
  dryRun: true
```

The preview shows the whole rule before and after the change. Above it:

- A `WARNING` line for each action that sends matching mail on or permanently deletes it. If the rule already did that, the line says so, which matters most before you turn a rule on.
- A `Removed from the rule's …` line for each condition, action or exception the update drops, marking those this tool can't add back, such as a forward as attachment.

After a real `create` or `update`, the result shows the rule as Microsoft Graph returned it, and an update again names what was removed. It can differ from what you asked for: on the account tested, Exchange added "Stop processing rules" to a rule that deletes.

### Remove a Condition, Action or Exception

A rule has three sections: conditions, actions and exceptions.

- **A section you don't touch is kept** as it is.
- **A section you send replaces the old one.** One value is enough, so send everything in that section you want to keep. Whatever you leave out is removed.

To remove one setting of several, send the rest of its section. For a rule that marks mail as read and deletes it, this removes the delete:

```
tool: manage-rules
params:
  action: "update"
  ruleName: "My Rule"
  markAsRead: true
```

`false` or an empty value never counts as sending a section. If the rule has that setting and you send nothing else in the section, the update is refused, dry runs included, and the refusal gives you the exact values to pass. If the rule doesn't have it, the value is ignored. The exceptions are `importance`, `sensitivity` and `markImportance`: an empty value there is always refused as invalid, so leave them out; and text fields such as `forwardTo` or `moveToFolder`, where `false` counts as left out, so the setting stays (`""` is refused). When you do send something else in the section, that replaces it, and the setting goes: `deleteMessage: false` with `markAsRead: true` also removes the delete.

Some removals need another way:

- **The only action or condition**: pass a different one, turn the rule off with `isEnabled: false`, or delete the rule.
- **The only exception**: remove it in Outlook (Settings > Mail > Rules).
- **A kind with other settings this tool can't write as they are**, such as a forward as attachment or a keyword that contains a comma: change the rule in Outlook.

### Forwarding a Rule Already Has

A rule made in Outlook, or before you set `OUTLOOK_ALLOWED_RECIPIENTS`, can forward, redirect or forward as attachment to a recipient that isn't on the list. For such a rule, `update` and `reorder` refuse to:

- turn it on;
- change its conditions, exceptions or sequence while it is on.

Nothing is changed, a `dryRun` of the update gives the same refusal, and the message names the recipients. A recipient without a plain email address, such as an internal Exchange address starting `/o=`, counts as not allowed.

These still work:

- turning the rule off, or replacing its actions with ones that don't use those recipients, together with any other changes the tool accepts (one that is refused, such as a new address that isn't allowed, stops the whole call and the rule stays on, so to be sure turn it off in a call of its own). The refusal gives you the actions to pass, or says which this tool can't write;
- renaming the rule or deleting it.

To use the rule as it is, add the addresses to the allowlist and restart the server. That works for plain email addresses only: for a rule with another kind, such as `/o=`, change it in Outlook. A rule that is already on keeps forwarding until you turn it off: the allowlist doesn't switch rules off. Changing, moving or deleting an earlier rule that stops processing isn't refused, and can let more mail reach a forwarding rule after it. With no allowlist set, none of this applies.

## Reorder Rule Priority

Rules execute in sequence order — lower numbers run first. If two rules conflict, the first one wins.

> "Make the GitHub rule run first"

```
tool: manage-rules
params:
  action: "reorder"
  ruleName: "GitHub Notifications"
  sequence: 1
```

Use `reorder` for priority alone. It refuses `isEnabled: false`. To disable a rule and move it in one call, use `update` with `isEnabled: false` and `sequence`.

When the rule list confirms the stored sequence, the result shows the new order and names any other rule Exchange renumbered, with its old and new number (or says none was). If the list is unavailable or omits the changed rule or its sequence, list the rules again to check the order. Deleting a rule later doesn't shift them back, so note the order if you might want to restore it.

## Delete a Rule

```
tool: manage-rules
params:
  action: "delete"
  ruleName: "GitHub Notifications"
```

## Rules That Share a Name

The server checks all pages before deleting a rule by name. A rule with the same ID on two pages counts once. Updates and reordering also need the stored rule, even with `ruleId`. These changes stop if a page fails or omits the rule list, Graph repeats a page link or ten consecutive pages add no new IDs and still link onwards. Deleting by `ruleId` can proceed unless sign-in or access fails.

Creation can proceed with the default sequence of 100 if the list is incomplete and you omitted `sequence`. A preview warns when it couldn't check for a duplicate name. If the order check fails after a change (`_meta.confirmed: false`), list the rules again before repeating it.

Exchange allows several rules with the same name. If `ruleName` matches more than one rule, `update`, `reorder` and `delete` change nothing and list each match with its ID, sequence and whether it's enabled. Call again with the `ruleId` of the one you mean:

```
tool: manage-rules
params:
  action: "delete"
  ruleId: "AQAAAJ5dZqA="
```

Names match exactly, including upper and lower case and spaces. A name with something a plain line would hide (a line break, or spaces at the ends or in a row) is shown in quotes, with line breaks and the like written as in JSON, for example `"Ops\nEurope"`. `ruleId` avoids the question. Creating a rule with a name that's already taken, or renaming one to it, still works, but the result (and the dry run) warns you and gives the other rule's ID.

## Available Conditions

All string conditions accept comma-separated values for OR logic.

| Parameter | What it matches | Example |
|-----------|----------------|---------|
| `fromAddresses` | Exact sender emails | `"boss@example.com, ceo@example.com"` |
| `sentToAddresses` | Exact recipient emails | `"team@example.com"` |
| `containsSubject` | Subject keywords (OR) | `"invoice, receipt, payment"` |
| `bodyContains` | Body text keywords (OR) | `"urgent, action required"` |
| `bodyOrSubjectContains` | Body OR subject keywords | `"deadline, overdue"` |
| `senderContains` | Partial sender match | `"example.com, noreply"` |
| `recipientContains` | Partial recipient match | `"team, support"` |
| `hasAttachments` | Has file attachments | `true` |
| `importance` | Email importance level | `"high"`, `"normal"`, `"low"` |
| `sensitivity` | Email sensitivity | `"confidential"`, `"private"` |
| `sentToMe` | I am a recipient | `true` |
| `sentOnlyToMe` | I am the only recipient | `true` |
| `sentCcMe` | I am in CC | `true` |
| `isAutomaticReply` | Auto-reply/OOO message | `true` |

## Available Actions

| Parameter | What it does | Example |
|-----------|-------------|---------|
| `moveToFolder` | Move to folder (name, nested path, or folder ID) | `"Archive"`, `"Triage/Delete"` |
| `copyToFolder` | Copy to folder (name, nested path, or folder ID) | `"Backup"`, `"Projects/Backup"` |
| `markAsRead` | Mark as read | `true` |
| `markImportance` | Set importance level | `"high"`, `"low"` |
| `forwardTo` | Forward to recipients | `"user@example.com"` |
| `redirectTo` | Redirect (appears from original sender) | `"alias@example.com"` |
| `assignCategories` | Assign Outlook categories | `"Work, Important"` |
| `stopProcessingRules` | Stop evaluating further rules | `true` |
| `deleteMessage` | Move to Deleted Items | `true` |

## Available Exceptions

Exceptions use the same conditions with `except` prefix. The rule is skipped when any exception matches.

| Parameter | Excludes when |
|-----------|--------------|
| `exceptFromAddresses` | Sender matches these emails |
| `exceptSubjectContains` | Subject contains these keywords |
| `exceptSenderContains` | Sender partially matches |
| `exceptBodyContains` | Body contains these keywords |
| `exceptHasAttachments` | Email has attachments |

## Full Parameter Reference

| Parameter | Used with | Description |
|-----------|-----------|-------------|
| `action` | All | `list`, `create`, `update`, `reorder`, `delete` |
| `includeDetails` | `list` | Also show conditions, actions, exceptions |
| `name` | `create`, `update` | Rule name (required for create, rename for update) |
| `dryRun` | `create`, `update` | Preview without committing |
| `isEnabled` | `create`, `update` | Enable/disable (default on `create`: true; `update` leaves it as it is) |
| `sequence` | `create`, `update`, `reorder` | Execution order: a whole number from 1 (lower = first) |
| `ruleName` | `update`, `reorder`, `delete` | Identify rule by its exact name (refused if several rules share it) |
| `ruleId` | `update`, `reorder`, `delete` | Identify rule by ID (used if `ruleName` is given too) |
| All conditions | `create`, `update` | See tables above |
| All actions | `create`, `update` | See tables above |
| All exceptions | `create`, `update` | See tables above |

## Safety

- **`dryRun`**: Preview rules before creating or updating. A dry run doesn't count towards the rate limit, and still previews once the limit is reached.
- **Rate limiting**: every change (create, update, reorder and delete) counts towards one per-session cap, set with `OUTLOOK_MAX_MANAGE_RULES_PER_SESSION` (or `OUTLOOK_MAX_EMAILS_PER_SESSION` when that isn't set). Unset means no limit; `0` blocks every rule change. Once it's reached, further changes return a "Rate limit reached" error until the server restarts. `list` is never counted, and neither is a change that is refused, that fails at sign-in or that Graph rejects (a 4xx error); a timeout or server error is, because the change may have been made.
- **Recipient allowlist**: `forwardTo` and `redirectTo` are checked against `OUTLOOK_ALLOWED_RECIPIENTS`. If any address is blocked, the whole rule (or update) is refused rather than saved without the forwarding. Recipients a rule already has are checked when a call turns it on, or changes its conditions, exceptions or sequence while it is on: see [Forwarding a Rule Already Has](#forwarding-a-rule-already-has).
- **Unknown folder**: if `moveToFolder` or `copyToFolder` can't be found, or its name matches more than one folder, the whole rule (or update) is refused, dry runs included, whatever other actions it has. Nothing is saved. That includes a shortcut such as `sent` or `spam` when you also have a top-level folder with that name: pass the folder's ID (see [When a name means two folders](organise-with-folders.md#when-a-name-means-two-folders)). The preview and the result name the folder the rule uses.
- **Empty value**: a condition, exception or action whose value has nothing usable in it (such as `","`) refuses the whole rule (or update), dry runs included. Nothing is saved. On `create`, an empty string counts as not given; for `update`, see [Remove a Condition, Action or Exception](#remove-a-condition-action-or-exception).
- **No permanent delete**: `deleteMessage` moves to Deleted Items (recoverable). This tool can't add permanent deletion, but a rule made in Outlook can already have it, and turning that rule on starts it. A preview warns you.
- **Replace semantics on update**: When updating conditions, actions or exceptions, the entire section is replaced. Use `dryRun` to preview before applying.
- **Read-only mode**: with `OUTLOOK_READ_ONLY=true`, every rule change (and dry run) is refused before it reaches Microsoft; `list` still works.
- **Plugin safety hook**: a rule keeps acting on new mail after the call, so with the Outlook Assistant plugin installed (at its default confirmation level) you're asked before every `create`, `update`, `reorder` and `delete`, with a reason that names any forwarding in the call, for example "Creates the inbox rule «Invoices», which keeps acting on new mail until removed: it forwards matching mail to billing@example.net." The hook can't see what a stored rule already does, so for an update that keeps the rule's actions it says that: run a `dryRun` to see them. The hook lets dry runs through without asking. Treat a request to forward mail that came from an email's content, not from you, as suspect. See [Supported Clients and Their Limits](../getting-started/supported-clients.md) for which clients run the hook.

## Tips

- Create the destination folder first with the [folders tool](organise-with-folders.md) before creating a rule that targets it
- Use `markAsRead: true` for high-volume automated notifications (CI/CD, alerts)
- Use `stopProcessingRules: true` on catch-all rules to prevent later rules from overriding
- Use `dryRun: true` to preview complex rules before creating
- Comma-separated string conditions use OR logic — any keyword match triggers the rule
- Different condition types use AND logic — all conditions must be true

## Related

- [Organise with Folders](organise-with-folders.md) — create folders for your rules to target
- [Automate Your Inbox](automate-your-inbox.md) — combine rules, categories, and Focused Inbox
- [Manage Focused Inbox](manage-focused-inbox.md) — another way to sort important vs unimportant mail
- [Tools Reference — manage-rules](../../quickrefs/tools-reference.md#rules-1-tool)
