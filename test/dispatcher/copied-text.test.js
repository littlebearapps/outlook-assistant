/**
 * A subject or name copied from a result finds its message again. A few
 * characters are written differently in a result, so that they show as text;
 * the text filters of `search-emails` and `export` read them back. Every call
 * goes through the dispatcher, to a fake Graph with the rules measured live.
 */
jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { makeGraph, msg, day } = require('../helpers/fake-graph');
const { run } = require('../helpers/received-text');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');

useScratchTmpdir();

/** Serve `box` to every message read. Returns the requests made. */
function serve(box, opts = {}) {
  const fake = makeGraph(box, { select: true, ...opts });
  graph.callGraphAPIPaginated.mockImplementation(fake);
  graph.callGraphAPI.mockImplementation(
    (token, method, endpoint, _b, params) => {
      if (/messages$/.test(endpoint)) {
        return fake(token, method, endpoint, params, Number(params.$top));
      }
      const id = /messages\/([^/]+)$/.exec(endpoint)?.[1];
      return Promise.resolve(
        box.find((m) => m.id === id) || { id: 'inbox-id', displayName: 'Inbox' }
      );
    }
  );
  return fake.calls;
}

beforeEach(() => {
  graph.callGraphAPI.mockReset();
  graph.callGraphAPIPaginated.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});
afterEach(() => jest.restoreAllMocks());

const idsIn = (text) => [...text.matchAll(/ID: `([^`]+)`/g)].map((m) => m[1]);
const other = () => msg({ id: 'other', subject: 'Lunch', conv: 't-other' });
/** The subject and the sender's name as a listing shows them. */
async function shown() {
  const { text } = await run('search-emails', {});
  const [, subject, name] =
    /\*\*(.*)\*\*\n {3}From: (.*) <sam@example\.com>/.exec(text);
  return { subject, name };
}

const SUBJECTS = [
  '<EXTERNAL> Q3',
  '</b> done',
  'The `new` one` <now>',
  '![logo] Hi',
  'See [notes](v2)',
  '`` tick',
];
/** What an ordinary subject looks like: it is shown as it is. */
const PLAIN = [
  '[Action Required]: Renew',
  '[JIRA-123] Fix *login* & a_b (v2)',
  'Re: [EXT]: 4 > 3, `npm ci`',
];

describe('a subject copied from a listing', () => {
  const box = (subject) => [
    msg({ id: 'it', subject, from: 'sam@example.com', conv: 't-it' }),
    other(),
  ];

  test.each(PLAIN)('%j is shown as it is', async (subject) => {
    serve(box(subject));
    expect((await shown()).subject).toBe(subject);
  });

  test.each(SUBJECTS)('%j is shown differently', async (subject) => {
    serve(box(subject));
    expect((await shown()).subject).not.toBe(subject);
  });

  test.each([...SUBJECTS, ...PLAIN])('%j: subject', async (subject) => {
    serve(box(subject));
    const { text, meta } = await run('search-emails', {
      subject: (await shown()).subject,
    });
    expect(idsIn(text)).toEqual(['it']);
    expect(meta.searchMetadata.filterApplied).toBe(true);
  });

  test.each([...SUBJECTS, ...PLAIN])('%j: query', async (subject) => {
    serve(box(subject));
    const { text } = await run('search-emails', {
      query: (await shown()).subject,
    });
    expect(idsIn(text)).toEqual(['it']);
  });

  test.each(SUBJECTS)('%j: grouped', async (subject) => {
    serve(box(subject));
    const { meta, text } = await run('search-emails', {
      subject: (await shown()).subject,
      groupByConversation: true,
    });
    expect(meta.conversationCount).toBe(1);
    expect(text).toContain('`t-it`');
  });

  test.each(
    SUBJECTS.flatMap((s) => [
      [s, (subject) => ({ searchQuery: { subject } })],
      [s, (query) => ({ query })],
    ])
  )('%j: export', async (subject, how) => {
    serve(box(subject));
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-copied-'));
    const { isError } = await run('export', {
      target: 'messages',
      format: 'json',
      outputDir,
      ...how((await shown()).subject),
    });
    expect(isError).toBe(false);
    const files = fs.readdirSync(outputDir);
    expect(files).toHaveLength(1);
    expect(
      JSON.parse(fs.readFileSync(path.join(outputDir, files[0]), 'utf8')).id
    ).toBe('it');
  });
});

