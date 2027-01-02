/**
 * #530: a result that suggests paging back by date gives the exact time to
 * use, in the text and in `_meta.nextReceivedBefore`, and following it word
 * for word reaches every message. Every call goes through the dispatcher.
 */
jest.setTimeout(60_000);

jest.mock('../../utils/graph-api');

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { makeGraph, msg, day } = require('../helpers/fake-graph');
const { followOlder, dateIn } = require('../helpers/follow-older');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox();

const dispatch = createRequestHandler(TOOLS);
const run = async (name, args) => {
  const result = await dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  expect(result.isError).toBeUndefined();
  return { text: result.content[0].text, meta: result._meta };
};

const INCLUSIVE = /may appear again/;

/** Serve `box` to every read, as Graph does. Returns the requests made. */
function serve(box, opts = {}) {
  const fake = makeGraph(box, { select: true, ...opts });
  graph.callGraphAPIPaginated.mockImplementation(fake);
  graph.callGraphAPI.mockImplementation(
    (token, method, endpoint, _b, params) =>
      /messages$/.test(endpoint)
        ? fake(token, method, endpoint, params, Number(params.$top))
        : Promise.resolve({ id: 'inbox-id', displayName: 'Inbox' })
  );
  return fake.calls;
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});
afterEach(() => jest.restoreAllMocks());

const at = (date, id, more = {}) => ({ ...msg({ id, date }), ...more });
const MINUTE = [
  at('2026-03-01T10:00:31Z', 'a'),
  at('2026-03-01T10:00:15Z', 'b'),
  at('2026-03-01T04:00:00Z', 'c'),
];

