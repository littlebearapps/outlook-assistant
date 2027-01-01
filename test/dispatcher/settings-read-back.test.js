/**
 * What `mailbox-settings` says when Microsoft Graph took a change and only
 * reading it back failed (#535), through the dispatcher and the real Graph
 * client. Everything is a local stub: no automatic reply is ever switched on.
 */
jest.setTimeout(30_000);

const mockSignIn = jest.fn();
jest.mock('../../auth', () => ({
  ...jest.requireActual('../../auth'),
  ensureAuthenticated: mockSignIn,
}));

const config = require('../../config');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { startGraphStub, json, until } = require('../helpers/graph-stub');

const BODY_TEXT = 'text from the response body';
const HOURS = {
  startTime: '09:00:00.0000000',
  endTime: '17:00:00.0000000',
  daysOfWeek: ['monday', 'tuesday'],
  timeZone: { name: 'AUS Eastern Standard Time' },
};
const REPLIES = {
  action: 'set-auto-replies',
  enabled: true,
  externalAudience: 'all',
  externalReplyMessage: 'Away until Monday',
};
const NEW_HOURS = { action: 'set-working-hours', startTime: '08:30' };

const { REQUEST_TIMEOUT_MS } = config;
let graph;
/** Answers the read before a write, the write, and the read after it. */
let readBefore;
let write;
let readBack;

const refuse = (status, code, headers) => (res) =>
  json(res, { error: { code, message: BODY_TEXT } }, status, headers);
const reply = (body) => (res) => json(res, body);

beforeEach(async () => {
  mockSignIn.mockReset().mockResolvedValue('test-token');
  jest.spyOn(console, 'error').mockImplementation();
  readBefore = reply(HOURS);
  write = reply({});
  readBack = reply({ status: 'alwaysEnabled' });
  graph = await startGraphStub((req, res) => {
    if (req.method !== 'GET') return write(res);
    return (graph.seen('PATCH').length > 0 ? readBack : readBefore)(res);
  });
});

afterEach(async () => {
  await graph.stop();
  config.REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_MS;
  console.error.mockRestore();
});

function start(args) {
  const controller = new AbortController();
  const result = createRequestHandler(TOOLS)(
    {
      method: 'tools/call',
      params: { name: 'mailbox-settings', arguments: args },
      id: 1,
    },
    { signal: controller.signal }
  ).then((r) => ({ ...r, text: r.content[0].text }));
  return { result, cancel: () => controller.abort() };
}
const run = (args) => start(args).result;
const callLine = () =>
  console.error.mock.calls.flat().find((l) => /tool=mailbox-settings/.test(l));

const ACTIONS = [
  ['automatic replies', REPLIES, 'automaticRepliesSetting'],
  ['working hours', NEW_HOURS, 'workingHours'],
];

