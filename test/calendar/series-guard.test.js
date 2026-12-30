/**
 * manage-event and recurring events (#405). A series ID stands for every
 * occurrence, so each action refuses it unless `scope: "series"` says that is
 * what is meant, and refuses when it can't tell what the ID stands for.
 */
const config = require('../../config');
const { calendarTools } = require('../../calendar');
const { coerceArgsAgainstSchema } = require('../../utils/schema-coerce');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const tool = calendarTools.find((t) => t.name === 'manage-event');

const EVENT = {
  subject: 'Weekly sync',
  start: { dateTime: '2026-04-02T22:00:00.0000000', timeZone: 'UTC' },
  end: { dateTime: '2026-04-02T23:00:00.0000000', timeZone: 'UTC' },
  isOrganizer: true,
  isCancelled: false,
  organizer: { emailAddress: { address: 'me@company.com' } },
  attendees: [{ emailAddress: { address: 'a@company.com' }, type: 'optional' }],
};
const INVITE = {
  ...EVENT,
  isOrganizer: false,
  organizer: { emailAddress: { address: 'boss@company.com' } },
};

/** Each action: extra arguments, the write it makes, and its preview's lead. */
const ACTIONS = [
  ['cancel', {}, 'POST', 'me/events/e1/cancel', 'Cancels'],
  ['decline', {}, 'POST', 'me/events/e1/decline', 'Declines'],
  ['delete', {}, 'DELETE', 'me/events/e1', 'Deletes'],
  ['update', { subject: 'New' }, 'PATCH', 'me/events/e1', 'Updates'],
];

/** Serve the event on a read; `event` may be an Error. */
function serve(event) {
  callGraphAPI.mockImplementation((_token, method, path) => {
    if (method !== 'GET') return Promise.resolve({ id: 'e1' });
    if (path === 'me') return Promise.resolve({ mail: 'me@company.com' });
    return event instanceof Error
      ? Promise.reject(event)
      : Promise.resolve(event);
  });
}

const eventFor = (action, extra) => ({
  ...(action === 'decline' ? INVITE : EVENT),
  ...extra,
});

function call(action, args, context) {
  const { args: coerced, error } = coerceArgsAgainstSchema(
    { action, eventId: 'e1', ...args },
    tool.inputSchema
  );
  expect(error).toBeUndefined();
  return tool.handler(coerced, context);
}

const writes = () =>
  callGraphAPI.mock.calls.filter(([, method]) => method !== 'GET');
const eventReads = () =>
  callGraphAPI.mock.calls.filter(
    ([, method, path]) => method === 'GET' && path === 'me/events/e1'
  );
