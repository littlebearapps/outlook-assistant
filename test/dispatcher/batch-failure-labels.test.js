/**
 * Which messages of a bulk change failed, and why (#542): the text named each
 * by the first 20 characters of its ID, the same for every message of a
 * mailbox, and listed only the first few of many.
 *
 * Whole calls through the dispatcher and the real Graph client, against a
 * local server that takes the batches apart.
 */
const config = require('../../config');
const {
  ENDPOINT,
  startGraphStub,
  answerEach,
} = require('../helpers/graph-stub');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');

const call = createRequestHandler(TOOLS);
const original = { ...config };

let stub;
let server;
/** Answers by ID: `[status, code]`, or a function of how often it was sent. */
let failing;

const idOf = (path) => /messages\/([^/]+)/.exec(path)?.[1];

function answerOne({ method, path }, times) {
  const id = idOf(path);
  if (!id) {
    return { status: 200, body: { id: 'F1', displayName: 'Done', value: [] } };
  }
  const planned = failing[id];
  const answer =
    typeof planned === 'function' ? planned(method, times) : planned;
  if (answer) {
    const [status, code, headers] = answer;
    return { status, headers, body: { error: { code, message: 'secret' } } };
  }
  if (method === 'POST') return { status: 201, body: { id: `new-${id}` } };
  return {
    status: 200,
    body: {
      id,
      flag: { flagStatus: 'flagged' },
      categories: [],
      '@odata.etag': 'W/"1"',
    },
  };
}

beforeEach(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('t');
  config.USE_TEST_MODE = false;
  config.GRAPH_API_ENDPOINT = ENDPOINT;
  failing = {};
  server = answerEach(answerOne);
  stub = await startGraphStub(server);
});

afterEach(async () => {
  await stub.stop();
  Object.assign(config, original);
  jest.restoreAllMocks();
});

const run = (name, args) =>
  call({ method: 'tools/call', params: { name, arguments: args }, id: 1 });
const textOf = (result) => result.content[0].text;

/** IDs as one mailbox has them: alike until the last characters. */
const ID = (n) => `AAMkAGR0${'x'.repeat(130)}${String(n).padStart(4, '0')}=`;
const many = (count) => Array.from({ length: count }, (_, i) => ID(i + 1));

const NOT_FOUND = [404, 'ErrorItemNotFound'];
const DENIED = [403, 'ErrorAccessDenied'];
const failAt = (positions, answer = NOT_FOUND) => {
  for (const n of positions) failing[ID(n)] = answer;
};
const range = (from, to) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

const category = (action) => [
  'apply-category',
  (messageIds) => ({ action, messageIds, categories: ['X'] }),
  'Message',
];
/** Each bulk action: its tool, its arguments, and what it calls an item. */
const BULK = {
  flag: ['update-email', (ids) => ({ action: 'flag', ids }), 'Message'],
  unflag: ['update-email', (ids) => ({ action: 'unflag', ids }), 'Message'],
  complete: ['update-email', (ids) => ({ action: 'complete', ids }), 'Message'],
  set: category('set'),
  add: category('add'),
  remove: category('remove'),
  move: [
    'folders',
    (ids) => ({
      action: 'move',
      emailIds: ids.join(', '),
      targetFolderId: 'F1',
    }),
    'Email',
  ],
};
const bulk = (action, ids) => run(BULK[action][0], BULK[action][1](ids));

