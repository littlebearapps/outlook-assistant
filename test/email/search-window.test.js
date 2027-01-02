/**
 * `query` with a date window (#339) and with no match (#371), against the fake
 * Graph that enforces what was measured live: `$search` stops at 275 rows, and
 * `received` clauses inside the quoted expression choose which rows those are.
 */
const { handleSearchEmails } = require('../../email/search');
const { callGraphAPIPaginated } = require('../../utils/graph-api');
const config = require('../../config');
const { ensureAuthenticated } = require('../../auth');
const { resolveFolderPath } = require('../../email/folder-utils');
const { makeGraph, msg, day } = require('../helpers/fake-graph');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');
jest.mock('../../email/folder-utils');

enableSharedMailbox();

// One message a day. Every body says "ledger" (never the subject or preview),
// so only `$search` finds it, and its newest 275 are days 725 to 999.
const BOX = Array.from({ length: 1000 }, (_, i) =>
  Object.assign(
    msg({
      id: `d${i}`,
      date: day(i),
      subject: `Note ${i}`,
      body: 'the ledger is attached',
      isRead: i % 50 !== 0,
    }),
    { bodyPreview: 'nothing here' }
  )
);

const graphError = (status, code) =>
  Object.assign(
    new Error(
      `API call failed with status ${status}: {"error":{"code":"${code}","message":"x"}}`
    ),
    { status, graphCode: code }
  );
const failSearch = (error) => ({
  fail: (_n, p) => (p.$search ? error : null),
});
const failWindowed = (error) => ({
  fail: (_n, p) => (/received/.test(p.$search || '') ? error : null),
});

