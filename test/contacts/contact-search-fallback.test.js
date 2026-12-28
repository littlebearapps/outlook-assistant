// manage-contact search (#445): when the name filter failed for any reason,
// even a 401, a 429 or an outage, the search quietly read the first 100
// contacts and reported "Found: 0" for anyone after them. It now falls back
// only when Graph refuses the filter itself, reads every page up to a limit,
// and says when it stopped there. When the filter did work, only names were
// searched, so an existing contact's email address came back "Found: 0". The
// real paging helper runs here, over a fake HTTPS transport.

jest.mock('https');
jest.mock('../../auth');

const https = require('https');
const { EventEmitter } = require('events');
const { handleSearchContacts } = require('../../contacts');
const { ensureAuthenticated } = require('../../auth');

const REFUSED = [
  400,
  'ErrorInvalidUrlQueryFilter',
  'The query filter contains one or more invalid nodes.',
];

let requests;

/**
 * An address book of `total` contacts, "Person 0001" onwards. A filtered
 * request gets `filterAnswer` (a function is called with the filter and
 * `$top`), and the page starting at `failAt` fails.
 */
function addressBook(total, { filterAnswer = REFUSED, failAt, failure } = {}) {
  const error = ([status, code, message]) => ({
    status,
    body: { error: { code, message } },
  });
  const answer = (url) => {
    const top = Number(url.searchParams.get('$top'));
    if (url.searchParams.has('$filter')) {
      const reply =
        typeof filterAnswer === 'function'
          ? filterAnswer(url.searchParams.get('$filter'), top)
          : filterAnswer;
      return Array.isArray(reply) ? error(reply) : { status: 200, body: reply };
    }
    const skip = Number(url.searchParams.get('$skip') || 0);
    if (failure && skip === failAt) return error(failure);
    const value = [];
    for (let i = skip + 1; i <= Math.min(skip + top, total); i += 1) {
      const n = String(i).padStart(4, '0');
      value.push({
        id: `c${n}`,
        displayName: `Person ${n}`,
        emailAddresses: [{ address: `p${n}@example.com` }],
      });
    }
    const body = { value };
    // On from any full page, even when nothing is left (#486).
    if (value.length === top) {
      const next = new URL(url);
      next.searchParams.set('$skip', skip + top);
      body['@odata.nextLink'] = next.toString();
    }
    return { status: 200, body };
  };

  https.request.mockImplementation((url, _options, callback) => {
    const parsed = new URL(url);
    requests.push(parsed);
    const request = new EventEmitter();
    Object.assign(request, {
      write: () => {},
      setTimeout: () => request,
      destroy: () => {},
      end: () => {
        const { status, body } = answer(parsed);
        const response = new EventEmitter();
        Object.assign(response, {
          statusCode: status,
          headers: { 'retry-after': '3600' },
          setEncoding: () => {},
        });
        process.nextTick(() => {
          callback(response);
          response.emit('data', Buffer.from(JSON.stringify(body)));
          response.emit('end');
        });
      },
    });
    return request;
  });
}

const search = async (query, extra) => {
  const result = await handleSearchContacts({ query, ...extra });
  return { ...result, text: result.content[0].text };
};
const scans = () => requests.filter((u) => !u.searchParams.has('$filter'));

beforeEach(() => {
  jest.clearAllMocks();
  requests = [];
  ensureAuthenticated.mockResolvedValue('token');
});

describe('the filter works', () => {
  test('there is no scan', async () => {
    addressBook(5, {
      filterAnswer: { value: [{ id: 'c1', displayName: 'Ann' }] },
    });
    const result = await search('Ann');
    expect(result.text).toContain('**Found**: 1');
    expect(scans()).toEqual([]);
  });
});

