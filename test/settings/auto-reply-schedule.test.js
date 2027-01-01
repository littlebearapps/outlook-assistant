// set-auto-replies (#443): half a schedule used to be dropped, so
// `{enabled: true, startDateTime}` switched replies on at once with no end
// and reported success. A reversed window was sent as given, and a schedule
// beside `enabled: false` was ignored. All are refused before sign-in now.

jest.setTimeout(60_000);

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const { handleSetAutomaticReplies } = require('../../settings');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const START = '2026-12-20T00:00:00Z';
const END = '2027-01-05T00:00:00Z';
const MESSAGE = { internalReplyMessage: 'Away' };

const patches = () =>
  callGraphAPI.mock.calls.filter(([, method]) => method === 'PATCH');

beforeEach(() => {
  jest.resetAllMocks();
  ensureAuthenticated.mockResolvedValue('token');
  callGraphAPI.mockResolvedValue({ status: 'disabled' });
});

const REFUSED = [
  [
    'a start with no end, enabled',
    { enabled: true, startDateTime: START },
    '`startDateTime` was given without `endDateTime`',
  ],
  [
    'a start with no end and no enabled',
    { startDateTime: START, ...MESSAGE },
    '`startDateTime` was given without `endDateTime`',
  ],
  [
    'an end with no start',
    { enabled: true, endDateTime: END },
    '`endDateTime` was given without `startDateTime`',
  ],
  [
    'an end with no start and no enabled',
    { endDateTime: END, externalAudience: 'all' },
    '`endDateTime` was given without `startDateTime`',
  ],
  [
    'a reversed window',
    { startDateTime: END, endDateTime: START },
    'ends before it starts: 2027-01-05T00:00:00.000Z',
  ],
  [
    'a zero-length window',
    { startDateTime: START, endDateTime: START },
    'ends when it starts',
  ],
  [
    'an empty window written with different offsets',
    { startDateTime: START, endDateTime: '2026-12-20T11:00:00+11:00' },
    'ends when it starts',
  ],
  [
    'an unreadable start',
    { startDateTime: 'next Monday', endDateTime: END },
    'Invalid startDateTime',
  ],
  [
    'an unreadable end',
    { enabled: true, startDateTime: START, endDateTime: 'soon' },
    'Invalid endDateTime',
  ],
  [
    'a start with an empty end',
    { enabled: true, startDateTime: START, endDateTime: '' },
    '`startDateTime` was given without `endDateTime`',
  ],
  [
    'an end with a blank start and enabled: false',
    { enabled: false, startDateTime: ' ', endDateTime: END },
    '`enabled: false` switches automatic replies off',
  ],
  [
    'a schedule with enabled: false',
    { enabled: false, startDateTime: START, endDateTime: END },
    "`enabled: false` switches automatic replies off, so it can't be combined with a schedule",
  ],
  [
    'half a schedule with enabled: false',
    { enabled: false, startDateTime: START },
    '`enabled: false` switches automatic replies off',
  ],
];

describe.each([
  ['a real call', undefined],
  ['a dry run', true],
])('%s refuses', (_label, dryRun) => {
  test.each(REFUSED)('%s, before sign-in', async (_name, args, expected) => {
    const result = await handleSetAutomaticReplies({ ...args, dryRun });
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain(expected);
    expect(text).toContain('Nothing was changed.');
    expect(text).toMatch(/\n\nNext step: /);
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });
});

test.each([
  ['with enabled: true', { enabled: true }],
  ['without enabled', {}],
])('a full schedule %s is sent as scheduled', async (_name, extra) => {
  await handleSetAutomaticReplies({
    ...extra,
    startDateTime: START,
    endDateTime: END,
  });
  expect(patches()).toHaveLength(1);
  expect(patches()[0][3].automaticRepliesSetting).toMatchObject({
    status: 'scheduled',
    scheduledStartDateTime: {
      dateTime: '2026-12-20T00:00:00.000Z',
      timeZone: 'UTC',
    },
    scheduledEndDateTime: {
      dateTime: '2027-01-05T00:00:00.000Z',
      timeZone: 'UTC',
    },
  });
});