async function run(args, opts = {}, box = BOX) {
  const graph = makeGraph(box, opts);
  callGraphAPIPaginated.mockImplementation(graph);
  const result = await handleSearchEmails({ searchAllFolders: true, ...args });
  const text = result.content[0].text;
  return {
    result,
    text,
    meta: result._meta?.searchMetadata || {},
    ids: [...text.matchAll(/ID: `?(d\d+)/g)].map((m) => m[1]),
    calls: graph.calls,
    searches: graph.calls.map((c) => c.$search).filter(Boolean),
  };
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.replaceProperty(config, 'DEFAULT_TIMEZONE', 'Australia/Melbourne');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  resolveFolderPath.mockResolvedValue('me/mailFolders/inbox/messages');
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('`query` sends its date window inside `$search` (#339)', () => {
  test('finds body matches older than `$search` pages back to', async () => {
    const { ids, meta, text, calls } = await run({
      query: 'ledger',
      receivedAfter: day(100),
      receivedBefore: day(104),
      count: 10,
    });

    expect(ids).toEqual(['d104', 'd103', 'd102', 'd101', 'd100']);
    expect(calls).toHaveLength(1);
    expect(meta.finalStrategy).toBe('combined-search');
    expect(meta.searchWindowUnreached).toBeUndefined();
    expect(meta.partialCoverage).toBeUndefined();
    expect(text).not.toContain('Partial coverage');
  });

  test.each([
    [
      { receivedBefore: '2025-07-25T09:17:05Z' },
      '"(tax invoice) AND received<=2025-07-25T09:17:07Z"',
    ],
    [
      { receivedAfter: '2025-07-25T09:17:05Z' },
      '"(tax invoice) AND received>=2025-07-25T09:17:03Z"',
    ],
    [
      { receivedAfter: '2025-07-01', receivedBefore: '2025-07-25T10:00+10:00' },
      '"(tax invoice) AND received>=2025-06-30T13:59:58Z AND received<=2025-07-25T00:00:02Z"',
    ],
    [
      { receivedBefore: '2025-07-25T09:17:05.900Z' },
      '"(tax invoice) AND received<=2025-07-25T09:17:07Z"',
    ],
  ])('%j: one quoted expression, in UTC, a little wider', async (w, sent) => {
    const { searches } = await run({
      query: 'tax invoice',
      searchAllFolders: false,
      ...w,
    });

    expect(searches).toEqual([sent]);
  });

  test('the exact window is still applied here', async () => {
    const at = (s) => `2025-07-25T09:17:${s}Z`;
    const box = ['03', '04', '05', '06', '07'].map((s, i) =>
      msg({ id: `d${i}`, date: at(s), body: 'ledger' })
    );
    const { ids } = await run(
      { query: 'ledger', receivedAfter: at('04'), receivedBefore: at('06') },
      {},
      box
    );

    expect(ids).toEqual(['d3', 'd2', 'd1']);
  });

  test.each(['say "ledger', '(ledger', 'ledger)', '(ledger OR x)', 'led\\'])(
    'a query Graph could misread beside a date clause is sent as before: %s',
    async (query) => {
      const { searches } = await run({ query, receivedBefore: day(900) });
      const plain = await run({ query });

      expect(searches[0]).not.toContain('received');
      expect(searches[0]).toBe(plain.searches[0]);
    }
  );

  test.each([
    ['no window', {}],
    ['only boolean filters', { unreadOnly: true }],
    ['a bound with a year Graph may not read', { receivedAfter: '0001-01-01' }],
    [
      'an end past the year 9999 once widened',
      { receivedBefore: '9999-12-31T23:59:59Z' },
    ],
  ])('%s: the plain `$search`', async (_name, args) => {
    const { searches, result } = await run({ query: 'ledger', ...args });

    expect(result.isError).toBeUndefined();
    expect(searches).toEqual(['"ledger"']);
  });

  test('`from` with `query` still goes out as a filter', async () => {
    const { searches } = await run({
      query: 'ledger',
      from: 'alice',
      receivedBefore: day(100),
    });

    expect(searches).toEqual([]);
  });

  test('`searchExpression` is sent as written', async () => {
    const { searches } = await run({
      searchExpression: 'ledger OR x',
      receivedBefore: day(100),
    });

    expect(searches).toEqual(['"ledger OR x"']);
  });

  test.each([['ErrorInvalidRequest'], ['SomethingNew']])(
    'a 400 %s: the plain request, once, and no failure note',
    async (code) => {
      const { ids, meta, text, searches } = await run(
        { query: 'ledger', receivedAfter: day(990), count: 50 },
        failWindowed(graphError(400, code))
      );

      expect(searches).toHaveLength(2);
      expect(searches[1]).toBe('"ledger"');
      expect(ids).toHaveLength(10);
      expect(meta.incomplete).toBeUndefined();
      expect(text).not.toContain('Partial coverage');
    }
  );

  test('a 400 on both: `$search` is not tried a third time', async () => {
    const { searches } = await run(
      { query: 'ledger', receivedAfter: day(990) },
      failSearch(graphError(400, 'ErrorInvalidRequest'))
    );

    expect(searches).toHaveLength(2);
  });

  test('a 503 is not a refusal: `$search` is not repeated', async () => {
    const { searches, meta } = await run(
      { query: 'ledger', receivedAfter: day(990) },
      failSearch(graphError(503, 'ServiceUnavailable'))
    );

    expect(searches).toHaveLength(1);
    expect(meta.incomplete).toBe(true);
  });

  test('a cancelled call sends nothing more', async () => {
    const cancelled = Object.assign(new Error('x'), { cancelled: true });
    const { calls, result } = await run(
      { query: 'ledger', receivedAfter: day(990) },
      failSearch(cancelled)
    );

    expect(calls).toHaveLength(1);
    expect(result.isError).toBe(true);
  });

  test('a boolean filter that leaves mail in the window unread says that, not "beyond paging"', async () => {
    // 701 matches in the window, 250 read, none with an attachment.
    const { text, meta } = await run({
      query: 'ledger',
      receivedBefore: day(700),
      hasAttachments: true,
      count: 5,
    });

    expect(text).not.toContain('none fell inside the date window');
    expect(text).not.toContain('beyond what `$search` paging can reach');
    expect(text).toContain('its 250 newest results in the date window');
    expect(text).toContain('older ones there were not read');
    expect(text).toContain('hasattachment:true');
    expect(meta.searchWindowUnreached).toBeUndefined();
    expect(meta.partialCoverage).toBe(true);
    expect(meta.searchResultsRead).toBe(250);
  });

  test('a Graph that ignores the clause: the window is still reported unreached', async () => {
    const newest = [...BOX].reverse();
    const inner = makeGraph(BOX);
    const link = 'https://graph.microsoft.com/v1.0/ignored';
    callGraphAPIPaginated.mockImplementation((tok, m, url, params, max) =>
      params?.$search || url === link
        ? Promise.resolve({
            value: newest.slice(0, 50),
            '@odata.nextLink': link,
          })
        : inner(tok, m, url, params, max)
    );
    const result = await handleSearchEmails({
      query: 'ledger',
      searchAllFolders: true,
      receivedBefore: day(100),
    });

    expect(result._meta.searchMetadata.searchWindowUnreached).toBe(true);
    expect(result.content[0].text).toContain(
      'beyond what `$search` paging can reach'
    );
  });
});

const LEFT_OUT = [
  'me/mailFolders/junkemail/messages',
  'me/mailFolders/deleteditems/messages',
];

describe('a `query` nothing matches costs few requests (#371)', () => {
  test.each([
    ['alone', {}],
    ['with a window', { receivedAfter: day(100), receivedBefore: day(900) }],
    ['with a boolean filter', { unreadOnly: true }],
    ['with both', { receivedAfter: day(100), hasAttachments: true }],
  ])('%s: four across all folders, two in one', async (_name, args) => {
    for (const searchAllFolders of [true, false]) {
      const { calls, meta, text, result } = await run({
        query: 'OA3142LTzzz',
        count: 10,
        searchAllFolders,
        ...args,
      });

      expect(calls).toHaveLength(searchAllFolders ? 4 : 2);
      expect(calls[0].$search).toBeDefined();
      expect(calls[1].$filter).toContain("contains(subject, 'OA3142LTzzz')");
      // The same request, dates and all, in the two folders.
      expect(calls.slice(2)).toEqual(
        searchAllFolders
          ? LEFT_OUT.map((endpoint) => ({ ...calls[0], endpoint }))
          : []
      );
      expect(result._meta.returned).toBe(0);
      expect(meta.strategiesAttempted).toEqual([
        'combined-search',
        'single-term-query',
        ...(searchAllFolders ? ['junk-and-deleted-search'] : []),
        'no-results',
      ]);
      expect(meta.candidatesScanned).toBeUndefined();
      expect(meta.partialCoverage).toBeUndefined();
      expect(text).toContain('No emails found');
      expect(text).toContain('whole words or their beginnings');
      expect(text).not.toContain('matched locally');
      expect(text).not.toContain('OUTLOOK_SEARCH_SCAN_LIMIT');
      expect(text).not.toContain('no message in this mailbox matches');
    }
  });

  test('every match read, none passing the boolean filter: two requests', async () => {
    const { calls } = await run({
      query: 'ledger',
      receivedAfter: day(951),
      unreadOnly: true,
      searchAllFolders: false,
    });

    expect(calls).toHaveLength(2);
  });

  test('all folders: says the two folders `$search` leaves out were searched as well', async () => {
    const { text } = await run({ query: 'OA3142LTzzz' });

    expect(text).toContain(
      'run across all folders, and separately in Junk Email and Deleted Items'
    );
    expect(text).not.toContain('only subjects were checked');
  });

  const scanned = ({ meta }) =>
    meta.strategiesAttempted.includes('client-side-query');

  test.each([
    ['`$search` refused', {}, failSearch(graphError(400, 'SearchWithFilter'))],
    ['`$search` down', {}, failSearch(graphError(500, 'X'))],
    [
      'the subject step failed',
      {},
      {
        fail: (_n, p) =>
          /contains\(subject/.test(p.$filter || '')
            ? graphError(500, 'X')
            : null,
      },
    ],
    ['`from` as well', { from: 'alice' }, {}],
    ['`to` as well', { to: 'me@live.com' }, {}],
    ['`subject` as well', { subject: 'note' }, {}],
  ])('the local scan still runs: %s', async (_name, args, opts) => {
    const out = await run({ query: 'OA3142LTzzz', ...args }, opts);

    expect(
      out.meta.strategiesAttempted.some((s) => s.startsWith('client-side-'))
    ).toBe(true);
  });

  test('the local scan still runs when `$search` had more to read', async () => {
    const out = await run({ query: 'ledger', hasAttachments: true });

    expect(scanned(out)).toBe(true);
  });

  test('the local scan still runs when a later `$search` page failed', async () => {
    const out = await run(
      { query: 'ledger', hasAttachments: true },
      {
        fail: (_n, _p, url) =>
          String(url).startsWith('http') ? graphError(500, 'X') : null,
      }
    );

    expect(scanned(out)).toBe(true);
  });

  test('a refused window and a late delivery past the stopping point: the scan finds it', async () => {
    // Sent on day 50, received on day 990: `$search` lists it by when it was
    // sent, after pages that end before `receivedAfter`.
    const late = Object.assign(
      msg({ id: 'd5000', date: day(990), subject: 'Late', body: 'the ledger' }),
      { sentDateTime: day(50), bodyPreview: 'the ledger' }
    );
    const box = [...BOX.slice(700, 900), late];
    const { ids } = await run(
      { query: 'ledger', receivedAfter: day(980) },
      failWindowed(graphError(400, 'ErrorInvalidRequest')),
      box
    );

    expect(ids).toEqual(['d5000']);
  });

  test('a refused window with some matches: reads on for mail delivered up to 5 days late', async () => {
    const mail = (id, n, extra = {}) =>
      Object.assign(msg({ id, date: day(n), body: 'the ledger' }), extra);
    // The first page ends a day before `receivedAfter`; the late one, sent
    // two days before it, is on the next.
    const box = [
      ...Array.from({ length: 49 }, (_, i) => mail(`d6${100 + i}`, 995)),
      mail('d6200', 989),
      mail('d6300', 994, { sentDateTime: day(988) }),
      mail('d6400', 980),
    ];
    const { ids, result, searches } = await run(
      { query: 'ledger', receivedAfter: day(990), count: 50 },
      failWindowed(graphError(400, 'ErrorInvalidRequest')),
      box
    );

    expect(ids).toHaveLength(50);
    expect(ids).toContain('d6300');
    expect(result._meta.hasMore).toBe(false);
    expect(searches).toHaveLength(2);
  });

  test('a refused window, then a plain `$search` that answers in full: no scan', async () => {
    const { calls } = await run(
      { query: 'OA3142LTzzz', receivedAfter: day(100) },
      failWindowed(graphError(400, 'ErrorInvalidRequest'))
    );

    // The two folders are asked in the form Graph took.
    expect(calls).toHaveLength(5);
    expect(calls.slice(3).map((c) => c.$search)).toEqual([
      '"OA3142LTzzz"',
      '"OA3142LTzzz"',
    ]);
  });
});

describe('Junk Email and Deleted Items, which an all-folders `$search` leaves out (#371)', () => {
  // Body matches only: `d<n>` in Junk Email, `d9<n>` in Deleted Items.
  const inFolder = (folder, id, n, extra = {}) =>
    Object.assign(
      msg({ id, date: day(n), body: 'a zebra', folder, ...extra }),
      { bodyPreview: 'nothing here' }
    );
  const HIDDEN = [
    inFolder('junkemail', 'd2010', 1010),
    inFolder('deleteditems', 'd2020', 1020, { isRead: false }),
    inFolder('junkemail', 'd2030', 1030),
  ];
  const box = [...BOX, ...HIDDEN];
  const failIn = (name, error) => ({
    fail: (_n, _p, url) => (String(url).includes(name) ? error : null),
  });

  test('matches in both: newest first, and which are where', async () => {
    const { ids, text, meta, result, calls } = await run(
      { query: 'zebra' },
      {},
      box
    );

    expect(ids).toEqual(['d2030', 'd2020', 'd2010']);
    expect(calls).toHaveLength(4);
    expect(text).toContain('Junk Email (results 1 and 3)');
    expect(text).toContain('Deleted Items (result 2)');
    expect(meta.foundIn).toEqual({ 'Junk Email': 2, 'Deleted Items': 1 });
    expect(meta.finalStrategy).toBe('junk-and-deleted-search');
    expect(meta.filterApplied).toBe(true);
    expect(meta.partialCoverage).toBeUndefined();
    expect(result._meta.hasMore).toBe(false);
  });

  test('`count` applies to the two together, and names only what is shown', async () => {
    const { ids, meta, result, text } = await run(
      { query: 'zebra', count: 1 },
      {},
      box
    );

    expect(ids).toEqual(['d2030']);
    expect(meta.foundIn).toEqual({ 'Junk Email': 1 });
    expect(text).not.toContain('Deleted Items (');
    expect(result._meta.hasMore).toBe(true);
  });

  test('the window and boolean filters apply there too', async () => {
    const dated = await run(
      { query: 'zebra', receivedBefore: day(1010) },
      {},
      box
    );
    const unread = await run({ query: 'zebra', unreadOnly: true }, {}, box);

    expect(dated.ids).toEqual(['d2010']);
    expect(unread.ids).toEqual(['d2020']);
  });

  test('a shared mailbox is searched under its own prefix', async () => {
    const { calls } = await run({
      query: 'OA3142LTzzz',
      sharedMailbox: 'team@example.com',
    });

    expect(calls.slice(2).map((c) => c.endpoint)).toEqual(
      LEFT_OUT.map((e) => e.replace(/^me/, 'users/team@example.com'))
    );
  });

  test.each([
    ['a match elsewhere', { query: 'ledger' }],
    ['a match in a subject', { query: 'ote' }],
    ['a named folder', { query: 'zebra', searchAllFolders: false }],
    ['a structured search', { query: 'zebra', from: 'alice' }],
    ['a `searchExpression`', { searchExpression: 'zebra' }],
  ])('not searched after %s', async (_name, args) => {
    const { calls } = await run(args, {}, box);

    expect(calls.filter((c) => /junk|deleted/i.test(c.endpoint))).toEqual([]);
  });

  test.each([
    [500, 'InternalServerError'],
    [400, 'SearchWithFilter'],
  ])(
    'one folder fails (%i) and the other has nothing',
    async (status, code) => {
      const { text, meta, result } = await run(
        { query: 'OA3142LTzzz' },
        failIn('junkemail', graphError(status, code))
      );

      expect(result.isError).toBeUndefined();
      expect(text).toMatch(/^Search incomplete: /);
      expect(text).toContain(`${status} ${code}`);
      expect(text).not.toContain('and separately in');
      expect(meta.incomplete).toBe(true);
      expect(meta.partialCoverage).toBe(true);
    }
  );

  test('one folder fails and the other has matches: they come back, marked partial', async () => {
    const { ids, text, meta } = await run(
      { query: 'zebra' },
      failIn('deleteditems', graphError(500, 'X')),
      box
    );

    expect(ids).toEqual(['d2030', 'd2010']);
    expect(text).toContain('**Partial coverage**');
    expect(meta.incomplete).toBe(true);
  });

  test('a mailbox without one of the folders is not an error', async () => {
    const { text, meta, result } = await run(
      { query: 'OA3142LTzzz' },
      failIn('junkemail', graphError(404, 'ErrorItemNotFound'))
    );

    expect(result.isError).toBeUndefined();
    expect(meta.incomplete).toBeUndefined();
    expect(meta.partialCoverage).toBeUndefined();
    expect(text).toContain('and separately in Deleted Items, which');
    expect(text).not.toContain('Junk Email');
  });

  test('a 401 stops the search with an error', async () => {
    const { result } = await run(
      { query: 'zebra' },
      failIn('deleteditems', graphError(401, 'InvalidAuthenticationToken')),
      box
    );

    expect(result.isError).toBe(true);
  });

  test('a 403 leaves the search incomplete and keeps matches', async () => {
    const { result, ids, text, meta } = await run(
      { query: 'zebra' },
      failIn('deleteditems', graphError(403, 'ErrorAccessDenied')),
      box
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(['d2030', 'd2010']);
    expect(meta.incomplete).toBe(true);
    expect(meta.partialCoverage).toBe(true);
    expect(text).toContain('403 ErrorAccessDenied');
    expect(text).toContain('Deleted Items could not be searched');
  });

  test('a cancelled call is reported as one', async () => {
    const { result, text } = await run(
      { query: 'zebra' },
      failIn('junkemail', Object.assign(new Error('x'), { cancelled: true })),
      box
    );

    expect(result.isError).toBe(true);
    expect(text).toContain('cancelled');
  });

  test('a folder with a match, but not read past the window: more may match', async () => {
    // With the dates refused, the read stops at the page that ends before
    // `receivedAfter`; mail delivered late could be further on.
    const junk = Array.from({ length: 120 }, (_, i) =>
      inFolder('junkemail', `d3${i}`, 800 + i)
    );
    const { ids, result } = await run(
      { query: 'zebra', receivedAfter: day(917), count: 10 },
      failWindowed(graphError(400, 'ErrorInvalidRequest')),
      [...BOX, ...junk]
    );

    expect(ids).toEqual(['d3119', 'd3118', 'd3117']);
    expect(result._meta.hasMore).toBe(true);
  });

  test('a folder read to its limit with nothing kept: partial, not "searched too"', async () => {
    const junk = Array.from({ length: 300 }, (_, i) =>
      inFolder('junkemail', `d3${i}`, i)
    );
    const { text, meta, calls } = await run(
      { query: 'zebra', hasAttachments: true },
      {},
      [...BOX, ...junk]
    );

    expect(calls).toHaveLength(4 + 4); // 250 rows, 50 a page
    expect(text).toContain('No emails found');
    expect(text).toContain('a match may still exist');
    expect(text).toContain('applied locally to the 250 messages');
    expect(text).not.toContain('raise `count`');
    expect(text).not.toContain('and separately in');
    expect(meta.partialCoverage).toBe(true);
  });
});

describe('the footer of a `query` with more to show (#339)', () => {
  const OLDER = 'set `receivedBefore: "';

  test('a plain query: an earlier `receivedBefore` works', async () => {
    const { text, ids } = await run({ query: 'ledger', count: 5 });
    expect(text).toContain(OLDER);

    const next = await run({
      query: 'ledger',
      count: 5,
      receivedBefore: day(Number(ids.at(-1).slice(1))),
    });
    expect(next.ids[0]).toBe(ids.at(-1));
  });

  test.each([
    ['a query sent without its dates', { query: '(ledger' }, {}],
    [
      'a Graph that refused the dates',
      { query: 'ledger', receivedAfter: day(10) },
      { noReceived: true },
    ],
  ])('not offered: %s', async (_name, args, opts) => {
    const box = BOX.map((m) => ({ ...m, body: 'the (ledger' }));
    const { text } = await run({ count: 5, ...args }, opts, box);

    expect(text).toContain('More emails may match');
    expect(text).not.toContain(OLDER);
  });
});
