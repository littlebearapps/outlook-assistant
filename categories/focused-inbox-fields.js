/** Only set takes a sender name and destination (#605). */
const FOCUSED_INBOX_ACTION_FIELDS = {
  tool: 'manage-focused-inbox',
  common: ['action'],
  actions: {
    list: ['outputVerbosity'],
    set: ['emailAddress', 'name', 'classifyAs'],
    delete: ['emailAddress'],
  },
  defaults: { outputVerbosity: 'standard', classifyAs: 'focused' },
  hint: (action, stray) => {
    if (action === 'delete' && stray.includes('name')) {
      return 'Check which sender the user means before deleting by `emailAddress` alone.';
    }
    return null;
  },
};

module.exports = { FOCUSED_INBOX_ACTION_FIELDS };