describe('the exact time is in the advice', () => {
  const LEVELS = ['minimal', 'standard', 'full'];
  const CALLS = [
    ['a listing', 'search-emails', {}],
    ['a filtered search', 'search-emails', { from: 'alice@example.com' }],
    ['a query', 'search-emails', { query: 'hello' }],
    [
      'the shared-mailbox list',
      'access-shared-mailbox',
      { sharedMailbox: 'team@example.com' },
    ],
  ];

  test.each(CALLS.flatMap((c) => LEVELS.map((level) => [...c, level])))(
    '%s',
    async (_label, name, args, outputVerbosity) => {
      serve(MINUTE);
      const { text, meta } = await run(name, {
        ...args,
        count: 2,
        outputVerbosity,
      });

      expect(dateIn(text)).toBe('2026-03-01T10:00:15Z');
      expect(meta.nextReceivedBefore).toBe('2026-03-01T10:00:15Z');
      expect(text).toMatch(INCLUSIVE);
    }
  );

  test('`count` at its maximum', async () => {
    serve(Array.from({ length: 60 }, (_, i) => at(day(i), `d${i}`)));
    const { text, meta } = await run('search-emails', { count: 50 });

    expect(dateIn(text)).toBe(meta.nextReceivedBefore);
    expect(Date.parse(meta.nextReceivedBefore)).toBe(Date.parse(day(10)));
    expect(text).toMatch(INCLUSIVE);
  });

  test('a batch export stopped at `maxResults`', async () => {
    serve(MINUTE);
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-530-'));
    const list = graph.callGraphAPI.getMockImplementation();
    graph.callGraphAPI.mockImplementation((token, method, endpoint, b, p) =>
      /messages\/\w+$/.test(endpoint)
        ? Promise.resolve(MINUTE.find((m) => endpoint.endsWith(`/${m.id}`)))
        : list(token, method, endpoint, b, p)
    );
    try {
      const { text, meta } = await run('export', {
        target: 'messages',
        searchQuery: { maxResults: 2 },
        format: 'csv',
        outputDir,
      });
      expect(dateIn(text, 'searchQuery.receivedBefore')).toBe(
        '2026-03-01T10:00:15Z'
      );
      expect(meta.nextReceivedBefore).toBe('2026-03-01T10:00:15Z');
      expect(text).toMatch(/may be exported again/);
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });
});

describe('following the advice loses nothing', () => {
  // Several a minute, two of them in one second, and an older one.
  const BUSY = [
    '2026-03-01T10:01:02Z',
    '2026-03-01T10:00:58Z',
    '2026-03-01T10:00:31Z',
    '2026-03-01T10:00:31Z',
    '2026-03-01T10:00:15Z',
    '2026-03-01T10:00:02Z',
    '2026-03-01T04:00:00Z',
  ].map((date, i) => at(date, `m${i}`));
  const ALL = BUSY.map((m) => m.id).sort();

  test.each(['Australia/Melbourne', 'America/New_York'])(
    'server in %s',
    (TZ) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-530-'));
      const out = execFileSync(
        process.execPath,
        [require.resolve('../helpers/follow-older'), JSON.stringify(BUSY)],
        { env: { PATH: process.env.PATH, HOME: home, TZ }, encoding: 'utf8' }
      );
      fs.rmSync(home, { recursive: true, force: true });
      const { zone, runs } = JSON.parse(out);

      expect(zone).toBe(TZ);
      expect(Object.keys(runs)).toEqual(['minimal', 'standard', 'full']);
      for (const { seen, dates, stuck } of Object.values(runs)) {
        expect(dates.length).toBeGreaterThan(0);
        expect(stuck).toBe(false);
        expect(seen.sort()).toEqual(ALL);
      }
    }
  );

  // Graph shows whole seconds but may compare the time it stored.
  test.each([
    ['a listing', {}],
    ['a query', { query: 'hello' }],
  ])('%s, with stored fractions of a second', async (_label, args) => {
    const box = BUSY.map((m, i) => ({
      ...m,
      storedDateTime: m.receivedDateTime.replace('Z', `.${900 - i}Z`),
    }));
    serve(box);
    const { seen, dates, stuck } = await followOlder(run, {
      ...args,
      count: 2,
    });

    expect(dates.length).toBeGreaterThan(0);
    expect(stuck).toBe(false);
    expect(seen.sort()).toEqual(ALL);
  });

  test('more in one second than `count`: raise it', async () => {
    const same = ['s1', 's2', 's3'].map((id) => at('2026-03-01T09:00:00Z', id));
    serve([BUSY[0], ...same, BUSY[6]]);
    const { seen, dates, stuck } = await followOlder(run, { count: 2 });

    expect(dates.length).toBeGreaterThan(0);
    expect(stuck).toBe(false);
    expect(seen.sort()).toEqual(['m0', 'm6', 's1', 's2', 's3']);
  });

  test('more in one second than any page holds: says so, and how to go on', async () => {
    const same = Array.from({ length: 60 }, (_, i) =>
      at('2026-03-01T09:00:00Z', `s${i}`)
    );
    serve([BUSY[0], ...same, BUSY[6]]);
    const first = await run('search-emails', { count: 50 });
    expect(first.meta.nextReceivedBefore).toBe('2026-03-01T09:00:00Z');

    const { text, meta } = await run('search-emails', {
      count: 50,
      receivedBefore: first.meta.nextReceivedBefore,
    });
    // The same date again would return this page for ever.
    expect(meta.nextReceivedBefore).toBeUndefined();
    expect(dateIn(text)).toBe('2026-03-01T08:59:59Z');
    expect(text).toContain('received in the same second');
    expect(text).toMatch(/that second is included.*skips any others/);
    expect(text).not.toMatch(INCLUSIVE);

    const next = await run('search-emails', {
      count: 50,
      receivedBefore: dateIn(text),
    });
    expect(next.text).toContain('m6');
  });
});

