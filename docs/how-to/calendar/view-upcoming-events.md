---
title: "How to View and Search Calendar Events"
description: "List upcoming events, look back at past ones, or find events by date range and subject so your AI assistant can help with scheduling and meeting preparation."
tags: [outlook-assistant, calendar, how-to]
---

# How to View and Search Calendar Events

Check what's coming up on your calendar, look back at what already happened, or find a specific meeting by name, so your AI assistant can help with scheduling, preparation, or summarising your day.

## List Your Next Events

> "What are my next meetings?"

```
tool: list-events
```

With no parameters, this shows your next 10 events, soonest first, looking up to a year ahead. A recurring meeting is listed once for each time it happens. An event already under way is included.

Every result says which dates it searched, so an empty answer means "nothing between these two times", not "nothing in your calendar".

## See More Events

> "Show me my next 30 events"

```
tool: list-events
params:
  count: 30
```

Maximum is 100 events per request. For a set period, such as this week or the next month, add dates:

```
tool: list-events
params:
  startAfter: "2026-12-22T00:00:00+11:00"
  startBefore: "2027-02-01T00:00:00+11:00"
  count: 30
```

When there may be more events than were shown, or some could not be read, the result says so. Raise `count`, narrow the dates, or try again, as it suggests.

## Look Back at Past Events

> "What meetings did I have last week?"

Bound a window with `startAfter` and `startBefore`. Results come back oldest first:

```
tool: list-events
params:
  startAfter: "2026-09-21T00:00:00+10:00"
  startBefore: "2026-09-28T00:00:00+10:00"
```

The two dates are the window: you get every event that overlaps it, so an event that began before `startAfter` and was still running is included. The window can span at most five years; a longer one is refused before anything is sent.

To see your most recent past events, pass only `startBefore`. The search covers the five years before that time, with the newest events first:

```
tool: list-events
params:
  startBefore: "2026-10-02T00:00:00Z"
  count: 5
```

## Find Events by Name

> "When was the last quarterly planning meeting?"

```
tool: list-events
params:
  subject: "quarterly planning"
```

`subject` is a case-insensitive "contains" match (up to 255 characters). On its own it covers five years ahead, soonest first, then five years back, newest first, until `count` is reached. For the last time a regular meeting happened, look back only:

```
tool: list-events
params:
  subject: "vendor review"
  startBefore: "2026-12-22T09:00:00+11:00"
  count: 1
```

Pass `startAfter` or `startBefore` to look further than five years either way.

## How the Filters Work

| You pass | Dates searched | Order |
|----------|----------------|-------|
| Nothing | The next year | Soonest first |
| `startAfter` and `startBefore` | That window (up to five years) | Soonest first |
| `startAfter` only | Five years from it | Soonest first |
| `startBefore` only | The five years before it | Newest first |
| `subject` only | Five years ahead, then five years back | Upcoming first, then past from the newest |

- **`subject` with dates**: only events in the window whose subject matches.
- **Dates need a timezone**: use ISO 8601 with `Z` or a ±hh:mm offset, such as `2026-01-01T00:00:00Z` or `2026-01-01T09:00:00+10:00`. They're converted to UTC before the search. Zone-less (`2026-01-01T09:00:00`) and date-only (`2026-01-01`) values are rejected rather than guessed, as are impossible dates such as 30 February and dates before 1900. `startAfter` must be earlier than `startBefore`.
- **Invalid arguments fail fast**: the tool returns an error explaining what's wrong before anything is sent to Microsoft Graph.

Your AI assistant converts "last week" or "yesterday" into these timestamps for you.

## What's Included in Each Event

Each event shows:

- **Subject**: the meeting title
- **Location**: room or place name, or "No location"
- **Cancelled** appears just below the title when the meeting is off. It still counts towards your limit. Passing its ID to `manage-event` with `action: "delete"` removes it from your calendar.
- **Start/End**: a UTC timestamp (for example `2026-04-02T22:00:00.000Z`) followed by the same time in your configured timezone (default Australia/Melbourne; override with `OUTLOOK_DEFAULT_TIMEZONE`). The UTC value is authoritative. When **All day** gives dates, Start and End show UTC alone.
- **All day**: the first through last dates for an all-day event with midnight UTC boundaries (e.g. `2026-12-26 to 2026-12-28`). With `All day: yes`, check Start and End for the times
- **Summary**: the start of the event description
- **Series**: only on recurring events. It says whether this is one occurrence or a changed occurrence, and gives the series ID
- **ID**: pass this to `manage-event` to update, decline, cancel or delete the event. For a recurring event this is the ID of that one occurrence; see [Recurring Events](manage-event-responses.md#recurring-events) to act on the whole series

![Event list output showing formatted calendar entries](../../assets/screenshots/view-upcoming-events-01.png)

## Parameter Reference

| Parameter | What it does | Default |
|-----------|-------------|---------|
| `count` | Number of events to return (max 100) | 10 |
| `startAfter` | Start of the window (ISO 8601 with `Z` or ±hh:mm) | now, or five years before `startBefore` |
| `startBefore` | End of the window (ISO 8601 with `Z` or ±hh:mm) | a year from now, or five years after `startAfter` |
| `subject` | Case-insensitive text the subject must contain (max 255 characters) | — |

## Tips

- `list-events` is read-only, so clients that support MCP annotations can run it without asking for confirmation. Event subjects and previews are written by the organiser, so treat them as untrusted content (the tool is marked `openWorldHint`)
- Ask your AI assistant to summarise your day: "What meetings do I have today?"
- Combine with email search: "Find any emails from people I'm meeting today"
- Prepare for a recurring meeting by finding the last one: "When did we last have the vendor review, and what was in the invite?"

## Related

- [Create Calendar Events](create-calendar-events.md) — schedule new meetings
- [Manage Event Responses](manage-event-responses.md) — update, decline, cancel or delete events
- [Find Meeting Rooms](../advanced/find-meeting-rooms.md) — search for rooms
- [Tools Reference — list-events](../../quickrefs/tools-reference.md#calendar-3-tools)
