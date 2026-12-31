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
  'isAllDay',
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

/** What a finished call acted on, to start a sentence with. */
const ACTED_ON = {
  event: 'Event',
  occurrence: 'One occurrence of a recurring event',
  series: 'The whole recurring series (every occurrence)',
};

/**
 * The result of a finished cancel, decline or delete.
 * @param {object} event - The event as read before the call
 * @param {string} eventId
 * @param {string} done - "cancelled", "declined" or "deleted"
 */
function doneResult(event, eventId, done) {
  const target = appliesTo(event);
  return {
    content: [
      {
        type: 'text',
        text: `${ACTED_ON[target]} with ID ${eventId} has been successfully ${done}.`,
      },
    ],
    _meta: { eventId, appliesTo: target },
  };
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
 * it would act on a series without being told to, or when the client has
 * cancelled it: the read can wait out several retries, and a change nobody is
 * waiting for could be asked for a second time. Nothing is written.
 * @param {string} accessToken
 * @param {{eventId: string, scope?: string, dryRun?: boolean}} args
 * @param {{what: string, refused: string, fields?: string[], signal?: AbortSignal}} options
 *   what/refused: as for `graphFailureError`; fields: more fields to read,
 *   on a dry run too;
 *   signal: aborted once the client has cancelled the call
 * @returns {Promise<{event?: object, refusal?: object}>} one of the two
 */
async function readGuardedEvent(
  accessToken,
  { eventId, scope, dryRun },
  { what, refused, fields = [], signal }
) {
  const select = [
    ...new Set([
      'type',
      'seriesMasterId',
      ...(dryRun ? PREVIEW_FIELDS : []),
      ...fields,
    ]),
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
  if (signal?.aborted) {
    return {
      refusal: toolError(
        `${what}: the call was cancelled while the event was being read, so nothing was changed.`,
        { nextStep: 'Repeat the call if the change is still wanted.' }
      ),
    };
  }
  const refusal = seriesRefusal(event, scope);
  return refusal ? { refusal } : { event };
}

/** Repeating a change can notify people twice (#570). */
function eventCheck(action) {
  return `The event may have been ${action}. Check with \`list-events\` using startAfter and startBefore around its date. If unsure, ask the user to check in Outlook before doing anything else.`;
}

module.exports = {
  EVENT_ID_STEPS,
  eventCheck,
  appliesTo,
  doneResult,
  readGuardedEvent,
};