describe('a batch export at `maxResults`', () => {
  const box = Array.from({ length: 30 }, (_, i) => at(day(i), `d${i}`));
  let outputDir;
  beforeEach(() => {
    outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-530-'));
  });
  afterEach(() => fs.rmSync(outputDir, { recursive: true, force: true }));

  /**
   * Export the newest `maxResults`; reading an ID in `errors` fails. With
   * `listOf`, every message has attachments, and it answers for their list.
   */
  async function exportNewest(maxResults, format, errors = {}, listOf = null) {
    serve(box);
    const list = graph.callGraphAPI.getMockImplementation();
    graph.callGraphAPI.mockImplementation((token, method, endpoint, b, p) => {
      const listed = /messages\/(\w+)\/attachments$/.exec(endpoint)?.[1];
      if (listed) return listOf(listed);
      const id = /messages\/(\w+)$/.exec(endpoint)?.[1];
      if (!id) return list(token, method, endpoint, b, p);
      return errors[id]
        ? Promise.reject(
            Object.assign(
              new Error(`API call failed with status ${errors[id]}: {}`),
              { status: errors[id] }
            )
          )
        : Promise.resolve({
            ...box.find((m) => m.id === id),
            hasAttachments: Boolean(listOf),
          });
    });
    const result = await dispatch({
      method: 'tools/call',
      params: {
        name: 'export',
        arguments: {
          target: 'messages',
          searchQuery: { maxResults },
          format,
          outputDir,
          includeAttachments: Boolean(listOf),
        },
      },
      id: 1,
    });
    return { text: result.content[0].text, meta: result._meta };
  }

  // The date of the oldest match would skip the messages that weren't written.
  test.each([
    ['json', { d25: 403, d24: 403 }, { successful: 4, failed: 2 }],
    ['csv', { d25: 403, d24: 403 }, { successful: 4, failed: 2 }],
    ['json', { d20: 404 }, { successful: 24, failed: 1 }],
    ['csv', { d20: 404 }, { successful: 24, failed: 1 }],
  ])('%s, %j failed: no date', async (format, errors, counts) => {
    const { text, meta } = await exportNewest(25, format, errors);

    expect(meta).toMatchObject(counts);
    expect(meta).not.toHaveProperty('nextReceivedBefore');
    expect(dateIn(text, 'searchQuery.receivedBefore')).toBeUndefined();
    expect(text).toContain('The search stopped at 25 messages');
    expect(text).toContain('first export those this call missed');
  });

  test('nothing could be written: no date either', async () => {
    const { text } = await exportNewest(25, 'json', { d29: 403, d28: 403 });

    expect(text).toContain('The search stopped at 25 messages');
    expect(dateIn(text, 'searchQuery.receivedBefore')).toBeUndefined();
    expect(text).toContain('first export those this call missed');
  });

  test('all written: the date', async () => {
    const { text, meta } = await exportNewest(25, 'json');

    expect(Date.parse(meta.nextReceivedBefore)).toBe(Date.parse(day(5)));
    expect(dateIn(text, 'searchQuery.receivedBefore')).toBe(
      meta.nextReceivedBefore
    );
    expect(text).not.toContain('this call missed');
  });

  test('a JSON batch gives no date until skipped attachment lists are tried (#562)', async () => {
    const { text, meta } = await exportNewest(25, 'json', {}, () =>
      Promise.reject(Object.assign(new Error('throttled'), { status: 429 }))
    );

    expect(meta).toMatchObject({ successful: 25, failed: 0 });
    expect(meta).not.toHaveProperty('nextReceivedBefore');
    expect(dateIn(text, 'searchQuery.receivedBefore')).toBeUndefined();
    expect(text).toContain(
      'first export those whose attachments were not tried'
    );
    expect(text).toContain('_meta.attachmentsNotTried');
  });

  describe('a CSV whose attachments were not all tried', () => {
    const refused = (status) =>
      Promise.reject(
        Object.assign(new Error(`API call failed with status ${status}: {}`), {
          status,
        })
      );
    const none = Promise.resolve({ value: [] });
    const withAttachments = (errors, listOf) =>
      exportNewest(25, 'csv', errors, listOf);

    test('no date: going on from there would skip them', async () => {
      const { text, meta } = await withAttachments({}, (id) =>
        id === 'd27' ? refused(429) : none
      );

      expect(meta).toMatchObject({ successful: 25, failed: 0 });
      expect(meta.attachmentsNotTried).toHaveLength(22);
      expect(meta).not.toHaveProperty('nextReceivedBefore');
      expect(dateIn(text, 'searchQuery.receivedBefore')).toBeUndefined();
      expect(text).toContain('The search stopped at 25 messages');
      expect(text).toContain(
        'To get the rest, first export those whose attachments were not tried (`emailIds`; their IDs are in `_meta.attachmentsNotTried`), then raise'
      );
    });

    test('messages missed as well: both are named', async () => {
      const { text, meta } = await withAttachments({ d20: 429 }, () => none);

      expect(meta.notTried.length).toBeGreaterThan(0);
      expect(meta.attachmentsNotTried.length).toBeGreaterThan(0);
      expect(meta).not.toHaveProperty('nextReceivedBefore');
      expect(text).toContain(
        'first export those this call missed (`emailIds`; their IDs are in `_meta`) and those whose attachments were not tried (`emailIds`; their IDs are in `_meta.attachmentsNotTried`), then raise'
      );
    });

    test('all tried, one refused: the date, as every message was read', async () => {
      const { text, meta } = await withAttachments({}, (id) =>
        id === 'd27' ? refused(404) : none
      );

      expect(meta.attachmentErrors).toHaveLength(1);
      expect(dateIn(text, 'searchQuery.receivedBefore')).toBe(
        meta.nextReceivedBefore
      );
      expect(Date.parse(meta.nextReceivedBefore)).toBe(Date.parse(day(5)));
    });
  });

  test('`maxResults: 1`: only to raise it', async () => {
    const { text } = await exportNewest(1, 'json');

    expect(text).toContain(
      'To get the rest, raise `searchQuery.maxResults` (up to 100).'
    );
    expect(text).not.toContain('same second');
  });
});