describe('Graph refuses the filter', () => {
  test.each([
    ['ErrorInvalidUrlQueryFilter', REFUSED],
    ['InefficientFilter', [400, 'InefficientFilter', 'Too complex.']],
    [
      'BadRequest naming the filter',
      [400, 'BadRequest', 'Invalid filter clause'],
    ],
    [
      'ErrorInvalidRestriction',
      [400, 'ErrorInvalidRestriction', 'The restriction is not valid.'],
    ],
    ['a 400 with a code we have not seen', [400, 'SomethingNew', 'No.']],
    ['a 501', [501, 'NotImplemented', 'x']],
  ])('%s: every page is read', async (_name, filterAnswer) => {
    addressBook(250, { filterAnswer });
    const result = await search('Person 0249');
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('**Found**: 1\n');
    expect(result.text).toContain('p0249@example.com');
    expect(result.text).not.toContain('stopped');
    expect(scans()).toHaveLength(3);
    expect(result._meta).toMatchObject({ count: 1, truncated: false });
  });

  test('a complete scan may say nothing matched', async () => {
    addressBook(250);
    const result = await search('nobody');
    expect(result.text).toContain('**Found**: 0\n');
    expect(result.text).not.toContain('stopped');
  });

  test('a scan that stops at its limit never says the contact is missing', async () => {
    addressBook(2300);
    const result = await search('Person 2299');
    expect(result.isError).toBeUndefined();
    expect(scans()).toHaveLength(20);
    expect(result.text).not.toMatch(/\*\*Found\*\*: 0\n/);
    expect(result.text).toContain(
      '**Found**: 0 in the first 2000 contacts by name (not all were checked)'
    );
    expect(result.text).toContain('may still be in the address book');
    expect(result.text).toContain('`skip: 2000`');
    expect(result._meta).toMatchObject({
      count: 0,
      scanned: 2000,
      truncated: true,
    });
  });

  test('matches in a scan that stopped early carry the same note', async () => {
    addressBook(2300);
    const result = await search('Person 0007');
    expect(result.text).toContain('p0007@example.com');
    expect(result.text).toContain('**Found**: 1 in the first 2000 contacts');
    expect(result.text).toContain('there may be more matches');
  });

  test('exactly the limit, with nothing after it, is a complete scan', async () => {
    addressBook(2000);
    const result = await search('nobody');
    expect(scans()).toHaveLength(20);
    expect(result._meta.scanned).toBe(2000);
    expect(result._meta.truncated).toBe(false);
    expect(result.text).toContain('**Found**: 0\n');
  });

  test('one contact past the limit: not a complete scan, in no more requests', async () => {
    addressBook(2001);
    const result = await search('Person 2001');
    expect(scans()).toHaveLength(20);
    expect(result._meta).toMatchObject({ scanned: 2000, truncated: true });
    expect(result.text).toContain('not all were checked');
  });

  test('more matches than count are counted, not hidden', async () => {
    addressBook(150);
    const result = await search('person', { count: 10 });
    expect(result.text).toContain('**Found**: 150 (showing the first 10)');
    expect(result._meta.count).toBe(10);
  });
});

const FAILURES = [
  ['401', [401, 'InvalidAuthenticationToken', 'x'], 'Authentication required'],
  ['403', [403, 'ErrorAccessDenied', 'x'], '403 ErrorAccessDenied'],
  ['429', [429, 'TooManyRequests', 'x'], '429 TooManyRequests'],
  ['500', [500, 'InternalServerError', 'x'], '500 InternalServerError'],
  ['404', [404, 'ErrorItemNotFound', 'x'], '404 ErrorItemNotFound'],
];

describe.each(FAILURES)('%s', (_name, failure, expected) => {
  test.each(['Ann', 'ann@example.com'])(
    'on the filtered request for %s is an error, with no scan',
    async (query) => {
      addressBook(5, { filterAnswer: failure });
      const result = await search(query);
      expect(result.isError).toBe(true);
      expect(result.text).toContain(expected);
      expect(result.text).toMatch(/\n\nNext step: /);
      expect(result.text).not.toContain('**Found**');
      expect(result.text).not.toContain('secret body text');
      expect(scans()).toEqual([]);
    }
  );

  test('part-way through the scan is an error, not a partial answer', async () => {
    addressBook(300, { failAt: 101, failure });
    const result = await search('Person 0250');
    expect(result.isError).toBe(true);
    expect(result.text).toContain(expected);
    expect(result.text).not.toContain('**Found**');
  });
});

test('a 400 for some other reason comes back from the scan as an error', async () => {
  const failure = [400, 'ErrorInvalidRequest', 'secret body text'];
  addressBook(5, { filterAnswer: failure, failAt: 0, failure });
  const result = await search('Ann');
  expect(result.isError).toBe(true);
  expect(result.text).toContain('400 ErrorInvalidRequest');
  expect(result.text).not.toContain('secret body text');
  expect(result.text).not.toContain('**Found**');
});

