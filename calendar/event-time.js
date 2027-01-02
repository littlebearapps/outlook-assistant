/** Event times for create and update (#571). */
const { DEFAULT_TIMEZONE } = require('../config');
const { inlineText } = require('../utils/response-formatter');
const {
  formatDay,
  withLocal,
  parseIsoInstant,
  wallTimeMs,
} = require('../utils/datetime');
const { isCalendarDay } = require('../utils/date-filter');

// Only a T after an ISO date requires a strict clock. Graph stores short
// offsets such as +1 but stops at ±14:00 (measured 1 January 2027, #571).
const ISO_TIME =
  /^T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:[.,]\d+)?(?:\s*(?:Z|[+-](\d{1,2})(?::?([0-5]\d))?))?$/i;

function validIsoTime(text) {
  const time = ISO_TIME.exec(text);
  if (!time) return false;
  return validOffset(time[1], time[2]);
}

function validOffset(hours = 0, minutes = 0) {
  return (
    Number(minutes) < 60 && Number(hours) * 60 + Number(minutes) <= 14 * 60
  );
}

// A clock can come before the date. Set it and its offset aside so neither
// supplies the day. Graph even accepts 13:00 PM (#571).
const CLOCK =
  /\b(\d{1,2})(?::(\d{1,2})(?::(\d{1,2}))?(?:[.,]\d+)?(?:\s*[ap]m\b)?|\s*[ap]m\b)(?:\s*(?:GMT)?[+-](\d{1,2})(?::?(\d{2}))?(?!\d))?/gi;
// No offset has five digits. Graph refuses one (#571).
const LONG_OFFSET = /(?::\d{1,2}|[ap]m)\s*(?:GMT)?[+-]\d{5}/i;
const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

// Date.parse rolls 30 February into March. Check only a day we can
// identify in the text, without converting the time to any zone.
function possibleDay(date) {
  const numeric = /\b(\d{1,4})([-/.])(\d{1,2})\2(\d{1,4})\b/.exec(date);
  if (numeric) {
    const [, first, , middle, last] = numeric;
    if (first.length === 4) {
      return isCalendarDay(Number(first), Number(middle), Number(last));
    }
    if (last.length === 4) {
      return isCalendarDay(Number(last), Number(first), Number(middle));
    }
  }

  const numbers = date.match(/\d+/g) || [];
  if (numbers.length !== 2) return true;
  const year = numbers.find((n) => n.length === 4);
  const day = numbers.find((n) => n.length <= 2);
  if (!year || !day) return true;
  for (const word of date.toLowerCase().match(/[a-z]+/g) || []) {
    const month = MONTHS.indexOf(word.slice(0, 3)) + 1;
    if (month) return isCalendarDay(Number(year), month, Number(day));
  }
  return true;
}

// Date.parse skips words it doesn't know, so "next Tuesday 2027" would
// read as 1 January. Graph refuses them (#571).
const RELATIVE_DAY = /\b(?:today|tonight|tomorrow|next|this|sometime)\b/i;

function isEventTime(value) {
  const text = value.trim();
  if (RELATIVE_DAY.test(text) || LONG_OFFSET.test(text)) return false;
  if (!/\d{4}/.test(text) || /^\d{8}(?!\d)/.test(text)) return false;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?!\d)(.*)$/s.exec(text);
  if (iso) {
    const [, year, month, day, rest] = iso;
    if (!isCalendarDay(Number(year), Number(month), Number(day))) return false;
    if (!rest) return true;
    if (/^T/i.test(rest)) return validIsoTime(rest);
    if (!/\d/.test(rest)) return false;
    // Keep checking a leading hhmm as before (#288).
    const compact = /^ (\d{2})(\d{2})/.exec(rest);
    if (compact && (Number(compact[1]) > 23 || Number(compact[2]) > 59)) {
      return false;
    }
  }

  for (const clock of text.matchAll(CLOCK)) {
    const [, hour, minute = 0, second = 0, offsetHours, offsetMinutes] = clock;
    // However the date is written, the offset has the same limit (#571).
    if (!validOffset(offsetHours, offsetMinutes)) return false;
    if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) {
      return false;
    }
  }
  if (iso) return true;

  // Keep the old readability check. Graph also reads clocks such as 9am
  // that Date.parse doesn't, so try the date on its own too, if it has a
  // day as well as a year: "Easter 2027" would read as 1 January.
  const date = text.replace(CLOCK, ' ');
  const hasDay = (date.match(/\d+/g) || []).length > 1;
  return (
    possibleDay(date) &&
    (!Number.isNaN(Date.parse(text)) ||
      (hasDay && !Number.isNaN(Date.parse(date))))
  );
}

/** Keep the caller's text, never the enclosing object, in dateTime. */
function graphEventTime(value) {
  return {
    dateTime: typeof value === 'string' ? value : value.dateTime,
    timeZone: value.timeZone || DEFAULT_TIMEZONE,
  };
}

// A non-midnight time can fall on another day in the display zone.
// Check the clock as written, without the offset (#587).
function nonMidnight(boundary) {
  const dateTime = boundary?.dateTime;
  if (typeof dateTime !== 'string') return false;
  const time = dateTime.slice(10);
  return (
    validIsoTime(time) &&
    !/^T00:00(?::00)?(?:[.,]0+)?(?=$|Z|[+\s-])/i.test(time)
  );
}

// A write can return the event's own zone. Use UTC only for arithmetic
// on the given calendar dates. The end is the next midnight (#587).
function allDayRange(start, end) {
  const [first, after] = [start, end].map((boundary) => {
    const value = boundary?.dateTime;
    if (typeof value !== 'string' || !validIsoTime(value.slice(10))) return NaN;
    return parseIsoInstant(`${value.slice(0, 10)}T00:00:00Z`);
  });
  if (!(after > first)) return null;
  const last = after - 24 * 60 * 60 * 1000;
  const day = (ms) => formatDay(new Date(ms).toISOString(), 'UTC');
  return first === last ? day(first) : `${day(first)} to ${day(last)}`;
}

function eventBoundary({ dateTime, timeZone = 'UTC' }, raw) {
  if (!dateTime) return 'Unknown';
  if (!raw) {
    let ms = parseIsoInstant(dateTime);
    if (!Number.isFinite(ms)) ms = wallTimeMs({ dateTime, timeZone });
    if (Number.isFinite(ms)) return withLocal(new Date(ms).toISOString());
  }
  return inlineText(`${dateTime} (${timeZone})`);
}

function eventTimeLines({ start, end, isAllDay }) {
  const raw = isAllDay && !nonMidnight(start) && !nonMidnight(end);
  const range = raw && allDayRange(start, end);
  if (range) return [`**All day**: ${range}`];
  const lines = isAllDay && !raw ? ['**All day**: yes'] : [];
  if (start) lines.push(`**Start**: ${eventBoundary(start, raw)}`);
  if (end) lines.push(`**End**: ${eventBoundary(end, raw)}`);
  return lines;
}

module.exports = { isEventTime, graphEventTime, eventTimeLines };
