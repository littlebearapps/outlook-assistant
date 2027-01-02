/** Which fields each manage-contact action takes (#605). */
const DETAILS = [
  ...['displayName', 'firstName', 'lastName', 'email', 'emails'],
  ...['mobilePhone', 'companyName', 'jobTitle', 'notes'],
];

const CONTACT_ACTION_FIELDS = {
  tool: 'manage-contact',
  common: ['action'],
  actions: {
    list: ['count', 'skip', 'folder', 'folderName', 'outputVerbosity'],
    'list-folders': [],
    search: ['query', 'count', 'outputVerbosity'],
    get: ['id'],
    create: [...DETAILS, 'count'],
    update: ['id', ...DETAILS, 'count'],
    delete: ['id', 'dryRun', 'count'],
  },
  // The schema promises to accept count even when it has no effect (#605).
  ignored: { create: ['count'], update: ['count'], delete: ['count'] },
  // Some clients fill unused paging fields with -1 (#582).
  defaults: { outputVerbosity: 'standard', count: -1, skip: -1 },
  hint: (action, stray) => {
    if (action === 'delete' && stray.some((name) => DETAILS.includes(name))) {
      return 'Check which contact the user means before deleting by `id` alone. Preview it with `dryRun: true`.';
    }
    return null;
  },
};

module.exports = { CONTACT_ACTION_FIELDS };
