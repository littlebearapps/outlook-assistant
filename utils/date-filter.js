/**
 * Received-date filters (`receivedAfter`, `receivedBefore`): the one
 * validator search-emails, its conversation listing and export use, so an
 * invalid date is refused the same way everywhere, before sign-in or any
 * Graph request. Dropping one would widen the search, and Date alone rolls
 * `2026-02-30` over to 2 March. (#402, building on #400)
 */
const { toolError } = require('./tool-error');
const { clipText } = require('./clip-text');

/** What a received-date filter accepts, for error messages. */
const DATE_FILTER_FORMAT =
  'an ISO 8601 date such as 2026-02-28, or a date-time such as 2026-02-28T09:30:00Z or 2026-02-28T09:30:00+10:00';

// ISO 8601 extended format: YYYY, YYYY-MM or YYYY-MM-DD, then optionally a
// time (`T` or a space; hh:mm, :ss, fractional seconds) and a zone (`Z`,
// ±hh:mm or ±hhmm). A date-time without a zone is read in the server's local
// time, as Date has always read it here.
const DATE_FILTER =
  /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?)?)?$/i;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Whether year/month/day name a day on the calendar (no 30 Feb roll-over). */
function isCalendarDay(year, month, day) {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return day <= (month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1]);
}

/** The checked text for later comparisons and its instant, or null. */
function readDateFilter(value) {
  if (typeof value !== 'string') return null;
  const m = DATE_FILTER.exec(value);
  if (!m) return null;
  const [year, month = 1, day = 1] = m
    .slice(1, 4)
    .map((x) => (x === undefined ? undefined : Number(x)));
  if (!isCalendarDay(year, month, day)) return null;
  if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59)) {
    return null;
  }
  if (m[6] !== undefined && Number(m[6]) > 59) return null;
  // With a space, Date accepts impossible offsets and reads 0001 as 2001.
  // Keep the strict spelling wherever the window is parsed again (#569).
  const text = value
    .toUpperCase()
    .replace(' ', 'T')
    .replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const time = Date.parse(text);
  return Number.isNaN(time) ? null : { text, time };
}

/** Epoch milliseconds, or NaN for an invalid date. */
function parseDateFilter(value) {
  return readDateFilter(value)?.time ?? NaN;
}

/**
 * Read `receivedAfter` and `receivedBefore` from `source`.
 *
 * @param {object} [source] - The tool arguments, or export's `searchQuery`
 * @param {string} [prefix] - Prefix for the parameter names in the error,
 *   e.g. `searchQuery.`
 * @returns {{window: {receivedAfter: string, receivedBefore: string}} | {error: object}}
 *   The window, each value normalised or '' when not given; or the tool error
 *   for the first invalid one.
 */
function readReceivedWindow(source = {}, prefix = '') {
  const window = {};
  for (const key of ['receivedAfter', 'receivedBefore']) {
    const raw = source?.[key];
    if (raw === undefined || raw === null || raw === '') {
      window[key] = '';
      continue;
    }
    const date = readDateFilter(typeof raw === 'string' ? raw.trim() : raw);
    if (!date) {
      const name = `${prefix}${key}`;
      const shown = clipText(String(raw), { units: 40 });
      return {
        error: toolError(`\`${name}\` is not a valid date: "${shown}".`, {
          nextStep: `Give \`${name}\` as ${DATE_FILTER_FORMAT}, then retry.`,
        }),
      };
    }
    window[key] = date.text;
  }
  return { window };
}

/**
 * A valid `receivedBefore` as the instant to compare with, for `le`. Graph
 * shows received times to the second but compares the fraction it stored
 * (measured: `le …:31.000Z` misses a message shown as :31), so a whole second
 * is taken to its end. A fraction the caller gave is kept, rounded up to the
 * next millisecond. (#530)
 * @param {string} value
 * @returns {string} - UTC, ISO 8601 with milliseconds
 */
function receivedBeforeBound(value) {
  const time = Date.parse(value);
  const fraction = /\.(\d+)/.exec(value)?.[1] || '';
  if (!Number(fraction)) return new Date(time + 999).toISOString();
  const finer = Number(fraction.slice(3)) > 0;
  return new Date(finer ? time + 1 : time).toISOString();
}

module.exports = {
  DATE_FILTER_FORMAT,
  isCalendarDay,
  readDateFilter,
  parseDateFilter,
  readReceivedWindow,
  receivedBeforeBound,
};
