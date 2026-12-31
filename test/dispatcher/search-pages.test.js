/** Uneven Graph pages through the real paginator (#566). */
jest.mock('https');

const { EventEmitter } = require('events');
const https = require('https');
const config = require('../../config');
const { tokenStorage } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { day, msg } = require('../helpers/fake-graph');

const dispatch = createRequestHandler(TOOLS);
const original = config.USE_TEST_MODE;
beforeEach(() => {
  config.USE_TEST_MODE = false;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});
afterEach(() => {
  config.USE_TEST_MODE = original;
  jest.restoreAllMocks();
});

// Each size is a page, null a failed page. Only the numbered rows are unread.
async function search(sizes, unread, folder = 'inbox', options = {}) {
  let read = 0;
  let pages = 0;
  https.request.mockImplementation((url, _options, callback) => {
    const { pathname, searchParams } = new URL(url);
    const req = new EventEmitter();
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      const body = { value: [] };
      if (
        pathname.includes('/next/') ||
        (pathname.includes(folder) && searchParams.has('$search'))
      ) {
        read = options.starts?.[pages] ?? read;
        const size = sizes[pages++];
        if (size === null) res.statusCode = 500;
        body.value = Array.from({ length: size }, () => {
          const n = ++read;
          return msg({
            id: `row${n}`,
            date: day(500 - n),
            isRead: !unread?.includes(n),
          });
        });
        if (pages < sizes.length) {
          body['@odata.nextLink'] =
            `https://graph.microsoft.com/v1.0/next/${options.links?.[pages - 1] ?? pages}`;
        }
      }
      process.nextTick(() => {
        callback(res);
        res.emit('data', Buffer.from(JSON.stringify(body)));
        res.emit('end');
      });
    };
    return req;
  });
  const result = await dispatch({
    method: 'tools/call',
    id: 1,
    params: {
      name: 'search-emails',
      arguments: {
        query: 'invoice',
        unreadOnly: Boolean(unread),
        count: options.count,
        searchAllFolders: folder !== 'inbox',
      },
    },
  });
  expect(result.isError).toBeUndefined();
  const text = result.content[0].text;
  return { text, meta: result._meta, info: result._meta.searchMetadata, pages };
}

test.each(['inbox', 'junkemail'])(
  '25 then 26 in %s keeps the 51st message',
  async (folder) => {
    const { text, pages, meta } = await search([25, 26], [51], folder);
    expect(text).toContain('row51');
    expect(pages).toBe(2);
    expect(meta.hasMore).toBe(false);
  }
);

test('a short follow-up keeps the link to the next page', async () => {
  const { text, pages } = await search([50, 25, 26, 10], [111]);
  expect(text).toContain('row111');
  expect(pages).toBe(4);
});

test('stop at 250 inside the last page, even without a link', async () => {
  const { text, pages, info, meta } = await search(
    [25, 26, 50, 50, 50, 50],
    [250, 251]
  );
  expect(text).toContain('row250');
  expect(text).not.toContain('row251');
  expect(info.narrowedCandidates).toBe(250);
  expect(meta.hasMore).toBe(true);
  expect(Date.parse(meta.nextReceivedBefore)).toBe(Date.parse(day(250)));
  expect(text).not.toMatch(/raise `count`/i);
  expect(pages).toBe(6);
});

test('a failure after short pages keeps their matches', async () => {
  const { text, info, pages } = await search([25, 26, 7, null], [51, 58]);
  expect(text).toContain('row51');
  expect(text).toContain('row58');
  expect(info.incomplete).toBe(true);
  expect(pages).toBe(4);
});

test.each([25, 50])(
  'a page of %i with enough matches needs no follow-up',
  async (size) => {
    const { pages } = await search(
      [size, 50],
      Array.from({ length: 10 }, (_, i) => i + 1)
    );
    expect(pages).toBe(1);
  }
);

test('five full pages stop exactly at the limit', async () => {
  const { pages, info, meta } = await search([50, 50, 50, 50, 50, 50], [251]);
  expect(meta.returned).toBe(0);
  expect(info.searchResultsRead).toBe(250);
  expect(pages).toBe(5);
});

test.each(['inbox', 'junkemail'])(
  'a non-empty page repeating its link in %s stops after two requests',
  async (folder) => {
    const { pages, meta, info, text } = await search(
      [5, 5, 5, 5, 5],
      null,
      folder,
      { count: 25, links: [1, 1, 1, 1], starts: [0, 5, 5, 5, 5] }
    );
    expect(meta.returned).toBe(10);
    expect(pages).toBe(2);
    expect(meta.hasMore).toBe(true);
    expect(info.partialCoverage).toBe(true);
    expect(info.narrowedCandidates).toBe(10);
    expect(text).toContain('Partial coverage');
    expect(text).not.toMatch(/raise `count`/i);
  }
);

