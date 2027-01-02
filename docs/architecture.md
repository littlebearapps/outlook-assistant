# Architecture

This document describes the module layout, file organisation, and historical tool-consolidation map for Outlook Assistant. For day-to-day development guidance, see [`CLAUDE.md`](../CLAUDE.md). For the user-facing tools reference, see [`docs/quickrefs/tools-reference.md`](quickrefs/tools-reference.md).

## Module Layout

```
index.js              # Main entry - CLI flags (--version/--help), startup warnings, stdio transport
tools.js              # Tool registry: combines all module tools into TOOLS
server.js             # createServer(): SDK Server, tools capability, dispatcher
request-handler.js    # MCP dispatcher: tools/list / tools/call (flow below); JSON-RPC errors vs isError results
config.js             # Centralised config (API endpoint, scopes, OUTLOOK_SHARED_MAILBOX mode, OUTLOOK_READ_ONLY, defaults, timezone)
outlook-auth-server.js # OAuth server for the browser flow (port 3333)

auth/                 # 1 tool: auth (action: status|authenticate|device-code-complete|about)
  ├── token-manager.js    # Legacy token cache (deprecated)
  ├── token-file.js       # Shared token file and save lock. Checks sign-in times and reports overlaps
  ├── token-storage.js    # Refresh with the sign-in grants + offline_access, display the latest reply's scopes
  ├── graph-refusal.js    # Token-specific 401s and per-process waits for each sign-in (ten minutes for early renewal, one for retries)
  ├── device-code.js      # Device code flow (headless/remote auth), .Shared scope fallback detection
  ├── pending-code.js     # The pending device code: a process finishes its own, else the one in the shared file, and clears only that one
  ├── auth-errors.js      # AADSTS error → remediation hint table, and whether a refused reply is about the client secret
  ├── sign-in-response.js # Token endpoint replies: read, parse, mask echoed secrets, require an access token
  ├── client-config.js    # Runtime client ID saved to ~/.outlook-assistant-config.json; env → saved resolution
  └── tools.js            # Tool definitions

email/                # 8 tools: search-emails, read-email, send-email, draft, update-email, attachments, export, get-mail-tips
  ├── search.js           # search-emails: the search ladder ($search, OData filters, local scan) and its notes on what was read
  ├── list.js, read.js, send.js, mark-as-read.js  # List mode, read-email, send-email, read status
  ├── draft.js            # Draft create/update/send/delete/reply/forward; recipient allowlist on each (send re-checks the draft's current to/cc/bcc)
  ├── draft-fields.js     # Which fields each draft action takes; any other is refused by name
  ├── quoted-thread.js    # Puts a new body above a reply or forward draft's quoted thread, or refuses when it can't be sure
  ├── sender.js           # Who a draft goes out as: its From and Sender against the signed-in account's addresses (draft send)
  ├── mail-tips.js        # Pre-send recipient validation (out-of-office, mailbox full, etc.)
  ├── folder-utils.js     # Folder name → ID resolution (delegates to folder/resolve.js)
  ├── attachment-fields.js, update-email-fields.js    # Fields each action takes
  ├── attachments.js      # List, download, view attachments
  ├── export.js           # Message, batch, conversation and MIME export (writes confined to allowed folders; savePath replaced only with overwrite)
  ├── export-formats.js   # Which formats each export target can write, their extensions, and the refusal for any other
  ├── export-in-order.js  # Conversation and batch exports: reads messages four at a time, saves them in order, and stops when Graph stops answering
  ├── conversation-html.js # The html conversation export: escaped fields, each HTML body in a sandboxed frame, CSP that fetches nothing
  ├── delta.js            # Delta sync (remembers whether each continuation token belongs to an initial or incremental sync)
  ├── headers.js          # Email header retrieval
  ├── mime.js             # Raw MIME/EML content
  ├── copied-text.js      # Trims search terms, then searches for a subject or name copied from a result: as given first, then with the characters a result writes read back
  ├── count.js            # Caps mail, shared mailbox, contact and people listings. Grouped mail treats count 0 as omitted
  ├── unapplied-filters.js # The note naming the filters a conversationId, internetMessageId or deltaMode call didn't apply
  ├── thread-fit.js       # The size limit for a thread read: cuts the longest bodies, then shortens recipient lists, then leaves out the oldest messages (#526)
  └── conversations.js    # Thread listing, retrieval, export

calendar/             # 3 tools: list-events, create-event, manage-event
  ├── create.js, update.js, cancel.js, decline.js, delete.js  # create-event and the manage-event actions
  ├── pending-creates.js  # Reuses the transactionId for up to 50 unanswered creates for five minutes
  ├── event-time.js       # Checks event dates and times and builds start and end for Graph
  ├── attendees.js        # Shared attendee builder: email strings or {email, type}; update keeps existing types; attendee allowlist check; which addresses are new to an event (session limit)
  ├── online-meeting.js   # Refuses a new body on an online meeting, and names the join links a new body drops from any other event
  ├── event-fields.js     # Which fields each manage-event action takes; any other is refused by name
  ├── series.js           # manage-event: reads the event first and refuses a series ID without scope "series"
  ├── preview.js          # dryRun previews for create-event and manage-event update/cancel/decline/delete: who would be emailed, external count
  └── list.js             # list-events: which calendar-view windows to read (startAfter/startBefore/subject), series marking, UTC + local times
folder/               # 1 tool: folders (action: list|create|move|stats|delete)
  ├── action-fields.js    # Fields each action takes
  ├── list.js, create.js, move.js, stats.js, delete.js  # One file per action
  └── resolve.js          # Path-aware, mailbox-aware folder resolver (ID, alias, Parent/Child path, name); refuses a change when the name means two folders
rules/                # 1 tool: manage-rules (action: list|create|update|reorder|delete)
  ├── action-fields.js    # Fields each action takes
  ├── rule-builder.js     # Shared condition/action/exception builders
  ├── format.js           # What a rule holds, in words: the list, both previews and the replies after a write
  ├── removals.js         # Refuses an update that sets something the rule has to false or a blank, and says how to remove it
  ├── stored-forwarding.js # With an allowlist: refuses to turn on, move or change what matches for a rule that already sends mail to a recipient that isn't allowed
  ├── create.js           # Rule creation with all Graph API conditions/actions
  ├── update.js           # Rule modification (rename, conditions, actions, exceptions)
  ├── lookup.js           # Finds a rule by ruleId or ruleName; refuses a name several rules share
  ├── sequence.js         # Checks a requested sequence; reads the stored one back from the rule list after a write (Exchange renumbers)
  └── list.js             # Rule listing with full condition/action/exception display
contacts/             # 2 tools: manage-contact (full CRUD, list-folders), search-people
  ├── action-fields.js    # Fields each action takes
  ├── format.js           # One table of contact fields for both $select and display; how much of the notes is shown
  ├── names.js            # What an update reads and sends back to keep the display name, and what the result says about the names
  ├── email-addresses.js  # Address list an update sends: `email` replaces the first, `emails` all of them
  └── folders.js          # Contact-folder walk (5 levels, 250 folders), folder ID check, folderName → ID
categories/           # 3 tools: manage-category, apply-category, manage-focused-inbox
  └── category-fields.js, focused-inbox-fields.js    # Fields each action takes
settings/             # 1 tool: mailbox-settings (action: get|set-auto-replies|set-working-hours)
  ├── action-fields.js    # Which fields each mailbox-settings action takes; any other is refused by name
  ├── working-hours.js    # Compares requested minutes, days and zone with stored values
  └── schedule.js         # Automatic-reply schedule: validation, default zone, display
advanced/             # 2 tools: access-shared-mailbox (messages, listFolders, folderId), find-meeting-rooms

utils/
  ├── action-fields.js    # Checks action fields, names misplaced ones in a refusal or a note above a read
  ├── graph-path.js       # idSegment(): marks an ID in a Graph path, so the client can refuse a slash in it
  ├── graph-api.js        # Graph API client with OData encoding, $batch (bulk flag, category and move calls), immutable IDs, dot-segment, slash and Graph-host guards, throttling retries, idle timeout, slow-response limit, concurrency gate; sends nothing more for a cancelled call
  ├── graph-lists.js      # Complete lists for rules, categories and overrides. Keeps earlier matches when a Message-ID lookup or export search stops early
  ├── cancellation.js     # Which tool call the code runs in (AsyncLocalStorage) and whether the client cancelled it; read by graph-api.js and safe-write.js
  ├── mailbox.js          # `me` vs `users/{mailbox}` prefix; shared-mailbox opt-in, read-only mode for changes, and address validation; one reading of `sharedMailbox` and `email`
  ├── schema-coerce.js    # MCP-boundary param coercion (text, numbers, JSON) and top-level validation, including checks for JSON lists in comma-separated strings. 0 or false in a free-text field means left out
  ├── validate-args.js    # Checks coerced arguments against the published schema with Ajv: nested fields, ranges, formats
  ├── without-nulls.js    # Drops null fields. Only object parameters can disappear when emptied (#545)
  ├── arg-checks.js       # Per-tool argument checks a schema can't carry: event times, one address per attendee
  ├── odata-helpers.js    # OData filter building and escaping
  ├── datetime.js         # ISO 8601 parsing, Graph dateTimeTimeZone envelopes, IANA-zone conversion (no server-local time)
  ├── risk-classes.js     # Risk class per tool/action (read/reversible/outward/destructive/persistent); derives annotations, defaultAction, requiresUserInteraction _meta
  ├── read-only.js        # OUTLOOK_READ_ONLY gate: refuses any call not classed read (auth sign-in exempt)
  ├── server-instructions.js # initialize `instructions`: hard rules first, read-only note, blocked actions
  ├── session-limit-text.js # Actions counted by each limit in instructions, startup and auth about
  ├── lifecycle.js        # How the process ends: SIGTERM/SIGINT, client gone, one redacted line on a crash
  ├── logger.js           # Stderr logger: one line per tool call, OUTLOOK_DEBUG detail, redact()
  ├── body-format.js      # bodyFormat (text/html): the guess when it's omitted, its label in previews and results, plain text as HTML for event bodies and draft comments
  ├── tool-error.js       # toolError()/authRequiredError(): every handler error returns isError
  ├── graph-failure.js    # classifyFailure() by status and Graph error code; accessError() for a 401 or 403; graphFailureError(): status + code + next step, never the response body; ownError() for our own text
  ├── older-mail.js       # The one advice for reaching older mail: an exact `receivedBefore`, ties included (#530)
  ├── date-filter.js      # Validates receivedAfter/receivedBefore and converts unzoned dates in OUTLOOK_DEFAULT_TIMEZONE to UTC
  ├── scan-limit.js       # Parses OUTLOOK_SEARCH_SCAN_LIMIT; an unusable value is named at startup
  ├── safety.js           # Session limits (resolveSessionLimit), recipient allowlist, dry-run previews (dryRunResult)
  ├── home-dir.js         # Sign-in files use HOME, USERPROFILE or the system home directory
  ├── private-file.js     # Owner-only (0600) atomic writes for the token and pending sign-in files
  ├── text-decoder.js     # Character sets for text attachments and MIME
  ├── windows-1252.js    # The windows-1252 characters for 0x80 to 0x9F, and a decoder that doesn't rely on Node's (wrong on Node 20)
  ├── clip-text.js        # clipText()/clipWithMark(): the one way to cut text, never inside a character; wellFormedValue(): the dispatcher's last check for lone surrogates
  ├── file-name.js        # Length of server-chosen names: at most 240 UTF-8 bytes with prefix, suffix and extension, cut between whole characters
  ├── safe-write.js       # Output-path confinement (absolute or ~ paths inside temp, ~/Downloads, ~/Documents, OUTLOOK_EXPORT_DIR) and exclusive file writes with -1, -2, … suffixes; savePath replaced only with overwrite; files 0600, new folders 0700; an allowed folder itself is always a folder; the private temp folder used when no path is given
  ├── field-presets.js    # Field selections for token efficiency
  ├── recipients.js       # Comma-separated to/cc/bcc for send-email, draft and the mail-tips check
  ├── response-formatter.js # Verbosity levels (minimal/standard/full); how text from other people is shown: inlineText(), itemText(), codeSpan(), codeBlock(), quoteBlock(), jsonText()
  ├── test-mode.js        # Test-mode switch: separate sign-in files, network refusal, mock session
  └── mock-data.js        # Test-mode data (includes three prompt-injection emails for the evals)

scripts/
  ├── sync-version.js     # npm version uses --stage for server.json and the plugin version files (manifests, launcher pins, SKILL.md and the Hermes guard's plugin.yaml). Only server.json moves at a prerelease. --check reports drift
  ├── sync-risk-map.js    # Copies utils/risk-classes.js into the hook's risk-map.json (plus text and object parameters, lists of objects and per-action fields) and the skill's risk table, and writes the Hermes guard's copies (--check)
  ├── skill-evals.js      # Prompt-injection evals: claude -p against the mock mailbox, with/without skill and hook
  ├── hermes-smoke.py     # Installs both plugins in a throwaway Hermes home and calls through Hermes, server in test mode
  ├── release-check.js    # Checks the version and tag, verifies the tag commit against the original push and plans missing release steps (no deps)
  ├── docker-smoke.js     # CI smoke test for the Docker image: initialize + tools/list over stdio, checks name, version and tool count (no deps)
  └── e2e-stdio.js        # Fresh stdio server: initialize + one tools/call
```

