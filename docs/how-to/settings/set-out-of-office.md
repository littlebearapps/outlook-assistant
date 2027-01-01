---
title: "How to Set an Out-of-Office Reply"
description: "Enable automatic replies when you're away, with separate messages for internal and external senders."
tags: [outlook-assistant, settings, how-to]
---

# How to Set an Out-of-Office Reply

Enable automatic replies so people know you're away. Set separate messages for colleagues and external contacts, and schedule replies for specific dates.

## Enable an Immediate Out-of-Office

> "Turn on my out-of-office reply"

```
tool: mailbox-settings
params:
  action: "set-auto-replies"
  enabled: true
  internalReplyMessage: "I'm currently out of the office and will respond when I return."
```

This turns on auto-replies immediately and keeps them on until you disable them.

## Schedule Auto-Replies for Specific Dates

> "Set my out-of-office from March 10 to March 15"

```
tool: mailbox-settings
params:
  action: "set-auto-replies"
  enabled: true
  startDateTime: "2026-03-10T00:00:00"
  endDateTime: "2026-03-15T23:59:59"
  internalReplyMessage: "I'm on leave from 10–15 March. Back Monday 16th."
```

Scheduled mode automatically activates and deactivates at the specified times. The result, `get` and the dry run show each scheduled time as the UTC instant followed by a labelled local time in your display timezone (`OUTLOOK_DEFAULT_TIMEZONE`, default Australia/Melbourne), for example `2026-03-09T13:00:00.000Z (10 Mar 2026, 12:00 am GMT+11:00)`.

A time without a zone, like the ones above, is read in `OUTLOOK_DEFAULT_TIMEZONE`, wherever the server runs, and the result and dry run say so. Add `Z` (UTC) or an offset such as `+11:00` to name an exact instant. Each time needs a date and a time of day: a date alone is refused.

Set `OUTLOOK_DEFAULT_TIMEZONE` to an IANA name such as `Australia/Melbourne`. With a Windows name such as `AUS Eastern Standard Time`, the server can't convert the times: the dry run shows them as you gave them, with the zone's name instead of a UTC instant, and only Microsoft can check that the name is spelled correctly. In that case give a zone on both times or on neither: one of each is refused, because the server can't compare them. A value that is neither kind of name (e.g. `Melbourne`) is refused when a time has no zone of its own.

A schedule needs both times. The call is refused, and nothing changes, when only one of `startDateTime` and `endDateTime` is given, when the end isn't later than the start, when a time can't be read, or when a schedule comes with `enabled: false`. You can leave `enabled` out when you give a schedule.

The server compares the times to the millisecond. When it converts a local time to UTC for Outlook, it sends whole seconds. To keep milliseconds, give both times with `Z` or an offset. Long values of `OUTLOOK_DEFAULT_TIMEZONE` are shortened for display only.

## Set Separate Messages for Internal and External Senders

> "Set different out-of-office messages for internal and external people"

```
tool: mailbox-settings
params:
  action: "set-auto-replies"
  enabled: true
  startDateTime: "2026-03-10T00:00:00"
  endDateTime: "2026-03-15T23:59:59"
  internalReplyMessage: "On leave. For urgent issues, contact James (james@company.com)."
  externalReplyMessage: "Thank you for your email. I'm currently out of the office and will respond after 15 March."
  externalAudience: "all"
```

## Control Who Gets the External Reply

| `externalAudience` | Who receives the external message |
|--------------------|----------------------------------|
| `none` | Nobody outside your organisation |
| `contactsOnly` | Only people in your contacts |
| `all` | Everyone outside your organisation |

If you omit `externalAudience`, the existing setting is preserved. If no external message is set, external senders receive no auto-reply.

## Preview Before You Switch Them On

Automatic replies go to other people, including senders outside your organisation, until the scheduled end or, without one, until they're switched off. Add `dryRun: true` to see what a call would do without changing anything:

```
tool: mailbox-settings
params:
  action: "set-auto-replies"
  startDateTime: "2026-03-10T00:00:00"
  endDateTime: "2026-03-15T23:59:59"
  internalReplyMessage: "I'm on leave from 10–15 March."
  externalAudience: "all"
  dryRun: true
```

The preview starts with `DRY RUN — nothing was changed.` and shows:

