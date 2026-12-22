/**
 * List events functionality.
 *
 * Reads the calendar view, which lists every occurrence of a recurring event
 * inside a window. `me/events` returns only the series itself, dated at its
 * first occurrence, so a weekly meeting that began last month was missing
 * (#239). The view needs both ends of the window, so an end the caller
 * leaves out is filled in here and named in the result.
 */
const config = require('../config');
const { callGraphAPI } = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const { escapeODataString } = require('../utils/odata-helpers');
const { parseIsoInstant } = require('../utils/datetime');
const { toolError } = require('../utils/tool-error');
const { graphFailureError } = require('../utils/graph-failure');
const { countOf } = require('../utils/response-formatter');

const MAX_SUBJECT_LENGTH = 255;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The window with no arguments: now to this many days ahead. */
const DEFAULT_WINDOW_DAYS = 7;

/** How far a search goes on the side the caller left open. */
const OPEN_ENDED_DAYS = 365;

/**
 * Widest window sent. Graph read 1,825 days and answered a 20-year window
 * with a 400 (measured live, #239).
 */
const MAX_WINDOW_DAYS = 1825;

const SOONEST_FIRST = 'start/dateTime';
const NEWEST_FIRST = 'start/dateTime desc';

/**
 * Error raised for invalid list-events arguments, so the handler can report it
 * as a tool error without touching the network.
 */
class ListEventsArgumentError extends Error {
  constructor(message, nextStep) {
    super(message);
    this.nextStep = nextStep;
  }
}

/**
 * Parse an ISO 8601 instant (with `Z` or a ±hh:mm offset) to epoch
 * milliseconds, so an offset input such as +10:00 is sent as the right
 * instant in UTC.
 * The schema declares `format: "date-time"` but the MCP schema-coerce layer
 * does not enforce JSON Schema `format`, so we enforce here at runtime.
 */
function parseBound(value, paramName) {
  const parsed = parseIsoInstant(value);
  if (Number.isNaN(parsed)) {
    throw new ListEventsArgumentError(
      `Invalid ${paramName}: expected an ISO 8601 datetime with "Z" or a ±hh:mm offset, e.g. "2026-01-01T00:00:00Z" (got ${JSON.stringify(String(value).slice(0, 40))}).`
    );
  }
  return parsed;
}

/**
 * Validate the subject filter: a non-empty-safe string of bounded length that
 * can be URL-encoded (a lone surrogate would make encodeURIComponent throw).
 */
function assertValidSubject(subject) {
  if (typeof subject !== 'string') {
    throw new ListEventsArgumentError('Invalid subject: expected a string.');
  }
  if (subject.length > MAX_SUBJECT_LENGTH) {
    throw new ListEventsArgumentError(
      `Invalid subject: must be at most ${MAX_SUBJECT_LENGTH} characters.`
    );
  }
  try {
    encodeURIComponent(subject);
  } catch (_e) {
    throw new ListEventsArgumentError(
      'Invalid subject: contains malformed Unicode.'
    );
  }
}

/**
 * Decide which windows of the calendar view to read, and in what order.
 *
 * - no arguments: the next 7 days, soonest first;
 * - `startAfter` and `startBefore`: that window, soonest first;
 * - `startAfter` alone: a year on from it, soonest first;
 * - `startBefore` alone: a year back from it, newest first;
 * - `subject` alone: the coming year, soonest first, then the past year,
 *   newest first. One pass in either order would fill up with the far end of
 *   a recurring event, so the nearest matches come first on both sides.
 *
 * Invalid values raise before any Graph call is made.
 *
 * @param {object} args - { startAfter?, startBefore?, subject? }
 * @param {number} now - Epoch milliseconds
 * @returns {{reads: Array<{from: number, to: number, orderBy: string}>, order: string, note: string}}
 *   note: why the window is what it is, when the caller didn't set both ends
 */
