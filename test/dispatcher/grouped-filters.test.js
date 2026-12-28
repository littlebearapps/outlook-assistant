/**
 * #531: `groupByConversation` applies every search filter as an ordinary
 * search does, or refuses it by name, and says what it did not read. Every
 * call goes through the dispatcher, to a fake Graph that keeps the rules
 * measured on a personal mailbox and returns only the fields asked for.
 */
jest.mock('../../utils/graph-api');

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const config = require('../../config');
const { makeGraph, msg, day } = require('../helpers/fake-graph');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox();

const dispatch = createRequestHandler(TOOLS);
const call = async (args) => {
  const result = await dispatch({
    method: 'tools/call',
    params: { name: 'search-emails', arguments: args },
    id: 1,
  });
  return {
    text: result.content[0].text,
    isError: Boolean(result.isError),
    meta: result._meta,
  };
};
const grouped = (args) => call({ ...args, groupByConversation: true });

/** Serve `box` to every message read. Returns the requests made. */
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

let signIn;
beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  signIn = jest
    .spyOn(tokenStorage, 'getValidAccessToken')
    .mockResolvedValue('token');
});
afterEach(() => jest.restoreAllMocks());

/** A message alone in its thread: the thread is `t-` and its ID. */
const mail = (id, o = {}) => msg({ id, conv: `t-${id}`, ...o });
const threads = (text) =>
  [...text.matchAll(/\*\*Conversation ID\*\*: `t-([^`]+)`/g)]
    .map((m) => m[1])
    .sort();
const messages = (text) =>
  [...text.matchAll(/ID: `([^`]+)`/g)].map((m) => m[1]).sort();
const number = (text, label) =>
  Number(new RegExp(`\\*\\*${label}\\*\\*: (\\d+)`).exec(text)?.[1]);

describe('free text and KQL are refused by name before sign-in', () => {
  const NAMES = ['query', 'searchExpression', 'kqlQuery'];

  test.each(NAMES)('%s', async (name) => {
    serve([mail('a')]);
    const { text, isError } = await grouped({ [name]: 'invoice' });

    expect(isError).toBe(true);
    expect(text).toContain(`\`${name}\``);
    expect(text).toMatch(/\n\nNext step: /);
    expect(signIn).not.toHaveBeenCalled();
    expect(graph.callGraphAPI).not.toHaveBeenCalled();
    expect(graph.callGraphAPIPaginated).not.toHaveBeenCalled();
  });

  test('two are both named', async () => {
    const { text } = await grouped({ query: 'a', searchExpression: 'b' });
    expect(text).toContain('`query`');
    expect(text).toContain('`searchExpression`');
  });

  test.each(NAMES.flatMap((n) => ['', '  ', null].map((v) => [n, v])))(
    '%s %j counts as left out',
    async (name, value) => {
      serve([mail('a')]);
      const { text, isError } = await grouped({ [name]: value });
      expect(isError).toBe(false);
      expect(threads(text)).toEqual(['a']);
    }
  );
});

test.each([[{}], [{ searchAllFolders: true }], [{ folder: 'Projects' }]])(
  'a shared mailbox is refused before sign-in when the setting is off, %j',
  async (args) => {
    jest.replaceProperty(config, 'SHARED_MAILBOX_MODE', 'off');
    serve([mail('a')]);
    const { text, isError } = await grouped({
      ...args,
      sharedMailbox: 'team@example.com',
    });

    expect(isError).toBe(true);
    expect(text).toContain('OUTLOOK_SHARED_MAILBOX');
    expect(signIn).not.toHaveBeenCalled();
    expect(graph.callGraphAPI).not.toHaveBeenCalled();
    expect(graph.callGraphAPIPaginated).not.toHaveBeenCalled();
  }
);

