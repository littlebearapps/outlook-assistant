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
let controller;
let onLookup;

function slots(tool = 'send-email') {
  const line = describeSessionLimits().find((s) => s.startsWith(`${tool}:`));
  return Number(/(\d+) used/.exec(line)[1]);
}

// A short delay keeps simultaneous reads in flight together at the gate.
function request(url, { method }, respond) {
  const path = decodeURIComponent(new URL(url).pathname.slice('/v1.0/'.length));
  const key = `${method} ${path}`;
  requests.push(key);
  const req = new EventEmitter();
  req.write = jest.fn();
  req.end = () =>
    setTimeout(() => {
      let status = 200;
      let body;
      if (key === REPLY) body = draft;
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
    }, 1);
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
  onLookup = () => {};
  draft = {
    id: 'd',
    isDraft: true,
    toRecipients: [person('a@example.com')],
    ccRecipients: [],
    bccRecipients: [],
  };
});

afterEach(() => {
  for (const tool of ['send-email', 'draft']) {
    while (slots(tool)) releaseRateLimit(tool);
  }
  delete process.env.OUTLOOK_MAX_EMAILS_PER_SESSION;
  delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  Object.assign(config, original);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

function start(action, extra) {
  return dispatch(
    {
      method: 'tools/call',
      params: { name: 'draft', arguments: { action, id: 'd', ...extra } },
      id: 1,
    },
    { signal: controller.signal }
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

test.each([
  ['a new Bcc', { bccRecipients: [blocked] }, null, /other@example.net/],
  ['an unread list', { ccRecipients: null }, null, /cc could not be read/i],
  ['sent elsewhere', { isDraft: false }, null, /not a draft/],
  ['removed', {}, 404, /Draft not found/],
  ['throttled', {}, 429, /could not be checked again.*unchanged/i],
  [
    'missing draft status',
    { isDraft: null },
    null,
    /could not be checked again.*unchanged/i,
  ],
  ['outage', {}, 503, /could not be checked again.*unchanged/i],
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
  expect(await finish(pending)).toMatch(
    /could not be checked again.*unchanged/i
  );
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

test('a throttled read after GET me stops before taking a slot', async () => {
  draft.from = own;
  onLookup = () => {
    readFailure = 429;
  };
  expect(await finish(start('send'))).toMatch(
    /could not be checked again.*unchanged/i
  );
  expect(requests).toEqual([GET, 'GET me', GET]);
  expect(slots()).toBe(0);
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

test('four simultaneous retries leave all four request slots free for checks', async () => {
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
    [429, true, 429, /could not be checked again.*unchanged/i],
    [503, false, null, /no longer a draft/i],
    [503, true, 404, /may have been deleted.*first attempt/i],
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
  ['still a draft', true, null, [GET, DELETE]],
  ['sent', false, null, [GET]],
  ['check failed', true, 429, [GET, DELETE]],
  ['cancelled', true, null, [DELETE]],
])('discard a refused reply: %s', async (label, isDraft, status, retry) => {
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
  expect(text).toMatch(isDraft ? /was deleted/ : /no longer a draft/);
  expect(slots('draft')).toBe(isDraft ? 0 : 1);
});
