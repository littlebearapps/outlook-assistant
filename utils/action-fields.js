/**
 * Which fields each action of a tool takes. One schema covers every action, so
 * a field meant for another one passes validation. It is refused by name,
 * before any request: the caller must never be told a call worked while part
 * of it was ignored (#505, #536).
 */
const { toolError } = require('./tool-error');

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
 */
function whereTheyGo(names, actions) {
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
    return `${joinNames(fields)} ${one ? 'goes' : 'go'} with ${takers}: leave ${one ? 'it' : 'them'} out here, or make that change in a call of its own.`;
  });
}

/**
 * Refuse a call that gives a field its action doesn't take, else null.
 * @param {object} args - Tool arguments
 * @param {string} action - The action the call runs
 * @param {object} spec - As for `strayFields`, with `tool` and `step(name,
 *   {action, stray})`: what to do about a field, or null for which action
 *   takes it
 * @returns {object|null} MCP tool error or null
 */
function refuseStrayFields(args, action, spec) {
  const stray = strayFields(args, action, spec);
  if (stray.length === 0) return null;
  const own = stray.map((name) => spec.step?.(name, { action, stray }));
  const rest = stray.filter((_name, i) => !own[i]);
  return toolError(
    `${spec.tool} action=${action} does not take ${joinNames(stray)}. Nothing was sent or changed.`,
    { nextStep: [...own, ...whereTheyGo(rest, spec.actions)] }
  );
}

module.exports = { isGiven, joinNames, refuseStrayFields, strayFields };
