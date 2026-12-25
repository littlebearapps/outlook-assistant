/**
 * Which fields each `draft` action takes (#505). A field an action doesn't
 * take is refused by name, before any request: the caller must never be told
 * a call worked while part of it was ignored.
 */
const { toolError } = require('../utils/tool-error');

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
const COMMON_FIELDS = new Set(['action', 'sharedMailbox', 'dryRun']);

/** Text that asks for nothing when blank; blank elsewhere can mean "clear". */
const NOTHING_WHEN_BLANK = new Set(['id', 'comment']);

/** What to do about a field, whatever the action. */
const FIELD_STEPS = {
  id: 'action=create always makes a new draft: use action=update to change the draft with this `id`.',
  comment:
    '`comment` is for reply, reply-all and forward: pass the text as `body`.',
  checkRecipients:
    '`checkRecipients` is for action=create: run `get-mail-tips` on the recipients to check them.',
  replaceThread: '`replaceThread` goes with action=update and a `body`.',
};

/** "a", "a and b" or "a, b and c". */
function joinNames(names) {
  return [names.slice(0, -1).join(', '), names.at(-1)]
    .filter(Boolean)
    .join(' and ');
}

/** Whether a value asks for something. Null means left out (#494). */
function isGiven(name, value) {
  if (value === undefined || value === null || value === false) return false;
  return !(NOTHING_WHEN_BLANK.has(name) && String(value).trim() === '');
}

/**
 * Refuse a call that gives a field its action doesn't take, else null.
 * @param {object} args - Draft tool arguments, with a known `action`
 * @returns {object|null} MCP tool error or null
 */
function refuseUnusedFields(args) {
  const { action } = args;
  const taken = new Set(ACTION_FIELDS[action]);
  const unused = Object.keys(args).filter(
    (name) =>
      !COMMON_FIELDS.has(name) && !taken.has(name) && isGiven(name, args[name])
  );
  if (unused.length === 0) return null;

  const steps = unused.map(
    (name) =>
      FIELD_STEPS[name] ||
      (action === 'send'
        ? 'Make the change with action=update, show the user the draft, then send it with only its `id`.'
        : `Leave ${joinNames(unused)} out.`)
  );
  return toolError(
    `draft action=${action} does not take ${joinNames(unused)}. Nothing was sent or changed.`,
    { nextStep: steps }
  );
}

module.exports = { ACTION_FIELDS, joinNames, refuseUnusedFields };
