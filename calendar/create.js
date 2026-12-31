/**
 * Create event functionality
 */
const { callGraphAPI } = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const { DEFAULT_TIMEZONE } = require('../config');
const { inlineText } = require('../utils/response-formatter');
const { buildAttendees, checkAttendeeAllowlist } = require('./attendees');
const {
  checkRateLimit,
  peekRateLimit,
  writeWithSlot,
} = require('../utils/safety');
const {
  bodyFormatOf,
  bodyFormatLabel,
  eventBody,
} = require('../utils/body-format');
const { toolError } = require('../utils/tool-error');
const {
  failureDetails,
  graphFailureError,
  missingIdError,
  nothingWritten,
} = require('../utils/graph-failure');
const {
  beginCreate,
  mayHaveBeenCreated,
  REUSE_MINUTES,
} = require('./pending-creates');
const { previewCreateEvent } = require('./preview');

/** A 400 on create: Graph refused the event as sent. */
const CREATE_REFUSED_NEXT_STEP =
  'Microsoft Graph refused the event as sent: check the start and end (ISO 8601), the time zone and the attendee addresses, preview with dryRun: true, then retry.';

/** A create may have gone through before a timeout or a server error. */
const CREATE_RETRY_NEXT_STEP = `The event may already exist, with its invitations sent: a timeout or server error can come after Microsoft Graph created it, so check list-events (subject filter, with startAfter and startBefore around the event's date) before trying again. If it isn't there, call create-event with exactly the same details within ${REUSE_MINUTES} minutes, so Graph can recognise a repeat and not book it twice. A repeat counts towards any session limit.`;

const EARLIER_CREATE_NOTE =
  'An earlier identical create-event call was still running or had no clear outcome, so the event may already exist: check list-events for it first, with startAfter and startBefore around its date.';

/**
 * Add EARLIER_CREATE_NOTE to a refused retry (the session limit, sign-in or
 * a 4xx): the refusal says nothing about the attempt before it (#483).
 * @param {object} result - The tool error for the refusal
 */
function warnEarlier(result) {
  const [first, ...rest] = result.content;
  const text = `${first.text} ${EARLIER_CREATE_NOTE}`;
  return { ...result, content: [{ ...first, text }, ...rest] };
}

/**
 * Graph's code for a transactionId that already made an event with other
 * details. An identical body gets a 201 with the existing event instead
 * (measured live, #483), so this should only appear if that event was
 * changed after it was created.
 */
const DUPLICATE_CODE = 'ErrorDuplicateTransactionId';

const BOOK_ANOTHER =
  'To book a second identical event on purpose, call create-event again.';

/**
 * The result for DUPLICATE_CODE: only an identical create ever shares an ID,
 * so the event that holds it is the one asked for.
 * @param {string} subject
 */
function alreadyCreatedResult(subject) {
  return {
    content: [
      {
        type: 'text',
        text: `Event '${inlineText(subject)}' had already been created: Microsoft Graph recognised this as a repeat of an earlier create-event call. No second event was created. The first may have been changed since, so use list-events (startAfter and startBefore around its date) to check it and get its ID. ${BOOK_ANOTHER}`,
      },
    ],
    _meta: { repeatedCreate: true },
  };
}

/**
 * Create event handler
 * @param {object} args - Tool arguments
 * @param {{signal?: AbortSignal}} [call] - signal: aborted once the client
 *   has cancelled the call, so it won't see the result
 * @returns {object} - MCP response
 */
