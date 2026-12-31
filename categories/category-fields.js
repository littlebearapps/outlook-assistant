/** Both spellings of update take the same fields (#605). */
const IDS = ['id', 'categoryId'];
const DETAILS = ['displayName', 'color'];
const UPDATE = [...IDS, ...DETAILS];

const CATEGORY_ACTION_FIELDS = {
  tool: 'manage-category',
  common: ['action'],
  actions: {
    list: ['outputVerbosity'],
    create: DETAILS,
    update: UPDATE,
    set: UPDATE,
    delete: IDS,
  },
  defaults: { outputVerbosity: 'standard', color: 'preset0' },
  hint: (action, stray) => {
    if (action === 'delete' && stray.includes('displayName')) {
      return 'Use action=list to check which category the user means before deleting by `id` alone.';
    }
    return null;
  },
};

module.exports = { CATEGORY_ACTION_FIELDS };