- the status (off, on with no end date, or the schedule as UTC plus labelled local times)
- who gets each reply: internal senders, and the external audience (`none`, `contactsOnly` or `all`)
- each message's length in characters and its first 100 characters

Anything the call doesn't set keeps its current value, so the preview reads the current setting first and marks those parts "unchanged". When replies are off, it says nobody gets one, then lists any message or audience the call would still save for next time.

## Disable Auto-Replies

> "Turn off my out-of-office"

```
tool: mailbox-settings
params:
  action: "set-auto-replies"
  enabled: false
```

Pass the `action` too. `enabled: false` without it only reads your settings and leaves replies as they are.

## Check Current Auto-Reply Status

> "What's my current out-of-office status?"

```
tool: mailbox-settings
params:
  action: "get"
  section: "automaticRepliesSetting"
```

This shows whether auto-replies are enabled, the schedule (UTC plus a labelled local time), and the current messages.

![Mailbox settings output showing active auto-reply with dates](../../assets/screenshots/set-out-of-office-01.png)

## Parameter Reference

| Parameter | What it does | Example |
|-----------|-------------|---------|
| `action` | Must be `set-auto-replies` | `"set-auto-replies"` |
| `enabled` | Turn on (`true`) or off (`false`) | `true` |
| `startDateTime` | When auto-replies activate (ISO 8601; needs `endDateTime` too). Without `Z` or an offset, read in `OUTLOOK_DEFAULT_TIMEZONE` | `"2026-03-10T00:00:00"` |
| `endDateTime` | When auto-replies stop (ISO 8601; needs `startDateTime`, and must be later). Same zone rule | `"2026-03-15T23:59:59"` |
| `internalReplyMessage` | Message for people in your organisation | `"On leave until Monday."` |
| `externalReplyMessage` | Message for people outside your organisation | `"Out of office until 15 March."` |
| `externalAudience` | Who gets the external reply: `none`, `contactsOnly`, `all` | `"all"` |
| `dryRun` | Preview who would get replies, the schedule and message lengths without changing anything | `true` |

`startTime`, `endTime`, `daysOfWeek` and `timeZone` belong to [working hours](configure-working-hours.md). `set-auto-replies` refuses them and changes nothing, dry runs included: replies run from one date and time to another, not at set hours each day. To name a time zone, add `Z` or an offset to both times. Blank values count as left out.

## Tips

- Omit `startDateTime` and `endDateTime` to enable immediately (always-on mode)
- Include `startDateTime` and `endDateTime` for scheduled auto-activate/deactivate
- **Personal Outlook.com accounts: replies set this way may not be sent.** Microsoft Graph saves the setting and `get` reads it back, but in live tests on a personal account neither a scheduled window (starting 15 minutes ahead) nor always-on mode produced a reply ([#305](https://github.com/littlebearapps/outlook-assistant/issues/305)). The result and the dry run say so. To be sure replies go out, check or switch them on in Outlook on the web (**Settings > Mail > Automatic replies**) or the Outlook app
- Some personal accounts turn `enabled: true` with no `startDateTime`/`endDateTime` off; the result warns when the applied status differs from the one you asked for
- "The automatic replies change was accepted, but it could not be confirmed" means only the check afterwards failed, so replies may already be going out. Look at `action: "get"` before you repeat the change
- You can include HTML in your reply messages for formatting
- Check your current status with `action: "get"` before making changes
- `mailbox-settings` is marked destructive because automatic replies go to other people, so clients that honour MCP annotations ask before running it, even for `get`
- If you enable auto-replies without providing a message, the server warns you — it will note if a previously configured message will be reused, or warn that recipients will receive a blank reply
- With the Outlook Assistant plugin's safety hook at its default confirmation level, you're asked before every `set-auto-replies` call, including one that turns replies off. The reason says how long replies will run, which messages are saved or cleared, or that the server will refuse the call. Dry runs go through without asking. See [Supported Clients and Their Limits](../getting-started/supported-clients.md)

## Related

- [Configure Working Hours](configure-working-hours.md) — set your work schedule
- [Verify Your Connection](../getting-started/verify-your-connection.md) — ensure you're authenticated
- [Tools Reference — mailbox-settings](../../quickrefs/tools-reference.md#settings-1-tool)