describe('one message shown', () => {
  test.each([
    ['a listing', 'search-emails', {}],
    ['a filtered search', 'search-emails', { from: 'alice@example.com' }],
    ['a query', 'search-emails', { query: 'hello' }],
    [
      'the shared-mailbox list',
      'access-shared-mailbox',
      { sharedMailbox: 'team@example.com' },
    ],
  ])('%s: only to raise `count`', async (_label, name, args) => {
    serve(MINUTE);
    const { text, meta } = await run(name, { ...args, count: 1 });

    expect(text).toContain('To see any, raise `count` (up to 50).');
    expect(text).not.toContain('same second');
    expect(meta).not.toHaveProperty('nextReceivedBefore');
  });
});

describe('a search that read more than it shows', () => {
  describe('a scan that stopped at its limit, `count` full in one second', () => {
    const to = (i) => ([699, 698, 300].includes(i) ? 'team@x.com' : 'me@x.com');
    const box = Array.from({ length: 700 }, (_, i) =>
      msg({
        id: `d${i}`,
        date: day(i),
        body: 'status',
        to: to(i),
        toName: '-',
      })
    );
    const args = { query: 'status', to: 'team' };
    const RAISE_FIRST =
      'raise `count` (up to 50), then use the `receivedBefore` the new result gives';
    const scanNote = (text) => text.split('the scan stopped at its limit')[1];

    test('raise `count`, then the date of the new result', async () => {
      serve(box);
      const { text, meta } = await run('search-emails', { ...args, count: 1 });

      expect(text).toContain('More emails available. To see them, raise');
      expect(text).not.toContain('same second');
      // The scan's own date would skip d698 and d300, so none is given yet.
      expect(dateIn(text)).toBeUndefined();
      expect(scanNote(text)).toContain(`To reach it, ${RAISE_FIRST}`);
      expect(meta).not.toHaveProperty('nextReceivedBefore');

      const { seen, stuck } = await followOlder(run, { ...args, count: 1 });
      expect(stuck).toBe(false);
      expect(seen.sort()).toEqual(['d300', 'd698', 'd699']);
    });

    test('every message scanned matches: none is skipped', async () => {
      serve(
        Array.from({ length: 501 }, (_, i) =>
          msg({ id: `d${i}`, date: day(i), body: 'status', to: 'team@x.com' })
        )
      );
      const { seen, stuck } = await followOlder(
        run,
        { ...args, count: 1 },
        { raiseTo: 50 }
      );
      expect(stuck).toBe(false);
      expect(seen).toHaveLength(501);
    });

    test('two shown from one second', async () => {
      const second = box[699].receivedDateTime;
      serve(
        box.map((m, i) =>
          i === 698 ? at(second, 'd698', { ...m, receivedDateTime: second }) : m
        )
      );
      const { text } = await run('search-emails', { ...args, count: 2 });

      expect(scanNote(text)).toContain(`To reach it, ${RAISE_FIRST}`);
      expect(scanNote(text)).not.toContain('same second');
    });

    test('at the maximum, the second is that of the emails shown', async () => {
      const second = box[699].receivedDateTime;
      serve(
        box.map((m, i) =>
          i >= 640
            ? {
                ...m,
                receivedDateTime: second,
                toRecipients: box[699].toRecipients,
              }
            : m
        )
      );
      const { text } = await run('search-emails', { ...args, count: 50 });

      expect(scanNote(text)).toContain(
        'the emails shown were all received in the same second'
      );
      expect(text).not.toContain('the emails read there');
    });

    test('a `$search` stopped before its end: from where it stopped', async () => {
      // No body match has an attachment, so the subject step answers.
      const plain = Array.from({ length: 300 }, (_, i) =>
        at(day(400 + i), `p${i}`, {
          bodyPreview: 'hello',
          body: 'hello',
          subject: 'Note',
        })
      );
      const old = [3, 2, 1].map((n) =>
        at(day(n), `w${n}`, { hasAttachments: true })
      );
      serve(
        [
          ...plain,
          ...old,
          at(day(900), 'top', {
            hasAttachments: true,
            subject: 'say hello',
            body: '-',
            bodyPreview: '-',
          }),
        ],
        {
          search: (_q, all) =>
            all.filter((m) => m.id.startsWith('p')).reverse(),
        }
      );
      const { text } = await run('search-emails', {
        query: 'hello',
        hasAttachments: true,
        count: 1,
      });

      const note = text.split('newest results and none')[1];
      expect(note).toContain(`to reach older ones, ${RAISE_FIRST}`);
      expect(dateIn(text)).toBeUndefined();
      expect(note).not.toContain('same second');
    });
  });

  // The only match is the newest message: going back from it would read the
  // same messages again.
  const BOX = Array.from({ length: 700 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      subject: i === 699 || i === 20 ? 'receipt' : `Note ${i}`,
      to: i === 699 || i === 20 ? 'bob@example.com' : 'me@live.com',
    })
  );

  test.each([
    [
      'a filtered read stopped at 250',
      { query: 'receipt', from: 'example.com' },
      450,
    ],
    ['a local scan stopped at 500', { to: 'bob@example.com' }, 200],
  ])('%s: from the oldest message read', async (_label, args, oldest) => {
    serve(BOX);
    const { text, meta } = await run('search-emails', { ...args, count: 5 });

    expect(text).toContain('d699');
    expect(Date.parse(dateIn(text))).toBe(Date.parse(day(oldest)));
    expect(Date.parse(meta.nextReceivedBefore)).toBe(Date.parse(day(oldest)));

    const { seen } = await followOlder(run, { ...args, count: 5 });
    expect(seen.sort()).toEqual(['d20', 'd699']);
  });

  test('nothing found: from the oldest message scanned', async () => {
    serve(BOX.map((m) => (m.id === 'd699' ? { ...m, toRecipients: [] } : m)));
    const { text, meta } = await run('search-emails', {
      to: 'bob@example.com',
    });

    expect(text).toContain('No emails found');
    expect(Date.parse(dateIn(text))).toBe(Date.parse(day(200)));
    expect(Date.parse(meta.nextReceivedBefore)).toBe(Date.parse(day(200)));
  });

  test('a scan with more matches than `count`: from the oldest one shown', async () => {
    serve(BOX.map((m) => ({ ...m, toRecipients: BOX[20].toRecipients })));
    const { text, meta } = await run('search-emails', {
      to: 'bob@example.com',
      count: 5,
    });
    const dates = new Set(
      [...text.matchAll(/receivedBefore: "([^"]+)"/g)].map((m) => m[1])
    );

    expect([...dates]).toEqual([meta.nextReceivedBefore]);
    expect(Date.parse(meta.nextReceivedBefore)).toBe(Date.parse(day(695)));
  });
});

