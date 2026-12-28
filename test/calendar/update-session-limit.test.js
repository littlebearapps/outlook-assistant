/**
 * A manage-event update that adds an attendee sends an invitation, so it
 * counts towards the create-event session limit. The event is read first to
 * see who is new; an update that adds nobody is never limited.
 *
 * Everything goes through the dispatcher. The Graph stub answers only the
 * fields a read selects, keeps what is written, gives the event a new version
 * each time and checks `If-Match`, as Graph does. Modules are reloaded per test, so each
 * one starts with fresh counters.
 */
jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
}));

const DEFAULT_LIMIT = 'OUTLOOK_MAX_EMAILS_PER_SESSION';
const OWN_LIMIT = 'OUTLOOK_MAX_CREATE_EVENT_PER_SESSION';
const ENV_KEYS = [DEFAULT_LIMIT, OWN_LIMIT, 'OUTLOOK_ALLOWED_RECIPIENTS'];

const person = (address, type = 'required') => ({
  type,
  emailAddress: { address },
});
const EVENT = {
  '@odata.etag': 'W/"v1"',
  id: 'E',
  type: 'singleInstance',
  subject: 'Planning',
  isOrganizer: true,
  isCancelled: false,
  isAllDay: false,
  organizer: { emailAddress: { address: 'me@example.com' } },
  attendees: [
    person('Ann@Example.com', 'optional'),
    person('room@example.com', 'resource'),
  ],
  start: { dateTime: '2027-01-01T09:00:00', timeZone: 'UTC' },
  end: { dateTime: '2027-01-01T10:00:00', timeZone: 'UTC' },
  isOnlineMeeting: false,
  onlineMeeting: null,
  onlineMeetingUrl: null,
  body: { contentType: 'html', content: '<p>Old agenda</p>' },
};
/** An update that adds these people to the ones on EVENT. */
const adds = (...names) => ({
  attendees: ['ann', 'room', ...names].map((name) => `${name}@example.com`),
});
const ADDS_BOB = adds('bob');

const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let handler;
let callGraphAPI;
/** The event as it is now. */
let event;
/** Someone else's change just before each write in turn, if any. */
let meanwhile;
/** What each write in turn throws; then every write succeeds. */
let failures;

