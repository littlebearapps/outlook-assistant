/**
 * Calendar module for Outlook Assistant server
 */
const handleListEvents = require('./list');
const handleDeclineEvent = require('./decline');
const handleCreateEvent = require('./create');
const handleCancelEvent = require('./cancel');
const handleDeleteEvent = require('./delete');
const handleUpdateEvent = require('./update');
const { ATTENDEE_TYPES } = require('./attendees');
const {
  BODY_FORMATS,
  BODY_FORMAT_DESCRIPTION,
} = require('../utils/body-format');
const { toolMetadata } = require('../utils/risk-classes');
const { toolError } = require('../utils/tool-error');
const { refuseStrayFields } = require('../utils/action-fields');
const { EVENT_ACTION_FIELDS } = require('./event-fields');

// One attendee: an email string, or {email, type} (#249).
const ATTENDEE_ITEM_SCHEMA = {
  oneOf: [
    { type: 'string' },
    {
      type: 'object',
      properties: {
        email: { type: 'string' },
        type: { type: 'string', enum: [...ATTENDEE_TYPES] },
      },
      required: ['email'],
      additionalProperties: false,
    },
  ],
};

// A start or end as text or Graph's {dateTime, timeZone}.
const EVENT_TIME_SCHEMA = {
  oneOf: [
    { type: 'string' },
    {
      type: 'object',
      properties: {
        dateTime: { type: 'string' },
        timeZone: { type: 'string' },
      },
      required: ['dateTime'],
      additionalProperties: false,
    },
  ],
};

