/**
 * Delete event functionality
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { toolError } = require('../utils/tool-error');
const { graphFailureError } = require('../utils/graph-failure');
const { previewDeleteEvent } = require('./preview');
const {
  EVENT_ID_STEPS,
  eventCheck,
  doneResult,
  readGuardedEvent,
} = require('./series');

/**
 * Delete event handler
 * @param {object} args - Tool arguments
 * @param {{signal?: AbortSignal}} [call] - signal: aborted once the client
 *   has cancelled the call
 * @returns {object} - MCP response
 */
async function handleDeleteEvent(args, { signal } = {}) {
  const { eventId, dryRun = false } = args;

  if (!eventId) {
    return toolError('Event ID is required to delete an event.');
  }

  let uncertainNextStep;
  try {
    // Get access token
    const accessToken = await ensureAuthenticated();

    // A series ID needs `scope: "series"`; otherwise nothing is sent (#405).
    const { event, refusal } = await readGuardedEvent(accessToken, args, {
      what: 'Error deleting event',
      refused: 'event deletion',
      signal,
    });
    if (refusal) return refusal;

    // dryRun: say who (if anyone) would get a
    // cancellation; delete nothing.
    if (dryRun) return await previewDeleteEvent(accessToken, args, event);

    // Build API endpoint
    const endpoint = `me/events/${idSegment(eventId)}`;

    // Make API call
    uncertainNextStep = eventCheck('deleted');
    await callGraphAPI(accessToken, 'DELETE', endpoint);

    return doneResult(event, eventId, 'deleted');
  } catch (error) {
    return graphFailureError(error, 'Error deleting event', {
      refused: 'event deletion',
      byStatus: EVENT_ID_STEPS,
      uncertainNextStep,
    });
  }
}

module.exports = handleDeleteEvent;
