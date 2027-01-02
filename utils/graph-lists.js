/** Lists used for lookups and searches with a fixed limit (#558). */
const { callGraphAPIPaginated } = require('./graph-api');
const { failureLabel, isCancelled } = require('./graph-failure');

function readList(token, path, params, limit = 0) {
  return callGraphAPIPaginated(token, 'GET', path, params, limit, {
    distinctById: true,
  });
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
      failure: error.partial.reason || failureLabel(error),
      error,
    };
  }
}

module.exports = { readFullList, readMatches };
