/** What the search checked and what it left out (#568). */
jest.mock('../../utils/graph-api');

const { tokenStorage } = require('../../auth');
const { callGraphAPIPaginated } = require('../../utils/graph-api');
const { makeGraph, day, msg } = require('../helpers/fake-graph');
const { run } = require('../helpers/received-text');

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});
afterEach(() => jest.restoreAllMocks());

async function search(args, box, options = {}) {
  callGraphAPIPaginated.mockImplementation(
    makeGraph(box, { select: true, ...options })
  );
  const { text, meta, isError } = await run('search-emails', args);
  expect(isError).toBe(false);
  return {
    text,
    info: meta.searchMetadata,
    returned: meta.returned,
    next: meta.nextReceivedBefore,
  };
}

const recent = Array.from({ length: 250 }, (_, i) =>
  msg({ body: 'invoice', date: day(100 + i) })
);
const old = (extra) =>
  msg({ date: day(1), isRead: false, att: true, ...extra });
const preview = old({ body: 'invoice' });
const subject = old({ subject: 'invoice' });
const hidden = (folder) => ({
  ...old({ folder, body: 'invoice' }),
  bodyPreview: 'short',
});

test.each([
  ['(zebra)', {}, day(50)],
  ['invoice', { noReceived: true }, day(199)],
])(
  'a subject page cannot skip unread bodies for %s',
  async (query, options, before) => {
    const box = [
      ...recent.map((m) => ({ ...m, body: query })),
      { ...hidden(), body: query, receivedDateTime: day(40) },
      ...[30, 20, 10].map((n) => old({ subject: query, date: day(n) })),
    ];
    const { text, info, next, returned } = await search(
      { query, receivedBefore: before, unreadOnly: true, count: 2 },
      box,
      options
    );
    expect(info.finalStrategy).toBe('single-term-query');
    expect(info.searchResultsRead).toBe(250);
    expect(returned).toBe(2);
    expect(next).toBeUndefined();
    expect(text).not.toContain('receivedBefore: "');
    expect(text).not.toContain('narrow the date range');
    expect(text).not.toMatch(/older messages matching|older ones there/i);
    expect(text).toContain('searchExpression');
    expect(text).toContain('received<=');
  }
);

test('a missing body match can be newer than the preview found locally', async () => {
  const { text, info } = await search(
    { query: 'invoice', receivedBefore: day(50) },
    [...recent, { ...hidden(), receivedDateTime: day(40) }, preview],
    { noReceived: true }
  );
  expect(info.finalStrategy).toBe('client-side-query');
  expect(text).toMatch(/messages matching only in the body may be missing/i);
  expect(text).not.toMatch(/older messages matching/i);
});

