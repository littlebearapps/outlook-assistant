/** Lists used for lookups and searches with a fixed limit (#558). */
const { callGraphAPIPaginated } = require('./graph-api');
const { failureLabel, isCancelled, ownError } = require('./graph-failure');

// Below the limit, only a repeated link can leave more pages unread.
// Give it the same partial result as a failed page (#558).
async function readList(token, path, params, limit = 0) {
  const page = await callGraphAPIPaginated(token, 'GET', path, params, limit);
  if (page.hasMore && (!limit || page.value.length < limit)) {
    const error = ownError(
      'Microsoft Graph repeated a page link, so the list is incomplete.',
      {
        nextStep:
          'Retry the call. If the link repeats, check the list in Outlook.',
      }
    );
    error.partial = { value: page.value, repeated: true };
    throw error;
  }
  return page;
}

/** Never resolve a name against part of a list. */
async function readFullList(token, path) {
  const page = await readList(token, path);
  return page.value;
}

/** A search can use earlier matches, but an interrupted miss proves nothing. */
async function readMatches(token, path, params, limit) {
  try {
    return await readList(token, path, params, limit);
  } catch (error) {
    if (isCancelled(error) || !error.partial?.value?.length) throw error;
    return {
      value: error.partial.value,
      failure: error.partial.repeated
        ? 'repeated page link'
        : failureLabel(error),
      error,
    };
  }
}

module.exports = { readFullList, readMatches };
