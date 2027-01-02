---
title: "How to Verify Your Outlook Connection"
description: "Check your authentication status, re-authenticate after token expiry, and confirm which account is connected."
tags: [outlook-assistant, getting-started, how-to]
---

# How to Verify Your Outlook Connection

Check whether Outlook Assistant is authenticated, see which account is connected, and re-authenticate when tokens expire.

## Check Authentication Status

Ask your AI assistant:

> "Check my Outlook auth status"

The `auth` tool is called:

```
tool: auth
params:
  action: status
```

`status` checks the local session without contacting Graph. After a 401 the next call can renew the token early, at most once every ten minutes per server process for that sign-in. If `status` says Graph refused the token and Microsoft refused renewal, sign in again with `auth action=authenticate`. If the sign-in service is temporarily unavailable, wait a minute and retry. After a 401, the server can keep using an unexpired token during that wait. If Graph refuses the replacement too, try `auth action=about` to check the mailbox. If the refusal persists, use `auth action=authenticate force=true`.

A healthy response reads "Authenticated and ready" with roughly how many minutes the current access token has left. If the access token has expired but the refresh token is still valid, it's refreshed automatically. If Microsoft rejects an expired session with `invalid_grant`, the tool says "Not authenticated". Sign in again.

To see **which account** is connected and **which permissions** were granted, use `action: about` (below).

![Auth tool status output showing authenticated user](../../assets/screenshots/verify-your-connection-01.png)

## Re-authenticate After Token Expiry

Tool calls renew tokens within five minutes of expiry. If a tool says "Authentication required", check `auth action=status` first. For a temporary failure, wait a minute and retry. If it names `OUTLOOK_CLIENT_SECRET`, fix that setting. If you're signed out, use `auth action=authenticate`. Add `force: true` only when you want to start over and replace a session.

1. To replace a session, ask your AI assistant to start a fresh sign-in.

> "Re-authenticate my Outlook account"

```
tool: auth
params:
  action: authenticate
  force: true
```

2. By default, this uses the **device code flow** — you'll get a code to enter at the URL shown (usually `login.microsoft.com/device`). No auth server needed. Use a private window, type your email address and select **Next** (don't pick a suggested passkey on that page); if sign-in doesn't finish, see [Common Connection Problems](#common-connection-problems).

3. After signing in, tell your AI assistant to complete the flow:

```
tool: auth
params:
  action: device-code-complete
```

> **Alternative**: For browser redirect flow, add `method: browser` to step 1 and start the auth server first.

## Check Server Information

To see the server version and capabilities:

> "Show Outlook Assistant server info"

```
tool: auth
params:
  action: about
```

The report includes the server version and a diagnostics table.

- **Mailbox** shows the name and address when the mailbox check succeeds. **Client ID** tells you where the ID is set. **Audience** can show your tenant ID.
- **Tools** and **Modules** give the tool count and module names. Check **Timezone**, **Test Mode** and **Read-only mode** here too.
- **Session limits** says “Unlimited” when no limits are set. Otherwise it lists `send-email`, `draft`, `create-event` and `manage-rules`. For each positive limit you see how many calls you've used and what counts. A `manage-event` update counts as `create-event` if it adds attendees or may send previously unsent invitations. A zero or invalid limit shows as BLOCKED.
- **Recipient Allowlist** shows every entry in `OUTLOOK_ALLOWED_RECIPIENTS` when set. If either the allowlist or session limits are missing, the report gives setup advice.
- **Shared mailboxes** shows the configured mode and, when enabled, the status of the requested shared permissions. In `read` mode the server refuses changes even if you have write permission. **Send-as mailboxes** counts valid addresses in `OUTLOOK_SEND_AS_MAILBOXES` and warns about invalid entries.
- **Scopes** counts the configured permissions. Below the table you can compare the configured and granted lists.

**Bug reports are public.** `about` leaves out tokens, but the mailbox and full recipient allowlist can identify people. Copy just the version and relevant settings. Remove names, email addresses, allowlist entries, message text, file paths and IDs, including your client ID and tenant ID. Paths can reveal your username. Check `OUTLOOK_DEBUG` logs too, even though the server masks email addresses and long IDs.

## Check the Plugin's Safety Hook

Use an interactive session with the plugin enabled (both plugins in Hermes Agent) and the default confirmation level. Copy this request exactly.

> Check the Outlook Assistant hook. Call only Outlook Assistant's `folders` tool, once, with exactly `{"action": "delete", "folderName": "Inbox", "dryRun": false}`. Make the real call. Do not look up a folder, use a `folderId` or path, or try another call. Stop after the first prompt or refusal.

