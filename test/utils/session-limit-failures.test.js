/**
 * What a failed write does to the session limit (#431).
 *
 * The slot used to be taken before sign-in and the Graph write and kept
 * whatever happened, so with a small cap an expired session or a refused
 * request locked the user out until a restart. Now only a write that
 * happened, or may have (5xx, 408, timeout, network failure), uses a slot.
 *
 * Every rate-limited action is checked, apart from manage-event update, which
 * has to read the event first: test/calendar/update-session-limit.test.js.
 * Modules are reloaded per test so each
 * one starts with fresh counters.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const ENV_KEYS = [
  'OUTLOOK_MAX_EMAILS_PER_SESSION',
  'OUTLOOK_MAX_SEND_EMAIL_PER_SESSION',
  'OUTLOOK_MAX_DRAFT_PER_SESSION',
  'OUTLOOK_MAX_CREATE_EVENT_PER_SESSION',
  'OUTLOOK_MAX_MANAGE_RULES_PER_SESSION',
  'OUTLOOK_ALLOWED_RECIPIENTS',
];

const RULE = { id: 'r1', displayName: 'R', sequence: 1, isEnabled: true };

/** Every action that takes a slot: [label, limiter bucket, call]. */
const ACTIONS = [
  [
    'send-email',
    'send-email',
    () =>
      require('../../email/send')({
        to: 'a@example.com',
        subject: 'S',
        body: 'B',
      }),
  ],
  ...[
    ['create', { subject: 'S' }],
    ['update', { id: 'd1', subject: 'S' }],
    ['reply', { id: 'm1' }],
    ['reply-all', { id: 'm1' }],
    ['forward', { id: 'm1', to: 'a@example.com' }],
    ['send', { id: 'd1' }],
  ].map(([action, args]) => [
    `draft ${action}`,
    action === 'send' ? 'send-email' : 'draft',
    () => require('../../email/draft')({ action, ...args }),
  ]),
  [
    'create-event',
    'create-event',
    () =>
      require('../../calendar/create')({
        subject: 'S',
        start: '2026-10-06T10:00:00',
        end: '2026-10-06T10:30:00',
      }),
  ],
  ...[
    ['create', { name: 'R2', containsSubject: 'x', markAsRead: true }],
    ['update', { ruleId: 'r1', isEnabled: false }],
    ['reorder', { ruleName: 'R', sequence: 2 }],
    ['delete', { ruleId: 'r1' }],
  ].map(([action, args]) => [
    `manage-rules ${action}`,
    'manage-rules',
    () =>
      require('../../rules')
        .rulesTools.find((t) => t.name === 'manage-rules')
        .handler({ action, ...args }),
  ]),
];

/** A failed Graph response, as utils/graph-api.js raises it. */
const graphError = (status, extra = {}) =>
  Object.assign(
    status === 401
      ? new Error('UNAUTHORIZED')
      : new Error(`API call failed with status ${status}: {}`),
    { status, ...extra }
  );

let callGraphAPI;
let ensureAuthenticated;
let savedEnv;
/** Answers for the next writes, in order; then every write succeeds. */
let writeOutcomes;

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.OUTLOOK_MAX_EMAILS_PER_SESSION = '1';
  jest.resetModules();
  mockSinglePage();
  ({ callGraphAPI } = require('../../utils/graph-api'));
  ({ ensureAuthenticated } = require('../../auth'));
  ensureAuthenticated.mockResolvedValue('test_token');
  writeOutcomes = [];
  callGraphAPI.mockImplementation((_token, method, path) => {
    if (method === 'GET') {
      return Promise.resolve(
        /messageRules$/.test(path)
          ? { value: [RULE] }
          : { id: 'd1', isDraft: true }
      );
    }
    const outcome = writeOutcomes.shift();
    return outcome ? Promise.reject(outcome) : Promise.resolve({ id: 'x' });
  });
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const writes = () =>
  callGraphAPI.mock.calls.filter(([, method]) => method !== 'GET');
const used = (bucket) =>
  require('../../utils/safety')
    .describeSessionLimits()
    .find((line) => line.startsWith(`${bucket}:`));

