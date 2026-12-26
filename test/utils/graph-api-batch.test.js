/**
 * `callGraphAPIBatch` (#245): many requests in as few `$batch` calls as Graph
 * allows, with each request treated as if it had been sent alone.
 *
 * `https` is mocked with a Graph that takes batches apart, and fake timers
 * drive the waits.
 */
const https = require('https');
const { EventEmitter } = require('events');
const config = require('../../config');

jest.mock('https');

const { callGraphAPI, callGraphAPIBatch } = require('../../utils/graph-api');
const { runCancellable } = require('../../utils/cancellation');
const {
  failureDetails,
  failureReason,
  failureNextStep,
  nothingWritten,
  isCancelled,
} = require('../../utils/graph-failure');
const { withCallContext } = require('../../utils/logger');
const mockData = require('../../utils/mock-data');

const original = { ...config };

/** What was sent: `{at, options, requests}` for a batch, `{at, options, url}` else. */
let sent;
/** Answers one request, alone or in a batch; undefined leaves it out. */
let answerOne;
/** Answers a whole `$batch`, or undefined to take it apart. */
let answerBatch;

const batches = () => sent.filter((s) => s.requests);
const urls = () => batches().map((b) => b.requests.map((r) => r.url));
const ok = (body = {}) => ({ status: 200, body });
const failed = (status, code = 'SomeCode', headers = {}) => ({
  status,
  headers,
  body: { error: { code, message: 'secret text' } },
});

/** Not process.nextTick, which fake timers hold back. */
const soon = (fn, ...args) => Promise.resolve().then(() => fn(...args));

