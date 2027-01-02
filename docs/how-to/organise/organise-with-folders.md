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

Folder listings omit hidden folders. Listings and name lookups check for subfolders when Graph omits the child count. If Graph returns a page without a folder list, a lookup by name stops. When this happens in a branch, `folders action=list` and `access-shared-mailbox` with `listFolders: true` keep the other branches and mark the listing as partial. If the top-level list fails, both tools return an error. Retry the listing before relying on it. If a missing list stops a create or delete, nothing changed. Wait a minute and repeat the call.

Without `includeChildren`, every visible folder, nested ones included, is listed with its **full path** (e.g. `Deleted Items/Receipts`) and its ID as `[id: …]`. With `includeChildren: true` you get an indented tree showing each folder's name and ID, without the path. Copy a path or an ID to address that folder in a `move`, `stats`, or `delete` call. A folder marked **(use the ID, not the path)** needs its ID: see [When a name means two folders](#when-a-name-means-two-folders).

## When a Name Means Two Folders

The shortcuts `inbox`, `drafts`, `sent`, `deleted`, `junk`, `spam`, `archive` and `outbox` (and `sentitems`, `sent items`, `deleteditems`, `deleted items`, `junkemail`, `junk email`) always mean Outlook's own folders, whatever language your mailbox is in. Your mailbox can also have a folder of its own with one of those names at the top level. A `Sent` or `Spam` folder is often left behind by an older mail app or a mailbox move.

- **Changes are refused.** `create`, `move` and `delete`, and `moveToFolder`/`copyToFolder` in [inbox rules](create-inbox-rules.md), stop before changing anything, dry runs included. The error lists the folders the name or path could mean, with their IDs. Retry with the ID of the one you want.
- **A shared mailbox may not let you read its folder list.** Then a shortcut can't be checked for a second folder, so a change is refused too, and the error gives the ID of Outlook's own folder to retry with.
- **Reads use Outlook's own folder.** `stats`, searches, listings and exports take the shortcut, and the result names the folder used: `folder: "sent"` shows `Sent Items`, or `Sent Items (system folder)` where the server hasn't looked up the name your mailbox uses. To read your own folder, pass its ID.
- **The list marks them.** `folders action=list` adds "(use the ID, not the path)" to each folder whose path would lead somewhere else, and says why.

```
Folder "Sent/Invoices" is ambiguous — "Sent" is a shortcut for Outlook's own "Sent Items" folder, and this mailbox has another top-level folder with that name. What it could mean:
  - Sent Items/Invoices  (folderId: AAMkAGR1...)
  - Sent/Invoices  (folderId: AAMkAGR2...)
```

The same goes for names a path can't hold: a folder called `Clients/Acme` reads as `Acme` inside `Clients`, and `Acme ` with a space at the end reads as `Acme`. Use their IDs. A change also refuses a path with a part that has no name, such as `Projects//`: leave out the extra slash, or use the folder's ID if its name really has one. If you give the system folder's own name (`Inbox/Clients`), your other top-level folders aren't checked, so a folder literally called `Inbox/Clients` isn't noticed.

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

`parentFolder` also accepts a nested path (case-insensitive), e.g. `Clients/Acme`. To target the parent unambiguously by its ID, use `parentFolderId` instead. Passing `targetFolder` or `targetFolderId` stops creation. Those fields are for moves.

## Move Emails to a Folder

> "Move those 3 emails from Sarah to the Project Alpha folder"

```
tool: folders
params:
  action: "move"
  emailIds: "AAMkAGR1...,AAMkAGR2...,AAMkAGR3..."
  targetFolder: "Project Alpha"
```

Email IDs are comma-separated. Each email is moved by its ID from whichever folder it's in, so you don't need to name the source folder (the result notes that `sourceFolder` was not applied).