function planReads({ startAfter, startBefore, subject }, now) {
  const after = startAfter ? parseBound(startAfter, 'startAfter') : null;
  const before = startBefore ? parseBound(startBefore, 'startBefore') : null;
  if (subject) assertValidSubject(subject);
  const openEnded = OPEN_ENDED_DAYS * DAY_MS;

  if (after !== null && before !== null) {
    if (after >= before) {
      throw new ListEventsArgumentError(
        'Invalid range: startAfter must be earlier than startBefore.'
      );
    }
    if (before - after > MAX_WINDOW_DAYS * DAY_MS) {
      throw new ListEventsArgumentError(
        `Invalid range: startAfter to startBefore can span at most ${MAX_WINDOW_DAYS.toLocaleString('en-AU')} days (just under five years).`,
        'Search a shorter window, or split it into several calls.'
      );
    }
    return {
      reads: [{ from: after, to: before, orderBy: SOONEST_FIRST }],
      order: 'soonest first',
      note: '',
    };
  }
  if (after !== null) {
    return {
      reads: [{ from: after, to: after + openEnded, orderBy: SOONEST_FIRST }],
      order: 'soonest first',
      note: 'With no `startBefore`, the search ends one year after `startAfter`.',
    };
  }
  if (before !== null) {
    return {
      reads: [{ from: before - openEnded, to: before, orderBy: NEWEST_FIRST }],
      order: 'newest first',
      note: 'With no `startAfter`, the search begins one year before `startBefore`.',
    };
  }
  if (subject) {
    return {
      reads: [
        { from: now, to: now + openEnded, orderBy: SOONEST_FIRST },
        { from: now - openEnded, to: now, orderBy: NEWEST_FIRST },
      ],
      order: 'upcoming first, then past events from the newest back',
      note: 'With no dates, a `subject` search covers one year ahead and one year back. Pass `startAfter` or `startBefore` to look further.',
    };
  }
  return {
    reads: [
      {
        from: now,
        to: now + DEFAULT_WINDOW_DAYS * DAY_MS,
        orderBy: SOONEST_FIRST,
      },
    ],
    order: 'soonest first',
    note: `With no dates, this covers the next ${DEFAULT_WINDOW_DAYS} days. Pass \`startAfter\` and \`startBefore\` for other dates.`,
  };
}

/**
 * Read one window of the calendar view.
 * @returns {Promise<{events: object[], nextPage: boolean}>} nextPage: Graph
 *   linked to another page, which may be empty
 */
async function readWindow(accessToken, { from, to, orderBy }, subject, count) {
  // Force UTC so Graph's returned instants are unambiguous regardless of
  // mailbox/server timezone; we then emit canonical UTC ISO plus a labelled
  // local rendering. (#118)
  const response = await callGraphAPI(
    accessToken,
    'GET',
    'me/calendarView',
    null,
    {
      startDateTime: new Date(from).toISOString(),
      endDateTime: new Date(to).toISOString(),
      $top: count,
      $orderby: orderBy,
      $select: config.CALENDAR_SELECT_FIELDS,
      // Quotes are escaped (`'` -> `''`) to prevent filter injection.
      ...(subject && {
        $filter: `contains(subject, '${escapeODataString(subject)}')`,
      }),
    },
    { Prefer: 'outlook.timezone="UTC"' }
  );
  return {
    events: response.value || [],
    nextPage: Boolean(response['@odata.nextLink']),
  };
}

/**
 * Read the planned windows in turn, stopping once `count` events are found.
 * An event under way at the boundary of two windows is in both, and is kept
 * once.
 * @returns {Promise<{events: object[], mayHaveMore: boolean, from: number, to: number, unread: boolean}>}
 *   from/to: the span actually read; unread: a planned window was not needed
 */
