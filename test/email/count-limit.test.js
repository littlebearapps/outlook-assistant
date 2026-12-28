/**
 * `count` on search-emails (#437): the documented maximum of 50 is applied
 * and reported, and 0 or less is refused before sign-in. Listing with
 * `count: 0` used to follow every page of the folder.
 */
jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
  callGraphAPIPaginated: jest.fn(),
}));

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const {
  callGraphAPI,
  callGraphAPIPaginated,
} = require('../../utils/graph-api');

const dispatch = createRequestHandler(TOOLS);

async function run(args, name = 'search-emails') {
  const result = await dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  return { ...result, text: result.content[0].text };
}

const message = (i) => ({
  id: `M${i}`,
  conversationId: `C${i}`,
  subject: `Invoice ${i}`,
  from: { emailAddress: { name: 'Alice', address: 'alice@example.com' } },
  receivedDateTime: new Date(Date.UTC(2026, 0, 1) - i * 1000).toISOString(),
});

let signIn;
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  signIn = jest
    .spyOn(tokenStorage, 'getValidAccessToken')
    .mockResolvedValue('token');
  // As much mail as is asked for: 0 reads every page.
  const page = (max) => ({
    value: Array.from({ length: max || 400 }, (_, i) => message(i)),
    hasMore: Boolean(max),
  });
  callGraphAPIPaginated.mockImplementation((_t, _m, _p, _q, max) =>
    Promise.resolve(page(max))
  );
  callGraphAPI.mockImplementation((_t, _m, _p, _b, q) =>
    Promise.resolve(page(q.$top))
  );
});
afterEach(() => {
  jest.restoreAllMocks();
});

const deepest = () =>
  Math.max(...callGraphAPIPaginated.mock.calls.map((call) => call[4]));
const listed = (text) => new Set(text.match(/Invoice \d+/g)).size;

const MODES = [
  ['list', {}],
  ['search', { from: 'alice@example.com' }],
];

describe.each(MODES)('%s mode', (_mode, terms) => {
  test.each([
    ['count', 51],
    ['count', 300],
    ['count', '300'],
    ['maxResults', 300],
  ])('%s %j is cut to 50 and the result says so', async (name, value) => {
    const { text, isError } = await run({ ...terms, [name]: value });
    expect(isError).toBeUndefined();
    expect(listed(text)).toBe(50);
    expect(deepest()).toBe(50);
    expect(text).toContain(
      `\`${name}\` ${value} is over the maximum, so at most 50 are returned.`
    );
  });

  test.each([[50], ['5'], [1]])('%j is used as it is', async (count) => {
    const { text } = await run({ ...terms, count });
    expect(listed(text)).toBe(Number(count));
    expect(text).not.toMatch(/over the maximum/);
  });

  test('a fraction is rounded down', async () => {
    expect(listed((await run({ ...terms, count: 2.5 })).text)).toBe(2);
  });

  test('null means the default', async () => {
    const { text, isError } = await run({
      ...terms,
      count: null,
      maxResults: null,
    });
    expect(isError).toBeUndefined();
    expect(listed(text)).toBe(terms.from ? 10 : 25);
  });

  test.each([
    ['count', 0],
    ['count', '0'],
    ['count', -5],
    ['count', 0.5],
    ['maxResults', 0],
    ['maxResults', -1],
  ])('%s %j is refused before sign-in', async (name, value) => {
    const { text, isError } = await run({ ...terms, [name]: value });
    expect(isError).toBe(true);
    expect(text).toMatch(new RegExp(`${name}.*must be at least 1`));
    expect(text).toMatch(/\n\nNext step: /);
    expect(signIn).not.toHaveBeenCalled();
    expect(callGraphAPIPaginated).not.toHaveBeenCalled();
  });
});

describe('grouped by conversation', () => {
  const grouped = { groupByConversation: true };

  test('a high count is cut to 50 and the result says so', async () => {
    const { text } = await run({ ...grouped, count: 300 });
    expect(text).toMatch(/`count` 300 is over the maximum/);
  });

  test.each([-5, 0.5])('%j is refused before sign-in', async (count) => {
    const { text, isError } = await run({ ...grouped, count });
    expect(isError).toBe(true);
    expect(text).toMatch(/count.*must be at least 1/);
    expect(signIn).not.toHaveBeenCalled();
  });

  test.each([0, '0'])('%j means the default of 20', async (count) => {
    const { text, isError } = await run({ ...grouped, count });
    expect(isError).toBeUndefined();
    const calls = callGraphAPIPaginated.mock.calls.slice();
    callGraphAPIPaginated.mockClear();
    expect(text).toBe((await run(grouped)).text);
    expect(calls).toEqual(callGraphAPIPaginated.mock.calls);
  });
});

// These modes never read `count`, so a client's filler 0 must not stop them.
test.each([
  ['deltaMode', { deltaMode: true }],
  ['conversationId', { conversationId: 'C1' }],
  ['internetMessageId', { internetMessageId: '<a@example.com>' }],
])('%s ignores count, whatever it is', async (_mode, args) => {
  const plain = await run(args);
  expect(plain.isError).toBeUndefined();
  for (const count of [0, -5, 300]) {
    expect(await run({ ...args, count })).toEqual(plain);
  }
});

test('the schema leaves the range to the description', () => {
  const { count } = TOOLS.find((t) => t.name === 'search-emails').inputSchema
    .properties;
  expect(count).not.toHaveProperty('minimum');
  expect(count).not.toHaveProperty('maximum');
  expect(count.description).toMatch(/1 to 50/);
});

test('a delta sync still clamps its own page size', async () => {
  for (const maxResults of [0, 500]) {
    const { text, isError } = await run({ deltaMode: true, maxResults });
    expect(isError).toBeUndefined();
    expect(text).not.toMatch(/over the maximum/);
  }
});

test('an error carries no note about the maximum', async () => {
  signIn.mockResolvedValue(null);
  const { text, isError } = await run({ count: 300 });
  expect(isError).toBe(true);
  expect(text).not.toMatch(/over the maximum/);
});

// 0 used to mean "the default" for these; a negative number reached Graph as
// `$top`, or cut the end off the local matches. Both are refused where `count`
// is used (#582); test/contacts/contact-search-limits.test.js has the rest.
describe('other tools refuse a count below 1 before sign-in', () => {
  test.each([
    ['manage-contact', { action: 'list' }],
    ['manage-contact', { action: 'search', query: 'x' }],
    ['search-people', { query: 'x' }],
  ])('%s %j', async (name, args) => {
    for (const count of [-5, 0]) {
      const { text, isError } = await run({ ...args, count }, name);
      expect(isError).toBe(true);
      expect(text).toMatch(/count\b.*must be .*at least 1/);
      expect(signIn).not.toHaveBeenCalled();
    }
  });
});

test('manage-contact get ignores a count of 0', async () => {
  callGraphAPI.mockResolvedValue({ id: 'c1', displayName: 'Ann' });
  const args = { action: 'get', id: 'c1' };
  const plain = await run(args, 'manage-contact');
  expect(plain.isError).toBeUndefined();
  expect(await run({ ...args, count: 0 }, 'manage-contact')).toEqual(plain);
});
