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
/** How often each message was changed: its etag. */
let versions;
/** Someone else's change, made right after a message is read. */
let afterRead;

const etagOf = (id) => `W/"${id}-${versions[id] || 0}"`;
const change = (id, categories) => {
  mailbox[id] = categories;
  versions[id] = (versions[id] || 0) + 1;
};

const idOf = (p) => /messages\/([^/]+)/.exec(p)?.[1];
const failure = (status, code, headers) => ({
  status,
  headers,
  body: { error: { code, message: SECRET } },
});

/** A small mailbox: reads and writes categories, and moves with a new ID. */
function answerOne({ method, path: p, body, headers }) {
  const id = idOf(p);
  if (!id) return { status: 200, body: { id: 'F1', displayName: 'Done' } };
  const planned = failures[`${method} ${id}`];
  if (planned) return planned === 'missing' ? {} : planned;
  if (method === 'GET') {
    const read = {
      id,
      '@odata.etag': etagOf(id),
      flag: { flagStatus: 'flagged' },
      categories: mailbox[id] ?? [],
    };
    afterRead(id);
    return { status: 200, body: read };
  }
  if (method === 'POST') return { status: 201, body: { id: `new-${id}` } };
  const expected = headers['if-match'];
  if (expected && expected !== etagOf(id)) {
    return failure(412, 'ErrorIrresolvableConflict');
  }
  if (body.categories) change(id, body.categories);
  return { status: 200, body: { id } };
}

