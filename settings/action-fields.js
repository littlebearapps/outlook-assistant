/** Which fields each `mailbox-settings` action takes (#536). */

const HOURS = ['startTime', 'endTime', 'daysOfWeek'];
const SCHEDULE = ['startDateTime', 'endDateTime'];

const SETTINGS_ACTION_FIELDS = {
  tool: 'mailbox-settings',
  common: ['action', 'dryRun'],
  actions: {
    get: ['section'],
    'set-auto-replies': [
      ...['enabled', ...SCHEDULE, 'internalReplyMessage'],
      ...['externalReplyMessage', 'externalAudience'],
    ],
    'set-working-hours': [...HOURS, 'timeZone'],
  },
  defaults: { section: 'all' },
  step: (name, { action }) => {
    if (action === 'set-auto-replies' && HOURS.includes(name)) {
      return "`startTime`, `endTime` and `daysOfWeek` go with action=set-working-hours. Automatic replies run from one date and time to another: pass both as `startDateTime` and `endDateTime`, and ask the user for any you don't have.";
    }
    if (action === 'set-auto-replies' && name === 'timeZone') {
      return '`timeZone` goes with action=set-working-hours. To say which zone the reply times are in, put `Z` or an offset such as +11:00 on `startDateTime` and `endDateTime`, and leave `timeZone` out.';
    }
    if (action === 'set-working-hours' && SCHEDULE.includes(name)) {
      return '`startDateTime` and `endDateTime` go with action=set-auto-replies. Working hours take `startTime` and `endTime` (HH:MM) and `daysOfWeek`.';
    }
    return null;
  },
};

module.exports = { SETTINGS_ACTION_FIELDS };
