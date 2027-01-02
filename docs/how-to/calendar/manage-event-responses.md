---
title: "How to Manage Event Responses"
description: "Update, decline, cancel, or delete calendar events with the manage-event tool."
tags: [outlook-assistant, calendar, how-to]
---

# How to Manage Event Responses

Update existing events, decline invitations, cancel meetings you organised, or delete events from your calendar — all via the `manage-event` tool.

## Update an Event

> "Move the 2pm meeting to 3pm and add Sarah"

```
tool: manage-event
params:
  action: "update"
  eventId: "AAMkAGR..."
  start: "2026-05-27T15:00:00"
  end: "2026-05-27T16:00:00"
  attendees: ["alex@example.com", "sarah@example.com"]
```

An update sends only the fields you pass. You can include `subject`, `start`, `end`, `attendees` (full replacement list), `body` (replaces the whole body; plain text or HTML, see `bodyFormat`; refused on an online meeting), `location`, `isOnlineMeeting`, `sensitivity`, `showAs`, `importance`, `categories`, `reminderMinutesBeforeStart`. Use `dryRun: true` to preview without applying.

For `start` and `end`, we recommend ISO 8601 (`2027-03-01T09:00`). You can also give a date alone (`2027-03-01`), replace `T` with a space or use a written date such as `1 March 2027 9:00 am`. The server refuses blank times, words such as “tomorrow”, impossible dates such as 30 February and invalid times such as `24:00` before sign-in. Leave unchanged times out of the update. The reply shows UTC and local times when available. For an all-day event with both times at midnight the reply shows the actual days, for example `All day: 26 Dec 2026 to 28 Dec 2026`. The end in `_meta` is midnight on 29 December in this example. If either time differs from midnight, the reply shows `All day: yes` followed by both times.

To add **online meeting** details, pass `isOnlineMeeting: true` on the update. If the event stays offline, your account may have no online meeting provider. Try adding the online meeting in Outlook. Microsoft ignores `isOnlineMeeting: false` once a meeting is online. Remove the online meeting in Outlook. In that case the preview shows `false` in the PATCH and leaves it out of the list of changes.

If Microsoft returns the opposite value, the update reports a warning alongside any other changes, or an error if you asked only for `isOnlineMeeting`. Don't repeat the call. Attendees may already have received an update. If Microsoft leaves the flag out of its reply, check the event in Outlook to see whether the change took effect.

A new `body` is refused on an online meeting such as Teams, and a `dryRun` gives the same refusal. Microsoft keeps the join details in the event's body, so replacing the text could leave people with no way to join. Nothing is changed, even if you passed other fields too. Edit the text in Outlook, or leave `body` out to change the time, subject, attendees or location. To send people an agenda without changing the meeting, email it to them. If Microsoft doesn't say whether the event is an online meeting, the new body is refused as well.

If an ordinary event has a Teams, Zoom, Google Meet or Webex link in its body and your new `body` leaves it out, the update goes ahead, and the preview and the result show the link so you can put it back. Such a link can include the meeting's passcode, and one without its passcode, or for another meeting, counts as left out. If someone else changes the event's text, or makes it an online meeting, while a new `body` is being saved, the update is refused and nothing is changed.

**After a server error or timeout**: Microsoft may have saved an update, and emailed the attendees, before the error came back. The server won't repeat the update after such an error. If you passed `isOnlineMeeting: false`, don't repeat it either. Check the event in Outlook and remove the online meeting there if needed. For other updates, check with `list-events` before trying again. That shows only the start of the body, so if it can't show whether the change was made, open the event in Outlook. If a new `body` left out a join link, the error shows the link too.

Give each attendee one plain email address without a display name. A blank entry, spaces inside an email address or several addresses in one entry stop the update before sign-in.

When you change `attendees`, everyone already on the event keeps their attendee type: an optional attendee stays optional and a booked room stays a resource. Anyone new is added as a required attendee. To set or change a type, pass an object instead of an address — an explicit type always wins:

```
tool: manage-event
params:
  action: "update"
  eventId: "AAMkAGR..."
  attendees:
    - "alex@example.com"
    - { email: "sarah@example.com", type: "optional" }
    - { email: "boardroom@example.com", type: "resource" }
```

If any attendee is given without a type, the event's current attendee list is read first, so the `dryRun: true` preview shows the types that would be sent.

If the server has a recipient allowlist (`OUTLOOK_ALLOWED_RECIPIENTS`), every address on the new `attendees` list, rooms included, must be on it. One blocked address refuses the whole update (`Event update refused: …`): nothing changes and nobody is emailed, and a `dryRun` reports the same refusal. The allowlist isn't checked when you change other fields without passing `attendees`, or on decline, cancel and delete. See [Send Email Safely](../email/send-email-safely.md#recipient-allowlist).