describe.each(ACTIONS)('%s: the change was accepted', (what, args, section) => {
  test.each([
    ['403', refuse(403, 'ErrorAccessDenied'), '403 ErrorAccessDenied'],
    // A wait this long is not sat out, so the test needs no retries.
    [
      '503',
      refuse(503, 'ServiceUnavailable', { 'retry-after': '120' }),
      '503 ServiceUnavailable',
    ],
    ['500', refuse(500, 'Boom'), '500 Boom'],
    ['404', refuse(404, 'ErrorItemNotFound'), '404 ErrorItemNotFound'],
    ['dropped connection', (res) => res.destroy(), 'ECONNRESET'],
    ['unreadable answer', (res) => res.end('<html>'), ''],
    ['empty answer', reply({}), ''],
    ['null answer', reply(null), ''],
  ])('and reading it back failed (%s)', async (_, fail, label) => {
    readBack = fail;
    const result = await run(args);
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(
      new RegExp(`^The ${what} change was accepted, but it could not be`)
    );
    expect(result.text).toContain(label);
    expect(result.text).toMatch(/unknown/);
    expect(result.text).toMatch(
      new RegExp(`Next step: .*mailbox-settings.*action=get.*${section}`)
    );
    // Nothing that reads as a failed, refused or finished change
    expect(result.text).not.toMatch(/Error setting|refused|updated!/);
    expect(result.text).not.toMatch(/undefined|null|Not configured|Not set/);
    expect(result.text).not.toContain(BODY_TEXT);
    // What is stored is unknown, so nothing is passed off as the settings
    expect(result._meta).toEqual({
      requested: expect.any(Object),
      confirmed: false,
    });
    expect(graph.seen('PATCH')).toHaveLength(1);
    expect(callLine()).toMatch(/outcome=ok/);
  });

  test('a read-back that times out', async () => {
    config.REQUEST_TIMEOUT_MS = 60;
    readBack = () => {};
    const result = await run(args);
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(/was accepted, but .*could not be confirmed/);
    expect(result.text).toContain('ETIMEDOUT');
    expect(graph.seen('PATCH')).toHaveLength(1);
  });

  test('an expired sign-in: sign in first, then check', async () => {
    readBack = refuse(401, 'InvalidAuthenticationToken');
    const result = await run(args);
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(/^The .* change was accepted/);
    expect(result.text).toMatch(/Next step: .*action=authenticate.*action=get/);
  });

  test('a long throttle: how long to wait before checking', async () => {
    readBack = refuse(429, 'ApplicationThrottled', { 'retry-after': '120' });
    const result = await run(args);
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(/Next step: .*120 seconds.*action=get/);
  });

  test('a cancel while the change was in flight', async () => {
    let finish;
    write = (res) => {
      finish = () => json(res, {});
    };
    const { result, cancel } = start(args);
    await until(() => finish);
    const before = graph.requests.length;
    cancel();
    finish();
    const { isError, text } = await result;
    expect(isError).toBeUndefined();
    expect(text).toMatch(/^The .* change was accepted/);
    expect(text).toContain('cancelled');
    expect(text).not.toMatch(/not sent/);
    expect(graph.requests).toHaveLength(before);
    expect(callLine()).toMatch(/cancelled=yes/);
  });

  test('a cancel while it was read back', async () => {
    let reading = false;
    readBack = () => {
      reading = true;
    };
    const { result, cancel } = start(args);
    await until(() => reading);
    cancel();
    const { isError, text } = await result;
    expect(isError).toBeUndefined();
    expect(text).toMatch(/^The .* change was accepted/);
    expect(text).toContain('cancelled');
  });
});

