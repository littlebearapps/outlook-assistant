---
title: "How to Use Categories to Colour-Code Emails"
description: "Create colour-coded category labels and apply them to emails for visual organisation and filtering."
tags: [outlook-assistant, organise, how-to]
---

# How to Use Categories to Colour-Code Emails

Create named, colour-coded categories and apply them to emails for visual organisation in Outlook.

## List Existing Categories

> "Show me my email categories"

```
tool: manage-category
params:
  action: "list"
```

## Create a New Category

> "Create a red 'Urgent' category"

```
tool: manage-category
params:
  action: "create"
  displayName: "Urgent"
  color: "preset0"
```

## Available Colours

| Preset | Colour |
|--------|--------|
| `preset0` | Red |
| `preset1` | Orange |
| `preset2` | Brown |
| `preset3` | Yellow |
| `preset4` | Green |
| `preset5` | Teal |
| `preset6` | Olive |
| `preset7` | Blue |
| `preset8` | Purple |
| `preset9` | Cranberry |
| `preset10` | Steel |
| `preset11` | Dark Steel |
| `preset12` | Grey |
| `preset13` | Dark Grey |
| `preset14` | Black |
| `preset15`–`preset24` | Dark variants of the above |

## Apply a Category to an Email

The server warns about missing category names only if it could read the category list on every page.

> "Mark that email as Urgent"

```
tool: apply-category
params:
  messageId: "AAMkAGR..."
  categories: ["Urgent"]
```

## Apply Multiple Categories

```
tool: apply-category
params:
  messageId: "AAMkAGR..."
  categories: ["Urgent", "Project Alpha"]
  action: "add"
```

| Action | Behaviour |
|--------|-----------|
| `set` | Replace all categories with these (default) |
| `add` | Add these categories, keep existing ones |
| `remove` | Remove only these categories |

## Apply Categories in Bulk

> "Tag all these emails as Project Alpha"

```
tool: apply-category
params:
  messageIds: ["AAMkAGR1...", "AAMkAGR2...", "AAMkAGR3..."]
  categories: ["Project Alpha"]
  action: "add"
```

## Remove a Category from an Email

```
tool: apply-category
params:
  messageId: "AAMkAGR..."
  categories: ["Urgent"]
  action: "remove"
```

## Rename or Recolour a Category

```
tool: manage-category
params:
  action: "update"
  id: "category-id..."
  displayName: "Very Urgent"
  color: "preset1"
```

`set` is a deprecated alias for `update`.

After an update, the server reads the category back and tells you what Outlook stored. Some accounts ignore a new name or colour (a personal Outlook.com account kept the old name when we tested it):

| The reply starts with | What it means |
|-----------------------|---------------|
| `Category updated!` | Stored. If only the name or only the colour was, a warning says which one wasn't |
| `Category update was not applied.` | Outlook accepted the request but kept the old values. Repeating it won't help: change the category in Outlook, or create a new one |
| `Category update was accepted, but it could not be confirmed.` | Only the check afterwards failed. Look at `action: "list"` before you repeat the update |

## Delete a Category

```
tool: manage-category
params:
  action: "delete"
  id: "category-id..."
```

Check the ID with `list` first. The server refuses `delete` with a `displayName`, even if the name matches.

Deleting a category removes it from your list but doesn't untag emails that already carry it; they keep the label until you remove it with `apply-category` action `remove`.

## Tips

- Categories sync across Outlook desktop, web, and mobile
- Use `action: "add"` to preserve existing categories when adding new ones
- Create a consistent set of categories (e.g. by project, priority, or team) for long-term organisation
- `apply-category` also works on a shared mailbox's messages with `sharedMailbox` set (needs `OUTLOOK_SHARED_MAILBOX=true` or `send`). Any name is applied, but one missing from that mailbox's own list shows without a colour, and `manage-category` only manages yours — see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md)

## Related

- [Manage Focused Inbox](manage-focused-inbox.md) — another organisation method
- [Batch Operations](../advanced/batch-operations.md) — bulk category operations
- [Tools Reference — manage-category](../../quickrefs/tools-reference.md#categories-3-tools)
