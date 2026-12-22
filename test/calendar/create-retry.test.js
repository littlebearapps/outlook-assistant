/**
 * Retrying create-event after an unknown outcome (#483).
 *
 * Every call used to send a fresh transactionId, so a create that reached
 * Graph but whose answer was lost was booked again by the retry. An identical
 * create now reuses the ID while the earlier outcome is unknown, and only
 * then: a second identical event on purpose must still be possible.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const ARGS = {
  subject: 'Budget review',
  start: '2026-10-06T10:00:00',
  end: '2026-10-06T10:30:00',
  attendees: ['a@example.com'],
  body: 'Agenda',
};
const MINUTE = 60 * 1000;

const graphError = (status, graphCode, extra = {}) =>
  Object.assign(
    new Error(
      `API call failed with status ${status}: {"error":{"message":"secret"}}`
    ),
    { status, graphCode, ...extra }
  );
const networkError = (code) =>
  Object.assign(new Error('Network error during API call: x'), { code });
const duplicate = (status = 400) =>
  graphError(status, 'ErrorDuplicateTransactionId');

const UNKNOWN = [
  ['a timeout', () => networkError('ETIMEDOUT')],
  ['a dropped connection', () => networkError('ECONNRESET')],
  ['a 500', () => graphError(500, 'InternalServerError')],
  ['a 504', () => graphError(504, 'GatewayTimeout')],
  ['a 408', () => graphError(408, 'RequestTimeout')],
  ['an unreadable answer', () => new Error('Error parsing API response: x')],
];

let create;
let callGraphAPI;
let savedEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  delete process.env.OUTLOOK_MAX_EMAILS_PER_SESSION;
  delete process.env.OUTLOOK_MAX_CREATE_EVENT_PER_SESSION;
  delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  jest.resetModules();
  ({ callGraphAPI } = require('../../utils/graph-api'));
  callGraphAPI.mockReset().mockResolvedValue({ id: 'event-1' });
  require('../../auth').ensureAuthenticated.mockResolvedValue('token');
  create = require('../../calendar/create');
});

afterEach(() => {
  process.env = savedEnv;
  jest.restoreAllMocks();
});

const sentIds = () =>
  callGraphAPI.mock.calls.map(([, , , body]) => body.transactionId);
const text = (result) => result.content[0].text;
const used = () =>
  require('../../utils/safety')
    .describeSessionLimits()
    .find((line) => line.startsWith('create-event:'));

describe.each(UNKNOWN)('after %s', (_name, error) => {
  test('the error says the event may already exist and to check first', async () => {
    callGraphAPI.mockRejectedValueOnce(error());
    const result = await create(ARGS);

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/may already exist/);
    expect(text(result)).toMatch(/list-events[^.]*before trying again/);
    expect(text(result)).not.toContain('secret');
  });

  test('an identical create reuses the transactionId and says so', async () => {
    callGraphAPI.mockRejectedValueOnce(error());
    await create(ARGS);
    const result = await create(ARGS);

    const ids = sentIds();
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(result.isError).toBeUndefined();
    expect(text(result)).toMatch(/earlier identical create-event call/);
    expect(text(result)).not.toMatch(/successfully created/);
    expect(result._meta.eventId).toBe('event-1');
    expect(result._meta.repeatedCreate).toBe(true);
  });
});

test.each([400, 409])(
  'a duplicate refused with %i means the event exists, not a failure',
  async (status) => {
    callGraphAPI
      .mockRejectedValueOnce(networkError('ETIMEDOUT'))
      .mockRejectedValueOnce(duplicate(status));
    await create(ARGS);
    const result = await create(ARGS);

    expect(result.isError).toBeUndefined();
    expect(text(result)).toMatch(/already been created/);
    expect(text(result)).toMatch(/No second event/);
    expect(text(result)).toMatch(/list-events/);
    expect(text(result)).not.toContain('secret');
    expect(result._meta.repeatedCreate).toBe(true);

    // Known to exist now, so a further identical create is deliberate.
    await create(ARGS);
    const ids = sentIds();
    expect(ids[2]).not.toBe(ids[1]);
  }
);

describe('a deliberate second identical event', () => {
  test('gets a new ID after a create that succeeded', async () => {
    await create(ARGS);
    const second = await create(ARGS);
    const ids = sentIds();
    expect(ids[1]).not.toBe(ids[0]);
    expect(text(second)).toMatch(/successfully created/);
    expect(second._meta.repeatedCreate).toBeUndefined();
  });

  test('gets a new ID once the retry has succeeded', async () => {
    callGraphAPI.mockRejectedValueOnce(networkError('ETIMEDOUT'));
    await create(ARGS);
    await create(ARGS);
    await create(ARGS);
    const ids = sentIds();
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  test.each([400, 401, 403, 429])(
    'gets a new ID after a %i refusal',
    async (status) => {
      callGraphAPI.mockRejectedValueOnce(graphError(status, 'Refused'));
      const refused = await create(ARGS);
      expect(text(refused)).not.toMatch(/may already exist/);
      await create(ARGS);
      const ids = sentIds();
      expect(ids[1]).not.toBe(ids[0]);
    }
  );
});

test.each([400, 429])(
  'a retry refused with %i leaves the first outcome unknown',
  async (status) => {
    callGraphAPI
      .mockRejectedValueOnce(networkError('ETIMEDOUT'))
      .mockRejectedValueOnce(graphError(status, 'Refused'));
    await create(ARGS);
    const refused = await create(ARGS);
    expect(text(refused)).toMatch(/may already exist/);
    expect(text(refused)).toMatch(/list-events/);

    await create(ARGS);
    expect(new Set(sentIds()).size).toBe(1);
  }
);

test('a retry throttled for longer keeps the wait Graph asked for', async () => {
  callGraphAPI
    .mockRejectedValueOnce(networkError('ETIMEDOUT'))
    .mockRejectedValueOnce(
      graphError(429, 'TooManyRequests', { retryAfter: 300 })
    );
  await create(ARGS);
  const refused = await create(ARGS);
  expect(text(refused)).toMatch(/300 seconds/);
  expect(text(refused)).toMatch(/may already exist/);
});

test.each([
  ['subject', { subject: 'Budget review 2' }],
  ['start', { start: '2026-10-06T10:05:00' }],
  ['end', { end: '2026-10-06T11:00:00' }],
  ['body', { body: 'Agenda 2' }],
  ['attendees', { attendees: ['b@example.com'] }],
  [
    'attendee type',
    { attendees: [{ email: 'a@example.com', type: 'optional' }] },
  ],
  ['time zone', { start: { dateTime: ARGS.start, timeZone: 'UTC' } }],
])('a different %s is a different event', async (_field, change) => {
  callGraphAPI.mockRejectedValueOnce(networkError('ETIMEDOUT'));
  await create(ARGS);
  await create({ ...ARGS, ...change });
  const ids = sentIds();
  expect(ids[1]).not.toBe(ids[0]);
});

test('arguments that build the same request count as identical', async () => {
  const { DEFAULT_TIMEZONE } = require('../../config');
  callGraphAPI.mockRejectedValueOnce(networkError('ETIMEDOUT'));
  await create(ARGS);
  await create({
    ...ARGS,
    start: { dateTime: ARGS.start, timeZone: DEFAULT_TIMEZONE },
    attendees: [{ email: 'a@example.com', type: 'required' }],
  });
  expect(new Set(sentIds()).size).toBe(1);
});

test('the ID is reused for five minutes after the last unknown outcome', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  callGraphAPI.mockRejectedValue(networkError('ETIMEDOUT'));
  await create(ARGS);
  now.mockReturnValue(1_000_000 + 4 * MINUTE);
  await create(ARGS);
  now.mockReturnValue(1_000_000 + 8 * MINUTE);
  await create(ARGS);
  now.mockReturnValue(1_000_000 + 14 * MINUTE);
  await create(ARGS);

  const ids = sentIds();
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).toBe(ids[0]);
  expect(ids[3]).not.toBe(ids[0]);
});

test('an identical create while the first is still running shares its ID', async () => {
  // The AI client can give up and retry before the server's own timeout.
  let failFirst;
  callGraphAPI.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        failFirst = reject;
      })
  );
  const first = create(ARGS);
  await new Promise(setImmediate);
  const second = await create(ARGS);
  failFirst(networkError('ETIMEDOUT'));
  await first;

  const ids = sentIds();
  expect(ids[1]).toBe(ids[0]);
  expect(text(second)).toMatch(/earlier identical create-event call/);
});

test('remembers a limited number of creates, newest first', () => {
  const {
    beginCreate,
    MAX_PENDING,
  } = require('../../calendar/pending-creates');
  for (let i = 0; i <= MAX_PENDING; i++) {
    beginCreate({ subject: `s${i}` }).finish('unknown');
  }
  expect(beginCreate({ subject: 's1' }).repeat).toBe(true);
  expect(beginCreate({ subject: 's0' }).repeat).toBe(false);
});

describe('session limit (#431)', () => {
  test('a retry counts like any other real create', async () => {
    process.env.OUTLOOK_MAX_CREATE_EVENT_PER_SESSION = '1';
    callGraphAPI.mockRejectedValueOnce(networkError('ETIMEDOUT'));
    await create(ARGS);
    expect(text(await create(ARGS))).toMatch(/Rate limit reached/);
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
  });

  test('a retry Graph calls a duplicate gives its slot back', async () => {
    process.env.OUTLOOK_MAX_CREATE_EVENT_PER_SESSION = '2';
    callGraphAPI
      .mockRejectedValueOnce(networkError('ETIMEDOUT'))
      .mockRejectedValueOnce(duplicate());
    await create(ARGS);
    await create(ARGS);
    expect(used()).toContain('1 used');
  });
});

test('a dry run neither uses nor clears a remembered ID', async () => {
  callGraphAPI.mockRejectedValueOnce(networkError('ETIMEDOUT'));
  await create(ARGS);
  await create({ ...ARGS, attendees: undefined, dryRun: true });
  await create(ARGS);
  const posts = callGraphAPI.mock.calls.filter(([, m]) => m === 'POST');
  expect(posts[1][3].transactionId).toBe(posts[0][3].transactionId);
});

describe('when the AI client gives up first', () => {
  /** Cancel the call while its POST is still waiting, then let it succeed. */
  async function cancelledThenBooked(run) {
    let answer;
    callGraphAPI.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    const cancel = await run();
    await new Promise(setImmediate);
    cancel();
    await new Promise(setImmediate);
    answer({ id: 'event-1' });
    await new Promise(setImmediate);
  }

  test('a success nobody was told about is reused by the retry', async () => {
    await cancelledThenBooked(() => {
      const controller = new AbortController();
      create(ARGS, { signal: controller.signal });
      return () => controller.abort();
    });
    const retry = await create(ARGS);

    const ids = sentIds();
    expect(ids[1]).toBe(ids[0]);
    expect(retry._meta.repeatedCreate).toBe(true);
    // Told now, so another one is deliberate.
    await create(ARGS);
    expect(sentIds()[2]).not.toBe(ids[0]);
  });

  test('the cancellation reaches create-event through the MCP server', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const {
      InMemoryTransport,
    } = require('@modelcontextprotocol/sdk/inMemory.js');
    const { createServer } = require('../../server');
    const [client, serverSide] = InMemoryTransport.createLinkedPair();
    const answers = new Map();
    client.onmessage = (msg) => answers.get(msg.id)?.(msg.result);
    await createServer().connect(serverSide);
    await client.start();
    const send = (id, method, params) =>
      new Promise((resolve) => {
        answers.set(id, resolve);
        client.send({ jsonrpc: '2.0', id, method, params });
      });
    const call = (id) =>
      send(id, 'tools/call', { name: 'create-event', arguments: ARGS });
    await send(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    });

    await cancelledThenBooked(() => {
      call(2);
      return () =>
        client.send({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 2 },
        });
    });
    const retry = await call(3);
    await client.close();

    const ids = sentIds();
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(retry._meta.repeatedCreate).toBe(true);
  });
});