test('reading past receivedAfter leaves a safe date for the remaining subjects', async () => {
  const args = { query: '(voice)', receivedAfter: day(500), count: 50 };
  const bodies = Array.from({ length: 60 }, (_, i) =>
    msg({ date: day(159 - i), body: 'voice' })
  );
  const subjects = Array.from({ length: 62 }, (_, i) =>
    msg({ id: `hit${i}`, date: day(1000 + i), subject: '(voice)' })
  );
  const box = [...bodies, ...subjects];
  const options = { search: () => bodies };
  const first = await search(args, box, options);
  expect(first.returned).toBe(50);
  expect(Date.parse(first.next)).toBe(Date.parse(day(1012)));
  const rest = await search(
    { ...args, receivedBefore: first.next },
    box,
    options
  );
  const ids = [...rest.text.matchAll(/ID: `?(hit\d+)/g)].map((m) => m[1]);
  expect(ids).toEqual(
    expect.arrayContaining(subjects.slice(0, 12).map((m) => m.id))
  );
});

test('a complete body search still permits paging through subject matches', async () => {
  const box = [30, 20, 10].map((n) =>
    old({ subject: '(invoice)', date: day(n) })
  );
  const { info, next } = await search(
    { query: '(invoice)', receivedBefore: day(50), count: 2 },
    box,
    { search: () => [] }
  );
  expect(info.finalStrategy).toBe('single-term-query');
  expect(Date.parse(next)).toBe(Date.parse(day(20)));
});

test.each(['inbox', 'junkemail'])(
  'a capped body read in %s without dates points to the expression',
  async (folder) => {
    const location = folder === 'inbox' ? undefined : folder;
    const box = [
      ...recent.map((m) => ({ ...m, folder: location })),
      old({
        folder: location,
        subject: 'invoice',
        date: day(location ? 10 : 200),
      }),
    ];
    const { text, info, next, returned } = await search(
      {
        query: 'invoice',
        receivedBefore: day(300),
        unreadOnly: true,
        searchAllFolders: true,
      },
      box,
      { noReceived: true }
    );
    expect(returned).toBe(1);
    expect(info.partialCoverage).toBe(true);
    expect(next).toBeUndefined();
    expect(text).toContain('searchExpression');
    expect(text).toContain('received<=');
    if (location) expect(text).toContain('name the `folder`');
    expect(text).not.toContain('set `receivedAfter` or `receivedBefore`');
  }
);

test.each([
  ['refused dates', 'invoice', { noReceived: true }],
  ['a quote', 'invoice"', { search: () => [...recent].reverse() }],
])(
  '%s: the words alone reach part of the window',
  async (_case, query, options) => {
    const { text, info, next } = await search(
      { query, receivedBefore: day(199), unreadOnly: true },
      recent,
      options
    );
    expect(info.searchResultsRead).toBe(250);
    expect(info.partialCoverage).toBe(true);
    expect(info.searchWindowUnreached).toBeUndefined();
    expect(text).toContain('100 of the 250');
    expect(text).toContain('date window');
    expect(text).not.toContain('250 newest results in the date window');
    expect(text).not.toContain('beyond what `$search` paging can reach');
    expect(text).not.toContain('set `receivedBefore:');
    expect(next).toBeUndefined();
  }
);

test('a tenant that ignores the dates can still miss the whole window', async () => {
  const { text, info, next } = await search(
    { query: 'invoice', receivedBefore: day(10) },
    [...recent, preview],
    { search: () => [...recent].reverse() }
  );
  expect(info.searchWindowUnreached).toBe(true);
  expect(text).toContain('beyond what `$search` paging can reach');
  expect(next).toBeUndefined();
});

test('the widened date clause can include a row outside the exact dates', async () => {
  const { text, info, next } = await search(
    {
      query: 'invoice',
      receivedBefore: '2015-12-15T23:59:59Z',
      unreadOnly: true,
    },
    [...recent, preview]
  );
  expect(info.searchWindowUnreached).toBeUndefined();
  expect(text).toContain('249 of the 250');
  expect(Date.parse(next)).toBe(Date.parse(day(100)));
  expect(text).toContain(`receivedBefore: "${next}"`);
});

test('two spellings can supply a paging date even when $search missed the window', async () => {
  // Both local scans stopped at day 2. Graph ignored the date in $search.
  const inside = Array.from({ length: 501 }, (_, i) =>
    msg({ date: day(i + 1) })
  );
  const outside = recent.map((m, i) => ({
    ...m,
    receivedDateTime: day(900 - i),
  }));
  const { text, info, next } = await search(
    { query: '&lt;invoice', receivedBefore: day(600), unreadOnly: true },
    [...outside, ...inside],
    { search: () => outside }
  );
  expect(info.searchWindowUnreached).toBe(true);
  expect(Date.parse(next)).toBe(Date.parse(day(2)));
  const note = text.split('\n').find((line) => line.includes('beyond what'));
  expect(note).toContain(`receivedBefore: "${next}"`);
});

test.each([
  { receivedAfter: '0001-01-01' },
  { receivedBefore: '9999-12-31T23:59:59Z' },
])('a placeholder date still allows paging back: %j', async (dates) => {
  const args = { query: 'invoice', unreadOnly: true, ...dates };
  const box = [...recent, subject, hidden()];
  const { text, info, next } = await search(args, box);
  expect(info.finalStrategy).toBe('single-term-query');
  expect(text).toContain('set `receivedBefore: "2015-04-11T00:00:00Z"`');
  expect(Date.parse(next)).toBe(Date.parse(day(100)));
  expect(info.searchWindowUnreached).toBeUndefined();
  expect(info.searchResultsRead).toBe(250);
  const page = await search({ ...args, receivedBefore: next }, box);
  expect(page.returned).toBe(2);
});

describe.each([
  [{ unreadOnly: true }],
  [{ hasAttachments: true }],
  [{ receivedBefore: day(10) }],
  [{ receivedBefore: day(10), unreadOnly: true }],
  [{ receivedBefore: day(400), unreadOnly: true, hasAttachments: true }],
])('after 250 misses with %j', (filters) => {
  const outside = filters.receivedBefore === day(10);
  async function check(strategy, hits, extra = {}) {
    const { text, info, returned } = await search(
      { query: 'invoice', searchAllFolders: true, ...filters },
      [...recent, old({ subject: 'unrelated' }), ...hits],
      { noReceived: outside, ...extra }
    );
    expect(info.finalStrategy).toBe(strategy);
    expect(returned).toBe(hits.length);
    expect(info.partialCoverage).toBe(true);
    expect(info.searchResultsRead).toBe(250);
    expect(info.searchWindowUnreached).toBe(outside || undefined);
    expect(text.includes('date window')).toBe(Boolean(filters.receivedBefore));
    expect(text).not.toContain('undefined');
    for (const key of ['unreadOnly', 'hasAttachments']) {
      if (filters[key]) {
        expect(text.split('newest results')[1]).toContain(`\`${key}\``);
      }
    }
    return text;
  }

  test('the subject step reads subjects, even alongside a folder hit', async () => {
    const text = await check('single-term-query', [
      subject,
      hidden('junkemail'),
    ]);
    expect(text).toContain('against the subject, newest first');
    expect(text).not.toContain('subject, preview and sender');
  });

  test('the local scan can find a preview', async () => {
    const text = await check('client-side-query', [preview]);
    expect(text).toContain('subject, preview and sender');
    expect(text).not.toContain('The subject step');
  });

  test('a preview and a folder hit keep the local scan note', async () => {
    const text = await check('client-side-query', [
      preview,
      hidden('deleteditems'),
    ]);
    expect(text).toContain('subject, preview and sender');
    expect(text).toContain('Deleted Items');
  });

  test('the date or boolean step checks the same three fields', async () => {
    // Refuse the large scan, leaving the smaller filtered read.
    const text = await check('boolean-filters-only', [preview], {
      fail: (_n, p) =>
        p.$top === 51 && Object.assign(new Error('refused'), { status: 400 }),
    });
    expect(text).toContain('subject, preview and sender');
    expect(text).not.toContain('The subject step');
  });

  test('an empty search still describes the local scan', async () => {
    const text = await check('no-results', []);
    expect(text).toContain('subject, preview and sender');
    expect(text).not.toContain('or passed the other filters');
  });

  test('the separate folder searches can find body matches', async () => {
    const text = await check('junk-and-deleted-search', [
      hidden('junkemail'),
      hidden('deleteditems'),
    ]);
    expect(text).toContain('subject, body and sender');
    expect(text).not.toContain('The subject step');
  });
});

test('a capped folder search without dates gives no date window note', async () => {
  const { text } = await search(
    { query: 'invoice', unreadOnly: true, searchAllFolders: true },
    [
      ...recent.map((m) => ({ ...m, folder: 'junkemail' })),
      { ...subject, folder: 'junkemail' },
    ]
  );
  expect(text).toContain('separate searches');
  expect(text).not.toContain('date window');
});

test('a structured search with no dates names only its actual filters', async () => {
  const { text } = await search({ query: 'invoice', from: 'alice' }, [preview]);
  expect(text).toContain('subject, preview and sender');
  expect(text).not.toContain('dates applied');
  expect(text).not.toContain('`to`');
});

const terms = { from: 'bob', to: 'eve', subject: 'absent', query: '<zebra>' };
const limits = {
  receivedAfter: day(0),
  receivedBefore: day(2),
  hasAttachments: true,
  unreadOnly: true,
};

test('a bounded local scan that finds nothing names the fields it read', async () => {
  const box = Array.from({ length: 501 }, (_, i) =>
    msg({ date: day(i), body: 'invoice' })
  );
  const { text, info } = await search(
    { query: 'invoice', unreadOnly: true },
    box
  );
  expect(info.truncated).toBe(true);
  expect(text).toContain('subject, preview and sender');
});

test.each([
  ['raw-kql', 'invoice', 1],
  ['raw-kql', 'invoice', 0],
  ['raw-kql-error', 'invoice AND (', 0],
  ['raw-kql-translated', 'from:alice', 1],
  ['raw-kql-translated', 'from:alice', 0],
])('%s with %s and %i matches', async (strategy, searchExpression, matches) => {
  const translated = strategy === 'raw-kql-translated';
  const { text, info, returned } = await search(
    { searchExpression, ...terms, ...limits },
    matches ? [preview] : [],
    {
      fail: () =>
        strategy === 'raw-kql-error' &&
        new Error(
          'API call failed with status 400: {"error":{"code":"BadRequest","message":"Syntax error in <zebra>"}}'
        ),
    }
  );
  expect(info.finalStrategy).toBe(strategy);
  expect(returned).toBe(matches);
  const dropped = Object.keys(translated ? terms : { ...terms, ...limits });
  expect(info.droppedFilters).toEqual(dropped);
  const note = text.split('\n').find((line) => line.includes('not applied'));
  for (const key of dropped) expect(note).toContain(`\`${key}\``);
  expect(note).toContain('leave out `searchExpression`');
  expect(note).toContain('in `searchExpression`');
  if (strategy === 'raw-kql-error') {
    expect(text).toContain('nothing was searched');
    expect(text).toContain('&lt;zebra>');
  }
  expect(text).not.toContain('<zebra>');
  if (translated) {
    for (const key of Object.keys(limits)) expect(note).not.toContain(key);
    expect(text).not.toContain('takes no date');
    expect(text).not.toContain('whole words');
    expect(text).toContain('translated into filters');
  } else {
    expect(note).toContain('received>=');
    expect(note).toContain('received<=');
  }
  if (!returned) {
    expect(text.split('\n')[0]).toContain('(filters: searchExpression');
    expect(text).not.toContain('for `query`');
    expect(text).not.toContain('try a shorter');
    if (translated) {
      expect(text).toContain('All 5 filters must match the same message');
    } else {
      expect(text.split('\n')[0]).toContain('(filters: searchExpression)');
      expect(text).not.toContain('must match the same message');
    }
  }
});

test.each([0, 1])(
  'only ignored text terms in Sent Items, %i matches',
  async (matches) => {
    const { text, info } = await search(
      {
        folder: 'sentitems',
        searchExpression: 'invoice',
        from: 'bob',
        query: 'zebra',
      },
      matches ? [preview] : []
    );
    expect(info.droppedFilters).toEqual(['from', 'query']);
    expect(text).toContain('`from` and `query` were not applied');
    expect(text).not.toContain('message in Sent Items was sent');
    expect(text).not.toContain('received>=');
    expect(text).not.toContain('must match the same message');
  }
);

test('boolean advice gives the expression terms for the active filters', async () => {
  const { text } = await search(
    { searchExpression: 'invoice', hasAttachments: true, unreadOnly: true },
    [preview]
  );
  expect(text).toContain('isread:false');
  expect(text).toContain('hasattachment:true');
  expect(text).not.toContain('received>=');
});
