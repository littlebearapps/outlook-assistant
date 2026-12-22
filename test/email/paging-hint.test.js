/**
 * The "more emails available" hint (#279), end to end: dispatcher →
 * search-emails → callGraphAPIPaginated → mocked HTTPS. When Graph has
 * another page beyond `count`, the result must say so and must not present
 * the page size as a total. Graph links on from any full page, and that next
 * page can be empty (#486), so an unread link means only that there may be
 * more; the firm wording is for an item that was really read.
 */
const https = require('https');
const { EventEmitter } = require('events');

jest.mock('https');

const config = require('../../config');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');

const call = createRequestHandler(TOOLS);
const originalEndpoint = config.GRAPH_API_ENDPOINT;
const originalTestMode = config.USE_TEST_MODE;

const NEXT = 'https://graph.microsoft.com/v1.0/me/messages?$skip=2';

function message(id) {
  return {
    id,
    subject: `Report ${id}`,
    from: { emailAddress: { name: 'Alice', address: 'alice@example.com' } },
    receivedDateTime: '2026-01-01T09:00:00Z',
    isRead: false,
    bodyPreview: 'Hello',
  };
}

/** Every Graph request answers with `body`. */
function graphAnswers(body) {
  https.request.mockImplementation((_url, _options, callback) => {
    const req = new EventEmitter();
    req.write = jest.fn();
    req.end = jest.fn();
    req.setTimeout = jest.fn();
    req.destroy = jest.fn();
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.setEncoding = jest.fn();
    process.nextTick(() => {
      callback(res);
      res.emit('data', JSON.stringify(body));
      res.emit('end');
    });
    return req;
  });
}

function search(args) {
  return call({
    method: 'tools/call',
    params: { name: 'search-emails', arguments: args },
    id: 1,
  });
}

beforeAll(() => {
  config.GRAPH_API_ENDPOINT = 'https://graph.microsoft.com/v1.0/';
  config.USE_TEST_MODE = false;
});

afterAll(() => {
  config.GRAPH_API_ENDPOINT = originalEndpoint;
  config.USE_TEST_MODE = originalTestMode;
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe.each([
  ['list mode', { count: 2 }],
  ['search mode', { subject: 'Report', count: 2 }],
])('%s', (_label, args) => {
  test('an unread next page: there may be more, not "more available" (#486)', async () => {
    graphAnswers({
      value: [message('a'), message('b')],
      '@odata.nextLink': NEXT,
    });

    const result = await search(args);
    const text = result.content[0].text;

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(2);
    expect(result._meta.hasMore).toBe(true);
    expect(result._meta.totalAvailable).toBeNull();
    expect(text).toContain('There may be more emails. To see any, raise');
    expect(text).not.toContain('More emails available');
    // Nothing extra is requested to find out.
    expect(https.request).toHaveBeenCalledTimes(1);
    // "(2/2)" would present the page size as the total.
    expect(text).not.toContain('(2/2)');
  });

  test('shows the hint when items beyond count were trimmed', async () => {
    graphAnswers({ value: [message('a'), message('b'), message('c')] });

    const result = await search(args);

    expect(result._meta.returned).toBe(2);
    expect(result._meta.hasMore).toBe(true);
    expect(result.content[0].text).toContain(
      'More emails available. To see them, raise'
    );
  });

  test('shows no hint when everything fitted', async () => {
    graphAnswers({ value: [message('a'), message('b')] });

    const result = await search(args);

    expect(result._meta.hasMore).toBe(false);
    expect(result.content[0].text).not.toMatch(/more emails/i);
  });
});

// #329: a raw `searchExpression` goes to Graph `$search` as written and takes
// no date window, so the hint must not send the caller to
// `receivedAfter`/`receivedBefore`: following it changes nothing.
describe('raw searchExpression', () => {
  test('the hint does not suggest the date parameters', async () => {
    graphAnswers({
      value: [message('a'), message('b')],
      '@odata.nextLink': NEXT,
    });

    const result = await search({ searchExpression: 'report', count: 2 });
    const text = result.content[0].text;

    expect(result._meta.searchMetadata.finalStrategy).toBe('raw-kql');
    expect(text).toContain('There may be more emails. To see any,');
    expect(text).toContain('raise `count`');
    expect(text).not.toContain('narrow the date range');
    expect(text).not.toMatch(/set `receivedBefore` to the oldest date/);
  });
});
