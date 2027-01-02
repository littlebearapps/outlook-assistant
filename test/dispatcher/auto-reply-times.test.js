// Fractional schedule boundaries and the configured zone as displayed (#444).
jest.mock('../../utils/graph-api');

const config = require('../../config');
const { tokenStorage } = require('../../auth');
const { callGraphAPI } = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const dispatch = createRequestHandler(TOOLS);
const call = (name, args) =>
  dispatch({ method: 'tools/call', params: { name, arguments: args } });
const local = '2026-12-20T09:00:00';
const utc = '2026-12-19T22:00:00';
const schedule = (args) =>
  call('mailbox-settings', {
    action: 'set-auto-replies',
    startDateTime: local,
    endDateTime: '2026-12-20T10:00:00',
    ...args,
  });

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  jest.replaceProperty(config, 'DEFAULT_TIMEZONE', 'Australia/Melbourne');
  callGraphAPI.mockReset().mockResolvedValue({ status: 'scheduled' });
});
afterEach(() => jest.restoreAllMocks());

test.each([
  [`${local}.900000001`, `${utc}.899Z`, 'before', false],
  [`${local}.9`, `${local}.1`, 'before', true],
  [`${local}.9`, `${utc}.900Z`, 'when', true],
])(
  'refuses %s to %s before sign-in',
  async (startDateTime, endDateTime, reason, dryRun) => {
    const result = await schedule({ startDateTime, endDateTime, dryRun });
    expect(result.content[0].text).toContain(`ends ${reason} it starts`);
    expect(result.isError).toBe(true);
    expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  }
);

test.each([
  [local, `${local}.900`, 'when'],
  [`${local}.100+11:00`, `${local}.900`, 'before'],
  [`${local}.1`, `${local}.2`, 'when'],
  [`${utc}.100Z`, `${local}.101`, 'before'],
])(
  'refuses %s to %s as sent (#444)',
  async (startDateTime, endDateTime, reason) => {
    for (const dryRun of [false, true]) {
      const result = await schedule({ startDateTime, endDateTime, dryRun });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`ends ${reason} it starts`);
      expect(result.content[0].text).toContain('whole seconds');
      expect(result.content[0].text).toContain('Next step:');
      expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  }
);

test.each([
  [`${local}.1`, `${local}.200+11:00`, '000', '200'],
  [`${utc}.100Z`, `${utc}.101Z`, '100', '101'],
])(
  'compares fractions without changing the PATCH for %s to %s',
  async (startDateTime, endDateTime, startMs, endMs) => {
    const result = await schedule({ startDateTime, endDateTime });
    expect(result.isError).not.toBe(true);
    const patch = callGraphAPI.mock.calls.find(
      ([, method]) => method === 'PATCH'
    );
    expect(patch[3].automaticRepliesSetting).toMatchObject({
      scheduledStartDateTime: {
        dateTime: `${utc}.${startMs}Z`,
        timeZone: 'UTC',
      },
      scheduledEndDateTime: {
        dateTime: `${utc}.${endMs}Z`,
        timeZone: 'UTC',
      },
    });
  }
);

const zone = `Bad<img>${'a'.repeat(40)}TAIL`;
const shown = `Bad&lt;img>${'a'.repeat(32)}`;
const windows = `${zone} Standard Time`;

test.each([
  [`${zone}\nmore`, {}, "isn't a time zone name"],
  [zone, { startDateTime: 'bad' }, 'Invalid startDateTime'],
  [windows, { startDateTime: `${utc}Z` }, "can't be compared"],
])(
  'clips and escapes %s in the refusal for %j',
  async (setting, args, reason) => {
    config.DEFAULT_TIMEZONE = setting;
    const result = await schedule(args);
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain(reason);
    expect(text).toContain(shown);
    expect(text).not.toMatch(/TAIL|<img>/);
    expect(text).toContain('Next step:');
    expect(callGraphAPI).not.toHaveBeenCalled();
  }
);

test('clips the Windows zone in a preview but keeps the actual setting', async () => {
  config.DEFAULT_TIMEZONE = windows;
  const result = await schedule({ dryRun: true });
  expect(result._meta.settings.scheduledStartDateTime.timeZone).toBe(windows);
  expect(result.content[0].text).toContain(`read in ${shown} (`);
  expect(result.content[0].text).not.toMatch(/TAIL|<img>/);
});

test('clips the Windows zone in the next step after a 400', async () => {
  config.DEFAULT_TIMEZONE = windows;
  callGraphAPI.mockRejectedValue(
    Object.assign(new Error('private'), { status: 400 })
  );
  const result = await schedule();
  expect(
    callGraphAPI.mock.calls[0][3].automaticRepliesSetting.scheduledStartDateTime
      .timeZone
  ).toBe(windows);
  expect(result.content[0].text).toContain(`it is "${shown}"`);
  expect(result.content[0].text).not.toMatch(/TAIL|<img>|private/);
});

test('a follow-up flag refusal also bounds the default zone', async () => {
  config.DEFAULT_TIMEZONE = zone;
  const result = await call('update-email', {
    action: 'flag',
    id: 'm',
    startDateTime: local,
    dueDateTime: '2026-12-20T08:00:00',
  });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain(shown);
  expect(result.content[0].text).not.toContain('TAIL');
});

test('a calendar preview also bounds the default zone', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    OUTLOOK_DEFAULT_TIMEZONE: zone,
  });
  await jest.isolateModulesAsync(async () => {
    const { calendarTools } = require('../../calendar');
    const result = await createRequestHandler(calendarTools)({
      method: 'tools/call',
      params: {
        name: 'create-event',
        arguments: {
          subject: 'Test',
          start: local,
          end: '2026-12-20T10:00:00',
          dryRun: true,
        },
      },
    });
    expect(result._meta.event.start.timeZone).toBe(zone);
    expect(result.content[0].text).toContain(`(${shown})`);
    expect(result.content[0].text).not.toContain('TAIL');
  });
});
