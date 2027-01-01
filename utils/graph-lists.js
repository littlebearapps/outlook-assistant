/** Lists used for lookups and searches with a fixed limit (#558). */
const { callGraphAPIPaginated } = require('./graph-api');
const { failureLabel, isCancelled, ownError } = require('./graph-failure');

// Below the limit, a repeated link or stalled read can leave pages unread.
// Give it the same partial result as a failed page (#558).
async function readList(token, path, params, limit = 0) {
  const page = await callGraphAPIPaginated(token, 'GET', path, params, limit, {
    distinctById: true,
  });
  if (page.hasMore && (!limit || page.value.length < limit)) {
    const reason = page.stalled
      ? 'returned no new items for several pages in a row'
      : 'repeated a page link';
    const error = ownError(
      `Microsoft Graph ${reason}, so the list is incomplete.`,
      {
        nextStep:
          'Retry the call. If this happens again, check the list in Outlook.',
      }
    );
    error.partial = {
      value: page.value,
      reason: page.stalled
        ? 'no new items for several pages in a row'
        : 'repeated page link',
    };
    throw error;
  }
  return page;
}

/** Never resolve a name against part of a list. */
async function readFullList(token, path, { requireValue = false } = {}) {
  const page = await readList(token, path);
  // A missing page can hide an existing override or a second rule name (#558).
  if (requireValue && page.missingValue) {
    throw ownError('Microsoft Graph returned an incomplete list.', {
      nextStep:
        'Retry the call. If this happens again, check the list in Outlook.',
    });
  }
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
      failure: error.partial.reason || failureLabel(error),
      error,
    };
  }
}

module.exports = { readFullList, readMatches };