describe('automatic replies that may be on', () => {
  beforeEach(() => {
    readBack = refuse(403, 'ErrorAccessDenied');
  });

  test('says they may be going to other people, and what was sent', async () => {
    const { text, _meta } = await run(REPLIES);
    expect(text).toMatch(/may be on now.*other people/);
    expect(text).toContain('alwaysEnabled');
    expect(text).toContain('all external senders');
    expect(text).toContain('Away until Monday');
    expect(text).toMatch(/Outlook on the web/);
    expect(_meta.requested).toEqual({
      status: 'alwaysEnabled',
      externalAudience: 'all',
      externalReplyMessage: 'Away until Monday',
    });
  });

  test('names the window of a schedule and the zone it was read in', async () => {
    const { text } = await run({
      action: 'set-auto-replies',
      startDateTime: '2030-03-01T09:00:00',
      endDateTime: '2030-03-08T09:00:00',
      internalReplyMessage: 'Away',
    });
    expect(text).toMatch(/may go to other people from .*2030/);
    expect(text).toMatch(/Time zone/);
  });

  test('switching off: they may still be on', async () => {
    const { text } = await run({ action: 'set-auto-replies', enabled: false });
    expect(text).toMatch(/may still be on.*other people/);
    expect(text).not.toMatch(/may be on now|1970/);
  });

  test('a new message alone: says nothing about switching on', async () => {
    const { text } = await run({
      action: 'set-auto-replies',
      externalReplyMessage: 'Back soon',
    });
    expect(text).toMatch(/If automatic replies are on/);
    expect(text).not.toMatch(/may be on now|may still be on|alwaysEnabled/);
  });

  test('settings that come back without a status confirm nothing', async () => {
    readBack = reply({ externalAudience: 'all' });
    const result = await run(REPLIES);
    expect(result.text).toMatch(/^The automatic replies change was accepted/);
    expect(result.text).not.toContain('Scheduled');
    expect(result._meta.confirmed).toBe(false);
  });

  test('a different status that was read back keeps its own warning', async () => {
    const stored = {
      status: 'disabled',
      externalAudience: 'all',
      externalReplyMessage: 'Away until Monday',
    };
    readBack = reply(stored);
    const { text, isError, _meta } = await run(REPLIES);
    expect(isError).toBeUndefined();
    expect(text).toMatch(/Requested status `alwaysEnabled` but Graph applied/);
    expect(text).not.toMatch(/could not be confirmed|left out/);
    expect(_meta).toEqual({ settings: stored });
  });

  test('what was asked for but left out of the read-back is not confirmed', async () => {
    readBack = reply({ status: 'alwaysEnabled' });
    const { text, isError, _meta } = await run(REPLIES);
    expect(isError).toBeUndefined();
    expect(text).toMatch(/^Automatic replies updated!/);
    expect(text).toMatch(
      /Warning.*left out `externalReplyMessage` and `externalAudience`.*unknown/
    );
    expect(text).toMatch(/Next step: .*action=get/);
    // No default is passed off as what is stored
    expect(text).not.toMatch(/Audience\*\*: none|blank reply|undefined/);
    expect(_meta).toEqual({
      settings: { status: 'alwaysEnabled' },
      confirmed: false,
      unconfirmed: ['externalReplyMessage', 'externalAudience'],
    });
  });

  test('a schedule left out of the read-back is not confirmed', async () => {
    readBack = reply({ status: 'scheduled' });
    const { _meta } = await run({
      action: 'set-auto-replies',
      startDateTime: '2030-03-01T09:00:00Z',
      endDateTime: '2030-03-08T09:00:00Z',
    });
    expect(_meta.unconfirmed).toEqual(['startDateTime', 'endDateTime']);
  });

  test('a message cleared to nothing may come back as null', async () => {
    readBack = reply({ status: 'disabled', internalReplyMessage: null });
    const { text, _meta } = await run({
      action: 'set-auto-replies',
      internalReplyMessage: '',
    });
    expect(text).not.toContain('left out');
    expect(_meta.confirmed).toBeUndefined();
  });

  test('a reply message is quoted as one line of plain text', async () => {
    const { text } = await run({
      ...REPLIES,
      externalReplyMessage: 'Away\n\n<b>until `Monday`',
    });
    expect(text).toContain('External reply: `` Away <b>until `Monday` ``');
  });
});

describe('action=get says when Graph leaves something out', () => {
  const get = (section, settings) => {
    readBefore = reply(settings);
    return run({ action: 'get', section });
  };

  test.each([
    ['empty', {}],
    ['null', null],
    ['without a status', { internalReplyMessage: 'Away' }],
  ])('automatic replies: %s', async (_, settings) => {
    const { text } = await get('automaticRepliesSetting', settings);
    expect(text).toMatch(/\*\*Status\*\*: not given by Microsoft Graph/);
    expect(text).toMatch(/\*\*External Audience\*\*: not given/);
    expect(text).toMatch(/Outlook on the web/);
    expect(text).not.toMatch(/Scheduled|Not configured|: none/);
  });

  test('automatic replies: no audience', async () => {
    const { text } = await get('automaticRepliesSetting', {
      status: 'alwaysEnabled',
    });
    expect(text).toContain('Always Enabled');
    expect(text).toMatch(/\*\*External Audience\*\*: not given/);
  });

  test('automatic replies in all settings', async () => {
    const { text } = await get('all', { automaticRepliesSetting: {} });
    expect(text).toMatch(/\*\*Status\*\*: not given/);
  });

  test.each([
    ['empty', {}],
    ['null', null],
  ])('working hours: %s', async (_, settings) => {
    const { text } = await get('workingHours', settings);
    expect(text).toMatch(/\*\*Start Time\*\*: not given by Microsoft Graph/);
    expect(text).not.toMatch(/Not set|Not configured/);
  });
});

