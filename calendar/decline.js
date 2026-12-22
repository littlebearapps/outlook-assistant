/**
 * Decline event functionality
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
const { previewDeclineEvent } = require('./preview');

/**
 * Decline event handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleDeclineEvent(args) {
  const { eventId, comment, sendResponse, dryRun = false } = args;

  if (!eventId) {
    return toolError('Event ID is required to decline an event.');
  }

  try {
    // Get access token
    const accessToken = await ensureAuthenticated();

    // dryRun: read the event and say whether the organiser would be
    // emailed; send nothing.
    if (dryRun) return await previewDeclineEvent(accessToken, args);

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
    await callGraphAPI(accessToken, 'POST', endpoint, body);

    return {
      content: [
        {
          type: 'text',
          text: `Event with ID ${eventId} has been successfully declined.`,
        },
      ],
    };
  } catch (error) {
    return graphFailureError(error, 'Error declining event', {
      refused: 'decline',
      byStatus: EVENT_ID_STEPS,
    });
  }
}

module.exports = handleDeclineEvent;