test('a cycle through overlapping pages counts distinct messages only', async () => {
  const { pages, meta, info, text } = await search(
    [5, 5, 5, 5],
    [1, 5, 9, 13, 14],
    'inbox',
    { links: [1, 2, 1], starts: [0, 4, 8, 13] }
  );
  expect(pages).toBe(3);
  expect(meta.returned).toBe(4);
  expect(info.narrowedCandidates).toBe(13);
  expect(text.match(/ID: `row\d+`/g)).toHaveLength(4);
  expect(text).not.toContain('row14');
});

test('overlap neither fills count nor uses up the 250 distinct messages', async () => {
  const { meta, info, text, pages } = await search(
    [50, 50, 50, 50, 50, 2],
    [50, 250, 251],
    'inbox',
    { count: 2, starts: [0, 49] }
  );
  expect(pages).toBe(6);
  expect(meta.returned).toBe(2);
  expect(text).toContain('row250');
  expect(text).not.toContain('row251');
  expect(info.narrowedCandidates).toBe(250);
  expect(Date.parse(meta.nextReceivedBefore)).toBe(Date.parse(day(250)));
});

test('an overlapping last page can still finish the read', async () => {
  const { meta, info, text } = await search([5, 5], null, 'inbox', {
    starts: [0, 3],
  });
  expect(meta.returned).toBe(8);
  expect(text.match(/row4\b/g)).toHaveLength(1);
  expect(meta.hasMore).toBe(false);
  expect(info.partialCoverage).toBeUndefined();
});

test('a repeated link on an empty page keeps the earlier matches', async () => {
  const { pages, meta, info } = await search([5, 0, 5], null, 'inbox', {
    links: [1, 1],
  });
  expect(pages).toBe(2);
  expect(meta.returned).toBe(5);
  expect(meta.hasMore).toBe(true);
  expect(info.partialCoverage).toBe(true);
});

test('a repeated link with no passing row keeps the distinct coverage count', async () => {
  const { pages, meta, info, text } = await search([5, 5, 5], [], 'inbox', {
    starts: [0, 4, 4],
    links: [1, 1],
  });
  expect(pages).toBe(2);
  expect(meta.returned).toBe(0);
  expect(meta.hasMore).toBe(true);
  expect(info.searchResultsRead).toBe(9);
  expect(info.partialCoverage).toBe(true);
  expect(text).not.toMatch(/raise `count`/i);
});

test.each(['inbox', 'junkemail'])(
  'fresh links with no new messages in %s stop after ten stalled pages',
  async (folder) => {
    const { pages, meta, info, text } = await search(
      Array(12).fill(5),
      [1],
      folder,
      { starts: Array(12).fill(0) }
    );
    expect(pages).toBe(11);
    expect(meta).toMatchObject({ returned: 1, hasMore: true });
    expect(info).toMatchObject({
      narrowedCandidates: 5,
      partialCoverage: true,
    });
    expect(text).toContain('Partial coverage');
    expect(text).toMatch(/no new messages/i);
    expect(text).not.toMatch(/repeated a page link|raise `count`/i);
  }
);

test('ten empty pages with fresh links leave an empty search partial', async () => {
  const { pages, meta, info, text } = await search(
    [...Array(10).fill(0), 5],
    [1]
  );
  expect(pages).toBe(10);
  expect(meta).toMatchObject({ returned: 0, hasMore: true });
  expect(info).toMatchObject({ narrowedCandidates: 0, partialCoverage: true });
  expect(text).toMatch(/no new messages/i);
});

test('a new row resets the stop after an empty or overlapping page', async () => {
  const { pages, meta, text } = await search([5, 0, 5, 5, 1], [11], 'inbox', {
    starts: [0, 5, 5, 5, 10],
  });
  expect(pages).toBe(5);
  expect(text).toContain('row11');
  expect(meta.hasMore).toBe(false);
});

test('a new message resets the count after nine empty search pages', async () => {
  const empty = Array(9).fill(0);
  const { pages, meta, text } = await search([...empty, 1, ...empty, 1], [2]);
  expect(pages).toBe(20);
  expect(text).toContain('row2');
  expect(meta.hasMore).toBe(false);
});
