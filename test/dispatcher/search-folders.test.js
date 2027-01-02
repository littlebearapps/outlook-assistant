/** All-folders $search omits two folders that a subject filter includes (#566, #607). */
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

const mail = (n, folder, extra = {}) => ({
  ...msg({ id: `d${n}`, date: day(n), body: 'zebra', folder, isRead: false }),
  bodyPreview: 'short preview',
  ...extra,
});
const busy = Array.from({ length: 260 }, (_, i) =>
  mail(300 + i, undefined, { isRead: true })
);
const offer = mail(5, 'junkemail', { subject: 'zebra offer' });
const junk = mail(3, 'junkemail');
const deleted = mail(7, 'deleteditems');
const folders = [
  'me/mailFolders/junkemail/messages',
  'me/mailFolders/deleteditems/messages',
];
const failure = (status) =>
  Object.assign(new Error('private detail'), { status });

async function search(box, args = {}, opts = {}) {
  const fake = makeGraph(box, { select: true, ...opts });
  callGraphAPIPaginated.mockImplementation(fake);
  const { text, meta, isError } = await run('search-emails', {
    query: 'zebra',
    searchAllFolders: true,
    ...args,
  });
  expect(isError).toBe(false);
  return {
    text,
    meta,
    info: meta.searchMetadata,
    ids: [...text.matchAll(/ID: `?(d\d+)/g)].map((m) => m[1]),
    paths: fake.calls
      .map((c) => c.endpoint)
      .filter((p) => /junk|deleted/.test(p)),
  };
}

test('a subject hit also found by body search appears once, in date order', async () => {
  const { ids, info, paths, text } = await search([offer, junk, deleted]);
  expect(ids).toEqual(['d7', 'd5', 'd3']);
  expect(paths).toEqual(folders);
  expect(info.foundIn).toEqual({ 'Deleted Items': 1, 'Junk Email': 2 });
  expect(text).toContain('Junk Email (results 2 and 3)');
  expect(info.candidatesScanned).toBeUndefined();
  expect(info.partialCoverage).toBeUndefined();
});

test('count applies after merging, with gaps for rows of unknown location', async () => {
  const subject = mail(6, undefined, { subject: 'zebra' });
  const { ids, meta, info, text } = await search(
    [...busy, subject, offer, junk, deleted],
    { count: 3, unreadOnly: true }
  );
  expect(ids).toEqual(['d7', 'd6', 'd5']);
  expect(meta.hasMore).toBe(true);
  expect(meta.totalAvailable).toBeNull();
  expect(info.foundIn).toEqual({ 'Deleted Items': 1, 'Junk Email': 1 });
  expect(text).toContain('Deleted Items (result 1)');
  expect(text).toContain('Junk Email (result 3)');
  expect(text).not.toContain('undefined');
  expect(text).toContain(
    'Other results may also be in Junk Email or Deleted Items'
  );
});

test('250 read messages do not hide an unread body in Junk Email', async () => {
  const { ids, info, text, paths } = await search([...busy, junk], {
    unreadOnly: true,
  });
  expect(ids).toEqual(['d3']);
  expect(paths).toEqual(folders);
  expect(info.searchResultsRead).toBe(250);
  expect(info.searchWindowUnreached).toBeUndefined();
  expect(info.partialCoverage).toBe(true);
  expect(info.strategiesAttempted).toContain('client-side-query');
  expect(info.finalStrategy).toBe('junk-and-deleted-search');
  expect(text).not.toContain('Anything listed here');
  expect(text).not.toContain('fell inside the date window');
  expect(text).not.toMatch(/raise `count`/i);
});

test('a folder hit leaves the scan and date step free to find older mail', async () => {
  const local = mail(2, undefined, { bodyPreview: 'zebra' });
  const { ids, paths, info, text } = await search(
    [...busy, ...busy.map((m) => ({ ...m, id: `${m.id}b` })), local, junk],
    { unreadOnly: true }
  );
  expect(ids).toEqual(['d3', 'd2']);
  expect(paths).toEqual(folders);
  expect(info.strategiesAttempted).toContain('boolean-filters-only');
  expect(info.truncated).toBe(true);
  expect(text).toContain('500 most recent');
  expect(info.foundIn).toEqual({ 'Junk Email': 1 });
});

test('a failed second page still allows both the scan and the folder searches', async () => {
  const local = mail(2, undefined, { bodyPreview: 'zebra' });
  const { ids, info, paths } = await search(
    [...busy, local, deleted],
    { unreadOnly: true },
    { fail: (_n, _p, path) => path.startsWith('http') && failure(500) }
  );
  expect(ids).toEqual(['d7', 'd2']);
  expect(paths).toEqual(folders);
  expect(info.incomplete).toBe(true);
});

test('a folder failure keeps the subject match and the other folder’s hits', async () => {
  const { ids, info, text } = await search(
    [offer, deleted],
    {},
    {
      fail: (_n, _p, path) => path.includes('junkemail') && failure(400),
    }
  );
  expect(ids).toEqual(['d7', 'd5']);
  expect(info.incomplete).toBe(true);
  expect(info.foundIn).toEqual({ 'Deleted Items': 1 });
  expect(text).not.toContain('private detail');
});

const deny = (folder) => ({
  fail: (_n, _p, path) => path.includes(folder) && failure(403),
});

test('a Junk Email 403 keeps subject matches and Deleted Items hits', async () => {
  const { ids, info, text } = await search(
    [offer, deleted],
    {},
    deny('junkemail')
  );
  expect(ids).toEqual(['d7', 'd5']);
  expect(info).toMatchObject({ incomplete: true, partialCoverage: true });
  expect(text).toContain('403 Forbidden');
  expect(text).toContain('Junk Email');
  expect(text).not.toContain('private detail');
});

test('a Deleted Items 403 still lets the scan find a preview', async () => {
  const local = mail(2, undefined, { bodyPreview: 'zebra' });
  const { ids, info, text } = await search(
    [...busy, junk, local],
    { unreadOnly: true },
    deny('deleteditems')
  );
  expect(ids).toEqual(['d3', 'd2']);
  expect(info.finalStrategy).toBe('client-side-query');
  expect(info.incomplete).toBe(true);
  expect(text).toContain('403 Forbidden');
});

test('a folder 403 with no matches names the folder and advises checking access', async () => {
  const { text, meta, info } = await search([], {}, deny('junkemail'));
  expect(meta.returned).toBe(0);
  expect(info).toMatchObject({ incomplete: true, partialCoverage: true });
  expect(text).toMatch(/^Search incomplete: .*403 Forbidden/);
  expect(text).toMatch(/Junk Email could not be searched/i);
  expect(text).toMatch(/check folder access/i);
  expect(text).not.toMatch(/all folders were searched|run the search again/i);
});

test('a folder denial keeps the other folder’s throttle and wait', async () => {
  const { text } = await search(
    [],
    {},
    {
      fail: (_n, _p, path) => {
        if (path.includes('junkemail')) {
          return Object.assign(failure(403), {
            graphCode: 'ErrorAccessDenied',
          });
        }
        if (path.includes('deleteditems')) {
          return Object.assign(failure(429), { retryAfter: 120 });
        }
      },
    }
  );
  expect(text).toContain('403 ErrorAccessDenied');
  expect(text).toContain('429 TooManyRequests');
  expect(text).toContain('120 seconds');
  expect(text).toContain(
    'Junk Email could not be searched in full. Check folder access in Outlook'
  );
  expect(text).toContain(
    'Deleted Items could not be searched in full. Microsoft Graph asked to wait 120 seconds'
  );
  expect(text).toContain('then run the search again');
  expect(text).not.toContain('private detail');
});

test('a 500 alongside a 403 gives separate advice for both folders', async () => {
  const { text, info, ids } = await search(
    [offer],
    {},
    {
      fail: (_n, _p, path) => {
        if (path.includes('junkemail')) return failure(500);
        if (path.includes('deleteditems')) return failure(403);
      },
    }
  );
  expect(ids).toEqual(['d5']);
  expect(info.incomplete).toBe(true);
  expect(text).toContain('403 Forbidden');
  expect(text).toContain('500 InternalServerError');
  expect(text).toContain(
    'Deleted Items could not be searched in full. Check folder access in Outlook'
  );
  expect(text).toContain(
    'Junk Email could not be searched in full. Run the search again'
  );
  expect(text).not.toContain('private detail');
});

test('a 403 on a later folder page keeps the first page', async () => {
  const box = busy.map((m) => ({ ...m, folder: 'junkemail' }));
  const { ids, info, text } = await search(
    [mail(600, 'junkemail'), ...box],
    { unreadOnly: true },
    deny('https:')
  );
  expect(ids).toEqual(['d600']);
  expect(info.incomplete).toBe(true);
  expect(text).toContain('403 Forbidden');
  expect(text).toContain('Junk Email');
});

test.each([
  ['junkemail', failure(401), /sign in/i],
  ['deleteditems', { cancelled: true }, /cancelled/i],
  ['me/messages', failure(403), /403 Forbidden/],
])('%s still stops the search on %j', async (path, error, expected) => {
  callGraphAPIPaginated.mockImplementation(
    makeGraph([offer], { fail: (_n, _p, p) => p.includes(path) && error })
  );
  const { text, isError } = await run('search-emails', {
    query: 'zebra',
    searchAllFolders: true,
  });
  expect(isError).toBe(true);
  expect(text).toMatch(expected);
  expect(text).toContain('Next step:');
});

test('no claim of full scope when a folder failed and the main read was capped', async () => {
  const { text, info } = await search(
    busy,
    { unreadOnly: true },
    {
      fail: (_n, _p, path) => path.includes('junkemail') && failure(500),
    }
  );
  expect(text).not.toContain('All folders were searched');
  expect(info.incomplete).toBe(true);
});

test.each([400, 500])(
  'no extra folders when $search itself failed (%i)',
  async (status) => {
    const { paths } = await search(
      [offer],
      {},
      {
        fail: (_n, p) => p.$search && failure(status),
      }
    );
    expect(paths).toEqual([]);
  }
);

test('a subject match cannot hide a cap in the separate body search', async () => {
  const { ids, info, text, meta } = await search(
    [offer, ...busy.map((m) => ({ ...m, folder: 'junkemail' }))],
    { unreadOnly: true }
  );
  expect(ids).toEqual(['d5']);
  expect(info.foundIn).toBeUndefined();
  expect(info.partialCoverage).toBe(true);
  expect(text).toContain('Partial coverage');
  expect(text).toContain('Junk Email and Deleted Items');
  expect(text).not.toContain('these were filtered locally');
  expect(Date.parse(meta.nextReceivedBefore)).toBe(Date.parse(day(310)));
});

test('a window cut short still finds a late delivery and a body in Junk Email', async () => {
  const late = mail(700, undefined, {
    sentDateTime: day(1),
    bodyPreview: 'zebra',
  });
  const { ids, paths, info } = await search(
    [...busy, late, mail(650, 'junkemail')],
    { receivedAfter: day(600) },
    { noReceived: true }
  );
  expect(ids).toEqual(['d700', 'd650']);
  expect(paths).toEqual(folders);
  expect(info.finalStrategy).toBe('client-side-query');
});

test('a partial read with a hit never triggers the extra searches', async () => {
  const { ids, paths, info } = await search(
    [mail(600), ...busy, junk],
    { unreadOnly: true },
    {
      failPage: (_n, p) =>
        p.$search && { page: 1, size: 25, error: failure(500) },
    }
  );
  expect(ids).toEqual(['d600']);
  expect(info.incomplete).toBe(true);
  expect(paths).toEqual([]);
});

test.each([403, 503])(
  'no date for older mail while Junk Email answered %i: a body match there can be newer',
  async (status) => {
    const subject = { subject: 'zebra' };
    const box = [
      mail(31, 'junkemail', subject),
      mail(26, 'junkemail'),
      mail(21, 'junkemail', subject),
      mail(11, 'junkemail', subject),
    ];
    const { ids, meta } = await search(
      box,
      { count: 2 },
      {
        fail: (_n, _p, endpoint) =>
          /junkemail/i.test(endpoint) ? failure(status) : null,
      }
    );
    expect(ids).toEqual(['d31', 'd21']);
    expect(meta.hasMore).toBe(true);
    expect(meta.nextReceivedBefore).toBeUndefined();
  }
);
