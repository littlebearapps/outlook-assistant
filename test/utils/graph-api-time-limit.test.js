/**
 * The limit on slow responses (#506). The idle timeout never ends a response
 * that keeps trickling, so four of them held every request slot. A response
 * now also has to keep coming at 4 KB a second or better, measured against
 * twice the idle timeout; one that does may take as long as it needs.
 *
 * Runs against a real local server with short timeouts.
 */
jest.setTimeout(60_000);

const config = require('../../config');
const {
  ENDPOINT,
  startGraphStub,
  json,
  sleep,
} = require('../helpers/graph-stub');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { nothingWritten } = require('../../utils/graph-failure');

const IDLE_MS = 150;
const ROOM_MS = 2 * IDLE_MS;

const original = { ...config };
let stub;

/** Send `chunk` every `everyMs` until the client hangs up or `count` is out. */
async function drip(res, chunk, everyMs, count = Infinity, ending = '') {
  for (let i = 0; i < count && !res.destroyed; i++) {
    res.write(chunk);
    await sleep(everyMs);
  }
  if (!res.destroyed) res.end(ending);
}

const outcome = (promise) => {
  const startedAt = Date.now();
  return promise.then(
    (value) => ({ value, ms: Date.now() - startedAt }),
    (error) => ({ error, ms: Date.now() - startedAt })
  );
};

beforeEach(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(Math, 'random').mockReturnValue(0); // no backoff before a retry
  config.USE_TEST_MODE = false;
  config.GRAPH_API_ENDPOINT = ENDPOINT;
  config.REQUEST_TIMEOUT_MS = IDLE_MS;
  stub = await startGraphStub((req, res) => json(res));
});

afterEach(async () => {
  await stub.stop();
  Object.assign(config, original);
  jest.restoreAllMocks();
});

test('trickling responses are ended and free their slots', async () => {
  stub.answer = (req, res) => {
    if (req.path.includes('slow')) drip(res, ' ', 20);
    else json(res, { ok: true });
  };
  const slow = [1, 2, 3, 4].map((n) =>
    outcome(callGraphAPI('t', 'GET', `me/messages/slow${n}`))
  );
  const queued = await outcome(callGraphAPI('t', 'GET', 'me/messages/quick'));

  expect(queued.value).toEqual({ ok: true });
  for (const { error } of await Promise.all(slow)) {
    expect(error.code).toBe('ETIMEDOUT');
    expect(error.message).toMatch(/too slow/);
  }
  // A read is tried once more, as after any other timeout.
  expect(stub.seen('GET', 'slow')).toHaveLength(8);
});

test('a write whose answer trickles is ended once, with an unknown outcome', async () => {
  stub.answer = (req, res) => drip(res, ' ', 20);
  const { error, ms } = await outcome(
    callGraphAPI('t', 'POST', 'me/sendMail', { message: {} })
  );
  expect(error.code).toBe('ETIMEDOUT');
  expect(nothingWritten(error)).toBe(false);
  expect(ms).toBeGreaterThanOrEqual(ROOM_MS - 20);
  expect(stub.requests).toHaveLength(1);
});

test('a slow download that keeps coming completes', async () => {
  // About 20 KB/s for four times the room a trickle gets.
  const chunk = 'x'.repeat(1024);
  const count = Math.ceil((4 * ROOM_MS) / 50);
  stub.answer = (req, res) => drip(res, chunk, 50, count);
  const { value, ms } = await outcome(callGraphAPIRaw('t', 'big'));
  expect(value).toHaveLength(count * chunk.length);
  expect(ms).toBeGreaterThan(3 * ROOM_MS);
  expect(stub.requests).toHaveLength(1);
});

test('a fast start earns no extra time for a trickle after it', async () => {
  stub.answer = (req, res) => {
    res.write('x'.repeat(2 * 1024 * 1024)); // worth over eight minutes
    drip(res, 'x', 20);
  };
  const { error, ms } = await outcome(callGraphAPIRaw('t', 'big'));
  expect(error.code).toBe('ETIMEDOUT');
  expect(error.message).toMatch(/too slow/);
  expect(ms).toBeLessThan(10_000);
});

test('a large upload gets time in proportion to its size', async () => {
  // Interim answers keep the connection busy, as an upload in progress does.
  stub.answer = async (req, res) => {
    const until = Date.now() + 2 * ROOM_MS;
    while (Date.now() < until && !res.destroyed) {
      res.writeProcessing();
      await sleep(20);
    }
    if (!res.destroyed) json(res);
  };
  const { value, ms } = await outcome(
    callGraphAPI('t', 'POST', 'me/messages', { body: 'x'.repeat(64 * 1024) })
  );
  expect(value).toEqual({});
  expect(ms).toBeGreaterThan(ROOM_MS);
});

test("an upload's extra time is not spent on a trickling answer", async () => {
  stub.answer = (req, res) => drip(res, ' ', 20, 150, '{}');
  const { error, ms } = await outcome(
    callGraphAPI('t', 'POST', 'me/messages', { body: 'x'.repeat(64 * 1024) })
  );
  expect(error?.code).toBe('ETIMEDOUT');
  expect(error.message).toMatch(/too slow/);
  expect(ms).toBeLessThan(10_000);
});

test('a response that stops altogether still ends at the idle timeout', async () => {
  stub.answer = (req, res) => res.write('x');
  const { error } = await outcome(callGraphAPI('t', 'POST', 'me/sendMail', {}));
  // The idle timer and the slow-response timer give different errors (#609).
  expect(error.message).toContain(`timed out after ${IDLE_MS} ms`);
});
