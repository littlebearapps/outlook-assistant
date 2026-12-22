# Plugin and skill maintenance

The marketplace plugin (`plugins/outlook-assistant/`) ships the MCP server pinned to an exact npm version, plus (from v3.14.0, milestone #6) an agent skill (#282) and a safety hook (#283). They must stay in step with the server, or the safety guidance drifts from what the tools actually do. File layout: `docs/architecture.md` (Plugin Layout).

## Current state (v3.14.4)

- **Manifests, one per client:**
  - `plugins/outlook-assistant/.claude-plugin/plugin.json` (Claude Code: `userConfig` plus inline `mcpServers`)
  - `plugins/outlook-assistant/plugin.json` + `mcp.json` (Agent Plugins 1.0: Copilot CLI, VS Code)
  - `plugins/outlook-assistant/.cursor-plugin/plugin.json` (Cursor, v3.14.0): no `mcpServers`, so Cursor uses `mcp.json`; points at `hooks/hooks-cursor.json`. Without it Cursor loads `.claude-plugin` and leaves `${user_config.*}` unexpanded (`test/plugin-manifests.test.js` checks it declares no servers).
  - `.claude-plugin/marketplace.json` (self-hosted Claude marketplace)
- **Versions:** never hand-edit versions or the pinned `npx …@x.y.z` launchers. `npm version <patch|minor>` runs `scripts/sync-version.js` (`server.json`, all three plugin manifests, `mcp.json` and the skill's `metadata.version`); at a prerelease only `server.json` moves and the plugin files stay on the last stable version (#456); `npm run version:check` reports drift; `test/plugin-manifests.test.js` fails on drift.
- **`userConfig`:** every option needs a `default` and must not be `sensitive`, so Cowork can load the plugin. Never put a client secret in any manifest. v3.14.0 adds `read_only` (maps to `OUTLOOK_READ_ONLY`, #271; the gate is `utils/read-only.js`, driven by the risk map) and `confirm_level` (read by the hook only, as `CLAUDE_PLUGIN_OPTION_CONFIRM_LEVEL`).
- **The Agent Plugins `plugin.json` schema is closed:** only `$schema`, `name`, `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` and `extensions` are allowed.
- **Server `instructions`** (`utils/server-instructions.js`, #271): the skill and hook must restate these hard rules, so change them together. The hard rules stay within the first 512 characters.
- **`requiresUserInteraction`** in `utils/risk-classes.js` publishes `_meta["anthropic/requiresUserInteraction"]` (`riskMeta`); only single-purpose tools whose every call reaches other people (`send-email`, `create-event`) get it.
- **Hook:** `hooks/outlook-gate.js`, run by `hooks/hooks.json` (Claude Code), `com.github.copilot/hooks/hooks.json` (Copilot CLI and VS Code, arg `copilot`) and `hooks/hooks-cursor.json` (Cursor, arg `cursor`). It classifies calls with the generated `hooks/risk-map.json` and fails closed: an unknown Outlook tool or action, unreadable input or an internal error asks. Confirmation level: `outward` (default) | `all-writes` | `off`, from `confirm_level` or the `OUTLOOK_CONFIRM_LEVEL` env var; an unknown value counts as `outward`. Keep every hook `timeout` at 30.

### Per-client hook facts (verified 2026-10-04)

| Client | Tool name the hook sees | Output the gate writes | When the hook fails or can't ask |
|---|---|---|---|
| Claude Code | `mcp__plugin_outlook-assistant_outlook__<tool>` | nested `hookSpecificOutput` (`permissionDecision: ask`, `additionalContext`) | `ask` overrides allow rules; in bypassPermissions mode Claude Code may auto-approve it (plugin README has an opt-in `permissions.ask` snippet); in `-p` an `ask` becomes a deny. `send-email`/`create-event` always ask via `requiresUserInteraction`, dry runs included |
| Copilot CLI (1.0.91) | `outlook-<tool>` | flat `permissionDecision`/`additionalContext` **and** the nested form | timeout lets the call through (fail open), hence 30 s; in `-p` an `ask` becomes "Denied by preToolUse hook (unable to ask user …)"; Copilot cloud agent treats `ask` as deny |
| VS Code (Local agent) | `mcp_<server prefix>_<tool>`, e.g. `mcp_outlook-assis_send-email`; matchers ignored | same file and output as Copilot CLI | per VS Code's source, shows the reason even for auto-approved tools; not checked by hand; timeout fails open |
| Cursor (CLI 2026.10.01) | `beforeMCPExecution`: bare tool name + `mcp_server_name` (e.g. `plugin-outlook-assistant-outlook`), arguments as a JSON string; `postToolUse`: `MCP:<tool>` | `{permission, user_message, agent_message}`, `{additional_context}`, `{}` for no opinion; always print JSON (invalid JSON blocks) | `failClosed: true`: a crash or timeout blocks. Cursor shows its generic "Run this MCP tool?" prompt without the reason; an `Mcp(...)` allow rule, `--force` or Run Everything runs the call without asking. Desktop app not checked |

In Copilot and Cursor modes the gate also fails closed on naming: any tool (or Cursor server) name containing "outlook" is treated as ours, and a call it can't place in the risk map asks. Clients without plugin settings (Copilot, VS Code, Cursor) take the level only from `OUTLOOK_CONFIRM_LEVEL` in the environment they start with. Results per client and model: `docs/cross-client-matrix.md`.

## When you add or change a tool or action

1. **Classify it** in the risk-class map (`utils/risk-classes.js`, #270) as `read`, `reversible`, `outward`, `destructive` or `persistent`, and spread `...toolMetadata(name, title)` into the definition. The `title` and all four annotation hints derive from it, and `test/utils/risk-classes.test.js` fails on any unclassified tool or action. `OUTLOOK_READ_ONLY` (#271) refuses every non-`read` call from it; if `action` is optional, set the map's `defaultAction` to the handler's default. Set `untrustedContent` if results carry other people's content (the hook's note follows it).
2. **Add any new `dryRun` preview to `DRY_RUN_ACTIONS`** in the same file, so the hook lets that preview through without asking.
3. **Regenerate the plugin copies:** run `node scripts/sync-risk-map.js` (the hook's `risk-map.json` and the skill's risk table), after adding, renaming or removing a text parameter too: the map lists them, because the hook reads 0 and false there as left out, as the server does (#299); `test/plugin-hooks.test.js` fails while either is stale.
4. **Add hook reason text** in `describe()` (`plugins/outlook-assistant/hooks/outlook-gate.js`, #283) for any new `outward`, `destructive` or `persistent` action. It must say exactly who is notified or what is lost; `test/plugin-hooks.test.js` fails on the generic fallback. The automatic-reply reason copies the server's schedule rules (`settings/schedule.js`), so change them together; `test/plugin-hook-auto-replies.test.js` compares the two. Every other action is run through the real handlers in `test/plugin-hook-server-match.test.js` (#299), which fails until a new action, export target or argument has a case there, or is listed as one the reason leaves out.
5. **Update the skill reference for that surface** under `plugins/outlook-assistant/skills/using-outlook-assistant/references/` (#282). A new Microsoft surface (OneDrive, To Do, Teams) gets its own reference file plus a row in the SKILL.md routing table. `test/plugin-skill.test.js` fails if the skill names a tool or action the server doesn't have.
6. **Keep the skill format portable:**
   - only the 6 Agent Skills frontmatter fields (`name`, `description`, `license`, `compatibility`, `metadata` with string values, `allowed-tools` as a string);
   - `name` equals the folder name;
   - SKILL.md under 500 lines, with the hard rules in the first screen;
   - links only to files inside the skill folder.
   `vally lint` (awesome-copilot's gate) and VS Code reject violations, and VS Code rejects them silently.
7. **Validate before committing plugin changes:**
   - `claude plugin validate --strict plugins/outlook-assistant`
   - `claude plugin validate --strict .claude-plugin/marketplace.json`
   - `npx @microsoft/vally-cli lint --strict plugins/outlook-assistant/skills/using-outlook-assistant`

## Tool design rules (all clients, not just one)

- Never hand-write annotation hints; get the risk class right for **every** action and `toolMetadata` derives them: `destructiveHint` = any `outward`, `destructive` or `persistent` action; `openWorldHint` = `untrustedContent` or any `outward`/`persistent` action; `idempotentHint` = read-only or the tool's `idempotent` flag.
- Keep descriptions to 1,024 characters or less, with the key fact first. VS Code truncates at 1,024 and Claude Code at 2,048. State facts and boundaries, never steer between tools ("instead of", "rather than", "prefer"); `test/tools-registry.test.js` enforces both.
- A tool or action that emails or notifies people gets a `dryRun` preview built with `dryRunResult` (`utils/safety.js`), saying exactly who would be told.
- Every array has `items`. Never put `oneOf`/`anyOf`/`allOf` at the root of an `inputSchema`. `test/schemas.test.js` enforces both and compiles every schema as JSON Schema 2020-12 (Ajv).
- Tool errors return `isError: true` via `toolError(message, { nextStep })` or `authRequiredError()` (`utils/tool-error.js`) and say what to do next. Protocol errors are thrown as `McpError` (JSON-RPC -32601 unknown method, -32602 unknown tool), never returned as results.
- From v3.15.0 (#285): `structuredContent` and the text block must each stand alone, because clients differ in which one the model sees.

## After a release

- Move the awesome-copilot listing to the new tag and SHA. Until it is approved, edit the open submission (github/awesome-copilot#6447; #4455 was closed as stale after a maintainer question went unanswered, so reply to maintainer comments there within days); after approval, open a PR to `plugins/external.json` there.
- Directory listings and how they refresh: `docs/promotion/marketplace-listings.md` (gitignored, local only).
