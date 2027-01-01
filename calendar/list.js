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
const {
  failureReason,
  graphFailureError,
  isLongThrottle,
  retryNextStep,
} = require('../utils/graph-failure');
const { countOf, inlineText } = require('../utils/response-formatter');
const { clipText } = require('../utils/clip-text');

const MAX_SUBJECT_LENGTH = 255;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The window with no arguments, in calendar years from now. Shorter ones hid
 * the next event in a quiet week; longer ones can fill `count` with repeats
 * of one yearly event (#239).
 */
const DEFAULT_WINDOW_YEARS = 1;

/** The widest search, in calendar years; a longer one is refused. */
const MAX_YEARS = 5;

/**
 * Widest window sent in one request. Graph read 1,825 days and answered a
 * 20-year window with a 400 (measured live, #239). Five calendar years are a
 * day or two longer, so they are read in two parts.
 */
const MAX_REQUEST_DAYS = 1825;
const MAX_REQUEST_MS = MAX_REQUEST_DAYS * DAY_MS;

/** How the length of a filled-in window reads in the result. */
const OPEN_WINDOW = 'five years (1,825 days)';

/** Most pages read from one window, in case Graph keeps sending short ones. */
const MAX_PAGES = 5;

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
 * The dispatcher checks the schema's `format: "date-time"` with the same parser
 * (`utils/validate-args.js`); this covers direct calls.
 */
function parseBound(value, paramName) {
  const parsed = parseIsoInstant(value);
  if (Number.isNaN(parsed)) {
    throw new ListEventsArgumentError(
      `Invalid ${paramName}: expected an ISO 8601 datetime with "Z" or a ±hh:mm offset, e.g. "2026-01-01T00:00:00Z" (got ${JSON.stringify(clipText(String(value), { units: 40 }))}).`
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

/** An instant moved by whole calendar years. */
function addYears(ms, years) {
  const date = new Date(ms);
  return date.setUTCFullYear(date.getUTCFullYear() + years);
}

/**
 * Decide which windows of the calendar view to read, and in what order.
 *
 * - no arguments: the next year, soonest first;
 * - `startAfter` and `startBefore`: that window, soonest first;
 * - `startAfter` alone: five years on from it, soonest first;
 * - `startBefore` alone: five years back from it, newest first;
 * - `subject` alone: the next five years, soonest first, then the past five,
 *   newest first. One pass in either order would fill up with the far end of
 *   a recurring event, so the nearest matches come first on both sides.
 *
 * A filled-in window is the widest one request can read. It takes Graph no
 * longer than one year does (measured live), and a shorter one hid meetings
 * from more than a year ago.
 *
 * Invalid values raise before any Graph call is made.
 *
 * @param {object} args - { startAfter?, startBefore?, subject? }
 * @param {number} now - Epoch milliseconds
 * @returns {{reads: Array<{from: number, to: number, orderBy: string, past?: boolean}>, order: string, note: string}}
 *   past: the look back of a `subject` search; note: why the window is what it is, when the caller didn't set both ends
 */
function planReads({ startAfter, startBefore, subject }, now) {
  const after = startAfter ? parseBound(startAfter, 'startAfter') : null;
  const before = startBefore ? parseBound(startBefore, 'startBefore') : null;
  if (subject) assertValidSubject(subject);

  if (after !== null && before !== null) {
    if (after >= before) {
      throw new ListEventsArgumentError(
        'Invalid range: startAfter must be earlier than startBefore.'
      );
    }
    // A day over, because two offsets can differ by some hours.
    if (before > addYears(after, MAX_YEARS) + DAY_MS) {
      throw new ListEventsArgumentError(
        'Invalid range: startAfter to startBefore can span at most five years.',
        'Search a shorter window, or split it into several calls.'
      );
    }
    const split = after + MAX_REQUEST_MS;
    const parts =
      before > split
        ? [
            [after, split],
            [split, before],
          ]
        : [[after, before]];
    return {
      reads: parts.map(([from, to]) => ({ from, to, orderBy: SOONEST_FIRST })),
      order: 'soonest first',
      note: '',
    };
  }
  if (after !== null) {
    return {
      reads: [
        { from: after, to: after + MAX_REQUEST_MS, orderBy: SOONEST_FIRST },
      ],
      order: 'soonest first',
      note: `With no \`startBefore\`, the search ends ${OPEN_WINDOW} after \`startAfter\`.`,
    };
  }
  if (before !== null) {
    return {
      reads: [
        { from: before - MAX_REQUEST_MS, to: before, orderBy: NEWEST_FIRST },
      ],
      order: 'newest first',
      note: `With no \`startAfter\`, the search begins ${OPEN_WINDOW} before \`startBefore\`.`,
    };
  }
  if (subject) {
    return {
      reads: [
        { from: now, to: now + MAX_REQUEST_MS, orderBy: SOONEST_FIRST },
        {
          from: now - MAX_REQUEST_MS,
          to: now,
          orderBy: NEWEST_FIRST,
          past: true,
        },
      ],
      order: 'upcoming first, then past events from the newest back',
      note: `With no dates, a \`subject\` search covers ${OPEN_WINDOW} ahead and five years back. Pass \`startAfter\` or \`startBefore\` to look further.`,
    };
  }
  return {
    reads: [
      {
        from: now,
        to: addYears(now, DEFAULT_WINDOW_YEARS),
        orderBy: SOONEST_FIRST,
      },
    ],
    order: 'soonest first',
    note: 'With no dates, this covers the next year. Pass `startAfter` and `startBefore` for other dates.',
  };
}

/**
 * Read one page of a window: its first, or the one `nextLink` names.
 * @returns {Promise<{events: object[], nextLink: string|undefined}>}
 */
async function readPage(accessToken, read, subject, count, nextLink) {
  const query = {
    startDateTime: new Date(read.from).toISOString(),
    endDateTime: new Date(read.to).toISOString(),
    $top: count,
    $orderby: read.orderBy,
    $select: config.CALENDAR_SELECT_FIELDS,
    // Quotes are escaped (`'` -> `''`) to prevent filter injection. The null
    // check must stay: without it the view answers 500 when the window holds
    // an untitled event (measured live, #239).
    ...(subject && {
      $filter: `subject ne null and contains(subject, '${escapeODataString(subject)}')`,
    }),
  };
  // Force UTC so Graph's returned instants are unambiguous regardless of
  // mailbox/server timezone; we then emit canonical UTC ISO plus a labelled
  // local rendering. (#118)
  const response = await callGraphAPI(
    accessToken,
    'GET',
    nextLink || 'me/calendarView',
    null,
    nextLink ? {} : query, // the link carries every parameter
    { Prefer: 'outlook.timezone="UTC"' }
  );
  return {
    events: response.value || [],
    nextLink: response['@odata.nextLink'],
  };
}

/**
 * Read the planned windows in turn, following next links, until `count`
 * events are found. A page can be short or empty and still link to another,
 * so only the last page ends a window. An event under way at the boundary of
 * two windows is in both, and is kept once.
 *
 * A failure once something has been found keeps it; before that, it throws.
 *
 * @returns {Promise<{events: object[], from: number, to: number, mayHaveMore: boolean, capped: boolean, pastUnread: boolean, failure: ({error: unknown, past: boolean}|null)}>}
 *   from/to: the span the answer speaks for; capped: MAX_PAGES was reached;
 *   pastUnread: the look back was not needed; failure: what stopped the read
 */
async function readEvents(accessToken, reads, subject, count) {
  const found = new Map();
  const isFull = () => found.size >= count;
  let mayHaveMore = false;
  let capped = false;
  let pastPages = 0;
  let failure = null;

  for (const read of reads) {
    if (isFull()) {
      // Another part of the same window; the look back is reported instead.
      if (!read.past) mayHaveMore = true;
      break;
    }
    let nextLink;
    let pages = 0;
    try {
      do {
        const page = await readPage(
          accessToken,
          read,
          subject,
          count,
          nextLink
        );
        for (const event of page.events) {
          if (!found.has(event.id)) found.set(event.id, event);
        }
        nextLink = page.nextLink;
        pages += 1;
        if (read.past) pastPages += 1;
      } while (nextLink && !isFull() && pages < MAX_PAGES);
    } catch (error) {
      if (found.size === 0) throw error;
      failure = { error, past: Boolean(read.past) && pages === 0 };
      mayHaveMore = true;
      break;
    }
    if (nextLink) {
      mayHaveMore = true;
      capped = capped || !isFull();
    }
  }

  const covered = reads.filter((read) => !read.past || pastPages > 0);
  return {
    events: [...found.values()].slice(0, count),
    from: Math.min(...covered.map((read) => read.from)),
    to: Math.max(...covered.map((read) => read.to)),
    mayHaveMore: mayHaveMore || found.size > count,
    capped,
    pastUnread: !failure && pastPages === 0 && reads.some((read) => read.past),
    failure,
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

/**
 * The dates of an all-day event, "2026-12-24" or "2026-12-26 to 2026-12-28",
 * or null when it doesn't run from midnight to midnight UTC. Its end is the
 * midnight after its last day.
 */
function allDayDates(event) {
  const start = Date.parse(instantOf(event.start));
  const end = Date.parse(instantOf(event.end));
  if (!(end > start) || start % DAY_MS !== 0 || end % DAY_MS !== 0) return null;
  const [first, last] = [start, end - DAY_MS].map((ms) =>
    new Date(ms).toISOString().slice(0, 10)
  );
  return first === last ? first : `${first} to ${last}`;
}

/**
 * One event as text. Start and End are canonical UTC plus local time (#118).
 * An all-day event has dates, not times: midnight UTC in another zone would
 * read as a morning meeting, so it gets its dates instead.
 */
function formatEvent(event, index) {
  const title = inlineText(event.subject);
  const subject = title ? `**${title}**` : '(no subject)';
  const location = inlineText(event.location?.displayName) || 'No location';
  const dates = event.isAllDay ? allDayDates(event) : null;
  const show = dates ? instantOf : (dtz) => withLocal(instantOf(dtz));
  // A cancelled meeting can stay on an attendee's calendar (#580).
  const cancelled =
    event.isCancelled === true
      ? "Cancelled: yes, this meeting isn't happening\n"
      : '';
  const allDay = event.isAllDay ? `All day: ${dates || 'yes'}\n` : '';
  return `${index + 1}. ${subject} - Location: ${location}\n${cancelled}${allDay}Start: ${show(event.start)}\nEnd: ${show(event.end)}\nSummary: ${inlineText(event.bodyPreview)}\n${seriesLine(event)}ID: ${event.id}\n`;
}

/** What to add about the window: why it is that one, and what is missing. */
function resultNotes(
  note,
  count,
  { mayHaveMore, capped, pastUnread, failure }
) {
  const notes = [];
  if (note) notes.push(note);
  if (failure) {
    const what = failure.past
      ? 'Past events could not be read'
      : 'Not every event in this window could be read';
    // If it keeps failing, the repeated call gives the error's own advice.
    const next = isLongThrottle(failure.error)
      ? retryNextStep(failure.error)
      : 'Repeat the call to read the rest.';
    notes.push(
      `${what} (${failureReason(failure.error)}), so some may be missing. ${next}`
    );
  } else if (capped) {
    notes.push(
      `The search stopped after ${MAX_PAGES} pages from Microsoft Graph with \`count\` not reached, so events may be missing: search a shorter window with \`startAfter\` and \`startBefore\`.`
    );
  } else if (mayHaveMore) {
    // Graph links to a next page after an exactly full last one, so a link
    // alone doesn't prove there is more (#486).
    const raise =
      count < config.MAX_RESULT_COUNT
        ? `raise \`count\` (max ${config.MAX_RESULT_COUNT}) or `
        : '';
    notes.push(
      `There may be more events in this window: ${raise}narrow it with \`startAfter\` and \`startBefore\`.`
    );
  }
  if (pastUnread) {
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
    const found = await readEvents(
      accessToken,
      plan.reads,
      args.subject,
      count
    );

    const { events } = found;

    const searched = {
      start: new Date(found.from).toISOString(),
      end: new Date(found.to).toISOString(),
    };
    const between = `between ${withLocal(searched.start)} and ${withLocal(searched.end)}`;
    const notes = resultNotes(plan.note, count, found);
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
        mayHaveMore: found.mayHaveMore,
        // A read failed or was cut short, so `events` has a gap.
        ...((found.failure || found.capped) && { incomplete: true }),
        events: events.map((event) => ({
          id: event.id,
          type: event.type,
          seriesMasterId: event.seriesMasterId ?? null,
          start: instantOf(event.start),
          end: instantOf(event.end),
          ...(event.isAllDay && { isAllDay: true }),
          ...(event.isCancelled === true && { isCancelled: true }),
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
handleListEvents.allDayDates = allDayDates;

module.exports = handleListEvents;
module.exports.planReads = planReads;
