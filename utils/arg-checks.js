/**
 * Argument checks a published schema can't carry (#288), per tool: they
 * depend on the action, or need a `format` that isn't a JSON Schema one
 * (clients may reject a schema with a format they don't know). Run by the
 * dispatcher after the schema check, before sign-in. Checks a handler
 * already makes before sign-in, with its own message, are not repeated here.
 */
const { parseDateFilter } = require('./date-filter');
const { truncate } = require('./schema-coerce');

/** A date, extended or basic, with whatever follows it. */
const LEADING_DATE = /^(\d{4})(-?)(\d{2})\2(\d{2})(?!\d)(.*)$/s;
/** An ISO 8601 time after the date: hours and minutes, then anything. */
const LEADING_TIME = /^[T ](\d{2}):?(\d{2})/i;

/**
 * Whether Graph could read an event's start or end. Only what can't be a
 * date-time is refused: a day or time that doesn't exist, or text with no
 * readable date in it. A date alone, a missing zone, a space for the `T`
 * and other written dates with a year go to Graph, as they always did.
 */
function isEventTime(value) {
  const text = value.trim();
  if (text === '') return true; // not given
  const date = LEADING_DATE.exec(text);
  if (!date) return /\d{4}/.test(text) && !Number.isNaN(Date.parse(text));
  const [, year, , month, day, rest] = date;
  if (Number.isNaN(parseDateFilter(`${year}-${month}-${day}`))) return false;
  const time = LEADING_TIME.exec(rest);
  if (!time) return rest.trim() === '' || /\d/.test(rest);
  const [hour, minute] = [Number(time[1]), Number(time[2])];
  return minute < 60 && hour * 60 + minute <= 24 * 60;
}

/**
 * Whether text can be one email address. Only certain mistakes are refused:
 * a name without an address, or several addresses in one value. Exchange's
 * own `/o=…` addresses pass.
 */
function isOneAddress(value) {
  const text = value.trim();
  if (text === '' || text.startsWith('/')) return true;
  const addresses = text.split(/[,;]/).filter((part) => part.includes('@'));
  return addresses.length === 1;
}

const quote = (v) => `'${truncate(v, 40)}'`;

const addressProblem = (field, value) =>
  typeof value === 'string' && !isOneAddress(value)
    ? `${field}: expected one email address, e.g. "sam@example.com" (got ${quote(value)}).`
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
  return (ARG_CHECKS[toolName]?.(args) ?? []).filter(Boolean);
}

module.exports = { argProblems, isEventTime, isOneAddress };