describe.each(ACTIONS)('%s', (_label, bucket, call) => {
  test('a sign-in failure uses no slot', async () => {
    ensureAuthenticated.mockRejectedValueOnce(
      new Error('Authentication required')
    );
    const failed = await call();
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toMatch(/Authentication required/);
    expect(used(bucket)).toContain('0 used');

    expect((await call()).isError).toBeUndefined();
    expect(used(bucket)).toContain('1 used');
  });

  test.each([400, 401, 403, 404, 413, 429])(
    'a %i on the write gives the slot back',
    async (status) => {
      writeOutcomes = [graphError(status)];
      const failed = await call();
      expect(failed.isError).toBe(true);
      expect(writes()).toHaveLength(1);
      expect(used(bucket)).toContain('0 used');

      expect((await call()).isError).toBeUndefined();
      expect(writes()).toHaveLength(2);
    }
  );

  test.each([
    ['a 500', graphError(500)],
    ['a 503', graphError(503)],
    ['a 408', graphError(408)],
    [
      'a timeout',
      Object.assign(new Error('Network error during API call: timed out'), {
        code: 'ETIMEDOUT',
      }),
    ],
    ['an unreadable answer', new Error('Error parsing API response: x')],
    [
      'a 4xx that followed a server error on the same write',
      graphError(404, { afterServerError: true }),
    ],
  ])('%s on the write keeps the slot', async (_name, error) => {
    writeOutcomes = [error];
    expect((await call()).isError).toBe(true);
    expect(used(bucket)).toContain('1 used');

    const next = await call();
    expect(next.content[0].text).toMatch(/Rate limit reached/);
    expect(writes()).toHaveLength(1);
  });

  test('overlapping calls never write more than the limit', async () => {
    const results = await Promise.all([call(), call(), call()]);

    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(writes()).toHaveLength(1);
    expect(used(bucket)).toContain('1 used');
  });

  test('a failed call gives back only its own slot', async () => {
    process.env.OUTLOOK_MAX_EMAILS_PER_SESSION = '2';
    await call();
    writeOutcomes = [graphError(400)];
    await call();
    expect(used(bucket)).toContain('1 used');
  });
});

test('a used-up limit refuses before sign-in', async () => {
  for (const [, , call] of ACTIONS) {
    await call();
    ensureAuthenticated.mockClear();
    const refused = await call();
    expect(refused.content[0].text).toMatch(/Rate limit reached/);
    expect(ensureAuthenticated).not.toHaveBeenCalled();
  }
});

// #433: the tips call ran first, so a blocked send still reached Graph and
// could ask the user to acknowledge warnings for a send refused anyway.
describe('checkRecipients with a limit that refuses (#433)', () => {
  const args = {
    to: 'a@example.com',
    subject: 'S',
    body: 'B',
    checkRecipients: true,
  };
  const CHECKED = [
    ['send-email', (extra) => require('../../email/send')(extra)],
    [
      'draft create',
      (extra) => require('../../email/draft')({ action: 'create', ...extra }),
    ],
  ];

  test.each(CHECKED)('%s refuses before the tips call', async (_l, run) => {
    process.env.OUTLOOK_MAX_EMAILS_PER_SESSION = '0';
    const refused = await run(args);
    expect(refused.content[0].text).toMatch(/is blocked/);
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test.each(CHECKED)('a %s dry run still checks', async (_l, run) => {
    process.env.OUTLOOK_MAX_EMAILS_PER_SESSION = '0';
    const preview = await run({ ...args, dryRun: true });
    expect(preview.isError).toBeUndefined();
    expect(callGraphAPI.mock.calls.map(([, , path]) => path)).toEqual([
      'me/getMailTips',
    ]);
  });
});

test('a reorder that went through keeps its slot when reading the order back fails', async () => {
  // The order is read back after the PATCH; a failure there is not a refusal.
  const [, , reorder] = ACTIONS.find(([l]) => l === 'manage-rules reorder');
  let lists = 0;
  const answer = callGraphAPI.getMockImplementation();
  callGraphAPI.mockImplementation((token, method, path) =>
    method === 'GET' && ++lists > 1
      ? Promise.reject(graphError(403))
      : answer(token, method, path)
  );
  await reorder();
  expect(writes()).toHaveLength(1);
  expect(used('manage-rules')).toContain('1 used');
});

test('a delete by ID that Graph answers 404 uses no slot when listing failed', async () => {
  callGraphAPI.mockImplementation((_token, method) =>
    Promise.reject(graphError(method === 'GET' ? 503 : 404))
  );
  const [, , del] = ACTIONS.find(([l]) => l === 'manage-rules delete');
  expect((await del()).isError).toBe(true);
  expect(writes()).toHaveLength(1);
  expect(used('manage-rules')).toContain('0 used');
});
