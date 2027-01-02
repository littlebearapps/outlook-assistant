---
title: "How to Create and Manage Email Drafts"
description: "Save emails as drafts for review, update them, then send when ready. Reply and forward as drafts too."
tags: [outlook-assistant, email, drafts, how-to]
---

# How to Create and Manage Email Drafts

Save emails as drafts in your Outlook Drafts folder, edit them, and send when ready. Useful for composing important emails that need review before sending, or preparing replies you want to revisit later.

## Create a Draft

> "Draft an email to Sarah about the project update — save it, don't send"

```
tool: draft
params:
  action: "create"
  to: "sarah@company.com"
  subject: "Project Alpha Update"
  body: "Hi Sarah,\n\nHere's the latest on Project Alpha..."
```

The draft is saved to your Drafts folder. The response includes the **draft ID** — you'll need this to update, send, or delete it later.

Unlike `send-email`, drafts don't require all fields. You can save a draft with just a subject, just a body, or even empty — fill in the details later.

## Preview Before Saving (Dry Run)

> "Show me what this draft would look like before saving"

```
tool: draft
params:
  action: "create"
  to: "sarah@company.com"
  subject: "Project Alpha Update"
  body: "Hi Sarah..."
  dryRun: true
```

Returns a preview of the draft without saving it to your Drafts folder.

## Update a Draft

> "Update that draft — change the subject and add a CC"

```
tool: draft
params:
  action: "update"
  id: "draft-id-from-create"
  subject: "Project Alpha — Q2 Update"
  cc: "manager@company.com"
  body: "Hi Sarah and team,\n\nUpdated content..."
```

You can update any combination of subject, body, recipients (to/cc/bcc), and importance. Only the fields you include are changed.

- **Recipients**: `to`, `cc` and `bcc` each replace the whole list, so include everyone who should stay. A blank value clears that list, for example `cc: ""`, and the result shows `none (cleared)`. To keep a list as it is, leave it out. Stray commas are ignored, but a value of only commas (`cc: ","`) is refused rather than clearing the list (v3.14.7); the other actions that take recipients refuse it too.
- **Body of an ordinary draft**: a new `body` replaces the whole old one, and the result says so.
- **Body of a reply or forward**: a new `body` replaces your own text and keeps the quoted thread below it. Pass only the new text, not the thread.
- **Nothing to change**: an update without any of these is refused. `sharedMailbox` on its own is fine, because it sets the From.

> **Blank recipients:** some AI clients fill every unused field with an empty string. On `update`, that clears the draft's `to`, `cc` and `bcc` (a blank `subject` or `body` empties those too). Read the **To**, **Cc** and **Bcc** lines of the result before you send. Nothing is sent by an update, so a list cleared by mistake can be put back with another one.

If Outlook accepts the update but returns no draft ID, the result gives the last known ID and sets `_meta.confirmed: false`. The body note describes what the server sent. Use `read-email` with that ID to check what was saved before you make another change.

### When the Quoted Thread Can't Be Kept

An update is refused, and the draft left as it was, when:

- Outlook didn't return the current body as text or HTML. An empty body is fine
- the server can't tell where the quoted thread starts (drafts written in some Outlook versions and other mail apps mark it differently)
- the draft may quote a newer message above the Outlook thread. A line starting with `>`, a sender line such as “On Monday, Sam wrote:” or a block quote just after a colon can give this away, even without an email address. The server also checks for these signs in a reply or forward with no recognisable thread
- a horizontal line followed by two or more bold labels such as **From:** and **Subject:** appears above the thread. Even a signature laid out this way can look like a message header
- your `body` is HTML that would run into the thread: a tag left open, or a whole page with `<html>` or `<style>`
- the draft is plain text and your `body` is HTML. Outlook makes a plain-text draft when you reply to a plain-text email without a `comment`

The server recognises a few English openings for your own block quotes, including “As you said:”, “From our contract:” and “Here is the clause you asked about:”. After the opening, stick to lower-case English words or “I”. Apostrophes and hyphens are fine. A comma, a name or a phrase like “sam replied” can stop the edit. Even your own quote after another line ending in a colon, such as “Note:”, can be refused.

A comparison like `> 5 MB` can start a table cell, even inside a paragraph or after blank space. A `>` after a line break (`<br>`), in a second paragraph or on a new source line after other text can still look like quoted mail.

What to do:

- **Unreadable body** — Try again or edit the draft in Outlook. Only use `replaceThread: true` if the user agrees to lose any quoted thread.
- **Unclear start of the thread** — Edit the text in Outlook. To change only the subject or recipients, leave `body` out.
- **HTML that would run into the thread**: send only the new text, with every tag closed and no `<html>`, `<body>` or `<style>`, or as plain text with `bodyFormat: "text"`.
- **A plain-text draft**: send plain text with `bodyFormat: "text"`. Closing tags doesn't help here.

A `body` update is also refused if the draft was changed somewhere else, such as in Outlook, at the same moment. Read it again, then repeat the update. Updates without a `body`, and those with `replaceThread: true`, don't check for this: they replace the fields you pass.