async function readEvents(accessToken, reads, subject, count) {
  const found = new Map();
  const done = [];
  let mayHaveMore = false;
  for (const read of reads) {
    const page = await readWindow(accessToken, read, subject, count);
    done.push(read);
    for (const event of page.events) {
      if (!found.has(event.id)) found.set(event.id, event);
    }
    mayHaveMore = page.nextPage || found.size > count;
    if (page.nextPage || found.size >= count) break;
  }
  return {
    events: [...found.values()].slice(0, count),
    mayHaveMore,
    from: Math.min(...done.map((read) => read.from)),
    to: Math.max(...done.map((read) => read.to)),
    unread: done.length < reads.length,
  };
}

/**
 * Normalise a Graph dateTimeTimeZone value to a canonical UTC ISO-8601 string
 * (e.g. "2026-04-02T22:00:00.000Z"). This is the authoritative, unambiguous
 * value returned to consumers so an AI client never has to guess the zone. (#118)
 *
 * We request events in UTC (Prefer: outlook.timezone="UTC"), so Graph returns
 * zone-less dateTimes tagged timeZone:"UTC". We still validate defensively
 * rather than blindly appending "Z":
 *  - values already ending in "Z" or carrying an explicit numeric offset are
 *    parsed as-is (never double-suffixed);
 *  - zone-less values are treated as UTC ONLY when the accompanying timeZone is
 *    UTC (or absent); any other zone throws rather than emit a wrong instant.
 *
 * @param {{dateTime: string, timeZone?: string}} dtz - Graph start/end value
 * @returns {string} Canonical UTC ISO-8601 string
 * @throws {Error} if missing/unparseable, or zone-less in a non-UTC zone
 */
function toUtcIso(dtz) {
  if (!dtz || !dtz.dateTime) {
    throw new Error('event time missing dateTime');
  }
  const raw = String(dtz.dateTime).trim();
  const hasZ = /[zZ]$/.test(raw);
  const hasOffset = /[+-]\d{2}:?\d{2}$/.test(raw);

  let iso;
  if (hasZ || hasOffset) {
    // Already zone-aware — parse as-is, never double-suffix.
    iso = raw;
  } else {
    // Zone-less. Safe to treat as UTC only when Graph says so.
    const zone = (dtz.timeZone || 'UTC').toUpperCase();
    if (zone !== 'UTC') {
      throw new Error(
        `cannot normalise zone-less time in non-UTC zone "${dtz.timeZone}"`
      );
    }
    iso = `${raw}Z`;
  }

  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`invalid event dateTime "${dtz.dateTime}"`);
  }
  return parsed.toISOString();
}

/**
 * Render a UTC ISO instant as a human-friendly local time explicitly labelled
 * with its zone offset (e.g. "3 Apr 2026, 9:00 am GMT+11:00"), so it can never
 * be mistaken for UTC or another zone. Returns '' if unrenderable.
 *
 * NB: explicit component options are used deliberately — combining
 * `dateStyle`/`timeStyle` with `timeZoneName` throws `Invalid option` in Intl.
 *
 * @param {string} utcIso - Canonical UTC ISO-8601 instant
 * @param {string} tz - IANA display timezone
 * @returns {string}
 */
function formatLocal(utcIso, tz) {
  const d = new Date(utcIso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return d.toLocaleString('en-AU', {
      timeZone: tz,
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZoneName: 'longOffset',
    });
  } catch (_e) {
    return '';
  }
}

/** A UTC instant with its labelled local time: "…Z (3 Apr 2026, … GMT+11:00)". */
function withLocal(utcIso) {
  const local = formatLocal(utcIso, config.DEFAULT_TIMEZONE);
  return local ? `${utcIso} (${local})` : utcIso;
}

/**
 * The canonical UTC instant of an event's start or end. Falls back to the raw
 * Graph value if normalisation fails, so one odd event can't break the list.
 */
function instantOf(dtz) {
  try {
    return toUtcIso(dtz);
  } catch (_e) {
    return dtz?.dateTime || 'unknown';
  }
}

