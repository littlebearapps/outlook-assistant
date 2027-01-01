/**
 * Shared ISO 8601 date-time parsing and timezone conversion.
 *
 * Nothing here reads the server's local timezone: zoned values are converted
 * with their own `Z`/offset, and wall-clock values are read in an explicit IANA
 * zone through Intl, so results are the same on every machine.
 */
// config loads the response formatter, which uses these helpers (#587).
const defaultZone = () => require('../config').DEFAULT_TIMEZONE;
const { clipText } = require('./clip-text');

// An ISO 8601 instant with an explicit zone: `Z` or a ±hh:mm offset. A
// zone-less value would be read in the server's local timezone by Date.parse,
// so results would differ between machines; date-only values are rejected for
// the same reason.
const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

// A wall-clock date-time with no zone, e.g. 2026-03-01T09:00 or
// 2026-03-01T09:00:00.5. Callers decide which zone it is read in.
const WALL_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?$/;

const MIN_YEAR = 1900;

/**
 * Error raised for a date-time argument that can't be read, so handlers can
 * report it as a tool error before touching the network.
 */
class InvalidDateTimeError extends Error {}

/** True when year/month/day name a real calendar day (no 30 Feb roll-over). */
function isRealDate(year, month, day) {
  return (
    year >= MIN_YEAR &&
    month >= 1 &&
    month <= 12 &&
    new Date(Date.UTC(year, month - 1, day)).getUTCDate() === day
  );
}

/**
 * Parse an ISO 8601 instant that carries `Z` or a ±hh:mm offset.
 * @returns {number} epoch milliseconds, or NaN when the value isn't one
 */
function parseIsoInstant(value) {
  const s = typeof value === 'string' ? value.trim().replace(/z$/, 'Z') : '';
  const m = ISO_INSTANT.exec(s);
  if (!m || !isRealDate(Number(m[1]), Number(m[2]), Number(m[3]))) {
    return NaN;
  }
  return Date.parse(s);
}

/**
 * Parse a zone-less wall-clock date-time.
 * @returns {number[]|null} [year, month, day, hour, minute, second], or null
 */
function parseWallTime(value) {
  const m = typeof value === 'string' ? WALL_TIME.exec(value.trim()) : null;
  if (!m) return null;
  const [year, month, day, hour, minute] = m.slice(1, 6).map(Number);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  if (
    !isRealDate(year, month, day) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  return [year, month, day, hour, minute, second];
}

const formatters = new Map();

/**
 * Wall-clock date and time of an instant in an IANA zone.
 * @returns {{date: string, time: string, wallMs: number}|null} `date` is
 *   YYYY-MM-DD, `time` HH:mm:ss, `wallMs` the wall-clock fields read as UTC;
 *   null when the zone is unknown to Intl
 */
function zonedParts(ms, timeZone) {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch (_e) {
      return null;
    }
    formatters.set(timeZone, fmt);
  }
  const p = {};
  for (const { type, value } of fmt.formatToParts(new Date(ms))) {
    p[type] = value;
  }
  const date = `${p.year.padStart(4, '0')}-${p.month}-${p.day}`;
  const time = `${p.hour}:${p.minute}:${p.second}`;
  return {
    date,
    time,
    wallMs: Date.parse(`${date}T${time}Z`),
  };
}

// Search includes both copies of a repeated hour. In a gap use the first
// real second, so 02:45 can't land after 03:05 (#587).
function searchBoundary(guess, offsetAt, last) {
  const day = 86400000;
  // Sample inside the four-digit years even for an open end.
  const before = offsetAt(
    Math.max(guess - day, Date.parse('0001-01-02T00:00Z'))
  );
  const after = offsetAt(
    Math.min(guess + day, Date.parse('9999-12-30T00:00Z'))
  );
  if (Number.isNaN(before) || Number.isNaN(after)) return NaN;
  if (before === after) return guess - before;

  const first = guess - before;
  const second = guess - after;
  const fitsFirst = offsetAt(first) === before;
  const fitsSecond = offsetAt(second) === after;
  if (fitsFirst && fitsSecond) return last ? second : first;
  if (fitsFirst) return first;
  if (fitsSecond) return second;

  // Neither offset fits. The clock jumps between these two instants.
  let low = second;
  let high = first;
  while (high - low > 1000) {
    const mid = low + Math.floor((high - low) / 2000) * 1000;
    if (offsetAt(mid) === before) low = mid;
    else high = mid;
  }
  return high;
}

/**
 * Convert a wall-clock date-time in an IANA zone to an instant. A time the
 * clocks skip (the start of daylight saving) moves forward by the length of
 * the gap: 02:30 becomes 03:30. Search passes a checked whole second
 * (including years before 1900) and asks for the first or last occurrence.
 * @returns {number} epoch milliseconds, or NaN for a bad value or zone
 */
