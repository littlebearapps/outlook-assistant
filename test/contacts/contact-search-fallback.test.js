// manage-contact search (#445): when the name filter failed for any reason,
// even a 401, a 429 or an outage, the search quietly read the first 100
// contacts and reported "Found: 0" for anyone after them. It now falls back
// only when Graph refuses the filter itself, reads every page up to a limit,
// and says when it stopped there. The real paging helper runs here, over a
// fake HTTPS transport.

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
 * request gets `filterAnswer`, and the page starting at `failAt` fails.
 */
function addressBook(total, { filterAnswer = REFUSED, failAt, failure } = {}) {
  const error = ([status, code, message]) => ({
    status,
    body: { error: { code, message } },
  });
  const answer = (url) => {
    if (url.searchParams.has('$filter')) {
      return Array.isArray(filterAnswer)
        ? error(filterAnswer)
        : { status: 200, body: filterAnswer };
    }
    const top = Number(url.searchParams.get('$top'));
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
    if (skip + top < total) {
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
    expect(result._meta.truncated).toBe(false);
    expect(result.text).toContain('**Found**: 0\n');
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
  [
    'a 400 that is not about the filter',
    [400, 'ErrorInvalidRequest', 'secret body text'],
    '400 ErrorInvalidRequest',
  ],
];

describe.each(FAILURES)('%s', (_name, failure, expected) => {
  test('on the filtered request is an error, with no scan', async () => {
    addressBook(5, { filterAnswer: failure });
    const result = await search('Ann');
    expect(result.isError).toBe(true);
    expect(result.text).toContain(expected);
    expect(result.text).toMatch(/\n\nNext step: /);
    expect(result.text).not.toContain('**Found**');
    expect(result.text).not.toContain('secret body text');
    expect(scans()).toEqual([]);
  });

  test('part-way through the scan is an error, not a partial answer', async () => {
    addressBook(300, { failAt: 100, failure });
    const result = await search('Person 0250');
    expect(result.isError).toBe(true);
    expect(result.text).toContain(expected);
    expect(result.text).not.toContain('**Found**');
  });
});