/** How an event belongs to a series, or '' for a single event. */
function seriesLine({ type, seriesMasterId }) {
  const kinds = {
    occurrence: 'one occurrence of a recurring event',
    exception: 'a changed occurrence of a recurring event',
  };
  if (!kinds[type]) return '';
  const series = seriesMasterId ? ` (series ID: ${seriesMasterId})` : '';
  return `Series: ${kinds[type]}${series}\n`;
}

/** One event as text. Start and End are canonical UTC plus local time (#118). */
function formatEvent(event, index) {
  const location = event.location?.displayName || 'No location';
  return `${index + 1}. ${event.subject} - Location: ${location}\nStart: ${withLocal(instantOf(event.start))}\nEnd: ${withLocal(instantOf(event.end))}\nSummary: ${event.bodyPreview}\n${seriesLine(event)}ID: ${event.id}\n`;
}

/** What to add about the window: why it is that one, and what was left out. */
function resultNotes({ note, count, mayHaveMore, unread }) {
  const notes = [];
  if (note) notes.push(note);
  // Graph links to a next page after an exactly full last one, so a link
  // alone doesn't prove there is more (#486).
  if (mayHaveMore) {
    const raise =
      count < config.MAX_RESULT_COUNT
        ? `raise \`count\` (max ${config.MAX_RESULT_COUNT}) or `
        : '';
    notes.push(
      `There may be more events in this window: ${raise}narrow it with \`startAfter\` and \`startBefore\`.`
    );
  }
  if (unread) {
    notes.push(
      'Past events were not searched, because upcoming ones came first: pass `startBefore` to look back.'
    );
  }
  return notes.join(' ');
}

/**
 * List events handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleListEvents(args) {
  // Whole number in 1..MAX_RESULT_COUNT: Graph rejects $top below 1 or
  // fractional, and the schema promises the cap.
  const requested = args.count == null ? 10 : Math.floor(args.count);
  const count = Math.min(
    Math.max(Number.isFinite(requested) ? requested : 10, 1),
    config.MAX_RESULT_COUNT
  );

  // Validate arguments before authenticating, so a bad argument is reported
  // as such (and never reaches the network).
  let plan;
  try {
    plan = planReads(args, Date.now());
  } catch (error) {
    if (error instanceof ListEventsArgumentError) {
      return toolError(error.message, { nextStep: error.nextStep });
    }
    throw error;
  }

  try {
    const accessToken = await ensureAuthenticated();
    const { events, mayHaveMore, from, to, unread } = await readEvents(
      accessToken,
      plan.reads,
      args.subject,
      count
    );

    const searched = {
      start: new Date(from).toISOString(),
      end: new Date(to).toISOString(),
    };
    const between = `between ${withLocal(searched.start)} and ${withLocal(searched.end)}`;
    const notes = resultNotes({ note: plan.note, count, mayHaveMore, unread });
    const head =
      events.length === 0
        ? `No calendar events found ${between}.`
        : `Found ${countOf(events.length, 'event')} ${between}, ${plan.order}.`;

    return {
      content: [
        {
          type: 'text',
          text: [
            notes ? `${head}\n${notes}` : head,
            ...(events.length > 0 ? [events.map(formatEvent).join('\n')] : []),
          ].join('\n\n'),
        },
      ],
      _meta: {
        window: searched,
        returned: events.length,
        mayHaveMore,
        events: events.map((event) => ({
          id: event.id,
          type: event.type,
          seriesMasterId: event.seriesMasterId ?? null,
          start: instantOf(event.start),
          end: instantOf(event.end),
        })),
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error listing events', {
      refused: 'event listing',
    });
  }
}

// Primary export stays the handler (default import used by calendar/index.js
// and tests). Helpers are attached for unit testing without changing callers.
handleListEvents.toUtcIso = toUtcIso;
handleListEvents.formatLocal = formatLocal;

module.exports = handleListEvents;
module.exports.planReads = planReads;