If you don't need the thread, `replaceThread: true` replaces the whole body, thread included:

```
tool: draft
params:
  action: "update"
  id: "reply-draft-id"
  body: "Thanks, that works for me."
  replaceThread: true
```

Before v3.14.6 an update always replaced the whole body, without a warning.

### Text or HTML

`bodyFormat` (`text` or `html`) says how a `body` is saved, on `create`, `update`, `reply`, `reply-all` and `forward`. It covers the `comment` on a reply or forward too. Leave it out and it's guessed from the tags; the result shows the format either way. See [Plain Text or HTML](send-email-safely.md#plain-text-or-html). An `update` with `bodyFormat` but no `body` is refused, because it would change nothing. So is `bodyFormat` on a new draft without `body`, and on a reply or forward that has neither `body` nor `comment`.

The `id` must be an unsent draft. If it points at a received or sent message, the update is refused and nothing is changed; an ID that no longer exists returns "Draft not found".

## Send a Draft

> "That draft looks good — send it"

```
tool: draft
params:
  action: "send"
  id: "draft-id-from-create"
```

The draft is sent and moved to Sent Items. The result's **From** line says who it went out as, and its **Note** says what happened to the draft ID:

- **By default**, the draft ID stops working. The message gets a new ID in Sent Items.
- **With `OUTLOOK_IMMUTABLE_IDS=true`**, the note normally gives an ID that should find the message in Sent Items, though it can take a moment to appear there. Use that ID, not one you saved before turning the setting on: turning it on doesn't convert older IDs. If the note says the ID may no longer work, look for the message in Sent Items.

