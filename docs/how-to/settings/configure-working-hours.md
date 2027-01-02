---
title: "How to Configure Working Hours"
description: "Set your working hours and time zone so Outlook knows when you're available for scheduling."
tags: [outlook-assistant, settings, how-to]
---

# How to Configure Working Hours

Set your work days, hours, and time zone so Outlook can show your availability correctly for scheduling.

## View Current Working Hours

> "What are my current working hours?"

```
tool: mailbox-settings
params:
  action: "get"
  section: "workingHours"
```

## Set Work Days and Hours

> "Set my working hours to 9am–5:30pm Monday to Friday"

```
tool: mailbox-settings
params:
  action: "set-working-hours"
  startTime: "9:00"
  endTime: "17:30"
  daysOfWeek: ["monday", "tuesday", "wednesday", "thursday", "friday"]
```

## Set a Non-Standard Schedule

> "I work Tuesday to Saturday, 10am–6pm"

```
tool: mailbox-settings
params:
  action: "set-working-hours"
  startTime: "10:00"
  endTime: "18:00"
  daysOfWeek: ["tuesday", "wednesday", "thursday", "friday", "saturday"]
```

## Change Your Time Zone

> "Update my timezone to Australia/Melbourne"

```
tool: mailbox-settings
params:
  action: "set-working-hours"
  timeZone: "Australia/Melbourne"
```

This changes only the time zone for working hours. Outlook may show its Windows name, such as `AUS Eastern Standard Time` for `Australia/Melbourne`.

## Parameter Reference

| Parameter | What it does | Example |
|-----------|-------------|---------|
| `action` | Must be `set-working-hours` | `"set-working-hours"` |
| `startTime` | Work start time | `"9:00"` |
| `endTime` | Work end time | `"17:30"` |
| `daysOfWeek` | Work days, or `[]` to clear them all | `["monday", "friday"]` |
| `timeZone` | IANA time zone name | `"Australia/Melbourne"` |

Pass only the fields you want to change. Omitted fields keep their values. A field for another action, such as `startDateTime`, is refused before anything changes. Unused fields with filler values, such as `enabled: false`, count as left out. To switch automatic replies off, use `action: "set-auto-replies"`.

- Use 24-hour times. `9:00`, `09:00` and `09:00:00` mean the same thing. Outlook stores whole minutes, so `9:05:30` becomes `09:05`.
- The start must be before the end. To move the whole day past the current end, pass both times in one call.
- Day names are case-insensitive. Outlook can reorder them. An empty `daysOfWeek` list clears the week and shows as **Work Days**: none.

## Check the result

The server reads the hours back before it starts another working-hours change in the same process. The result shows what Outlook stored.

- If only some fields matched, the result names the ones that matched and shows both values for each difference. `_meta.notApplied` lists the fields that differed.
- If none matched, the call reports an error. Check the stored hours in Outlook before making a different change. Don't repeat the same call.
- If the server can't tell whether two time zone names mean the same thing, it shows both names without counting a mismatch.
- If the check failed or a requested value was missing, `_meta.confirmed` is `false`. Read `section: "workingHours"` with `action: "get"` before repeating the change.
- If Microsoft refuses a conflicting update with a 412 and the result says nothing changed, retry once.

## Related

- [Set Out-of-Office](set-out-of-office.md) — configure auto-replies
- [View Upcoming Events](../calendar/view-upcoming-events.md) — check your calendar
- [Tools Reference — mailbox-settings](../../quickrefs/tools-reference.md#settings-1-tool)