Each module's `index.js` holds its tool definitions (`auth/` keeps them in `tools.js`), and the handlers that have no file above: all of `categories/`, `settings/`, `advanced/` and `contacts/`, and `manage-rules` reorder and delete. The `update-email` flag, unflag and complete handlers are in `advanced/index.js`.

Not in the npm package: `create-notifications-rule.js`, `find-folder-ids.js`, `move-github-emails.js` and `test-pagination.js` are old one-off scripts in the root that call the signed-in mailbox (the first and third change it). They aren't tests. `debug-env.js`, `test-config.js`, `test-modular-server.sh` and `backup-logs.sh` are setup helpers.

## Stdio checks

Both scripts exit 0 for a pass, 1 for a failure and 2 for incorrect usage.

- `scripts/docker-smoke.js` checks the name, version and tool count, then closes stdin. It waits for the output streams to close so it can read the last response. A non-zero exit from `docker run` or the local server, or an unexpected signal, fails the check. The script can stop a server still running three seconds after both replies. A timeout waiting for replies always fails.
- `scripts/e2e-stdio.js` prints one JSON line with the full tool result or JSON-RPC error. `--expect-error` makes either a tool error or a JSON-RPC error pass and a good reply fail. A timeout or server exit before the reply always fails. Tests can set `E2E_SERVER` to the path of a Node script and `E2E_TIMEOUT_MS` to shorten the 120-second wait.