### When an update counts as an invitation

The `create-event` session limit comes from `OUTLOOK_MAX_CREATE_EVENT_PER_SESSION`, falling back to `OUTLOOK_MAX_EMAILS_PER_SESSION`. An update counts once if either or both of these apply.

- It adds an address the event doesn't have, including a room.
- The meeting has changes saved without sending in Outlook and at least one attendee besides the organiser. Even changing the subject may send invitations for the first time.

With a limit set, the server checks every update. If Microsoft Graph omits the draft status, the server treats the changes as unsent. If the attendee list is unreadable, it counts the update. Clearing the list with `attendees: []` never counts. Neither do cancellations, declines or deletes. These actions can still email people. To prevent all changes, set `OUTLOOK_READ_ONLY=true`.

At `0` or with no slots left, the server refuses the whole update if it counts. For an unsent meeting, send or discard it in Outlook first. A dry run warns about possible first invitations even without a limit and says when the limit would block the update.

If the event changes between the read and the write, the server checks the latest version once more for possible invitations. A second conflict stops the update. A clear refusal costs no slot. A timeout or server error keeps the slot because invitations may have gone out.

Updates preserve attendee RSVP state — unlike delete-and-recreate, attendees keep their accepted/tentative status on the rescheduled event. Attendees are notified of the change.

## Decline an Event

> "Decline the 2pm meeting — I have a conflict"

```
tool: manage-event
params:
  action: "decline"
  eventId: "AAMkAGR..."
  comment: "Sorry, I have a conflicting meeting at that time."
```

A decline response is sent to the organiser with your comment. Leave out `comment` and the response goes without a message — nothing is added on your behalf.

To decline without telling the organiser (for example, an invitation from a mailing list), pass `sendResponse: false`:

```
tool: manage-event
params:
  action: "decline"
  eventId: "AAMkAGR..."
  sendResponse: false
```

This works only with `decline`. An update, a cancellation or a deletion can email the attendees and `sendResponse` can't stop that, so those actions refuse `sendResponse: false` and nothing is sent.

## Cancel an Event You Organised

> "Cancel tomorrow's team standup"

```
tool: manage-event
params:
  action: "cancel"
  eventId: "AAMkAGR..."
  comment: "Rescheduling to later this week — new invite to follow."
```

All attendees are notified that the event has been cancelled. Without a `comment`, the cancellation goes without a message.

## Delete an Event

> "Remove that old event from my calendar"

```
tool: manage-event
params:
  action: "delete"
  eventId: "AAMkAGR..."
```

Delete removes the event from your calendar. It isn't always silent: if you organised the meeting and it has attendees, Microsoft emails them a cancellation (with no message from you). To control what they receive, use `cancel` with a `comment` instead.

Microsoft Graph doesn't document a guaranteed recovery path for a deleted event, so don't count on getting it back.

## Recurring Events

`list-events` lists each occurrence of a recurring event with its own ID, plus the series ID.

- **One occurrence**: pass that occurrence's ID. Only that one is changed, declined, cancelled or deleted.
- **The whole series**: pass the series ID with `scope: "series"`:

```
tool: manage-event
params:
  action: "cancel"
  eventId: "AAMkAGR...(the series ID)"
  scope: "series"
  comment: "This meeting is finishing up. Thanks, everyone."
```

A series ID without `scope: "series"` is refused, and nothing is changed or sent, because the call would affect every occurrence. `scope: "series"` on a single event or on one occurrence is refused too: it never turns one occurrence into the whole series. To check this, the event is read before every action. If that read fails, or your AI client cancels the call while it runs, nothing is sent and the error says nothing was changed. The result of a finished call says whether it applied to one occurrence or the whole series. A `dryRun` gives the same refusals.

## Preview Before You Update, Decline, Cancel or Delete

Add `dryRun: true` to any action to see what it would do without changing or sending anything:

```
tool: manage-event
params:
  action: "cancel"
  eventId: "AAMkAGR..."
  comment: "Rescheduling to later this week."
  dryRun: true
```

The preview reads the event (nothing is written) and starts with `DRY RUN — nothing was changed.` For a recurring event it says whether one occurrence or the whole series would change. An all-day event is named by its date or dates, as in `list-events`, for example "on 2026-12-26 to 2026-12-28 (all day)". It explains who would or might get mail.