// Calendar tool definitions (consolidated: 5 → 3)
const calendarTools = [
  {
    name: 'list-events',
    description:
      'List calendar events for the signed-in user (read-only). Recurring events are listed as separate occurrences, each with its own `id` and its series ID. With no dates: the next year, soonest first. `startAfter` and `startBefore` set the window (at most five years). One of them alone covers five years: forward from `startAfter`, or back from `startBefore`, newest first. `subject` alone covers five years ahead, then five years back. Events already under way when the window opens are included. The result names the window searched and says when there may be more events. Cancelled meetings stay in the list with a `Cancelled:` line below the title. Each event shows subject, location, start/end, body preview and id. `count` defaults to 10 (max 100). All-day events bounded by UTC midnights show dates and UTC times only. Otherwise start/end show authoritative UTC (e.g. `2026-04-02T22:00:00.000Z`) and labelled local time (default Australia/Melbourne; override with `OUTLOOK_DEFAULT_TIMEZONE`).',
    ...toolMetadata('list-events', 'List Calendar Events'),
    inputSchema: {
      type: 'object',
      properties: {
        count: {
          type: 'number',
          description: 'Number of events to retrieve (default: 10, max: 100)',
        },
        startAfter: {
          type: 'string',
          format: 'date-time',
          description:
            'Optional ISO 8601 datetime with `Z` or a ±hh:mm offset (required). Start of the window: events under way at this time or starting after it. Without `startBefore`, the window is five years long. Example: "2026-01-01T00:00:00Z" or "2026-01-01T09:00:00+10:00".',
        },
        startBefore: {
          type: 'string',
          format: 'date-time',
          description:
            'Optional ISO 8601 datetime with `Z` or a ±hh:mm offset (required). End of the window: only events starting before this time. Without `startAfter`, the window is the five years before it, newest first. Example: "2026-02-01T00:00:00Z".',
        },
        subject: {
          type: 'string',
          description:
            'Optional substring (max 255 characters) to match against the event subject, case-insensitive (Graph `contains()`). On its own it covers five years ahead (soonest first), then five years back (newest first) if `count` leaves room. Matched as given: for `&lt;`, `&#96;`, `!\\[` or `]\\(` in a subject copied from a result, write `<`, a backtick, `![` or `](`.',
          maxLength: 255,
        },
      },
      additionalProperties: false,
      required: [],
    },
    handler: handleListEvents,
  },
  {
    name: 'create-event',
    description:
      "Create a new calendar event on the signed-in user's default calendar. Returns the created event with its `id` and `webLink`. Times show UTC and local time when available. Attendees receive invitations on save, so pass `dryRun: true` first to preview who would be invited (and how many are external) without creating anything. When `OUTLOOK_ALLOWED_RECIPIENTS` is set, every attendee must be allowed or nothing is created. Times use the configured timezone (default Australia/Melbourne; override with `OUTLOOK_DEFAULT_TIMEZONE`); omit the `Z` suffix to send local time. Use `manage-event` action=`update` to modify an event after creation, or `manage-event` action=`cancel`/`delete` to remove it. Real creates count against the session limit (`OUTLOOK_MAX_CREATE_EVENT_PER_SESSION`, else `OUTLOOK_MAX_EMAILS_PER_SESSION`), as do updates that add attendees or may send unsent invitations. A limit of 0 refuses them all.",
    ...toolMetadata('create-event', 'Create Calendar Event'),
    inputSchema: {
      type: 'object',
      properties: {
        subject: {
          type: 'string',
          description:
            'The subject of the event. Saved as given: for `&lt;`, `&#96;`, `!\\[` or `]\\(` in a subject copied from a result, write `<`, a backtick, `![` or `](`.',
        },
        start: {
          ...EVENT_TIME_SCHEMA,
          description:
            'Event start as text or {dateTime, timeZone}. Use ISO 8601 such as 2027-03-01T09:00. A date alone or a written date with a year also works.',
        },
        end: {
          ...EVENT_TIME_SCHEMA,
          description:
            'Event end as text or {dateTime, timeZone}. Use ISO 8601 such as 2027-03-01T10:00. A date alone or a written date with a year also works.',
        },
        attendees: {
          type: 'array',
          items: ATTENDEE_ITEM_SCHEMA,
          description:
            "One plain address per attendee, without a display name. Use email address strings (required attendees) or {email, type} objects, where type is 'required', 'optional' or 'resource' (a room or equipment)",
        },
        body: {
          type: 'string',
          description: 'Optional body content for the event (text or HTML)',
        },
        bodyFormat: {
          type: 'string',
          enum: BODY_FORMATS,
          description: BODY_FORMAT_DESCRIPTION,
        },
        dryRun: {
          type: 'boolean',
          description:
            'Preview only: nothing is created and no invitations are sent. Shows who would be invited and how many are external (default false).',
        },
      },
      additionalProperties: false,
      required: ['subject', 'start', 'end'],
    },
    handler: handleCreateEvent,
  },
  {
    name: 'manage-event',
    description:
      'Manage a calendar event. An occurrence ID changes only that occurrence. A series ID needs `scope: "series"` and changes every occurrence. `dryRun: true` previews who would or might get mail and how many are external. Updates also show who changes and the PATCH body. action=`update` sends only the fields you pass. Adding attendees or updating a meeting with unsent invitations counts towards the `create-event` limit. Microsoft keeps an online meeting online. A new `body` is refused there to keep the join link. action=`decline` declines an invitation (optional `comment`; `sendResponse: false` declines without notifying the organiser). action=`cancel` cancels an event you organised and emails attendees. action=`delete` removes the event from your calendar (Graph documents no guaranteed recovery); deleting a meeting you organised that has attendees still emails them a cancellation, so use `cancel` with a `comment` to control that message. There is no `accept` action. Fields for another action are refused.',
    ...toolMetadata('manage-event', 'Manage Calendar Event'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['update', 'decline', 'cancel', 'delete'],
          description: 'Action to perform (required)',
        },
        eventId: {
          type: 'string',
          description: 'The ID of the event',
        },
        id: {
          type: 'string',
          description:
            'Alias for `eventId` (canonical per the v3.7.3 alias pass).',
        },
        scope: {
          type: 'string',
          enum: ['series'],
          description:
            'Pass "series" to act on every occurrence of a recurring event, with the series ID as `eventId`. Leave it out for a single event or one occurrence, where it is refused.',
        },
        comment: {
          type: 'string',
          description:
            'Message sent with a decline or cancel (optional; omitted if not given)',
        },
        sendResponse: {
          type: 'boolean',
          description:
            "Send the decline to the organiser (action=decline only; default true). Pass false to decline without notifying the organiser. Other actions refuse false: it can't stop the emails they send.",
        },
        subject: {
          type: 'string',
          description:
            'New subject (action=update only). Saved as given: for `&lt;`, `&#96;`, `!\\[` or `]\\(` in a subject copied from a result, write `<`, a backtick, `![` or `](`.',
        },
        start: {
          ...EVENT_TIME_SCHEMA,
          description:
            'New start as text or {dateTime, timeZone} (action=update only). The update reply shows times in UTC and local time when available. ISO 8601 recommended. Leave out if unchanged. Blank times are refused.',
        },
        end: {
          ...EVENT_TIME_SCHEMA,
          description:
            'New end as text or {dateTime, timeZone} (action=update only). ISO 8601 recommended. Leave out if unchanged. Blank times are refused.',
        },
        attendees: {
          type: 'array',
          items: ATTENDEE_ITEM_SCHEMA,
          description:
            "Full replacement attendee list — pass the complete desired list, or [] to clear (action=update only). Give one plain address per entry, without a display name. Each entry is an email address string or an {email, type} object (type 'required', 'optional' or 'resource'). A string, or an object without a type, keeps the type that address already has on the event (new addresses are required); an explicit type always wins. When OUTLOOK_ALLOWED_RECIPIENTS is set, every address on the list must be allowed or the update is refused. Adding a new address or updating a meeting with unsent changes and attendees counts as one `create-event` call against its session limit. Clearing the list takes no slot.",
        },
        body: {
          type: 'string',
          description:
            'New body content, text or HTML; replaces the whole body (action=update only). Refused on an online meeting such as Teams, whose body holds the details people join with; the other fields can still be changed.',
        },
        bodyFormat: {
          type: 'string',
          enum: BODY_FORMATS,
          description: `${BODY_FORMAT_DESCRIPTION} Refused on update without \`body\` (action=update only).`,
        },
        location: {
          type: 'string',
          description: 'New location display name (action=update only)',
        },
        isOnlineMeeting: {
          type: 'boolean',
          description:
            'Pass true to make this an online meeting (action=update only). Microsoft ignores false once the meeting is online. Remove the online meeting in Outlook.',
        },
        sensitivity: {
          type: 'string',
          enum: ['normal', 'personal', 'private', 'confidential'],
          description: 'Event sensitivity classification (action=update only)',
        },
        showAs: {
          type: 'string',
          enum: [
            'free',
            'tentative',
            'busy',
            'oof',
            'workingElsewhere',
            'unknown',
          ],
          description: 'Free/busy status shown to others (action=update only)',
        },
        importance: {
          type: 'string',
          enum: ['low', 'normal', 'high'],
          description: 'Event importance flag (action=update only)',
        },
        categories: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Full replacement category list — pass [] to clear (action=update only)',
        },
        reminderMinutesBeforeStart: {
          type: 'number',
          description:
            'Minutes before start to fire the reminder (action=update only)',
        },
        dryRun: {
          type: 'boolean',
          description:
            'Preview only: nothing is changed or sent. Shows who would or might be emailed (update/decline/cancel/delete). For update, shows the PATCH body and counts possible emails for type changes. Default false.',
        },
      },
      additionalProperties: false,
      required: ['action'],
    },
    handler: async (args, call) => {
      const stray = refuseStrayFields(args, args.action, EVENT_ACTION_FIELDS);
      if (stray) return stray;
      // F-37: accept `id` as alias for `eventId` so callers don't have
      // to remember which tool uses which name. Both work; eventId
      // remains the canonical Graph param.
      const normalised = { ...args };
      if (!normalised.eventId && normalised.id) {
        normalised.eventId = normalised.id;
      }
      if (!normalised.eventId) {
        return toolError(
          'Required parameter `eventId` (or alias `id`) is missing.',
          {
            nextStep:
              'Find the event with `list-events` and pass its ID as `eventId`.',
          }
        );
      }
      args = normalised;
      switch (args.action) {
        case 'update':
          return handleUpdateEvent(args, call);
        case 'decline':
          return handleDeclineEvent(args, call);
        case 'cancel':
          return handleCancelEvent(args, call);
        case 'delete':
          return handleDeleteEvent(args, call);
        default:
          return toolError(
            "Invalid action. Use 'update', 'decline', 'cancel', or 'delete'."
          );
      }
    },
  },
];

module.exports = {
  calendarTools,
  handleListEvents,
  handleDeclineEvent,
  handleCreateEvent,
  handleCancelEvent,
  handleDeleteEvent,
  handleUpdateEvent,
};
