---
title: "How to Connect Outlook to Your AI Assistant"
description: "Set up Outlook Assistant so your AI assistant can read and manage your email, calendar, and contacts."
tags: [outlook-assistant, getting-started, how-to]
---

# How to Connect Outlook to Your AI Assistant

Connect your Microsoft 365 or Outlook.com account so your AI assistant can search emails, manage your calendar, and work with contacts on your behalf.

## Install Outlook Assistant

If you use the plugin in Claude Code, GitHub Copilot, Cursor or Hermes Agent (see [Install the Plugin](#install-the-plugin-claude-code-github-copilot-cursor)), skip this step: the plugin runs a pinned version of the server with `npx`.

Otherwise, you need Node.js 18.18 or later. The examples in [Add to Your AI Tool](#add-to-your-ai-tool) run the server with `npx`, which downloads it for you, so you can go straight to the next section.

To start the auth server for [browser sign-in](#browser-redirect-flow-alternative), you need a copy of your own. Install the package globally:

```bash
npm install -g @littlebearapps/outlook-assistant
```

`npx` runs a global copy if it finds one, even an old one, so keep it updated with `npm install -g @littlebearapps/outlook-assistant@latest`.

Or clone and install locally:

```bash
git clone https://github.com/littlebearapps/outlook-assistant.git
cd outlook-assistant
npm install
```

## Register an Azure App

Outlook Assistant needs an Azure app registration to access the Microsoft Graph API. This is free and takes about 10 minutes.

Follow the full walkthrough in the [Azure Setup Guide](../../guides/azure-setup.md), or the short version:

1. Go to [Azure Portal → App registrations](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade)
2. Click **New registration**. Under **Supported account types**, select **Any Entra ID Tenant + Personal Microsoft accounts** (older pages: **Accounts in any organizational directory and personal Microsoft accounts**). Leave the redirect URI empty for device code sign-in (the default). *Browser flow only:* choose the platform **Web** and enter `http://localhost:3333/auth/callback`
3. Copy the **Application (client) ID** from the app's **Overview** page. *Browser flow only:* under **Certificates & secrets**, also create a client secret and copy its **Value** (not the Secret ID). The default device code sign-in doesn't use a secret.
4. Under **Authentication** > **Add Redirect URI** (older pages: **Add a platform**) > **Mobile and desktop applications** — check `https://login.microsoftonline.com/common/oauth2/nativeclient`
5. Under **Authentication** > **Settings** (older pages: **Advanced settings**) — turn on **"Allow public client flows"** and click **Save**
6. Under **API permissions**, add these Microsoft Graph **delegated** permissions:
   - `offline_access` — refresh tokens between sessions
   - `User.Read` — basic profile
   - `Mail.Read`, `Mail.ReadWrite`, `Mail.Send` — email operations
   - `Calendars.Read`, `Calendars.ReadWrite` — calendar operations
   - `Contacts.Read`, `Contacts.ReadWrite` — contact management
   - `MailboxSettings.ReadWrite` — settings, categories, auto-replies
   - `People.Read` — people search

**Optional** (work/school accounts only):
   - `Mail.Read.Shared` — shared mailbox read access
   - `Mail.ReadWrite.Shared` — shared mailbox writes (move/categorise/flag/mark-read)
   - `Mail.Send.Shared` — send and draft as a shared mailbox (`OUTLOOK_SHARED_MAILBOX=send` only)
   - `Place.Read.All` — full meeting room list (requires admin consent; the server doesn't request it at sign-in yet, [#337](https://github.com/littlebearapps/outlook-assistant/issues/337))

   The three `.Shared` scopes are only requested when you opt in with `OUTLOOK_SHARED_MAILBOX` — see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md).

> **Common mistake**: If you create a client secret, copy its **Value**, not the Secret ID. Using the wrong one causes `AADSTS7000215` errors.

## Add to Your AI Tool

Which install suits you, and what each client supports, is summarised in [Supported Clients and Their Limits](supported-clients.md).

### Install the Plugin (Claude Code, GitHub Copilot, Cursor)

The plugin runs the server and adds two safety layers the server can't provide on its own: the `using-outlook-assistant` skill, which teaches your assistant the safety rules, and a hook that asks you before anything that reaches other people, deletes something, keeps acting or exports email to a file.

- **Claude Code:**

  ```bash
  claude plugin marketplace add littlebearapps/outlook-assistant
  claude plugin install outlook-assistant@littlebearapps
  ```

  Claude Code asks for the plugin's settings when you enable it, including your client ID and the hook's **Confirmation level**.

- **GitHub Copilot CLI:**

  ```bash
  copilot plugin marketplace add littlebearapps/outlook-assistant
  copilot plugin install outlook-assistant@littlebearapps
  ```

  Start Copilot in a folder it trusts: version 1.0.129 didn't run the hook in an untrusted one. VS Code's Copilot agent reads the same plugin; that hasn't been checked by hand yet.

- **Cursor** (v3.14.0 or later): Cursor loads `plugins/outlook-assistant` as a Cursor plugin. In Cursor CLI, pass it with `--plugin-dir`. The v3.13.0 plugin can't sign in from Cursor (`AADSTS900023`); use the manual `.cursor/mcp.json` from the [README](../../../README.md#3-configure-your-mcp-client) instead.

- **Hermes Agent** (0.21.5 or later; plugin v3.14.5 or later): install two plugins, the server and skill, then the safety checks:

  ```bash
  hermes plugins install littlebearapps/outlook-assistant/plugins/outlook-assistant --enable
  hermes plugins install littlebearapps/outlook-assistant/plugins/outlook-assistant-guard --enable
  ```

  Start a new session afterwards, and give your client ID when you sign in. The guard has its own `confirm_level` setting: see [Hermes Agent](supported-clients.md#hermes-agent).

Copilot and Cursor have no plugin settings, so give your client ID when you sign in (see [Clients That Can't Set Environment Variables](#clients-that-cant-set-environment-variables)), and set the hook's confirmation level with the `OUTLOOK_CONFIRM_LEVEL` environment variable.

The sections below add the server by hand instead. That works in any MCP client, but you get the server's own checks without the plugin's hook.

### Claude Desktop

Open **Settings > Developer > Edit Config** and add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "outlook": {
      "command": "npx",
      "args": ["-y", "@littlebearapps/outlook-assistant"],
      "env": {
        "OUTLOOK_CLIENT_ID": "your-client-id"
      }
    }
  }
}
```

Save the file, then quit and reopen Claude Desktop.

### Claude Code

Add with the CLI:

```bash
claude mcp add outlook \
  -e OUTLOOK_CLIENT_ID=your-client-id \
  -- npx -y @littlebearapps/outlook-assistant
```

Or add to `.mcp.json` in your project folder:

```json
{
  "mcpServers": {
    "outlook": {
      "command": "npx",
      "args": ["-y", "@littlebearapps/outlook-assistant"],
      "env": {
        "OUTLOOK_CLIENT_ID": "your-client-id"
      }
    }
  }
}
```

### Other MCP Clients

Any MCP-compatible client can use Outlook Assistant, including VS Code, Cursor, Windsurf, Codex CLI and Gemini CLI (the [README](../../../README.md#3-configure-your-mcp-client) has config snippets for several). Set the command to `npx -y @littlebearapps/outlook-assistant` and pass the environment variables in the client's `env` settings. The MCP server doesn't read a `.env` file.

If your client supports Agent Skills, you can also copy the skill folder, `plugins/outlook-assistant/skills/using-outlook-assistant/`, to wherever it loads skills from.

`OUTLOOK_CLIENT_SECRET` is only used by the [browser redirect flow](#browser-redirect-flow-alternative). If you sign in that way, set it here as well as for the auth server: the MCP server needs it to renew your session about once an hour. With device code sign-in (the default) the examples above work as pasted and set just `OUTLOOK_CLIENT_ID`.

**If you aren't in Melbourne, set your time zone.** Add `OUTLOOK_DEFAULT_TIMEZONE` to the `env` settings with an IANA name such as `Europe/London`. Dates are read and shown in that zone, and the default is `Australia/Melbourne`.

### Clients That Can't Set Environment Variables

Some clients, such as the GitHub Copilot, Cursor and Hermes Agent plugins, install the server with a fixed configuration and give you nowhere to enter `OUTLOOK_CLIENT_ID`. In that case, give the client ID to your AI assistant when you sign in:

> "Connect to my Outlook account. My Azure Application (client) ID is 00000000-0000-0000-0000-000000000000"

Your AI assistant calls the `auth` tool with `action: authenticate, clientId: <your ID>`. If you don't mention the ID, sign-in reports that `OUTLOOK_CLIENT_ID` is not configured and your assistant should ask you for it.

- The ID is saved to `~/.outlook-assistant-config.json` (owner read/write only) and used from then on, including for token refresh, without restarting the server. It identifies your app registration and isn't a secret.
- Only device code sign-in works this way. The browser flow also needs the client secret, in the environment of both the auth server and the MCP server.
- `OUTLOOK_CLIENT_ID` takes precedence when it's set. If it holds a different ID, the `auth` tool refuses the new one rather than saving an ID that would be ignored. Change or remove the environment variable instead.
- `auth action=about` shows whether the client ID comes from the environment or the saved file (never the ID itself). To forget a saved ID, delete `~/.outlook-assistant-config.json`.

Optional settings such as `OUTLOOK_AUTH_AUDIENCE`, the send safety belts and `OUTLOOK_SHARED_MAILBOX` go in the same `env` block — see the [README's environment variables table](../../../README.md#environment-variables).

### Trying It Out Safely

For your first sessions, consider adding `"OUTLOOK_READ_ONLY": "true"` to the `env` block (in the Claude Code plugin, turn on **Read-only mode** instead). Your assistant can then search and read mail, calendar and contacts, but every call that would change something (sending, drafting, moving, flagging, deleting, rules, settings, saving attachments or exports) is refused before it runs, and nothing is changed. Signing in still works. `auth action=about` shows whether read-only mode is on. Remove the setting and restart the server when you're ready to let it act for you.

## Authenticate for the First Time

### Device Code Flow (Recommended)

The device code flow works everywhere — no auth server, no SSH tunnels, no port forwarding. Ideal for remote, headless, and standard setups alike.

> **Azure prerequisite**: **"Allow public client flows"** must be on for your app (step 5 in [Register an Azure App](#register-an-azure-app)).

1. Ask your AI assistant to authenticate:

> "Connect to my Outlook account"

Your AI assistant will call the `auth` tool with `action: authenticate`. You'll receive a short code and a URL.

2. Visit the URL shown (usually https://login.microsoft.com/device) in a **private/incognito browser window**, on any device — it doesn't need to be the same machine running Outlook Assistant.

> **Tip**: Use incognito/private browsing to avoid cached sessions from previous OAuth flows interfering with device code sign-in.

3. Enter the code, sign in with your Microsoft account, and grant permissions.

> **Using a passkey?** On Microsoft's email page, type your email address and select **Next**, then use your passkey on the page after that. If you pick a passkey suggested on the email page itself, Microsoft can lose track of your code and send you to a page saying it "could be a sign of a phishing attempt", or "This is not the right page", with sign-in unfinished. This can happen with any password manager. If it does, open the URL again in a private window and enter the same code; it lasts about 15 minutes. If your assistant is already waiting on `device-code-complete`, leave it waiting. More in [Common Connection Problems](verify-your-connection.md#common-connection-problems).

4. Tell your AI assistant you've completed sign-in. It will call `auth` with `action: device-code-complete` to finish authentication. Tokens are saved to `~/.outlook-assistant-tokens.json`.

> The server normally saves the code so you can finish after a restart. If the reply says it couldn't save the code, complete step 4 before the server restarts.

### Browser Redirect Flow (Alternative)

If you prefer the traditional OAuth browser redirect (e.g. for localhost development):

> **Azure prerequisite**: Your app needs a **Web** redirect URI, `http://localhost:3333/auth/callback`, and a client secret. If you didn't add the URI when you registered the app, go to Azure Portal > App registrations > your app > **Authentication** > **Add Redirect URI** (older pages: **Add a platform**) > **Web** and enter it exactly as shown. Without it, Microsoft stops sign-in with `AADSTS50011`.

1. Start the auth server. From a source checkout:

```bash
npm run auth-server
```

From a global npm install:

```bash
node "$(npm root -g)/@littlebearapps/outlook-assistant/outlook-auth-server.js"
```

> **Important**: The auth server needs `OUTLOOK_CLIENT_ID` and `OUTLOOK_CLIENT_SECRET` environment variables. Either:
> - Create a `.env` file in the directory you start it from (copy from `.env.example`), or
> - Export the variables in your shell before running the command
>
> **The MCP server needs `OUTLOOK_CLIENT_SECRET` too**, in your MCP client's `env` block. The auth server uses the secret to sign you in; the MCP server uses it to renew the session about once an hour, whether or not the auth server is running. If only the auth server has it, tools stop working after about an hour.
>
> Use the same Azure app as the MCP server. If the client IDs differ, the auth server refuses the sign-in link.
>
> The `outlook-assistant` command itself only accepts `--version` and `--help`, so `npx @littlebearapps/outlook-assistant auth-server` exits with an error.
>
> The browser flow requests the configured scopes with no fallback. If you've enabled `OUTLOOK_SHARED_MAILBOX`, use the device code flow instead.

2. Ask your AI assistant:

> "Connect to my Outlook account using browser auth"

Your AI assistant will call the `auth` tool with `action: authenticate, method: browser` and return a URL.

3. Open the URL in your browser, sign in, and grant permissions. Finish within 10 minutes of opening it; after that you'll see "Invalid Request" and need to open it again. After granting access, the browser redirects to `localhost:3333` and tokens are saved automatically to `~/.outlook-assistant-tokens.json`.

4. You can stop the auth server after authentication succeeds. The MCP server renews the session itself, with its own copy of the client secret.

## Understanding the Processes

| Process | Purpose | When to run |
|---------|---------|-------------|
| **MCP server** (`index.js`) | Handles all 22 Outlook tools | Always — your MCP client starts it automatically |
| **Auth server** (`outlook-auth-server.js`) | Handles browser OAuth redirect flow | Only if using `method=browser` during authentication |

**Key points:**
- With **device code flow** (default), you only need the MCP server — no auth server needed at all.
- The **auth server** is only required for the browser redirect flow. It runs on port 3333 to receive the OAuth callback.
- After a **browser** sign-in, the MCP server renews the session, not the auth server, so both need `OUTLOOK_CLIENT_SECRET`. Device code sign-ins need no secret.
- **Tokens refresh automatically** on the next tool call once the access token is within five minutes of expiry or has expired. After about 90 days of inactivity you may need to sign in again.

## Verify It's Working

Ask your AI assistant:

> "Check my Outlook connection status"

The `auth` tool is called with `action: status`. You should see "Authenticated and ready" with the time until the token expires. To confirm which mailbox is connected, ask for the server info (`auth` with `action: about`).

Then try a simple read:

> "Show me my last 5 emails"

If you see your recent emails, everything is connected.

## Troubleshooting

| Problem | Solution |
|---------|----------|
| "OUTLOOK_CLIENT_ID is not configured" | Set `OUTLOOK_CLIENT_ID` in your client's `env` block, or give your assistant the Application (client) ID so it can call `auth action=authenticate clientId=<id>` (see [Clients That Can't Set Environment Variables](#clients-that-cant-set-environment-variables)) |
| Device code sign-in fails with `invalid_client` or `AADSTS7000218` | Turn on **"Allow public client flows"** for your Azure app and save (step 5 in [Register an Azure App](#register-an-azure-app)). You don't need a client secret |
| `AADSTS7000215` (invalid secret) | Browser flow only: use the secret **Value**, not the Secret ID |
| A tool says `OUTLOOK_CLIENT_SECRET` is not set, wasn't accepted or has expired | Browser flow only: set the current secret's **Value** in your MCP client's `env` block (not only for the auth server) and restart the server. You don't need to sign in again |
| `AADSTS50011` (redirect URI mismatch) | Browser flow only: add the **Web** redirect URI `http://localhost:3333/auth/callback` to your Azure app |
| Auth server says "Different Client ID" | Give the auth server the same `OUTLOOK_CLIENT_ID` as the MCP server, and that app's secret, then restart it |
| `EADDRINUSE :3333` | Run `npx kill-port 3333` then restart the auth server |
| Auth URL doesn't open | Browser flow only: start the auth server first (`npm run auth-server` from source). The default device code flow uses the URL shown with your code (usually `login.microsoft.com/device`) and needs no auth server |
| `unrecognised argument` when starting the server | The `outlook-assistant` command only accepts `--version` and `--help`; see the browser-flow steps above for starting the auth server |
| Permissions error after login | Check API permissions in Azure Portal and grant admin consent if required |
| Token file not found | Tokens are stored at `~/.outlook-assistant-tokens.json` — check the file exists after auth |

## Related

- [Azure Setup Guide](../../guides/azure-setup.md) — app registration, permissions and client secret
- [Verify Your Connection](verify-your-connection.md) — check auth status and re-authenticate
- [Supported Clients and Their Limits](supported-clients.md) — what the skill and safety hook do in each client
- [Find Emails](../email/find-emails.md) — your first search after connecting
- [Tools Reference](../../quickrefs/tools-reference.md) — all 22 tools with parameters
