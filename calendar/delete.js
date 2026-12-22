/**
 * Delete event functionality
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { toolError } = require('../utils/tool-error');
const { graphFailureError } = require('../utils/graph-failure');

/** A 400 or 404 on an event: the ID is stale or malformed (#408). */
const EVENT_ID_NEXT_STEP =
  'Take a current event ID from list-events, then retry.';
const EVENT_ID_STEPS = { 400: EVENT_ID_NEXT_STEP, 404: EVENT_ID_NEXT_STEP };
const { previewDeleteEvent } = require('./preview');

/**
 * Delete event handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleDeleteEvent(args) {
  const { eventId, dryRun = false } = args;

  if (!eventId) {
    return toolError('Event ID is required to delete an event.');
  }

  try {
    // Get access token
    const accessToken = await ensureAuthenticated();

    // dryRun: read the event and say who (if anyone) would get a
    // cancellation; delete nothing.
    if (dryRun) return await previewDeleteEvent(accessToken, args);

    // Build API endpoint
    const endpoint = `me/events/${idSegment(eventId)}`;

    // Make API call
    await callGraphAPI(accessToken, 'DELETE', endpoint);

    return {
      content: [
        {
          type: 'text',
          text: `Event with ID ${eventId} has been successfully deleted.`,
        },
      ],
    };
  } catch (error) {
    return graphFailureError(error, 'Error deleting event', {
      refused: 'event deletion',
      byStatus: EVENT_ID_STEPS,
    });
  }
}

module.exports = handleDeleteEvent;
