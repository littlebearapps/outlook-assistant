/**
 * Cancel event functionality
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
const { previewCancelEvent } = require('./preview');

/**
 * Cancel event handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleCancelEvent(args) {
  const { eventId, comment, dryRun = false } = args;

  if (!eventId) {
    return toolError('Event ID is required to cancel an event.');
  }

  try {
    // Get access token
    const accessToken = await ensureAuthenticated();

    // dryRun: read the event and say who would be emailed; send nothing.
    if (dryRun) return await previewCancelEvent(accessToken, args);

    // Build API endpoint
    const endpoint = `me/events/${idSegment(eventId)}/cancel`;

    // Only send a comment the caller gave; no placeholder text.
    const body = {};
    if (typeof comment === 'string' && comment.trim() !== '') {
      body.comment = comment;
    }

    // Make API call
    await callGraphAPI(accessToken, 'POST', endpoint, body);

    return {
      content: [
        {
          type: 'text',
          text: `Event with ID ${eventId} has been successfully cancelled.`,
        },
      ],
    };
  } catch (error) {
    return graphFailureError(error, 'Error cancelling event', {
      refused: 'cancellation',
      byStatus: EVENT_ID_STEPS,
    });
  }
}

module.exports = handleCancelEvent;