## Plugin Layout

The marketplace plugin ships the server pinned to an exact npm version, plus an agent skill and a safety hook. Each client reads its own manifest; all of them share `mcp.json`, `skills/` and `hooks/outlook-gate.js`. Hermes Agent (v3.14.5) loads the Agent Plugins files but no hook file, so a second, native plugin, `outlook-assistant-guard`, runs the same gate there: a `plugin.yaml` beside `plugin.json` would hide `mcp.json` and the skill, and native plugins can't start MCP servers.

```
.claude-plugin/marketplace.json   # Self-hosted Claude Code marketplace (repo root)

plugins/outlook-assistant/
  ├── .claude-plugin/plugin.json  # Claude Code: userConfig settings + inline mcpServers (${user_config.*})
  ├── plugin.json                 # Agent Plugins 1.0 manifest (GitHub Copilot CLI, VS Code, Hermes Agent); closed schema
  ├── README.md, LICENSE, logo.png
  ├── mcp.json                    # Plain MCP launcher (pinned npx); Copilot, VS Code, Cursor and Hermes read it
  ├── .cursor-plugin/plugin.json  # Cursor (v3.14.0): no mcpServers, so Cursor uses mcp.json; points at hooks/hooks-cursor.json
  ├── com.github.copilot/hooks/hooks.json  # Copilot CLI / VS Code: PreToolUse + PostToolUse, runs the gate with `copilot`
  ├── hooks/
  │   ├── hooks.json              # Claude Code: PreToolUse + PostToolUse on the plugin's MCP tools
  │   ├── hooks-cursor.json       # Cursor: beforeMCPExecution (failClosed) + postToolUse, runs the gate with `cursor`
  │   ├── outlook-gate.js         # The hook: asks before outward/destructive/persistent calls, untrusted-content note
  │   └── risk-map.json           # Generated from utils/risk-classes.js and the tool schemas (scripts/sync-risk-map.js)
  └── skills/using-outlook-assistant/
      ├── SKILL.md                # Hard rules first; generated risk table and metadata.version
      └── references/             # One file per surface (sending, calendar, rules and settings, search, ...)

plugins/outlook-assistant-guard/  # Hermes Agent native plugin (v3.14.5), installed beside the one above
  ├── README.md, LICENSE
  ├── plugin.yaml                 # name, version (synced), requires_hermes, provides_hooks, confirm_level setting
  ├── __init__.py                 # register(): pre_tool_call, transform_tool_result, system-prompt section; raises if a file is missing
  ├── gate.py                     # Runs hooks/outlook-gate.js with `hermes`; any failure asks ("couldn't check")
  ├── hooks/outlook-gate.js       # Generated copy of the gate (scripts/sync-risk-map.js); a subdir install can't reach the sibling
  ├── hooks/risk-map.json         # Generated copy of the risk map
  └── system-prompt.md            # Generated: the server's hard rules plus a pointer to the skill
```