beforeEach(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('t');
  config.USE_TEST_MODE = false;
  config.GRAPH_API_ENDPOINT = ENDPOINT;
  mailbox = {};
  failures = {};
  versions = {};
  afterRead = () => {};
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
    if (action === 'complete') {
      expect(sizes()).toEqual([20, 20, 5, 20, 20, 5]);
      expect(server.batches.map(([r]) => r.method)).toEqual([
        'GET',
        'GET',
        'GET',
        'PATCH',
        'PATCH',
        'PATCH',
      ]);
    } else if (action === 'add' || action === 'remove') {
      expect(sizes()).toEqual([20, 20, 20, 20, 5, 5]);
    } else {
      expect(sizes()).toEqual([20, 20, 5]);
    }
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
    if (action === 'move') {
      expect(text).toMatch(/look in the target folder.*search-emails/);
    } else {
      expect(text).toMatch(/Check whether the change was made/);
    }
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

describe.each([
  ['alone', ['m1']],
  ['in a batch', ['m1', 'm2', 'm3']],
])('a message changed between the read and the write, %s', (_label, ids) => {
  const writesTo = (id) =>
    [
      ...server.batches.flat(),
      ...stub.requests.filter((r) => r.path !== '$batch'),
    ].filter((r) => r.method === 'PATCH' && idOf(r.path) === id);

  test('is read again, and keeps both changes', async () => {
    mailbox = { m1: ['Red', 'X'], m2: ['X'], m3: ['X'] };
    let changed = false;
    afterRead = (id) => {
      if (id !== 'm1' || changed) return;
      changed = true;
      change('m1', ['Red', 'X', 'Theirs']);
    };
    const removed = await bulk('remove', ids);
    expect(reported(removed)).toEqual({ done: ids, failed: [] });
    expect(mailbox.m1).toEqual(['Red', 'Theirs']);
    expect(removed._meta.results[0].categories).toEqual(['Red', 'Theirs']);
    expect(writesTo('m1')).toHaveLength(2);
    expect(writesTo('m2').length).toBe(ids.length > 1 ? 1 : 0);

    changed = false;
    afterRead = (id) => {
      if (id !== 'm1' || changed) return;
      changed = true;
      change('m1', ['Later']);
    };
    await bulk('add', ids);
    expect(mailbox.m1).toEqual(['Later', 'X']);
  });

  test('twice: reported as changed elsewhere, nothing written', async () => {
    let n = 0;
    afterRead = (id) => {
      if (id === 'm1') change('m1', [`Theirs ${(n += 1)}`]);
    };
    const result = await bulk('add', ids);
    expect(reported(result)).toEqual({ done: ids.slice(1), failed: ['m1'] });
    expect(Boolean(result.isError)).toBe(ids.length === 1);
    expect(textOf(result)).toMatch(/changed somewhere else.*nothing was/);
    expect(textOf(result)).toMatch(/Next step: Repeat the call/);
    expect(textOf(result)).not.toMatch(/412|Check the IDs/i);
    expect(mailbox.m1).toEqual(['Theirs 2']);
    expect(writesTo('m1')).toHaveLength(2);
  });

  test('gone by the second read: that failure is reported', async () => {
    afterRead = (id) => {
      if (id !== 'm1') return;
      change('m1', []);
      failures['GET m1'] = failure(404, 'ErrorItemNotFound');
    };
    const result = await bulk('add', ids);
    expect(reported(result).failed).toEqual(['m1']);
    expect(textOf(result)).toMatch(/404 ErrorItemNotFound/);
  });
});

describe('a write that worked but was answered with a 503', () => {
  /** The first write to m1 takes effect, then its retry gets a 412. */
  function appliedThen503(next = () => {}) {
    let first = true;
    server = answerEach((request) => {
      const answered = answerOne(request);
      if (request.method !== 'PATCH' || idOf(request.path) !== 'm1' || !first) {
        return answered;
      }
      first = false;
      next();
      return failure(503, 'ServiceUnavailable', { 'Retry-After': '1' });
    });
    stub.answer = server;
  }

  test.each([[['m1']], [['m1', 'm2']]])(
    '%j: the second read shows it is done',
    async (ids) => {
      mailbox = { m1: ['Red'], m2: [] };
      appliedThen503();
      const result = await bulk('add', ids);
      expect(reported(result)).toEqual({ done: ids, failed: [] });
      expect(result._meta.results[0].categories).toEqual(['Red', 'X']);
      expect(mailbox.m1).toEqual(['Red', 'X']);
      expect(versions.m1).toBe(1);
    }
  );

  test('and is then changed elsewhere twice: unknown, not "nothing changed"', async () => {
    // The write is in, then someone else takes X off again, and edits the
    // message once more right after the second read.
    mailbox = { m1: ['Red'] };
    appliedThen503(() => change('m1', ['Red', 'Y']));
    let reads = 0;
    afterRead = () => {
      reads += 1;
      if (reads === 2) change('m1', ['Red', 'Y']);
    };
    const result = await run('apply-category', {
      action: 'add',
      messageIds: ['m1'],
      categories: ['X', 'Y'],
    });
    expect(reads).toBe(2);
    expect(mailbox.m1).toEqual(['Red', 'Y']);
    expect(reported(result)).toEqual({ done: [], failed: ['m1'] });
    expect(textOf(result)).toMatch(/may or may not have been made/);
    expect(textOf(result)).not.toMatch(/nothing was changed/);
    expect(result._meta.errors[0].unconfirmed).toBe(true);
  });

  test('and can no longer be read: unknown, not "nothing changed"', async () => {
    appliedThen503();
    let reads = 0;
    afterRead = (id) => {
      reads += id === 'm1' ? 1 : 0;
      failures['GET m1'] = failure(404, 'ErrorItemNotFound');
    };
    const result = await bulk('add', ['m1', 'm2']);
    expect(reads).toBe(1);
    expect(reported(result)).toEqual({ done: ['m2'], failed: ['m1'] });
    expect(textOf(result)).toMatch(/may or may not have been made/);
    expect(textOf(result)).toMatch(/Check whether the change was made/);
  });
});

describe('no answer to the change', () => {
  /** The connection drops once the change has been sent. */
  function dropWrites() {
    const answer = stub.answer;
    stub.answer = (req, res) =>
      /POST|PATCH/.test(JSON.stringify(req.body)) ||
      req.method === 'PATCH' ||
      /\/move$/.test(req.path)
        ? res.destroy()
        : answer(req, res);
  }

  test('a move may have happened: look before moving again', async () => {
    dropWrites();
    const result = await bulk('move', ['m1', 'm2']);
    expect(reported(result)).toEqual({ done: [], failed: ['m1', 'm2'] });
    expect(textOf(result)).toMatch(/may have been moved all the same/);
    expect(textOf(result)).toMatch(/target folder/);
    expect(textOf(result)).not.toMatch(/wait a minute/);
  });

  test.each(Object.keys(BULK))(
    '%s: the result data says the outcome is unknown',
    async (action) => {
      dropWrites();
      for (const ids of [['m1'], ['m1', 'm2']]) {
        const { _meta } = await bulk(action, ids);
        const failed = _meta.errors ?? _meta.failed;
        expect(failed.map((f) => f.unconfirmed)).toEqual(ids.map(() => true));
      }
    }
  );

  test.each(Object.keys(BULK))(
    '%s: and leaves that out when nothing was changed',
    async (action) => {
      const write = action === 'move' ? 'POST' : 'PATCH';
      failures[`${write} gone`] = failure(404, 'ErrorItemNotFound');
      const { _meta } = await bulk(action, ['gone', 'a/b', 'm1']);
      const failed = _meta.errors ?? _meta.failed;
      expect(failed.map((f) => f.id)).toEqual(['gone', 'a/b']);
      for (const f of failed) expect(f).not.toHaveProperty('unconfirmed');
    }
  );

  test('a message that could not be read was not written', async () => {
    failures['GET m1'] = failure(500, 'InternalServerError');
    const { _meta } = await bulk('add', ['m1', 'm2']);
    expect(_meta.errors).toHaveLength(1);
    expect(_meta.errors[0]).not.toHaveProperty('unconfirmed');
  });

  test('a flag or category is safe to set again', async () => {
    dropWrites();
    for (const action of ['flag', 'add']) {
      expect(textOf(await bulk(action, ['m1', 'm2']))).toMatch(/then retry/);
    }
  });

  test('a refused move did not happen, so there is nothing to look for', async () => {
    failures['POST m1'] = failure(404, 'ErrorItemNotFound');
    const result = await bulk('move', ['m1', 'm2']);
    expect(textOf(result)).not.toMatch(/moved all the same/);
  });
});

test('a repeated name on the message: a change made elsewhere is not taken for ours', async () => {
  mailbox = { m1: ['A', 'A'] };
  let reads = 0;
  afterRead = () => {
    reads += 1;
    if (reads === 1) change('m1', ['A', 'A']);
  };
  const result = await bulk('add', ['m1']);
  expect(reported(result).done).toEqual(['m1']);
  expect(mailbox.m1).toEqual(['A', 'X']);
});

test('no etag in the read: written without a check, as before', async () => {
  failures['GET m1'] = { status: 200, body: { id: 'm1', categories: ['A'] } };
  const result = await bulk('add', ['m1', 'm2']);
  expect(reported(result).done).toEqual(['m1', 'm2']);
  expect(mailbox.m1).toEqual(['A', 'X']);
  const [m1, m2] = server.batches[1];
  expect(m1.headers).not.toHaveProperty('if-match');
  expect(m2.headers['if-match']).toBe('W/"m2-0"');
});

test('set replaces everything on purpose, so it has no check', async () => {
  await bulk('set', ['m1', 'm2']);
  await bulk('set', ['m1']);
  for (const { headers } of [...server.batches.flat(), ...sentAlone('PATCH')]) {
    expect(headers).not.toHaveProperty('if-match');
  }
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
  expect(paths).toHaveLength(20); // Includes two flag reads for complete (#585).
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