async function handleCreateEvent(args, { signal } = {}) {
  const {
    subject,
    start,
    end,
    attendees,
    body,
    bodyFormat,
    dryRun = false,
  } = args;

  if (!subject || !start || !end) {
    return toolError(
      'Subject, start, and end times are required to create an event.'
    );
  }

  // Plain strings are required attendees; {email, type} sets the type (#249).
  let graphAttendees;
  if (attendees) {
    try {
      graphAttendees = buildAttendees(attendees);
    } catch (error) {
      return {
        content: [{ type: 'text', text: error.message }],
        isError: true,
      };
    }
    const allowlistError = checkAttendeeAllowlist(graphAttendees, { dryRun });
    if (allowlistError) return allowlistError;
  }

  const format = body ? bodyFormatOf(body, bodyFormat) : null;

  // Request body
  const bodyContent = {
    subject,
    start: {
      dateTime: start.dateTime || start,
      timeZone: start.timeZone || DEFAULT_TIMEZONE,
    },
    end: {
      dateTime: end.dateTime || end,
      timeZone: end.timeZone || DEFAULT_TIMEZONE,
    },
    // An empty list asks for the same event as none
    attendees: graphAttendees?.length ? graphAttendees : undefined,
    body: format
      ? eventBody(body, format)
      : { contentType: 'HTML', content: '' },
  };

  const refusal = (result) =>
    mayHaveBeenCreated(bodyContent) ? warnEarlier(result) : result;
  // Whether this call's own POST may have gone through
  let uncertain = false;

  try {
    // dryRun: say who would be invited; create nothing (#274).
    if (dryRun) return await previewCreateEvent(bodyContent, format);

    // Counts real creates only; unlimited unless a limit is configured.
    // Refuse before sign-in, but take the slot only once signed in (#431).
    const limitError = peekRateLimit('create-event');
    if (limitError) return refusal(limitError);

    // Get access token
    const accessToken = await ensureAuthenticated();

    const rateLimitError = checkRateLimit('create-event');
    if (rateLimitError) return refusal(rateLimitError);

    // Build API endpoint
    const endpoint = `me/events`;

    // Graph treats POSTs that share a transactionId as the same event, so
    // neither a 429 retry in utils/graph-api.js (#280) nor an identical call
    // after an unknown outcome (#483) can book the meeting twice.
    const attempt = beginCreate(bodyContent);
    // The AI client may have given up and be about to retry, not knowing the
    // event was booked. It never sees this result, so keep the ID for it.
    const booked = () => attempt.finish(signal?.aborted ? 'unknown' : 'exists');
    let response;
    try {
      response = await writeWithSlot('create-event', () =>
        callGraphAPI(accessToken, 'POST', endpoint, {
          ...bodyContent,
          transactionId: attempt.transactionId,
        })
      );
      const missing = missingIdError(
        response,
        'an event',
        CREATE_RETRY_NEXT_STEP
      );
      if (missing) {
        attempt.finish('unknown');
        return missing;
      }
      booked();
    } catch (error) {
      if (failureDetails(error).code === DUPLICATE_CODE) {
        booked();
        return alreadyCreatedResult(subject);
      }
      uncertain = !nothingWritten(error);
      attempt.finish(uncertain ? 'unknown' : 'refused');
      throw error;
    }

    // For a repeat, Graph answers 201 with the one event whichever call
    // created it, so the text is true either way. Comparing createdDateTime
    // with our clock would only guess, as the two can differ.
    const output = [
      attempt.repeat
        ? `Event '${inlineText(subject)}' is booked. An earlier identical create-event call was still running or had no clear outcome, so this one was sent as a repeat of it: there is one event, not two, whichever call created it. ${BOOK_ANOTHER}`
        : `Event '${inlineText(subject)}' has been successfully created.`,
    ];
    output.push(`**ID**: \`${response.id}\``);
    if (response.start) {
      output.push(
        `**Start**: ${response.start.dateTime} (${response.start.timeZone})`
      );
    }
    if (response.end) {
      output.push(
        `**End**: ${response.end.dateTime} (${response.end.timeZone})`
      );
    }
    if (format) {
      output.push(`**Body format**: ${bodyFormatLabel(format)}`);
    }
    if (response.webLink) {
      output.push(`**Link**: ${response.webLink}`);
    }

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: {
        eventId: response.id,
        subject: response.subject,
        start: response.start,
        end: response.end,
        ...(attempt.repeat && { repeatedCreate: true }),
      },
    };
  } catch (error) {
    const result = graphFailureError(error, 'Error creating event', {
      refused: 'event creation',
      byStatus: { 400: CREATE_REFUSED_NEXT_STEP },
      uncertainNextStep: uncertain ? CREATE_RETRY_NEXT_STEP : undefined,
    });
    // An unknown outcome already says so in its own next step.
    return uncertain ? result : refusal(result);
  }
}

module.exports = handleCreateEvent;