describe('the same threads as an ordinary search', () => {
  const BOX = [
    mail('alice', { date: day(9), subject: 'Hello', att: true }),
    mail('bob', {
      date: day(8),
      subject: 'Invoice 7',
      from: 'bob@example.com',
      fromName: 'Bob B',
      isRead: false,
    }),
    mail('bbob', {
      date: day(7),
      subject: 'Your INVOICE',
      from: 'bbob@example.com',
      fromName: 'BB',
      att: true,
      isRead: false,
    }),
    mail('sub', {
      date: day(6),
      subject: 'Other',
      from: 'bob@mail.example.com',
      fromName: 'Robert',
      to: 'bob@example.com',
      toName: 'Bob B',
    }),
    mail('to-bbob', {
      date: day(5),
      from: 'x@other.org',
      fromName: 'X',
      to: 'bbob@example.com',
      toName: 'BB',
    }),
    mail('to-sub', {
      date: day(4),
      from: 'booking@other.org',
      fromName: 'Booking.com',
      to: 'bob@mail.example.com',
      toName: 'Robert',
      isRead: false,
    }),
    mail('junk', {
      date: day(3),
      from: 'bob@example.com',
      fromName: 'Bob B',
      subject: 'Invoice',
      folder: 'junkemail',
      isRead: false,
      att: true,
    }),
  ];
  const TABLE = [
    [{ from: 'bob@example.com' }],
    [{ from: 'BOB@Example.com' }],
    [{ from: '@example.com' }],
    [{ from: 'example.com' }],
    [{ from: '@bob@example.com' }],
    [{ from: 'Bob' }],
    [{ from: 'Booking.com' }],
    [{ from: 'nobody@example.com' }],
    [{ to: 'bob@example.com' }],
    [{ to: '@example.com' }],
    [{ to: 'mail.example.com' }],
    [{ to: 'Robert' }],
    [{ to: 'nobody@example.com' }],
    [{ subject: 'invoice' }],
    [{ subject: 'nothing like it' }],
    [{ from: 'bob@example.com', to: 'me@live.com' }],
    [{ from: '@example.com', subject: 'invoice' }],
    [{ to: 'bob@example.com', receivedAfter: day(5) }],
    [{ unreadOnly: true }],
    [{ hasAttachments: true }],
    [{ hasAttachments: true, unreadOnly: true }],
    [{ hasAttachments: true, receivedAfter: day(8) }],
    [{ hasAttachments: true, receivedBefore: day(8) }],
    [{ unreadOnly: true, receivedAfter: day(5), receivedBefore: day(7) }],
    [{ to: 'me@live.com', hasAttachments: true }],
    [{ to: 'bob@example.com', unreadOnly: true }],
    [{ searchAllFolders: true }],
    [{ searchAllFolders: true, unreadOnly: true }],
    [{ searchAllFolders: true, folder: 'sent', from: 'bob@example.com' }],
    [{ folder: 'junkemail', hasAttachments: true }],
    [{ sharedMailbox: 'team@example.com', searchAllFolders: true }],
    [{ hasAttachments: false, unreadOnly: false, searchAllFolders: false }],
    [{ from: '', to: '', subject: '', folder: '', receivedAfter: '' }],
    [{ from: null, unreadOnly: null, hasAttachments: null, folder: null }],
  ];
  const ACCOUNTS = [
    ['personal', {}],
    ['Microsoft 365', { lambdaOk: true }],
    ['a Graph that refuses the sorted filter', { noSort: true }],
  ];

  describe.each(ACCOUNTS)('%s', (_name, opts) => {
    test.each(TABLE)('%j', async (args) => {
      serve(BOX, opts);
      const plain = await call({ ...args, count: 50 });
      const threaded = await grouped({ ...args, count: 50 });

      expect(threaded.isError).toBe(false);
      expect(threads(threaded.text)).toEqual(messages(plain.text));
    });
  });

  // Graph's filter finds nothing, so both go on to the local match.
  test.each(ACCOUNTS)('only a longer address, %s', async (_name, opts) => {
    serve([mail('longer', { to: 'bbob@example.com' }), mail('a')], opts);
    const args = { to: 'bob@example.com' };
    expect(messages((await call(args)).text)).toEqual(['longer']);
    expect(threads((await grouped(args)).text)).toEqual(['longer']);
  });

  test('the table finds something, and not everything', async () => {
    serve(BOX);
    const plain = await call({ from: '@example.com' });
    expect(messages(plain.text)).toEqual(['alice', 'bbob', 'bob', 'sub']);
    const all = await call({ searchAllFolders: true });
    expect(messages(all.text)).toHaveLength(BOX.length);
  });

  test('`searchAllFolders` reads the whole of the right mailbox', async () => {
    const calls = serve(BOX);
    await grouped({ searchAllFolders: true });
    await grouped({
      searchAllFolders: true,
      sharedMailbox: 'team@example.com',
    });
    expect(calls.map((c) => c.endpoint)).toEqual([
      'me/messages',
      'users/team@example.com/messages',
    ]);
  });
});

