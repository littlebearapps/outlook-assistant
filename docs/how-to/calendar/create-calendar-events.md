---
title: "How to Create Calendar Events"
description: "Schedule meetings and events through your AI assistant, including adding attendees and event descriptions."
tags: [outlook-assistant, calendar, how-to]
---

# How to Create Calendar Events

Schedule meetings, appointments, and events directly from your AI assistant with attendees and descriptions.

## Create a Simple Event

> "Add a meeting called Standup tomorrow at 9am for 30 minutes"

```
tool: create-event
params:
  subject: "Standup"
  start: "2026-03-02T09:00:00"
  end: "2026-03-02T09:30:00"
```

For `start` and `end`, we recommend ISO 8601 (`2027-03-01T09:00`). You can also give a date alone (`2027-03-01`), replace `T` with a space or use a written date such as `1 March 2027 9:00 am`. Times without a zone use your configured time zone (Australia/Melbourne by default). The server refuses blank times, words such as “tomorrow”, impossible dates such as 30 February and invalid times such as `24:00` before sign-in.

## Add Attendees

> "Schedule a team review with Alice and Bob for next Monday at 2pm"

```
tool: create-event
params:
  subject: "Team Review"
  start: "2026-03-09T14:00:00"
  end: "2026-03-09T15:00:00"
  attendees: ["alice@company.com", "bob@company.com"]
```

Attendees receive a calendar invitation by email.

A plain email address adds a required attendee. To add an optional attendee or book a room, pass an object with a `type` of `required`, `optional` or `resource`:

```
tool: create-event
params:
  subject: "Team Review"
  start: "2026-03-09T14:00:00"
  end: "2026-03-09T15:00:00"
  attendees:
    - "alice@company.com"
    - { email: "bob@company.com", type: "optional" }
    - { email: "boardroom@company.com", type: "resource" }
```

Give each attendee one plain email address without a display name. Blank entries, spaces inside an email address and multiple addresses in one entry are refused before sign-in.

### Preview the invitations first

Invitations go out as soon as the event is saved. Pass `dryRun: true` to see who would be invited without creating anything:

```
tool: create-event
params:
  subject: "Team Review"
  start: "2026-03-09T14:00:00"
  end: "2026-03-09T15:00:00"
  attendees: ["alice@company.com", "sam@partner.org"]
  dryRun: true
```

The preview starts with `DRY RUN — nothing was changed.` It counts and marks **external** people whose domain differs from yours. Rooms and resources appear separately. With more than 25 people, the list shows every external person first, then internal people up to 25 in total. If the server can't read your address, it lists everyone and shows the external count as unknown. Only when the list leaves people out does `_meta.recipients` give the full list of people and rooms, with `address`, `type` and `external` for each.

### Allowed attendees

If the server has a recipient allowlist (`OUTLOOK_ALLOWED_RECIPIENTS`), every attendee, rooms included, must be on it. One address that isn't allowed refuses the whole event: nothing is created and nobody is invited, and the error lists the blocked addresses. A `dryRun` reports the same refusal. Each attendee must be a single plain email address. The same check applies to the attendee list you set with `manage-event` action=`update`. See [Send Email Safely](../email/send-email-safely.md#recipient-allowlist) for what the allowlist does and doesn't cover.

Creating an event and [adding attendees to an existing event](manage-event-responses.md) share a session limit. The server uses `OUTLOOK_MAX_CREATE_EVENT_PER_SESSION`, falling back to `OUTLOOK_MAX_EMAILS_PER_SESSION`. If both are unset, there is no limit. An update to a meeting with unsent changes and attendees besides the organiser also counts, even if it adds nobody. A limit of `0` blocks all three. Dry runs still show previews.

Previews, sign-in failures and clear refusals don't count towards the limit. A timeout or server error counts because the event may have been created.

### If a create fails partway

A timeout, a dropped connection or a server error can arrive after Microsoft Graph has booked the event and sent the invitations. The error says so. Check `list-events` first, with `startAfter` and `startBefore` around the event's date (on its own it lists only your next 10 events), and only call `create-event` again if the event isn't there.

Outlook Assistant remembers up to 50 unanswered creates for five minutes, dropping the oldest first. While it remembers yours, repeating the call with exactly the same details reuses the `transactionId` so Graph can return the same event. The result says it was a repeat. Changing any detail makes it a new event, and so does restarting the server or waiting longer.