## Risk Classes

`utils/risk-classes.js` gives every tool, and every action of an action-based tool, one class: `read`, `reversible`, `outward`, `destructive` or `persistent`. It also records `defaultAction`, `untrustedContent`, `requiresUserInteraction` and `DRY_RUN_ACTIONS`. Everything below derives from it, so a new tool or action is classified once:

- **Annotations**: `toolMetadata()` sets the `title` and all four hints (`test/utils/risk-classes.test.js` fails on anything unclassified).
- **`_meta`**: `riskMeta()` adds `anthropic/requiresUserInteraction` in `tools/list` (`send-email`, `create-event`).
- **Read-only mode**: `utils/read-only.js` refuses every call not classed `read`.
- **Plugin**: `scripts/sync-risk-map.js` writes the hook's `hooks/risk-map.json`, the skill's risk table and the Hermes guard's copies (`test/plugin-hooks.test.js` fails while any is stale).

## Request Flow

`server.js` creates the SDK `Server` with `instructions` from `utils/server-instructions.js`; the SDK answers `initialize` and `ping` itself. Everything else goes to `request-handler.js`:

- **`tools/list`**: each tool's public fields, plus `_meta` from `riskMeta()` (`anthropic/requiresUserInteraction` on `send-email` and `create-event`).
- **`tools/call`**: look up the tool (unknown → JSON-RPC -32602) → drop null arguments, at any depth (`utils/without-nulls.js`) → coerce and validate arguments against `inputSchema` (`utils/schema-coerce.js`, then `utils/validate-args.js` for nested values, ranges and formats, then `utils/arg-checks.js`; failure → `isError` that names the field) → read-only gate when `OUTLOOK_READ_ONLY` is on (`utils/read-only.js`; refusal → `isError`, handler never runs) → `dryRun: true` gate (refused unless `supportsDryRun`, `utils/risk-classes.js` `DRY_RUN_ACTIONS`; supported previews get `_meta.dryRun`) → check action fields for the seven tools in `DISPATCH_FIELDS` (refuse changes, note unapplied fields on successful reads) → handler → one stderr line (`tool`, `action` if in the enum, `outcome` = ok/isError/thrown/unknown-tool, `ms`, plus notes such as a Graph status). A throwing handler becomes an `isError` result.

