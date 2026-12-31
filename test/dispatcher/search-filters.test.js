/** Filter-only searches and plain listings (#567). */
jest.mock('../../utils/graph-api');

const { tokenStorage } = require('../../auth');
const { callGraphAPIPaginated } = require('../../utils/graph-api');
const { makeGraph, msg } = require('../helpers/fake-graph');
const { run } = require('../helpers/received-text');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox('read');
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});
afterEach(() => jest.restoreAllMocks());

const after = { receivedAfter: '2026-01-01' };
const all = { searchAllFolders: true };
const failure = (status, graphCode) =>
  Object.assign(new Error(`private detail ${graphCode}`), {
    status,
    graphCode,
  });
const throttle = Object.assign(failure(429, 'TooManyRequests'), {
  retryAfter: 120,
});

async function search(args, fail, box = []) {
  const fake = makeGraph(box, { fail });
  callGraphAPIPaginated.mockImplementation(fake);
  return { ...(await run('search-emails', args)), calls: fake.calls };
}

test.each([{ unreadOnly: true }, { hasAttachments: true }, after])(
  'a long 429 gives the wait for %j',
  async (args) => {
    const { text, isError, calls } = await search(args, () => throttle);
    expect(isError).toBe(true);
    expect(calls).toHaveLength(1);
    expect(text).toContain(`\`${Object.keys(args)[0]}\` could not be applied`);
    expect(text).toMatch(/Next step: .*wait 120 seconds \(about 2 minutes\)/);
    expect(text).not.toContain('private detail');
  }
);

test('a long 429 after an empty, failed page also gives the wait', async () => {
  // A page answered, so this reaches the end of the ladder, not the outage stop.
  callGraphAPIPaginated.mockRejectedValueOnce(
    Object.assign(failure(500, 'InternalServerError'), {
      partial: { pages: 1, value: [] },
    })
  );
  const { text, isError } = await search(after, () => throttle);
  expect(isError).toBe(true);
  expect(text).toMatch(/Next step: .*wait 120 seconds \(about 2 minutes\)/);
});

test.each([
  [400, 'ErrorInvalidUrlQueryFilter', /add `from` or `subject`/i],
  [400, 'BadRequest', /check the search parameters/i],
  [404, 'ErrorItemNotFound', /folder.*ID/i],
  [503, 'ServiceUnavailable', /wait a minute, then retry/i],
])('a %i %s gives a suitable next step', async (status, code, advice) => {
  const { text, isError } = await search({ unreadOnly: true }, () =>
    failure(status, code)
  );
  expect(isError).toBe(true);
  expect(text).toContain(`${status} ${code}`);
  expect(text).not.toContain('private detail');
  const step = text.split('Next step: ')[1];
  expect(step).not.toMatch(/run the search again/i);
  expect(step).toMatch(advice);
});

test.each([
  [after, 'me/mailFolders/inbox/messages'],
  [{ receivedBefore: '2026-01-02' }, 'me/mailFolders/inbox/messages'],
  [{ ...all, ...after, receivedBefore: '2026-01-02', count: 1 }, 'me/messages'],
  [all, 'me/messages'],
  [
    { ...all, sharedMailbox: 'team@example.com' },
    'users/team@example.com/messages',
  ],
])('a complete empty answer settles %j', async (args, endpoint) => {
  const { calls, text, isError, meta } = await search(args);
  expect(isError).toBe(false);
  expect(text).toBe('No emails found matching your search criteria.');
  expect(meta.searchMetadata).toMatchObject({
    strategiesAttempted: ['combined-search'],
    finalStrategy: 'combined-search',
    filterApplied: true,
  });
  expect(calls.map((c) => c.endpoint)).toEqual([endpoint]);
});

test('a repeat cannot turn an empty date search into a 429', async () => {
  const { calls, isError } = await search(after, (n) => (n ? throttle : null));
  expect(isError).toBe(false);
  expect(calls).toHaveLength(1);
});

test('a plain inbox listing still asks once', async () => {
  const { calls, text } = await search({});
  expect(calls.map((c) => c.endpoint)).toEqual([
    'me/mailFolders/inbox/messages',
  ]);
  expect(text).toBe('No emails found in inbox.');
});

test('an empty page with more to read does not settle a date search', async () => {
  callGraphAPIPaginated.mockResolvedValueOnce({ value: [], hasMore: true });
  const { meta } = await search(after, undefined, [
    msg({ date: '2026-01-02' }),
  ]);
  expect(meta.returned).toBe(1);
  expect(meta.searchMetadata.finalStrategy).toBe('boolean-filters-only');
});

test('a refused sort still allows an unsorted boolean filter', async () => {
  const { calls, meta } = await search(
    { ...after, unreadOnly: true },
    (_, p) => (p.$orderby ? failure(400, 'InefficientFilter') : null)
  );
  expect(calls).toHaveLength(2);
  expect(calls[1].$orderby).toBeUndefined();
  expect(calls[1].$filter).toContain('isRead eq false');
  expect(meta.searchMetadata.finalStrategy).toBe('boolean-filters-only');
});
