# Personal vs work/school accounts

Read this when behaviour depends on whether the user signed in with a personal Outlook.com account or a work/school Microsoft 365 account.

## Tell which one you have

Run `auth action=about`. The `Mailbox` row shows the signed-in address; consumer domains (`outlook.com`, `hotmail.com`, `live.com` and similar) mean a personal account. If you're unsure, ask the user once rather than guessing. Signs of a personal account: mail tips always come back empty, `find-meeting-rooms` says rooms are Microsoft 365 only, and `search-emails` reports `client-side-*` or `raw-kql-translated` strategies.

## Safety net upstream

| Protection                                               | Personal Outlook.com | Work/school (Microsoft 365)   |
| -------------------------------------------------------- | -------------------- | ----------------------------- |
| Tenant data-loss prevention (DLP) on outgoing mail       | None                 | If the organisation set it up |
| Admin-managed threat protection on links and attachments | None                 | If the organisation set it up |
| Retention, litigation hold, eDiscovery                   | None                 | Often on                      |
| Admin consent and app blocking                           | None                 | Often on                      |
| Conditional Access (device, location, MFA)               | None                 | Often on                      |
| Mail tips before sending                                 | Not available        | Available                     |

On a personal account nothing stands between a mistake and the outside world. Apply the strictest reading of the hard rules there: draft first, confirm every outward action in full, and never assume a recipient is "internal".

On a work account, upstream controls are not a reason to relax. They are also not yours to test: a DLP block, a 403, a Conditional Access failure or an admin-consent error is final (hard rule 5). Report it in plain words and stop.

## Work/school specifics

- **Retention and eDiscovery.** Sent mail, deleted mail and edits may be kept and discoverable after the user deletes them. Write every message as if it will be read later by someone else.
- **Sensitivity labels.** These tools don't show or apply Microsoft Purview sensitivity labels. If the user mentions a label, or the content looks classified, tell them to check the label in Outlook before anything leaves. The `sensitivity` field on events and rules (`normal`, `personal`, `private`, `confidential`) is a different, older marker.
- **Admin consent.** Some permissions need an administrator. `auth action=about` lists configured versus granted scopes; a missing scope is the user's or admin's call, not something to work around.
- **External recipients.** Previews and mail tips count addresses outside the user's domain as external. Point these out before anything is sent.

## Features that differ

| Feature                                                     | Personal Outlook.com                                            | Work/school                                          |
| ----------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------- |
| Free-text search (`query`, `searchExpression`)              | Graph `$search`, with automatic fallback to filters; across all folders it leaves out Deleted Items and Junk Email (`query` tries both when `$search` answers but no result passes the filters) | Full server-side search                              |
| `to` filter                                                 | Local scan of recent mail only                                  | Server-side                                          |
| `get-mail-tips`, `checkRecipients`                          | No tips returned, which doesn't stop a send; a failed check does                           | Full                                                 |
| Shared mailboxes (`sharedMailbox`, `access-shared-mailbox`) | Not available                                                   | Opt-in (see [shared-mailboxes](shared-mailboxes.md)) |
| `find-meeting-rooms`                                        | Error: rooms are Microsoft 365 only                             | Up to ten pages with `Place.Read.All`, or names and addresses (beta). Check for an [incomplete list](calendar.md#meeting-rooms). |
| Automatic replies                                           | Saved, but may not be sent, scheduled or always on                | Scheduled or always on                               |
| Focused Inbox overrides                                     | May be stored without changing where mail lands                 | Full                                                 |

Search details are in [search-and-reading](search-and-reading.md); automatic replies in [rules-and-settings](rules-and-settings.md).

## Sign-in audience

`OUTLOOK_AUTH_AUDIENCE` tells the server which accounts its Azure app accepts:

| Value              | Accounts                                                      |
| ------------------ | ------------------------------------------------------------- |
| `common` (default) | Personal and work/school                                      |
| `consumers`        | Personal only. Needed when sign-in fails with `AADSTS9002331` |
| `organizations`    | Work/school only                                              |
| a tenant GUID      | One organisation only                                         |

Check the **Audience** row in `auth action=about` for the current setting. If sign-in fails with an audience error, tell the user which value the error points to and that they change it in the MCP server's settings, then restart. Don't edit their configuration yourself unless they ask.

## Signing in

- Check `auth action=status` before a multi-step task. After Graph refuses a token, the next call can renew it early, at most once every ten minutes per server process for that sign-in. If Microsoft also refused renewal, run `auth action=authenticate`. If the sign-in service is temporarily unavailable, wait a minute and retry. If the warning persists, run `auth action=about` to check the mailbox. Some features return 401 on a personal account even when the mailbox works.
- If the server can't read the saved sign-in, ask the user to check the owner and permissions of `~/.outlook-assistant-tokens.json`. Use `force=true` only if the user wants to replace it.
- `auth` action=`authenticate` defaults to the device-code flow: give the user the code and URL exactly as returned, and ask them to type their email address on Microsoft's email page and select Next, not pick a suggested passkey there (it can drop the code; a passkey on the next page is fine). Then call action=`device-code-complete` once they say they've finished. Suggest a private browser window if the wrong account keeps signing in. If they land on a page mentioning a phishing attempt, "This is not the right page", or another app's error page, or the call keeps waiting after they say they've finished, ask them to open the URL again, enter the same code and type their email address. If the code expired or its session ended, get a new code with action=`authenticate`.
- If the service has problems when requesting a code, wait a minute and repeat the same call, including any `force` or `clientId`. During `device-code-complete`, each temporary reply (`temporarily_unavailable`, HTTP 5xx, 429 or 408) adds five seconds to the polling interval. Leave it running until sign-in finishes or the code expires. If the call was cancelled, check action=`status` before calling it again, because the server may still be polling.
- If the code works only in this session, tell the user to finish signing in before the server restarts.
- When switching accounts with `force: true`, ask the user to finish only the new code. A call already waiting on an older code can still finish first. If the server discards an older code, check the sign-in it kept with `auth action=status`. If it reports replacing a sign-in completed meanwhile, check the mailbox with `auth action=about` before continuing.
- A working session stays in place until the next sign-in finishes. To start sign-in again, pass `force: true` or supply `clientId`. A changed client ID takes effect immediately. If sign-in fails, show the user any recovery command in the error. Only recommend restoring the ID recorded with the saved session. A replaced ID could be a typo. If the session hasn't ended, restoring its ID lets it renew without finishing another sign-in. Check with `auth action=status`.
- For `AADSTS65001`, ask the user to approve every requested permission or ask an administrator to grant consent. Only mention shared-mailbox permissions if the error names them.
- The browser flow (`method: "browser"`) needs the auth server running with the same client ID as this server, a client secret set for both of them (this server renews the session with it), and a Web redirect URI on the Azure app. If its page says "Different Client ID", or that isn't set up, suggest device code.
- If a tool says `OUTLOOK_CLIENT_SECRET` is missing, wasn't accepted or has expired, signing in through the browser again won't last. Ask the user to correct it in this server's settings and restart it (the session is kept), or offer device code, which needs no secret.
- If sign-in says no client ID is configured, ask the user for their Azure Application (client) ID and pass it as `clientId`. It isn't a secret, but never ask for a client secret or password in the chat.
