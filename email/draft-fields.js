/** Which fields each `draft` action takes (#505). */
const { joinNames, refuseStrayFields } = require('../utils/action-fields');

const MESSAGE = [
  ...['to', 'cc', 'bcc', 'subject', 'importance'],
  ...['body', 'bodyFormat'],
];

/** By action, besides `action`, `sharedMailbox` and `dryRun`. */
const ACTION_FIELDS = {
  create: [...MESSAGE, 'checkRecipients'],
  update: ['id', ...MESSAGE, 'replaceThread'],
  send: ['id'],
  delete: ['id'],
  reply: ['id', ...MESSAGE, 'comment'],
  'reply-all': ['id', ...MESSAGE, 'comment'],
  forward: ['id', ...MESSAGE, 'comment'],
};

/** What to do about a field, whatever the action. */
const FIELD_STEPS = {
  id: 'action=create always makes a new draft: use action=update to change the draft with this `id`.',
  comment:
    '`comment` is for reply, reply-all and forward: pass the text as `body`.',
  checkRecipients:
    '`checkRecipients` is for action=create: run `get-mail-tips` on the recipients to check them.',
  replaceThread: '`replaceThread` goes with action=update and a `body`.',
};

const DRAFT_ACTION_FIELDS = {
  tool: 'draft',
  common: ['action', 'sharedMailbox', 'dryRun'],
  actions: ACTION_FIELDS,
  step: (name, { action, stray }) =>
    FIELD_STEPS[name] ||
    (action === 'send'
      ? 'Make the change with action=update, show the user the draft, then send it with only its `id`.'
      : `Leave ${joinNames(stray)} out.`),
};

/**
 * Refuse a call that gives a field its action doesn't take, else null.
 * @param {object} args - Draft tool arguments, with a known `action`
 * @returns {object|null} MCP tool error or null
 */
function refuseUnusedFields(args) {
  return refuseStrayFields(args, args.action, DRAFT_ACTION_FIELDS);
}

module.exports = { DRAFT_ACTION_FIELDS, joinNames, refuseUnusedFields };
