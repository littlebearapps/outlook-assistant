/** Follow-up dates and repeated completions through the dispatcher (#585). */
const config = require('../../config');
const mockData = require('../../utils/mock-data');
const { tokenStorage } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox();
const dispatch = createRequestHandler(TOOLS);
const update = (args, signal) =>
  dispatch(
    { method: 'tools/call', params: { name: 'update-email', arguments: args } },
    { signal }
  );
const complete = (ids) => update({ action: 'complete', ids });
const textOf = (result) => result.content[0].text;
let graph;

beforeEach(() => {
  jest.replaceProperty(config, 'USE_TEST_MODE', true);
  jest.replaceProperty(config, 'DEFAULT_TIMEZONE', 'Australia/Melbourne');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('t');
  graph = jest.spyOn(mockData, 'simulateGraphAPIResponse');
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test('test mode keeps the first completion across UTC days', async () => {
  jest.useFakeTimers({ now: Date.parse('2026-11-05T03:04:05Z') });
  const first = await complete(['m']);
  jest.setSystemTime(new Date('2026-11-06T03:04:05Z'));
  const again = await complete(['m']);
  expect(textOf(first)).toContain('1 message(s) marked complete');
  expect(graph.mock.calls.map(([method]) => method)).toEqual([
    'GET',
    'PATCH',
    'GET',
  ]);
  expect(graph.mock.calls[1][2].flag).toEqual({
    flagStatus: 'complete',
    completedDateTime: { dateTime: '2026-11-05T03:04:05', timeZone: 'UTC' },
  });
  expect(again._meta.results).toEqual([
    { id: 'm', success: true, alreadyComplete: true },
  ]);
  expect(textOf(again)).toMatch(/already complete.*date was kept/);
  expect(textOf(again)).not.toContain('marked complete');
});

const failure = (status, graphCode) =>
  Object.assign(new Error('private response'), {
    status,
    graphCode,
    afterServerError: true,
    retryAfter: 120,
  });

test('reads the shared flags first and keeps places across skips, repeats and failures', async () => {
  const prefix = 'users/team@example.com/messages/';
  graph.mockImplementation((method, path) => {
    if (path === `${prefix}done`) return { flag: { flagStatus: 'complete' } };
    if (
      path === `${prefix}unread` ||
      (method === 'PATCH' && path === `${prefix}lost`)
    ) {
      throw failure(404, 'ErrorItemNotFound');
    }
    return { flag: { flagStatus: 'flagged' } };
  });
  const ids = ['a', ' ', 'lost', 'done', 'unread', 'a'];
  const result = await update({
    action: 'complete',
    ids,
    sharedMailbox: 'team@example.com',
  });
  expect(graph.mock.calls.slice(0, 5)).toEqual(
    ['a', 'lost', 'done', 'unread', 'a'].map((id) => [
      'GET',
      prefix + id,
      null,
      { $select: 'flag' },
    ])
  );
  const writes = graph.mock.calls.slice(5);
  expect(writes.map(([method, path]) => [method, path])).toEqual(
    ['a', 'lost', 'a'].map((id) => ['PATCH', prefix + id])
  );
  expect(writes[0][2].flag.completedDateTime.timeZone).toBe('UTC');
  expect(writes[2][2]).toEqual(writes[0][2]);
  expect(result._meta).toMatchObject({
    successful: 3,
    failed: 2,
    results: [{ id: 'a' }, { id: 'done', alreadyComplete: true }, { id: 'a' }],
    errors: [{ id: 'lost', unconfirmed: true }, { id: 'unread' }],
  });
  expect(result._meta.errors[1]).not.toHaveProperty('unconfirmed');
  const text = textOf(result);
  expect(text).toContain('2 message(s) marked complete');
  expect(text).toContain(
    '1 message(s) were already complete; nothing was changed'
  );
  expect(text).not.toContain('date was kept');
  const lines = text
    .split('\n')
    .filter((line) => line.startsWith('- Message '));
  expect(lines).toEqual([
    expect.stringMatching(/Message 3 .*first attempt/),
    expect.stringMatching(/Message 5 .*404/),
  ]);
  expect(text).toMatch(/current message ID/);
  expect(text).toMatch(/flag may have been changed/);
  expect(JSON.stringify(result)).not.toContain('private response');
});

test.each([
  [401, 'InvalidAuthenticationToken', /action=authenticate/],
  [403, 'ErrorAccessDenied', /action=about/],
  [404, 'ErrorItemNotFound', /current message ID/],
  [429, 'TooManyRequests', /wait 120 seconds/],
])(
  'a %i on every read keeps read advice even after a retry',
  async (status, code, advice) => {
    graph.mockRejectedValue(failure(status, code));
    const result = await complete(['a', 'b']);
    expect(result.isError).toBe(true);
    expect(graph.mock.calls.map(([method]) => method)).toEqual(['GET', 'GET']);
    expect(textOf(result)).toContain(`${status} ${code}`);
    expect(textOf(result)).toMatch(advice);
    expect(textOf(result)).toMatch(/nothing was changed/i);
    expect(JSON.stringify(result)).not.toMatch(
      /unconfirmed|may have been|private response/
    );
  }
);

test('an absent or unreadable flag fails just that item without a write', async () => {
  graph
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ flag: { flagStatus: 1 } })
    .mockResolvedValueOnce({ flag: { flagStatus: 'notFlagged' } })
    .mockResolvedValue({});
  const result = await complete(['one', 'two', 'ok']);
  expect(result._meta.results).toEqual([{ id: 'ok', success: true }]);
  expect(result._meta.errors.map((e) => e.id)).toEqual(['one', 'two']);
  expect(textOf(result)).toMatch(/flag.*read/i);
  expect(textOf(result)).toMatch(/Next step: .*retry/i);
  expect(
    graph.mock.calls.filter(([m]) => m === 'PATCH').map(([, p]) => p)
  ).toEqual(['me/messages/ok']);
});