/** Change the event, which gives it a new version. */
let version;
const change = (fields) => {
  version += 1;
  event = { ...event, ...fields, '@odata.etag': `W/"v${version}"` };
};
const failure = (status, extra) =>
  Object.assign(new Error(`API call failed with status ${status}: {}`), {
    status,
    ...extra,
  });

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  jest.resetModules();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ({ callGraphAPI } = require('../../utils/graph-api'));
  jest
    .spyOn(require('../../auth').tokenStorage, 'getValidAccessToken')
    .mockResolvedValue('token');
  const { createRequestHandler } = require('../../request-handler');
  handler = createRequestHandler(require('../../tools').TOOLS);
  event = EVENT;
  version = 1;
  meanwhile = [];
  failures = [];
  callGraphAPI.mockReset();
  const answer = (method, path, body, query, headers = {}) => {
    if (method !== 'GET') {
      const theirs = meanwhile.shift();
      if (theirs) change(theirs);
      const failed = failures.shift();
      if (failed) throw failed;
      const wanted = headers['If-Match'];
      if (wanted && wanted !== event['@odata.etag']) throw failure(412);
      change(body);
      return event;
    }
    if (path === 'me') return { mail: 'me@example.com' };
    const fields = query.$select.split(',');
    return Object.fromEntries(
      Object.entries(event).filter(
        ([name]) => name === '@odata.etag' || fields.includes(name)
      )
    );
  };
  callGraphAPI.mockImplementation((_token, ...request) =>
    Promise.resolve().then(() => answer(...request))
  );
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const call = async (name, args) => {
  const result = await handler({
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return { result, text: result.content[0].text };
};
const update = (args) =>
  call('manage-event', { action: 'update', eventId: 'E', ...args });
const requests = (wanted) =>
  callGraphAPI.mock.calls.filter(([, method]) => method === wanted);
const writes = () => requests('PATCH');
const used = () =>
  /create-event: \d+ per session, (\d+) used/.exec(
    require('../../utils/safety').describeSessionLimits().join('\n')
  )?.[1];

function expectRefused({ result, text }, why, who = 'bob') {
  expect(result.isError).toBe(true);
  expect(text).toMatch(why);
  expect(text).toMatch(/^Event not updated/);
  expect(text).toContain(`it would add ${who}@example.com, and`);
  expect(text).toMatch(/Nothing was sent or changed/);
  expect(text).toMatch(/Next step: Tell the user/);
}

describe('a limit that allows no invitations', () => {
  test.each([
    [DEFAULT_LIMIT, '0', /create-event is blocked: OUTLOOK_MAX_EMAILS_.*=0/],
    [OWN_LIMIT, '0', /create-event is blocked: OUTLOOK_MAX_CREATE_EVENT_.*=0/],
    [DEFAULT_LIMIT, 'none', /OUTLOOK_MAX_EMAILS_.* not a whole number/],
  ])('%s=%s refuses an update that adds someone', async (key, value, why) => {
    process.env[key] = value;
    expectRefused(await update({ ...ADDS_BOB, subject: 'New' }), why);
    expect(requests('GET')).toHaveLength(1);
    expect(writes()).toHaveLength(0);
  });

  test.each([
    ['an object with a type', { email: 'bob@example.com', type: 'optional' }],
    ['a room', { email: 'bob@example.com', type: 'resource' }],
    ['spaces around the address', { email: ' bob@example.com ' }],
  ])('someone given as %s is new too', async (_name, bob) => {
    process.env[DEFAULT_LIMIT] = '0';
    const typed = { email: 'ann@example.com', type: 'optional' };
    expectRefused(await update({ attendees: [typed, bob] }), /is blocked/);
    expect(writes()).toHaveLength(0);
  });

  test.each([
    ['has no attendees', { attendees: [] }],
    ['comes back without its attendees', { attendees: undefined }],
    ['has one without an address', { attendees: [{ emailAddress: {} }] }],
    ['is a whole series', { type: 'seriesMaster' }],
    ['is one occurrence', { type: 'occurrence' }],
  ])('an event that %s', async (_name, fields) => {
    process.env[DEFAULT_LIMIT] = '0';
    change(fields);
    const scope = fields.type === 'seriesMaster' ? { scope: 'series' } : {};
    const { result, text } = await update({ ...ADDS_BOB, ...scope });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/would add .*bob@example\.com.*is blocked/);
    expect(writes()).toHaveLength(0);
  });

  test.each([
    ['the time', { start: '2027-01-02T09:00:00' }],
    ['the text', { body: 'New agenda' }],
    ['nobody on the list', { attendees: [] }],
    ['null attendees', { attendees: null, subject: 'New' }],
    ['the same people', { attendees: ['ANN@example.com', 'room@example.com'] }],
    ['one person fewer', { attendees: ['ann@example.com'] }],
    [
      'another type for the same address',
      { attendees: [{ email: 'ann@example.com', type: 'required' }] },
    ],
    [
      'the organiser on the list',
      { attendees: ['ann@example.com', 'Me@example.com'] },
    ],
  ])('an update of %s goes through', async (_name, args) => {
    process.env[DEFAULT_LIMIT] = '0';
    const { result, text } = await update(args);
    expect(result.isError).toBeUndefined();
    expect(text).toMatch(/updated successfully/);
    expect(writes()).toHaveLength(1);
  });

  test('the preview is given, and says the limit would refuse it', async () => {
    process.env[DEFAULT_LIMIT] = '0';
    const { result, text } = await update({ ...ADDS_BOB, dryRun: true });
    expect(result.isError).toBeUndefined();
    expect(text).toMatch(/Added \(sent an invitation\): bob@example\.com/);
    expect(text).toMatch(
      /real update would be refused.*create-event session limit \(OUTLOOK_MAX_EMAILS_PER_SESSION=0\), which allows none/
    );
    expect(writes()).toHaveLength(0);
  });

  test('the preview of an update that adds nobody does not', async () => {
    process.env[DEFAULT_LIMIT] = '0';
    const { text } = await update({ subject: 'New', dryRun: true });
    expect(text).not.toMatch(/session limit/);
  });

  test('the other refusals come first', async () => {
    process.env[DEFAULT_LIMIT] = '0';
    change({ type: 'seriesMaster' });
    expect((await update(ADDS_BOB)).text).toMatch(/whole recurring series/);
    change({ type: 'singleInstance', isOnlineMeeting: true });
    expect((await update({ ...ADDS_BOB, body: 'New' })).text).toMatch(
      /online meeting/
    );
    callGraphAPI.mockClear();
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'elsewhere.test';
    expect((await update(ADDS_BOB)).text).toMatch(/OUTLOOK_ALLOWED_RECIPIENTS/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });
});

describe('a limit of one', () => {
  beforeEach(() => {
    process.env[DEFAULT_LIMIT] = '1';
  });

  test('one update takes one slot, however many it adds', async () => {
    const both = adds('bob', 'cat');
    expect((await update(both)).result.isError).toBeUndefined();
    expect(used()).toBe('1');
    const more = adds('bob', 'cat', 'dan');
    expectRefused(await update(more), /Rate limit reached: 1 create/, 'dan');
    expect(writes()).toHaveLength(1);

    const preview = await update({ ...more, dryRun: true });
    expect(preview.text).toMatch(/PER_SESSION=1\), which is used up/);
  });

  test('the same update again adds nobody, so it still goes through', async () => {
    await update(ADDS_BOB);
    expect((await update(ADDS_BOB)).result.isError).toBeUndefined();
    expect(writes()).toHaveLength(2);
    expect(used()).toBe('1');
  });

  test('is shared with create-event', async () => {
    const details = { subject: 'S', start: EVENT.start, end: EVENT.end };
    await update(ADDS_BOB);
    const refused = await call('create-event', details);
    expect(refused.text).toMatch(/Rate limit reached: 1 create-event/);
    expect(requests('POST')).toHaveLength(0);
  });

  test('its own setting wins over the general one', async () => {
    process.env[OWN_LIMIT] = '2';
    await update(adds('bob'));
    const second = await update(adds('bob', 'cat'));
    expect(second.result.isError).toBeUndefined();
    const third = await update(adds('bob', 'cat', 'dan'));
    expect(third.text).toMatch(/Rate limit reached: 2 .*CREATE_EVENT_PER/);
  });

  test('previews and updates that add nobody take no slot', async () => {
    await update({ ...ADDS_BOB, dryRun: true });
    await update({ subject: 'New' });
    await update({ attendees: ['ann@example.com'] });
    expect(used()).toBe('0');
  });

  test('overlapping updates never invite more than the limit', async () => {
    await Promise.all(['bob', 'cat', 'dan'].map((name) => update(adds(name))));
    expect(writes()).toHaveLength(1);
  });

  test.each([400, 401, 403, 404, 429])(
    'a %i gives the slot back',
    async (status) => {
      failures = [failure(status)];
      expect((await update(ADDS_BOB)).result.isError).toBe(true);
      expect(used()).toBe('0');
      expect((await update(ADDS_BOB)).result.isError).toBeUndefined();
    }
  );

  test.each([
    ['a 500', failure(500)],
    ['a 408', failure(408)],
    ['a lost answer', new Error('Network error during API call: x')],
    ['a 412 after a 503', failure(412, { afterServerError: true })],
  ])('%s keeps it', async (_name, error) => {
    failures = [error];
    expect((await update(ADDS_BOB)).result.isError).toBe(true);
    expect(used()).toBe('1');
  });
});

/** The update rests on who was on the event when it was read. */
describe.each([
  ['alone', {}],
  ['with a new body', { body: 'New agenda' }],
])('attendees %s, on an event that changes after it was read', (_n, extra) => {
  const THEIRS = { subject: 'Renamed' };
  const SAME = { ...adds(), ...extra };
  const BOB = { ...ADDS_BOB, ...extra };
  const versions = () => writes().map((request) => request[5]['If-Match']);
  const GONE = { attendees: [EVENT.attendees[1]] };

  beforeEach(() => {
    process.env[DEFAULT_LIMIT] = '1';
  });

  test('it is sent for the version that was read', async () => {
    await update(SAME);
    expect(versions()).toEqual(['W/"v1"']);
  });

  test('both tries share one slot', async () => {
    meanwhile = [THEIRS];
    expect((await update(BOB)).result.isError).toBeUndefined();
    expect(versions()).toEqual(['W/"v1"', 'W/"v2"']);
    expect(used()).toBe('1');
  });

  test('a second 412 is refused and gives back only its own slot', async () => {
    process.env[DEFAULT_LIMIT] = '3';
    await update(BOB);
    expect(used()).toBe('1');
    meanwhile = [THEIRS, THEIRS];
    const { result, text } = await update({ ...adds('bob', 'cat'), ...extra });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/changed after it was read, so nothing was changed/);
    expect(writes()).toHaveLength(3);
    expect(used()).toBe('1');
  });

  test('a second try without a clear answer keeps the slot', async () => {
    failures = [failure(412), failure(500)];
    expect((await update(BOB)).result.isError).toBe(true);
    expect(used()).toBe('1');
  });

  test('someone taken off meanwhile is new, and refused at 0', async () => {
    process.env[DEFAULT_LIMIT] = '0';
    meanwhile = [GONE];
    expectRefused(await update(SAME), /create-event is blocked/, 'ann');
    expect(writes()).toHaveLength(1);
    expect(event.attendees).toEqual(GONE.attendees);
  });

  test('or takes a slot', async () => {
    meanwhile = [GONE];
    expect((await update(SAME)).result.isError).toBeUndefined();
    expect(writes()).toHaveLength(2);
    expect(used()).toBe('1');
  });

  test('someone added meanwhile is not new, so no slot is used', async () => {
    meanwhile = [
      { attendees: [...EVENT.attendees, person('bob@example.com')] },
    ];
    expect((await update(BOB)).result.isError).toBeUndefined();
    expect(used()).toBe('0');
  });

  test('an event that became a series is not updated', async () => {
    meanwhile = [{ type: 'seriesMaster' }];
    expect((await update(SAME)).result.isError).toBe(true);
    expect(writes()).toHaveLength(1);
  });

  describe('when Graph gives no version', () => {
    beforeEach(() => {
      event = { ...EVENT };
      delete event['@odata.etag'];
    });

    test.each([false, true])(
      'an update that adds nobody is refused, dryRun %s',
      async (dryRun) => {
        meanwhile = [GONE];
        const { result, text } = await update({ ...SAME, dryRun });
        expect(result.isError).toBe(true);
        expect(text).toMatch(/version.*[Nn]othing was changed/);
        expect(text).toMatch(/Next step:.*in Outlook/);
        expect(writes()).toHaveLength(0);
      }
    );

    test('one that adds someone takes its slot', async () => {
      expect((await update(BOB)).result.isError).toBeUndefined();
      expect(versions()).toEqual([undefined]);
      expect(used()).toBe('1');
    });
  });
});

test('without a limit nothing more is read, checked or refused', async () => {
  const typed = { email: 'bob@example.com', type: 'required' };
  expect((await update({ attendees: [typed] })).result.isError).toBeUndefined();
  expect(requests('GET')[0][4].$select).toBe('type,seriesMasterId');
  expect(writes()[0][5]).toEqual({});

  delete event['@odata.etag'];
  expect((await update(ADDS_BOB)).result.isError).toBeUndefined();
  expect((await update(ADDS_BOB)).result.isError).toBeUndefined();
});