describe('the date never passes mail that was not read', () => {
  const sec = (n) => `2026-03-01T10:00:${String(n).padStart(2, '0')}Z`;
  const body = (id, date, more) =>
    at(date, id, { subject: 'Note', body: 'hello', ...more });
  // 250 messages that match only in the body and have no attachment: a
  // filtered `$search` stops at the last of them.
  const plain = (more) =>
    Array.from({ length: 250 }, (_, i) =>
      body(`p${i}`, sec(i < 125 ? 50 : 40), more)
    );
  const wanted = (more) =>
    body('w20', sec(20), { hasAttachments: true, ...more });

  test('Junk Email unread to its end, Deleted Items with more than `count`', async () => {
    const junk = { folder: 'junkemail' };
    const deleted = { folder: 'deleteditems', hasAttachments: true };
    serve([
      ...plain(junk),
      wanted(junk),
      ...[13, 12, 11].map((n) => body(`w${n}`, sec(n), deleted)),
    ]);
    const args = {
      query: 'hello',
      hasAttachments: true,
      searchAllFolders: true,
      count: 2,
    };
    const first = await run('search-emails', args);
    expect(first.text).toContain('w12');
    expect(first.meta.nextReceivedBefore).toBe(sec(40));

    const { seen, stuck } = await followOlder(run, args);
    expect(stuck).toBe(false);
    expect(seen).toEqual(expect.arrayContaining(['w20', 'w13', 'w12', 'w11']));
  });

  test.each([2, 10])(
    'a subject step after a `$search` that stopped at its limit, count %i',
    async (count) => {
      serve([
        ...plain(),
        wanted(),
        ...[13, 12, 11].map((n) =>
          at(sec(n), `w${n}`, { hasAttachments: true })
        ),
      ]);
      const args = { query: 'hello', hasAttachments: true, count };
      const first = await run('search-emails', args);
      expect(first.text).toContain('w12');
      expect(dateIn(first.text)).toBe(sec(40));
      expect(first.meta.nextReceivedBefore).toBe(sec(40));

      const { seen, stuck } = await followOlder(run, args);
      expect(stuck).toBe(false);
      expect(seen).toEqual(
        expect.arrayContaining(['w20', 'w13', 'w12', 'w11'])
      );
    }
  );

  // The brackets keep the dates out of `$search`, so an earlier date would
  // read the same 250 folder rows again.
  test('no date when Junk Email was cut short without the dates, whatever a subject step found', async () => {
    const inJunk = (id, date) =>
      at(date, id, {
        subject: 'Note',
        body: 'invoice (paid)',
        folder: 'junkemail',
      });
    // Only the subject step finds s10.
    let calls = [];
    const search = (_, box) =>
      /junkemail/i.test(calls.at(-1).endpoint)
        ? box.filter((m) => m.folder)
        : [];
    calls = serve(
      [
        ...Array.from({ length: 248 }, (_, i) =>
          inJunk(`n${i}`, '2026-02-20T00:00:00Z')
        ),
        inJunk('j20', '2026-01-20T00:00:00Z'),
        inJunk('j12', '2026-01-12T00:00:00Z'),
        inJunk('j08', '2026-01-08T00:00:00Z'),
        at('2026-01-10T00:00:00Z', 's10', { subject: 'invoice (paid)' }),
      ],
      { search }
    );
    const first = await run('search-emails', {
      query: 'invoice (paid)',
      searchAllFolders: true,
      receivedAfter: '2026-01-01T00:00:00Z',
      receivedBefore: '2026-01-31T00:00:00Z',
      count: 3,
    });
    expect(first.text).toContain('j20');
    expect(first.meta.hasMore).toBe(true);
    expect(first.meta.nextReceivedBefore).toBeUndefined();
  });

  test('a query: messages just after `receivedBefore` do not count', async () => {
    const many = (n) =>
      Array.from({ length: 50 }, (_, i) => at(sec(n), `s${n}x${i}`));
    serve([...many(31), ...many(30), at(sec(15), 'last')]);
    const { text, meta } = await run('search-emails', {
      query: 'hello',
      count: 50,
      receivedBefore: sec(30),
    });

    expect(text).not.toContain('s31x');
    expect(meta).not.toHaveProperty('nextReceivedBefore');
    expect(dateIn(text)).toBe(sec(29));
    const next = await run('search-emails', {
      query: 'hello',
      count: 50,
      receivedBefore: dateIn(text),
    });
    expect(next.text).toContain('last');
  });

  test('grouped: more threads in one second than `count` can list', async () => {
    serve([
      ...Array.from({ length: 60 }, (_, i) =>
        at(sec(30), `s${i}`, { conversationId: `conv-s${i}` })
      ),
      at(sec(15), 'last', { conversationId: 'conv-last' }),
    ]);
    const grouped = { groupByConversation: true, count: 50 };
    const { text, meta } = await run('search-emails', grouped);

    expect(text).toContain('11 more conversations matched');
    expect(dateIn(text)).toBe(sec(29));
    expect(text).toMatch(/that second is included.*skips any others/);
    expect(meta).not.toHaveProperty('nextReceivedBefore');
    const next = await run('search-emails', {
      ...grouped,
      receivedBefore: dateIn(text),
    });
    expect(next.text).toContain('conv-last');

    const fewer = await run('search-emails', { ...grouped, count: 5 });
    expect(fewer.text).toContain('raise `count`');
    expect(dateIn(fewer.text)).toBeUndefined();
  });

  test('times returned with a fraction: the second they are in', async () => {
    const box = ['31.800', '30.200', '15.100', '02.900'].map((s, i) =>
      at(`2026-03-01T10:00:${s}Z`, `f${i}`)
    );
    serve(box);
    const first = await run('search-emails', { count: 2 });
    expect(first.meta.nextReceivedBefore).toBe(sec(30));

    const { seen, stuck } = await followOlder(run, { count: 2 });
    expect(stuck).toBe(false);
    expect(seen.sort()).toEqual(['f0', 'f1', 'f2', 'f3']);
  });

  test('a fraction the caller gives is not widened', async () => {
    const calls = serve([
      at(sec(31), 'late', { storedDateTime: '2026-03-01T10:00:31.437Z' }),
      at(sec(15), 'b'),
    ]);
    const { text } = await run('search-emails', {
      receivedBefore: '2026-03-01T10:00:31.0001Z',
    });

    expect(text).toContain('`b`');
    expect(text).not.toContain('late');
    // Up to the next millisecond, so that nothing it names is missed.
    expect(calls[0].$filter).toContain('le 2026-03-01T10:00:31.001Z');
  });
});