describe.each(Object.keys(BULK))('%s', (action) => {
  const noun = BULK[action][2];
  const line = (n, reason = '404 ErrorItemNotFound') =>
    `- ${noun} ${n} (ID \`${ID(n)}\`): ${reason}`;
  /** The lines naming failures. */
  const failureLines = (result) =>
    textOf(result)
      .split('\n')
      .filter((l) => /: \d{3} \w+$/.test(l));

  test('some failed: each by its place and whole ID', async () => {
    failAt([2]);
    failAt([4], DENIED);
    const result = await bulk(action, many(4));

    expect(result.isError).toBeUndefined();
    expect(failureLines(result)).toEqual([
      line(2),
      line(4, '403 ErrorAccessDenied'),
    ]);
  });

  test('all failed: named the same way', async () => {
    failAt([1, 2]);
    const result = await bulk(action, many(2));

    expect(result.isError).toBe(true);
    expect(failureLines(result)).toEqual([line(1), line(2)]);
  });

  test('one message, which failed', async () => {
    failAt([1]);
    expect(failureLines(await bulk(action, [ID(1)]))).toEqual([line(1)]);
  });

  test('45 with 30 failures: ten in full, the rest by place and reason', async () => {
    failAt([1, ...range(5, 30)]);
    failAt([33, 40, 45], DENIED);
    const result = await bulk(action, many(45));

    expect(result.isError).toBeUndefined();
    expect(failureLines(result)).toEqual([
      ...[1, ...range(5, 13)].map((n) => line(n)),
      `- ${noun}s 14 to 30: 404 ErrorItemNotFound`,
      `- ${noun}s 33, 40, 45: 403 ErrorAccessDenied`,
    ]);
    expect(textOf(result)).not.toMatch(/more/);
  });

  test('45, all failed: every one can be found', async () => {
    failAt(range(1, 45));
    failAt([12], DENIED);
    const result = await bulk(action, many(45));

    expect(result.isError).toBe(true);
    expect(failureLines(result)).toEqual([
      ...range(1, 10).map((n) => line(n)),
      `- ${noun}s 11, 13 to 45: 404 ErrorItemNotFound`,
      `- ${noun} 12: 403 ErrorAccessDenied`,
    ]);
  });

  test('a repeated ID is named at each place', async () => {
    failAt([2]);
    const result = await bulk(action, [ID(2), ID(1), ID(2)]);
    expect(failureLines(result)).toEqual([
      line(2).replace(' 2 ', ' 1 '),
      line(2).replace(' 2 ', ' 3 '),
    ]);
  });

  test('sending some again keeps each place', async () => {
    const wait = { 'Retry-After': '0' };
    failing[ID(1)] = (_method, times) =>
      times === 1 ? [429, 'TooManyRequests', wait] : NOT_FOUND;
    failing[ID(3)] = (_method, times) =>
      times === 1 ? [429, 'TooManyRequests', wait] : null;
    failAt([22], DENIED);
    const result = await bulk(action, many(23));
    expect(failureLines(result)).toEqual([
      line(1),
      line(22, '403 ErrorAccessDenied'),
    ]);
  });

  test('a "." or ".." ID: only its own message fails, and Graph is not blamed', async () => {
    const result = await bulk(action, [ID(1), '..', ID(3)]);
    const text = textOf(result);

    expect(result.isError).toBeUndefined();
    expect(text).toContain(
      `- ${noun} 2 (ID \`..\`): Invalid resource path: IDs must not contain "." or ".." path segments`
    );
    expect(text).not.toContain('Graph refused');
    expect(text).toMatch(/Next step: .*\bID\b/);
  });

  test('only a ".." ID: the message is never asked about', async () => {
    const result = await bulk(action, ['..']);
    expect(result.isError).toBe(true);
    expect(textOf(result)).not.toContain('Graph refused');
    expect(stub.requests.filter((r) => /messages/.test(r.path))).toEqual([]);
    expect(server.batches).toEqual([]);
  });
});

describe('apply-category', () => {
  test('names the messages it changed the same way', async () => {
    failAt([2]);
    const text = textOf(await bulk('add', many(3)));
    expect(text).toContain(`- Message 1 (ID \`${ID(1)}\`): [X]`);
    expect(text).toContain(`- Message 3 (ID \`${ID(3)}\`): [X]`);
    expect(text).toContain(`- Message 2 (ID \`${ID(2)}\`): 404`);
  });

  test('a second read after a 412 keeps the place', async () => {
    failing[ID(2)] = (method, times) =>
      method === 'PATCH' && times === 1
        ? [412, 'ErrorIrresolvableConflict']
        : null;
    failing[ID(3)] = (method) =>
      method === 'PATCH' ? [412, 'ErrorIrresolvableConflict'] : null;
    const text = textOf(await bulk('add', many(4)));
    expect(text).toContain(`- Message 2 (ID \`${ID(2)}\`): [X]`);
    expect(text).toContain(
      `- Message 3 (ID \`${ID(3)}\`): it was changed somewhere else`
    );
  });
});

test('an ID stays on its line, whatever is in it', async () => {
  const odd = `a\`b\n- Message 9: ok${'z'.repeat(5000)}`;
  failing[odd] = NOT_FOUND;
  const text = textOf(await bulk('flag', [odd]));
  expect(text).not.toMatch(/^- Message 9/m);
  expect(text.length).toBeLessThan(1500);
});

test.each([
  ['read-email', { id: '..' }],
  ['update-email', { action: 'mark-read', id: '.' }],
  ['folders', { action: 'stats', folderId: '..' }],
  ['attachments', { action: 'list', messageId: '..' }],
  ['manage-event', { action: 'cancel', eventId: '..' }],
])(
  '%s with a "." or ".." ID does not say Graph refused it',
  async (tool, args) => {
    const result = await run(tool, args);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Invalid resource path');
    expect(textOf(result)).not.toContain('Graph refused');
    expect(textOf(result)).toContain('Next step: ');
    expect(stub.requests).toEqual([]);
  }
);