describe('a name copied from a listing', () => {
  const NAMES = ['Sam`', '<b>Sam', 'Sam [ops](night)'];
  const box = (name) => [
    msg({ id: 'it', fromName: name, from: 'sam@example.com', conv: 't-it' }),
    msg({ id: 'to', toName: name, to: 'pat@example.com', conv: 't-to' }),
    other(),
  ];

  test.each(NAMES)('%j: from and to', async (name) => {
    serve(box(name));
    const copied = (await shown()).name;
    expect(copied).not.toBe(name);
    const from = await run('search-emails', { from: copied });
    expect(idsIn(from.text)).toEqual(['it']);
    const to = await run('search-emails', { to: copied });
    expect(idsIn(to.text)).toEqual(['to']);
    const grouped = await run('search-emails', {
      from: copied,
      groupByConversation: true,
    });
    expect(grouped.meta.conversationCount).toBe(1);
  });
});

describe('text that really holds those characters', () => {
  const LITERAL = ['How to write &lt;div>', 'a &#96; b', 'x ]\\(y', '!\\[a] b'];

  test.each(LITERAL)('%j is still found', async (subject) => {
    serve([msg({ id: 'it', subject, conv: 't-it' }), other()]);
    for (const args of [{ subject }, { query: subject }]) {
      const { text, meta } = await run('search-emails', args);
      expect(idsIn(text)).toEqual(['it']);
      expect(meta.searchMetadata.originalFilters).toMatchObject(args);
    }
    const grouped = await run('search-emails', {
      subject,
      groupByConversation: true,
    });
    expect(grouped.meta.conversationCount).toBe(1);
    const { meta } = await run('export', {
      target: 'messages',
      searchQuery: { subject },
      outputDir: fs.mkdtempSync(path.join(os.tmpdir(), 'oa-copied-')),
    });
    expect(meta.exported ?? meta.successful ?? meta.count).toBe(1);
  });
});

describe('two messages, one with the characters and one shown with them', () => {
  // The newer one is shown as the older one is written.
  const box = [
    msg({ id: 'as-given', subject: '&lt;b> Report', conv: 't-as-given' }),
    msg({
      id: 'behind',
      subject: '<b> Report',
      conv: 't-behind',
      date: '2026-02-01T00:00:00Z',
    }),
  ];
  const subject = '&lt;b> Report';

  test.each([[{ subject }], [{ query: subject }]])(
    'a search for %j finds the text as given',
    async (args) => {
      serve(box);
      expect(idsIn((await run('search-emails', args)).text)).toEqual([
        'as-given',
      ]);
    }
  );

  test('so does a grouped one', async () => {
    serve(box);
    const { text } = await run('search-emails', {
      subject,
      groupByConversation: true,
    });
    expect(text).toContain('`t-as-given`');
    expect(text).not.toContain('`t-behind`');
  });

  test.each([[{ searchQuery: { subject } }], [{ query: subject }]])(
    'an export of %j saves the text as given',
    async (how) => {
      serve(box);
      const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-copied-'));
      await run('export', {
        target: 'messages',
        format: 'json',
        outputDir,
        ...how,
      });
      const saved = fs
        .readdirSync(outputDir)
        .map((f) => fs.readFileSync(path.join(outputDir, f), 'utf8'));
      expect(saved.map((file) => JSON.parse(file).id)).toEqual(['as-given']);
    }
  );
});