- **cancel**: "Cancels 'Team sync' on 3 Apr 2026, 9:00 am GMT+11:00 and emails a cancellation to 6 attendees (2 external)", followed by your message and the attendee list
- **decline**: the organiser who would get your response (and whether they're external), or that nobody is told when `sendResponse: false`
- **delete**: whether attendees get a cancellation (only for a meeting you organised that has attendees and isn't already cancelled), or that nobody is emailed
- **update** shows the people and rooms affected, followed by the PATCH body. For a meeting you have already sent, changing only your own `categories`, `reminderMinutesBeforeStart` or `showAs` sends no update. With unsent changes, the preview includes anyone who might get a first invitation.

If you organise the meeting and change only `attendees`, additions get invitations and removals get cancellations. Removing a distribution list can email everyone. Changing a type (for example, required to optional) **may** email that address. The preview lists type changes separately, marks external people and counts each address once, regardless of capitalisation. If you also change another field, everyone still on the event gets the update.

For example, adding one attendee and changing two types emails one recipient and may email two more. The headline and `_meta.notified` count all three, and `_meta.external` includes any external people among them.

A person is external if their domain differs from yours. Rooms count as recipients. A room counts as external only if the address was also an external person. With more than 25 people, the list names every external person first, then fills any remaining places up to 25. If your domain is unknown, it lists everyone. When the list leaves people out, `_meta.recipients` gives every recipient's `address`, `type` and `external` status, including rooms and anyone getting a cancellation.

The preview also warns when Graph would refuse the action, for example cancelling a meeting you didn't organise. A cancel or decline preview says when the event is already cancelled. If the event no longer exists or can't be read, the preview is an error, like the real call: follow the next step it gives.

## Update vs Decline vs Cancel vs Delete

| Action | Who can do it | Notifies others? | Use when |
|--------|--------------|-------------------|----------|
| `update` | Organiser (full edit) / Attendee (limited fields) | Yes — attendees notified of changes | Reschedule, edit, or change attendees on an existing event |
| `decline` | Any attendee | Yes — sends decline to organiser (unless `sendResponse: false`) | You can't attend someone else's meeting |
| `cancel` | Organiser only | Yes — notifies all attendees | You're cancelling a meeting you created |
| `delete` | Anyone | Only if you organised it and it has attendees — they get a cancellation with no message | Removing a personal event or cleaning up; prefer `cancel` for meetings you organised |

## Parameter Reference

| Parameter | What it does | Required |
|-----------|-------------|----------|
| `action` | `update`, `decline`, `cancel`, or `delete` | Yes |
| `eventId` | The event ID (from `list-events`) | Yes |
| `scope` | `series` acts on every occurrence; needs the series ID | Only for a whole recurring series |
| `comment` | Message sent with decline/cancel | No (decline/cancel only) |
| `sendResponse` | `false` declines without notifying the organiser (default `true`) | No (decline only; the other actions refuse `false`) |
| `subject`, `start`, `end`, `attendees`, `body`, `location`, `sensitivity`, `showAs`, `importance`, `categories`, `reminderMinutesBeforeStart` | Event fields to change | No (update only — pass only what changes) |
| `isOnlineMeeting` | Pass `true` to make the event an online meeting. Microsoft ignores `false` once it's online. | No (update only) |
| `bodyFormat` | `text` or `html`: how `body` is written. Guessed when left out, refused without `body` | No (update only) |
| `dryRun` | Preview any action without changing or sending anything: who would or might be emailed, with an external count (update also shows additions, removals, type changes and the PATCH body) | No |

A field that belongs to another action, such as `subject` on `cancel` or `comment` on `delete`, is refused by name before anything is sent, dry runs included. The exceptions are values that AI clients send for fields they aren't using: `null`, blank text, `0`, `false`, `[]`, `sendResponse: true`, and a time or attendee whose `dateTime` or `email` is blank count as left out there. A blank `importance`, `showAs`, `sensitivity`, `bodyFormat` or `scope` is still refused as an invalid value: leave it out or send `null`. `sendResponse: false` never does, and there `0` means `false` too: only `decline` takes it.

> **Note**: `manage-event` is marked as destructive and open-world at the tool level, because every action can email other people: a decline goes to the organiser, a cancel or delete to the attendees, and an organiser's update to the attendees. Clients that honour MCP annotations ask for confirmation before any action — including `update`. Use `dryRun: true` to preview any action first.

## Tips

- Use `list-events` first to find the event ID
- Always include a `comment` when declining or cancelling — it's courteous and helps the organiser
- Delete isn't silent for meetings you organised with attendees — they're sent a cancellation. Use `cancel` with a `comment` when you want to say why
- On `update`, the `attendees` field is a full replacement — pass everyone who should be on the event (not just the additions). Passing `attendees: []` clears the list; `null` counts as left out and changes nobody. Existing attendees keep their type (required, optional or resource) unless you pass `{email, type}` to change it.

## Related

- [View and Search Calendar Events](view-upcoming-events.md) — find the event ID to act on, including past events by date or subject
- [Create Calendar Events](create-calendar-events.md) — schedule a replacement meeting
- [Tools Reference — manage-event](../../quickrefs/tools-reference.md#calendar-3-tools)
