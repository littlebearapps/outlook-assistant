---
title: "How to Access Shared Mailboxes"
description: "Read and organise shared mailboxes your account has been granted access to, such as team inboxes or service accounts."
tags: [outlook-assistant, advanced, how-to]
---

# How to Access Shared Mailboxes

Read and organise shared mailboxes like team inboxes, support queues, or service accounts that your Microsoft 365 account has access to.

> **Scope:** shared-mailbox support covers reading and organising (search, read, export, attachments, flags/categories, moves, delta, conversations, folder management), and, as a separate opt-in, [sending and drafting as the shared mailbox](#send-and-draft-as-a-shared-mailbox).

## Turn On Shared-Mailbox Support

Shared-mailbox support is **opt-in** and works with **work/school (Microsoft 365) accounts only**. Without it, sign-in requests the standard scopes and nothing changes for you.

1. Add the setting to the MCP server's environment (for example the `env` block of your `.mcp.json`):
   - `OUTLOOK_SHARED_MAILBOX=read` — read, search, and export shared mailboxes (`Mail.Read.Shared`). Every change to a shared mailbox is refused, see [Read Mode](#read-mode)
   - `OUTLOOK_SHARED_MAILBOX=true` — also organise them: move, flag, categorise, mark read, and manage folders (adds `Mail.ReadWrite.Shared`). `readwrite` and `1` mean the same.
   - `OUTLOOK_SHARED_MAILBOX=send` — also send and draft as them (adds `Mail.Send.Shared`), see [Send and Draft as a Shared Mailbox](#send-and-draft-as-a-shared-mailbox)
2. Restart the server.
3. Re-authenticate so your token carries the new scopes: `auth action=authenticate force=true`. Existing tokens never gain them on their own, because a token refresh only asks for the scopes you were granted at sign-in.
4. Check `auth action=about` — the **Shared mailboxes** row shows whether each shared scope was actually granted.

Use the device-code flow (the default) to sign in. The browser flow (`npm run auth-server`) requests the configured scopes and has no fallback if your account or tenant rejects them. Personal Outlook.com accounts can't be granted these scopes, so leave the setting unset there.

If your organisation blocks user consent, an administrator has to grant consent for the shared scopes. If they won't, unset `OUTLOOK_SHARED_MAILBOX` and you'll sign in with the standard scopes again.

While the setting is off, calls for another mailbox, including `access-shared-mailbox`, give these setup steps before sign-in, token refresh or any Graph request. On tools that also take `email`, except `access-shared-mailbox`, leaving both blank or giving `me` means your own mailbox; `send-email` and `draft` refuse a blank `sharedMailbox` and `me`. The server checks for an invalid address or two different addresses in `sharedMailbox` and `email` before sign-in too.

### Read Mode

With `OUTLOOK_SHARED_MAILBOX=read`, the server itself refuses every change to a shared mailbox: `update-email`, `apply-category`, `folders` create, move and delete (dry runs included), `send-email` and `draft`. It refuses before sign-in and before any request, whatever permissions your token has, so switching from `true` or `send` to `read` takes effect as soon as you restart the server.

Reading, searching, exporting and downloading attachments work as usual, and so does everything in your own mailbox. For your own mailbox leave `sharedMailbox` out: your own address there counts as a shared mailbox.

## Read from a Shared Mailbox

> "Check the support inbox for new emails"

```
tool: access-shared-mailbox
params:
  sharedMailbox: "support@company.com"
```

This returns up to 25 recent emails from the shared mailbox's inbox. Each row shows the received time in `OUTLOOK_DEFAULT_TIMEZONE` (for example `2 Mar 2026, 9:30 am GMT+11:00` in Melbourne) and a one-line preview when available. The original preview is in `_meta.messages[].bodyPreview`. `email` is accepted as an alias for `sharedMailbox`.

## Discover the Folder Tree

> "What folders does the support mailbox have?"

```
tool: access-shared-mailbox
params:
  sharedMailbox: "support@company.com"
  listFolders: true
```

This lists the folders you can reach, with their item counts; add `outputVerbosity: "full"` to see each folder's full path and ID. If Microsoft throttles a branch, follow the wait time after the partial list before retrying. The listing is best-effort: if a branch couldn't be traversed (depth limit, throttling, or a per-folder permission error), the output says so, so check for those warnings before concluding a folder doesn't exist. A folder marked "(use the ID, not the path)" is shown with its ID: pass that as `folderId`, because its path leads to [another folder](../organise/organise-with-folders.md#when-a-name-means-two-folders). For the same folders with counts, use `folders action=list` with `sharedMailbox` and `includeItemCounts: true`.

## Browse a Specific Folder

Pass a well-known name, a custom or localised display name, or a nested path:

```
tool: access-shared-mailbox
params:
  sharedMailbox: "support@company.com"
  folder: "Inbox/Escalated/Priority"
```

Or use an exact folder ID from the listing, which skips name resolution:

```
tool: access-shared-mailbox
params:
  sharedMailbox: "support@company.com"
  folderId: "AAMkAGI2..."
```

Names and nested paths are looked up in the shared mailbox's own folder tree; a `folderId` is used as given, and the result names the folder it led to.

## Control the Number of Results

```
tool: access-shared-mailbox
params:
  sharedMailbox: "team@company.com"
  count: 10
  outputVerbosity: "minimal"
```

Give a positive whole number for `count`. Zero and fractions are refused before sign-in. A request above 50 is capped at 50 with a note. The result is one page, newest first. When there may be more, it ends with "There may be more emails": raise `count`, or use `search-emails` with the same `sharedMailbox` and the `receivedBefore` date it gives (that second is included, so the last email may appear again). In the result's `_meta`, `hasMore` is `true` and `nextReceivedBefore` is that date. It is there only when a date can reach older mail without skipping any: when all the emails read arrived in the same second, or there was only one, follow what the text says.

![Shared mailbox email list with mailbox name in header](../../assets/screenshots/access-shared-mailboxes-01.png)

## Search, Read and Export Shared Mail

For filtering and full message access, pass `sharedMailbox` (alias `email`) to the regular email tools:

```
tool: search-emails
params:
  sharedMailbox: "support@company.com"
  folder: "Inbox/Escalated"
  from: "vendor@example.com"
```

`search-emails` supports `sharedMailbox` in every mode: list and search, `searchAllFolders`, `deltaMode`, `conversationId`, `groupByConversation` and `internetMessageId`.

Message IDs belong to the mailbox they came from. When you open a message you found in a shared mailbox, pass the **same** `sharedMailbox` to:

- `read-email`, including `headersMode` for forensic headers
- `attachments` (list, view, download)
- `export` (every target: `message`, `messages`, `conversation`, `mime`)

Leaving it out makes the tool look the ID up in your own mailbox, which fails with `404 ErrorInvalidMailboxItemId`.

## Organise a Shared Mailbox

With `OUTLOOK_SHARED_MAILBOX=true` or `send`, these accept `sharedMailbox` too:

- `update-email`: mark read or unread, flag, unflag, complete
- `apply-category`: set, add or remove categories. Any name is applied; the result notes names missing from the shared mailbox's master list (Outlook shows them without a colour), and `manage-category` can't add them there because it only manages your own.
- `folders`: all five actions (`list`, `create`, `move`, `stats`, `delete`). Protected folders such as Inbox can't be deleted, just as in your own mailbox.

```
tool: folders
params:
  action: "move"
  sharedMailbox: "support@company.com"
  emailIds: "AAMkAGI2...,AAMkAGI3..."
  targetFolder: "Inbox/Resolved"
```

With `read`, all of these except `folders` list and stats are [refused](#read-mode).

A shared-mailbox write always stays in the shared mailbox. If the token lacks `Mail.ReadWrite.Shared` it fails (usually 403); it never falls back to your own mailbox.

## Send and Draft as a Shared Mailbox

With `OUTLOOK_SHARED_MAILBOX=send`, `send-email` and every `draft` action accept `sharedMailbox` (these two tools take no `email` alias). `send` is the only mode that requests `Mail.Send.Shared`; `read` and `true` refuse these calls before any request, dry runs included, and never fall back to your own mailbox. A `sharedMailbox` that is blank or `me` is refused too.

Set `OUTLOOK_SEND_AS_MAILBOXES` to the mailboxes that may be sent as (comma-separated, case-insensitive). With it set, a call as any other mailbox is refused before sign-in or any request, on every `draft` action and on dry runs; the refusal doesn't list the allowed mailboxes. Addresses are compared as written (case aside), so list the address you pass as `sharedMailbox`: an alias of a listed mailbox is refused. A blank value counts as unset, so any mailbox is allowed; one with no valid address (e.g. `,`, or a domain on its own) refuses every shared mailbox. It has no effect on reading. We recommend setting it whenever `send` is on: without it, any mailbox your account holds "Send As" or "Send on Behalf" on can be used. `auth action=about` shows whether a list is set, how many valid addresses it holds and whether any entry isn't one. The server also warns about that at startup, and when the list is set without `send`.

> "Reply to the supplier from the team address"

```
tool: draft
params:
  action: "reply"
  sharedMailbox: "support@company.com"
  id: "AAMkAGI2..."
  comment: "Thanks, we'll check and get back to you."
```

- `send-email` sends from the shared address and saves the sent copy in the shared mailbox's Sent Items. `saveToSentItems: false` skips that, unless an Exchange admin setting keeps a copy anyway.
- `draft` create, update, send and delete work in the shared mailbox's Drafts; a sent draft goes to the shared mailbox's Sent Items (`draft` has no `saveToSentItems` option). Reply, reply-all and forward take a message ID from the shared mailbox, so pass the same `sharedMailbox` you found it with, and again on the follow-up `update`/`send`.
- `draft action=send` refuses a shared draft whose From isn't the mailbox the call names (for example after the From was changed in Outlook). `draft action=update` with `sharedMailbox` sets the From back to it. A Sender that is neither that mailbox nor you is refused too; you as the Sender is normal with "Send on Behalf". The result's **From** line names both when they differ.
- The recipient allowlist and session limits apply as for your own mailbox. A `dryRun` preview shows the shared address as `From`.
- With `checkRecipients: true`, an empty list flags everyone. Graph may return a primary address for an alias. Each distinct address outside the request accounts for one unmatched recipient. If there are too few, all unmatched recipients get a warning. Review the warnings before repeating `send-email` with `acknowledgeWarnings: true`. `draft` create saves the draft with warnings, but saves nothing if the check itself fails.

Your account also needs permissions on the mailbox in Exchange (Exchange admin center → the shared mailbox → Delegation): **Full Access**, which Microsoft requires for sending through the shared mailbox (drafts live there too), plus one of these two:

| Permission | What recipients see |
|------------|---------------------|
| **Send As** | The shared address as the sender |
| **Send on Behalf** | "You on behalf of" the shared address |

Without these permissions, Graph answers 403 (often `ErrorSendAsDenied`) and nothing is sent; the tool says so and names all three permissions. `auth action=about` shows whether `Mail.Send.Shared` was granted.

A contributor tested this live on a Microsoft 365 tenant with Full Access plus **Send As** when it was added in v3.14.5; later versions haven't been tested there. **Send on Behalf** follows Microsoft's documentation but hasn't been tested live, and neither has either permission without Full Access.

## Required Permissions

Your Azure app registration needs the `Mail.Read.Shared` permission to **read** a shared mailbox, and `Mail.ReadWrite.Shared` to **organise** it (move messages between folders, apply categories, flag, mark read, create/delete folders). `Mail.Send.Shared` is needed only to **send and draft as** it, and requested only with `OUTLOOK_SHARED_MAILBOX=send`:

1. Go to [Azure Portal → App registrations](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade) → your Outlook Assistant app
2. Under **API permissions**, add the Microsoft Graph delegated permissions: `Mail.Read.Shared` (read), `Mail.ReadWrite.Shared` (write) and, for sending, `Mail.Send.Shared`
3. Grant admin consent if required by your organisation
4. Set `OUTLOOK_SHARED_MAILBOX` (see [Turn On Shared-Mailbox Support](#turn-on-shared-mailbox-support)) and **re-authenticate** (`auth action=authenticate force=true`) so the token carries the new scopes — existing tokens won't have them

Your Microsoft account must also have been granted access (Full Access / delegate) to the shared mailbox by your Exchange administrator.

## Parameter Reference

`access-shared-mailbox`:

| Parameter | What it does | Default |
|-----------|-------------|---------|
| `sharedMailbox` | Email address of the shared mailbox (**required**; alias `email`) | — |
| `folder` | Folder to read from: well-known name, display name or nested path | `inbox` |
| `folderId` | Exact folder ID; takes precedence over `folder` | — |
| `listFolders` | List the folder tree instead of messages | `false` |
| `count` | Positive whole number of emails (max 50). With `listFolders`, the server still validates `count` but ignores a valid value. | 25 |
| `outputVerbosity` | `minimal` omits dates and previews. `standard` shows up to 80 preview characters. `full` shows up to 100 and lists message IDs | `standard` |

The shared mailbox address must be a plain email address in printable ASCII (for example `team@contoso.com`). User GUIDs aren't accepted.

## Troubleshooting

| Problem | Cause | Fix |
|---------|-------|-----|
| "Shared-mailbox support is turned off" | `OUTLOOK_SHARED_MAILBOX` isn't set | Follow [Turn On Shared-Mailbox Support](#turn-on-shared-mailbox-support) |
| "Access denied" or 403 error | Missing `Mail.Read.Shared` (read) / `Mail.ReadWrite.Shared` (write) permission, or no delegate access | Add the permission in Azure Portal, check `auth action=about`, then re-authenticate with `force=true` |
| "Shared mailbox … not found, or you can't access it" | Usually no access to the mailbox (a mistyped address normally gives the next message) | Check access with your Exchange admin, and check the address |
| "Microsoft Graph doesn't recognise "…" as a mailbox" (`404 ErrorInvalidUser`) | The `sharedMailbox` address is mistyped, or the mailbox is outside your organisation. Nothing was sent or changed | Correct the address; the recipients and the message, draft or folder ID aren't the problem |
| `Invalid mailbox "…"` | The address isn't a plain printable-ASCII email address | Retype it without spaces, look-alike characters, `#`, `%` or `/` |
| "No emails found in …" | The folder is empty (one that doesn't exist gives "not found" instead) | Use `listFolders: true` to see each folder's item count |
| `404 ErrorInvalidMailboxItemId` or "folder not found" on a read, move, categorise or flag | `sharedMailbox` was omitted, so the call addressed your own mailbox where the shared ID doesn't exist | Pass the same `sharedMailbox` on every call that uses an ID from the shared mailbox |
| "Changing a shared mailbox is turned off" | `OUTLOOK_SHARED_MAILBOX=read`, which allows reading only. Nothing was sent or changed | Keep `read` if that's what you want. To allow changes, set it to `true` (or `send`, which also allows sending), restart, and re-authenticate with `force=true` |
| 403 access denied on a move/categorise/flag with `sharedMailbox` set | Token lacks `Mail.ReadWrite.Shared` or delegate access is missing — the request stays shared-mailbox-scoped and fails; it does not fall back to your own mailbox | Add the scope in Azure, grant delegate access, and re-authenticate with `force=true` |
| "Sending and drafting as a shared mailbox is turned off" | `OUTLOOK_SHARED_MAILBOX` isn't `send` | Set it to `send`, restart, and re-authenticate with `force=true` |
| "… is not allowed: it is not on the OUTLOOK_SEND_AS_MAILBOXES list" | `OUTLOOK_SEND_AS_MAILBOXES` is set and doesn't include that mailbox | Add the address to the list and restart the server, if that mailbox should be used |
| `Draft not sent: it is from …, not …` | The draft's From was changed, or the draft belongs to another sender | Check the draft in Outlook; `draft action=update` with the same `sharedMailbox` sets the From back |
| `Draft not sent: its From is …, which is not an address of the signed-in account` | `sharedMailbox` was left out and the draft in your own Drafts is from another address | Create the draft with `sharedMailbox`, or send it from Outlook |
| 403 or `ErrorSendAsDenied` when sending, drafting or checking recipients as a shared mailbox | No Full Access to the mailbox, no "Send As" or "Send on Behalf" on it, or no `Mail.Send.Shared` in the token | Check `auth action=about`; ask an Exchange admin for Full Access plus one of the two send permissions |

## Tips

- `access-shared-mailbox` itself is read-only, so MCP clients that support annotations can auto-approve it
- Without `sharedMailbox`, `send-email` and `draft` act on your own mailbox, even with `OUTLOOK_SHARED_MAILBOX=send`
- Use `outputVerbosity: "minimal"` for quick checks on high-volume shared inboxes
- Mailbox settings, inbox rules and Focused Inbox always apply to your own mailbox

## Related

- [Find Emails](../email/find-emails.md) — search options that also work with `sharedMailbox`
- [Organise with Folders](../organise/organise-with-folders.md) — folder actions
- [Verify Your Connection](../getting-started/verify-your-connection.md) — check permissions
- [Azure Setup Guide](../../guides/azure-setup.md) — managing app permissions
- [Tools Reference — access-shared-mailbox](../../quickrefs/tools-reference.md#advanced-2-tools)