The send action counts towards the `send-email` rate limit (`OUTLOOK_MAX_SEND_EMAIL_PER_SESSION`, or `OUTLOOK_MAX_EMAILS_PER_SESSION` when that isn't set). If the server has a recipient allowlist, the draft's current to, cc and bcc are checked first. If a list can't be read or a recipient isn't allowed, nothing is sent and the draft stays in Drafts.

A draft goes out as whoever its From says, which can be changed in Outlook. `send` therefore refuses a draft in your own mailbox whose From or Sender isn't an address of your account (aliases count as yours), names that address, and leaves the draft in Drafts. Set the From back to yours in Outlook, or send it from there. To send as a shared mailbox, create the draft with `sharedMailbox` instead. On personal Outlook.com accounts nothing is refused, because those can only send from their own addresses: the **From** line just shows which one was used.

`send` takes only the `id` (and `sharedMailbox`). A `subject` or `cc` given with it is refused, and nothing is sent: make the change with `update` first.

## Delete a Draft

> "Delete that draft, I don't need it"

```
tool: draft
params:
  action: "delete"
  id: "draft-id"
```

The draft skips **Deleted Items** and goes straight to Recoverable Items. It isn't gone for good: Outlook's **Recover deleted items** (in the Deleted Items folder) can restore it for a limited time, depending on your account. Before each delete attempt the server checks that the message is still an unsent draft. Exchange ignores the version on a delete. With immutable IDs, sending the draft elsewhere at that same moment could put the sent copy at risk.

## Reply as Draft

> "Draft a reply to that email from Sarah — I'll review it before sending"

```
tool: draft
params:
  action: "reply"
  id: "original-message-id"
  comment: "Thanks for the update, Sarah. I'll review and get back to you."
```

Creates a reply draft with the correct `RE:` subject, original recipient, and threading headers auto-populated. The draft appears in your Drafts folder for review.

For reply-all:

```
tool: draft
params:
  action: "reply-all"
  id: "original-message-id"
  comment: "Thanks everyone."
```

### Add People or Change the Subject

> "Reply to Sarah, copy in Marcus, and mark it important"

```
tool: draft
params:
  action: "reply"
  id: "original-message-id"
  cc: "marcus@company.com"
  importance: "high"
  comment: "Thanks Sarah. Marcus will take this from here."
```

`to`, `cc` and `bcc` are added to the people Outlook fills in from the original message. `subject` replaces the `RE:` subject. To take someone off, `update` the draft afterwards. A blank value counts as left out.

These are set in a second step, once Outlook has created the draft. The server must read each list it adds to. With an allowlist, it must also check all three lists. If it can't check the recipients, it tries to delete the new reply and tells you whether that worked.

If the recipients passed the check or there's no allowlist, a failed second step leaves the draft in place. The result gives its ID, the fields that couldn't be set and the recipients as last read. Check the draft first, because someone may have changed it or the fields may have been set after all. Then finish it in Outlook or with `update`, or delete it. If Outlook answers that the draft wasn't found, the result says it may have been moved or deleted, and how to look for it. After a timeout or a server error it can't tell, so if the draft isn't in Drafts, search your other folders.

### Comment vs Body

- `comment` — short note, plain text or HTML, prepended above the quoted original message (most common)
- `body` — full HTML or text body replacing the default reply content, quoted original included (advanced)

These are mutually exclusive — use one or the other, not both. `bodyFormat` says whether either is `text` or `html`. A plain-text `comment` keeps its line breaks and anything in angle brackets (before v3.14.5 both were lost). With `body`, Outlook leaves the quoted original out of the draft.

## Forward as Draft

> "Forward that email to James — save as draft so I can add a note first"

```
tool: draft
params:
  action: "forward"
  id: "original-message-id"
  to: "james@company.com"
  comment: "FYI — relevant to our discussion yesterday."
```

Forward requires a `to` recipient. It also takes `cc`, `bcc`, `subject` and `importance`. The original message content and attachments are included automatically.

## Find Your Drafts

Use `search-emails` with the drafts folder to list your saved drafts:

```
tool: search-emails
params:
  folder: "drafts"
  count: 10
```

## Safety Controls

The `draft` tool has these safety controls. The mail-tips check is weaker than on `send-email`: see the note below the table.

| Control | Applies to | Config |
|---------|-----------|--------|
| Dry-run preview | `create` (other actions refuse `dryRun: true` and change nothing) | `dryRun: true` |
| Mail tips (warnings are shown, never refuse) | `create` | `checkRecipients: true` |
| Recipient allowlist | `create`, `update`, `forward`, `reply`, `reply-all`, `send` | `OUTLOOK_ALLOWED_RECIPIENTS` env |
| Rate limiting | `create`, `update`, `reply`, `reply-all`, `forward` | `OUTLOOK_MAX_DRAFT_PER_SESSION` env, else `OUTLOOK_MAX_EMAILS_PER_SESSION`; `0` blocks, unset = no limit |
| Send rate limiting | `send` | Shared with `send-email`: `OUTLOOK_MAX_SEND_EMAIL_PER_SESSION` env, else `OUTLOOK_MAX_EMAILS_PER_SESSION`; `0` blocks every send, unset = no limit |
| Drafts-only guard | `update`, `send`, `delete` | Always on (non-drafts are refused) |
| Sender check | `send` | Work or school accounts refuse another sender. Personal accounts report the From address when Graph returns it. Shared drafts must be from the named mailbox. |

`create` with `checkRecipients: true` returns the mail tips with the saved draft and never refuses because of them, since nothing is sent. If the check itself fails, a draft in your own mailbox is still saved, but one as a shared mailbox isn't. `send` doesn't check mail tips at all, so it won't stop for an out-of-office reply, a full mailbox or an external recipient the way `send-email` does with `checkRecipients: true`. Run [`get-mail-tips`](check-recipients-before-sending.md) on the draft's recipients before you send it.

The server checks the draft before each send attempt. An edit after the last check can still get through because Microsoft Graph has no conditional send. With an allowlist set, the check covers To, Cc and Bcc. If the server needs to look up the sender, it reads the draft again afterwards.

After a retry wait or more than a second in the queue, the server checks the draft again right before it goes out. If a repeat check finishes more than 30 seconds after the send first joined the queue, the server stops. Wait a minute, then review the draft before sending again. A failed check means this call sent nothing. Check Outlook to see whether someone else changed or sent the draft.

`reply` and `reply-all` check the people you add before anything is created, then the recipients Graph fills in from the original message. If any of those are blocked or can't be checked, the server refuses the call and tries to delete the new draft. A refused reply doesn't count towards the rate limit once its draft has been deleted, and since v3.14.4 no draft action counts when sign-in fails or Graph rejects it outright (a 4xx other than 408). A timeout, a server error (5xx), a 408 or a failed delete keeps the slot used, because the draft may have been saved or sent. Dry runs don't count towards the rate limit.

## Fields Each Action Takes

A field the action doesn't take is refused by name before anything is changed.

| Action | Fields |
|--------|--------|
| `create` | `to`, `cc`, `bcc`, `subject`, `body`, `bodyFormat`, `importance`, `checkRecipients`, `dryRun` |
| `update` | `id`, `to`, `cc`, `bcc`, `subject`, `body`, `bodyFormat`, `importance`, `replaceThread` |
| `reply`, `reply-all`, `forward` | `id`, `to`, `cc`, `bcc`, `subject`, `comment` or `body`, `bodyFormat`, `importance` |
| `send`, `delete` | `id` |

All of them also take `sharedMailbox`.

## Tips

- Use drafts for important emails that need review — safer than `send-email` with `dryRun`
- The draft-then-send workflow gives you a real draft in Outlook that you can also edit in the Outlook app
- Reply/forward drafts preserve threading — the sent message appears in the correct conversation
- No new Azure permissions needed — drafts use the same `Mail.ReadWrite` and `Mail.Send` scopes
- To draft and send as a shared mailbox, pass `sharedMailbox` on every call (needs `OUTLOOK_SHARED_MAILBOX=send`, see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md#send-and-draft-as-a-shared-mailbox))

## Related

- [Send Email Safely](send-email-safely.md) — direct send with dry-run and safety controls
- [Check Recipients Before Sending](check-recipients-before-sending.md) — pre-send mail tips
- [Find Emails](find-emails.md) — search for emails to reply to
- [Tools Reference — draft](../../quickrefs/tools-reference.md#email-8-tools)
