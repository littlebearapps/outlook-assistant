/**
 * Text is never cut inside a character, and no lone surrogate leaves the
 * server (#529). A lone surrogate reaches the client as a bare `\ud83d`, which
 * strict JSON parsers refuse: the official Python MCP client dropped the whole
 * answer, so the call got no reply.
 *
 * Every call goes through the dispatcher, whose last check turns a lone
 * surrogate into U+FFFD. So the cuts are tested for U+FFFD as well: it would
 * mean a cut split a character and the last check covered for it.
 */
jest.mock('../../utils/graph-api');

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { failureReason, ownError } = require('../../utils/graph-failure');
const { fragmentProblem } = require('../../email/quoted-thread');
const { toGraphDateTimeTimeZone } = require('../../utils/datetime');
const { planReads } = require('../../calendar/list');
const { formatEmailListAsTable } = require('../../utils/response-formatter');
const { batchThrough } = require('../helpers/graph-batch');
const { mockSinglePage } = require('../helpers/graph-pages');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox();

const LONE = /\p{Surrogate}/u;
const EMOJI = '😀';
const HIGH = '\ud83d';
const LOW = '\ude00';

const dispatch = createRequestHandler(TOOLS);
const run = (name, args) =>
  dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });

/** The handler alone, without the dispatcher's last check. */
const runUnchecked = (name, args) =>
  TOOLS.find((tool) => tool.name === name).handler(args, {});

const messageOf = (fn) => {
  try {
    fn();
  } catch (error) {
    return error.message;
  }
  throw new Error('It did not throw');
};

const message = (fields) => ({
  id: 'AAMk1',
  conversationId: 'conv-1',
  subject: 'Subject',
  receivedDateTime: '2026-12-01T00:00:00Z',
  from: { emailAddress: { name: 'Ann', address: 'ann@example.com' } },
  toRecipients: [],
  ccRecipients: [],
  hasAttachments: false,
  isRead: true,
  bodyPreview: 'Preview',
  body: { contentType: 'text', content: 'Body' },
  ...fields,
});

/** Answer every read with `value`, as one item or as a list of it. */
function answerWith(value) {
  graph.callGraphAPI.mockImplementation((_token, _method, path) =>
    Promise.resolve(
      /AAMk1$|\/contacts\/|mailboxSettings/.test(path)
        ? value
        : { value: [value] }
    )
  );
  graph.callGraphAPIPaginated.mockResolvedValue({ value: [value] });
}

const notFound = () =>
  Object.assign(new Error('API call failed with status 404: x'), {
    status: 404,
    graphCode: 'ErrorItemNotFound',
  });

const replies = (fields) => ({
  status: 'alwaysEnabled',
  externalAudience: 'all',
  ...fields,
});