describe('a search that read in more than one place', () => {
  const BOX = Array.from({ length: 700 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      subject: i % 100 === 0 ? 'receipt' : `Note ${i}`,
      to: i % 200 === 0 ? 'bob@example.com' : 'me@live.com',
    })
  );

  test('a scan and a subject step together: from where the scan stopped', async () => {
    serve(BOX);
    const { text, meta } = await run('search-emails', {
      to: 'bob@example.com',
      subject: 'receipt',
      count: 50,
    });

    expect(meta.searchMetadata.finalStrategy).toBe('single-term-subject');
    expect(Date.parse(dateIn(text))).toBe(Date.parse(day(200)));
    expect(meta.nextReceivedBefore).toBe(dateIn(text));
  });

  test('a `query` whose other filter nothing read passed', async () => {
    serve(BOX.map((m) => ({ ...m, subject: 'receipt' })));
    const { text, meta } = await run('search-emails', {
      query: 'receipt',
      receivedBefore: day(600),
      hasAttachments: true,
    });

    expect(text).toContain('No emails found');
    // 250 read back from day 600; the local scan went further.
    expect(Date.parse(meta.nextReceivedBefore)).toBe(Date.parse(day(351)));
    expect([
      ...new Set(
        [...text.matchAll(/receivedBefore: "([^"]+)"/g)].map((m) => m[1])
      ),
    ]).toEqual([meta.nextReceivedBefore]);
  });

  test('Graph refused the scan’s dates: none is offered', async () => {
    serve(BOX, { noSort: true });
    const { text, meta } = await run('search-emails', {
      to: 'nobody@example.com',
      receivedAfter: day(10),
    });

    expect(text).toContain('Graph refused the date window for this scan');
    expect(dateIn(text)).toBeUndefined();
    expect(meta).not.toHaveProperty('nextReceivedBefore');
  });
});

