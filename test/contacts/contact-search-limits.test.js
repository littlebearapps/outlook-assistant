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
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const dispatch = createRequestHandler(TOOLS);

/** One call through the dispatcher, as a client makes it. */
async function run(name, args) {
  const result = await dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  return { ...result, text: result.content[0].text };
}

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
  expect(text).toContain('1 of the 2 found has exactly this address');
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

test('the schemas', () => {
  const contact = TOOLS.find((tool) => tool.name === 'manage-contact');
  const people = TOOLS.find((tool) => tool.name === 'search-people');

  // Most actions ignore these, so a minimum here would refuse a client's
  // filler value on them. The actions that use them check them.
  for (const name of ['count', 'skip']) {
    expect(contact.inputSchema.properties[name]).not.toHaveProperty('minimum');
    expect(contact.inputSchema.properties[name].description).toMatch(
      /whole number/
    );
  }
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

describe('count and skip, through the dispatcher', () => {
  const LIST = ['manage-contact', { action: 'list' }];
  const DEFAULT = ['manage-contact', {}];
  const SEARCH = ['manage-contact', { action: 'search', query: 'Ann' }];
  const PEOPLE = ['search-people', { query: 'Ann' }];

  /** As many contacts or people as are asked for. */
  beforeEach(() => {
    callGraphAPI.mockImplementation((_t, _m, _path, _body, query) =>
      Promise.resolve({
        value: Array.from({ length: query.$top }, (_, i) => ({
          id: `c${i}`,
          displayName: `Ann ${i}`,
        })),
      })
    );
  });
  afterEach(() => {
    callGraphAPI.mockReset();
  });

  const refused = [0, '0', -5, 0.5, 2.5, 'Infinity', '9007199254740993'];
  test.each(
    [LIST, DEFAULT, SEARCH, PEOPLE].flatMap(([name, args]) =>
      refused.map((count) => [name, { ...args, count }])
    )
  )('%s %j is refused by name before sign-in', async (name, args) => {
    const { text, isError } = await run(name, args);
    expect(isError).toBe(true);
    expect(text).toMatch(/count\b.*(at least 1|expected integer)/);
    expect(text).toMatch(/\n\nNext step: /);
    expect(ensureAuthenticated).not.toHaveBeenCalled();
  });

  test.each([-1, '-1', 1.5, 'Infinity', '9007199254740993'])(
    'list skip %j is refused by name before sign-in',
    async (skip) => {
      const { text, isError } = await run(LIST[0], { ...LIST[1], skip });
      expect(isError).toBe(true);
      expect(text).toMatch(/skip\b.*(whole number from 0|expected integer)/);
      expect(text).toMatch(/\n\nNext step: /);
      expect(ensureAuthenticated).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['list', LIST, 100],
    ['search', SEARCH, 50],
    ['search-people', PEOPLE, 50],
  ])(
    '%s: a count over the maximum is cut, and the result says so',
    async (_mode, [name, args], max) => {
      const cut = await run(name, { ...args, count: max + 1 });
      expect(cut.isError).toBeUndefined();
      expect(cut._meta.count).toBe(max);
      expect(cut.text).toContain(
        `\`count\` ${max + 1} is over the maximum, so at most ${max} are returned.`
      );

      const whole = await run(name, { ...args, count: max });
      expect(whole._meta.count).toBe(max);
      expect(whole.text).not.toContain('over the maximum');
    }
  );

  test.each([
    ['list', LIST, 50],
    ['search', SEARCH, 25],
    ['search-people', PEOPLE, 25],
  ])('%s: null means the default', async (_mode, [name, args], count) => {
    const result = await run(name, { ...args, count: null });
    expect(result.isError).toBeUndefined();
    expect(result._meta.count).toBe(count);
  });

  test('a skip of 0 is the first page', async () => {
    const result = await run(LIST[0], { ...LIST[1], skip: 0 });
    expect(result).toEqual(await run(...LIST));
    expect(callGraphAPI.mock.calls[0][4]).not.toHaveProperty('$skip');
  });
});

// These actions read neither, so a client's filler must not stop them.
describe('actions that use neither count nor skip ignore them', () => {
  beforeEach(() => {
    callGraphAPI.mockResolvedValue({ ...ANN, '@odata.etag': 'W/"1"' });
    callGraphAPIPaginated.mockResolvedValue({ value: [], hasMore: false });
  });
  afterEach(() => {
    callGraphAPI.mockReset();
    callGraphAPIPaginated.mockReset();
  });

  test.each([
    [{ action: 'get', id: 'c2' }],
    [{ action: 'list-folders' }],
    [{ action: 'create', displayName: 'Ann' }],
    [{ action: 'update', id: 'c2', jobTitle: 'Editor' }],
    [{ action: 'delete', id: 'c2' }],
    [{ action: 'delete', id: 'c2', dryRun: true }],
  ])('%j', async (args) => {
    const plain = await run('manage-contact', args);
    expect(plain.isError).toBeUndefined();
    for (const filler of [{ count: 0 }, { count: -1 }, { skip: -1 }]) {
      expect(await run('manage-contact', { ...args, ...filler })).toEqual(
        plain
      );
    }
  });

  test('search ignores skip', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });
    const args = { action: 'search', query: 'nobody' };
    const plain = await run('manage-contact', args);
    expect(plain.isError).toBeUndefined();
    expect(await run('manage-contact', { ...args, skip: -1 })).toEqual(plain);
  });
});

