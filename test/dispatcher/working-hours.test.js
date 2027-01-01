/** Working hours through the dispatcher, with Graph stubbed (#581, #606). */
jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
}));

const { callGraphAPI } = require('../../utils/graph-api');
const { tokenStorage } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const dispatch = createRequestHandler(TOOLS);
const HOURS = {
  startTime: '09:00:00.0000000',
  endTime: '17:00:00.0000000',
  daysOfWeek: ['monday'],
  timeZone: { name: 'UTC' },
};

async function change(fields, signal) {
  const args = { action: 'set-working-hours', ...fields };
  const result = await dispatch(
    {
      method: 'tools/call',
      params: { name: 'mailbox-settings', arguments: args },
    },
    { signal }
  );
  return { ...result, text: result.content[0].text };
}

const methods = () => callGraphAPI.mock.calls.map(([, method]) => method);
const patches = () =>
  callGraphAPI.mock.calls
    .filter(([, method]) => method === 'PATCH')
    .map(([, , , body]) => body.workingHours);

let stored;
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation();
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('stub');
  stored = { ...HOURS };
  callGraphAPI.mockReset().mockImplementation((_, method, _path, body) => {
    if (method === 'GET') return Promise.resolve({ ...stored });
    Object.assign(stored, body.workingHours);
    return Promise.resolve({});
  });
});
afterEach(() => jest.restoreAllMocks());

test.each([
  ['9:00', '09:00:00.0000000'],
  ['09:00', '09:00:00.0000000'],
  ['09:00:00', '09:00:00.0000000'],
  ['9:05:30', '09:05:30.0000000'],
])('sends %s with a two-digit hour and seconds', async (startTime, sent) => {
  const result = await change({ startTime });
  expect(patches()[0].startTime).toBe(sent);
  expect(result.text).toMatch(/^Working hours updated!/);
});

test.each([
  [{ endTime: '9:30' }, { endTime: '09:30:00.0000000' }],
  [{ daysOfWeek: ['Friday'] }, { daysOfWeek: ['friday'] }],
  [{ timeZone: 'UTC' }, { timeZone: { name: 'UTC' } }],
])('sends only %j', async (args, sent) => {
  await change(args);
  expect(patches()).toEqual([sent]);
  expect(methods()).toEqual(['PATCH', 'GET']);
});

test('overlapping calls keep both changes', async () => {
  stored.startTime = '08:00:00.0000000';
  const results = await Promise.all([
    change({ startTime: '09:00' }),
    change({ endTime: '18:00' }),
  ]);
  expect(stored).toMatchObject({
    startTime: '09:00:00.0000000',
    endTime: '18:00:00.0000000',
  });
  for (const result of results) {
    expect(result.text).toMatch(/^Working hours updated!/);
  }
});

test('the first change is read back before the next write', async () => {
  const [first, second] = await Promise.all([
    change({ startTime: '08:00' }),
    change({ startTime: '10:00' }),
  ]);
  expect(first._meta.settings.startTime).toBe('08:00:00.0000000');
  expect(second._meta.settings.startTime).toBe('10:00:00.0000000');
  expect(methods()).toEqual(['PATCH', 'GET', 'PATCH', 'GET']);
});

test('a cancelled waiter sends nothing and the next call still runs', async () => {
  let release;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  callGraphAPI.mockReturnValueOnce(wait);
  const first = change({ startTime: '09:00' });
  const controller = new AbortController();
  const skipped = change({ startTime: '10:00' }, controller.signal);
  const last = change({ endTime: '18:00' });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  const duringWait = methods();
  controller.abort();
  release({});
  const results = await Promise.all([first, skipped, last]);
  expect(duringWait).toEqual(['PATCH']);
  expect(results[1].text).toMatch(/cancelled/);
  expect(results[2].text).toMatch(/^Working hours updated!/);
  expect(methods()).toEqual(['PATCH', 'GET', 'PATCH', 'GET']);
  expect(patches()).toEqual([
    { startTime: HOURS.startTime },
    { endTime: '18:00:00.0000000' },
  ]);
});

test.each([
  [412, 'ErrorIrresolvableConflict', /nothing was changed.*retry once/is],
  [
    400,
    'ErrorInvalidTimeSettings',
    /startTime.*before.*endTime.*both.*one call/is,
  ],
])(
  'a %i refusal explains how to retry and releases the queue',
  async (status, graphCode, step) => {
    const error = Object.assign(new Error('private response'), {
      status,
      graphCode,
    });
    callGraphAPI.mockRejectedValueOnce(error);
    const [failed, next] = await Promise.all([
      change({ startTime: '19:00' }),
      change({ endTime: '20:00' }),
    ]);
    expect(methods()).toEqual(['PATCH', 'PATCH', 'GET']);
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain(graphCode);
    expect(failed.text).toMatch(step);
    expect(failed.text).not.toMatch(/may have been made|private response/);
    expect(next.text).toMatch(/^Working hours updated!/);
  }
);