describe.each([
  ['null', null],
  ['empty', ''],
  ['blank', '  '],
])('%s times count as not given', (_name, value) => {
  const none = { startDateTime: value, endDateTime: value };

  test('enabled: true switches replies on with no end', async () => {
    await handleSetAutomaticReplies({ enabled: true, ...none });
    expect(patches()[0][3].automaticRepliesSetting).toEqual({
      status: 'alwaysEnabled',
    });
  });

  test('enabled: false still switches replies off', async () => {
    const result = await handleSetAutomaticReplies({ enabled: false, ...none });
    expect(result.isError).toBeUndefined();
    expect(patches()[0][3].automaticRepliesSetting.status).toBe('disabled');
  });
});

test('the dry run shows the resulting status and window', async () => {
  const result = await handleSetAutomaticReplies({
    startDateTime: START,
    endDateTime: END,
    ...MESSAGE,
    dryRun: true,
  });
  expect(result.content[0].text).toContain(
    'Status: scheduled, from 2026-12-20T00:00:00.000Z ('
  );
  expect(result.content[0].text).toContain('to 2027-01-05T00:00:00.000Z (');
  expect(result._meta.settings.status).toBe('scheduled');
  expect(patches()).toEqual([]);
});

// #444: a time without a zone was read in the server process's own zone, so
// 09:00 meant 09:00Z in the Docker image (TZ=UTC) and 22:00Z the day before
// on a Melbourne machine. It is read in OUTLOOK_DEFAULT_TIMEZONE now.
describe('times without a zone (#444)', () => {
  const { execFileSync } = require('child_process');
  const os = require('os');
  const path = require('path');
  const ROOT = path.join(__dirname, '..', '..');

  /** readSchedule in a new process: Jest can't change its own TZ. */
  function schedule(args, { TZ, zone }) {
    const env = { PATH: process.env.PATH, HOME: os.tmpdir(), TZ };
    if (zone) env.OUTLOOK_DEFAULT_TIMEZONE = zone;
    const out = execFileSync(
      process.execPath,
      [
        '-e',
        `const { readSchedule } = require('./settings/schedule');
         console.log(JSON.stringify(readSchedule(${JSON.stringify(args)})));`,
      ],
      { cwd: ROOT, env, encoding: 'utf8' }
    );
    return JSON.parse(out);
  }
  const window = (startDateTime, endDateTime) => ({
    startDateTime,
    endDateTime,
  });
  const utc = (dateTime) => ({ dateTime, timeZone: 'UTC' });

  describe.each(['UTC', 'Australia/Melbourne', 'America/New_York'])(
    'server TZ=%s',
    (TZ) => {
      test('are read in the default zone, summer and winter', () => {
        expect(
          schedule(window('2026-12-20T09:00:00', '2026-12-24T17:00'), { TZ })
        ).toMatchObject({
          start: utc('2026-12-19T22:00:00.000Z'),
          end: utc('2026-12-24T06:00:00.000Z'),
        });
        expect(
          schedule(window('2026-07-01T09:00:00', '2026-07-02T09:00:00'), {
            TZ,
            zone: 'Europe/London',
          })
        ).toMatchObject({
          start: utc('2026-07-01T08:00:00.000Z'),
          end: utc('2026-07-02T08:00:00.000Z'),
        });
      });

      test('a time with an offset or Z keeps its meaning', () => {
        const result = schedule(
          window('2026-12-20T09:00:00+01:00', '2026-12-21T09:00:00Z'),
          { TZ }
        );
        expect(result).toMatchObject({
          start: utc('2026-12-20T08:00:00.000Z'),
          end: utc('2026-12-21T09:00:00.000Z'),
        });
        expect(result.zoneNote).toBeFalsy();
      });

      test('mixed zoned and unzoned ends compare as instants', () => {
        // 09:00 in Melbourne is 22:00Z the day before, so 23:00Z is later
        // though its clock time reads earlier than the start's.
        expect(
          schedule(window('2026-12-20T09:00:00', '2026-12-19T23:00:00Z'), {
            TZ,
          }).error
        ).toBeUndefined();
        // 09:00Z is 20:00 in Melbourne, after an unzoned 19:00.
        const reversed = schedule(
          window('2026-12-20T09:00:00Z', '2026-12-20T19:00:00'),
          { TZ }
        );
        expect(reversed.error.content[0].text).toContain(
          'ends before it starts: 2026-12-20T09:00:00.000Z'
        );
      });

      test('a window across a DST change uses each side’s own offset', () => {
        // Melbourne: 4 Oct 2026 02:00 AEST (+10) → 03:00 AEDT (+11).
        expect(
          schedule(window('2026-10-04T01:30:00', '2026-10-04T03:30:00'), {
            TZ,
          })
        ).toMatchObject({
          start: utc('2026-10-03T15:30:00.000Z'),
          end: utc('2026-10-03T16:30:00.000Z'),
        });
        // 02:15+10:00 is 03:15 AEDT, so an unzoned 03:10 is before it.
        expect(
          schedule(window('2026-10-04T02:15:00+10:00', '2026-10-04T03:10:00'), {
            TZ,
          }).error
        ).toBeDefined();
      });
    }
  );

  describe('a zone name Node cannot convert (Windows)', () => {
    const options = { TZ: 'UTC', zone: 'AUS Eastern Standard Time' };

    test('goes to Graph with the time as given', () => {
      const result = schedule(
        window('2026-12-20T09:00:00', '2026-12-24T17:00:00'),
        options
      );
      expect(result).toMatchObject({
        start: {
          dateTime: '2026-12-20T09:00:00',
          timeZone: 'AUS Eastern Standard Time',
        },
        end: {
          dateTime: '2026-12-24T17:00:00',
          timeZone: 'AUS Eastern Standard Time',
        },
      });
      expect(result.zoneNote).toContain('AUS Eastern Standard Time');
    });

    test('still refuses a reversed or empty window', () => {
      for (const end of ['2026-12-19T09:00:00', '2026-12-20T09:00']) {
        const { error } = schedule(window('2026-12-20T09:00:00', end), options);
        expect(error.content[0].text).toMatch(/ends (before|when) it starts/);
      }
    });

    test('refuses a mix it cannot compare, with a next step', () => {
      const { error } = schedule(
        window('2026-12-20T09:00:00Z', '2026-12-24T17:00:00'),
        options
      );
      expect(error.content[0].text).toContain("can't be compared");
      expect(error.content[0].text).toMatch(/\n\nNext step: .*offset/);
    });
  });

  test('a window into New York’s skipped hour is not reversed', () => {
    expect(
      schedule(window('2026-03-08T01:45:00', '2026-03-08T02:30:00'), {
        TZ: 'UTC',
        zone: 'America/New_York',
      })
    ).toMatchObject({
      start: utc('2026-03-08T06:45:00.000Z'),
      end: utc('2026-03-08T07:30:00.000Z'),
    });
  });

  // A mistyped zone used to preview fine and then fail with a 400 that never
  // named the variable.
  describe('OUTLOOK_DEFAULT_TIMEZONE that names no zone', () => {
    const LOCAL = window('2026-12-20T09:00:00', '2026-12-24T17:00:00');

    test.each(['Melbourne', 'Australia/Melborne', 'AEST', 'GMT+10', 'utc+10h'])(
      '%j is refused, naming the variable',
      (zone) => {
        const { error } = schedule(LOCAL, { TZ: 'UTC', zone });
        const text = error.content[0].text;
        expect(text).toContain(`OUTLOOK_DEFAULT_TIMEZONE is "${zone}"`);
        expect(text).toContain('Nothing was changed.');
        expect(text).toMatch(/\n\nNext step: .*Australia\/Melbourne/);
      }
    );

    test('does not matter when both times have a zone', () => {
      const result = schedule(window(START, END), {
        TZ: 'UTC',
        zone: 'Melbourne',
      });
      expect(result).toMatchObject({ start: utc('2026-12-20T00:00:00.000Z') });
    });

    test.each([
      'W. Europe Standard Time',
      'Central Standard Time (Mexico)',
      'Türkiye Standard Time',
      'UTC-11',
      'UTC+12',
    ])('the Windows name %j is passed on', (zone) => {
      expect(schedule(LOCAL, { TZ: 'UTC', zone })).toMatchObject({
        start: { dateTime: '2026-12-20T09:00:00', timeZone: zone },
      });
    });
  });

  describe('a Windows zone name only Graph can check', () => {
    const config = require('../../config');
    const usual = config.DEFAULT_TIMEZONE;
    const ZONE = 'AUS Estern Standard Time';
    const args = {
      startDateTime: '2026-12-20T09:00:00',
      endDateTime: '2026-12-24T17:00:00',
      ...MESSAGE,
    };
    const refuse = () =>
      callGraphAPI.mockRejectedValue(
        Object.assign(new Error('API call failed with status 400: {}'), {
          status: 400,
          graphCode: 'ErrorInvalidTimeZone',
        })
      );
    beforeEach(() => {
      config.DEFAULT_TIMEZONE = ZONE;
    });
    afterEach(() => {
      config.DEFAULT_TIMEZONE = usual;
    });

    test('the dry run says it was not checked', async () => {
      const result = await handleSetAutomaticReplies({ ...args, dryRun: true });
      const text = result.content[0].text;
      expect(text).toContain(`read in ${ZONE} (OUTLOOK_DEFAULT_TIMEZONE)`);
      expect(text).toContain("This server doesn't know that zone name");
    });

    test('a 400 names the variable and its value', async () => {
      refuse();
      const { content } = await handleSetAutomaticReplies(args);
      expect(content[0].text).toMatch(/Next step: .*OUTLOOK_DEFAULT_TIMEZONE/);
      expect(content[0].text).toContain(ZONE);
    });

    test('a 400 with zoned times does not blame it', async () => {
      refuse();
      const { content } = await handleSetAutomaticReplies({
        startDateTime: START,
        endDateTime: END,
      });
      expect(content[0].text).toContain('400');
      expect(content[0].text).not.toContain('OUTLOOK_DEFAULT_TIMEZONE');
    });
  });

  test.each(['2026-12-20', '20/12/2026 09:00', '2026-02-30T09:00:00'])(
    'refuses %j, which has no time or no real day, before sign-in',
    async (startDateTime) => {
      const result = await handleSetAutomaticReplies({
        startDateTime,
        endDateTime: END,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Invalid startDateTime');
      expect(ensureAuthenticated).not.toHaveBeenCalled();
    }
  );

  test('the result and the dry run say which zone was used', async () => {
    const { DEFAULT_TIMEZONE } = require('../../config');
    const NOTE = `had no time zone, so it was read in ${DEFAULT_TIMEZONE} (OUTLOOK_DEFAULT_TIMEZONE)`;
    callGraphAPI.mockResolvedValue({ status: 'scheduled', ...MESSAGE });
    const args = {
      startDateTime: '2026-12-20T09:00:00',
      endDateTime: END,
      ...MESSAGE,
    };
    for (const dryRun of [true, undefined]) {
      const result = await handleSetAutomaticReplies({ ...args, dryRun });
      expect(result.content[0].text).toContain(`\`startDateTime\` ${NOTE}`);
      const zoned = await handleSetAutomaticReplies({
        ...args,
        startDateTime: START,
        dryRun,
      });
      expect(zoned.content[0].text).not.toContain('OUTLOOK_DEFAULT_TIMEZONE');
    }
  });
});
