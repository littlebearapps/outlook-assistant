/**
 * #582: contact searches must list an exact address before partial matches,
 * refuse an unusable count/skip by name, and never label a sign-in name as an
 * email address.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const {
  callGraphAPI,
  callGraphAPIPaginated,
} = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const {
  handleListContacts,
  handleSearchContacts,
  handleSearchPeople,
} = require('../../contacts');
const { TOOLS } = require('../../tools');

const JOANN = {
  id: 'c1',
  displayName: 'Joann',
  emailAddresses: [{ address: 'joann@example.com' }],
};
const ANN = {
  id: 'c2',
  displayName: 'Ann',
  emailAddresses: [{ address: 'ann@example.com' }],
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
});

afterEach(() => {
  console.error.mockRestore();
});

test('an exact address is listed before a partial match, even with count 1', async () => {
  callGraphAPI.mockRejectedValueOnce({
    status: 400,
    body: {
      error: {
        code: 'ErrorInvalidUrlQueryFilter',
        message: 'The query filter contains one or more invalid nodes.',
      },
    },
  });
  callGraphAPIPaginated.mockResolvedValueOnce({
    value: [JOANN, ANN],
    hasMore: false,
  });

  const result = await handleSearchContacts({
    query: 'ann@example.com',
    count: 1,
  });
  const text = result.content[0].text;

  expect(text).toContain('ann@example.com');
  expect(text).not.toContain('joann@example.com');
  expect(text).toContain('some results matched only part of the address');
  expect(result._meta.partialAddressMatches).toBe(1);
});

test.each([
  ['list count 0', () => handleListContacts({ count: 0 })],
  ['list count 1.5', () => handleListContacts({ count: 1.5 })],
  ['search count 0', () => handleSearchContacts({ query: 'Ann', count: 0 })],
  [
    'search count 2.5',
    () => handleSearchContacts({ query: 'Ann', count: 2.5 }),
  ],
  ['people count 0', () => handleSearchPeople({ query: 'Ann', count: 0 })],
])('%s is refused by name', async (_name, call) => {
  const result = await call();
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('`count`');
});

test.each([
  ['negative', -1],
  ['fractional', 1.5],
])('a %s skip is refused by name', async (_name, skip) => {
  const result = await handleListContacts({ skip });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('`skip`');
});

test('the schemas require a whole count of at least 1 and a skip of at least 0', () => {
  const contact = TOOLS.find((tool) => tool.name === 'manage-contact');
  const people = TOOLS.find((tool) => tool.name === 'search-people');

  expect(contact.inputSchema.properties.count).toMatchObject({
    type: 'integer',
    minimum: 1,
  });
  expect(contact.inputSchema.properties.skip).toMatchObject({
    type: 'integer',
    minimum: 0,
  });
  expect(people.inputSchema.properties.count).toMatchObject({
    type: 'integer',
    minimum: 1,
  });
});

test('a people result without an address shows a sign-in name, not an email', async () => {
  callGraphAPI.mockResolvedValueOnce({
    value: [
      {
        displayName: 'Guest',
        userPrincipalName: 'guest#EXT#@tenant.onmicrosoft.com',
        personType: { class: 'Person' },
      },
    ],
  });

  const result = await handleSearchPeople({ query: 'Guest' });
  const text = result.content[0].text;

  expect(text).toContain(
    '**Sign-in name**: guest#EXT#@tenant.onmicrosoft.com (no email address was given)'
  );
  expect(text).not.toContain('**Email**: guest#EXT#@tenant.onmicrosoft.com');
});
