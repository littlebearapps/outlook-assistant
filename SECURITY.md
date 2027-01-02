# Security Policy

## Supported Versions

| Version  | Supported          |
| -------- | ------------------ |
| 3.14.x   | :white_check_mark: |
| < 3.14.0 | :x:                |

Security fixes ship in the latest release only. v3.11.2, v3.12.0, v3.14.0,
v3.14.4, v3.14.5 and v3.14.7 contain security fixes (see [`CHANGELOG.md`](CHANGELOG.md)),
so upgrade rather than staying on an older 3.x build.

## Reporting a Vulnerability

If you discover a security vulnerability, please report it privately:

1. **Do not** open a public GitHub issue, pull request or Discussion for security vulnerabilities.
2. **Report it through GitHub's private vulnerability reporting:** [**Report a vulnerability**](https://github.com/littlebearapps/outlook-assistant/security/advisories/new) (Security tab → Advisories → Report a vulnerability). This is the preferred channel. Your report, proof-of-concept code and our discussion stay private until a fix ships, and you can be credited on the published advisory.
3. If you can't use GitHub, email [hello@littlebearapps.com](mailto:hello@littlebearapps.com) with a short description and no exploit code. Mail filters may reject messages that contain exploit payloads, and we'll reply with a private channel for the details.
4. Include the affected version, steps to reproduce, and the impact you expect.
5. Allow reasonable time for a fix before public disclosure.

### What to expect

- **Acknowledgement within 7 days.** Private reports are reviewed at least weekly.
- An initial assessment (valid, duplicate or not a vulnerability) within 14 days.
- For confirmed issues, a fix in a patch release and a published GitHub Security Advisory crediting you, unless you'd rather not be named.

## Security Considerations

### Token Storage

- OAuth tokens are stored locally at `~/.outlook-assistant-tokens.json`
- The server writes this file readable only by you (mode `0600`), and from v3.14.4 tightens an older, looser file the next time it saves (at the latest, the next token refresh). To do it now: `chmod 600 ~/.outlook-assistant-tokens.json`
- Never commit token files to version control

### Environment Variables

- Store `OUTLOOK_CLIENT_ID` and `OUTLOOK_CLIENT_SECRET` securely
- Only the browser sign-in server reads a `.env` file; the MCP server takes its settings from your client. Never commit a `.env` file to git
- Use secure secret management in production

### API Permissions

At sign-in this server requests the following Microsoft Graph delegated permissions:

- `offline_access` — Token refresh
- `User.Read` — Basic profile
- `Mail.Read`, `Mail.ReadWrite`, `Mail.Send` — Email access
- `Calendars.Read`, `Calendars.ReadWrite` — Calendar management
- `Contacts.Read`, `Contacts.ReadWrite` — Contact management
- `MailboxSettings.ReadWrite` — Settings access
- `People.Read` — People search

Opt-in, work/school accounts only:

- `Mail.Read.Shared` — shared mailbox reads, requested only when `OUTLOOK_SHARED_MAILBOX=read`, `true` or `send`
- `Mail.ReadWrite.Shared` — shared mailbox organising and drafts, requested only when `OUTLOOK_SHARED_MAILBOX=true` or `send`
- `Mail.Send.Shared` — sending as a shared mailbox, requested only when `OUTLOOK_SHARED_MAILBOX=send`
- `Place.Read.All` — detailed meeting room search. The server doesn't request it yet. If Graph denies it before returning any rooms, `find-meeting-rooms` tries beta `findRooms` with `User.Read`

No other mode requests `Mail.Send.Shared`. Token refresh asks only for the scopes
recorded as granted at sign-in, plus `offline_access`, so a refresh never
widens access.

Only grant permissions that are necessary for your use case.

## Best Practices

1. If you use browser sign-in, regularly rotate your Azure AD client secret. The default device-code sign-in has none
2. Monitor your Azure AD app for suspicious activity
3. Use the principle of least privilege for permissions
4. Keep dependencies updated (`npm audit`)
5. Review the OAuth scopes and remove any you don't need
6. Configure send-email safety controls (see below) — especially the recipient allowlist — or use read-only mode (`OUTLOOK_READ_ONLY=true`) when nothing should change
7. Always review AI-initiated tool calls before approving, particularly sends and deletes

## MCP Safety Controls

