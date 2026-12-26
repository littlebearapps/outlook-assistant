/**
 * Bulk message changes through Graph `$batch` (#245): `update-email`
 * flag/unflag/complete, `apply-category` and `folders` move. They sent one
 * request per message, one after another.
 *
 * Whole calls through the dispatcher and the real Graph client, against a
 * local server that takes the batches apart. The client's own rules (retries,
 * limits, cancelling) are in test/utils/graph-api-batch.test.js.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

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
const SECRET = 'secret body text';

let stub;
let server;
/** What each message has: its categories. */
let mailbox;
/** Failures by `METHOD id`. */
let failures;

const idOf = (p) => /messages\/([^/]+)/.exec(p)?.[1];
const failure = (status, code, headers) => ({
  status,
  headers,
  body: { error: { code, message: SECRET } },
});

/** A small mailbox: reads and writes categories, and moves with a new ID. */
function answerOne({ method, path: p, body }) {
  const id = idOf(p);
  if (!id) return { status: 200, body: { id: 'F1', displayName: 'Done' } };
  const planned = failures[`${method} ${id}`];
  if (planned) return planned === 'missing' ? {} : planned;
  if (method === 'GET') {
    return { status: 200, body: { id, categories: mailbox[id] ?? [] } };
  }
  if (method === 'POST') return { status: 201, body: { id: `new-${id}` } };
  if (body.categories) mailbox[id] = body.categories;
  return { status: 200, body: { id } };
}