test('nothing found after a scan of the whole mailbox: nothing older to read', async () => {
  const BOX = Array.from({ length: 60 }, (_, i) =>
    at(day(i), `d${i}`, { hasAttachments: false })
  );
  serve(BOX);
  const { text, meta } = await run('search-emails', {
    from: 'alice@example.com',
    to: 'nobody@example.com',
    count: 5,
  });

  expect(text).toContain('No emails found');
  expect(dateIn(text)).toBeUndefined();
  expect(meta).not.toHaveProperty('nextReceivedBefore');
});

describe('no date where paging back by it would skip mail', () => {
  const BOX = Array.from({ length: 60 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      to: i === 59 || i === 1 ? 'bob@example.com' : 'me@live.com',
    })
  );

  test.each([
    ['a raw `searchExpression`', { searchExpression: 'hello OR hi' }, {}],
    [
      'mail between the newest and the oldest page is unread',
      { from: 'alice@example.com', to: 'bob@example.com' },
      {},
    ],
    ['Graph refused the sort', { subject: 'hello' }, { noSort: true }],
    ['a recipient search', { to: 'live.com' }, { lambdaOk: true }],
    ['a query sent without its dates', { query: '(hello' }, {}],
  ])('%s', async (_label, args, opts) => {
    serve(BOX, {
      ...opts,
      search:
        args.query || args.searchExpression ? (_q, box) => box : undefined,
    });
    const { text, meta } = await run('search-emails', { ...args, count: 5 });

    expect(meta.hasMore).toBe(true);
    expect(dateIn(text)).toBeUndefined();
    expect(meta).not.toHaveProperty('nextReceivedBefore');
  });
});

describe('`receivedBefore` includes the whole second it names', () => {
  test.each([
    ['a listing', 'search-emails', {}],
    ['grouped by conversation', 'search-emails', { groupByConversation: true }],
  ])('%s', async (_label, name, args) => {
    const calls = serve([
      at('2026-03-01T10:00:31Z', 'a', {
        storedDateTime: '2026-03-01T10:00:31.437Z',
        conversationId: 'conv-a',
      }),
      at('2026-03-01T10:00:32Z', 'z', { conversationId: 'conv-z' }),
    ]);
    const { text } = await run(name, {
      ...args,
      receivedBefore: '2026-03-01T10:00:31Z',
    });

    expect(calls.length).toBeGreaterThan(0);
    expect(text).toMatch(/`a`|conv-a/);
    expect(text).not.toMatch(/`z`|conv-z/);
  });
});