describe('attempts that finish out of order', () => {
  const { randomUUID } = require('crypto');
  const begin = (body) =>
    require('../../calendar/pending-creates').beginCreate(body);

  test('a late timeout does not revive an event already reported', async () => {
    let failFirst;
    callGraphAPI.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failFirst = reject;
        })
    );
    const first = create(ARGS);
    await new Promise(setImmediate);
    await create(ARGS);
    failFirst(networkError('ETIMEDOUT'));
    await first;

    const third = await create(ARGS);
    expect(sentIds()[2]).not.toBe(sentIds()[0]);
    expect(text(third)).toMatch(/successfully created/);
  });

  test('a late timeout does not replace a newer create', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const body = { subject: randomUUID() };
    const old = begin(body);
    now.mockReturnValue(1_000_000 + 6 * MINUTE);
    const newer = begin(body);
    expect(newer.transactionId).not.toBe(old.transactionId);
    newer.finish('unknown');
    old.finish('unknown');
    expect(begin(body).transactionId).toBe(newer.transactionId);
  });
});

test('a repeat of a call still running says so', async () => {
  callGraphAPI.mockImplementationOnce(() => new Promise(() => {}));
  create(ARGS);
  await new Promise(setImmediate);
  expect(text(await create(ARGS))).toMatch(/still running/);
});

