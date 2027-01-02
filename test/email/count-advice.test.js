/**
 * #368: the "more emails" footer must not tell the caller to raise `count`
 * where that can't help: when the read cap stopped a locally filtered search,
 * or when `count` is already at its maximum of 50. It says to narrow the
 * search instead.
 */
const { TOOLS } = require('../../tools');
const { handleSearchEmails } = require('../../email/search');
const { callGraphAPIPaginated } = require('../../utils/graph-api');
const config = require('../../config');
const { ensureAuthenticated } = require('../../auth');
const { resolveFolderPath } = require('../../email/folder-utils');
const { makeGraph, msg, day } = require('../helpers/fake-graph');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');
jest.mock('../../email/folder-utils');

const searchEmails = TOOLS.find((t) => t.name === 'search-emails').handler;

// 400 messages from one sender; only one has "receipt" in its subject.
const BOX = Array.from({ length: 400 }, (_, i) =>
  msg({
    id: `p${i}`,
    date: day(i),
    subject: i === 390 ? 'Your receipt' : `Update ${i}`,
    from: 'no_reply@apple.com',
    fromName: 'Apple',
  })
);

const RAISE = /raise `count`/i;
const NARROW = 'narrow the search';

let graph;
beforeEach(() => {
  jest.resetAllMocks();
  jest.replaceProperty(config, 'DEFAULT_TIMEZONE', 'Australia/Melbourne');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  resolveFolderPath.mockResolvedValue('me/mailFolders/inbox/messages');
  graph = makeGraph(BOX, { select: true });
  callGraphAPIPaginated.mockImplementation(graph);
});
afterEach(() => {
  jest.restoreAllMocks();
});

const footer = (text) =>
  (/\n---\n(_(?:More emails|There may be more emails)[^\n]*_)/.exec(text) ||
    [])[1];

describe('the read cap stopped the search', () => {
  test.each([10, 50])(
    'query + from at count %i: no advice to raise count',
    async (count) => {
      const result = await handleSearchEmails({
        query: 'receipt',
        from: 'apple.com',
        searchAllFolders: true,
        count,
      });
      const text = result.content[0].text;

      expect(result._meta.hasMore).toBe(true);
      expect(text).toContain('A filtered search reads at most 250 messages');
      expect(text).not.toMatch(RAISE);
      expect(footer(text)).toContain(NARROW);
    }
  );
});

describe('nothing found within the read cap', () => {
  test('the no-results note gives no advice to raise count', async () => {
    // 400 invoices, all newer than the window, and a Graph that refuses the
    // window inside `$search` (#339): the read stops at
    // its 250 cap without reaching it, whatever `count` is. 600 older notes
    // fill the window past the local scan's 500, so it isn't settled there.
    const box = [
      ...Array.from({ length: 400 }, (_, i) =>
        msg({ id: `v${i}`, date: day(2000 + i), subject: `Invoice ${i}` })
      ),
      ...Array.from({ length: 600 }, (_, i) =>
        msg({ id: `n${i}`, date: day(1000 + i), subject: `Note ${i}` })
      ),
    ];
    graph = makeGraph(box, {
      select: true,
      searchCap: 400,
      noReceived: true,
    });
    callGraphAPIPaginated.mockImplementation(graph);

    const result = await handleSearchEmails({
      query: 'invoice',
      receivedBefore: '2020-01-01',
      count: 10,
    });
    const text = result.content[0].text;

    expect(text).toContain('No emails found');
    expect(text).toContain('applied locally to the 250 messages');
    expect(text).not.toMatch(RAISE);
    // The dates never reached `$search`, so bodies newer than the end of the
    // local scan are unread too: a date from there would skip them (#568).
    expect(text).not.toContain('receivedBefore: "');
    expect(text).toContain('`<words> AND received<=2019-12-31T13:00:02Z`');
  });
});

describe('count is already 50', () => {
  test('plain listing: no advice to raise count', async () => {
    const result = await searchEmails({ folder: 'sent', count: 50 });
    const text = result.content[0].text;

    expect(result._meta.hasMore).toBe(true);
    expect(text).not.toMatch(RAISE);
    expect(footer(text)).toContain('`count` is already at its maximum of 50');
    expect(footer(text)).toContain(NARROW);
  });

  test('search: no advice to raise count', async () => {
    const result = await handleSearchEmails({ from: 'apple.com', count: 50 });
    const text = result.content[0].text;

    expect(result._meta.hasMore).toBe(true);
    expect(text).not.toMatch(RAISE);
    expect(footer(text)).toContain(NARROW);
  });
});