describe('an address matched here, contact by contact', () => {
  // Part of an address sends no filter request, so its reply is left queued.
  afterEach(() => {
    callGraphAPI.mockReset();
    callGraphAPIPaginated.mockReset();
  });

  const NAMED = {
    id: 'c3',
    displayName: 'ann@example.com (old)',
    emailAddresses: [{ address: 'someone@example.org' }],
  };
  const search = (contacts, query, count) => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    callGraphAPIPaginated.mockResolvedValueOnce({
      value: contacts,
      hasMore: false,
    });
    return run('manage-contact', { action: 'search', query, count });
  };

  test('a pasted `Ann <ann@example.com>` lists the exact address first', async () => {
    const { text, _meta } = await search(
      [JOANN, NAMED, ANN],
      'Ann <Ann@Example.com>',
      1
    );
    expect(text).toContain('**Found**: 3 (showing the first 1)');
    expect(text).toContain('1 of the 3 found has exactly this address');
    expect(text).toContain('ID: `c2`');
    expect(text).not.toContain('joann@example.com');
    expect(_meta.partialAddressMatches).toBe(2);
  });

  test('partial matches keep their order after the exact ones', async () => {
    const { text } = await search([JOANN, NAMED, ANN], 'ann@example.com');
    expect(text.match(/ID: `c\d`/g)).toEqual([
      'ID: `c2`',
      'ID: `c1`',
      'ID: `c3`',
    ]);
  });

  test('spaces around a stored address do not hide an exact match', async () => {
    const padded = {
      ...ANN,
      emailAddresses: [{ address: ' Ann@example.com ' }],
    };
    const { text } = await search([JOANN, padded], 'ann@example.com', 1);
    expect(text).toContain('1 of the 2 found has exactly this address');
    expect(text).toContain('ID: `c2`');
    expect(text).not.toContain('ID: `c1`');
  });

  test('with no exact address, the result says none has it', async () => {
    const { text } = await search([JOANN, NAMED], 'ann@example.com');
    expect(text).toContain('**Found**: 2');
    expect(text).toContain(
      'none of the contacts checked has exactly this address'
    );
    expect(text).not.toContain('listed first');
  });

  test.each([
    ['only exact matches', [ANN], 'ann@example.com'],
    ['part of an address', [JOANN, ANN], '@example.com'],
    ['nothing found', [], 'ann@example.com'],
  ])('%s: no note about exact addresses', async (_name, contacts, query) => {
    const { text } = await search(contacts, query);
    expect(text).not.toContain('exactly this address');
  });
});

describe('search-people: which address is shown', () => {
  const GUEST = 'jo_example.com#EXT#@tenant.onmicrosoft.com';
  const find = async (person) => {
    callGraphAPI.mockResolvedValueOnce({
      value: [{ displayName: 'Jo', ...person }],
    });
    return (await run('search-people', { query: 'jo' })).text;
  };
  const scored = (...addresses) => ({
    scoredEmailAddresses: addresses.map((address) => ({ address })),
  });
  const SIGN_IN = `**Sign-in name**: ${GUEST} (no email address was given)`;

  test.each([
    ['a guest sign-in name', scored(GUEST)],
    ['one in lower case', scored(GUEST.toLowerCase())],
    ['null', scored(null)],
    ['a blank', scored('  ')],
    ['no address in the entry', { scoredEmailAddresses: [{}] }],
  ])('%s is never an email address', async (_name, person) => {
    const text = await find({ ...person, userPrincipalName: GUEST });
    expect(text).toContain(SIGN_IN);
    expect(text).not.toContain('**Email**');
  });

  test('the first usable address is shown', async () => {
    const text = await find({
      ...scored(null, GUEST, 'jo@example.com', 'jo2@example.com'),
      userPrincipalName: GUEST,
    });
    expect(text).toContain('**Email**: jo@example.com\n');
    expect(text).not.toContain('Sign-in name');
  });

  test('a guest sign-in name given only as an address keeps its label', async () => {
    const text = await find(scored(GUEST));
    expect(text).toContain(SIGN_IN);
    expect(text).not.toContain('**Email**');
  });

  test('with neither, there is no line for it', async () => {
    const text = await find(scored(null));
    expect(text).not.toMatch(/Email|Sign-in name|null/);
  });
});