function respond(callback, { status, headers = {}, body = {} }) {
  const res = new EventEmitter();
  res.statusCode = status;
  res.headers = headers;
  callback(res);
  res.emit(
    'data',
    Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  );
  res.emit('end');
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(Math, 'random').mockReturnValue(0.5);
  Object.assign(config, {
    USE_TEST_MODE: false,
    USE_IMMUTABLE_IDS: false,
    REQUEST_TIMEOUT_MS: 60000,
  });
  sent = [];
  answerOne = () => ok();
  answerBatch = () => undefined;
  https.request.mockReset().mockImplementation((url, options, callback) => {
    const record = { at: Date.now(), options, url };
    sent.push(record);
    const req = new EventEmitter();
    req.write = (text) => {
      record.body = JSON.parse(text);
    };
    req.destroy = () => {};
    req.end = () => {
      req.emit('socket', { connecting: false }); // sent: can't be recalled
      if (!url.endsWith('/$batch')) {
        const { pathname } = new URL(url);
        const alone = {
          url: pathname.replace('/v1.0', ''),
          method: options.method,
        };
        soon(respond, callback, answerOne(alone));
        return;
      }
      record.requests = record.body.requests;
      const whole = answerBatch(batches().length, record.requests);
      if (whole === 'stall') {
        setTimeout(() => req.emit('timeout'), options.timeout);
        return;
      }
      // In reverse: Graph promises no order.
      const responses = record.requests
        .map((r) => ({ id: r.id, ...answerOne(r) }))
        .filter((r) => r.status)
        .reverse();
      soon(respond, callback, whole || { status: 200, body: { responses } });
    };
    return req;
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  Object.assign(config, original);
});

const patch = (id) => ({
  method: 'PATCH',
  path: `me/messages/${id}`,
  body: { flag: { flagStatus: 'flagged' } },
});
const get = (id) => ({ method: 'GET', path: `me/messages/${id}` });
const move = (id) => ({
  method: 'POST',
  path: `me/messages/${id}/move`,
  body: { destinationId: 'F' },
});
const ids = (count) => Array.from({ length: count }, (_, i) => `m${i + 1}`);
const idIn = (url) => /messages\/([^/?]+)/.exec(url)[1];

/** Run to the end, however long the waits are. */
async function run(requests) {
  const running = callGraphAPIBatch('token', requests);
  await jest.runAllTimersAsync();
  return running;
}

describe('batches', () => {
  test('45 requests go out as 20, 20 and 5, and come back in order', async () => {
    let inFlight = 0;
    let most = 0;
    answerBatch = () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      soon(() => {
        inFlight -= 1;
      });
      return undefined;
    };
    answerOne = ({ url }) => ok({ id: `new-${idIn(url)}` });
    const results = await run(ids(45).map(move));
    expect(urls().map((u) => u.length)).toEqual([20, 20, 5]);
    expect(results.map((r) => r.value.id)).toEqual(
      ids(45).map((id) => `new-${id}`)
    );
    expect(sent).toHaveLength(3);
    // One after another: Graph runs four of a batch at a time, which is all
    // Outlook takes for one mailbox.
    expect(most).toBe(1);
  });

  test('each carries the headers and body it would have alone', async () => {
    config.USE_IMMUTABLE_IDS = true;
    await callGraphAPI('token', 'PATCH', 'me/messages/a', {});
    const { Authorization, ...alone } = sent.pop().options.headers;
    await run([patch('a'), get('b')]);
    const [{ url, options, requests }] = batches();
    expect(url).toBe('https://graph.microsoft.com/v1.0/$batch');
    expect(options.method).toBe('POST');
    expect(options.headers.Authorization).toBe(Authorization);
    expect(alone.Prefer).toBe('IdType="ImmutableId"');
    expect(requests).toEqual([
      expect.objectContaining({ headers: alone, body: patch('a').body }),
      expect.objectContaining({ headers: alone, method: 'GET' }),
    ]);
    expect(requests[1]).not.toHaveProperty('body');
  });

  test("a request's own headers go with it, in a batch and alone", async () => {
    config.USE_IMMUTABLE_IDS = true;
    const headers = { 'If-Match': 'W/"1"', Prefer: 'x=y' };
    await run([{ ...patch('a'), headers }, patch('b')]);
    await run([{ ...patch('a'), headers }]);
    const [a, b] = batches()[0].requests;
    const expected = {
      'Content-Type': 'application/json',
      'If-Match': 'W/"1"',
      Prefer: 'IdType="ImmutableId", x=y',
    };
    expect(a.headers).toEqual(expected);
    expect(b.headers).not.toHaveProperty('If-Match');
    expect(sent.at(-1).options.headers).toMatchObject(expected);
  });

  test('one request, or one left over, is sent alone', async () => {
    const [only] = await run([patch('a')]);
    expect(only).toEqual({ value: {} });
    expect(sent.map((s) => s.options.method)).toEqual(['PATCH']);

    sent = [];
    const results = await run(ids(21).map(patch));
    expect(results).toHaveLength(21);
    expect(sent.map((s) => s.options.method)).toEqual(['POST', 'PATCH']);
  });

  test('two requests to the same URL never share a batch', async () => {
    let moved = false;
    answerOne = ({ url }) => {
      if (idIn(url) !== 'a') return ok({ id: 'new' });
      if (moved) return failed(404, 'ErrorItemNotFound');
      moved = true;
      return ok({ id: 'new-a' });
    };
    const results = await run(['a', 'b', 'a', 'c'].map(move));
    expect(urls().map((batch) => batch.map(idIn))).toEqual([
      ['a', 'b'],
      ['a', 'c'],
    ]);
    expect(results[0].value).toEqual({ id: 'new-a' });
    expect(failureDetails(results[2].error).status).toBe(404);
  });

  test('nothing to send is no request', async () => {
    expect(await run([])).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe('sub-responses', () => {
  test('mixed: 429s are sent again, a 404 is that message only', async () => {
    const tries = {};
    answerOne = ({ url }) => {
      const id = idIn(url);
      tries[id] = (tries[id] || 0) + 1;
      if (id === 'gone') return failed(404, 'ErrorItemNotFound');
      if (id === 'busy' && tries[id] === 1) {
        // Header names inside a batch aren't lower case.
        return failed(429, 'TooManyRequests', { 'Retry-After': '5' });
      }
      if (id === 'busier' && tries[id] === 1) {
        return failed(429, 'TooManyRequests', { 'Retry-After': '9' });
      }
      return ok({ id });
    };
    const results = await run(['a', 'busy', 'gone', 'busier', 'b'].map(patch));
    expect(results.map((r) => r.value?.id)).toEqual([
      'a',
      'busy',
      undefined,
      'busier',
      'b',
    ]);
    expect(failureReason(results[2].error)).toBe('404 ErrorItemNotFound');
    // Neither goes before its own Retry-After; nothing else is sent again.
    expect(tries).toEqual({ a: 1, busy: 2, gone: 1, busier: 2, b: 1 });
    expect(batches()).toHaveLength(2);
    expect(batches()[1].at - batches()[0].at).toBe(9000);
  });

  test.each([
    ['PATCH', patch],
    ['GET', get],
    ['POST', move],
  ])('a %s throttled every time is sent four times', async (_m, make) => {
    answerOne = ({ url }) =>
      idIn(url) === 'busy'
        ? failed(429, 'TooManyRequests', { 'Retry-After': '1' })
        : ok();
    const results = await run([make('busy'), make('b')]);
    expect(batches()).toHaveLength(4);
    expect(failureReason(results[0].error)).toBe('429 TooManyRequests');
    expect(results[1]).toEqual({ value: {} });
  });

  test.each([
    ['PATCH', patch, '61', 1],
    ['PATCH', patch, '60', 4],
    ['POST', move, '11', 1],
    // 20 s of waiting in all, as for a POST sent alone
    ['POST', move, '8', 3],
  ])(
    'a %s told to wait %s s is sent %i time(s)',
    async (_m, make, wait, times) => {
      answerOne = () => failed(429, 'TooManyRequests', { 'Retry-After': wait });
      const results = await run([make('a'), make('b')]);
      expect(batches()).toHaveLength(times);
      expect(results.map((r) => r.error.retryAfter)).toEqual([
        Number(wait),
        Number(wait),
      ]);
    }
  );

  test.each([503, 504])(
    'a %s is tried again, except for a move, which may have happened',
    async (status) => {
      const tries = {};
      answerOne = ({ url }) => {
        tries[url] = (tries[url] || 0) + 1;
        return tries[url] === 1 ? failed(status) : ok({ again: true });
      };
      const results = await run([patch('a'), get('b'), move('c')]);
      expect(results[0]).toEqual({ value: { again: true } });
      expect(results[1]).toEqual({ value: { again: true } });
      expect(failureDetails(results[2].error).status).toBe(status);
      expect(tries['/me/messages/c/move']).toBe(1);
    }
  );

  test('a refusal after a 503 still says it may have been done', async () => {
    let first = true;
    answerOne = ({ url }) => {
      if (idIn(url) !== 'a') return failed(404);
      if (!first) return failed(404);
      first = false;
      return failed(503);
    };
    const [a, b] = await run([patch('a'), patch('b')]);
    expect(nothingWritten(a.error)).toBe(false);
    expect(nothingWritten(b.error)).toBe(true);
  });

  test('one missing from the answer is unknown, and not sent again', async () => {
    answerOne = ({ url }) => (idIn(url) === 'lost' ? undefined : ok());
    const [a, lost] = await run([move('a'), move('lost')]);
    expect(a).toEqual({ value: {} });
    expect(failureReason(lost.error)).toMatch(/may or may not have been made/);
    expect(failureNextStep(lost.error)).toMatch(/^Check whether/);
    expect(nothingWritten(lost.error)).toBe(false);
    expect(batches()).toHaveLength(1);

    const [, read] = await run([get('a'), get('lost')]);
    expect(failureReason(read.error)).toMatch(/no result for this one$/);
  });

  test.each([
    ['no JSON', '<html>'],
    ['null', 'null'],
    ['no responses', {}],
    ['responses that are no list', { responses: 'x' }],
    ['entries without a status', { responses: [null, { id: '0' }] }],
  ])('an answer with %s leaves every request unknown', async (_l, body) => {
    answerBatch = () => ({ status: 200, body });
    const results = await run([patch('a'), patch('b')]);
    for (const { error } of results) {
      expect(failureReason(error)).toMatch(/may or may not have been made/);
    }
    expect(batches()).toHaveLength(1);
  });

  test('a success without a body is a success', async () => {
    answerOne = () => ({ status: 204, body: null });
    expect(await run([patch('a'), patch('b')])).toEqual([
      { value: {} },
      { value: {} },
    ]);
  });
});

describe('the whole batch fails', () => {
  test.each([
    [401, 'UNAUTHORIZED'],
    [403, 'API call failed with status 403'],
    [500, 'API call failed with status 500'],
  ])('%s: every request reports it', async (status, message) => {
    answerBatch = () => failed(status);
    const results = await run([patch('a'), move('b')]);
    expect(results).toHaveLength(2);
    for (const { error } of results) {
      expect(error.status).toBe(status);
      expect(error.message).toContain(message);
    }
    expect(batches()).toHaveLength(1);
  });

  test('503: what is safe to repeat is sent again, a move is not', async () => {
    answerBatch = (n) => (n === 1 ? failed(503) : undefined);
    const results = await run([patch('a'), move('b'), get('c')]);
    expect(urls()[1].map(idIn)).toEqual(['a', 'c']);
    expect(results[0]).toEqual({ value: {} });
    expect(failureDetails(results[1].error).status).toBe(503);
    expect(results[2]).toEqual({ value: {} });
  });

  test('429: all are sent again after its Retry-After', async () => {
    answerBatch = (n) =>
      n === 1 ? failed(429, 'X', { 'retry-after': '3' }) : undefined;
    const results = await run([patch('a'), move('b')]);
    expect(results).toEqual([{ value: {} }, { value: {} }]);
    expect(batches()[1].at - batches()[0].at).toBe(3000);
  });

  test('a timeout: writes are not sent again, reads once more', async () => {
    answerBatch = () => 'stall';
    const results = await run([patch('a'), move('b'), get('c'), get('d')]);
    expect(urls().map((batch) => batch.map(idIn))).toEqual([
      ['a', 'b', 'c', 'd'],
      ['c', 'd'],
    ]);
    for (const { error } of results) {
      expect(failureReason(error)).toBe('ETIMEDOUT');
      expect(nothingWritten(error)).toBe(false);
    }
  });

  test('later batches still go out, as single requests would', async () => {
    answerBatch = (n) => (n === 1 ? failed(500) : undefined);
    const results = await run(ids(22).map(patch));
    expect(results.filter((r) => r.error)).toHaveLength(20);
    expect(results.slice(20)).toEqual([{ value: {} }, { value: {} }]);
  });
});

describe('a cancelled call', () => {
  const start = (requests) => {
    const controller = new AbortController();
    return {
      cancel: () => controller.abort(),
      results: runCancellable(controller.signal, () =>
        callGraphAPIBatch('token', requests)
      ),
    };
  };

  test('sends no further batch, and keeps the results it has', async () => {
    const { results, cancel } = start(ids(45).map(patch));
    answerBatch = () => {
      cancel();
      return undefined;
    };
    await jest.runAllTimersAsync();
    const all = await results;
    expect(batches()).toHaveLength(1);
    expect(all.slice(0, 20).every((r) => r.value)).toBe(true);
    expect(all.slice(20).every((r) => isCancelled(r.error))).toBe(true);
    expect(all.slice(20).every((r) => nothingWritten(r.error))).toBe(true);
  });

  test('while waiting to try again: only what is waiting is dropped', async () => {
    answerOne = ({ url }) => {
      if (idIn(url) === 'busy') {
        return failed(429, 'X', { 'Retry-After': '30' });
      }
      return idIn(url) === 'down' ? failed(503) : ok();
    };
    const { results, cancel } = start(['a', 'busy', 'down'].map(patch));
    await jest.advanceTimersByTimeAsync(1000);
    cancel();
    const [a, busy, down] = await results;
    expect(a).toEqual({ value: {} });
    expect(isCancelled(busy.error)).toBe(true);
    expect(nothingWritten(busy.error)).toBe(true);
    // The 503 may have been applied.
    expect(isCancelled(down.error)).toBe(true);
    expect(nothingWritten(down.error)).toBe(false);
    await jest.runAllTimersAsync();
    expect(batches()).toHaveLength(1);
  });

  test('before anything was sent sends nothing', async () => {
    const { results, cancel } = start(ids(3).map(patch));
    cancel();
    const all = await results;
    expect(all.map((r) => isCancelled(r.error))).toEqual([true, true, true]);
    expect(sent).toEqual([]);
  });
});

test('a batch takes one slot, and waits for it', async () => {
  let release;
  const plain = https.request.getMockImplementation();
  https.request.mockImplementation((url, options, callback) => {
    if (!url.includes('filler')) return plain(url, options, callback);
    const req = new EventEmitter();
    req.end = () => {
      release = () => respond(callback, ok());
    };
    return req;
  });
  const fillers = ids(4).map((id) =>
    callGraphAPI('token', 'GET', `me/messages/filler-${id}`)
  );
  const running = callGraphAPIBatch('token', [patch('a'), patch('b')]);
  await jest.advanceTimersByTimeAsync(100);
  expect(batches()).toHaveLength(0);
  release();
  await expect(running).resolves.toHaveLength(2);
  expect(batches()).toHaveLength(1);
  expect(fillers).toHaveLength(4);
});

test('a failure and the retries show on the log line of the call', async () => {
  answerOne = ({ url }) => (idIn(url) === 'a' ? ok() : failed(503));
  let notes;
  await withCallContext((ctx) => {
    ({ notes } = ctx);
    return run([patch('a'), patch('b')]);
  });
  expect(Object.fromEntries(notes)).toEqual({
    graph: '503 PATCH me/messages/{id}',
    graphRetries: 3,
  });
});

test('test mode answers each request from the mock data', async () => {
  config.USE_TEST_MODE = true;
  const simulate = jest.spyOn(mockData, 'simulateGraphAPIResponse');
  const results = await run([get('a'), patch('b')]);
  expect(simulate.mock.calls.map(([method, path]) => [method, path])).toEqual([
    ['GET', 'me/messages/a'],
    ['PATCH', 'me/messages/b'],
  ]);
  expect(results.every((r) => r.value)).toBe(true);
  expect(sent).toEqual([]);
});