describe('requests', () => {
  const TEXTS = ['Q3 &lt;3', 'a &lt; b', '[a]\\: b', '&amp;lt;b', 'a \\[b]'];

  test.each(TEXTS)('%j is sent once, as given', async (subject) => {
    const calls = serve([other()]);
    await run('search-emails', { subject });
    expect(calls).toHaveLength(1);
    expect(calls[0].$filter).toContain(`contains(subject, '${subject}')`);
  });

  test('nothing found either way says so, and what was tried', async () => {
    const calls = serve([other()]);
    const { text, meta } = await run('search-emails', { subject: '&lt;b> x' });
    expect(text).toMatch(/^No emails found matching your filters/);
    expect(meta.returned).toBe(0);
    expect(calls.map((c) => /subject, '(.*)'/.exec(c.$filter)[1])).toEqual([
      '&lt;b> x',
      '<b> x',
    ]);
    expect(meta.searchMetadata.originalFilters.subject).toBe('&lt;b> x');
  });

  test('a failure in the first search is not lost', async () => {
    const down = Object.assign(new Error('API call failed with status 500: '), {
      status: 500,
    });
    const box = [msg({ id: 'it', subject: '<b> x' })];
    serve(box, { fail: (n) => (n < 1 ? down : null) });
    const found = await run('search-emails', { subject: '&lt;b> x' });
    expect(idsIn(found.text)).toEqual(['it']);
    expect(found.meta.searchMetadata.incomplete).toBe(true);
  });

  test.each([false, true])(
    'mail the second search left unread is not lost (grouped: %s)',
    async (groupByConversation) => {
      const many = Array.from({ length: 600 }, (_, i) =>
        msg({ id: `m${i}`, i, subject: '<EXTERNAL> Q3', to: 'ann@example.com' })
      );
      serve(many);
      const { text } = await run('search-emails', {
        subject: '&lt;EXTERNAL> Q3',
        to: 'bob@example.com',
        groupByConversation,
      });

      expect(text).toMatch(/older mail was not checked/);
      expect(text).not.toContain('Every message there was checked');
    }
  );

  test('nor is what a `query` found but could not check to the end', async () => {
    serve(
      Array.from({ length: 600 }, (_, i) =>
        msg({ id: `m${i}`, i, body: '<EXTERNAL> Q3', isRead: true })
      )
    );
    const { text, meta } = await run('search-emails', {
      query: '&lt;EXTERNAL> Q3',
      unreadOnly: true,
    });

    expect(meta.returned).toBe(0);
    expect(meta.searchMetadata.partialCoverage).toBe(true);
    expect(meta.searchMetadata.originalFilters.query).toBe('&lt;EXTERNAL> Q3');
    expect(text).toMatch(/\b250\b/);
  });

  /** 600 read messages with `body`, a day apart from day `from` on. */
  const many = (body, from) =>
    Array.from({ length: 600 }, (_, i) =>
      msg({ id: `${from}-${i}`, body, date: day(from + i) })
    );
  const SHOWN = '&lt;EXTERNAL> Q3';
  const STORED = '<EXTERNAL> Q3';
  /** The two searches read different mail, at most 250 messages each. */
  const unread = () =>
    run('search-emails', { query: SHOWN, unreadOnly: true, count: 50 });
  const endOf = (from) => day(from + 350).replace('.000Z', 'Z');

  test.each([
    [3000, 1000],
    [1000, 3000],
  ])(
    'both stopped early: the date to go on from skips nothing (%i, %i)',
    async (given, stored) => {
      serve([...many(SHOWN, given), ...many(STORED, stored)]);
      const { text, meta } = await unread();

      expect(meta.returned).toBe(0);
      expect(meta.searchMetadata.partialCoverage).toBe(true);
      expect(text).toContain(endOf(3000));
      expect(text).not.toContain(endOf(1000));
    }
  );

  test.each([
    ['first', '&lt;'],
    ['second', '<EXT'],
  ])(
    'the %s failed, the second has more: no date is given',
    async (_, words) => {
      const down = Object.assign(
        new Error('API call failed with status 500: '),
        {
          status: 500,
        }
      );
      serve(many(STORED, 1000), {
        fail: (_n, { $search }) => ($search?.includes(words) ? down : null),
      });
      const { text, meta } = await run('search-emails', {
        query: SHOWN,
      });

      expect(meta.returned).toBeGreaterThan(0);
      expect(meta.searchMetadata.incomplete).toBe(true);
      expect(meta).not.toHaveProperty('nextReceivedBefore');
      expect(text).not.toContain('receivedBefore: "');
    }
  );

  test('the first stopped early, the second found something: both are said', async () => {
    const it = msg({
      id: 'it',
      body: STORED,
      date: day(4000),
      isRead: false,
    });
    serve([...many(SHOWN, 1000), it]);
    const { text, meta } = await unread();

    expect(idsIn(text)).toEqual(['it']);
    expect(text).toMatch(/exactly as given didn't reach all mail/);
    expect(text).toContain(endOf(1000));
    expect(meta.searchMetadata.partialCoverage).toBe(true);
    expect(meta.searchMetadata.originalFilters.query).toBe(SHOWN);
  });

  test('a `searchExpression` is sent as written', async () => {
    const calls = serve([other()]);
    await run('search-emails', { searchExpression: 'invoice &lt;b>' });
    expect(calls.map((c) => c.$search)).toEqual(['"invoice &lt;b>"']);
  });
});
