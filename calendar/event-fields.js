/** Which fields each `manage-event` action takes (#536). */

/** Who hears of each action, whatever `sendResponse` says. */
const ALWAYS_EMAILED = {
  update:
    "When the user organised the meeting, its attendees are emailed the update, and `sendResponse` can't stop that.",
  cancel:
    "Cancelling emails a cancellation to every attendee, and `sendResponse` can't stop that.",
  delete:
    "When the user organised the meeting, its attendees are emailed a cancellation, and `sendResponse` can't stop that.",
};

const EVENT_ACTION_FIELDS = {
  tool: 'manage-event',
  common: ['action', 'eventId', 'id', 'scope', 'dryRun'],
  actions: {
    update: [
      ...['subject', 'start', 'end', 'attendees', 'body', 'bodyFormat'],
      ...['location', 'isOnlineMeeting', 'sensitivity', 'showAs'],
      ...['importance', 'categories', 'reminderMinutesBeforeStart'],
    ],
    decline: ['comment', 'sendResponse'],
    cancel: ['comment'],
    delete: [],
  },
  // So `sendResponse: false`, which asks for nobody to be told, is no filler.
  defaults: { sendResponse: true },
  step: (name, { action }) => {
    if (name === 'sendResponse') {
      return `${ALWAYS_EMAILED[action]} It goes with action=decline only. Preview with \`dryRun: true\` to see who would be emailed, ask the user, then repeat the call without \`sendResponse\`.`;
    }
    if (name === 'comment' && action === 'delete') {
      return '`comment` goes with action=decline (sent to the organiser) or action=cancel (sent to the attendees). A deletion carries no message: use one of those, or leave `comment` out.';
    }
    return null;
  },
};

module.exports = { EVENT_ACTION_FIELDS };
