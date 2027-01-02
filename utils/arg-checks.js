/**
 * Argument checks a published schema can't carry (#288), per tool: they
 * depend on the action, or need a `format` that isn't a JSON Schema one
 * (clients may reject a schema with a format they don't know). Run by the
 * dispatcher after the schema check, before sign-in. Checks a handler
 * already makes before sign-in, with its own message, are not repeated here.
 */
const { isEventTime } = require('../calendar/event-time');
const { inlineText } = require('./response-formatter');
const { truncate } = require('./schema-coerce');

/**
 * Whether text can be one email address. Only certain mistakes are refused:
 * a name without an address, or several addresses in one value. Exchange's
 * own `/o=…` addresses pass.
 */
function isOneAddress(value) {
  const text = value.trim();
  if (text === '' || /^\/o=/i.test(text)) return true;
  // Catch two addresses pasted together, even without a separator (#571).
  const at = text.indexOf('@');
  if (/\s/.test(text) || at !== text.lastIndexOf('@')) return false;
  return at !== -1 || text.startsWith('/');
}

// Keep a refused address in angle brackets from becoming a mail link (#571).
const quote = (v) => `'${inlineText(truncate(v, 40)).replaceAll('<', '&lt;')}'`;

const addressProblem = (field, value) =>
  typeof value === 'string' && !isOneAddress(value)
    ? `${field}: expected one email address without the name, e.g. "sam@example.com" (got ${quote(value)}).`
    : null;

/** Problems with `start`, `end` and `attendees`. */
function eventProblems(args) {
  const times = ['start', 'end'].map((name) => {
    const nested = typeof args[name] === 'object';
    const value = nested ? args[name]?.dateTime : args[name];
    return typeof value === 'string' && !isEventTime(value)
      ? `${name}${nested ? '.dateTime' : ''}: expected an ISO 8601 date-time, e.g. "2026-03-01T09:00:00" (got ${quote(value)}).`
      : null;
  });
  const attendees = (args.attendees || []).map((entry, i) =>
    typeof entry === 'string'
      ? addressProblem(`attendees[${i}]`, entry)
      : addressProblem(`attendees[${i}].email`, entry.email)
  );
  return [...times, ...attendees];
}

/** Checks by tool. Each returns a line per problem, null where all is well. */
const ARG_CHECKS = {
  'create-event': eventProblems,
  'manage-event': (args) =>
    args.action === 'update' ? eventProblems(args) : [],
  // `delete` still takes any text, so an old bad entry can be removed.
  'manage-focused-inbox': (args) =>
    args.action === 'set'
      ? [addressProblem('emailAddress', args.emailAddress)]
      : [],
};

/**
 * @param {string} toolName
 * @param {object} args - Arguments that already fit the tool's schema
 * @returns {string[]} one line per problem; empty when there are none
 */
function argProblems(toolName, args) {
  const problems = (ARG_CHECKS[toolName]?.(args) ?? []).filter(Boolean);
  // A lone surrogate can't go in a URL. Check the whole batch before
  // sending any of it or taking a session slot (#431).
  for (const [name, value] of Object.entries(args)) {
    const isId =
      /(?:^id|Id)s?$/.test(name) ||
      (toolName === 'manage-contact' && name === 'folder');
    if (!isId) continue;
    const ids = Array.isArray(value) ? value : [value];
    if (ids.some((id) => /\p{Surrogate}/u.test(id))) {
      problems.push(
        `${name}: the ID contains invalid Unicode. Copy it again from the list or search result.`
      );
    }
  }
  return problems;
}

module.exports = { argProblems, isEventTime, isOneAddress };
