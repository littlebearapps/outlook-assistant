/** Room searches must distinguish an incomplete list from a miss (#584). */
jest.mock('../../utils/graph-api');

const { tokenStorage } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { callGraphAPI } = require('../../utils/graph-api');
const { cancelledError } = require('../../utils/graph-failure');

const dispatch = createRequestHandler(TOOLS);
const places = 'places/microsoft.graph.room';
const next = `https://graph.microsoft.com/v1.0/${places}?$skip=1`;
const beta = 'https://graph.microsoft.com/beta/me/findRooms';
const atlas = { displayName: 'Atlas', emailAddress: 'atlas@example.com' };
const linked = (value) => ({ value, '@odata.nextLink': next });
const failure = (status, graphCode, retryAfter) =>
  Object.assign(new Error('private detail'), { status, graphCode, retryAfter });
const paths = () => callGraphAPI.mock.calls.map(([, , path]) => path);

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  callGraphAPI.mockReset().mockResolvedValue({ value: [] });
});
afterEach(() => jest.restoreAllMocks());

async function search(args = {}, signal) {
  const result = await dispatch(
    {
      method: 'tools/call',
      id: 1,
      params: { name: 'find-meeting-rooms', arguments: args },
    },
    { signal }
  );
  expect(JSON.stringify(result)).not.toContain('private detail');
  return { ...result, text: result.content[0].text };
}

test.each([
  [500, 'PageFailed', /retry/i],
  [
    403,
    'ErrorAccessDenied',
    /action=about.*permission or policy.*do not retry/i,
  ],
  [401, 'Unauthorized', /sign in.*action=authenticate/i],
  [429, 'TooManyRequests', /wait.*125 seconds/i],
])(
  'keeps Atlas when the next page fails with %i',
  async (status, code, step) => {
    callGraphAPI
      .mockResolvedValueOnce(linked([atlas]))
      .mockRejectedValueOnce(failure(status, code, 125));

    const result = await search({ query: 'Atlas' });
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain('Atlas');
    expect(result.text).toMatch(/incomplete/i);
    expect(result.text).toContain(`${status} ${code}`);
    expect(result.text).toMatch(step);
    expect(result._meta).toMatchObject({
      source: 'places',
      count: 1,
      rooms: [atlas],
      truncated: true,
      searchFailure: `${status} ${code}`,
    });
    expect(paths()).toEqual([places, next]);
  }
);

test.each([false, true])(
  'no matches in a partial list (page cap %s)',
  async (cap) => {
    if (cap) {
      for (let i = 1; i <= 10; i++) {
        callGraphAPI.mockResolvedValueOnce({
          value: [{ displayName: `Room ${i}` }],
          '@odata.nextLink': `${next}&page=${i}`,
        });
      }
    } else {
      callGraphAPI
        .mockResolvedValueOnce(linked([atlas, { displayName: 'B' }]))
        .mockRejectedValueOnce(failure(500, 'PageFailed'));
    }
    const result = await search({ building: 'West' });
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain(`None of the ${cap ? 10 : 2} rooms read`);
    expect(result.text).toMatch(/incomplete/i);
    expect(result.text).not.toMatch(
      /No meeting rooms found|broaden|configured/i
    );
    expect(result.text).toContain(cap ? 'first 10 pages' : '500 PageFailed');
    expect(result._meta).toMatchObject({
      count: 0,
      rooms: [],
      truncated: true,
    });
    if (!cap) expect(result._meta.searchFailure).toBe('500 PageFailed');
    expect(callGraphAPI).toHaveBeenCalledTimes(cap ? 10 : 2);
  }
);

test('a single room read before throttling does not rule out a match', async () => {
  callGraphAPI
    .mockResolvedValueOnce(linked([atlas]))
    .mockRejectedValueOnce(failure(429, 'Busy', 15));
  const result = await search({ query: 'West' });
  expect(result.text).toContain('1 room was read');
  expect(result.text).toMatch(/does not match/i);
  expect(result.text).toMatch(/wait.*15 seconds/i);
  expect(result._meta.searchFailure).toBe('429 Busy');
});

describe.each([places, beta])('%s', (path) => {
  test.each([
    [
      '401',
      new Error('UNAUTHORIZED'),
      /Next step: Sign in.*action=authenticate/i,
    ],
    [
      '429 (long wait)',
      failure(429, 'Busy', 125),
      /Next step: .*wait.*125 seconds/i,
    ],
    [
      '429 (short wait)',
      failure(429, 'Busy', 15),
      /Next step: .*wait.*15 seconds/i,
    ],
  ])('stops with advice for %s', async (_case, error, advice) => {
    if (path === beta) callGraphAPI.mockRejectedValueOnce(failure(403));
    callGraphAPI.mockRejectedValue(error);
    const result = await search();
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(advice);
    expect(result.text).not.toContain('create-event');
    expect(paths()).toEqual(path === beta ? [places, beta] : [places]);
  });
});

test.each([403, 503, undefined])(
  'falls back after %s before any rooms',
  async (status) => {
    callGraphAPI.mockRejectedValueOnce(failure(status)).mockResolvedValueOnce({
      value: [{ name: 'Atlas', address: atlas.emailAddress }],
    });
    const result = await search({ capacity: 10 });
    expect(paths()).toEqual([places, beta]);
    expect(result._meta).toMatchObject({
      source: 'findRooms-beta',
      rooms: [atlas],
      truncated: false,
    });
    expect(result.text).toContain('`capacity` was not applied');
    if (status === 403) expect(result.text).toContain('Place.Read.All');
  }
);

