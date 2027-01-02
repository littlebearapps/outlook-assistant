---
title: "How to Find Meeting Rooms"
description: "Search your organisation's meeting room directory by building, floor, capacity, or name."
tags: [outlook-assistant, advanced, how-to]
---

# How to Find Meeting Rooms

Search your organisation's meeting room directory by building, floor, or capacity. The tool lists rooms; it doesn't check whether a room is free.

## List All Rooms

> "Show me our meeting rooms"

```
tool: find-meeting-rooms
```

## Search by Building

> "Find rooms in the Melbourne HQ building"

```
tool: find-meeting-rooms
params:
  building: "Melbourne HQ"
```

## Filter by Minimum Capacity

> "Find a room that seats at least 10 people"

```
tool: find-meeting-rooms
params:
  capacity: 10
```

## Filter by Floor

```
tool: find-meeting-rooms
params:
  building: "Melbourne HQ"
  floor: 3
```

## Search by Room Name

```
tool: find-meeting-rooms
params:
  query: "Boardroom"
```

## See Full Room Details

```
tool: find-meeting-rooms
params:
  building: "Melbourne HQ"
  outputVerbosity: "full"
```

With `outputVerbosity: "full"`, the response includes equipment and accessibility information when your organisation has configured it:

- **Audio**: conference phone or speaker system name
- **Video**: camera or video conferencing device
- **Display**: screen or projector details
- **Wheelchair Accessible**: yes/no

A detail your directory doesn't hold, such as the floor or wheelchair access, is left out rather than shown as "No" or blank.

This is particularly useful when booking rooms for presentations (need a display), remote meetings (need video/audio), or when attendees have accessibility requirements.

## Required Permissions

Meeting rooms are a Microsoft 365 (work or school) feature. On a personal Microsoft account (Outlook.com, Hotmail, Live), Graph doesn't support room lookup, so the tool returns an error saying so.

The tool first reads up to ten pages from Graph `places`. That needs the `Place.Read.All` permission (admin consent required), which Outlook Assistant doesn't request at sign-in yet ([#337](https://github.com/littlebearapps/outlook-assistant/issues/337)). If an administrator has granted it to your app registration, `auth action=about` shows whether it is in your token. Your Exchange administrator must also have configured room resources in your organisation's directory.

If Graph denies that permission before returning any rooms, the tool uses the beta `findRooms` call and says so. It needs only `User.Read` and returns names and addresses for at most the first 100 rooms. Only the `query` filter applies to these results.

## Incomplete results

If a later page fails after the search has read any rooms, the tool keeps matches and reports the failure in `_meta.searchFailure`. It skips the fallback. The result marks the list as incomplete (`_meta.truncated: true`), as it does when more pages remain after ten pages. The beta fallback also sets `_meta.truncated` if Graph links to another page or returns at least 100 rooms. If nothing matches, check how many rooms the search read. A room on an unread page could still match.

## Parameter Reference

| Parameter | What it does | Example |
|-----------|-------------|---------|
| `query` | Search by room name or email | `"Boardroom"` |
| `building` | Filter by building name | `"Melbourne HQ"` |
| `floor` | Filter by floor number | `3` |
| `capacity` | Minimum seats required | `10` |
| `outputVerbosity` | `minimal`, `standard`, or `full` | `"full"` |

## Troubleshooting

| Problem | Cause | Fix |
|---------|-------|-----|
| No matches in a complete list | No rooms configured, or filters too narrow | Check with your Exchange admin; drop `building`/`floor`/`capacity` |
| "Listed with the beta `findRooms` call" note | `places` failed before returning any rooms, often because `Place.Read.All` is missing | Check the note for the reason. The list has names and addresses only. |
| A later page failed (403) | Graph denied access | Check the account and permissions with `auth action=about` and report the refusal |
| Sign-in required (401) | Graph refused the sign-in | Sign in with `auth action=authenticate` and retry |
| Too many requests (429) | Graph is limiting requests | Wait the time shown before retrying |
| "Couldn't list meeting rooms" error | Both `places` and the beta `findRooms` failed | Read the Graph error in the message; add the room by its email address if you know it |
| "Meeting rooms are a Microsoft 365 … feature" error | Personal Microsoft account | Sign in with a work or school account |

## Tips

- This tool is read-only, so clients that support MCP annotations can auto-approve it
- Combine with `create-event` to book a room: find it, then add the room's email as an attendee with `type: "resource"`
- Not all organisations have room resources configured — check with your IT admin

## Related

- [Create Calendar Events](../calendar/create-calendar-events.md) — schedule a meeting in the room
- [View Upcoming Events](../calendar/view-upcoming-events.md) — check your calendar
- [Tools Reference — find-meeting-rooms](../../quickrefs/tools-reference.md#advanced-2-tools)
