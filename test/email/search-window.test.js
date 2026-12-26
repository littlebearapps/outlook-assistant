/**
 * `query` with a date window (#339) and with no match (#371), against the fake
 * Graph that enforces what was measured live: `$search` stops at 275 rows, and
 * `received` clauses inside the quoted expression choose which rows those are.
 */
const { handleSearchEmails } = require('../../email/search');
const { callGraphAPIPaginated } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { resolveFolderPath } = require('../../email/folder-utils');
const { makeGraph, msg, day } = require('../helpers/fake-graph');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');
jest.mock('../../email/folder-utils');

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
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  resolveFolderPath.mockResolvedValue('me/mailFolders/inbox/messages');
});
afterEach(() => {
  console.error.mockRestore();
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
      '"(tax invoice) AND received>=2025-06-30T23:59:58Z AND received<=2025-07-25T00:00:02Z"',
    ],
    [
      { receivedBefore: '2025-07-25T09:17:05.900Z' },
      '"(tax invoice) AND received<=2025-07-25T09:17:07Z"',
    ],
  ])('%j: one quoted expression, in UTC, a little wider', async (w, sent) => {
    const { searches } = await run({ query: 'tax invoice', ...w });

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

describe('a `query` nothing matches costs two requests (#371)', () => {
  test.each([
    ['alone', {}],
    ['with a window', { receivedAfter: day(100), receivedBefore: day(900) }],
    ['with a boolean filter', { unreadOnly: true }],
    ['with both', { receivedAfter: day(100), hasAttachments: true }],
    ['in one folder', { searchAllFolders: false }],
  ])('%s', async (_name, args) => {
    const { calls, meta, text, result } = await run({
      query: 'OA3142LTzzz',
      count: 10,
      ...args,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].$search).toBeDefined();
    expect(calls[1].$filter).toContain("contains(subject, 'OA3142LTzzz')");
    expect(result._meta.returned).toBe(0);
    expect(meta.strategiesAttempted).toEqual([
      'combined-search',
      'single-term-query',
      'no-results',
    ]);
    expect(meta.candidatesScanned).toBeUndefined();
    expect(text).toContain('No emails found');
    expect(text).toContain('whole words or their beginnings');
    expect(text).not.toContain('matched locally');
    expect(text).not.toContain('OUTLOOK_SEARCH_SCAN_LIMIT');
    expect(text).not.toContain('no message in this mailbox matches');
  });

  test('every match read, none passing the boolean filter: two requests', async () => {
    const { calls } = await run({
      query: 'ledger',
      receivedAfter: day(951),
      unreadOnly: true,
    });

    expect(calls).toHaveLength(2);
  });

  test('all folders: names the two `$search` leaves out, in text and metadata', async () => {
    const { text, meta } = await run({ query: 'OA3142LTzzz' });

    expect(text).toContain('Deleted Items and Junk Email');
    expect(meta.partialCoverage).toBe(true);
  });

  test('one folder: nothing is said about other folders being left out', async () => {
    const { text, meta } = await run({
      query: 'OA3142LTzzz',
      searchAllFolders: false,
    });

    expect(text).not.toContain('leaves out');
    expect(text).toContain('searchAllFolders: true');
    expect(meta.partialCoverage).toBeUndefined();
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

  test('a refused window, then a plain `$search` that answers in full: no scan', async () => {
    const { calls } = await run(
      { query: 'OA3142LTzzz', receivedAfter: day(100) },
      failWindowed(graphError(400, 'ErrorInvalidRequest'))
    );

    expect(calls).toHaveLength(3);
  });
});
