/**
 * What a manage-event call would act on: one event, or a whole recurring
 * series (#405).
 *
 * An occurrence has its own ID, and Graph changes only that occurrence. The
 * series ID stands for every occurrence, and nothing in the ID shows which
 * kind it is. So each action reads the event's type first, and refuses a
 * series unless the caller passed `scope: "series"`.
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { graphFailureError } = require('../utils/graph-failure');
const { toolError } = require('../utils/tool-error');

/** A 400 or 404 on an event: the ID is stale or malformed (#408). */
const EVENT_ID_NEXT_STEP =
  'Take a current event ID from list-events, then retry.';
const EVENT_ID_STEPS = { 400: EVENT_ID_NEXT_STEP, 404: EVENT_ID_NEXT_STEP };

/** Graph's event types, by what a call on that ID acts on. */
const APPLIES_TO = new Map([
  ['singleInstance', 'event'],
  ['occurrence', 'occurrence'],
  ['exception', 'occurrence'],
  ['seriesMaster', 'series'],
]);

/** The fields a dry run needs as well, to say what would happen to whom. */
const PREVIEW_FIELDS = [
  'subject',
  'start',
  'end',
  'isOrganizer',
  'isCancelled',
  'organizer',
  'attendees',
];

/**
 * What a call on this event acts on.
 * @param {object} event - An event read with its `type`
 * @returns {'event'|'occurrence'|'series'|undefined} undefined: can't tell
 */
function appliesTo(event) {
  return APPLIES_TO.get(event?.type);
}

/**
 * Why the call must not go ahead, or null when it may.
 * @param {object} event - The event the call would act on
 * @param {string} [scope] - The caller's `scope`
 */
function seriesRefusal(event, scope) {
  const target = appliesTo(event);
  const wantsSeries = scope === 'series';

  if (!target) {
    return toolError(
      "Microsoft Graph didn't say whether this is a single event or a whole recurring series, so nothing was changed.",
      {
        nextStep:
          'Take a current event ID from `list-events`, then retry. If it happens again, make the change in Outlook.',
      }
    );
  }
  if (target === 'series' && !wantsSeries) {
    return toolError(
      'This ID stands for a whole recurring series, so the call would affect every occurrence. Nothing was changed.',
      {
        nextStep: [
          "To act on one occurrence, take that occurrence's own ID from `list-events` and pass it as `eventId`.",
          'To act on every occurrence, confirm that with the user, then repeat the call with `scope: "series"`.',
        ],
      }
    );
  }
  if (target === 'occurrence' && wantsSeries) {
    const seriesId = event.seriesMasterId
      ? ` (${event.seriesMasterId})`
      : ', which `list-events` shows';
    return toolError(
      'This ID stands for one occurrence of a recurring event, not the whole series, so `scope: "series"` doesn\'t fit it. Nothing was changed.',
      {
        nextStep: [
          'To act on this occurrence only, repeat the call without `scope`.',
          `To act on every occurrence, confirm that with the user, then pass the series ID${seriesId} as \`eventId\` with \`scope: "series"\`.`,
        ],
      }
    );
  }
  if (target === 'event' && wantsSeries) {
    return toolError(
      'This event isn\'t recurring, so `scope: "series"` doesn\'t fit it. Nothing was changed.',
      {
        nextStep:
          'Check that this is the event you mean, then repeat the call without `scope`.',
      }
    );
  }
  return null;
}

/**
 * Read the event a manage-event call would act on, and refuse the call when
 * it would act on a series without being told to. Nothing is written.
 * @param {string} accessToken
 * @param {{eventId: string, scope?: string, dryRun?: boolean}} args
 * @param {{what: string, refused: string, fields?: string[]}} options
 *   what/refused: as for `graphFailureError`; fields: more fields to read
 * @returns {Promise<{event?: object, refusal?: object}>} one of the two
 */
async function readGuardedEvent(
  accessToken,
  { eventId, scope, dryRun },
  { what, refused, fields = [] }
) {
  const select = [
    'type',
    'seriesMasterId',
    ...(dryRun ? PREVIEW_FIELDS : fields),
  ].join(',');
  let event;
  try {
    event = await callGraphAPI(
      accessToken,
      'GET',
      `me/events/${idSegment(eventId)}`,
      null,
      { $select: select },
      // A preview shows the event's start, so ask for it in UTC.
      { Prefer: 'outlook.timezone="UTC"' }
    );
  } catch (error) {
    return {
      refusal: graphFailureError(
        error,
        `${what}: could not read it first, so nothing was changed`,
        { refused, byStatus: EVENT_ID_STEPS }
      ),
    };
  }
  const refusal = seriesRefusal(event, scope);
  return refusal ? { refusal } : { event };
}

module.exports = { EVENT_ID_STEPS, appliesTo, readGuardedEvent };