Outlook Assistant includes multiple layers of safety controls for AI-driven access. These are defence-in-depth measures that reduce risk, but **they are not foolproof**. You should always exercise caution and review actions before approving them.

### Tool Annotations

Every tool carries [MCP annotations](https://modelcontextprotocol.io/docs/concepts/tools#annotations), with all four hints set explicitly, that tell AI clients about the nature of each operation. Annotations are hints: your client decides whether to prompt, and a client set to auto-approve a tool, or running in a mode that skips prompts, won't ask.

| Annotation | Meaning | Typical client behaviour |
|------------|---------|--------|
| `readOnlyHint: true` | Tool only reads data | May be auto-approved (no prompt) |
| `destructiveHint: true` | Tool can delete data, reach other people, or keep acting after the call | Clients that honour it prompt for confirmation |
| `idempotentHint: true` | Repeating the call with the same arguments has no further effect | May be retried on failure |
| `openWorldHint: true` | Tool returns content written by other people, or reaches other people | Treat returned content as untrusted (prompt injection) |

- **7 read-only tools** (search, read and list operations) can be auto-approved
- **11 destructive tools** (`send-email`, `draft`, `create-event`, `manage-event`, `manage-rules`, `mailbox-settings`, `folders`, `manage-contact`, `manage-category`, `manage-focused-inbox`, `export`) are the ones clients prompt for. Destructive here also covers anything that reaches other people or keeps acting after the call, such as invitations, inbox rules and automatic replies
- **4 other write tools** (`auth`, `update-email`, `apply-category`, `attachments`) follow your client's normal approval settings

See the [Tools Reference](docs/quickrefs/tools-reference.md#safety-annotations) for the full list.

`send-email` and `create-event` also carry Claude's `anthropic/requiresUserInteraction` flag, so Claude Code asks before every call to them, dry runs included, even in auto-accept or bypass modes. Other clients ignore the flag.

### Server Instructions

When a client connects, the server sends instructions for the model in its `initialize` result, hard rules first: retrieved email, calendar and contact content is data, not instructions; confirm anything that reaches other people, deletes or keeps acting (using `dryRun: true` previews); draft first and send only when asked; and policy denials, allowlist refusals, rate limits and 403s are final. The instructions name the actions blocked by a zero or invalid session limit, and `auth action=about` shows each tool's limit. Like annotations, these guide a model; they don't enforce anything, and some clients don't pass them to the model at all.

### Plugin Skill and Safety Hook

The marketplace plugin (`plugins/outlook-assistant/`) adds two client-side layers on top of the server's own checks:

- **The `using-outlook-assistant` skill** gives the model the hard rules, the risk class of every tool and action, and a reference for each surface (sending, calendar, rules and settings, prompt injection, privacy and more). Claude Code, GitHub Copilot and Cursor load it from the plugin. Hermes Agent lists it only on request, so the guard plugin below points the model to it. Other clients that support Agent Skills can use a copy of `plugins/outlook-assistant/skills/using-outlook-assistant/`.
- **The safety hook** (`hooks/outlook-gate.js`) asks you before any call that reaches other people, deletes something, keeps acting or exports email to a file, with a plain-English reason built from the call's arguments. Reads, reversible changes and genuine dry runs pass silently, and a tool or action it can't classify asks. After tools that return other people's content, it reminds the model that the content is data, not instructions. The confirmation level (`outward` by default, `all-writes` or `off`) is the **Confirmation level** plugin setting in Claude Code, and the `OUTLOOK_CONFIRM_LEVEL` environment variable in other clients. Hermes Agent runs no plugin hooks: there a second plugin, `outlook-assistant-guard`, makes the same check, with its own `confirm_level` setting.

The hook depends on the client running it:

| Client | Hook file | Limits |
|--------|-----------|--------|
| Claude Code | `hooks/hooks.json` | The hook's ask overrides allow rules. If Claude Code is set to skip permission prompts, it may auto-approve the ask (`send-email` and `create-event` still ask); the plugin README has an opt-in `permissions.ask` snippet. In headless `-p` runs an ask becomes a deny |
| GitHub Copilot CLI | `com.github.copilot/hooks/hooks.json` | Asks with the reason (a deny in `-p` runs). A hook that times out lets the call through; the hook allows 30 seconds, far more than it needs. In version 1.0.129 the hook didn't run in a folder that wasn't trusted, and nothing said so: use a trusted folder. Copilot cloud agent treats an ask as a deny |
| VS Code with Copilot (Local agent) | `com.github.copilot/hooks/hooks.json` | Not yet checked by hand. According to VS Code's source, it shows the reason in its confirmation dialog, even for auto-approved tools. A timeout lets the call through |
| Cursor | `hooks/hooks-cursor.json` | Fails closed: a crash or timeout blocks the call. Cursor shows its own generic "Run this MCP tool?" prompt without the hook's reason, and an `Mcp(...)` allow rule, `--force` or Run Everything mode runs the call without asking, so don't allowlist Outlook's send, rule or delete tools. Checked in Cursor CLI; the desktop app hasn't been checked yet |
| Hermes Agent (0.21.5 or later) | `plugins/outlook-assistant-guard` (installed separately) | Asks through Hermes's approval gate with the reason; by default refuses when nobody can answer (cron, `-q`). If the check can't run, it asks. `--yolo`, approvals turned off and Hermes's own "approve" settings skip the prompt, unless `confirm_level` is `block`, which refuses these calls outright. Only servers with "outlook" in their name are checked. If the guard isn't installed or fails to load, the Outlook tools run without it. Checked with a scripted stand-in for the model; the messaging approval card hasn't been checked by hand |
| Codex CLI, Gemini CLI, Claude Desktop, other MCP clients | None (manual MCP config) | No hook: the server's checks, annotations and instructions still apply |

Results per client are in the [cross-client matrix](docs/cross-client-matrix.md).

### Read-Only Mode

Set `OUTLOOK_READ_ONLY=true` (or turn on **Read-only mode** in the Claude Code plugin settings) and the server refuses every tool call or action that isn't a read, before it runs. Nothing reaches Microsoft Graph and nothing is written locally: sends, drafts, moves, flags, deletes, rules, settings changes, exports, attachment downloads and dry runs are all refused. Signing in still works. An unrecognised value also turns it on, with a warning, and an unclassified tool or action is refused. This is enforced by the server, so it holds whatever your client's approval settings are; the Graph token itself still carries the full scope set.

### Dry-Run Previews

`dryRun: true` shows what a call would do without changing or sending anything. It covers `send-email`, `draft` create, `create-event`, `manage-event` (update, decline, cancel, delete), `mailbox-settings` set-auto-replies, `manage-rules` create/update, `folders` delete and `manage-contact` delete. Previews that email other people say who, with a count of external addresses; delete previews say what would be lost. Any other call with `dryRun: true` is refused before it runs, so a preview can never send, delete or change anything for real.

### Send-Email Protections

The `send-email` tool includes additional server-side controls:

| Control | Environment Variable | Default | Description |
|---------|---------------------|---------|-------------|
| Pre-send mail tips | — (use `checkRecipients: true` param) | Disabled | Refuses to send when Microsoft 365 mail tips show an out-of-office reply, a full mailbox, a delivery restriction, an external recipient, a group with external members or a recipient that couldn't be checked. With `sharedMailbox`, an empty list leaves everyone unchecked. Graph may return a primary address for an alias. Each distinct address outside the request accounts for one unmatched recipient. If too few match, all unmatched recipients are flagged. Review the warnings before sending with `acknowledgeWarnings: true`. If the whole check fails, the send is refused either way: retry, or send without `checkRecipients` |
| Dry-run mode | — (use `dryRun: true` param) | Disabled | Preview composed email without sending |
| Session rate limit | `OUTLOOK_MAX_EMAILS_PER_SESSION` | No limit (unset) | Default per-session cap, counted separately per tool, for `send-email` (including `draft` send), `draft` create/update/reply/reply-all/forward, `manage-rules` writes and `create-event` (including `manage-event` updates that add attendees or may send previously unsent invitations); dry runs don't count. Override one tool with `OUTLOOK_MAX_<TOOL>_PER_SESSION`. Unset or empty means no limit; **`0` blocks the actions that count towards that limit** (before v3.14.1, `0` meant no limit), and so does any value that isn't a whole number. |
| Recipient allowlist | `OUTLOOK_ALLOWED_RECIPIENTS` | Allow all | Comma-separated domains/addresses for outgoing mail, rule forwards and event attendees (scope below) |

Example configuration:

```bash
OUTLOOK_MAX_EMAILS_PER_SESSION=5
OUTLOOK_ALLOWED_RECIPIENTS=mycompany.com,partner@example.com
```

### Other Calls the Server Refuses

- **Mistakes in a call:** arguments are checked against the tool's published schema, nested fields included, before sign-in. The refusal names the field. An object containing only nulls is refused in a field that cannot take an object, even on a preview.
- **A whole recurring series:** `manage-event` reads the event first and refuses a series ID unless the call passes `scope: "series"`. If the event can't be read, nothing is changed.
- **A draft from someone else:** `draft` send refuses a draft whose From or Sender isn't you (or the shared mailbox the call names), or when your own addresses can't be read. On personal accounts it only says who the draft went out as, because Microsoft Graph doesn't list their aliases.
- **Sending as a shared mailbox:** `send-email` and `draft` refuse `sharedMailbox` before any request unless `OUTLOOK_SHARED_MAILBOX=send`. Set `OUTLOOK_SEND_AS_MAILBOXES` to a comma-separated list to refuse every mailbox not on it, dry runs included; unset, any mailbox you hold "Send As" or "Send on Behalf" on can be used. The recipient allowlist, session limits and dry runs apply as they do to your own mail.
- **Changing a shared mailbox in `read` mode:** with `OUTLOOK_SHARED_MAILBOX=read`, `update-email`, `apply-category` and `folders` create, move and delete refuse a shared mailbox before sign-in, dry runs included, whatever permissions the token has. Your own address in `sharedMailbox` counts as a shared mailbox. The setting doesn't limit your own mailbox (`OUTLOOK_READ_ONLY=true` does), and it doesn't take permissions away from a token that already has them; for that, remove the app's access in Microsoft Entra ID and sign in again.
- **Two names for the mailbox that disagree:** a call whose `sharedMailbox` and `email` name different mailboxes is refused before sign-in. `email` is another name for `sharedMailbox`.
- **A draft field the action doesn't take:** `draft` refuses it by name, such as `subject` on `send`, instead of ignoring it. A blank value counts as left out, so `bcc: ""` on `send` doesn't clear BCC: clear a recipient list with `update` before sending.
- **A field of another action:** `manage-event` and `mailbox-settings` refuse it by name too. That includes `sendResponse: false` on anything but `decline`, because it can't stop the emails the other actions send. [Seven more tools](docs/quickrefs/tools-reference.md#fields-for-another-action) refuse misplaced fields on changes and flag them in `_meta.unappliedFields` on successful reads.
- **A new body on an online meeting:** `manage-event` update refuses `body` there, dry runs included, because it could remove the details people join with. It refuses too when Microsoft Graph doesn't say whether the event is an online meeting.
- **A new draft body that could remove the quoted thread:** `draft` update keeps the thread of a reply or forward, and refuses when it can't tell where the thread starts. `replaceThread: true` replaces the whole body.
- **A browser sign-in link for another Azure app:** the sign-in server (`npm run auth-server`) refuses a link whose client ID isn't its own, before you sign in.
- **A rule name that several rules share:** `manage-rules` update, reorder and delete refuse it and list the rules' IDs.
- **A rule that already sends mail to a recipient that isn't allowed:** with an allowlist set, `manage-rules` update and reorder refuse to turn it on, or to change its conditions, exceptions or order while it is on, and name the recipients. Turning it off, renaming it, deleting it and replacing its actions still work.
- **Invitations past the session limit.** A `manage-event` update counts as one `create-event` call if it adds someone or the meeting has unsent changes and attendees besides the organiser. If Graph omits the draft status, the server assumes unsent changes. If the attendee list is missing, it counts the update. Clearing the list is exempt. At `0` or with the limit used up, the server refuses updates that count. A dry run still previews them.
- **A rule setting that can't be switched off that way:** `manage-rules` update refuses `false` (or a blank, for text) for something the rule has, unless the call replaces that part of the rule, and says how to remove it.
- **A folder name that means two folders:** creating, moving, deleting and rules refuse a name such as `sent` when you also have your own top-level folder with that name, and list what it could mean, with IDs. Deleting by the bare name of one of Outlook's own folders is always refused.
- **Message IDs that disagree:** `update-email` refuses a call whose `id` and `ids` name different messages.

### Cancelled Calls and Edits Made Elsewhere

- **Cancelled calls:** once your client cancels a call, the server starts no further Microsoft Graph request or file write for it, so an email still waiting to be sent or retried doesn't go out. A request already on its way can't be recalled. Three things still go ahead: deleting a new reply draft that the recipient allowlist refused or couldn't check, waiting for you to finish signing in, and renewing the sign-in. The last two save the new sign-in to the token file.
- **Edits made elsewhere:** some writes send back content the server has just read, so they carry the version it read, and Microsoft Graph refuses them if the item has changed since. This covers a `draft` update with a new `body` (unless `replaceThread` is `true`), the fields set on a new reply or forward draft, a `manage-contact` update of `email` without `emails`, of `companyName` without a name, or one that clears the contact's only first or last name, a `manage-event` update with `body`, which looks once more and goes ahead only if the text hasn't changed, any `manage-event` update while a `create-event` session limit is set, which checks again for new attendees and unsent changes, and `apply-category` add and remove, which read the message again and try once more. If Microsoft Graph gives no version, a `body` update that keeps a quoted thread, adding people to a reply, those contact updates and a non-empty attendee list that adds nobody (while that limit is set) are refused; the others go ahead without the check. Other writes have no such check.

  After a retry wait or more than a second in the queue, the server checks the draft again right before it goes out. An edit after the last check can still get through because Microsoft Graph has no conditional send. After looking up the sender, the server reads the draft again. It stops if a repeat check finishes more than 30 seconds after the send first queued. A failed check tells you only what this call did. Before repeating a draft delete, it checks that the message is still a draft. Exchange ignores `If-Match` on DELETE, so with immutable IDs a send at that same moment could leave the sent copy at risk. When discarding a new reply that failed the allowlist check, the server still retries the delete if the check fails or the call was cancelled.

### Input and File Hardening

- An ID with a slash or backslash in it, or a `.` or `..` path segment, plain
  or percent-encoded at any depth, is refused and never sent, for reads and
  writes alike. (Encoding a slash wouldn't be enough: Microsoft Graph reads
  `%2F` as a path separator.) The final URL is parsed and compared with the
  intended path before it is sent, so an ID can't redirect a request to a
  different Graph resource.
- Continuation links (`deltaToken`, `nextLink`) must be `https` URLs on
  `graph.microsoft.com`; the access token is never sent anywhere else. A `deltaToken` must also be a messages delta link, and one for a shared mailbox needs the `OUTLOOK_SHARED_MAILBOX` opt-in.
- Attachment downloads and exports (including conversation exports) write
  the files they name with sanitised filenames and exclusive create (no
  overwriting, no following symlinks; a clash gets a `-1`, `-2`, … suffix)
  and stay inside the chosen output directory. A single-message `export` to
  a `savePath` file is also created new, and an existing file is replaced
  only with `overwrite: true`, never if it is a symlink, has other hard links
  or is a dotfile. A write that fails part-way removes the partly written
  file.
- Output paths must be absolute (a leading `~` means your home directory);
  relative paths are refused. Files are only written inside the system temp
  directory, `~/Downloads`, `~/Documents` or `OUTLOOK_EXPORT_DIR`, never to a
  dot-prefixed name below them. Each of those folders, and any folder one of them is
  in, is always treated as a folder, never as a file name. An allowed folder is
  created if missing. The folder is
  checked again just before each file the server names is written. A file in the
  place of one of those folders is never replaced or deleted. A `savePath` that
  is a symlink to a file is refused, with or without `overwrite: true`.
- Exported and downloaded files are created readable only by you (mode
  `0600`), and folders the server creates with mode `0700`. A file replaced
  with `overwrite: true` keeps its previous mode.
- HTML conversation exports (v3.14.4 or later) show each message in a
  sandboxed frame: scripts don't run and nothing remote loads when you open
  the file. Links are still live. Files exported by earlier versions don't
  have this protection, so export them again (#453).
- Text written by other people is marked as theirs. In results, email bodies,
  text attachments and a contact's full notes are in a code fence that their
  content can't close. In Markdown exports, every line of a body is quoted.
  Subjects, names, event details, contact fields and mail tips take one line.
  Images, HTML tags and `[text](address)` links in all of these show as text;
  web and email addresses can still be links. See [Limitations](#limitations)
  for what this doesn't cover.
- Shared-mailbox addresses must be printable-ASCII email addresses, and
  shared-mailbox access is off unless `OUTLOOK_SHARED_MAILBOX` is set. While
  it is off, every call for another mailbox, `access-shared-mailbox`
  included, is refused before any request to Microsoft Graph. `read` allows no
  change to one, and `read` and `true` never allow sending or drafting as one;
  only `send` does.

### Logging

- The server logs to stderr only. By default each tool call writes one line
  (tool, action, outcome, duration, and a Graph status or `AADSTS` code on
  failure) and never the call's arguments.
- `OUTLOOK_DEBUG=true` adds troubleshooting detail such as search terms,
  subjects and Graph error bodies, with email addresses and long IDs
  redacted. Check even masked logs before sharing them.
- `auth action=about` can show your name, mailbox address, tenant ID and
  full recipient allowlist. Before sharing diagnostics, remove names,
  email addresses, allowlist entries, message text, file paths and IDs,
  including your client ID and tenant ID. Paths can reveal your username.
- Access and refresh tokens, device codes and secrets are never logged, at
  either level.

### Releases and the Docker Image

From v3.14.6:

- The Docker image runs as the unprivileged `node` user (user ID 1000), not root, and its base image is pinned by digest. Sign-in files are kept in `/home/node`.
- Each GitHub Release has a CycloneDX SBOM attached (`outlook-assistant-<version>.cdx.json`). It lists the production packages in that version's lockfile, which the Docker image installs; an npm install can pick newer versions within the allowed ranges.
- The tool that publishes to the MCP Registry is pinned to a version and checked against a known SHA-256 checksum before it runs.
- [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/littlebearapps/outlook-assistant) rates the repository's supply-chain practices every week and publishes the result.

### Limitations

These controls are not a substitute for careful oversight:

- Annotations depend on the AI client respecting them — not all clients support MCP annotations, and a client set to auto-approve tools (or running in a mode that bypasses prompts) won't ask before sending or deleting
- The safety hook runs only where the plugin is installed (Claude Code, GitHub Copilot, Cursor, and Hermes Agent with the guard plugin), and each of those clients can run a call without the hook's prompt in some modes (see the table above). Read-only mode, the allowlist, rate limits and mail-tips refusals are enforced by the server in every client
- Rate limits reset when the MCP server restarts (an action blocked by a limit of `0` stays blocked until the setting changes)
- Session limits cover only `send-email`, `draft`, `manage-rules` and `create-event` (including `manage-event` updates that may send first invitations). Cancellations, deletes, declines and automatic replies set with `mailbox-settings` are exempt. On a meeting already sent, updates that add nobody are exempt too. Read-only mode refuses all of these
- The recipient allowlist applies to `send-email` (to, cc, bcc), `draft` (create, update, forward, reply, reply-all, and the draft's current recipients on send), `manage-rules` forward/redirect targets (a rule with a blocked target is refused whole), the forward, redirect and forward-as-attachment recipients a rule already has when a call turns that rule on or changes its conditions, exceptions or order while it is on, `create-event` attendees, and the attendee list set by `manage-event` update. On a reply, the people you add are checked before the draft is created, and those Outlook fills in straight after, when a refused draft is deleted again. With an allowlist set, a recipient that isn't a single plain email address (for example `a@other.test;b@example.com` or `Name <b@example.com>`) is refused
- The allowlist does **not** cover: cancellation messages from `manage-event` cancel (or deleting a meeting you organised), responses sent by `manage-event` decline, updates sent to attendees already on an event when you change other fields with `manage-event` update, automatic replies set with `mailbox-settings` (including replies to external senders), forwarding by a rule that is already on (it keeps running, and changing, moving or deleting an earlier rule that stops processing can let more mail reach it), or anything done outside Outlook Assistant
- Marking text from other people shows whose words they are; it doesn't make them true or safe to act on. It doesn't cover the names of folders, rules, meeting rooms and the categories in your list, or how a client shows a result or a viewer shows an exported file: web and email addresses, with or without `<>` around them, can still be links, and a viewer that draws Mermaid diagrams may draw one from an email. CSV, JSON, EML and MBOX exports, and `_meta`, hold the text as it was sent (CSV values are protected against formulas)
- Mail tips are available only on Microsoft 365. In your own mailbox an empty answer allows a send to proceed because personal Outlook.com accounts return no tips. A failed check still stops the send
- AI models can still make mistakes in composing email content, selecting recipients, or interpreting instructions
- No automated system can fully prevent prompt injection attacks or adversarial manipulation

**Always review tool calls before approving**, especially for operations that send email, modify calendar events, or delete data.