describe('the warning survives every way a retry can be refused', () => {
  const afterTimeout = async () => {
    callGraphAPI.mockRejectedValueOnce(networkError('ETIMEDOUT'));
    await create(ARGS);
  };

  test.each([401, 403])('a %i from Graph', async (status) => {
    await afterTimeout();
    callGraphAPI.mockRejectedValueOnce(graphError(status, 'Refused'));
    const refused = await create(ARGS);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/may already exist.*list-events/);
  });

  test('signed out', async () => {
    await afterTimeout();
    require('../../auth').ensureAuthenticated.mockRejectedValueOnce(
      new Error('Authentication required')
    );
    const refused = await create(ARGS);
    expect(text(refused)).toMatch(/Authentication required/);
    expect(text(refused)).toMatch(/may already exist.*list-events/);
  });

  test('the session limit, which the first error warns about', async () => {
    process.env.OUTLOOK_MAX_CREATE_EVENT_PER_SESSION = '1';
    callGraphAPI.mockRejectedValueOnce(networkError('ETIMEDOUT'));
    expect(text(await create(ARGS))).toMatch(/session limit/);
    const refused = await create(ARGS);
    expect(text(refused)).toMatch(/Rate limit reached/);
    expect(text(refused)).toMatch(/may already exist.*list-events/);
    // An unrelated event gets the plain refusal.
    expect(text(await create({ ...ARGS, subject: 'Other' }))).not.toMatch(
      /may already exist/
    );
  });
});

test('an empty attendee list is the same event as none', async () => {
  const { attendees: _attendees, ...solo } = ARGS;
  callGraphAPI.mockRejectedValueOnce(networkError('ETIMEDOUT'));
  await create({ ...solo, attendees: [] });
  await create(solo);
  expect(new Set(sentIds()).size).toBe(1);
});
