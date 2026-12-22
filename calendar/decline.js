/**
 * Decline event functionality
 */
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { toolError } = require('../utils/tool-error');
const { graphFailureError } = require('../utils/graph-failure');
const { previewDeclineEvent } = require('./preview');
const { EVENT_ID_STEPS, readGuardedEvent } = require('./series');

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

    // A series ID needs `scope: "series"`; otherwise nothing is sent (#405).
    const { event, refusal } = await readGuardedEvent(accessToken, args, {
      what: 'Error declining event',
      refused: 'decline',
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
