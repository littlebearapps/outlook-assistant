---
title: "How to Manage Your Contacts"
description: "Create, view, update, and delete contact records in your Outlook contacts book."
tags: [outlook-assistant, contacts, how-to]
---

# How to Manage Your Contacts

Add, view, update, and delete entries in your Outlook personal contacts book.

## View a Contact's Full Details

```
tool: manage-contact
params:
  action: "get"
  id: "contact-id..."
```

The result has every field that is filled in: all the names, addresses, phone numbers of each kind, categories, dates and notes. Empty fields are left out. Notes are shown exactly as stored, up to 40,000 characters. Longer ones are cut and the result says how many characters are missing; open the contact in Outlook to see the rest.

`list` and `search` show notes only with `outputVerbosity: "full"`. There, and in the results of `create` and `update`, you see the first 200 characters, on one line, and a note when that isn't all of them.

To add to someone's notes, read them with `get` first: `update` replaces the notes whole, so the new `notes` must include the old ones.

## Create a New Contact

> "Add a contact for Jane Smith at jane@company.com"

```
tool: manage-contact
params:
  action: "create"
  displayName: "Jane Smith"
  email: "jane@company.com"
```

With additional details:

```
tool: manage-contact
params:
  action: "create"
  displayName: "Jane Smith"
  email: "jane@company.com"
  mobilePhone: "+61 400 000 000"
  companyName: "Acme Corp"
  jobTitle: "Product Manager"
  notes: "Met at the Melbourne conference"
```

On create, the server trims whitespace from both ends of each name. If you omit both `firstName` and `lastName`, it splits a multi-word `displayName` on runs of whitespace. The first word becomes the given name and the remaining words form the surname, joined with single spaces. For example, `Ann  van Lee` keeps both spaces in the display name and gives the surname `van Lee`. A single word stays a display name only.

Supply a non-blank name or email address. Blank addresses are skipped. Without a name, the first non-blank address becomes the display name.

## Update an Existing Contact

> "Update Jane's email to jane.smith@newcompany.com"

```
tool: manage-contact
params:
  action: "update"
  id: "contact-id..."
  email: "jane.smith@newcompany.com"
```

Only the fields you specify are updated — existing fields are preserved, apart from the display name (see [Change a name](#change-a-name)). If Jane has several email addresses, `email` replaces the first one and keeps the others, with their names and in the same order. The result says which address was replaced and which were kept. If the new address is already on the contact, it moves to first place and none is removed. The current addresses are read first; if they can't be read, or the contact is changed somewhere else at the same moment, nothing is changed.

If an update fails with a timeout or a server error, the contact may have been changed all the same, and the error says so. Look at it with `action: "get"` before you repeat the update.

`emails` replaces every address the contact has, along with the names stored with them, so include the ones to keep:

```
tool: manage-contact
params:
  action: "update"
  id: "contact-id..."
  emails: ["jane.smith@newcompany.com", "jane@home.example"]
```

If you pass both, the list is replaced and `email` goes first in it. Blank entries are skipped. An update with only blank entries in `emails` and no non-blank `email` is refused before sign-in.

To clear `firstName`, `lastName`, `mobilePhone`, `companyName`, `jobTitle` or `notes`, pass `""`; to remove every email address, pass `emails: []` (a blank `email` on its own is refused). `null` counts as left out, so it clears nothing.

### Change a name

The display name and the first and last name are stored separately. `displayName` on its own changes only the display name, and the result says when the first or last name no longer matches it. To rename someone fully, pass all three:

```
tool: manage-contact
params:
  action: "update"
  id: "contact-id..."
  displayName: "Dr Jane Doe"
  firstName: "Jane"
  lastName: "Doe"
```

When `firstName` or `lastName` changes without `displayName`, Outlook itself rebuilds the display name from the first and last name, so "Dr Jane Smith" becomes "Jane Doe". The result shows the display name as it is now. To keep a different one, pass it as `displayName` in the same call.

There are two exceptions where the display name is kept as it was: when only `companyName` changes, and when you clear a first or last name and the contact doesn't have the other one. Outlook would replace the name or leave it blank, so it is read first and sent back (`_meta.updatedFields` lists it); if it can't be read, or the contact is changed somewhere else at the same moment, nothing is changed. Clearing both `firstName` and `lastName` without a `displayName` does leave it blank.

## Delete a Contact

```
tool: manage-contact
params:
  action: "delete"
  id: "contact-id..."
```

Check the ID first. The server refuses `delete` with a `displayName` or other contact details, even in a preview.

A deleted contact doesn't go to **Deleted Items**, and Microsoft Graph doesn't document a way to restore it (Outlook's **Recover deleted items** may work for a limited time, but don't rely on it), so treat it as permanent. Add `dryRun: true` to check which contact an ID belongs to first. Nothing is deleted; the preview starts:

```
DRY RUN — nothing was changed.

Deletes contact 'John Smith' (john@example.com; Acme Corp).
```

## Parameter Reference

| Parameter | What it does | Used with |
|-----------|-------------|-----------|
| `action` | `list`, `list-folders`, `search`, `get`, `create`, `update`, `delete` | All |
| `id` | Contact ID | `get`, `update`, `delete` |
| `displayName` | Full name. On `update`, leaves `firstName` and `lastName` as they are | `create`, `update` |
| `firstName`, `lastName` | Given name and surname. Without `displayName`, `create` combines them to make it, and on `update` Outlook rebuilds it from them (it is kept when the only one is cleared) | `create`, `update` |
| `email` | Primary email address. On `update`, replaces only the first address and keeps the others | `create`, `update` |
| `emails` | Several email addresses. The first non-blank address is primary unless you supply `email`. On `update`, replaces every address the contact has | `create`, `update` |
| `mobilePhone` | Mobile phone number | `create`, `update` |
| `companyName` | Company name | `create`, `update` |
| `jobTitle` | Job title | `create`, `update` |
| `notes` | Personal notes. On `update`, replaces all the notes stored | `create`, `update` |
| `query` | Search text | `search` |
| `count` | Number of results, a whole number from 1 (default 50, up to 100, for `list`; default 25, up to 50, for `search`). A higher number is cut to the maximum and the result says so | `list`, `search` |
| `skip` | Paging offset, a whole number from 0; use the value the previous page suggests | `list` |
| `folder` | Contact folder ID from `list-folders` (default: the Contacts folder) | `list` |
| `folderName` | Contact folder name, matched exactly in any letter case; use this or `folder`, not both | `list` |
| `outputVerbosity` | `minimal` (name, email addresses and ID), `standard` (default: adds phone numbers, job title and company) or `full` (adds every other field, with notes up to 200 characters) | `list`, `search` |
| `dryRun` | Preview which contact would be deleted, without deleting it | `delete` |

## Tips

- Creating a contact needs at least one of `displayName`, `firstName`/`lastName`, `email` or `emails`
- Use `search-people` for broader searches (directory + recent contacts) — see [Find Contacts and People](find-contacts-and-people.md)
- Contacts sync across Outlook desktop, web, and mobile

## Related

- [Find Contacts and People](find-contacts-and-people.md) — search for people across all sources
- [Tools Reference — manage-contact](../../quickrefs/tools-reference.md#contacts-2-tools)