/** name, the longest text shown whole or the cut, and the call. */
const CUTS = [
  [
    'read-email body',
    2000,
    (text) => {
      answerWith(message({ body: { contentType: 'text', content: text } }));
      return run('read-email', { id: 'AAMk1' });
    },
  ],
  [
    'read-email HTML body at full',
    40000,
    (text) => {
      answerWith(message({ body: { contentType: 'html', content: text } }));
      return run('read-email', { id: 'AAMk1', outputVerbosity: 'full' });
    },
  ],
  [
    'read-email header value',
    57,
    (text) => {
      const header = { name: 'Received', value: text };
      answerWith(message({ internetMessageHeaders: [header] }));
      return run('read-email', { id: 'AAMk1', includeHeaders: true });
    },
  ],
  [
    'search-emails preview at full',
    97,
    (text) => {
      answerWith(message({ bodyPreview: text }));
      return run('search-emails', { outputVerbosity: 'full' });
    },
  ],
  [
    'search-emails grouped preview',
    100,
    (text) => {
      answerWith(message({ bodyPreview: text }));
      return run('search-emails', {
        groupByConversation: true,
        outputVerbosity: 'full',
      });
    },
  ],
  [
    'access-shared-mailbox subject',
    40,
    (text) => {
      answerWith(message({ subject: text }));
      return run('access-shared-mailbox', { email: 'team@example.com' });
    },
  ],
  [
    'access-shared-mailbox sender',
    20,
    (text) => {
      answerWith(
        message({ from: { emailAddress: { name: text, address: 'a@b.test' } } })
      );
      return run('access-shared-mailbox', { email: 'team@example.com' });
    },
  ],
  [
    'get-mail-tips out-of-office message',
    200,
    (text) => {
      graph.callGraphAPI.mockResolvedValue({
        value: [
          {
            emailAddress: { address: 'ann@example.com' },
            automaticReplies: { message: text },
          },
        ],
      });
      return run('get-mail-tips', { recipients: 'ann@example.com' });
    },
  ],
  [
    'the headers of a message over maxSize',
    2000 - 'X-Note: '.length,
    (text) => {
      graph.callGraphAPIRaw.mockResolvedValue(
        Buffer.from(`X-Note: ${text}\r\n\r\nBody`)
      );
      return run('export', { target: 'mime', id: 'AAMk1', maxSize: 9 });
    },
  ],
  [
    'manage-contact notes in a list',
    200,
    (text) => {
      answerWith({ id: 'c1', displayName: 'Ann', personalNotes: text });
      return run('manage-contact', { action: 'list', outputVerbosity: 'full' });
    },
  ],
  [
    'manage-contact notes in full',
    40000,
    (text) => {
      answerWith({ id: 'c1', displayName: 'Ann', personalNotes: text });
      return run('manage-contact', { action: 'get', id: 'c1' });
    },
  ],
  ...['internalReplyMessage', 'externalReplyMessage'].map((field) => [
    `mailbox-settings ${field}`,
    500,
    (text) => {
      answerWith({ automaticRepliesSetting: replies({ [field]: text }) });
      return run('mailbox-settings', { action: 'get' });
    },
  ]),
  [
    'set-auto-replies message already stored',
    100,
    (text) => {
      answerWith(replies({ internalReplyMessage: text }));
      return run('mailbox-settings', {
        action: 'set-auto-replies',
        enabled: true,
      });
    },
  ],
  [
    'set-auto-replies preview',
    100,
    (text) => {
      answerWith(replies());
      return run('mailbox-settings', {
        action: 'set-auto-replies',
        enabled: true,
        internalReplyMessage: text,
        dryRun: true,
      });
    },
  ],
  [
    'a rejected searchExpression',
    300 - 'Syntax error: '.length,
    (text) => {
      const refusal = Object.assign(
        new Error(
          `API call failed with status 400: {"error":{"code":"BadRequest","message":"Syntax error: ${text}"}}`
        ),
        { status: 400, graphCode: 'BadRequest' }
      );
      const answer = (...request) =>
        JSON.stringify(request).includes('$search')
          ? Promise.reject(refusal)
          : Promise.resolve({ value: [] });
      graph.callGraphAPI.mockImplementation(answer);
      graph.callGraphAPIPaginated.mockImplementation(answer);
      return run('search-emails', { searchExpression: 'foo((' });
    },
  ],
  [
    'an unknown parameter name',
    40,
    (text) => run('read-email', { id: 'AAMk1', [text]: 1 }),
  ],
  [
    'a value not in an enum',
    40,
    (text) => run('update-email', { id: 'AAMk1', action: text }),
  ],
  [
    'an array for a comma-separated string',
    40,
    (text) => run('send-email', { to: [text], subject: 's', body: 'b' }),
  ],
  [
    'an invalid date filter',
    40,
    (text) => run('search-emails', { receivedAfter: text }),
  ],
  [
    'an invalid date-time',
    40,
    (text) => run('list-events', { startAfter: text }),
  ],
  ...[
    ['update-email', (ids) => ({ action: 'flag', ids })],
    ['apply-category', (messageIds) => ({ messageIds, categories: ['x'] })],
  ].map(([tool, args]) => [
    `${tool} message label`,
    512,
    async (text) => {
      graph.callGraphAPI.mockImplementation((_token, _method, path) =>
        decodeURIComponent(path).includes('fail')
          ? Promise.reject(notFound())
          : Promise.resolve({ value: [], categories: [] })
      );
      mockSinglePage();
      graph.callGraphAPIBatch.mockImplementation(
        batchThrough(graph.callGraphAPI)
      );
      const result = await run(tool, args([`${text}ok`, `${text}fail`]));
      if (tool === 'apply-category') {
        expect(result._meta.notInMasterList).toEqual(['x']);
      }
      return result;
    },
  ]),
];

