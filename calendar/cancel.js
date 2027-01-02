/**
 * Cancel event functionality
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { toolError } = require('../utils/tool-error');
const { graphFailureError } = require('../utils/graph-failure');
const { previewCancelEvent } = require('./preview');
const {
  EVENT_ID_STEPS,
  eventCheck,
  doneResult,
  readGuardedEvent,
} = require('./series');

/**
 * Cancel event handler
 * @param {object} args - Tool arguments
 * @param {{signal?: AbortSignal}} [call] - signal: aborted once the client
 *   has cancelled the call
 * @returns {object} - MCP response
 */
async function handleCancelEvent(args, { signal } = {}) {
  const { eventId, comment, dryRun = false } = args;

  if (!eventId) {
    return toolError('Event ID is required to cancel an event.');
  }

  let uncertainNextStep;
  try {
    // Get access token
    const accessToken = await ensureAuthenticated();

    // A series ID needs `scope: "series"`; otherwise nothing is sent (#405).
    const { event, refusal } = await readGuardedEvent(accessToken, args, {
      what: 'Error cancelling event',
      refused: 'cancellation',
      signal,
    });
    if (refusal) return refusal;

    // dryRun: say who would be emailed; send nothing.
    if (dryRun) return await previewCancelEvent(accessToken, args, event);

    // Build API endpoint
    const endpoint = `me/events/${idSegment(eventId)}/cancel`;

    // Only send a comment the caller gave; no placeholder text.
    const body = {};
    if (typeof comment === 'string' && comment.trim() !== '') {
      body.comment = comment;
    }

    // Make API call
    uncertainNextStep = eventCheck('cancelled');
    await callGraphAPI(accessToken, 'POST', endpoint, body);

    return doneResult(event, eventId, 'cancelled');
  } catch (error) {
    return graphFailureError(error, 'Error cancelling event', {
      refused: 'cancellation',
      byStatus: EVENT_ID_STEPS,
      uncertainNextStep,
    });
  }
}

module.exports = handleCancelEvent;