test('a conflict on a retry cannot rule out the first write (#570)', async () => {
  const error = Object.assign(new Error('private response'), {
    status: 412,
    graphCode: 'ErrorIrresolvableConflict',
    afterServerError: true,
  });
  callGraphAPI.mockRejectedValueOnce(error);
  const result = await change({ startTime: '08:00' });
  expect(result.text).toMatch(/first attempt.*may have worked/i);
  expect(result.text).not.toMatch(/nothing was changed/i);
});

test('an empty day list clears the week and shows none', async () => {
  const result = await change({ daysOfWeek: [] });
  expect(patches()[0].daysOfWeek).toEqual([]);
  expect(result.text).toMatch(/Work Days.*none/i);
  expect(result._meta.settings.daysOfWeek).toEqual([]);
});

describe('what Graph actually stored', () => {
  beforeEach(() => {
    callGraphAPI.mockImplementation((_, method) =>
      Promise.resolve(method === 'GET' ? stored : {})
    );
  });

  test('nothing matched, so give both values and advise against repeating', async () => {
    const result = await change({ startTime: '08:00', endTime: '16:00' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^Working hours.*not applied/);
    expect(result.text).toMatch(/startTime.*08:00.*09:00/);
    expect(result.text).toMatch(/endTime.*16:00.*17:00/);
    expect(result.text).toMatch(/Next step: .*do not repeat/i);
    expect(result._meta.settings).toEqual(HOURS);
  });

  test('names the fields that matched and those that did not', async () => {
    const result = await change({
      startTime: '9:00',
      endTime: '16:00',
      daysOfWeek: ['friday'],
      timeZone: 'Australia/Melbourne',
    });
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(/^Working hours.*partially applied/i);
    expect(result.text).toMatch(/applied.*startTime/i);
    expect(result.text).toMatch(/endTime.*16:00.*17:00/);
    expect(result.text).toMatch(/daysOfWeek.*friday.*monday/i);
    expect(result.text).toMatch(/timeZone.*Australia\/Melbourne.*UTC/);
    expect(result._meta.notApplied).toEqual([
      'endTime',
      'daysOfWeek',
      'timeZone',
    ]);
    expect(result._meta.settings).toEqual(HOURS);
  });

  test('compares minutes, day sets and the measured Windows zone name', async () => {
    stored.startTime = '09:05:00.0000000';
    stored.daysOfWeek = ['Monday', 'FRIDAY'];
    stored.timeZone = { name: 'AUS Eastern Standard Time' };
    const result = await change({
      startTime: '9:05:30',
      daysOfWeek: ['friday', 'Monday', 'monday'],
      timeZone: 'Australia/Melbourne',
    });
    expect(result.text).toMatch(/^Working hours updated!/);
    expect(result.text).toContain('09:05');
    expect(result.text).not.toMatch(/09:05:30|not applied|asked for/i);
    expect(result._meta.notApplied).toBeUndefined();
  });

  test('zone names ignore case', async () => {
    expect((await change({ timeZone: 'utc' })).text).toMatch(
      /^Working hours updated!/
    );
  });

  test.each([
    ['UTC', 'AUS Eastern Standard Time'],
    ['AUS Eastern Standard Time', 'UTC'],
    ['Etc/UTC', 'AUS Eastern Standard Time'],
    ['GMT', 'GMT Standard Time'],
    ['GMT Standard Time', 'Etc/GMT'],
  ])('%s and %s are different zones', async (timeZone, name) => {
    stored.timeZone = { name };
    const result = await change({ timeZone });
    expect(result.isError).toBe(true);
    expect(result._meta.notApplied).toEqual(['timeZone']);
    expect(result.text).not.toContain('another name');
  });

  test('a Windows name shared by more than one city is not a mismatch', async () => {
    stored.timeZone = { name: 'AUS Eastern Standard Time' };
    const result = await change({ timeZone: 'Australia/Sydney' });
    expect(result.isError).toBeUndefined();
    expect(result.text).not.toMatch(/not applied|warning/i);
    expect(result._meta.notApplied).toBeUndefined();
  });

  test('an unresolved zone pair is reported neutrally', async () => {
    stored.timeZone = { name: 'Other Standard Time' };
    const result = await change({ timeZone: 'Europe/Paris' });
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(
      /asked for .*Europe\/Paris.*stored as .*Other Standard Time/i
    );
    expect(result.text).not.toMatch(/not applied|warning|updated!/i);
    expect(result._meta.notApplied).toBeUndefined();
  });

  test('an unreadable result keeps only the requested fields', async () => {
    callGraphAPI
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('private response'));
    const result = await change({ startTime: '8:30', daysOfWeek: [] });
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(/accepted, but .*could not be confirmed/);
    expect(result.text).not.toMatch(/private response|End Time|Time Zone/);
    expect(result._meta).toEqual({
      confirmed: false,
      requested: { startTime: '08:30:00.0000000', daysOfWeek: [] },
    });
  });

  test('missing zone name leaves only what was sent, unconfirmed', async () => {
    stored.timeZone = {};
    const result = await change({ timeZone: 'UTC' });
    expect(result.text).toMatch(/accepted, but .*could not be confirmed/);
    expect(result._meta).toEqual({
      confirmed: false,
      requested: { timeZone: { name: 'UTC' } },
    });
  });
});