describe('searching by email address', () => {
  const filters = () =>
    requests
      .filter((u) => u.searchParams.has('$filter'))
      .map((u) => u.searchParams.get('$filter'));
  const person = (n) => ({
    id: `c${n}`,
    displayName: `Person ${n}`,
    emailAddresses: [
      { address: 'other@example.org' },
      { address: `P${n}@Example.com` },
    ],
  });

  test('a full address is looked up with the filter Graph documents', async () => {
    addressBook(250, { filterAnswer: { value: [person('0249')] } });
    const result = await search(' p0249@example.com ');
    expect(filters()).toEqual([
      "emailAddresses/any(a:a/address eq 'p0249@example.com')",
    ]);
    expect(result.text).toContain('**Found**: 1\n');
    expect(result.text).toContain('Person 0249');
    expect(scans()).toEqual([]);
  });

  // A pasted "Name <address>" matched neither the name nor the address, so an
  // existing contact came back as "Found: 0".
  test.each([
    'Person 0249 <p0249@example.com>',
    '<p0249@example.com>',
    '"Person, 0249" < p0249@example.com >',
  ])('%s is searched for by its address', async (query) => {
    addressBook(250);
    const result = await search(query);
    expect(filters()).toEqual([
      "emailAddresses/any(a:a/address eq 'p0249@example.com')",
    ]);
    expect(result.text).toContain('**Query**: "p0249@example.com"');
    expect(result.text).toContain('**Found**: 1\n');
    expect(result.text).toContain('Person 0249');
  });

  test.each([
    'Ann <a@example.com>, Bob <b@example.com>',
    'Ann <Sales>',
    '<@example.com>',
    'a <b> <a@example.com>',
  ])('%s is not one address, so it is searched as given', async (query) => {
    addressBook(1);
    const result = await search(query);
    expect(result.text).toContain(`**Query**: "${query}"`);
  });

  test('a quote in the address is escaped', async () => {
    addressBook(1, { filterAnswer: { value: [] } });
    await search("o'brien@example.com");
    expect(filters()).toEqual([
      "emailAddresses/any(a:a/address eq 'o''brien@example.com')",
    ]);
  });

  test.each([
    ['finds nothing', { value: [] }],
    ['returns contacts without that address', { value: [person('0001')] }],
    ['is refused', REFUSED],
    ['is refused with an unknown code', [400, 'RequestBroker--ParseUri', 'x']],
    ['is not implemented', [501, 'NotImplemented', 'x']],
  ])(
    'when the filter %s, the contacts are checked',
    async (_n, filterAnswer) => {
      addressBook(250, { filterAnswer });
      const result = await search('P0249@example.com');
      expect(result.isError).toBeUndefined();
      expect(result.text).toContain('**Found**: 1\n');
      expect(result.text).toContain('Person 0249');
      expect(result.text).not.toContain('Person 0001');
      expect(scans()).toHaveLength(3);
    }
  );

  test('part of an address goes straight to the contacts', async () => {
    addressBook(30, { filterAnswer: { value: [person('0001')] } });
    const result = await search('@example.com', { count: 5 });
    expect(filters()).toEqual([]);
    expect(result.text).toContain('**Found**: 30 (showing the first 5)');
  });

  test('a word no name contains is still found in an address', async () => {
    addressBook(250, { filterAnswer: { value: [] } });
    const result = await search('p0249');
    expect(result.text).toContain('p0249@example.com');
    expect(result.text).toContain('**Found**: 1\n');
  });

  test('nothing found says which contacts were checked', async () => {
    addressBook(250, { filterAnswer: { value: [] } });
    const result = await search('nobody@example.com');
    expect(result.text).toContain('**Found**: 0\n');
    expect(result.text).toContain('only the default Contacts folder');
    expect(result.text).toContain('`list-folders`');
  });

  test('past the limit it never says the address is missing', async () => {
    addressBook(2300, { filterAnswer: { value: [] } });
    const result = await search('p2299@example.com');
    expect(result.text).not.toMatch(/\*\*Found\*\*: 0\n/);
    expect(result.text).toContain('may still be in the address book');
    expect(result.text).not.toContain('refused');
  });

  test('a blank query is refused', async () => {
    const result = await search('  ');
    expect(result.isError).toBe(true);
    expect(requests).toEqual([]);
  });
});

describe('more matches than count', () => {
  const names = (n) =>
    Array.from({ length: n }, (_, i) => ({
      id: `s${i}`,
      displayName: `Smith ${i}`,
    }));

  test('says so when Graph has more', async () => {
    addressBook(5, {
      filterAnswer: (_filter, top) => ({ value: names(40).slice(0, top) }),
    });
    const result = await search('Smith', { count: 10 });
    expect(result.text).toContain(
      '**Found**: more than 10 (showing the first 10)'
    );
    expect(result.text).toContain('`count`');
    expect(result.text).not.toContain('Smith 10');
    expect(result._meta).toMatchObject({ count: 10, hasMore: true });
  });

  test.each([50, 80])(
    'count: %i has no higher count to offer',
    async (count) => {
      addressBook(5, {
        filterAnswer: (_filter, top) => ({ value: names(90).slice(0, top) }),
      });
      const { text } = await search('Smith', { count });
      expect(text).toContain('**Found**: more than 50 (showing the first 50).');
      expect(text).toContain('Use a more specific `query` to see the others.');
      expect(text).not.toContain('Raise `count`');
    }
  );

  test('a short page with a next link: there may be more (#486)', async () => {
    addressBook(5, {
      filterAnswer: {
        value: names(3),
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/contacts?x=1',
      },
    });
    const result = await search('Smith', { count: 10 });
    expect(result.text).toContain(
      '**Found**: 3, and there may be more. Raise `count` (up to 50) or use a more specific `query` to see any others.'
    );
    expect(result._meta.hasMore).toBe(true);
  });

  test('exactly count matches is not "more"', async () => {
    addressBook(5, { filterAnswer: { value: names(10) } });
    const result = await search('Smith', { count: 10 });
    expect(result.text).toContain('**Found**: 10\n');
    expect(result._meta.hasMore).toBe(false);
  });

  test('a name match says addresses were not searched', async () => {
    addressBook(5, { filterAnswer: { value: names(2) } });
    const result = await search('Smith');
    expect(result.text).toContain('matched by name only');
  });
});