describe('paging through merged search results (#565)', () => {
  const search = (args) => run('search-emails', { query: 'invoice', ...args });
  const ids = (text) => [...text.matchAll(/ID: `(d\d+)`/g)].map((m) => m[1]);

  test.each([
    [10, 6],
    [50, 30],
  ])('two failed reads together exceed count %i', async (count, size) => {
    const box = Array.from({ length: 100 }, (_, i) =>
      msg({
        id: `d${i}`,
        date: day(i),
        ...(i < 50 ? { subject: 'invoice' } : { body: 'invoice' }),
      })
    );
    const failure = (status) =>
      new Error(`API call failed with status ${status}: {}`);
    serve(box, {
      failPage: (n) => (n < 2 ? { page: 1, size, error: failure(500) } : null),
      fail: (n) => (n === 2 ? failure(503) : null),
    });

    const { text, meta } = await search({ count });
    const held = [99, 49].flatMap((last) =>
      Array.from({ length: size }, (_, i) => `d${last - i}`)
    );
    expect(meta).toMatchObject({
      returned: count,
      hasMore: true,
      totalAvailable: null,
      searchMetadata: { incomplete: true },
    });
    expect(ids(text)).toEqual(held.slice(0, count));
    expect(text).toContain(`Search Results (inbox) (${count})`);
    expect(text).toContain('More emails available.');
    // First reach the unread bodies, then the remaining subjects (#530).
    expect(Date.parse(dateIn(text))).toBe(Date.parse(day(100 - size)));
    expect(meta.nextReceivedBefore).toBe(dateIn(text));

    const { seen, stuck } = await followOlder(run, {
      query: 'invoice',
      count,
      receivedBefore: dateIn(text),
    });
    expect(stuck).toBe(false);
    expect(seen).toContain(`d${99 - size}`);
    expect(seen).toEqual(expect.arrayContaining(held.slice(count)));
  });

  // The local scan sees the preview. Only the subject step reaches day 0.
  const to = 'bob@example.com';
  const mailbox = Array.from({ length: 501 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      to,
      subject: i === 0 ? 'invoice' : 'Note',
      body: i === 500 ? 'invoice' : 'Hello',
    })
  );

  test('the subject total does not describe the combined matches', async () => {
    serve(mailbox);
    const { text, meta } = await search({ to });
    expect(ids(text)).toEqual(['d500', 'd0']);
    expect(meta).toMatchObject({
      returned: 2,
      totalAvailable: null,
      hasMore: false,
      searchMetadata: { truncated: true, candidatesScanned: 500 },
    });
    expect(text).toContain('Search Results (inbox) (2)');
    expect(dateIn(text)).toBe(meta.nextReceivedBefore);
    expect(Date.parse(dateIn(text))).toBe(Date.parse(day(1)));
    const next = await search({ to, receivedBefore: dateIn(text) });
    expect(ids(next.text)).toEqual(['d0']);
  });

  test('raising count as advised brings back the older subject match', async () => {
    serve(mailbox);
    const { text, meta } = await search({ to, count: 1 });
    expect(ids(text)).toEqual(['d500']);
    expect(meta.hasMore).toBe(true);
    expect(text).toContain('More emails available.');
    expect(text).toContain('raise `count`');
    expect(dateIn(text)).toBeUndefined();
    expect(meta.nextReceivedBefore).toBeUndefined();

    const next = await search({ to, count: 2 });
    expect(ids(next.text)).toEqual(['d500', 'd0']);
    expect(next.text).toContain('Search Results (inbox) (2)');
    expect(next.meta.totalAvailable).toBeNull();
  });

  test('the date stops at the last match shown, before the scan limit', async () => {
    serve(
      mailbox.map((m, i) => (i >= 498 ? { ...m, bodyPreview: 'invoice' } : m))
    );
    const args = { to, count: 2 };
    const { text, meta } = await search(args);
    expect(ids(text)).toEqual(['d500', 'd499']);
    expect(meta.hasMore).toBe(true);
    expect(dateIn(text)).toBe(meta.nextReceivedBefore);
    expect(Date.parse(dateIn(text))).toBe(Date.parse(day(499)));

    const { seen, stuck } = await followOlder(run, {
      ...args,
      query: 'invoice',
    });
    expect(stuck).toBe(false);
    expect(seen).toEqual(['d500', 'd499', 'd498', 'd0']);
  });
});