test('an empty page before a failure still allows the fallback', async () => {
  callGraphAPI
    .mockResolvedValueOnce(linked([]))
    .mockRejectedValueOnce(failure(500))
    .mockRejectedValueOnce(failure(503));
  const result = await search();
  expect(paths()).toEqual([places, next, beta]);
  expect(result.isError).toBe(true);
  expect(result.text).toMatch(/500.*\n\n.*503/);
  expect(result.text).toContain('create-event');
});

test('a missing list on the first page tries beta', async () => {
  callGraphAPI.mockResolvedValueOnce({});
  const result = await search();
  expect(result._meta.source).toBe('findRooms-beta');
  expect(result.text).toMatch(/room list/i);
});

test('a malformed later list keeps earlier rooms', async () => {
  callGraphAPI
    .mockResolvedValueOnce(linked([atlas]))
    .mockResolvedValueOnce({ value: 'private detail' });
  const result = await search();
  expect(result._meta).toMatchObject({ rooms: [atlas], truncated: true });
  expect(result.text).toMatch(/room list/i);
  expect(result.text).toMatch(/retry/i);
  expect(paths()).toEqual([places, next]);
});

test('a missing beta list is a failed read', async () => {
  callGraphAPI
    .mockRejectedValueOnce(failure(403))
    .mockResolvedValueOnce({ value: null });
  const result = await search();
  expect(result.isError).toBe(true);
  expect(result.text).toMatch(/room list/i);
  expect(result.text).toContain('create-event');
});

test.each([
  ['cancelled read', cancelledError()],
  ['server error', failure(500)],
])(
  'cancellation during a page failure (%s) stops the search',
  async (_case, error) => {
    const controller = new AbortController();
    callGraphAPI
      .mockResolvedValueOnce(linked([atlas]))
      .mockImplementationOnce(() => {
        controller.abort();
        throw error;
      });
    const result = await search({}, controller.signal);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/cancelled/);
    expect(result._meta).toBeUndefined();
    expect(paths()).toEqual([places, next]);
  }
);

test('test mode still returns a complete empty room list', async () => {
  const { simulateGraphAPIResponse } = require('../../utils/mock-data');
  callGraphAPI.mockImplementation((_token, method, path) =>
    simulateGraphAPIResponse(method, path)
  );
  const result = await search();
  expect(result.isError).toBeFalsy();
  expect(result._meta).toMatchObject({
    source: 'places',
    count: 0,
    truncated: false,
  });
});

test.each([2, 100, 101])(
  'an incomplete fallback with %i rooms limits a miss to those read',
  async (count) => {
    const value = Array.from({ length: count }, (_, i) => ({
      name: `East ${i}`,
    }));
    callGraphAPI
      .mockRejectedValueOnce(failure(403))
      .mockResolvedValueOnce(count < 100 ? linked(value) : { value });
    const result = await search({ query: 'West' });
    expect(result._meta).toMatchObject({ truncated: true, count: 0 });
    expect(result.text).toContain(`None of the ${count} rooms read matches`);
    expect(result.text).not.toMatch(/10 pages|broaden/);
    expect(result.text.match(/first 100 rooms/g)).toHaveLength(1);
    expect(paths()).toEqual([places, beta]);
  }
);

test('a linked fallback keeps matches and escapes their text', async () => {
  const name = 'Atlas\n<room>';
  const address = 'mail\n<address>';
  callGraphAPI
    .mockRejectedValueOnce(failure(403))
    .mockResolvedValueOnce(linked([{ name, address }]));
  const result = await search({ query: 'atlas', outputVerbosity: 'minimal' });
  expect(result.text).toContain('- Atlas &lt;room> (mail &lt;address>)');
  expect(result._meta).toMatchObject({
    truncated: true,
    rooms: [{ displayName: name, emailAddress: address }],
  });
});

test.each(['minimal', 'standard', 'full'])(
  'room fields stay on one line at %s',
  async (outputVerbosity) => {
    const fields = [
      'displayName',
      'emailAddress',
      'building',
      'floorLabel',
      'audioDeviceName',
      'videoDeviceName',
      'displayDeviceName',
    ];
    const room = Object.fromEntries(
      fields.map((key) => [key, `${key}\n<room>`])
    );
    callGraphAPI.mockResolvedValueOnce({ value: [room, {}] });
    const result = await search({ outputVerbosity });
    const shown = { minimal: 2, standard: 4, full: 7 };
    for (const field of fields.slice(0, shown[outputVerbosity])) {
      expect(result.text).toContain(`${field} &lt;room>`);
    }
    expect(result.text).toContain(
      outputVerbosity === 'minimal' ? '- (no name)' : '## (no name)'
    );
    expect(result._meta.rooms).toEqual([room, {}]);
  }
);

test('a minimal room name cannot define a Markdown link', async () => {
  const displayName = '[map]: https://example.com';
  callGraphAPI.mockResolvedValueOnce({ value: [{ ...atlas, displayName }] });
  const result = await search({ outputVerbosity: 'minimal' });
  expect(result.text).toContain('- [map]\\: https://example.com');
  expect(result._meta.rooms[0].displayName).toBe(displayName);
});
