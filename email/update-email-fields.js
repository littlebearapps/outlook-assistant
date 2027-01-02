/** Every action checks id against ids. Only flag sets dates (#605). */
const UPDATE_EMAIL_ACTION_FIELDS = {
  tool: 'update-email',
  common: ['action', 'id', 'ids', 'sharedMailbox', 'email'],
  actions: {
    'mark-read': [],
    'mark-unread': [],
    flag: ['dueDateTime', 'startDateTime'],
    unflag: [],
    complete: [],
  },
};

module.exports = { UPDATE_EMAIL_ACTION_FIELDS };