describe('older mail', () => {
  /** `n` messages, one a day, the newest first in the box. */
  const filler = (n, o = {}) =>
    Array.from({ length: n }, (_, i) =>
      mail(`f${i}`, { date: day(100 + i), conv: 't-filler', ...o })
    );
  const PARTIAL = /\bolder\b/i;

  test.each([
    [{ subject: 'invoice' }],
    [{ from: 'bob@example.com' }],
    [{ hasAttachments: true }],
    [{ unreadOnly: true }],
  ])('%j finds a match behind 250 newer messages', async (args) => {
    const calls = serve([
      ...filler(250),
      mail('old', {
        date: day(1),
        subject: 'Invoice',
        from: 'bob@example.com',
        isRead: false,
        att: true,
      }),
    ]);
    const { text } = await grouped(args);

    expect(threads(text)).toEqual(['old']);
    expect(text).not.toMatch(PARTIAL);
    expect(calls).toHaveLength(1);
  });

  test('`to` finds one behind 250, as the ordinary scan does', async () => {
    serve([...filler(250), mail('old', { date: day(1), to: 'bob@x.com' })]);
    const { text } = await grouped({ to: 'bob@x.com' });
    expect(threads(text)).toEqual(['old']);
    expect(text).not.toMatch(PARTIAL);
  });

  test('`to` beyond the scan limit: nothing found, and it says so', async () => {
    const calls = serve([
      ...filler(600),
      mail('old', { date: day(1), to: 'bob@x.com' }),
    ]);
    const { text, meta } = await grouped({ to: 'bob@x.com' });

    expect(threads(text)).toEqual([]);
    expect(text).toMatch(/500/);
    expect(text).toMatch(PARTIAL);
    expect(text).toMatch(/receivedBefore/);
    expect(number(text, 'Total Messages Scanned')).toBe(500);
    expect(meta.totalMessagesScanned).toBe(500);
    // The refused recipient filter, then the scan: never one page of 50 a time.
    expect(calls.length).toBeLessThanOrEqual(3);

    const next = await grouped({
      to: 'bob@x.com',
      receivedBefore: meta.nextReceivedBefore,
    });
    expect(threads(next.text)).toEqual(['old']);
  });

  test('a plain listing says when it did not read the whole folder', async () => {
    const box = [...filler(200), mail('old', { date: day(1) })];
    const calls = serve(box);
    const { text, meta } = await grouped({});

    expect(threads(text)).not.toContain('old');
    expect(text).toMatch(PARTIAL);
    // The oldest message read, exactly, so the next call can start there.
    expect(meta.nextReceivedBefore).toBe('2015-04-11T00:00:00Z');
    expect(text).toContain('2015-04-11T00:00:00Z');
    expect(calls).toHaveLength(1);

    const next = await grouped({ receivedBefore: meta.nextReceivedBefore });
    expect(threads(next.text)).toContain('old');
  });

  // Threads come back with their older messages, not only the last email.
  test.each([
    ['more threads than `count`', 2],
    ['mail that was not read', 50],
  ])(
    'paging back says a conversation may be listed again: %s',
    async (_l, count) => {
      serve([
        mail('both', { date: day(900) }),
        ...filler(count === 2 ? 0 : 200),
        ...['x', 'y'].map((id, i) => mail(id, { date: day(50 - i) })),
        mail('earlier', { date: day(1), conv: 't-both' }),
      ]);
      const { text, meta } = await grouped({ count });
      expect(threads(text)).toContain('both');
      expect(text).toContain(
        `\`receivedBefore: "${meta.nextReceivedBefore}"\` (UTC; that second is included, and a conversation listed here appears again if it has a message from then or earlier)`
      );
      expect(text).not.toContain('the last email');

      const next = await grouped({ receivedBefore: meta.nextReceivedBefore });
      expect(threads(next.text)).toContain('both');
    }
  );

  test('a later page that fails keeps what was read, and says so', async () => {
    const error = {
      message: 'API call failed with status 503: {}',
      status: 503,
    };
    serve([...filler(400), mail('new', { date: day(900), to: 'bob@x.com' })], {
      failPage: (n) => (n === 1 ? { page: 1, error } : null),
    });
    const { text, isError } = await grouped({ to: 'bob@x.com' });

    expect(isError).toBe(false);
    expect(threads(text)).toEqual(['new']);
    expect(text).toMatch(/503/);
    expect(text).toMatch(/may be (?:missing|incomplete)/i);
  });

  test('a folder of exactly 200 was read whole, in one request', async () => {
    const calls = serve(filler(200));
    const { text, meta } = await grouped({});
    expect(number(text, 'Total Messages Scanned')).toBe(200);
    expect(text).not.toMatch(PARTIAL);
    expect(meta.nextReceivedBefore).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  test('threads left out by `count` are counted', async () => {
    serve(
      Array.from({ length: 30 }, (_, i) => mail(`m${i}`, { date: day(i) }))
    );
    const { text, meta } = await grouped({ count: 5 });
    expect(threads(text)).toHaveLength(5);
    expect(text).toMatch(/\*\*Conversations\*\*: 5 of 30/);
    expect(text).toMatch(/raise `count`/i);
    expect(meta.conversationCount).toBe(5);
    expect(meta.conversationsMatched).toBe(30);
  });

  test.each([
    [1, /To list them, raise `count` \(up to 50\)\./],
    // At the maximum: the second before, saying what that leaves out (#530)
    [50, /To list them, narrow the filters, or set .* skips any others/],
  ])(
    '%i thread(s) ending in one second give no paging date',
    async (count, step) => {
      serve(Array.from({ length: 60 }, (_, i) => mail(`m${i}`)));
      const { text, meta } = await grouped({ count });
      expect(text).toMatch(step);
      expect(meta).not.toHaveProperty('nextReceivedBefore');
    }
  );

  test('following the date given reaches every thread', async () => {
    // Two messages a day, so threads share an instant.
    const box = Array.from({ length: 330 }, (_, i) =>
      mail(`m${i}`, { date: day(Math.floor(i / 2)) })
    );
    serve(box);
    const seen = new Set();
    let args = { count: 50 };
    for (let calls = 0; args && calls < 20; calls++) {
      const { text, meta } = await grouped(args);
      threads(text).forEach((id) => seen.add(id));
      expect(text).not.toMatch(/raise `count`/);
      args = meta.nextReceivedBefore && {
        count: 50,
        receivedBefore: meta.nextReceivedBefore,
      };
    }
    expect(seen.size).toBe(330);
  });

  // Graph's recipient filter matches a whole address and is sent unsorted.
  test('over 200 recipient matches: those Graph gave are kept, and it says so', async () => {
    const calls = serve(
      [
        ...Array.from({ length: 202 }, (_, i) =>
          mail(`m${i}`, { date: day(i), to: 'bob@x.com' })
        ),
        ...filler(550, { date: day(900) }),
        mail('longer', { date: day(901), to: 'bbob@x.com' }),
      ],
      { lambdaOk: true }
    );
    const { text, meta } = await grouped({ to: 'bob@x.com', count: 50 });

    expect(threads(text)).toHaveLength(50);
    expect(threads(text)).not.toContain('longer');
    expect(meta).toMatchObject({
      totalMessagesScanned: 200,
      messagesMatched: 200,
      partialCoverage: true,
      unsorted: true,
    });
    expect(text).toMatch(/Partial coverage.*does not sort/);
    expect(text).toMatch(/`receivedAfter` and `receivedBefore` around/);
    expect(text).not.toContain('newest messages');
    // Going back from here would skip whatever Graph left out.
    expect(meta).not.toHaveProperty('nextReceivedBefore');
    expect(calls).toHaveLength(1);
  });

  test('no date is given when Graph refuses date filters', async () => {
    serve(filler(600), { noSort: true });
    const { text, meta } = await grouped({
      subject: 'invoice',
      receivedAfter: day(1),
    });
    expect(text).toMatch(PARTIAL);
    expect(text).toContain('OUTLOOK_SEARCH_SCAN_LIMIT');
    expect(meta).not.toHaveProperty('nextReceivedBefore');
  });

  test('no match in a folder read whole does not read as an empty folder', async () => {
    serve(filler(3));
    const { text, isError } = await grouped({ subject: 'invoice' });
    expect(isError).toBe(false);
    expect(text).toMatch(/no conversations match/i);
    expect(text).toContain('`subject`');
    expect(text).toContain('Every message there was checked.');
    expect(text).not.toMatch(PARTIAL);
  });
});

test.each([
  [401, 'UNAUTHORIZED', /auth/i],
  [403, 'API call failed with status 403: {}', /403/],
  [503, 'API call failed with status 503: {}', /503/],
])('a %i on the only request is an error', async (status, message, says) => {
  serve([mail('a')], {
    fail: () => Object.assign(new Error(message), { status }),
  });
  for (const args of [{}, { to: 'bob@x.com' }, { unreadOnly: true }]) {
    const { text, isError } = await grouped(args);
    expect(isError).toBe(true);
    expect(text).toMatch(says);
  }
});

describe('the counts', () => {
  test('messages read and messages matched are separate', async () => {
    serve([
      mail('a', { to: 'bob@x.com', date: day(3) }),
      mail('b', { date: day(2) }),
      mail('c', { date: day(1) }),
    ]);
    const { text, meta } = await grouped({ to: 'bob@x.com' });
    expect(number(text, 'Total Messages Scanned')).toBe(3);
    expect(number(text, 'Messages Matched')).toBe(1);
    expect(meta).toMatchObject({ totalMessagesScanned: 3, messagesMatched: 1 });
  });

  test('`maxResults` is another name for `count`, as in a search', async () => {
    serve([mail('a', { date: day(2) }), mail('b', { date: day(1) })]);
    expect(threads((await grouped({ maxResults: 1 })).text)).toEqual(['a']);
    expect(threads((await grouped({ maxResults: 0 })).text)).toHaveLength(2);
  });
});

describe('participants', () => {
  const people = (text) => /\*\*Participants\*\*: (.*)/.exec(text)[1];
  const SELF = { from: 'me@live.com', fromName: 'Me' };

  test('Sent Items shows who each thread is with', async () => {
    serve([mail('s', { ...SELF, to: 'bob@example.com', toName: 'Bob' })]);
    const { text } = await grouped({ folder: 'sent' });
    expect(people(text)).toBe('me@live.com, bob@example.com');
  });

  test('each once whatever the case, senders before recipients', async () => {
    serve([
      mail('1', { ...SELF, to: 'Bob@Example.com', date: day(2), conv: 't-x' }),
      mail('2', {
        from: 'bob@example.com',
        to: 'ME@live.com',
        date: day(1),
        conv: 't-x',
      }),
      mail('3', {
        ...SELF,
        to: 'carol@example.com',
        date: day(0),
        conv: 't-x',
      }),
    ]);
    const { text } = await grouped({});
    expect(people(text).toLowerCase()).toBe(
      'me@live.com, bob@example.com, carol@example.com'
    );
  });
});

test('the description names what grouping applies and refuses', () => {
  const { groupByConversation, maxResults } = TOOLS.find(
    (t) => t.name === 'search-emails'
  ).inputSchema.properties;
  for (const name of [
    ...['from', 'to', 'subject', 'hasAttachments', 'unreadOnly'],
    ...['receivedAfter', 'receivedBefore', 'searchAllFolders', 'folder'],
    ...['query', 'searchExpression', 'kqlQuery'],
  ]) {
    expect(groupByConversation.description).toContain(`\`${name}\``);
  }
  // Neither limit nor order holds for every `to` search.
  expect(groupByConversation.description).toMatch(
    /`to`.*over 200 matches.*no set order.*newest may be missing/
  );
  expect(groupByConversation.description).toMatch(
    /newest 500.*every match among them/
  );
  expect(maxResults.description).not.toMatch(/deltaMode only/);
  expect(maxResults.description).toContain('`count`');
});
