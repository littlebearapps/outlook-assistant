/** Drafts can change in Outlook during a sender lookup or retry wait (#572). */
jest.mock('https');
jest.mock('../../auth', () => ({
  ...jest.requireActual('../../auth'),
  ensureAuthenticated: jest.fn(),
}));

const https = require('https');
const { EventEmitter } = require('events');
const config = require('../../config');
const { ensureAuthenticated } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { callGraphAPI } = require('../../utils/graph-api');
const { runCancellable } = require('../../utils/cancellation');
const {
  describeSessionLimits,
  releaseRateLimit,
} = require('../../utils/safety');

const GET = 'GET me/messages/d';
const SEND = 'POST me/messages/d/send';
const DELETE = 'DELETE me/messages/d';
const REPLY = 'POST me/messages/original/createReply';
const person = (address) => ({ emailAddress: { address } });
const blocked = person('other@example.net');
const own = person('me@example.com');
const original = { ...config };
const dispatch = createRequestHandler(TOOLS);
let draft;
let requests;
let writes;
let readFailure;
let readDelay;
let writeDelay;
let active;
let peak;
let controller;
let onLookup;
let onRead;
let slowReads;

function slots(tool = 'send-email') {
  const line = describeSessionLimits().find((s) => s.startsWith(`${tool}:`));
  return Number(/(\d+) used/.exec(line)[1]);
}

// A short delay keeps simultaneous reads in flight together at the gate.
function request(url, { method }, respond) {
  const path = decodeURIComponent(new URL(url).pathname.slice('/v1.0/'.length));
  const key = `${method} ${path}`;
  const delay = method === 'GET' ? readDelay : writeDelay;
  peak = Math.max(peak, ++active);
  requests.push(key);
  if (key === GET) onRead();
  const req = new EventEmitter();
  req.write = jest.fn();
  req.end = () =>
    setTimeout(
      () => {
        active--;
        let status = 200;
        let body;
        if (path === 'me/slow') body = {};
        else if (key === REPLY) body = draft;
        else if (method !== 'GET') status = writes.shift() || 204;
        else if (path === 'me' || path.startsWith('users/alias')) {
          status = onLookup() || 200;
          body = { mail: own.emailAddress.address };
        } else {
          status = readFailure || 200;
          body = draft;
        }
        const res = new EventEmitter();
        res.statusCode = status;
        res.headers = { 'retry-after': '1' };
        respond(res);
        if (status >= 400) body = { error: { message: 'private detail' } };
        if (body) res.emit('data', JSON.stringify(body));
        res.emit('end');
      },
      path === 'me/slow' ? 2000 : delay
    );
  return req;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'error').mockImplementation();
  https.request.mockImplementation(request);
  ensureAuthenticated.mockResolvedValue(expect.getState().currentTestName);
  config.USE_TEST_MODE = false;
  config.SHARED_MAILBOX_MODE = 'send';
  config.USE_IMMUTABLE_IDS = false;
  process.env.OUTLOOK_MAX_EMAILS_PER_SESSION = '10';
  process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'example.com';
  controller = new AbortController();
  requests = [];
  writes = [429];
  readFailure = null;
  readDelay = writeDelay = 1;
  active = peak = 0;
  onLookup = () => {};
  onRead = () => {};
  slowReads = [];
  draft = {
    id: 'd',
    isDraft: true,
    toRecipients: [person('a@example.com')],
    ccRecipients: [],
    bccRecipients: [],
  };
});

