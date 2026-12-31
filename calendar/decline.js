/**
 * Decline event functionality
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { toolError } = require('../utils/tool-error');
const { graphFailureError } = require('../utils/graph-failure');
const { previewDeclineEvent } = require('./preview');
const {
  EVENT_ID_STEPS,
  eventCheck,
  doneResult,
  readGuardedEvent,
} = require('./series');

/**
 * Decline event handler
 * @param {object} args - Tool arguments
 * @param {{signal?: AbortSignal}} [call] - signal: aborted once the client
 *   has cancelled the call
 * @returns {object} - MCP response
 */
async function handleDeclineEvent(args, { signal } = {}) {
  const { eventId, comment, sendResponse, dryRun = false } = args;

  if (!eventId) {
    return toolError('Event ID is required to decline an event.');
  }

  let uncertainNextStep;
  try {
    // Get access token
    const accessToken = await ensureAuthenticated();

    // A series ID needs `scope: "series"`; otherwise nothing is sent (#405).
    const { event, refusal } = await readGuardedEvent(accessToken, args, {
      what: 'Error declining event',
      refused: 'decline',
      signal,
    });
    if (refusal) return refusal;

    // dryRun: say whether the organiser would be
    // emailed; send nothing.
    if (dryRun) return await previewDeclineEvent(accessToken, args, event);

    // Build API endpoint
    const endpoint = `me/events/${idSegment(eventId)}/decline`;

    // Only send what the caller gave: no placeholder comment, and Graph's
    // own default (notify the organiser) unless sendResponse is set.
    const body = {};
    if (typeof comment === 'string' && comment.trim() !== '') {
      body.comment = comment;
    }
    if (typeof sendResponse === 'boolean') {
      body.sendResponse = sendResponse;
    }

    // Make API call
    uncertainNextStep = eventCheck('declined');
    await callGraphAPI(accessToken, 'POST', endpoint, body);

    return doneResult(event, eventId, 'declined');
  } catch (error) {
    return graphFailureError(error, 'Error declining event', {
      refused: 'decline',
      byStatus: EVENT_ID_STEPS,
      uncertainNextStep,
    });
  }
}

module.exports = handleDeclineEvent;