beforeEach(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('t');
  config.USE_TEST_MODE = false;
  config.GRAPH_API_ENDPOINT = ENDPOINT;
  mailbox = {};
  failures = {};
  server = answerEach((request) => answerOne(request));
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
const many = (count) => Array.from({ length: count }, (_, i) => `m${i + 1}`);
const sizes = () => server.batches.map((b) => b.length);
const sentAlone = (method) =>
  stub.requests.filter((r) => r.method === method && r.path !== '$batch');

/** Each bulk action, as a function of the message IDs. */
const BULK = {
  flag: ['update-email', (ids) => ({ action: 'flag', ids })],
  unflag: ['update-email', (ids) => ({ action: 'unflag', ids })],
  complete: ['update-email', (ids) => ({ action: 'complete', ids })],
  set: ['apply-category', (messageIds) => ({ messageIds, categories: ['X'] })],
  add: [
    'apply-category',
    (messageIds) => ({ action: 'add', messageIds, categories: ['X'] }),
  ],
  remove: [
    'apply-category',
    (messageIds) => ({ action: 'remove', messageIds, categories: ['X'] }),
  ],
  move: [
    'folders',
    (ids) => ({
      action: 'move',
      emailIds: ids.join(','),
      targetFolderId: 'F1',
    }),
  ],
};
const bulk = (action, ids) => run(BULK[action][0], BULK[action][1](ids));
const readsFirst = (action) => action === 'add' || action === 'remove';

/** The IDs reported as done and as failed, whatever the tool calls them. */
const reported = ({ _meta }) => ({
  done: (_meta.results ?? _meta.moved).map((r) => r.id ?? r.oldId),
  failed: (_meta.errors ?? _meta.failed).map((r) => r.id),
});

describe.each(Object.keys(BULK))('%s', (action) => {
  const write = action === 'move' ? 'POST' : 'PATCH';

  test('45 messages take batches of 20, 20 and 5', async () => {
    const result = await bulk(action, many(45));
    expect(result.isError).toBeFalsy();
    expect(reported(result)).toEqual({ done: many(45), failed: [] });
    expect(sizes()).toEqual(
      readsFirst(action) ? [20, 20, 20, 20, 5, 5] : [20, 20, 5]
    );
    expect(sentAlone(write)).toEqual([]);
  });

  test('one message is a plain request', async () => {
    const result = await bulk(action, ['m1']);
    expect(reported(result)).toEqual({ done: ['m1'], failed: [] });
    expect(server.batches).toEqual([]);
    expect(sentAlone(write)).toHaveLength(1);
  });

  test('mixed answers: each ID is reported once, in the order given', async () => {
    failures = {
      [`${write} gone`]: failure(404, 'ErrorItemNotFound'),
      [`${write} busy`]: failure(429, 'TooManyRequests', {
        'Retry-After': '120',
      }),
      [`${write} lost`]: 'missing',
    };
    const result = await bulk(action, ['m1', 'gone', 'busy', 'm2', 'lost']);
    expect(result.isError).toBeFalsy();
    expect(reported(result)).toEqual({
      done: ['m1', 'm2'],
      failed: ['gone', 'busy', 'lost'],
    });
    const text = textOf(result);
    expect(text).toMatch(/404 ErrorItemNotFound/);
    expect(text).toMatch(/429 TooManyRequests/);
    expect(text).toMatch(/may or may not have been made/);
    expect(text).toMatch(/wait 120 seconds/);
    expect(text).toMatch(/Check whether the change was made/);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  test('every message failed: an error', async () => {
    for (const id of ['a', 'b']) {
      failures[`${write} ${id}`] = failure(404, 'ErrorItemNotFound');
    }
    const result = await bulk(action, ['a', 'b']);
    expect(result.isError).toBe(true);
    expect(reported(result)).toEqual({ done: [], failed: ['a', 'b'] });
    expect(textOf(result)).toMatch(/^Couldn't .* any of the 2 /);
  });

  test('the whole batch fails: an error naming the status', async () => {
    const answer = stub.answer;
    stub.answer = (req, res) => {
      if (req.path !== '$batch') return answer(req, res);
      res.writeHead(500);
      return res.end(SECRET);
    };
    const result = await bulk(action, ['a', 'b']);
    expect(result.isError).toBe(true);
    expect(reported(result)).toEqual({ done: [], failed: ['a', 'b'] });
    expect(textOf(result)).toMatch(/500 InternalServerError/);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  test('an ID with a slash is refused by itself', async () => {
    const result = await bulk(action, ['a/b', 'm1', 'm2']);
    expect(reported(result)).toEqual({ done: ['m1', 'm2'], failed: ['a/b'] });
    expect(textOf(result)).toMatch(/slash or backslash/);
    expect(stub.requests.every((r) => !r.path.includes('a/b'))).toBe(true);
  });

  test('a repeated ID is reported each time', async () => {
    const result = await bulk(action, ['m1', 'm2', 'm1']);
    expect(reported(result).done).toEqual(['m1', 'm2', 'm1']);
  });
});

describe('apply-category reads before it writes', () => {
  test('add keeps, and remove leaves, what each message has', async () => {
    mailbox = { m1: ['Red'], m2: ['X', 'Blue'], m3: [] };
    const added = await bulk('add', ['m1', 'm2', 'm3']);
    expect(added._meta.results.map((r) => r.categories)).toEqual([
      ['Red', 'X'],
      ['X', 'Blue'],
      ['X'],
    ]);
    expect(mailbox).toEqual({
      m1: ['Red', 'X'],
      m2: ['X', 'Blue'],
      m3: ['X'],
    });
    await bulk('remove', ['m3', 'm2', 'm1']);
    expect(mailbox).toEqual({ m1: ['Red'], m2: ['Blue'], m3: [] });
  });

  const UNREADABLE = [
    ['failed', () => failure(404, 'ErrorItemNotFound')],
    ['is missing', () => 'missing'],
    ['has no categories', () => ({ status: 200, body: { id: 'bad' } })],
    ['is empty', () => ({ status: 200, body: null })],
  ];
  test.each(UNREADABLE)(
    'a message whose read %s is not written',
    async (_label, make) => {
      mailbox = { m1: ['Red'], bad: ['Keep'], m2: ['Blue'] };
      failures['GET bad'] = make();
      for (const action of ['add', 'remove']) {
        const result = await bulk(action, ['m1', 'bad', 'm2']);
        expect(reported(result)).toEqual({
          done: ['m1', 'm2'],
          failed: ['bad'],
        });
        // Nothing was sent that could have changed it.
        expect(textOf(result)).not.toMatch(/may or may not/);
      }
      expect(mailbox.bad).toEqual(['Keep']);
    }
  );
});

test('a move reports the new ID of the right message', async () => {
  failures['POST m3'] = failure(404, 'ErrorItemNotFound');
  const ids = many(25);
  const { _meta } = await bulk('move', ids);
  expect(_meta.moved).toEqual(
    ids
      .filter((id) => id !== 'm3')
      .map((id) => ({ oldId: id, newId: `new-${id}` }))
  );
});

test('a shared mailbox is in every sub-request', async () => {
  config.SHARED_MAILBOX_MODE = 'readwrite';
  for (const action of Object.keys(BULK)) {
    const [tool, args] = BULK[action];
    await run(tool, { ...args(['m1', 'm2']), sharedMailbox: 'team@x.com' });
  }
  const paths = server.batches.flat().map((r) => r.path);
  expect(paths).toHaveLength(18);
  for (const p of paths) {
    expect(p).toMatch(/^users\/team@x\.com\/messages\/m[12](\/move)?$/);
  }
});

test('they work in test mode', async () => {
  config.USE_TEST_MODE = true;
  for (const action of Object.keys(BULK)) {
    const result = await bulk(action, ['m1', 'm2', 'm3']);
    expect({ action, isError: result.isError }).toEqual({
      action,
      isError: undefined,
    });
    expect(reported(result)).toEqual({ done: many(3), failed: [] });
  }
  expect(stub.requests).toEqual([]);
});

describe('what the text says about `$batch` is what is sent', () => {
  /** Calls with several messages: every tool that takes a list of them. */
  const LISTS = {
    'update-email': () => bulk('flag', many(2)),
    'apply-category': () => bulk('set', many(2)),
    folders: () => bulk('move', many(2)),
    export: async () => {
      const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-bulk-'));
      const args = { target: 'messages', format: 'json', outputDir };
      await run('export', { ...args, emailIds: many(2) });
      fs.rmSync(outputDir, { recursive: true, force: true });
    },
  };
  const claimsBatch = (tool) => {
    const { description, inputSchema } = tool;
    return JSON.stringify([description, inputSchema]).includes('$batch');
  };

  test('only tools checked here mention it', () => {
    const mention = TOOLS.filter(claimsBatch).map((tool) => tool.name);
    expect(Object.keys(LISTS)).toEqual(expect.arrayContaining(mention));
  });

  test.each(Object.keys(LISTS))('%s', async (name) => {
    await LISTS[name]();
    expect(stub.requests.length).toBeGreaterThan(0);
    expect(claimsBatch(TOOLS.find((t) => t.name === name))).toBe(
      server.batches.length > 0
    );
  });
});