test('cancellation after the read prevents the PATCH', async () => {
  const controller = new AbortController();
  graph.mockImplementationOnce(() => {
    controller.abort();
    return { flag: { flagStatus: 'flagged' } };
  });
  await update({ action: 'complete', id: 'cancel' }, controller.signal);
  expect(graph.mock.calls.map(([method]) => method)).toEqual(['GET']);
});

const flag = (startDateTime, dueDateTime) =>
  update({ action: 'flag', id: 'f', startDateTime, dueDateTime });

test.each([
  ['2026-03-01T23:59Z', '2026-03-01T23:00Z', '10:59 am', '10:00 am'],
  ['2026-03-01T00:30Z', '2026-03-01T11:00', '11:30 am', '11:00 am'],
  ['2026-06-01T10:30', '2026-06-01T00:00Z', '10:30 am', '10:00 am'],
  ['2026-10-04T02:30', '2026-10-03T16:15Z', '3:30 am', '3:15 am'],
])('refuses %s after %s before sign-in', async (start, due, from, to) => {
  const result = await flag(start, due);
  expect(result.isError).toBe(true);
  expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
  expect(graph).not.toHaveBeenCalled();
  const text = textOf(result);
  expect(text).toMatch(/startDateTime.*after.*dueDateTime/);
  expect(text).toContain(from);
  expect(text).toContain(to);
  expect(text).toContain(
    start.startsWith('2026-06') ? 'GMT+10:00' : 'GMT+11:00'
  );
  expect(text).toContain('Next step:');
});

test.each([
  ['2026-03-01T11:00', '2026-03-01T00:00Z'],
  ['2026-06-01T10:00+10:00', '2026-06-01T10:00'],
  [undefined, '2026-06-01T06:00'],
  ['2026-10-04T02:30', '2026-10-04T03:15'],
  ['2026-10-04T02:30:00', '2026-10-04T03:00:00'],
])('allows %s to %s without a read', async (start, due) => {
  expect((await flag(start, due)).isError).toBeFalsy();
  expect(graph.mock.calls.map(([method]) => method)).toEqual(['PATCH']);
});

test('an unknown default zone still allows comparison within one zone', async () => {
  config.DEFAULT_TIMEZONE = 'Unknown/Zone';
  const reversed = await flag('2026-03-01T10:01', '2026-03-01T10:00:00');
  expect(reversed.isError).toBe(true);
  expect(textOf(reversed)).toContain('10:01 Unknown/Zone');
  expect((await flag('2026-03-01T11:00Z', '2026-03-01T10:00Z')).isError).toBe(
    true
  );
  expect(graph).not.toHaveBeenCalled();
  expect(
    (await flag('2026-03-01T11:00Z', '2026-03-01T10:00')).isError
  ).toBeFalsy();
  expect(graph.mock.calls.map(([method]) => method)).toEqual(['PATCH']);
});

test('fractional seconds in a wall time can put it after a UTC due time', async () => {
  const result = await flag(
    '2026-03-01T11:00:00.500',
    '2026-03-01T00:00:00.100Z'
  );
  expect(textOf(result)).toContain('11:00:00.500 am GMT+11:00');
  expect(textOf(result)).toContain('11:00:00.100 am GMT+11:00');
  expect(result.isError).toBe(true);
  expect(graph).not.toHaveBeenCalled();
});

test('only completed flags with a date report keeping one', async () => {
  graph.mockImplementation((_, path) => ({
    flag: {
      flagStatus: 'complete',
      completedDateTime: path.endsWith('dated')
        ? { dateTime: '2026-03-01T00:00:00', timeZone: 'UTC' }
        : null,
    },
  }));
  const result = await complete(['dated', 'a', 'b']);
  expect(textOf(result)).toContain(
    '1 message(s) were already complete; the completion date was kept'
  );
  expect(textOf(result)).toContain(
    '2 message(s) were already complete; nothing was changed'
  );
  expect(result._meta.results).toEqual(
    ['dated', 'a', 'b'].map((id) => ({
      id,
      success: true,
      alreadyComplete: true,
    }))
  );
  expect(graph.mock.calls.map(([method]) => method)).toEqual([
    'GET',
    'GET',
    'GET',
  ]);
});

test('two wall times in the skipped hour and the hour after it compare as written', async () => {
  const result = await flag('2026-10-04T03:00', '2026-10-04T02:30');
  expect(result.isError).toBe(true);
  expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
  expect(graph).not.toHaveBeenCalled();
});

test.each(['03:10:00', '03:30:00'])(
  'a skipped due hour obscures the order at %s',
  async (time) => {
    const start = `2026-10-04T${time}`;
    const due = '2026-10-04T02:30:00';
    const result = await flag(start, due);
    expect(result.isError).toBe(true);
    for (const value of [start, due]) {
      expect(textOf(result)).toContain(`${value} Australia/Melbourne`);
    }
    expect(graph).not.toHaveBeenCalled();
  }
);
