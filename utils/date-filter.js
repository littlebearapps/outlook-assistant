/**
 * Received-date filters (`receivedAfter`, `receivedBefore`): the one
 * validator search-emails, its conversation listing and export use, so an
 * invalid date is refused the same way everywhere, before sign-in or any
 * Graph request. Dropping one would widen the search, and Date alone rolls
 * `2026-02-30` over to 2 March. (#402, building on #400)
 */
const { toolError } = require('./tool-error');
const { clipText } = require('./clip-text');
const { inlineTimeZone } = require('./response-formatter');
const { zonedParts, zonedWallTimeToUtcMs } = require('./datetime');

const FIRST = Date.parse('0001-01-01T00:00:00Z');
const LAST = Date.parse('9999-12-31T23:59:59.999Z');

/** What a received-date filter accepts, for error messages. */
const DATE_FILTER_FORMAT =
  'an ISO 8601 date such as 2026-02-28, or a date-time such as 2026-02-28T09:30:00Z or 2026-02-28T09:30:00+10:00';

// ISO 8601 extended format: YYYY, YYYY-MM or YYYY-MM-DD, then optionally a
// time (`T` or a space; hh:mm, :ss, fractional seconds) and a zone (`Z`,
// ±hh:mm or ±hhmm). Without a zone use OUTLOOK_DEFAULT_TIMEZONE, including
// the start of a day, month or year (#587).
const DATE_FILTER =
  /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?)?)?$/i;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Whether year/month/day name a day on the calendar (no 30 Feb roll-over). */
function isCalendarDay(year, month, day) {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return day <= (month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1]);
}

/** UTC text and its instant, null for a bad date, or a zone error. */
function readDateFilter(value, name = 'receivedAfter') {
  if (typeof value !== 'string') return null;
  const m = DATE_FILTER.exec(value);
  if (!m) return null;
  const [
    ,
    year,
    month = '01',
    day = '01',
    hour,
    minute = '00',
    second = '00',
    fraction = '',
    zone,
  ] = m;
  if (!isCalendarDay(Number(year), Number(month), Number(day))) return null;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) {
    return null;
  }
  // With a space, Date accepts impossible offsets and reads 0001 as 2001 (#569).
  const wall = `${year}-${month}-${day}T${hour || '00'}:${minute}:${second}`;
  let digits = fraction;
  let ms;
  if (zone) {
    ms = Date.parse(wall + zone.toUpperCase());
    if (Number.isNaN(ms)) return null;
  } else {
    const tz = require('../config').DEFAULT_TIMEZONE;
    // A date alone always starts at the first midnight, even for an end.
    const last = hour && name.endsWith('receivedBefore');
    ms = zonedWallTimeToUtcMs(wall, tz, last ? 'last' : 'first');
    if (Number.isNaN(ms)) {
      const shown = inlineTimeZone(tz);
      return {
        error: toolError(
          `OUTLOOK_DEFAULT_TIMEZONE is "${shown}", which isn't a time zone name this server recognises, so \`${name}\` can't be read without a time zone.`,
          {
            nextStep:
              'Set OUTLOOK_DEFAULT_TIMEZONE to an IANA name such as Australia/Melbourne and restart the server, or retry with `Z` or an offset such as +11:00 on the time.',
          }
        ),
      };
    }
    // Preserve order across the gap, even from 02:10:00.9 to 02:20:00.1.
    if (fraction && zonedParts(ms, tz).wallMs !== Date.parse(`${wall}Z`)) {
      digits = '';
    }
  }
  if (ms < FIRST) return { text: '0001-01-01T00:00:00Z', time: FIRST };
  if (ms > LAST) return { text: new Date(LAST).toISOString(), time: LAST };
  // Date loses digits needed to round receivedBefore up (#530).
  const text = `${new Date(ms).toISOString().slice(0, 19)}${digits}Z`;
  return { text, time: Date.parse(text) };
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
 * @param {{ignoreZoneError?: boolean}} [options] - For unused search dates only
 * @returns {{window: {receivedAfter: string, receivedBefore: string}} | {error: object}}
 *   The window, each value normalised or '' when not given; or the tool error
 *   for the first invalid one.
 */
function readReceivedWindow(
  source = {},
  prefix = '',
  { ignoreZoneError = false } = {}
) {
  const window = {};
  for (const key of ['receivedAfter', 'receivedBefore']) {
    const raw = source?.[key];
    if (raw === undefined || raw === null || raw === '') {
      window[key] = '';
      continue;
    }
    const name = `${prefix}${key}`;
    const date = readDateFilter(
      typeof raw === 'string' ? raw.trim() : raw,
      name
    );
    // Export by ID needs no zone, but both dates must still be valid (#402, #587).
    if (date?.error && !ignoreZoneError) return date;
    if (!date) {
      const shown = clipText(String(raw), { units: 40 });
      return {
        error: toolError(`\`${name}\` is not a valid date: "${shown}".`, {
          nextStep: `Give \`${name}\` as ${DATE_FILTER_FORMAT}, then retry.`,
        }),
      };
    }
    window[key] = date.text ?? '';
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
  const finer = Number(fraction.slice(3)) > 0;
  if (!Number(fraction)) return new Date(time + 999).toISOString();
  return new Date(finer ? Math.min(time + 1, LAST) : time).toISOString();
}

module.exports = {
  DATE_FILTER_FORMAT,
  isCalendarDay,
  readDateFilter,
  parseDateFilter,
  readReceivedWindow,
  receivedBeforeBound,
};