afterEach(async () => {
  await checkGate();
  for (const tool of ['send-email', 'draft']) {
    while (slots(tool)) releaseRateLimit(tool);
  }
  delete process.env.OUTLOOK_MAX_EMAILS_PER_SESSION;
  delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  Object.assign(config, original);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

function start(action, extra, signal = controller.signal) {
  return dispatch(
    {
      method: 'tools/call',
      params: { name: 'draft', arguments: { action, id: 'd', ...extra } },
      id: 1,
    },
    { signal }
  );
}

async function finish(pending) {
  await jest.runAllTimersAsync();
  const result = await pending;
  const text = result.content[0].text;
  expect(text).not.toContain('private detail');
  if (result.isError) expect(text).toContain('Next step:');
  return text;
}

async function waiting(action) {
  const pending = start(action);
  await jest.advanceTimersByTimeAsync(500);
  expect(requests).toEqual([GET, action === 'send' ? SEND : DELETE]);
  return { pending };
}

test('only the first send with From and Sender needs the account', async () => {
  writes = [];
  draft.from = draft.sender = own;
  expect(await finish(start('send'))).toMatch(/sent successfully/);
  expect(requests).toEqual([GET, 'GET me', GET, SEND]);
  requests = [];
  expect(await finish(start('send'))).toMatch(/sent successfully/);
  expect(requests).toEqual([GET, SEND]);
});

test('without From or Sender a send needs only one read', async () => {
  writes = [];
  expect(await finish(start('send'))).toMatch(/sent successfully/);
  expect(requests).toEqual([GET, SEND]);
});

const failedSend =
  /^Draft not sent: it could not be checked again \(.+\)\. This call sent nothing\./;
const failedDelete =
  /^Draft not deleted: it could not be checked again \(.+\)\. This call deleted nothing\./;

// Fill the gate behind the draft GET, ahead of the POST (#572).
function fillQueue(count = 4) {
  for (let i = 0; i < count; i++) {
    slowReads.push(
      runCancellable(undefined, () => callGraphAPI('stub', 'GET', 'me/slow'))
    );
  }
}

function fillOnce() {
  if (!slowReads.length) fillQueue();
}

const draftRequests = () => requests.filter((r) => r !== 'GET me/slow');

async function checkGate() {
  await Promise.all(slowReads);
  requests = [];
  // Detect both a leak and an extra release after every path (#572).
  fillQueue(5);
  await jest.advanceTimersByTimeAsync(1);
  expect(requests).toEqual(Array(4).fill('GET me/slow'));
  await jest.runAllTimersAsync();
  await Promise.all(slowReads);
}

test.each([false, true])(
  'a Bcc added while queued stops a send (after 429=%s)',
  async (retry) => {
    writes = retry ? [429] : [];
    if (!retry) onRead = fillOnce;
    const pending = start('send');
    if (retry) {
      await jest.advanceTimersByTimeAsync(500);
      fillQueue();
    }
    await jest.advanceTimersByTimeAsync(1500);
    draft.bccRecipients.push(blocked);
    const text = await finish(pending);
    expect(draftRequests()).toEqual(retry ? [GET, SEND, GET] : [GET, GET]);
    expect(text).toContain('other@example.net');
    expect((await pending).isError).toBe(true);
    expect(slots()).toBe(0);
  }
);

test.each([
  ['send', 1000, [GET, SEND]],
  ['send', 1001, [GET, GET, SEND]],
  ['delete', 1001, [GET, DELETE]],
])('%s after %i ms in the queue', async (action, wait, expected) => {
  writes = [];
  // The other reads start with the draft GET and finish at 2000 ms.
  readDelay = 2000 - wait;
  onRead = fillOnce;
  const pending = start(action);
  await finish(pending);
  expect((await pending).isError).toBeUndefined();
  expect(draftRequests()).toEqual(expected);
});

test.each(['send', 'delete'])(
  '%s keeps its slot from retry check to write',
  async (action) => {
    const { pending } = await waiting(action);
    onRead = fillQueue;
    if (action === 'send') draft.from = own;
    await jest.advanceTimersByTimeAsync(600);
    const write = action === 'send' ? SEND : DELETE;
    const lookup = action === 'send' ? ['GET me', GET] : [];
    const beforeSlowReadsFinish = draftRequests();
    await finish(pending);
    expect(beforeSlowReadsFinish).toEqual([GET, write, GET, ...lookup, write]);
    expect(peak).toBe(4);
    expect((await pending).isError).toBeUndefined();
  }
);

test('a stream of reads cannot starve the send after its check', async () => {
  writes = [];
  onRead = fillQueue;
  expect(await finish(start('send'))).toContain('sent successfully');
  expect(draftRequests()).toEqual([GET, GET, SEND]);
  expect(peak).toBe(4);
  expect(slots()).toBe(1);
});

test('a queue wait alone can exceed the send deadline', async () => {
  writes = [];
  const checks = [];
  onRead = () => {
    checks.push(performance.now());
    if (!slowReads.length) fillQueue(64);
  };
  const text = await finish(start('send'));
  expect(text).toMatch(/^Draft not sent: .*took too long/);
  expect(text).not.toContain('Microsoft is throttling');
  expect(checks.at(-2) - checks[0]).toBeLessThanOrEqual(30000);
  expect(checks.at(-1) - checks[0]).toBeGreaterThan(30000);
  expect(draftRequests()).toEqual([GET, GET]);
  expect(slots()).toBe(0);
});

test.each([8, 20])(
  '%i simultaneous slow sends each get a turn',
  async (count) => {
    process.env.OUTLOOK_MAX_EMAILS_PER_SESSION = String(count);
    writes = [];
    readDelay = writeDelay = 1200;
    const sends = Array.from({ length: count }, (_, i) =>
      start('send', { id: `d${i}` }, new AbortController().signal)
    );
    await jest.runAllTimersAsync();
    const results = await Promise.all(sends);
    expect(requests.filter((r) => r.startsWith('POST'))).toHaveLength(count);
    for (const [i, result] of results.entries()) {
      expect(result.isError).toBeUndefined();
      const path = `me/messages/d${i}`;
      const calls = requests.filter(
        (r) => r === `GET ${path}` || r === `POST ${path}/send`
      );
      expect(calls).toEqual([
        `GET ${path}`,
        `GET ${path}`,
        `POST ${path}/send`,
      ]);
    }
    expect(peak).toBe(4);
    expect(slots()).toBe(count);
  }
);

test('a failed check after queueing makes no claim about the draft', async () => {
  writes = [];
  onRead = fillOnce;
  const pending = start('send');
  await jest.advanceTimersByTimeAsync(100);
  readFailure = 503;
  expect(await finish(pending)).toMatch(failedSend);
  expect(draftRequests()).toEqual([GET, GET]);
  expect(slots()).toBe(0);
  readFailure = null;
});

test('queue checks leave all three throttle retries available', async () => {
  writes = [429, 429, 429];
  onRead = () => {
    if (slowReads.length < 16) fillQueue();
  };
  expect(await finish(start('send'))).toContain('sent successfully');
  expect(draftRequests()).toEqual([
    GET,
    GET,
    SEND,
    GET,
    SEND,
    GET,
    SEND,
    GET,
    SEND,
  ]);
  expect(slots()).toBe(1);
});

test('six sends can re-check without deadlocking', async () => {
  writes = [];
  onRead = fillOnce;
  const sends = Array.from({ length: 6 }, () => start('send'));
  await jest.runAllTimersAsync();
  for (const result of await Promise.all(sends)) {
    expect(result.isError).toBeUndefined();
  }
  expect(requests.filter((r) => r === GET).length).toBeGreaterThan(6);
  expect(requests.filter((r) => r === SEND)).toHaveLength(6);
  expect(slots()).toBe(6);
});

test.each([100, 2005])(
  'cancel while queued or re-checking at %i ms',
  async (ms) => {
    writes = [];
    readDelay = 10;
    onRead = fillOnce;
    const pending = start('send');
    await jest.advanceTimersByTimeAsync(ms);
    controller.abort();
    expect(await finish(pending)).toMatch(/cancelled/);
    expect(draftRequests()).toEqual(ms < 2000 ? [GET] : [GET, GET]);
    expect(slots()).toBe(0);
  }
);

test('cancelling as the last check finishes prevents the POST', async () => {
  fillQueue();
  const beforeRetry = jest.fn(() => controller.abort());
  const pending = runCancellable(controller.signal, () =>
    callGraphAPI(
      'stub',
      'POST',
      'me/messages/d/send',
      null,
      {},
      {},
      { beforeRetry, freshForMs: 1000 }
    )
  );
  const cancelled = expect(pending).rejects.toThrow(/cancelled/i);
  await jest.runAllTimersAsync();
  await cancelled;
  expect(beforeRetry).toHaveBeenCalledTimes(1);
  expect(draftRequests()).toEqual([]);
});

test('cancel after acquiring a slot but before sending releases the slot', async () => {
  const beforeRetry = jest.fn();
  const pending = runCancellable(controller.signal, () =>
    callGraphAPI(
      'stub',
      'POST',
      'me/messages/d/send',
      null,
      {},
      {},
      {
        beforeRetry,
        freshForMs: 1000,
      }
    )
  );
  controller.abort();
  await expect(pending).rejects.toThrow(/cancelled/i);
  expect(requests).toEqual([]);
  expect(beforeRetry).not.toHaveBeenCalled();
});

test.each([
  ['a new Bcc', { bccRecipients: [blocked] }, null, /other@example.net/],
  ['an unread list', { ccRecipients: null }, null, /cc could not be read/i],
  ['sent elsewhere', { isDraft: false }, null, /not a draft/],
  ['removed', {}, 404, /Draft not found/],
  ['throttled', {}, 429, failedSend],
  ['missing draft status', { isDraft: null }, null, failedSend],
  ['outage', {}, 503, failedSend],
])('send stops after a 429: %s', async (_label, change, status, reason) => {
  const { pending } = await waiting('send');
  Object.assign(draft, change);
  readFailure = status;
  const text = await finish(pending);
  expect(requests).toEqual([GET, SEND, GET]);
  expect((await pending).isError).toBe(true);
  expect(text).toMatch(reason);
  expect(text).not.toMatch(/Sent Items|may have gone through/);
  expect(slots()).toBe(0);
});

test('a different From stops a retry even without an allowlist', async () => {
  delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  const { pending } = await waiting('send');
  draft.from = blocked;
  expect(await finish(pending)).toContain('its From is other@example.net');
  expect(requests).toEqual([GET, SEND, GET, 'GET me']);
  expect(slots()).toBe(0);
});

test('a throttled sender lookup on retry is tried only once', async () => {
  const { pending } = await waiting('send');
  draft.sender = own;
  onLookup = () => 429;
  expect(await finish(pending)).toMatch(failedSend);
  expect(requests).toEqual([GET, SEND, GET, 'GET me']);
  expect(slots()).toBe(0);
});

test('a Bcc added during GET me is checked before the first send', async () => {
  draft.from = own;
  onLookup = () => {
    draft.bccRecipients.push(blocked);
  };
  expect(await finish(start('send'))).toContain('other@example.net');
  expect(requests).toEqual([GET, 'GET me', GET]);
  expect(slots()).toBe(0);
});

test('persistent throttling after GET me stops before taking a slot', async () => {
  draft.from = own;
  onLookup = () => {
    readFailure = 429;
  };
  expect(await finish(start('send'))).toContain('429');
  expect(requests).toEqual([GET, 'GET me', GET, GET, GET, GET]);
  expect(slots()).toBe(0);
});

// The first POST takes 1 ms and asks for a 1 s wait.
test.each([30000, 30001])(
  'a send re-check finishes %i ms after the first POST',
  async (elapsed) => {
    const { pending } = await waiting('send');
    readDelay = elapsed - 1001;
    const text = await finish(pending);
    if (elapsed === 30000) {
      expect(text).toContain('sent successfully');
      expect(requests).toEqual([GET, SEND, GET, SEND]);
      expect(slots()).toBe(1);
    } else {
      expect((await pending).isError).toBe(true);
      expect(text).toMatch(
        /^Draft not sent: .*took too long.*unchanged and still in Drafts/
      );
      expect(text).toContain('Next step: Wait a minute, then send it again.');
      expect(requests).toEqual([GET, SEND, GET]);
      expect(slots()).toBe(0);
    }
  }
);

test('the send deadline includes all retries', async () => {
  writes = [429, 429];
  const { pending } = await waiting('send');
  readDelay = 15000;
  expect(await finish(pending)).toMatch(/^Draft not sent: .*took too long/);
  expect(requests).toEqual([GET, SEND, GET, SEND, GET]);
  expect(slots()).toBe(0);
});

test('a slow read before the first POST does not count towards the deadline', async () => {
  readDelay = 31000;
  const pending = start('send');
  await jest.advanceTimersByTimeAsync(31002);
  readDelay = 1;
  expect(await finish(pending)).toContain('sent successfully');
  expect(requests).toEqual([GET, SEND, GET, SEND]);
  expect(slots()).toBe(1);
});

test('a slow delete re-check can still proceed', async () => {
  const { pending } = await waiting('delete');
  readDelay = 31000;
  expect(await finish(pending)).toContain('Recoverable Items');
  expect(requests).toEqual([GET, DELETE, GET, DELETE]);
});

test('each retry uses the latest draft and remembers the account', async () => {
  writes = [429, 429];
  const { pending } = await waiting('send');
  draft.from = own;
  expect(await finish(pending)).toContain('**From**: me@example.com');
  expect(requests).toEqual([GET, SEND, GET, 'GET me', GET, SEND, GET, SEND]);
  expect(slots()).toBe(1);
});

const sharedMailbox = 'team@example.com';
const sharedGet = `GET users/${sharedMailbox}/messages/d`;
const aliasGet = (n) => `GET users/alias${n}@example.com/messages/d`;

test.each([false, true])(
  'a brief 429 after a sender lookup allows the first send (shared=%s)',
  async (shared) => {
    writes = [];
    draft.from = shared ? person('alias1@example.com') : own;
    onLookup = () => {
      readFailure = 429;
    };
    const pending = start('send', shared ? { sharedMailbox } : {});
    await jest.advanceTimersByTimeAsync(500);
    expect(slots()).toBe(0);
    readFailure = null;
    expect(await finish(pending)).toContain('sent successfully');
    const get = shared ? sharedGet : GET;
    const send = shared ? `POST users/${sharedMailbox}/messages/d/send` : SEND;
    expect(requests).toEqual([
      get,
      shared ? aliasGet(1) : 'GET me',
      get,
      get,
      send,
    ]);
    expect(slots()).toBe(1);
  }
);

test('a shared From lookup is followed by a fresh read and remembered', async () => {
  draft.from = person('alias1@example.com');
  const sent = `POST users/${sharedMailbox}/messages/d/send`;
  expect(await finish(start('send', { sharedMailbox }))).toMatch(
    /sent successfully/
  );
  expect(requests).toEqual([
    sharedGet,
    aliasGet(1),
    sharedGet,
    sent,
    sharedGet,
    sent,
  ]);
  expect(slots()).toBe(1);
});

test('three successive changes of shared From stop the send', async () => {
  let n = 1;
  draft.from = person('alias1@example.com');
  onLookup = () => {
    draft.from = person(`alias${++n}@example.com`);
  };
  expect(await finish(start('send', { sharedMailbox }))).toMatch(
    /keeps changing/
  );
  expect(requests).toEqual([
    sharedGet,
    aliasGet(1),
    sharedGet,
    aliasGet(2),
    sharedGet,
    aliasGet(3),
  ]);
  expect(slots()).toBe(0);
});

test('four simultaneous retries use their own slots for checks', async () => {
  writes = [429, 429, 429, 429];
  const sends = Array.from({ length: 4 }, () => start('send'));
  await jest.runAllTimersAsync();
  const four = (key) => Array(4).fill(key);
  expect(requests).toEqual([
    ...four(GET),
    ...four(SEND),
    ...four(GET),
    ...four(SEND),
  ]);
  for (const result of await Promise.all(sends)) {
    expect(result.isError).toBeUndefined();
  }
  expect(slots()).toBe(4);
});

test.each([false, true])(
  'cancel during the wait or GET (reading=%s)',
  async (reading) => {
    const { pending } = await waiting('send');
    if (reading) await jest.advanceTimersByTimeAsync(502);
    controller.abort();
    expect(await finish(pending)).toMatch(/cancelled/);
    expect(requests).toEqual(reading ? [GET, SEND, GET] : [GET, SEND]);
    expect(slots()).toBe(0);
  }
);

describe.each([false, true])('delete with immutable IDs %s', (immutable) => {
  test.each([
    [429, true, null, /Recoverable Items/],
    [429, false, null, /not a draft/],
    [429, true, 404, /Draft not found/],
    [429, true, 429, failedDelete],
    [
      503,
      false,
      null,
      /is not a draft, so draft action=delete refused it and nothing was changed/,
    ],
    [503, true, 404, /gone.*most likely deleted.*first attempt/i],
    [504, true, 503, /may have been deleted.*first attempt/i],
  ])(
    'after %i, isDraft=%s, read failure=%s',
    async (first, isDraft, status, reason) => {
      config.USE_IMMUTABLE_IDS = immutable;
      writes = [first];
      const { pending } = await waiting('delete');
      draft.isDraft = isDraft;
      readFailure = status;
      const repeated = isDraft && !status;
      const text = await finish(pending);
      expect(Boolean((await pending).isError)).toBe(!repeated);
      expect(requests).toEqual([
        GET,
        DELETE,
        GET,
        ...(repeated ? [DELETE] : []),
      ]);
      expect(text).toMatch(reason);
      if (first >= 500) expect(text).not.toContain('ID is wrong');
      if (first >= 500 && status === 404) expect(text).toMatch(/check Drafts/i);
      if (!isDraft || status === 404) {
        expect(text).not.toContain('could not be checked again');
      }
      expect(slots('draft')).toBe(0);
      if (immutable) {
        expect(https.request.mock.calls.at(-1)[1].headers.Prefer).toContain(
          'ImmutableId'
        );
      }
    }
  );
});

test('cancelling the check after a 503 leaves the first delete uncertain', async () => {
  writes = [503];
  const { pending } = await waiting('delete');
  await jest.advanceTimersByTimeAsync(502);
  controller.abort();
  const text = await finish(pending);
  expect(requests).toEqual([GET, DELETE, GET]);
  expect(text).toMatch(/cancelled.*may have been deleted/i);
  expect(text).not.toMatch(/unchanged|not sent or saved/);
});

test.each([
  [429, 'still a draft', true, null, [GET, DELETE], /was deleted/],
  [429, 'sent', false, null, [GET], /is not a draft/],
  [429, 'check failed', true, 429, [GET, DELETE], /was deleted/],
  [429, 'cancelled', true, null, [DELETE], /was deleted/],
  [503, 'sent', false, null, [GET], /is not a draft/],
  [503, 'gone', true, 404, [GET], /gone.*most likely deleted.*first attempt/i],
  [503, 'check failed', true, 503, [GET, DELETE], /was deleted/],
  [503, 'cancelled', true, null, [DELETE], /was deleted/],
])(
  'discard a refused reply after %i: %s',
  async (first, label, isDraft, status, retry, reason) => {
    writes = [first];
    draft.toRecipients = [blocked];
    const pending = start('reply', { id: 'original' });
    await jest.advanceTimersByTimeAsync(500);
    expect(requests).toEqual([REPLY, DELETE]);
    draft.isDraft = isDraft;
    readFailure = status;
    if (label === 'cancelled') controller.abort();
    const text = await finish(pending);
    expect(requests).toEqual([REPLY, DELETE, ...retry]);
    expect(text).toContain('OUTLOOK_ALLOWED_RECIPIENTS');
    expect(text).toMatch(reason);
    if (status === 404) expect(text).toMatch(/check Drafts/i);
    expect(slots('draft')).toBe(retry.includes(DELETE) ? 0 : 1);
  }
);

test('cleanup stops when the reply is no longer a draft after a 504', async () => {
  writes = [504];
  draft.toRecipients = [blocked];
  const pending = start('reply', { id: 'original' });
  await jest.advanceTimersByTimeAsync(500);
  draft.isDraft = false;
  const text = await finish(pending);
  expect(requests).toEqual([REPLY, DELETE, GET]);
  expect(text).not.toMatch(/nothing was changed/);
  expect(text).toMatch(/created.*tried to delete.*is not a draft/i);
  expect(text).toContain('could not confirm the deletion');
  expect(text).toMatch(/not.*again/i);
  expect(slots('draft')).toBe(1);
});

test('an unencodable ID leaves the only reply slot free', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    OUTLOOK_MAX_DRAFT_PER_SESSION: '1',
  });
  const text = await finish(start('reply', { id: '\ud800' }));
  expect(requests).toEqual([]);
  const next = await finish(start('reply', { id: 'original' }));
  expect({ text, next, requests }).toMatchObject({
    text: expect.stringMatching(/ID.*Unicode/i),
    next: expect.stringContaining('Reply draft created'),
    requests: [REPLY],
  });
});
