/**
 * `callGraphAPIBatch` for suites that mock the Graph client: every request
 * goes through the mocked `callGraphAPI`, one at a time, and a rejection stays
 * with its own request, as in the real one. What is sent in a `$batch` is
 * tested in test/utils/graph-api-batch.test.js.
 */
const batchThrough = (callGraphAPI) => async (token, requests) => {
  const results = [];
  for (const { method, path, body, queryParams, headers } of requests) {
    const rest = queryParams ? [body ?? null, queryParams] : [body];
    if (headers) rest.push(...(queryParams ? [headers] : [{}, headers]));
    try {
      results.push({ value: await callGraphAPI(token, method, path, ...rest) });
    } catch (error) {
      results.push({ error });
    }
  }
  return results;
};

module.exports = { batchThrough };
