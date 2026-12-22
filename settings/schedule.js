/**
 * The automatic-reply schedule (`startDateTime`/`endDateTime`) for
 * `mailbox-settings` action=set-auto-replies: read, checked and displayed.
 * Nothing here calls Graph, so a bad schedule is refused before sign-in.
 */
const config = require('../config');
const { toolError } = require('../utils/tool-error');
const { toUtcIso, formatLocal } = require('../calendar/list');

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
    const utc = toUtcIso(dtz);
    const local = formatLocal(utc, config.DEFAULT_TIMEZONE);
    return local ? `${utc} (${local})` : utc;
  } catch (_error) {
    return `${dtz?.dateTime} (${dtz?.timeZone || 'UTC'})`;
  }
}

/** Given at all: an empty string is a value that can't be read, not absent. */
function isGiven(value) {
  return value !== undefined && value !== null;
}

function refuse(message, nextStep) {
  return { error: toolError(`${message} Nothing was changed.`, { nextStep }) };
}

/** Read one end of the schedule as an instant. */
function readTime(value, param) {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(
      `Invalid ${param}: expected an ISO 8601 date-time (got ${JSON.stringify(String(value).slice(0, 40))}).`
    );
  }
  return {
    ms,
    envelope: { dateTime: new Date(ms).toISOString(), timeZone: 'UTC' },
  };
}

/**
 * The schedule a set-auto-replies call asks for (#443). Half a schedule, a
 * window that ends before it starts, times that can't be read and a schedule
 * beside `enabled: false` are refused: automatic replies go to everyone who
 * writes in, so a dropped or guessed time would be an outward mistake.
 * @param {{enabled?: boolean, startDateTime?: string, endDateTime?: string}} args
 * @returns {{error: object}|{start: object, end: object}|null} a tool error,
 *   the Graph dateTimeTimeZone of each end, or null when no schedule is given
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
      'Retry with both times as ISO 8601 date-times, e.g. "2026-03-01T09:00:00Z" (UTC) or "2026-03-01T09:00:00+10:00" (offset).'
    );
  }

  if (start.ms >= end.ms) {
    const window = `${formatScheduleTime(start.envelope)} to ${formatScheduleTime(end.envelope)}`;
    return refuse(
      `The schedule ${start.ms === end.ms ? 'ends when it starts' : 'ends before it starts'}: ${window}.`,
      'Check both times with the user, then retry with an `endDateTime` later than `startDateTime`.'
    );
  }

  return { start: start.envelope, end: end.envelope };
}

module.exports = { formatScheduleTime, readSchedule };