const text = (result) => result.content[0].text;

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation();
  ensureAuthenticated.mockResolvedValue('token');
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe.each(ACTIONS)('%s', (action, extra, method, path, verb) => {
  test.each([false, true])(
    'a series ID without scope is refused, nothing sent (dryRun %s)',
    async (dryRun) => {
      serve(eventFor(action, { type: 'seriesMaster' }));

      const result = await call(action, { ...extra, dryRun });

      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/whole recurring series/);
      expect(text(result)).toMatch(/[Nn]othing was changed/);
      // Both ways forward.
      expect(text(result)).toMatch(/one occurrence.*`list-events`/);
      expect(text(result)).toMatch(/scope: "series"/);
      expect(writes()).toEqual([]);
    }
  );

  test('a series ID with scope: "series" goes through', async () => {
    serve(eventFor(action, { type: 'seriesMaster' }));

    const result = await call(action, { ...extra, scope: 'series' });

    expect(result.isError).toBeUndefined();
    expect(writes()).toHaveLength(1);
    expect(writes()[0].slice(1, 3)).toEqual([method, path]);
    // scope is ours: Graph never sees it.
    expect(JSON.stringify(writes()[0])).not.toContain('scope');
  });

  test.each([
    ['singleInstance', null],
    ['occurrence', 'master-1'],
    ['exception', 'master-1'],
  ])('%s goes through without scope', async (type, seriesMasterId) => {
    serve(eventFor(action, { type, seriesMasterId }));

    const result = await call(action, extra);

    expect(result.isError).toBeUndefined();
    expect(writes()).toHaveLength(1);
    expect(writes()[0].slice(1, 3)).toEqual([method, path]);
    expect(eventReads()).toHaveLength(1);
  });

  test.each([false, true])(
    'scope: "series" on one occurrence is refused, never widened (dryRun %s)',
    async (dryRun) => {
      serve(
        eventFor(action, { type: 'occurrence', seriesMasterId: 'master-1' })
      );

      const result = await call(action, { ...extra, scope: 'series', dryRun });

      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/one occurrence/);
      expect(text(result)).toContain('master-1');
      expect(text(result)).toMatch(/without `scope`/);
      expect(writes()).toEqual([]);
    }
  );

  test('scope: "series" on a single event is refused', async () => {
    serve(eventFor(action, { type: 'singleInstance', seriesMasterId: null }));

    const result = await call(action, { ...extra, scope: 'series' });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/isn't recurring/);
    expect(text(result)).toMatch(/without `scope`/);
    expect(writes()).toEqual([]);
  });

  test.each([
    ['no type', {}],
    ['a type we do not know', { type: 'somethingNew' }],
  ])('%s is refused, scope or not', async (_name, fields) => {
    serve(eventFor(action, fields));

    for (const scope of [{}, { scope: 'series' }]) {
      const result = await call(action, { ...extra, ...scope });
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/[Nn]othing was changed/);
      expect(text(result)).toMatch(/Next step: /);
    }
    expect(writes()).toEqual([]);
  });

  test.each([false, true])(
    'a failed read is refused and says nothing was changed (dryRun %s)',
    async (dryRun) => {
      serve(
        Object.assign(
          new Error('API call failed with status 503: secret body'),
          {
            status: 503,
            graphCode: 'ServiceUnavailable',
          }
        )
      );

      const result = await call(action, { ...extra, dryRun });

      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(
        /could not read it first, so nothing was changed \(503 ServiceUnavailable\)/
      );
      expect(text(result)).not.toContain('secret');
      expect(writes()).toEqual([]);
    }
  );

  test('nothing is sent once the client has cancelled the call', async () => {
    // The read can wait out several retries, and the client gives up.
    const client = new AbortController();
    serve(eventFor(action, { type: 'singleInstance' }));
    const read = callGraphAPI.getMockImplementation();
    callGraphAPI.mockImplementation((...sent) => {
      client.abort();
      return read(...sent);
    });

    const result = await call(action, extra, { signal: client.signal });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/cancelled.*nothing was changed/);
    expect(text(result)).toMatch(/Next step: /);
    expect(writes()).toEqual([]);
  });

  test.each([
    ['seriesMaster', { scope: 'series' }, 'series', /every occurrence/],
    ['occurrence', {}, 'occurrence', /one occurrence/i],
    ['singleInstance', {}, 'event', null],
  ])(
    'the result says what it acted on (%s)',
    async (type, scope, expected, wording) => {
      serve(eventFor(action, { type, seriesMasterId: 'm' }));

      const result = await call(action, { ...extra, ...scope });

      expect(text(result)).toMatch(/success/);
      expect(result._meta.appliesTo).toBe(expected);
      if (wording) expect(text(result)).toMatch(wording);
      else expect(text(result)).not.toMatch(/occurrence|series/);
    }
  );

  test('a failed write keeps its own message, without the body', async () => {
    serve(eventFor(action, { type: 'singleInstance' }));
    const read = callGraphAPI.getMockImplementation();
    callGraphAPI.mockImplementation((...sent) =>
      sent[1] === 'GET'
        ? read(...sent)
        : Promise.reject(
            Object.assign(
              new Error('API call failed with status 500: secret body'),
              { status: 500, graphCode: 'InternalServerError' }
            )
          )
    );

    const result = await call(action, extra);

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(
      /^Error \w+ event \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(text(result)).not.toMatch(/secret|nothing was changed/);
  });

  test.each([
    [
      'America/Los_Angeles',
      'singleInstance',
      '2027-01-02T00:00:00',
      'on 2027-01-01 (all day)',
    ],
    [
      'Australia/Melbourne',
      'singleInstance',
      '2027-01-02T00:00:00',
      'on 2027-01-01 (all day)',
    ],
    [
      'America/Los_Angeles',
      'seriesMaster',
      '2027-01-04T00:00:00',
      'on 2027-01-01 to 2027-01-03 (all day)',
    ],
    [
      'Australia/Melbourne',
      'singleInstance',
      '2027-01-02T01:00:00',
      'all day (dates unknown, starts 1 Jan 2027, 11:00 am GMT+11:00)',
    ],
  ])(
    'all-day preview in %s for %s ending %s',
    async (zone, type, end, when) => {
      jest.replaceProperty(config, 'DEFAULT_TIMEZONE', zone);
      serve(
        eventFor(action, {
          type,
          isAllDay: true,
          start: { dateTime: '2027-01-01T00:00:00', timeZone: 'UTC' },
          end: { dateTime: end, timeZone: 'UTC' },
        })
      );

      const series = type === 'seriesMaster';
      const result = await call(action, {
        ...extra,
        ...(series && { scope: 'series' }),
        dryRun: true,
      });

      const title = series
        ? `the whole series 'Weekly sync' (every occurrence, first ${when})`
        : `'Weekly sync' ${when}`;
      expect(text(result)).toContain(`${verb} ${title}`);
      expect(eventReads()[0][4].$select.split(',')).toContain('isAllDay');
      expect(writes()).toEqual([]);
    }
  );

  test('a preview says the whole series would change', async () => {
    serve(eventFor(action, { type: 'seriesMaster' }));

    const result = await call(action, {
      ...extra,
      scope: 'series',
      dryRun: true,
    });

    expect(text(result)).toMatch(/^DRY RUN — nothing was changed\./);
    expect(text(result)).toContain(
      `${verb} the whole series 'Weekly sync' (every occurrence, first on 3 Apr 2026, 9:00 am GMT+11:00)`
    );
    expect(result._meta.appliesTo).toBe('series');
    expect(writes()).toEqual([]);
    expect(eventReads()).toHaveLength(1);
  });

  test('a preview says only one occurrence would change', async () => {
    serve(eventFor(action, { type: 'occurrence', seriesMasterId: 'm' }));

    const result = await call(action, { ...extra, dryRun: true });

    expect(text(result)).toContain(
      `${verb} one occurrence of 'Weekly sync' on 3 Apr 2026`
    );
    expect(result._meta.appliesTo).toBe('occurrence');
  });

  test('a preview of a single event reads as before', async () => {
    serve(eventFor(action, { type: 'singleInstance' }));

    const result = await call(action, { ...extra, dryRun: true });

    expect(text(result)).toContain(`${verb} 'Weekly sync' on 3 Apr 2026`);
    expect(result._meta.appliesTo).toBe('event');
  });
});

test('update reads the type and the current attendees in one request', async () => {
  serve({ ...EVENT, type: 'occurrence', seriesMasterId: 'm' });

  await call('update', { attendees: ['a@company.com'] });

  expect(eventReads()).toHaveLength(1);
  expect(eventReads()[0][4].$select.split(',')).toEqual(
    expect.arrayContaining(['type', 'seriesMasterId', 'attendees'])
  );
  expect(writes()[0][3].attendees[0].type).toBe('optional');
});

test('an unknown scope is refused by the schema', () => {
  const { error } = coerceArgsAgainstSchema(
    { action: 'delete', eventId: 'e1', scope: 'occurrence' },
    tool.inputSchema
  );
  expect(error).toBeDefined();
});

test('the tool description explains series IDs', () => {
  expect(tool.description).toMatch(/scope: "series"/);
  expect(tool.description.length).toBeLessThanOrEqual(1024);
});
