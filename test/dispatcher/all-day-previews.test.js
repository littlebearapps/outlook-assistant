/**
 * manage-event previews name an all-day event by its dates, as list-events
 * does (#537). Its times are midnight UTC whatever zone it was booked in, so
 * as a local time it became an 11 am meeting in Melbourne and the evening
 * before in Los Angeles.
 *
 * The stub honours `$select`, as Graph does: a field that isn't asked for
 * isn't there.
 */
jest.mock('../../utils/graph-api');

const config = require('../../config');
const graph = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');

const call = createRequestHandler(TOOLS);

const utc = (dateTime) => ({
  dateTime: `${dateTime}.0000000`,
  timeZone: 'UTC',
});
const person = (address) => ({ emailAddress: { address } });

/** An event as Graph holds it; `mine`: the signed-in user organises it. */
const allDay = (start, end, { mine = true, ...extra } = {}) => ({
  id: 'e1',
  type: 'singleInstance',
  subject: 'Offsite',
  isAllDay: true,
  start: utc(start),
  end: utc(end),
  isOrganizer: mine,
  isCancelled: false,
  organizer: person(mine ? 'me@example.com' : 'boss@example.com'),
  attendees: [],
  ...extra,
});

const ONE_DAY = ['2027-01-01T00:00:00', '2027-01-02T00:00:00'];
const THREE_DAYS = ['2026-12-26T00:00:00', '2026-12-29T00:00:00'];

/** One event, or a page of one, with only the fields `$select` names. */
function read(event, path, { $select } = {}) {
  if (path === 'me') return { mail: 'me@example.com' };
  const picked = Object.fromEntries(
    $select
      .split(',')
      .filter((field) => field in event)
      .map((field) => [field, event[field]])
  );
  return path === 'me/calendarView' ? { value: [picked] } : picked;
}

function serve(event) {
  graph.callGraphAPI.mockImplementation((_token, method, path, _body, query) =>
    method === 'GET'
      ? Promise.resolve(read(event, path, query))
      : Promise.reject(new Error(`unexpected ${method} ${path}`))
  );
}

const run = async (name, args) => {
  const result = await call({
    method: 'tools/call',
    params: { name, arguments: args },
  });
  expect(result.isError).toBeFalsy();
  return result.content[0].text;
};
const preview = (action, args = {}) =>
  run('manage-event', { action, eventId: 'e1', dryRun: true, ...args });
const list = () => run('list-events', {});

/** "9:00 am", "13:00" or a GMT offset. */
const CLOCK = /\d:\d\d|GMT/;
/** A preview's first sentence: the event it is about. */
const lead = (text) => text.split('\n').find((l) => l.includes('Offsite'));

const ZONES = ['America/Los_Angeles', 'UTC', 'Australia/Melbourne'];

/** Each action: its extra arguments, and whether the user is the organiser. */
const ACTIONS = [
  ['update', { subject: 'New' }, true],
  ['update', { subject: 'New' }, false],
  ['decline', {}, false],
  ['decline', { sendResponse: false }, false],
  ['decline', {}, true], // Graph would refuse it; the event is still named
  ['cancel', {}, true],
  ['cancel', {}, false],
  ['delete', {}, true],
  ['delete', {}, false],
];

const ownZone = config.DEFAULT_TIMEZONE;

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation();
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});

afterEach(() => {
  config.DEFAULT_TIMEZONE = ownZone;
  jest.restoreAllMocks();
});

describe.each(ZONES)('all-day events shown in %s', (zone) => {
  beforeEach(() => {
    config.DEFAULT_TIMEZONE = zone;
  });

  describe.each(ACTIONS)('%s %j, organiser: %s', (action, args, mine) => {
    test('one day: its date, and no clock time', async () => {
      serve(allDay(...ONE_DAY, { mine }));
      const line = lead(await preview(action, args));

      expect(line).toContain("'Offsite' on 2027-01-01 (all day)");
      expect(line).not.toMatch(CLOCK);
      expect(await list()).toContain('All day: 2027-01-01\n');
    });

    test('several days: the first and the last, not the day after', async () => {
      serve(allDay(...THREE_DAYS, { mine }));
      const line = lead(await preview(action, args));

      expect(line).toContain("'Offsite' on 2026-12-26 to 2026-12-28 (all day)");
      expect(line).not.toMatch(CLOCK);
      expect(await list()).toContain('All day: 2026-12-26 to 2026-12-28\n');
    });

    test('a series: the dates of its first occurrence', async () => {
      serve(allDay(...ONE_DAY, { mine, type: 'seriesMaster' }));
      const line = lead(await preview(action, { ...args, scope: 'series' }));

      expect(line).toContain(
        "the whole series 'Offsite' (every occurrence, first on 2027-01-01 (all day))"
      );
      expect(line).not.toMatch(CLOCK);
    });

    test('one occurrence of a series', async () => {
      serve(
        allDay(...ONE_DAY, { mine, type: 'occurrence', seriesMasterId: 'm' })
      );
      const line = lead(await preview(action, args));

      expect(line).toContain(
        "one occurrence of 'Offsite' on 2027-01-01 (all day)"
      );
      expect(line).not.toMatch(CLOCK);
    });
  });

  test('moving one end names the dates it has now, and sends what was given', async () => {
    serve(allDay(...THREE_DAYS));
    const end = { dateTime: '2026-12-30T00:00:00', timeZone: 'UTC' };
    const text = await preview('update', { end });

    expect(lead(text)).toContain('on 2026-12-26 to 2026-12-28 (all day)');
    expect(text).toContain('"dateTime": "2026-12-30T00:00:00"');
  });
});

describe('what stays as it was', () => {
  beforeEach(() => {
    config.DEFAULT_TIMEZONE = 'Australia/Melbourne';
  });

  test('an event of 24 hours from midnight UTC that is not all-day has a time', async () => {
    serve(allDay(...ONE_DAY, { isAllDay: false }));
    const line = lead(await preview('delete'));

    expect(line).toContain("'Offsite' on 1 Jan 2027, 11:00 am GMT+11:00 from");
    expect(line).not.toContain('all day');
  });

  test('all-day with other times: says the dates are unknown, and when it starts', async () => {
    serve(allDay('2026-12-24T13:00:00', '2026-12-25T13:00:00'));

    expect(lead(await preview('delete'))).toContain(
      "'Offsite' all day (dates unknown, starts 25 Dec 2026, 12:00 am GMT+11:00)"
    );
  });

  test('all-day with no end: the date it starts, and no clock time', async () => {
    serve(allDay(...ONE_DAY, { end: undefined }));

    expect(lead(await preview('delete'))).toContain(
      "'Offsite' all day (dates unknown, starts 2027-01-01)"
    );
  });

  test('all-day with no times at all: only that the dates are unknown', async () => {
    serve(allDay(...ONE_DAY, { start: undefined, end: undefined }));

    expect(lead(await preview('delete'))).toContain(
      "'Offsite' all day (dates unknown)"
    );
  });

  test('the event is still read once', async () => {
    serve(allDay(...ONE_DAY));
    await preview('cancel');

    const reads = graph.callGraphAPI.mock.calls.filter(
      ([, , path]) => path === 'me/events/e1'
    );
    expect(reads).toHaveLength(1);
  });
});
