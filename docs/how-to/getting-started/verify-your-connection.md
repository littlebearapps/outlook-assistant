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

`status` checks the local session without contacting Graph. After a 401 the next call can renew the token early, at most once every ten minutes per server process for that sign-in. If `status` says Graph refused the token and Microsoft refused renewal, sign in again with `auth action=authenticate`. If the sign-in service is temporarily unavailable, wait a minute and retry. If Graph refuses the replacement too, try `auth action=about` to check the mailbox. If the refusal persists, use `auth action=authenticate force=true`.

A healthy response reads "Authenticated and ready" with roughly how many minutes the current access token has left. If the access token has expired but the refresh token is still valid, it's refreshed automatically. If Microsoft rejects an expired session with `invalid_grant`, the tool says "Not authenticated". Sign in again. If Microsoft's sign-in service can't be reached or is having problems, the tool says you're still signed in: wait a minute and retry instead of signing in again.

To see **which account** is connected and **which permissions** were granted, use `action: about` (below).

![Auth tool status output showing authenticated user](../../assets/screenshots/verify-your-connection-01.png)

## Re-authenticate After Token Expiry

Tool calls renew tokens within five minutes of expiry. You rarely need to manually re-authenticate. If a tool says "Authentication required" or "Not authenticated", re-authenticate (if it says you're still signed in, wait and retry; if it names `OUTLOOK_CLIENT_SECRET`, fix that setting instead):

1. Ask your AI assistant:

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

This returns:

- the server version and tool count
- the connected **mailbox** (display name and address)
- timezone, test mode, the safety belts with a setup hint if they're off, and whether read-only mode (`OUTLOOK_READ_ONLY`) is on. The **Session limits** row lists each rate-limited tool (`send-email`, `draft`, `create-event`, `manage-rules`) with its limit, how many calls it has used and what counts (a `manage-event` update that adds attendees counts as `create-event`), or BLOCKED when its limit is `0` (or not a whole number); the **Recipient Allowlist** row shows `OUTLOOK_ALLOWED_RECIPIENTS`
- the **configured** and **granted** scopes
- **shared-mailbox** status: whether `OUTLOOK_SHARED_MAILBOX` is on and whether each `.Shared` scope was actually granted. With `read` it adds that changes to shared mailboxes are refused, whatever the granted scopes say. The **Send-as mailboxes** row shows how many valid addresses `OUTLOOK_SEND_AS_MAILBOXES` holds, and warns if an entry isn't one

It never shows the tokens themselves, so it's safe to paste into a bug report.

## Check the Plugin's Safety Hook

This applies only if you installed the plugin (Claude Code, GitHub Copilot or Cursor), or both plugins in Hermes Agent. The hook stays quiet for reads, so a working connection doesn't show whether it's running. To check it without changing anything:

1. Ask your AI assistant to send a short test email to yourself.
2. When the prompt appears, **decline it**.

In Claude Code, Copilot CLI and Hermes Agent, the prompt includes the hook's reason, starting "Outlook Assistant:", for example "Outlook Assistant: Sends an email to you@example.com, subject «Test». It can't be unsent." Cursor shows its own "Run this MCP tool?" prompt without the reason. If the prompt has no "Outlook Assistant:" reason in those three, the hook isn't running: check that the plugin is enabled (in Hermes Agent, `outlook-assistant-guard`) and, in Copilot CLI, that you started it in a trusted folder. Which client shows what is set out in [Supported Clients and Their Limits](supported-clients.md).

If you use a manual MCP configuration rather than the plugin, there's no hook; your client's own approval prompts and the server's checks apply.

## Common Connection Problems

| Symptom | Cause | Fix |
|---------|-------|-----|
| `auth action=status` says "Not authenticated" | No saved tokens, or they can't be refreshed | Run through the [initial setup](connect-outlook-to-claude.md), or re-authenticate with `force: true` |
| A tool returns "Authentication required." | Signed out, renewal refused or Graph returned a 401. Or `USE_TEST_MODE=true` is set: test mode has its own sign-in and never reaches your real mailbox, so remove the setting and restart | Follow the "Next step" in the message: sign in with `auth` `action: authenticate` (add `force: true` if a session exists), then retry |
| Auth succeeds but API calls fail with 403 | Insufficient permissions | Add missing permissions in [Azure Portal](https://portal.azure.com), then re-authenticate with `force: true` to pick up new scopes. `auth action=about` lists what was granted |
| "Shared-mailbox support is turned off" | `OUTLOOK_SHARED_MAILBOX` isn't set | Set it, restart, and re-authenticate with `force: true` — see [Access Shared Mailboxes](../advanced/access-shared-mailboxes.md) (work/school accounts only) |
| "AADSTS700082" | Refresh token expired (>90 days inactive) | Re-authenticate with `force: true` |
| A tool says `OUTLOOK_CLIENT_SECRET` is not set for this MCP server, wasn't accepted or has expired | Browser flow only: the MCP server renews the session with the client secret, about once an hour. The auth server's copy doesn't count. Before v3.14.7 this showed as "Authentication required." | Set the secret's **Value** in your MCP client's `env` block and restart the server. The session is kept, so you don't need to sign in again. Or sign in with a device code, which needs no secret |
| "AADSTS7000215" or "AADSTS7000222" | Client secret is wrong (using Secret ID instead of Value) or has expired | Check [Azure Setup Guide — Client Secret](../../guides/azure-setup.md#4-create-a-client-secret) |
| "Need admin approval" during OAuth | Organisation requires admin consent | Ask your IT admin to grant consent — see [Admin Consent](../../guides/azure-setup.md#for-workschool-accounts-admin-consent) |
| The saved sign-in couldn't be read | File or permissions problem | Check the owner and permissions of `~/.outlook-assistant-tokens.json` for the server account. Only use `force: true` to replace the saved sign-in intentionally |
| Token file exists but auth reports failure | Corrupted token file | Delete `~/.outlook-assistant-tokens.json` and re-authenticate |
| Auth server says "Microsoft Graph API credentials are not set" (a "Configuration Error" page) | Auth server does not have env vars | Create a `.env` file in the directory you start it from, or export `OUTLOOK_CLIENT_ID`/`OUTLOOK_CLIENT_SECRET` in your shell — see [Connect guide](connect-outlook-to-claude.md#authenticate-for-the-first-time) |
| Device code "invalid_client" | Public client flows not enabled | Enable "Allow public client flows" in Azure Portal > App registrations > Authentication > Advanced settings |
| "No pending device code flow" | You haven't requested a code, or the server restarted after it couldn't save the code or after a cancelled call finished signing you in | Check `action: status` first: you may already be signed in. If not, call `auth` with `action: authenticate` |
| After device code sign-in, a page says it "could be a sign of a phishing attempt" or "This is not the right page" (its address ends in `nativeclient` or `wrongplace`) | Usually sign-in didn't finish. If you pick a personal account's passkey on Microsoft's email page, Microsoft loses track of the code and sends you to an address registered on your Azure app. That is normally this blank Microsoft page; if other apps share the registration, it can be one of theirs | Close the tab and call `device-code-complete`. If it keeps waiting, leave it running, open `login.microsoft.com/device` again, enter the same code (it lasts about 15 minutes), type your email address and select **Next**. You can use the passkey on the page after that. If the code has expired or the call returned an error, get a new one with `action: authenticate` |
| Device code sign-in redirects to localhost | Cached browser session interfering with device code flow | Use a **private/incognito browser window** for `login.microsoft.com/device` |
| `device-code-complete` hangs silently | The tool is polling Microsoft (not a permission prompt) — sign-in may not have completed | Leave it waiting, open `login.microsoft.com/device` in a private window and enter the same code again. If you already pressed Escape, the server may still be polling: once you've signed in, call `auth` with `action: status`. If it says you're not signed in, get a new code |
| `search-emails` returns no results | The search is scoped to one folder (the inbox by default), or a `searchExpression` across all folders for mail that is in Deleted Items or Junk Email | Try `searchAllFolders: true`, or the `subject`, `from`, `to`, `receivedAfter` filters — see [Known Limitations](../../../README.md#known-limitations) |

## Tips

- Tokens refresh automatically on the next tool call once the access token is within five minutes of expiry or has expired.
- To switch Microsoft accounts, use `force: true` and finish only the new code. Without it, a session that already works is kept and no sign-in starts. The current account stays signed in until a sign-in finishes. A call already waiting on the old code can still finish first. If a code is discarded, check the sign-in the server kept with `auth action=status`. If a code replaces a sign-in completed while it was pending, check the mailbox with `auth action=about`.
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
- [Supported Clients and Their Limits](supported-clients.md) — what the skill and safety hook do in each client
- [Azure Setup Guide](../../guides/azure-setup.md) — app registration and permissions
- [Tools Reference — auth](../../quickrefs/tools-reference.md#authentication-1-tool) — full parameter reference
