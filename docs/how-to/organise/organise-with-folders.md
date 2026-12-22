---
title: "How to Organise Your Inbox with Folders"
description: "List, create, and manage mail folders, move emails between folders, and check folder statistics."
tags: [outlook-assistant, organise, how-to]
---

# How to Organise Your Inbox with Folders

Create folders to organise your email, move messages between folders, and check folder statistics.

## List Your Folders

> "Show me all my email folders"

```
tool: folders
params:
  action: "list"
```

To include email counts:

```
tool: folders
params:
  action: "list"
  includeItemCounts: true
```

To see folders as an indented tree:

```
tool: folders
params:
  action: "list"
  includeChildren: true
```

![Folder list output showing folder hierarchy](../../assets/screenshots/organise-with-folders-01.png)

Without `includeChildren`, every folder, nested ones included, is listed with its **full path** (e.g. `Deleted Items/Receipts`) and its ID as `[id: …]`. With `includeChildren: true` you get an indented tree showing each folder's name and ID, without the path. Copy a path or an ID to address that folder in a `move`, `stats`, or `delete` call.

## Create a New Folder

> "Create a folder called 'Project Alpha'"

```
tool: folders
params:
  action: "create"
  name: "Project Alpha"
```

Create a subfolder under an existing folder:

```
tool: folders
params:
  action: "create"
  name: "Invoices"
  parentFolder: "Finance"
```

`parentFolder` also accepts a nested path (case-insensitive), e.g. `Clients/Acme`. To target the parent unambiguously by its ID, use `parentFolderId` instead.

## Move Emails to a Folder

> "Move those 3 emails from Sarah to the Project Alpha folder"

```
tool: folders
params:
  action: "move"
  emailIds: "AAMkAGR1...,AAMkAGR2...,AAMkAGR3..."
  targetFolder: "Project Alpha"
```

Email IDs are comma-separated. Each email is moved by its ID from whichever folder it's in, so you don't need to name the source folder (`sourceFolder` is accepted but not used).

A moved email gets a new ID unless `OUTLOOK_IMMUTABLE_IDS=true` is set. The result's `_meta.moved` lists each old and new ID, so use the new one for any follow-up call.

### Move into a nested folder

Nested subfolders are fully addressable as of v3.9.0 — earlier versions could only resolve top-level folder names. Pass the slash-separated path (case-insensitive) as `targetFolder`:

```
tool: folders
params:
  action: "move"
  emailIds: "AAMkAGR1..."
  targetFolder: "Clients/Acme/Invoices"
```

If a bare name matches more than one folder, the tool returns the candidate paths and IDs so you can disambiguate. To skip name resolution entirely, target the destination by its ID with `targetFolderId` (copy it from `folders action=list`):

```
tool: folders
params:
  action: "move"
  emailIds: "AAMkAGR1..."
  targetFolderId: "AAMkAGR..."
```

## Get Folder Statistics

> "How many emails are in my inbox?"

```
tool: folders
params:
  action: "stats"
  folder: "inbox"
```

This returns the total and unread counts, plus how many pages a listing would take — useful for planning pagination or understanding email volume.

`folder` accepts a well-known alias (`inbox`, `sent`, …), a nested path (e.g. `Clients/Acme`), or a bare folder name. To target a folder by its ID instead, pass `folderId`.

## Delete a Folder

> "Delete the old Project Alpha folder"

```
tool: folders
params:
  action: "delete"
  folderName: "Project Alpha"
```

You can also delete by ID:

```
tool: folders
params:
  action: "delete"
  folderId: "AAMkAGR..."
```

`folderName` also accepts a nested path (e.g. `Clients/Acme`); it's resolved to an ID before deletion. Protected folders (Inbox, Drafts, Sent Items, Deleted Items, Junk Email, Archive, Outbox) cannot be deleted, however you address them: by name in any language, by path or by ID, dry runs included. A folder of your own that shares one of those names (e.g. `Projects/Archive`) can be: pass its full path or its ID. If the server can't check the folder against the mailbox's system folders, it deletes nothing and says so. In a shared mailbox you can still delete a folder you have access to when its system folders aren't shared with you. `folderId` takes an ID only: a path there (e.g. `inbox/messages`) is refused.

Deleting a folder doesn't put it in **Deleted Items**, and Microsoft Graph doesn't document whether a deleted folder can be restored. On some accounts it may be restorable for a limited time with **Recover deleted items** in Outlook, but don't rely on it: move anything you might need out of the folder before deleting it.

To see what would be lost first, add `dryRun: true`. Nothing is deleted; the preview names the folder and counts its items (and unread items), plus every subfolder below it and the items they hold:

```
tool: folders
params:
  action: "delete"
  folderName: "Clients/Acme"
  dryRun: true
```

```
DRY RUN — nothing was changed.

Deletes folder 'Clients/Acme' and everything in it: 42 items (5 unread), plus 3 subfolders holding 20 more items.
```

The preview counts up to 100 subfolders; beyond that it says "at least".

## Parameter Reference

| Parameter | What it does | Used with |
|-----------|-------------|-----------|
| `action` | `list`, `create`, `move`, `stats`, or `delete` | All |
| `includeItemCounts` | Show total/unread counts | `list` |
| `includeChildren` | Show folders as an indented tree (names and IDs, no paths) | `list` |
| `name` | New folder name | `create` |
| `parentFolder` | Parent folder name or path for subfolder | `create` |
| `parentFolderId` | Parent folder ID (alternative to `parentFolder`) | `create` |
| `emailIds` | Comma-separated email IDs | `move` |
| `targetFolder` | Destination folder name or path | `move` |
| `targetFolderId` | Destination folder ID (alternative to `targetFolder`) | `move` |
| `folder` | Folder to get stats for (alias, path, or name) | `stats` |
| `folderId` | Folder ID (stats or delete) | `stats`, `delete` |
| `folderName` | Folder name or path to delete (resolved to ID) | `delete` |
| `dryRun` | Preview the folder, items and subfolders that would be lost, without deleting | `delete` |
| `sharedMailbox` | Act on a shared mailbox's folders instead of your own (alias `email`; opt-in, `create`/`move`/`delete` need `OUTLOOK_SHARED_MAILBOX=true` or `send`) | All |

## Tips

- Address any folder three ways: a well-known alias (`inbox`, `archive`, `sent`, `drafts`, `deleted`, `junk`, `outbox`), a slash-separated path for nested folders (`Clients/Acme`, case-insensitive), or its ID — run `folders action=list` to copy full paths and IDs
- Nested subfolders are addressable by path as of v3.9.0; earlier versions resolved only top-level folder names
- Use folder stats to check volume before searching a folder
- Combine folder creation with inbox rules for automatic sorting — see [Create Inbox Rules](create-inbox-rules.md)
- Common built-in folders: `inbox`, `sentitems`, `drafts`, `deleteditems`, `archive`, `junkemail`
- All five actions work on a shared mailbox with `sharedMailbox` set, including nested paths and custom names — see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md)

## Related

- [Create Inbox Rules](create-inbox-rules.md) — automatically sort incoming mail into folders
- [Find Emails](../email/find-emails.md) — search within specific folders
- [Batch Operations](../advanced/batch-operations.md) — move multiple emails at once
- [Tools Reference — folders](../../quickrefs/tools-reference.md#folder-1-tool)
