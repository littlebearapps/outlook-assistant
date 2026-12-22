// set-auto-replies (#443): half a schedule used to be dropped, so
// `{enabled: true, startDateTime}` switched replies on at once with no end
// and reported success. A reversed window was sent as given, and a schedule
// beside `enabled: false` was ignored. All are refused before sign-in now.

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
    'an empty end',
    { enabled: true, startDateTime: START, endDateTime: '' },
    'Invalid endDateTime',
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

test('null times count as not given', async () => {
  await handleSetAutomaticReplies({
    enabled: true,
    startDateTime: null,
    endDateTime: null,
  });
  expect(patches()[0][3].automaticRepliesSetting).toEqual({
    status: 'alwaysEnabled',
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
