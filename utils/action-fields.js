/**
 * Which fields each action of a tool takes. One schema covers every action, so
 * a field meant for another one passes validation. Refuse it before a
 * change (#505, #536), or name it above a successful read (#605).
 */
const { toolError } = require('./tool-error');
const { classify, TOOL_RISK } = require('./risk-classes');
const { RULE_ACTION_FIELDS } = require('../rules/action-fields');
const { CONTACT_ACTION_FIELDS } = require('../contacts/action-fields');
const { CATEGORY_ACTION_FIELDS } = require('../categories/category-fields');
const {
  FOCUSED_INBOX_ACTION_FIELDS,
} = require('../categories/focused-inbox-fields');
const { FOLDER_ACTION_FIELDS } = require('../folder/action-fields');
const { ATTACHMENT_ACTION_FIELDS } = require('../email/attachment-fields');
const { UPDATE_EMAIL_ACTION_FIELDS } = require('../email/update-email-fields');

// Draft, events and settings keep their own checks, including settings get.
const DISPATCH_FIELDS = [
  RULE_ACTION_FIELDS,
  CONTACT_ACTION_FIELDS,
  CATEGORY_ACTION_FIELDS,
  FOCUSED_INBOX_ACTION_FIELDS,
  FOLDER_ACTION_FIELDS,
  ATTACHMENT_ACTION_FIELDS,
  UPDATE_EMAIL_ACTION_FIELDS,
];

/** "a", "a and b" or "a, b and c". */
function joinNames(names) {
  return [names.slice(0, -1).join(', '), names.at(-1)]
    .filter(Boolean)
    .join(' and ');
}

/** The part an event time or an attendee means nothing without. */
const MAIN_PARTS = ['dateTime', 'email'];

/**
 * Whether a value asks for something. Null means left out (#494), and so does
 * a blank, false or 0 one here, or a list or object of only those: some
 * clients fill every unused field with them. An event time without its
 * `dateTime`, or an attendee without an `email`, asks for nothing either,
 * whatever zone or type stands beside it.
 */
function isGiven(value) {
  if (value === undefined || value === null) return false;
  if (value === false || value === 0) return false;
  if (typeof value === 'object') {
    const main = MAIN_PARTS.find((part) => Object.hasOwn(value, part));
    return main ? isGiven(value[main]) : Object.values(value).some(isGiven);
  }
  return String(value).trim() !== '';
}

/**
 * The fields a call gives that its action doesn't take, in the order given.
 * @param {object} args - Tool arguments
 * @param {string} action - The action the call runs
 * @param {{common: string[], actions: Object<string, string[]>, defaults?: object}} spec
 *   common: fields every action takes; actions: what each one adds;
 *   defaults: the value a field has when left out. Some clients fill it in, and
 *   it asks for nothing; where it is true, false does
 * @returns {string[]}
 */
function strayFields(args, action, { common, actions, defaults = {} }) {
  if (!Object.hasOwn(actions, action)) return [];
  const taken = new Set([...common, ...actions[action]]);
  return Object.entries(args)
    .filter(
      ([name, value]) =>
        !taken.has(name) &&
        value !== defaults[name] &&
        (isGiven(value) || (value === false && defaults[name] === true))
    )
    .map(([name]) => name);
}

/**
 * Which action takes the fields: one step for all that share an answer.
 * @param {string[]} names
 * @param {Object<string, string[]>} actions
 * @param {string} [hint] - More specific instructions for this call
 */
function whereTheyGo(names, actions, hint) {
  const groups = new Map();
  for (const name of names) {
    const takers = Object.keys(actions)
      .filter((action) => actions[action].includes(name))
      .map((action) => `action=${action}`)
      .join(' or ');
    groups.set(takers, [...(groups.get(takers) || []), `\`${name}\``]);
  }
  return [...groups].map(([takers, fields]) => {
    const one = fields.length === 1;
    const belongs = `${joinNames(fields)} ${one ? 'goes' : 'go'} with ${takers}`;
    if (hint) return `${belongs}.`;
    return `${belongs}: leave ${one ? 'it' : 'them'} out here, or make that change in a call of its own.`;
  });
}

/**
 * Refuse a call that gives a field its action doesn't take, else null.
 * @param {object} args - Tool arguments
 * @param {string} action - The action the call runs
 * @param {object} spec - As for `strayFields`, with `tool` and `step(name,
 *   {action, stray})`: what to do about a field, or null for which action
 *   takes it. An optional hint(action, stray) adds advice for the whole call.
 * @returns {object|null} MCP tool error or null
 */
function refuseStrayFields(args, action, spec) {
  const stray = strayFields(args, action, spec);
  if (stray.length === 0) return null;
  const hint = spec.hint?.(action, stray);
  const own = stray.map((name) => spec.step?.(name, { action, stray }));
  const rest = stray.filter((_name, i) => !own[i]);
  return toolError(
    `${spec.tool} action=${action} does not take ${joinNames(stray)}. Nothing was sent or changed.`,
    { nextStep: [...own, ...whereTheyGo(rest, spec.actions, hint), hint] }
  );
}

/**
 * Check after the read-only and dry-run gates, before the handler (#605).
 * A wider read can still answer. Name only schema fields, never their values.
 */
function checkActionFields(tool, args) {
  const spec = DISPATCH_FIELDS.find((entry) => entry.tool === tool);
  if (!spec) return {};
  const action = args.action ?? TOOL_RISK[tool].defaultAction;
  let stray;
  if (classify(tool, action) === 'read') {
    stray = strayFields(args, action, spec);
  } else {
    const refusal = refuseStrayFields(args, action, spec);
    if (refusal) return { refusal };
    // Keep fields documented as ignored for older callers, with a note.
    const ignored = spec.ignored?.[action] || [];
    stray = ignored.filter(
      (name) => isGiven(args[name]) && args[name] !== spec.defaults?.[name]
    );
  }
  if (!stray.length) return {};
  const names = joinNames(stray.map((name) => `\`${name}\``));
  const verb = stray.length === 1 ? 'was' : 'were';
  const note = `> For \`${tool} action=${action}\`, ${names} ${verb} not applied.`;
  return { stray, note: note + (spec.note?.(stray) || '') };
}

module.exports = {
  DISPATCH_FIELDS,
  checkActionFields,
  isGiven,
  joinNames,
  refuseStrayFields,
  strayFields,
};