/** Cuts the dispatcher can't reach alone, or checks before them. */
const DIRECT = [
  [
    'a failed batch item',
    199,
    (text) => failureReason(ownError(text.padEnd(260, 'c'))),
  ],
  [
    'the time working hours start',
    5,
    async (text) => {
      answerWith({ startTime: text, endTime: '17:00:00.0000000' });
      const section = 'workingHours';
      const args = { action: 'get', section };
      return (await runUnchecked('mailbox-settings', args)).content[0].text;
    },
  ],
  [
    'an unfinished tag in a quoted thread',
    20 - '<b '.length,
    (text) => fragmentProblem(`<b ${text}`),
  ],
  [
    'a due date',
    40,
    (text) => messageOf(() => toGraphDateTimeTimeZone(text, 'dueDateTime')),
  ],
  [
    'an event window',
    40,
    (text) => messageOf(() => planReads({ startAfter: text }, 0)),
  ],
  [
    'the table of a mail list',
    37,
    (text) => formatEmailListAsTable([message({ subject: text })], 'inbox'),
  ],
];

/** Filler with an emoji that starts at `at`. */
const emojiAt = (at, tail = 60) =>
  `${'a'.repeat(at)}${EMOJI}${'b'.repeat(tail)}`;

const everything = (result) => JSON.stringify(result);

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('an emoji on either side of a limit is shown whole or not at all', () => {
  test.each(CUTS)('%s', async (_name, limit, call) => {
    // From just inside the limit to just past it.
    for (let at = limit - 3; at <= limit + 1; at += 1) {
      const result = await call(emojiAt(at));
      const text = result.content.map((c) => c.text).join('\n');
      expect(text).toContain('a'.repeat(Math.min(at, limit) - 1)); // It ran
      expect(LONE.test(text)).toBe(false);
      // Neither covered up by the last check, nor escaped by JSON.stringify
      expect(everything(result)).not.toMatch(/\ufffd|\\ud83d/i);
    }
  });
});

test.each(DIRECT)('the same for %s', async (_name, limit, cut) => {
  for (let at = limit - 3; at <= limit + 1; at += 1) {
    const text = await cut(emojiAt(at));
    expect(text).toContain('a'.repeat(Math.min(at, limit) - 1));
    expect(LONE.test(text)).toBe(false);
    expect(text).not.toMatch(/\ufffd|\\ud83d/i);
  }
});

describe('marks and counts after a cut', () => {
  const read = (content, args) => {
    answerWith(message({ body: { contentType: 'text', content } }));
    return run('read-email', { id: 'AAMk1', ...args });
  };

  test.each([
    [{}, 2000],
    [{ outputVerbosity: 'full' }, 40000],
  ])('"truncated at" counts the characters shown (%j)', async (args, limit) => {
    const split = (await read(emojiAt(limit - 1), args)).content[0].text;
    const shown = (limit - 1).toLocaleString('en-AU');
    expect(split).toContain(`Body truncated at ${shown} of `);
    const plain = (await read('a'.repeat(limit + 1), args)).content[0].text;
    expect(plain).toContain(
      `Body truncated at ${limit.toLocaleString('en-AU')} of `
    );
  });

  // An emoji is one character to a reader, though it takes two of the units the
  // limit is counted in.
  test.each([
    ['😀'.repeat(1001), {}, '1,000 of 1,001'],
    [`${'😀'.repeat(500)}${'a'.repeat(1500)}`, {}, '1,500 of 2,000'],
    [emojiAt(1999), {}, '1,999 of 2,060'],
    ['a'.repeat(2061), {}, '2,000 of 2,061'],
    ['😀'.repeat(25000), { outputVerbosity: 'full' }, '20,000 of 25,000'],
  ])('both counts are in characters (%#)', async (content, args, counts) => {
    const { text } = (await read(content, args)).content[0];
    expect(text).toContain(`Body truncated at ${counts} characters.`);
  });

  test('a body too long for full verbosity still names export', async () => {
    // 25,000 characters, but over the 40,000-unit limit of a full read
    const { text } = (await read('😀'.repeat(25000))).content[0];
    expect(text).toContain('call export with target=message');
  });

  const grouped = async (bodyPreview) => {
    answerWith(message({ bodyPreview }));
    const result = await run('search-emails', {
      groupByConversation: true,
      outputVerbosity: 'full',
    });
    return /\*\*Latest Preview\*\*: (.*)/.exec(result.content[0].text)?.[1];
  };

  test('the grouped preview ends in "..." only when it was cut', async () => {
    expect(await grouped('Short note')).toBe('Short note');
    expect(await grouped('a'.repeat(100))).toBe('a'.repeat(100));
    expect(await grouped('a'.repeat(101))).toBe(`${'a'.repeat(100)}...`);
    expect(await grouped(emojiAt(99))).toBe(`${'a'.repeat(99)}...`);
    expect(await grouped(undefined)).toBeUndefined();
  });

  test('a stored reply says it was cut even when the cut came early', async () => {
    const stored = async (text) => {
      answerWith(replies({ internalReplyMessage: text }));
      const result = await run('mailbox-settings', {
        action: 'set-auto-replies',
        enabled: true,
      });
      return result.content[0].text;
    };
    expect(await stored(emojiAt(99))).toContain(`\`${'a'.repeat(99)}...\``);
    expect(await stored('a'.repeat(100))).toContain(`\`${'a'.repeat(100)}\``);
  });
});