## Tool Consolidation Map (v1 → v3)

The server consolidated 55 original tools into 22 action-based tools to save ~11,000 tokens per turn (~64% reduction). This table maps legacy tool names to their current equivalents and the `action` parameter that replaces them.

| Old Tools | New Tool | Pattern |
|-----------|----------|---------|
| list-emails, search-emails, list-conversations, search-by-message-id, list-emails-delta | `search-emails` | No filters or other mode = list mode |
| read-email, get-email-headers | `read-email` | `headersMode` param |
| mark-as-read, set-message-flag, clear-message-flag | `update-email` | `action` param |
| list-attachments, download-attachment, get-attachment-content | `attachments` | `action` param |
| export-email, batch-export-emails, export-conversation, get-mime-content | `export` | `target` param |
| decline-event, cancel-event, delete-event | `manage-event` | `action` param |
| list/search/get/create/update/delete-contact | `manage-contact` | `action` param (`list`, `list-folders`, `search`, `get`, `create`, `update`, `delete`; `list-folders` new in v3.14.3, #250) |
| list/create/update/delete-category | `manage-category` | `action` param |
| get/set-focused-inbox-overrides | `manage-focused-inbox` | `action` param |
| get-mailbox-settings, get/set-automatic-replies, get/set-working-hours | `mailbox-settings` | `action` param |
| list/create-folder, move-emails, get-folder-stats | `folders` | `action` param (`list`, `create`, `move`, `stats`, `delete`) |
| list/create/update-rule, edit-rule-sequence, delete-rule | `manage-rules` | `action` param (`list`, `create`, `update`, `reorder`, `delete`) |
| about, authenticate, check-auth-status | `auth` | `action` param (`status`, `authenticate`, `device-code-complete`, `about`) |
| *(new)* create-draft, update-draft, send-draft, delete-draft, create-reply-draft, create-forward-draft | `draft` | `action` param |

## History

- **v3.14.8**: `calendar/event-time.js` checks and builds event times; `utils/datetime.js` prints every date in the configured zone and reads search dates in it; `utils/graph-lists.js` reads complete lists by distinct ID, and a page without a list counts as a failed page everywhere; `utils/graph-failure.js` tells an uncertain write from a refused one (`uncertainNextStep`, `safeToRepeat`); the field tables of seven more tools are checked once, in `request-handler.js`; `callGraphAPI` can check again before a retry (`draft` send and delete) and repeats an event update only after a 429; `utils/safe-write.js` writes an `mbox` message by message; `auth/graph-refusal.js` remembers a token Graph refused; the Codex review workflow is gone.
- **v3.14.7**: `utils/clip-text.js` is the one way to cut text, and `request-handler.js` repairs lone surrogates in every answer; `utils/action-fields.js` refuses another action's fields for `draft`, `manage-event` and `mailbox-settings`, and `scripts/sync-risk-map.js` copies its tables to the hook; `utils/older-mail.js` words all advice on reaching older mail; `email/thread-fit.js` limits a thread read; grouped listings go through `email/search.js` (`readForGrouping`); `folder/resolve.js` takes `forChange`; `rules/format.js`, `rules/removals.js`, `rules/stored-forwarding.js`, `contacts/format.js`, `contacts/names.js`, `calendar/online-meeting.js` and `utils/recipients.js` are new; `utils/safe-write.js` makes a private default folder, and always takes an allowed folder itself as a folder (`confineSavePath`); in `utils/mailbox.js`, `buildWriteMailboxPrefix` serves the tools that organise a shared mailbox and `namedMailbox` those that take both `sharedMailbox` and `email`; `newAddresses` (`calendar/attendees.js`) finds the attendees an update adds, for the session limit; `utils/response-formatter.js` fences, quotes or escapes text from other people, and `email/copied-text.js` searches for text copied from a result; `acceptedUnconfirmed` (`utils/graph-failure.js`) reports a change that was accepted but couldn't be read back; `clientSecretProblem` (`auth/auth-errors.js`) tells a refused client secret from a sign-out.
- **v3.14.6**: `utils/cancellation.js` carries the client's cancel to Graph requests and file writes that haven't started (not to sign-in polling, a token refresh, or deleting a new reply draft the allowlist refused); `callGraphAPIBatch` (`utils/graph-api.js`) sends many requests through `$batch`, sharing its retry rules (`Retries`) with single requests, for `update-email`, `apply-category` and `folders` move; `email/export-in-order.js` reads the messages of an export four at a time, in order; `email/draft-fields.js` and `email/quoted-thread.js` for `draft`; `contacts/email-addresses.js`; `email/search.js` puts a `query`'s dates inside `$search`; the Docker image runs as `node`; the release gets an SBOM and the repo a weekly Scorecard run.
- **v3.14.5**: `request-handler.js` checks arguments before anything runs (`utils/without-nulls.js`, `utils/validate-args.js`, `utils/arg-checks.js`); `calendar/list.js` reads `calendarView`, so recurring events are listed; `calendar/series.js` tells one occurrence from the series; `calendar/pending-creates.js` stops a repeated create booking twice; `rules/lookup.js` finds a rule by name or ID; `email/sender.js` checks who a draft would go out as; `email/count.js` caps `search-emails` results; `utils/body-format.js` (text or HTML bodies); `utils/file-name.js`; `auth/pending-code.js` keeps one sign-in code per session; `OUTLOOK_SHARED_MAILBOX=send`; the Hermes guard plugin (`plugins/outlook-assistant-guard/`).
- **v3.14.4**: `auth/token-file.js` and `utils/private-file.js` (shared token file, save lock, owner-only writes); `utils/test-mode.js`; `writeWithSlot` (`utils/safety.js`) gives a session slot back when nothing was written; `settings/schedule.js`; `email/export-formats.js` and `email/conversation-html.js`; `utils/lifecycle.js` (signals, crash line); `utils/graph-api.js` checks the finished URL; the release workflows finish only the missing steps on a re-run.
- **v3.14.3**: `graphFailureError` (`utils/graph-failure.js`) turns every caught Graph failure into a tool error by status and code with a next step, never the response body, and `ownError` marks messages that are our own text (`test/dispatcher/no-graph-body.test.js` checks every tool and action); `utils/date-filter.js` validates received dates for search, conversations and export; `rules/sequence.js` reads the stored sequence back after a rule write; `contacts/folders.js` backs `manage-contact` `list-folders` and `folderName`; `stripODataKeys` (`utils/odata-helpers.js`) and `countOf` (`utils/response-formatter.js`) are shared helpers; `peekRateLimit` (`utils/safety.js`) checks a session limit without taking a slot; CI tests on Node 24.
- **v3.14.2**: `email/search.js` sends `$search` alone for `query` and narrows the results locally, reading up to 250 rows (`narrowSearchPage`, `collectNarrowed`; with `from`/`to`/`subject` those go as the `$filter` and `narrowStructuredPage` matches `query` locally); `email/export.js` builds the search export as one `$filter`; `advanced/index.js` pages `places` and calls beta `findRooms` explicitly; the Dockerfile copies every runtime entry in `package.json` `files` (`test/package-files.test.js`); `scripts/release-check.js` holds the release workflows' version decisions; `email/search.js` sorts `subject`, `from` and boolean-only searches by leading the `$filter` with `receivedDateTime` (`receivedFirstClauses`, shared with the export search) and sends a `searchExpression` as one quoted string (`quoteSearchExpression` in `utils/odata-helpers.js`); CI builds the Docker image and runs `scripts/docker-smoke.js` against it.
- **v3.14.1**: session limits resolved in `utils/safety.js` (`resolveSessionLimit`: unset = no limit, `0` or a non-whole number blocks; `describeSessionLimits` and `blockedTools` feed `auth action=about`, the startup log and the server `instructions`); `calendar/preview.js` `describeUpdateRecipients` for `manage-event` update dry runs; `email/delta.js` tracks continuation-token phases; rule predicates use Graph's `hasAttachments`.
- **v3.14.0**: `utils/risk-classes.js` drives every tool's annotations and top-level `title`; the tool list moves to `tools.js` and server construction to `server.js`; protocol errors are real JSON-RPC errors; handler errors go through `utils/tool-error.js`. Then server `instructions` (`utils/server-instructions.js`), the `OUTLOOK_READ_ONLY` gate (`utils/read-only.js`), the stderr logger (`utils/logger.js`) and calendar `dryRun` previews (`calendar/preview.js`), with `dryRun` refused on calls that can't preview. The recipient allowlist extends to draft reply/reply-all/send and calendar attendees and accepts only single plain addresses; exports and downloads are confined to allowed folders, and `export` replaces an existing file only with `overwrite: true`. The plugin gains the `using-outlook-assistant` skill, the `outlook-gate.js` hook for Claude Code, Copilot and Cursor (with `risk-map.json` generated by `scripts/sync-risk-map.js`) and a `.cursor-plugin` manifest; `scripts/skill-evals.js` runs prompt-injection evals.
- **v3.13.0**: `plugins/outlook-assistant/` plugin bundle (Claude Code manifest + Agent Plugins 1.0 `plugin.json`/`mcp.json`), kept in version step by `scripts/sync-version.js`; `auth/client-config.js` resolves the client ID (env → saved `~/.outlook-assistant-config.json`) lazily for config, token storage and the auth tool.
- **v3.12.1**: `utils/graph-api.js` gains throttling retries, a per-attempt inactivity timeout and a 4-request concurrency gate; file writes consolidated in `utils/safe-write.js`; shared attendee builder `calendar/attendees.js`; `manage-rules` folder targets resolved via `folder/resolve.js`; unused `calendar/accept.js` removed.
- **v3.12.0**: Opt-in shared-mailbox scoping (`sharedMailbox`, `OUTLOOK_SHARED_MAILBOX`) threaded through readers, organise actions and folder resolution via `utils/mailbox.js`; `list-events` filters.
- **v3.9.0**: Nested folder addressing via `folder/resolve.js`.
- **v3.3.0**: Renamed from `outlook-mcp` / `@littlebearapps/outlook-mcp` to `outlook-assistant` / `@littlebearapps/outlook-assistant`. Old npm package deprecated with redirect. That release moved sessions to `~/.outlook-assistant-tokens.json`. `TokenStorage` now ignores `~/.outlook-mcp-tokens.json` so a restart cannot restore an old session after sign-out (#551).
