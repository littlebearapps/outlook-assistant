---
title: "How to Manage Focused Inbox"
description: "Force specific senders into Focused or Other to control which emails surface by default."
tags: [outlook-assistant, organise, how-to]
---

# How to Manage Focused Inbox

Choose which senders go to your Focused tab and which go to Other.

## View Current Overrides

> "Show me my Focused Inbox settings"

```
tool: manage-focused-inbox
params:
  action: "list"
```

The server reads all pages before changing an override. A failed page, a missing list, a repeated page link or ten consecutive pages with no new IDs and a link onwards leave the list incomplete and stop the change. An empty list still allows a new override.

## Force a Sender to Focused

> "Always show emails from sarah@company.com in Focused"

```
tool: manage-focused-inbox
params:
  action: "set"
  emailAddress: "sarah@company.com"
  classifyAs: "focused"
```

## Force a Sender to Other

> "Move newsletters from marketing@example.com to Other"

```
tool: manage-focused-inbox
params:
  action: "set"
  emailAddress: "marketing@example.com"
  classifyAs: "other"
```

## Add a Display Name

Optionally include the sender's name for reference:

```
tool: manage-focused-inbox
params:
  action: "set"
  emailAddress: "sarah@company.com"
  name: "Sarah Jones"
  classifyAs: "focused"
```

## Remove an Override

> "Stop overriding Focused Inbox for that newsletter"

```
tool: manage-focused-inbox
params:
  action: "delete"
  emailAddress: "marketing@example.com"
```

Pass just the address to `delete`. A sender name or `classifyAs: "other"` stops the deletion.

Spaces before or after the address make no difference. An old override may have been saved with such spaces, so one sender can have two. `delete` removes one at a time and says if another is left: an address typed with the same spaces removes that one, otherwise the one without spaces goes first. If only several saved with different spaces are left, it lists them and asks which one to remove. `set` always saves the address without spaces, and says if an older override is still there.

## Parameter Reference

| Parameter | What it does | Used with |
|-----------|-------------|-----------|
| `action` | `list`, `set`, or `delete` | All |
| `emailAddress` | One plain address for `set` (put the display name in `name`), or the saved address for `delete` | `set`, `delete` |
| `name` | Sender display name (optional; without it, an override you update keeps its name) | `set` |
| `classifyAs` | `focused` or `other` | `set` |

## Tips

- Focused Inbox overrides are meant for work/school Microsoft 365 accounts. On a personal Outlook.com account an override may be saved without changing where mail lands, so `set` tells you what was saved, not where the next email will go
- Overrides apply to future emails from that sender, not retroactively
- Use this alongside inbox rules for comprehensive email sorting

## Related

- [Create Inbox Rules](create-inbox-rules.md) — automated email sorting
- [Use Categories](use-categories.md) — colour-code emails for organisation
- [Tools Reference — manage-focused-inbox](../../quickrefs/tools-reference.md#categories-3-tools)
