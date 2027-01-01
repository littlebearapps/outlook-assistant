/**
 * The automatic-reply schedule (`startDateTime`/`endDateTime`) for
 * `mailbox-settings` action=set-auto-replies: read, checked and displayed.
 * Nothing here calls Graph, so a bad schedule is refused before sign-in.
 */
const config = require('../config');
const { toolError } = require('../utils/tool-error');
const { inlineText, inlineTimeZone } = require('../utils/response-formatter');
const { toUtcIso } = require('../calendar/list');
const {
  parseIsoInstant,
  withLocal,
  toGraphDateTimeTimeZone,
  wallTimeMs,
} = require('../utils/datetime');

/**
 * A Graph dateTimeTimeZone as the UTC instant plus a labelled local time in
 * the display timezone, e.g. "2026-10-05T01:45:00.000Z (5 Oct 2026, 12:45 pm
 * GMT+11:00)" (#304). A zone Graph returns that can't be converted is shown
 * as given, with its zone.
 * @param {{dateTime: string, timeZone?: string}} dtz
 * @returns {string}
 */
function formatScheduleTime(dtz) {
  try {
    return withLocal(toUtcIso(dtz));
  } catch (_error) {
    return dtz?.dateTime
      ? `${inlineText(dtz.dateTime)} (${inlineTimeZone(dtz.timeZone || 'UTC')})`
      : 'Unknown';
  }
}

/** Given at all: clients fill unused parameters with null or a blank string. */
function isGiven(value) {
  return value !== undefined && value !== null && String(value).trim() !== '';
}

function refuse(message, nextStep) {
  return { error: toolError(`${message} Nothing was changed.`, { nextStep }) };
}

/**
 * The shape every Windows time zone name has: "AUS Eastern Standard Time",
 * "Central Standard Time (Mexico)", "UTC-11". Node can't look those names up
 * and Windows adds new ones, so only the shape is checked here; Graph checks
 * the name itself.
 */
const WINDOWS_ZONE = /^(?:\S.* Standard Time(?: \([^()]+\))?|UTC[+-]\d{2})$/i;

/**
 * Read one end of the schedule (#444): with `Z` or an offset it is that
 * instant; without a zone it is read in OUTLOOK_DEFAULT_TIMEZONE, never the
 * server process's own zone. It goes to Graph in UTC, except when Node can't
 * convert the configured zone (a Windows name such as "AUS Eastern Standard
 * Time"), which Graph knows: then it goes as given, with the zone.
 * @param {string} value
 * @param {string} param - The parameter, as the error names it
 * @returns {{zoned: boolean, ms: number, sentMs: number, clockMs: number, envelope: object}}
 *   `ms` and `sentMs` are the instants as given and as sent (NaN when
 *   the zone can't be converted). Use `clockMs` to compare clock times
 *   in the same unknown zone.
 * @throws {InvalidDateTimeError}
 */
function readTime(value, param) {
  const envelope = toGraphDateTimeTimeZone(value, param);
  const instant = parseIsoInstant(value);
  const zoned = !Number.isNaN(instant);
  const ms = zoned ? instant : wallTimeMs(envelope);
  const sentMs = zoned ? ms : Math.floor(ms / 1000) * 1000;
  return {
    zoned,
    ms,
    sentMs,
    clockMs: Date.parse(`${envelope.dateTime}Z`),
    envelope: Number.isNaN(ms)
      ? envelope
      : { dateTime: new Date(sentMs).toISOString(), timeZone: 'UTC' },
  };
}

/** Which zone the times without one were read in, or null if both had one. */
function describeZone(start, end, shown) {
  const names = [
    !start.zoned && '`startDateTime`',
    !end.zoned && '`endDateTime`',
  ].filter(Boolean);
  if (names.length === 0) return null;
  const were = names.length > 1 ? 'they were' : 'it was';
  return `${names.join(' and ')} had no time zone, so ${were} read in ${shown} (OUTLOOK_DEFAULT_TIMEZONE).`;
}

