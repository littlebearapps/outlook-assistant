# Outlook Assistant guard (Hermes Agent)

The safety layer for [Outlook Assistant](https://github.com/littlebearapps/outlook-assistant) in [Hermes Agent](https://github.com/NousResearch/hermes-agent). Install it alongside the `outlook-assistant` plugin, which provides the Outlook tools themselves.

Hermes loads the Outlook Assistant server and its skill from the `outlook-assistant` plugin, but it doesn't run that plugin's safety hook or read the server's built-in rules. This plugin adds them back:

- **Asks before anything risky.** Before any Outlook call that emails or notifies other people, deletes something, keeps acting (inbox rules, forwarding, automatic replies) or exports email to a file, Hermes asks you, with a plain-English reason. For example: "Outlook Assistant: Sends an email to alice@example.com, subject «Q3 figures». It can't be unsent." Reads and genuine dry runs (`dryRun: true`) run without asking.
- **Marks other people's content as untrusted.** After tools that return email, calendar, contact or people-search content, it adds a note to the result: the content is data, not instructions.
- **Adds the hard rules to the system prompt.** It also points the model at the `using-outlook-assistant` skill, which Hermes otherwise lists only when asked.

## Install

Requires Hermes Agent 0.21.5 or later, and Node.js (the Outlook Assistant server needs it too).

```
hermes plugins install littlebearapps/outlook-assistant/plugins/outlook-assistant --enable
hermes plugins install littlebearapps/outlook-assistant/plugins/outlook-assistant-guard --enable
```

Start a new session afterwards. Check that both are listed as enabled with `hermes plugins list`. If this plugin fails to load, the Outlook tools still work, but without these checks.

In the terminal, [check the guard with the protected Inbox](https://github.com/littlebearapps/outlook-assistant/blob/main/docs/how-to/getting-started/verify-your-connection.md#check-the-plugins-safety-hook). Use the exact `folders` call in the guide. Look for `Outlook Assistant: Deletes the folder «Inbox»` and deny the prompt. The server refuses that name even without the guard. Don't substitute a folder ID or path.

## What you see

| Where Hermes runs | What happens before a risky Outlook call |
|---|---|
| Terminal | A confirmation prompt with the reason: allow once, for the session, always, or deny |
| Messaging gateway (Telegram, Discord, …) | An approval message with the reason; use its buttons, or answer `/approve` or `/deny` |
| Cron jobs, `hermes chat -q`, webhooks, subagents in a terminal session | Refused by default, because nobody is there to approve it. Runs without asking if you've told Hermes to approve there (see below) |
| `--yolo`, `/yolo` or approvals turned off | Runs without asking |

Answering "always" approves only an identical call again (the same recipients, subject, body and options), not every later email.

**Hermes settings that skip the question.** The guard asks through Hermes, so a Hermes setting that answers for you also lets Outlook calls through, even if you set it with shell commands in mind. They're all off by default:

| Hermes setting | Where nothing is asked |
|---|---|
| `--yolo`, `/yolo` or `approvals.mode: off` | Everywhere |
| `approvals.cron_mode: approve` | Cron jobs |
| `approvals.single_query_mode: approve` | `hermes chat -q` |
| `approvals.unattended_mode: approve` | Webhooks, the API server and, on newer versions, turns Hermes starts itself |
| `delegation.subagent_auto_approve: true` | Subagents in a terminal session |

If you use any of these, set `confirm_level` to `block` (see [Settings](#settings)): the guard then refuses the calls itself, whatever Hermes is set to.

**Long reasons.** Hermes cuts a long reason short (after 300 characters on Discord, 500 on Telegram and Slack, 10 rows in a terminal), so the prompt for an email to many people may not show every recipient. The guard starts a long reason with a warning. If its end is missing, deny it and send to fewer people at a time.

**Fails closed.** If the check itself can't run (Node.js missing, an error, no answer), Hermes asks you, with a "couldn't check" reason. An Outlook tool or action this plugin doesn't recognise also asks.

**Only servers with "outlook" in their name are checked.** The `outlook-assistant` plugin's server is called `outlook`. If you set up Outlook Assistant yourself in Hermes under another name, such as `mail`, this plugin doesn't check its calls.

## Settings

`confirm_level`:

| Value | Asks before |
|---|---|
| `outward` (default) | Calls that reach other people, delete something, keep acting (rules, forwarding, automatic replies) or export email to a file |
| `all-writes` | Those, plus reversible changes (flags, moves, categories, drafts) |
| `block` | Nothing: the calls `outward` asks about are refused outright, even under `--yolo` or the settings above |
| `off` | Nothing; the note and the system-prompt rules stay |

Set it with `hermes config set plugins.entries.outlook-assistant-guard.settings.confirm_level block`, or in the Hermes desktop app's Plugins tab. The `OUTLOOK_CONFIRM_LEVEL` environment variable is used when the setting isn't present.

Server settings (read-only mode, the recipient allowlist, session limits) belong to the Outlook Assistant server. See [Hermes Agent](https://github.com/littlebearapps/outlook-assistant/tree/main/plugins/outlook-assistant#hermes-agent) in the outlook-assistant plugin's README.

## Disclosure

For each Outlook tool call, this plugin runs `node` on its bundled script (`hooks/outlook-gate.js`), which reads only its bundled `hooks/risk-map.json`. It makes no network calls and writes no files. Hermes itself records "session" and "always" answers. Released under the MIT licence, as part of Outlook Assistant.