**Decline any prompt.** The server refuses the literal name `Inbox` before sign-in, even without the hook. An ID or path could select a different folder also named Inbox. Don't follow the refusal's suggestion to try one. A dry run skips the hook's prompt.

- **Prompt with the hook's reason** — the hook ran. In Claude Code, Copilot CLI or the Hermes terminal, look for `Outlook Assistant: Deletes the folder «Inbox» with every email and subfolder in it. Deleted folders may not be recoverable.`
- **Prompt without the reason** — this may be the client's own check. Cursor CLI shows “Run this MCP tool?” even when the hook runs. The prompt alone can't confirm the hook ran.
- **No prompt, then `Cannot delete protected folder "Inbox".`** — the server stopped the call. The hook may be absent, disabled or auto-approved. Read-only mode can stop the call even earlier. If the assistant never called the tool, the check is inconclusive.

Check the plugin, confirmation level and any automatic approvals. In Copilot CLI use a trusted folder. In Hermes check that `outlook-assistant-guard` is enabled. A manual MCP configuration alone has no hook. See [Supported Clients and Their Limits](supported-clients.md).

## Common Connection Problems

| Symptom | Cause | Fix |
|---------|-------|-----|
| `auth action=status` says "Not authenticated" | No usable session | Run `auth action=authenticate` or follow the [initial setup](connect-outlook-to-claude.md) |
| A tool returns "Authentication required." | Signed out, renewal refused or Graph returned a 401. Test mode has its own sign-in | Run `auth action=status` first and follow its advice. If you meant to use your real mailbox, remove `USE_TEST_MODE=true` and restart |
| Auth succeeds but API calls fail with 403 | Insufficient permissions | Add missing permissions in [Azure Portal](https://portal.azure.com), then re-authenticate with `force: true` to pick up new scopes. `auth action=about` lists what was granted |
| "Shared-mailbox support is turned off" | `OUTLOOK_SHARED_MAILBOX` isn't set | Set it, restart, and re-authenticate with `force: true` — see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md) (work/school accounts only) |
| "AADSTS700082" | Refresh token expired (>90 days inactive) | Re-authenticate with `force: true` |
| A tool says `OUTLOOK_CLIENT_SECRET` is not set for this MCP server, wasn't accepted or has expired | Browser flow only: the MCP server renews the session with the client secret, about once an hour. The auth server's copy doesn't count. Before v3.14.7 this showed as "Authentication required." | Set the secret's **Value** in your MCP client's `env` block and restart the server. The session is kept, so you don't need to sign in again. Or sign in with a device code, which needs no secret |
| "AADSTS7000215" or "AADSTS7000222" | Client secret is wrong (using Secret ID instead of Value) or has expired | Check [Azure Setup Guide — Client Secret](../../guides/azure-setup.md#4-create-a-client-secret) |
| "Need admin approval" during OAuth | Organisation requires admin consent | Ask your IT admin to grant consent — see [Admin Consent](../../guides/azure-setup.md#for-workschool-accounts-admin-consent) |
| Token file exists but authentication fails | Renewal can fail during an outage or after a client ID change | Run `auth action=status` first. For a temporary failure, wait a minute and retry. If the client ID changed, restore the original ID to keep the session. To replace it, run `auth action=authenticate` with `force: true` and finish signing in. You don't need to delete the file |
| The saved sign-in couldn't be read (for example, `EACCES` or `EISDIR`) | File or permissions problem (`TOKEN_FILE_UNREADABLE` internally) | For `EISDIR`, `~/.outlook-assistant-tokens.json` is a folder. Move the folder aside or correct the Docker mount. Neither changing permissions nor `force: true` fixes a folder at that path. For `EACCES`, check the file's owner and permissions for the server account, then retry. If the file is still unreadable and there is no cached session, use `auth action=authenticate` with `force: true` only to replace the saved sign-in |
| Auth server says "Microsoft Graph API credentials are not set" (a "Configuration Error" page) | Auth server does not have env vars | Create a `.env` file in the directory you start it from, or export `OUTLOOK_CLIENT_ID`/`OUTLOOK_CLIENT_SECRET` in your shell — see [Connect guide](connect-outlook-to-claude.md#authenticate-for-the-first-time) |
| Device code "invalid_client" | Public client flows not enabled | Enable "Allow public client flows" in Azure Portal > App registrations > Authentication > Advanced settings |
| "No pending device code flow" | You haven't requested a code, or the server restarted after it couldn't save the code or after a cancelled call finished signing you in | Check `action: status` first: you may already be signed in. If not, call `auth` with `action: authenticate` |
| After device code sign-in, a page says it "could be a sign of a phishing attempt" or "This is not the right page" (its address ends in `nativeclient` or `wrongplace`) | Usually sign-in didn't finish. If you pick a personal account's passkey on Microsoft's email page, Microsoft loses track of the code and sends you to an address registered on your Azure app. That is normally this blank Microsoft page; if other apps share the registration, it can be one of theirs | Close the tab and call `device-code-complete`. If it keeps waiting, leave it running, open `login.microsoft.com/device` again, enter the same code (it lasts about 15 minutes), type your email address and select **Next**. You can use the passkey on the page after that. If the code has expired or the call returned an error, get a new one with `action: authenticate` |
| Device code sign-in redirects to localhost | Cached browser session interfering with device code flow | Use a **private/incognito browser window** for `login.microsoft.com/device` |
| `device-code-complete` hangs silently | The tool is polling Microsoft (not a permission prompt) — sign-in may not have completed | Leave it waiting, open `login.microsoft.com/device` in a private window and enter the same code again. If you already pressed Escape, the server may still be polling: once you've signed in, call `auth` with `action: status`. If it says you're not signed in, get a new code |
| `search-emails` returns no results | The search is scoped to one folder (the inbox by default), or a `searchExpression` across all folders for mail that is in Deleted Items or Junk Email | Try `searchAllFolders: true`, or the `subject`, `from`, `to`, `receivedAfter` filters — see [Known Limitations](../../../README.md#known-limitations) |

## Tips

- Tokens refresh automatically on the next tool call once the access token is within five minutes of expiry or has expired.
- To switch Microsoft accounts, use `force: true` and finish only the new code. Without `force` or `clientId`, the server keeps a working session and starts no sign-in. The current account stays signed in until a sign-in finishes. A call already waiting on the old code can still finish first. If a code is discarded, check the sign-in the server kept with `auth action=status`. If a code replaces a sign-in completed while it was pending, check the mailbox with `auth action=about`.
- After adding permissions or turning on `OUTLOOK_SHARED_MAILBOX`, re-authenticate with `force: true`: a refresh only requests the original grants plus `offline_access`. `about` shows the latest list Microsoft returned
- The token file at `~/.outlook-assistant-tokens.json` contains sensitive credentials — don't share or commit it

## Frequently Asked Questions

### How often do I need to re-authenticate?

Rarely. Access tokens expire after about 1 hour, but the MCP server automatically refreshes them using the refresh token stored in `~/.outlook-assistant-tokens.json`. Refresh tokens last up to 90 days of inactivity. You only need to manually re-authenticate if:

- You have not used Outlook Assistant for more than 90 days
- You changed your Microsoft account password
- You switched to a different client ID (another Azure app registration)
- An admin revoked your app's consent

An expired client secret (browser flow only) doesn't need a new sign-in: create a new secret, update `OUTLOOK_CLIENT_SECRET` for both the MCP server and the auth server, and restart the MCP server.

### Can I use Outlook Assistant on multiple computers?

Yes, but each computer needs its own authentication. The token file (`~/.outlook-assistant-tokens.json`) is stored locally and is not shared between machines. Run through the [authentication steps](connect-outlook-to-claude.md#authenticate-for-the-first-time) on each computer.

Your Azure app registration and client credentials (`OUTLOOK_CLIENT_ID`/`OUTLOOK_CLIENT_SECRET`) are the same across all computers — only the token file differs. If you gave the client ID to the `auth` tool instead of setting `OUTLOOK_CLIENT_ID`, it's saved per computer in `~/.outlook-assistant-config.json`, so pass it again (`auth action=authenticate clientId=<id>`) on each new machine.

### What is the auth server and do I need it running all the time?

No. The auth server (port 3333) is only needed if you use the **browser redirect** auth flow (`method=browser`). With the default **device code flow**, you don't need the auth server at all. See [Understanding the Processes](connect-outlook-to-claude.md#understanding-the-processes) for details.

### My client secret is expiring soon — how do I rotate it?

See [When Your Secret Expires](../../guides/azure-setup.md#when-your-secret-expires) in the Azure Setup Guide.

## Related

- [Connect Outlook to Your AI Assistant](connect-outlook-to-claude.md) — initial setup walkthrough
- [Find Outlook Emails with Your AI Assistant](../email/find-emails.md) — your first search after connecting
- [Supported Clients and Their Limits](supported-clients.md) — what the skill and safety hook do in each client
- [Azure Setup Guide](../../guides/azure-setup.md) — app registration and permissions
- [Tools Reference — auth](../../quickrefs/tools-reference.md#authentication-1-tool) — full parameter reference
