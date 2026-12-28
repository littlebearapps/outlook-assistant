/** Which fields each `manage-event` action takes (#536). */

/** Who can hear of each action, whatever `sendResponse` says. */
const EMAILS = {
  update: 'An update can email the attendees',
  cancel: 'Cancelling emails a cancellation to every attendee',
  delete: 'Deleting can email the attendees a cancellation',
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
      return `\`sendResponse\` goes with action=decline only. ${EMAILS[action]}, and it can't stop that. Repeat the call without \`sendResponse\`, with \`dryRun: true\` first to see who would be emailed, and ask the user before the real one.`;
    }
    if (name === 'comment' && action === 'delete') {
      return '`comment` goes with action=decline (sent to the organiser) or action=cancel (sent to the attendees). A deletion carries no message: use one of those, or leave `comment` out.';
    }
    return null;
  },
};

module.exports = { EVENT_ACTION_FIELDS };
