/**
 * Delete event functionality
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { toolError } = require('../utils/tool-error');
const { graphFailureError } = require('../utils/graph-failure');
const { previewDeleteEvent } = require('./preview');
const { EVENT_ID_STEPS, readGuardedEvent } = require('./series');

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

    // A series ID needs `scope: "series"`; otherwise nothing is sent (#405).
    const { event, refusal } = await readGuardedEvent(accessToken, args, {
      what: 'Error deleting event',
      refused: 'event deletion',
    });
    if (refusal) return refusal;

    // dryRun: say who (if anyone) would get a
    // cancellation; delete nothing.
    if (dryRun) return await previewDeleteEvent(accessToken, args, event);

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
