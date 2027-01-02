/** Route a single-page fixture through the suite's usual Graph stub (#558).
 * The dispatcher paging tests use the real paginator.
 */
function mockSinglePage() {
  const {
    callGraphAPI,
    callGraphAPIPaginated,
  } = require('../../utils/graph-api');
  callGraphAPIPaginated.mockImplementation((token, method, path, params) =>
    params
      ? callGraphAPI(token, method, path, null, params)
      : callGraphAPI(token, method, path)
  );
}

module.exports = { mockSinglePage };