describe('working hours', () => {
  test('lists only what was sent', async () => {
    readBack = refuse(403, 'ErrorAccessDenied');
    const { text, _meta } = await run(NEW_HOURS);
    expect(_meta.requested).toEqual({ startTime: '08:30:00.0000000' });
    expect(text).toMatch(/\*\*Sent\*\*:\n\*\*Start Time\*\*: 08:30\n\n/);
    expect(text).not.toMatch(/End Time|Time Zone|not given|Not set/);
  });

  test('hours that come back without what was asked for confirm nothing', async () => {
    readBack = reply({ ...HOURS, startTime: undefined });
    const result = await run(NEW_HOURS);
    expect(result.text).toMatch(/^The working hours change was accepted/);
    expect(result.text).toContain('08:30');
  });

  test('a value not asked for may be missing', async () => {
    readBack = reply({ ...HOURS, startTime: '08:30:00', endTime: undefined });
    const result = await run(NEW_HOURS);
    expect(result.text).toMatch(/^Working hours updated!/);
  });

  test.each([
    ['403', refuse(403, 'ErrorAccessDenied')],
    ['503', refuse(503, 'ServiceUnavailable', { 'retry-after': '120' })],
    ['400', refuse(400, 'ErrorInvalidRequest')],
    ['dropped connection', (res) => res.destroy()],
    ['null answer', reply(null)],
  ])(
    'no read before the change, even if it would fail (%s, #581)',
    async (_, fail) => {
      readBefore = fail;
      readBack = reply({ ...HOURS, startTime: '08:30:00' });
      const result = await run(NEW_HOURS);
      expect(result.isError).toBeUndefined();
      expect(result.text).toMatch(/^Working hours updated!/);
      expect(graph.requests.map((req) => req.method)).toEqual(['PATCH', 'GET']);
    }
  );
});

describe.each(ACTIONS)('%s: a write that fails', (what, args) => {
  test.each([
    ['400', refuse(400, 'ErrorInvalidRequest'), /check the values/],
    ['403', refuse(403, 'ErrorAccessDenied'), /refused this settings update/],
    ['401', refuse(401, 'InvalidAuthenticationToken'), /Authentication requ/],
  ])('is an error, as before (%s)', async (_, fail, words) => {
    write = fail;
    const result = await run(args);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(words);
    expect(result.text).not.toMatch(/accepted|may be on/);
    // Nothing is read back after a write that failed
    expect(graph.requests.at(-1).method).toBe('PATCH');
  });

  test.each([
    ['500', refuse(500, 'Boom')],
    ['503', refuse(503, 'ServiceUnavailable', { 'retry-after': '120' })],
    ['dropped connection', (res) => res.destroy()],
    ['unreadable answer', (res) => res.end('<html>')],
  ])('with no clear outcome (%s): check, then repeat', async (_, fail) => {
    write = fail;
    const result = await run(args);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(new RegExp(`^Error setting ${what}`));
    expect(result.text).toMatch(/Next step: .*may have been made.*action=get/);
  });

  test.each([
    ['401', refuse(401, 'InvalidAuthenticationToken'), /action=authenticate/],
    ['403', refuse(403, 'ErrorAccessDenied'), /403 ErrorAccessDenied/],
    ['400', refuse(400, 'ErrorInvalidRequest'), /400 ErrorInvalidRequest/],
  ])('after a 503, a %s: the first try may have worked', async (_, fail, w) => {
    write = (res) =>
      graph.seen('PATCH').length > 1
        ? fail(res)
        : refuse(503, 'ServiceUnavailable', { 'retry-after': '1' })(res);
    const result = await run(args);
    expect(graph.seen('PATCH')).toHaveLength(2);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(new RegExp(`^Error setting ${what} \\(4`));
    expect(result.text).toMatch(w);
    expect(result.text).toMatch(/Next step: .*may have been made.*action=get/);
  });
});

test('a preview that cannot read the settings never says replies may be on', async () => {
  readBefore = refuse(500, 'Boom');
  const result = await run({ ...REPLIES, dryRun: true });
  expect(result.isError).toBe(true);
  expect(result.text).not.toMatch(/accepted|may be on|may have been made/);
  expect(graph.seen('PATCH')).toHaveLength(0);
});