describe('controls: raising count still helps below the maximum', () => {
  test('plain listing at count 10', async () => {
    const result = await searchEmails({ folder: 'sent', count: 10 });
    expect(footer(result.content[0].text)).toMatch(RAISE);
  });

  test('search at count 10', async () => {
    const result = await handleSearchEmails({ from: 'apple.com', count: 10 });
    expect(footer(result.content[0].text)).toMatch(RAISE);
  });
});

describe('the footer suggests only filters not already in use', () => {
  test('capped read with `from` across all folders', async () => {
    const result = await handleSearchEmails({
      query: 'receipt',
      from: 'apple.com',
      searchAllFolders: true,
      count: 10,
    });
    const f = footer(result.content[0].text);
    expect(f).toContain('a date range (`receivedAfter`/`receivedBefore`)');
    expect(f).toContain('a `folder`');
    expect(f).not.toContain('`from`');
  });

  test('listing at 50: no `folder` (one is already listed)', async () => {
    const result = await searchEmails({ folder: 'sent', count: 50 });
    const f = footer(result.content[0].text);
    expect(f).not.toContain('a `folder`');
    expect(f).toContain('a sender (`from`)');
  });

  test('search at 50 in a folder with `from` and dates', async () => {
    const result = await handleSearchEmails({
      from: 'apple.com',
      receivedAfter: '2015-01-01',
      count: 50,
    });
    const f = footer(result.content[0].text);
    expect(f).toContain('a narrower date range');
    expect(f).not.toContain('a `folder`');
    expect(f).not.toContain('a sender (`from`)');
  });
});

// F4 (v3.14.3 live test): in Sent Items every message is from the mailbox
// itself (#117), so the footer suggests a recipient (`to`), not a sender.
describe('Sent Items: the footer suggests `to`, not `from`', () => {
  const SENT = 'me/mailFolders/sentitems/messages';
  beforeEach(() => {
    resolveFolderPath.mockResolvedValue(SENT);
  });

  test('listing {"folder":"sent","count":50}', async () => {
    const result = await searchEmails({ folder: 'sent', count: 50 });
    const f = footer(result.content[0].text);

    expect(f).toContain('`count` is already at its maximum of 50');
    expect(f).toContain('a recipient (`to`)');
    expect(f).not.toContain('`from`');
  });

  test('capped read in Sent Items with `from`', async () => {
    const result = await handleSearchEmails({
      folder: 'sent',
      query: 'receipt',
      from: 'apple.com',
      count: 10,
    });
    const text = result.content[0].text;
    const f = footer(text);

    expect(text).toContain('A filtered search reads at most 250 messages');
    expect(f).toContain(NARROW);
    expect(f).toContain('a recipient (`to`)');
    expect(f).not.toContain('`from`');
  });

  test('search at 50 in Sent Items with `to` already set: neither', async () => {
    const box = Array.from({ length: 400 }, (_, i) =>
      msg({
        id: `t${i}`,
        date: day(i),
        subject: `Update ${i}`,
        from: 'me@live.com',
        to: 'jane@client.com',
      })
    );
    graph = makeGraph(box, { select: true });
    callGraphAPIPaginated.mockImplementation(graph);

    const result = await handleSearchEmails({
      folder: 'sent',
      to: 'jane@client.com',
      count: 50,
    });
    const f = footer(result.content[0].text);

    expect(result._meta.hasMore).toBe(true);
    expect(f).toContain('`count` is already at its maximum of 50');
    expect(f).not.toContain('`to`');
    expect(f).not.toContain('`from`');
  });

  test('control: an Inbox listing at 50 still suggests `from`', async () => {
    resolveFolderPath.mockResolvedValue('me/mailFolders/inbox/messages');
    const result = await searchEmails({ folder: 'inbox', count: 50 });
    const f = footer(result.content[0].text);

    expect(f).toContain('a sender (`from`)');
    expect(f).not.toContain('`to`');
  });
});