/**
 * The schedule a set-auto-replies call asks for (#443). Half a schedule, a
 * window that ends before it starts, times that can't be read and a schedule
 * beside `enabled: false` are refused: automatic replies go to everyone who
 * writes in, so a dropped or guessed time would be an outward mistake.
 * @param {{enabled?: boolean, startDateTime?: string, endDateTime?: string}} args
 * @returns {{error: object}|{start: object, end: object, zoneNote: string|null, uncheckedZone: string|null}|null}
 *   a tool error, the Graph dateTimeTimeZone of each end (with a note on the
 *   zone used, if a time had none, and the zone's name if only Graph can
 *   check it), or null when no schedule is given
 */
function readSchedule({ enabled, startDateTime, endDateTime }) {
  const hasStart = isGiven(startDateTime);
  const hasEnd = isGiven(endDateTime);
  if (!hasStart && !hasEnd) return null;

  if (enabled === false) {
    return refuse(
      "`enabled: false` switches automatic replies off, so it can't be combined with a schedule.",
      'To switch replies off, pass `enabled: false` without `startDateTime` and `endDateTime`. To schedule them, pass both times with `enabled: true` or without `enabled`.'
    );
  }

  if (hasStart !== hasEnd) {
    const [given, missing] = hasStart
      ? ['startDateTime', 'endDateTime']
      : ['endDateTime', 'startDateTime'];
    return refuse(
      `\`${given}\` was given without \`${missing}\`; a schedule needs both.`,
      `Ask the user for the missing time, then retry with both \`startDateTime\` and \`endDateTime\`. For replies that start now and have no end, pass \`enabled: true\` without either.`
    );
  }

  let start;
  let end;
  try {
    start = readTime(startDateTime, 'startDateTime');
    end = readTime(endDateTime, 'endDateTime');
  } catch (error) {
    return refuse(
      error.message,
      'Retry with a date and a time for both `startDateTime` and `endDateTime`, in one of those forms.'
    );
  }

  const zone = config.DEFAULT_TIMEZONE;
  const shown = inlineTimeZone(zone);
  const zoneUnknown = [start, end].some((t) => !t.zoned && Number.isNaN(t.ms));
  if (zoneUnknown && !WINDOWS_ZONE.test(zone)) {
    return refuse(
      `OUTLOOK_DEFAULT_TIMEZONE is "${shown}", which isn't a time zone name, so a time without a zone can't be read.`,
      'Set OUTLOOK_DEFAULT_TIMEZONE to an IANA name such as Australia/Melbourne and restart the server, or retry with `Z` or an offset such as +11:00 on both times.'
    );
  }

  // Real instants, so mixed zoned and unzoned times and DST changes compare
  // correctly; clock times only when both are in a zone Node doesn't know.
  if (zoneUnknown && start.zoned !== end.zoned) {
    return refuse(
      `Only one of the times has a time zone, and OUTLOOK_DEFAULT_TIMEZONE is "${shown}", which this server can't convert, so the two can't be compared.`,
      'Retry with `Z` or an offset such as +11:00 on both times, or on neither.'
    );
  }
  const length = zoneUnknown ? end.clockMs - start.clockMs : end.ms - start.ms;
  const zoneNote = describeZone(start, end, shown);
  if (length <= 0) {
    const display = (time) =>
      zoneUnknown
        ? formatScheduleTime(time.envelope)
        : withLocal(new Date(time.ms).toISOString());
    const window = `${display(start)} to ${display(end)}`;
    return refuse(
      `The schedule ${length === 0 ? 'ends when it starts' : 'ends before it starts'}: ${window}.${zoneNote ? ` ${zoneNote}` : ''}`,
      'Check both times with the user, then retry with an `endDateTime` later than `startDateTime`.'
    );
  }

  // Dropping fractions from a local end can erase or reverse the window.
  // Unconverted Windows times are sent as given (#444).
  if (!zoneUnknown && end.sentMs <= start.sentMs) {
    const when = end.sentMs === start.sentMs ? 'when' : 'before';
    return refuse(
      `The schedule ends ${when} it starts once local times are cut to whole seconds. ${zoneNote}`,
      'Use whole seconds or include `Z` or an offset on both times, with `endDateTime` later than `startDateTime`.'
    );
  }

  return {
    start: start.envelope,
    end: end.envelope,
    zoneNote,
    uncheckedZone: zoneUnknown ? shown : null,
  };
}

module.exports = { formatScheduleTime, readSchedule };