function zonedWallTimeToUtcMs(wall, timeZone, boundary) {
  const offsetAt = (t) => {
    const parts = zonedParts(t, timeZone);
    return parts ? parts.wallMs - t : NaN;
  };
  if (boundary) {
    return searchBoundary(
      Date.parse(`${wall}Z`),
      offsetAt,
      boundary === 'last'
    );
  }
  const f = parseWallTime(wall);
  if (!f) return NaN;
  const guess = Date.UTC(f[0], f[1] - 1, f[2], f[3], f[4], f[5]);
  const first = offsetAt(guess);
  if (Number.isNaN(first)) return NaN;
  // Re-check the offset at the candidate instant, in case a DST change falls
  // between the naive guess and the real instant.
  const second = offsetAt(guess - first);
  const ms = guess - second;
  // In a skipped hour neither offset holds at the instant it gives, and the
  // two are the ones either side of the gap: the smaller moves it forward.
  return offsetAt(ms) === second ? ms : guess - Math.min(first, second);
}

/**
 * Turn an ISO 8601 date-time into a Graph dateTimeTimeZone envelope.
 *
 * - With `Z` or a ±hh:mm offset: the same instant, sent in UTC (Graph wants
 *   the dateTime without a trailing Z).
 * - Without a zone: sent unchanged, read in `timeZone` (default
 *   DEFAULT_TIMEZONE).
 *
 * @throws {InvalidDateTimeError} for anything else (date-only, impossible
 *   dates, free text)
 */
function toGraphDateTimeTimeZone(value, paramName, timeZone = defaultZone()) {
  const instant = parseIsoInstant(value);
  if (!Number.isNaN(instant)) {
    return {
      dateTime: new Date(instant).toISOString().replace(/(?:\.000)?Z$/, ''),
      timeZone: 'UTC',
    };
  }
  if (parseWallTime(value)) {
    return { dateTime: value.trim(), timeZone };
  }
  // The formatter itself loads datetime.
  const { inlineTimeZone } = require('./response-formatter');
  throw new InvalidDateTimeError(
    `Invalid ${paramName}: expected an ISO 8601 date-time with a time, e.g. "2026-03-01T09:00:00Z" (UTC), "2026-03-01T09:00:00+10:00" (offset) or "2026-03-01T09:00:00" (read in ${inlineTimeZone(timeZone)}) (got ${JSON.stringify(clipText(String(value), { units: 40 }))}).`
  );
}

function ianaName(timeZone) {
  try {
    return new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions()
      .timeZone;
  } catch {
    return null;
  }
}

// A labelled moment or a calendar day. Always give Intl both locale and
// zone. Unknown zones leave the caller its original value (#587).
function formatLocal(instant, tz, { dayOnly = false, precise = false } = {}) {
  if (!tz) return '';
  const ms = typeof instant === 'number' ? instant : parseIsoInstant(instant);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  try {
    const local = d.toLocaleString('en-AU', {
      timeZone: tz,
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      ...(!dayOnly && {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
        timeZoneName: 'longOffset',
        ...(precise && { second: '2-digit', fractionalSecondDigits: 3 }),
      }),
    });
    // ICU versions differ on spacing and the zero offset (#587).
    return local.replace(/[\u202f\u00a0]/g, ' ').replace(/ GMT$/, ' GMT+00:00');
  } catch {
    return '';
  }
}

// Graph message timestamps are instants. Never let Date interpret a bare
// wall time in the host zone. Escape the fallback for its destination.
function displayDate(value, zone, options) {
  if (!value) return 'Unknown';
  return formatLocal(String(value), zone, options) || String(value);
}

function formatMoment(value, options) {
  return displayDate(value, defaultZone(), options);
}

function formatDay(value, zone = defaultZone()) {
  return displayDate(value, zone, { dayOnly: true });
}

function wallTimeMs({ dateTime, timeZone }) {
  if (!parseWallTime(dateTime)) return NaN;
  const utc = new Date(`${dateTime}Z`);
  if (timeZone === 'UTC') return utc.getTime();
  // The wall clock helper converts whole seconds (#585).
  return zonedWallTimeToUtcMs(dateTime, timeZone) + utc.getUTCMilliseconds();
}

/** A UTC instant with its labelled local time: "…Z (3 Apr 2026, … GMT+11:00)". */
function withLocal(utcIso) {
  const local = formatLocal(utcIso, defaultZone());
  return local ? `${utcIso} (${local})` : utcIso;
}

module.exports = {
  withLocal,
  wallTimeMs,
  ianaName,
  formatLocal,
  formatMoment,
  formatDay,
  InvalidDateTimeError,
  parseIsoInstant,
  zonedParts,
  zonedWallTimeToUtcMs,
  toGraphDateTimeTimeZone,
};