A moved email gets a new ID unless `OUTLOOK_IMMUTABLE_IDS=true` is set. Use `newId` in `_meta.moved` for follow-up calls. If it's `null`, the move succeeded but Graph gave no new ID. Find the message with `search-emails` in the target folder. If a move got no clear answer (a timeout, server error or missing result in a batch), look in the target folder before repeating it: the email may already be there. See [Batch Operations](../advanced/batch-operations.md).

### Move into a nested folder

Pass the slash-separated path (case-insensitive) as `targetFolder`:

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

When both dates are available, the range shows local days in `OUTLOOK_DEFAULT_TIMEZONE`. With `outputVerbosity: "full"`, the oldest and newest messages show times too, for example `2 Mar 2026, 9:30 am GMT+11:00`.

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

`folderName` also accepts a nested path (e.g. `Clients/Acme`); it's resolved to an ID before deletion. Protected folders (Inbox, Drafts, Sent Items, Deleted Items, Junk Email, Archive, Outbox) cannot be deleted, however you address them: by name in any language, by path or by ID, dry runs included. A folder of your own that shares one of those names (e.g. `Projects/Archive`) can be: pass its ID, or its full path if it is inside another folder. If the server can't check the folder against the mailbox's system folders, it deletes nothing and says so. In a shared mailbox you can still delete a folder you have access to when its system folders aren't shared with you. `folderId` takes an ID only: a path there (e.g. `inbox/messages`) is refused.

Deleting a folder doesn't put it in **Deleted Items**, and Microsoft Graph doesn't document whether a deleted folder can be restored. On some accounts it may be restorable for a limited time with **Recover deleted items** in Outlook, but don't rely on it: move anything you might need out of the folder before deleting it.

To see what would be lost first, add `dryRun: true`. Nothing is deleted; the preview names the folder and counts its items (and unread items), plus every subfolder below it and the items they hold:

```
tool: folders
params:
  action: "delete"
  folderName: "Clients/Acme"
  dryRun: true
```

The preview starts:

```
DRY RUN — nothing was changed.

Deletes folder 'Clients/Acme' and everything in it: 42 items (5 unread), plus 3 subfolders (1 hidden) holding 20 more items.
```

Deleting a folder also deletes its hidden subfolders. The preview includes them in the total and gives their number in `_meta.hiddenSubfolders` when it finds any.

The preview stops exploring deeper once it has counted 100 subfolders. If there are branches left to check, Graph leaves out a count or it lists fewer subfolders than it counts, the preview sets `_meta.partial: true`. More items or subfolders may be lost than the preview shows.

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
| `outputVerbosity` | `minimal` (counts only), `standard` (default) or `full` (adds IDs and exact times) | `stats` |
| `folderName` | Folder name or path to delete (resolved to ID) | `delete` |
| `dryRun` | Preview the folder, items and subfolders that would be lost, without deleting | `delete` |
| `sharedMailbox` | Act on a shared mailbox's folders instead of your own (alias `email`; opt-in, `create`/`move`/`delete` need `OUTLOOK_SHARED_MAILBOX=true` or `send` and are refused with `read`) | All |

## Tips

- Address any folder three ways: a well-known alias (`inbox`, `archive`, `sent`, `drafts`, `deleted`, `junk`, `outbox`), a slash-separated path for nested folders (`Clients/Acme`, case-insensitive), or its ID — run `folders action=list` to copy full paths and IDs
- Use folder stats to check volume before searching a folder
- Combine folder creation with inbox rules for automatic sorting — see [Create Inbox Rules](create-inbox-rules.md)
- Common built-in folders: `inbox`, `sentitems`, `drafts`, `deleteditems`, `archive`, `junkemail`
- All five actions work on a shared mailbox with `sharedMailbox` set, including nested paths and custom names — see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md)

## Related

- [Create Inbox Rules](create-inbox-rules.md) — automatically sort incoming mail into folders
- [Find Emails](../email/find-emails.md) — search within specific folders
- [Batch Operations](../advanced/batch-operations.md) — move multiple emails at once
- [Tools Reference — folders](../../quickrefs/tools-reference.md#folder-1-tool)