The same applies when your AI client gives up waiting and cancels the call. A create that hasn't been sent yet is dropped, but one already sent may still be booked; an identical call can return that event while the server remembers it. This relies on the client telling the server that it cancelled, as the MCP specification asks. With a client that doesn't, the server can't know its answer was missed, so a repeat books a second event: check `list-events` first.

To book two identical events on purpose, call `create-event` twice, one after the other. Once a create has succeeded or been refused, the next identical call is a new event. Two identical calls running at the same moment count as one.

A repeat counts towards the session limit like any other create, so it's refused if the limit is used up.

## Add a Description

> "Set up an offsite planning session with an agenda"

```
tool: create-event
params:
  subject: "Offsite Planning"
  start: "2026-03-10T10:00:00"
  end: "2026-03-10T12:00:00"
  body: "Agenda:\n1. Q2 goals review\n2. Resource planning\n3. Team feedback"
```

## Set a Location

`create-event` doesn't take a location. Create the event, then set it with `manage-event`, using the ID from the response:

```
tool: manage-event
params:
  action: "update"
  eventId: "AAMkAGR..."
  location: "Level 3 Boardroom"
```

## Parameter Reference

| Parameter | What it does | Required |
|-----------|-------------|----------|
| `subject` | Event title | Yes |
| `start` | Start time (ISO 8601 recommended) | Yes |
| `end` | End time (ISO 8601 recommended) | Yes |
| `attendees` | Email addresses (required attendees) or `{email, type}` objects (`type`: `required`, `optional` or `resource`) | No |
| `body` | Event description or agenda (plain text or HTML) | No |
| `bodyFormat` | `text` (line breaks and `<` kept as written) or `html`; guessed from `body` when left out | No |
| `dryRun` | Preview who would be invited (with an external count) without creating the event | No |

## Timezone Handling

The result gives each time in UTC and in `OUTLOOK_DEFAULT_TIMEZONE`, for example `2026-04-02T22:00:00.000Z (3 Apr 2026, 9:00 am GMT+11:00)`. If the event zone cannot be converted, the result keeps the original time and zone. For an all-day event with both times at midnight, the result shows the day or days in the event’s own zone, for example `All day: 24 Dec 2026`. If either time differs from midnight, the reply shows `All day: yes` followed by both times.

Times are interpreted using the server's configured timezone (default: `Australia/Melbourne`). To ensure correct scheduling:

- **Local time** — omit the `Z` suffix: `2026-03-10T10:00:00` → interpreted as your configured timezone
- **UTC time** — include the `Z` suffix: `2026-03-10T10:00:00Z` → always UTC, converted to your timezone
- **Another timezone** — pass an object: `start: { dateTime: "2026-03-10T10:00:00", timeZone: "Europe/Paris" }`

> **Common pitfall**: If your times include the `Z` (Zulu/UTC) suffix but you intended local time, events will be created at the wrong time. For example, `2026-03-10T10:00:00Z` in Melbourne (UTC+11) would create an event at 9pm, not 10am.

## Tips

- Use plain language — your AI assistant will convert your request into the right parameters and times
- The body takes plain text, with its line breaks kept, or HTML. Add agendas, links or preparation notes. See [Plain Text or HTML](../email/send-email-safely.md#plain-text-or-html)
- Check your calendar first with `list-events` to avoid double-booking, or use its `subject` filter to find a meeting you're rescheduling
- Omit the `Z` suffix on times unless you specifically mean UTC
- `create-event` is marked destructive because attendees are sent invitations, so clients that honour MCP annotations ask before running it. Claude Code always asks before `create-event`, dry runs included, because the tool carries the `anthropic/requiresUserInteraction` flag. Use `dryRun: true` to check the guest list first
- If `create-event` times out or fails with a server error, the event may already exist: check `list-events` before trying again. See [If a create fails partway](#if-a-create-fails-partway)
- To look up a room's email address, see [Find Meeting Rooms](../advanced/find-meeting-rooms.md)

## Related

- [View and Search Calendar Events](view-upcoming-events.md) — check your calendar before scheduling
- [Manage Event Responses](manage-event-responses.md) — decline or cancel events
- [Find Meeting Rooms](../advanced/find-meeting-rooms.md) — search for rooms by building or capacity
- [Tools Reference — create-event](../../quickrefs/tools-reference.md#calendar-3-tools)