describe('a lone surrogate that is already in the text', () => {
  // Graph cuts `bodyPreview` to a length itself.
  test.each([
    ['at the end', `Sale ${HIGH}`],
    ['a second half first', `${LOW} Sale`],
    ['in the middle', `Sa${HIGH}le`],
    ['the wrong way round', `Sa${LOW}${HIGH}le`],
  ])('from Graph, %s', async (_name, text) => {
    answerWith(
      message({
        subject: text,
        bodyPreview: text,
        from: { emailAddress: { name: text, address: 'a@b.test' } },
        body: { contentType: 'text', content: text },
      })
    );
    for (const outputVerbosity of ['minimal', 'standard', 'full']) {
      for (const [tool, args] of [
        ['read-email', { id: 'AAMk1' }],
        ['search-emails', {}],
        ['search-emails', { groupByConversation: true }],
        ['access-shared-mailbox', { email: 'team@example.com' }],
      ]) {
        const result = await run(tool, { ...args, outputVerbosity });
        expect(result.content[0].text).toContain('\ufffd');
        expect(everything(result)).not.toMatch(/\\ud/i);
      }
    }
  });

  /** One call of a tool whose handler is `handler`. */
  const callOf = (handler, args = {}) =>
    createRequestHandler([{ name: 't', handler }])({
      method: 'tools/call',
      params: { name: 't', arguments: args },
    });

  test('everything in a result, nested `_meta` and its keys included', async () => {
    const result = {
      content: [
        { type: 'text', text: 'fine 😀' },
        { type: 'text', text: `cut ${HIGH}` },
      ],
      isError: true,
      _meta: {
        list: [{ name: `${LOW}x` }, null, 3, undefined],
        [`key${HIGH}`]: true,
        nested: { deep: [[`a${HIGH}b`]] },
      },
    };
    const before = structuredClone(result);
    expect(await callOf(() => result)).toEqual({
      content: [
        { type: 'text', text: 'fine 😀' },
        { type: 'text', text: 'cut \ufffd' },
      ],
      isError: true,
      _meta: {
        list: [{ name: '\ufffdx' }, null, 3, undefined],
        'key\ufffd': true,
        nested: { deep: [['a\ufffdb']] },
      },
    });
    expect(result).toEqual(before); // The handler's own object is not changed
  });

  test('a result with nothing to repair is returned as it is', async () => {
    const result = {
      content: [{ type: 'text', text: 'héllo 😀 👩‍👩‍👧 \\ud83d \ufffd' }],
      _meta: { at: new Date(0), list: ['😀'] },
    };
    expect(await callOf(() => result)).toBe(result);
  });

  test('a handler that throws', async () => {
    const result = await callOf(() => {
      throw new Error(`Bad value ${HIGH}`);
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'Error processing tool call: Bad value \ufffd'
    );
  });

  test('arguments that are refused', async () => {
    const result = await run('read-email', { id: 'AAMk1', [`x${HIGH}`]: 1 });
    expect(result.isError).toBe(true);
    expect(everything(result)).not.toMatch(/\\ud/i);
  });

  test.each([
    ['an unknown tool', { method: 'tools/call', params: { name: `t${HIGH}` } }],
    ['an unknown method', { method: `m${HIGH}` }],
  ])('the JSON-RPC error for %s', async (_name, request) => {
    const error = await dispatch(request).catch((e) => e);
    expect([-32601, -32602]).toContain(error.code);
    expect(error.message).toMatch(/\ufffd$/);
  });

  test('the JSON-RPC error for a failure in the dispatcher', async () => {
    const broken = createRequestHandler([
      {
        get name() {
          throw new Error(`broken ${HIGH}`);
        },
      },
    ]);
    const error = await broken({ method: 'tools/list' }).catch((e) => e);
    expect(error.code).toBe(-32603);
    expect(error.message).toMatch(/broken \ufffd$/);
  });
});
