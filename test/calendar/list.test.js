const handleListEvents = require('../../calendar/list');
const { planReads } = require('../../calendar/list');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const mockAccessToken = 'test_token';
const NOW = Date.parse('2026-12-22T01:00:00Z');
// 1,825 days either way, the widest window Graph is known to read at once.
const AHEAD = '2031-12-21T01:00:00.000Z';
const BACK = '2021-12-23T01:00:00.000Z';

/**
 * The query parameters of the nth Graph call.
 * Signature: (accessToken, method, path, body, queryParams, extraHeaders)
 */
function queryOf(index = 0) {
  return callGraphAPI.mock.calls[index][4];
}

const windowOf = (index = 0) => [
  queryOf(index).startDateTime,
  queryOf(index).endDateTime,
];

const text = (result) => result.content[0].text;

/** A Graph event starting at `start`, an hour long. */
function event(id, start, extra = {}) {
  const at = (ms) => ({
    dateTime: new Date(ms).toISOString().replace('Z', '0000'),
    timeZone: 'UTC',
  });
  return {
    id,
    subject: `Event ${id}`,
    bodyPreview: '',
    start: at(Date.parse(start)),
    end: at(Date.parse(start) + 3600000),
    type: 'singleInstance',
    seriesMasterId: null,
    ...extra,
  };
}

const NEXT_LINK =
  'https://graph.microsoft.com/v1.0/me/calendarView?$skip=2&startDateTime=x';

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation();
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  ensureAuthenticated.mockResolvedValue(mockAccessToken);
  callGraphAPI.mockResolvedValue({ value: [] });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('list-events window (#239)', () => {
  test('with no arguments, reads the calendar view for the next year', async () => {
    const result = await handleListEvents({});

    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    expect(callGraphAPI.mock.calls[0][2]).toBe('me/calendarView');
    expect(windowOf()).toEqual([
      '2026-12-22T01:00:00.000Z',
      '2027-12-22T01:00:00.000Z',
    ]);
    expect(queryOf().$orderby).toBe('start/dateTime');
    // The window is the bound: a `start ge` filter would drop occurrences.
    expect(queryOf().$filter).toBeUndefined();
    expect(text(result)).toContain(
      'between 2026-12-22T01:00:00.000Z (22 Dec 2026, 12:00 pm GMT+11:00) and 2027-12-22T01:00:00.000Z'
    );
    expect(text(result)).toMatch(/covers the next year.*startAfter/);
  });

  test('startAfter and startBefore are the window', async () => {
    const result = await handleListEvents({
      startAfter: '2026-04-03T09:00:00+10:00',
      startBefore: '2026-04-04T00:00:00+10:00',
    });

    // Offsets become the same instant in UTC.
    expect(windowOf()).toEqual([
      '2026-04-02T23:00:00.000Z',
      '2026-04-03T14:00:00.000Z',
    ]);
    expect(queryOf().$orderby).toBe('start/dateTime');
    expect(queryOf().$filter).toBeUndefined();
    expect(text(result)).toContain('No calendar events found between');
    expect(text(result)).not.toMatch(/With no|next year|five years/);
  });

  test('startAfter alone looks five years ahead, soonest first', async () => {
    const result = await handleListEvents({
      startAfter: '2026-01-01T00:00:00Z',
    });

    expect(windowOf()).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2030-12-31T00:00:00.000Z',
    ]);
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    expect(queryOf().$orderby).toBe('start/dateTime');
    expect(text(result)).toMatch(
      /five years \(1,825 days\) after `startAfter`/
    );
  });

  test('startBefore alone looks five years back, newest first', async () => {
    const result = await handleListEvents({
      startBefore: '2026-02-01T00:00:00Z',
    });

    expect(windowOf()).toEqual([
      '2021-02-02T00:00:00.000Z',
      '2026-02-01T00:00:00.000Z',
    ]);
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    expect(queryOf().$orderby).toBe('start/dateTime desc');
    expect(text(result)).toMatch(
      /five years \(1,825 days\) before `startBefore`/
    );
  });

  test('five calendar years, two leap days included, are read in two parts', async () => {
    // Graph is known to read 1,825 days; five years can hold 1,827.
    callGraphAPI
      .mockResolvedValueOnce({ value: [event('a', '2024-01-02T00:00:00Z')] })
      .mockResolvedValueOnce({ value: [event('z', '2028-12-31T00:00:00Z')] });
    const result = await handleListEvents({
      startAfter: '2024-01-01T00:00:00Z',
      startBefore: '2029-01-01T00:00:00Z',
    });

    expect(result.isError).toBeUndefined();
    expect(windowOf(0)).toEqual([
      '2024-01-01T00:00:00.000Z',
      '2028-12-30T00:00:00.000Z',
    ]);
    expect(windowOf(1)).toEqual([
      '2028-12-30T00:00:00.000Z',
      '2029-01-01T00:00:00.000Z',
    ]);
    expect(result._meta.events.map((e) => e.id)).toEqual(['a', 'z']);
    expect(result._meta.mayHaveMore).toBe(false);
  });

  test('when the first part fills the count, the rest may hold more', async () => {
    callGraphAPI.mockResolvedValue({
      value: [event('a', '2024-01-02T00:00:00Z')],
    });
    const result = await handleListEvents({
      startAfter: '2024-01-01T00:00:00Z',
      startBefore: '2029-01-01T00:00:00Z',
      count: 1,
    });

    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    expect(result._meta.window.end).toBe('2029-01-01T00:00:00.000Z');
    expect(result._meta.mayHaveMore).toBe(true);
    expect(text(result)).toMatch(/There may be more events/);
    expect(text(result)).not.toMatch(/Past events/);
  });

  test('1,825 days is one request; well over five years is refused first', async () => {
    const startAfter = '2021-01-01T00:00:00Z';
    await handleListEvents({ startAfter, startBefore: '2025-12-31T00:00:00Z' });
    expect(callGraphAPI).toHaveBeenCalledTimes(1);

    callGraphAPI.mockClear();
    ensureAuthenticated.mockClear();
    const result = await handleListEvents({
      startAfter,
      startBefore: '2026-01-02T00:00:01Z',
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/at most five years/);
    expect(text(result)).toMatch(/Next step: /);
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });
});

describe('list-events subject filter', () => {
  test('is combined with the window as contains()', async () => {
    callGraphAPI.mockResolvedValue({
      value: [event('m1', '2026-01-05T09:00:00Z', { subject: 'Miele' })],
    });
    const result = await handleListEvents({
      startAfter: '2026-01-01T00:00:00Z',
      startBefore: '2026-02-01T00:00:00Z',
      subject: 'Miele',
    });

    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    expect(queryOf().$filter).toBe(
      "subject ne null and contains(subject, 'Miele')"
    );
    expect(windowOf()[1]).toBe('2026-02-01T00:00:00.000Z');
    expect(text(result)).toContain('ID: m1');
  });

  test('alone, reads five years ahead, then five years back for the room left', async () => {
    callGraphAPI
      .mockResolvedValueOnce({
        value: [
          event('now', '2026-12-22T00:30:00Z'),
          event('soon', '2026-12-29T09:00:00Z'),
        ],
      })
      .mockResolvedValueOnce({
        value: [
          // Under way at the boundary, so both windows hold it.
          event('now', '2026-12-22T00:30:00Z'),
          event('last', '2026-12-15T09:00:00Z'),
          event('older', '2026-12-08T09:00:00Z'),
          event('oldest', '2026-12-01T09:00:00Z'),
        ],
      });

    const result = await handleListEvents({ subject: 'Standup', count: 4 });

    expect(windowOf(0)).toEqual(['2026-12-22T01:00:00.000Z', AHEAD]);
    expect(queryOf(0).$orderby).toBe('start/dateTime');
    expect(windowOf(1)).toEqual([BACK, '2026-12-22T01:00:00.000Z']);
    expect(queryOf(1).$orderby).toBe('start/dateTime desc');
    expect(queryOf(1).$filter).toBe(
      "subject ne null and contains(subject, 'Standup')"
    );
    expect(result._meta.events.map((e) => e.id)).toEqual([
      'now',
      'soon',
      'last',
      'older',
    ]);
    // "oldest" was read and left out, so there certainly is more.
    expect(result._meta.mayHaveMore).toBe(true);
    expect(result._meta.window).toEqual({ start: BACK, end: AHEAD });
    expect(text(result)).toMatch(/upcoming first/);
  });

  test('alone, says so when upcoming events used up the count', async () => {
    callGraphAPI.mockResolvedValue({
      value: [
        event('a', '2026-12-29T09:00:00Z'),
        event('b', '2027-01-05T09:00:00Z'),
      ],
      '@odata.nextLink': NEXT_LINK,
    });

    const result = await handleListEvents({ subject: 'Standup', count: 2 });

    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    expect(result._meta.window.start).toBe('2026-12-22T01:00:00.000Z');
    expect(text(result)).toMatch(/Past events were not searched/);
    expect(text(result)).toMatch(/`startBefore`/);
  });

  test('alone, finds a meeting from years ago in two requests', async () => {
    const old = event('old', '2023-05-02T09:00:00Z', { subject: 'Planning' });
    callGraphAPI.mockImplementation((_token, _method, _path, _body, query) =>
      Promise.resolve({
        value:
          Date.parse(query.startDateTime) <= Date.parse('2023-05-02T09:00Z') &&
          Date.parse(query.endDateTime) > Date.parse('2023-05-02T09:00Z')
            ? [old]
            : [],
      })
    );

    const result = await handleListEvents({ subject: 'Planning' });

    expect(result._meta.events.map((e) => e.id)).toEqual(['old']);
    expect(callGraphAPI).toHaveBeenCalledTimes(2);
    expect(text(result)).toMatch(
      /five years \(1,825 days\) ahead and five years back/
    );
  });

  test('alone, finds a past event when nothing is coming up', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: [] })
      .mockResolvedValueOnce({ value: [event('p', '2026-03-01T09:00:00Z')] });

    const result = await handleListEvents({ subject: 'Planning' });

    expect(text(result)).toContain('ID: p');
    expect(text(result)).not.toMatch(/not searched/);
  });

  test('finds events in a window that also holds an untitled one', async () => {
    const calendar = [
      event('untitled', '2027-01-04T09:00:00Z', { subject: null }),
      event('match', '2027-01-05T09:00:00Z', { subject: 'Team planning' }),
      event('other', '2027-01-06T09:00:00Z', { subject: 'Lunch' }),
    ];
    // calendarView evaluates contains() on every event in the window and
    // answers 500 on a null subject, unless a null check comes first
    // (measured live).
    callGraphAPI.mockImplementation((_token, _method, _path, _body, query) => {
      const inWindow = calendar.filter((e) => {
        const start = Date.parse(`${e.start.dateTime}Z`);
        return (
          start >= Date.parse(query.startDateTime) &&
          start < Date.parse(query.endDateTime)
        );
      });
      const [, guard, wanted] =
        /^(subject ne null and )?contains\(subject, '(.*)'\)$/.exec(
          query.$filter
        );
      if (!guard && inWindow.some((e) => e.subject === null)) {
        return Promise.reject(
          Object.assign(new Error('API call failed with status 500'), {
            status: 500,
            graphCode: 'ErrorInternalServerError',
          })
        );
      }
      return Promise.resolve({
        value: inWindow.filter((e) =>
          e.subject?.toLowerCase().includes(wanted.toLowerCase())
        ),
      });
    });

    const result = await handleListEvents({ subject: 'planning' });

    expect(result.isError).toBeUndefined();
    expect(result._meta.events.map((e) => e.id)).toEqual(['match']);
  });

  test('alone, says how to look further whether or not it finds any', async () => {
    const further = /Pass `startAfter` or `startBefore` to look further\./;
    expect(text(await handleListEvents({ subject: 'Planning' }))).toMatch(
      further
    );
    callGraphAPI.mockResolvedValue({
      value: [event('a', '2026-12-29T09:00:00Z')],
    });
    const found = text(await handleListEvents({ subject: 'Planning' }));
    expect(found).toContain('ID: a');
    expect(found).toMatch(further);
  });

  test('single quotes are escaped to prevent OData injection', async () => {
    await handleListEvents({ subject: "x') or '1'='1" });

    const filter = queryOf().$filter;
    expect(filter).toBe(
      "subject ne null and contains(subject, 'x'') or ''1''=''1')"
    );
    // Outside the quoted literal there is no operator left.
    const skeleton = filter.replace(/'(?:[^']|'')*'/g, "''");
    expect(skeleton).toBe("subject ne null and contains(subject, '')");
  });
});

describe('list-events recurring meetings (#239)', () => {
  const occurrence = event('occ-1', '2026-12-23T09:00:00Z', {
    subject: 'Weekly sync',
    type: 'occurrence',
    seriesMasterId: 'master-1',
  });
  const exception = event('exc-1', '2026-12-24T09:00:00Z', {
    subject: 'Moved sync',
    type: 'exception',
    seriesMasterId: 'master-1',
  });
  const single = event('one-1', '2026-12-25T09:00:00Z', { subject: 'Dentist' });

  test('asks Graph for the event type and series', async () => {
    await handleListEvents({});
    const fields = queryOf().$select.split(',');
    expect(fields).toEqual(expect.arrayContaining(['type', 'seriesMasterId']));
  });

  test('marks occurrences and changed occurrences, not single events', async () => {
    callGraphAPI.mockResolvedValue({ value: [occurrence, exception, single] });

    const result = await handleListEvents({});
    const [first, second, third] = text(result)
      .split(/\n(?=\d+\. )/)
      .slice(1);

    expect(first).toContain('Weekly sync');
    expect(first).toMatch(
      /Series: one occurrence of a recurring event \(series ID: master-1\)/
    );
    expect(first).toContain('\nID: occ-1');
    expect(second).toMatch(
      /Series: a changed occurrence of a recurring event \(series ID: master-1\)/
    );
    expect(third).toContain('Dentist');
    expect(third).not.toContain('Series');

    expect(result._meta.events).toEqual([
      expect.objectContaining({
        id: 'occ-1',
        type: 'occurrence',
        seriesMasterId: 'master-1',
        start: '2026-12-23T09:00:00.000Z',
        end: '2026-12-23T10:00:00.000Z',
      }),
      expect.objectContaining({ id: 'exc-1', type: 'exception' }),
      expect.objectContaining({
        id: 'one-1',
        type: 'singleInstance',
        seriesMasterId: null,
      }),
    ]);
  });
});

describe('list-events cancelled meetings (#580)', () => {
  const call = createRequestHandler(TOOLS);
  const list = () =>
    call({
      method: 'tools/call',
      params: { name: 'list-events', arguments: {} },
    });
  const offsite = event('b', '2026-12-24T00:00:00Z', {
    subject: 'Offsite',
    bodyPreview: 'Agenda',
    isAllDay: true,
    end: { dateTime: '2026-12-25T00:00:00', timeZone: 'UTC' },
  });

  beforeEach(() => {
    callGraphAPI.mockResolvedValue({
      value: [
        event('a', '2026-12-23T09:00:00Z', { isCancelled: false }),
        { ...offsite, isCancelled: true },
        event('c', '2026-12-25T09:00:00Z'),
      ],
    });
  });

  test('marks only the cancelled meeting directly below its title', async () => {
    const shown = text(await list());
    expect(queryOf().$select.split(',')).toContain('isCancelled');
    expect(shown).toContain('Found 3 events');
    expect(shown).toContain(
      '2. **Offsite** - Location: No location\n' +
        "Cancelled: yes, this meeting isn't happening\n" +
        'All day: 2026-12-24\n'
    );
    expect(shown.match(/Cancelled:/g)).toHaveLength(1);
  });

  test('keeps the count and IDs in order, marking only the cancelled ID', async () => {
    const { returned, events } = (await list())._meta;
    expect(returned).toBe(3);
    expect(events.map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect(events[0]).not.toHaveProperty('isCancelled');
    expect(events[1]).toMatchObject({ isCancelled: true, isAllDay: true });
    expect(events[2]).not.toHaveProperty('isCancelled');
  });

  test.each([false, undefined, 'true'])(
    'leaves the event unchanged for isCancelled=%j',
    async (isCancelled) => {
      callGraphAPI.mockResolvedValue({ value: [{ ...offsite, isCancelled }] });
      const result = await list();
      expect(text(result).split('\n\n')[1]).toBe(
        '1. **Offsite** - Location: No location\n' +
          'All day: 2026-12-24\n' +
          'Start: 2026-12-24T00:00:00.000Z\n' +
          'End: 2026-12-25T00:00:00.000Z\n' +
          'Summary: Agenda\nID: b\n'
      );
      expect(result._meta.events[0]).not.toHaveProperty('isCancelled');
    }
  );
});

describe('list-events: more than was shown (#239)', () => {
  const two = [
    event('a', '2026-12-23T09:00:00Z'),
    event('b', '2026-12-24T09:00:00Z'),
  ];

  test('an unread next page says there may be more', async () => {
    callGraphAPI.mockResolvedValue({
      value: two,
      '@odata.nextLink': NEXT_LINK,
    });
    const result = await handleListEvents({ count: 2 });

    expect(text(result)).toMatch(/There may be more events in this window/);
    expect(text(result)).toMatch(/raise `count`/);
    expect(result._meta).toMatchObject({ returned: 2, mayHaveMore: true });
  });

  test('at the maximum count, the advice is a narrower window', async () => {
    callGraphAPI.mockResolvedValue({
      value: Array.from({ length: 100 }, (_v, i) =>
        event(`e${i}`, '2026-12-23T09:00:00Z')
      ),
      '@odata.nextLink': NEXT_LINK,
    });
    const result = await handleListEvents({ count: 100 });

    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    expect(text(result)).toMatch(/There may be more events in this window/);
    expect(text(result)).not.toMatch(/raise `count`/);
  });

  test('without a next page it says nothing about more', async () => {
    callGraphAPI.mockResolvedValue({ value: two });
    const result = await handleListEvents({ count: 2 });

    expect(text(result)).not.toMatch(/more events/);
    expect(result._meta.mayHaveMore).toBe(false);
  });

  test('a short or empty page is followed until count is filled', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: [], '@odata.nextLink': NEXT_LINK })
      .mockResolvedValueOnce({
        value: [two[0]],
        '@odata.nextLink': `${NEXT_LINK}2`,
      })
      .mockResolvedValueOnce({ value: [two[1]] });
    const result = await handleListEvents({});

    expect(callGraphAPI).toHaveBeenCalledTimes(3);
    // The link carries the query, but not the time zone header.
    expect(callGraphAPI.mock.calls[1].slice(1)).toEqual([
      'GET',
      NEXT_LINK,
      null,
      {},
      { Prefer: 'outlook.timezone="UTC"' },
    ]);
    expect(result._meta.events.map((e) => e.id)).toEqual(['a', 'b']);
    expect(result._meta.mayHaveMore).toBe(false);
    expect(text(result)).not.toMatch(/more events/);
  });

  test('stops after 5 pages of a window and says so', async () => {
    callGraphAPI.mockResolvedValue({ value: [], '@odata.nextLink': NEXT_LINK });
    const result = await handleListEvents({});

    expect(callGraphAPI).toHaveBeenCalledTimes(5);
    expect(text(result)).toMatch(/stopped after 5 pages/);
    expect(text(result)).toMatch(/shorter window/);
    expect(text(result)).not.toMatch(/raise `count`/);
    expect(result._meta.mayHaveMore).toBe(true);
  });

  test('subject alone: an empty first page does not skip the past year', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: [], '@odata.nextLink': NEXT_LINK })
      .mockResolvedValueOnce({ value: [] })
      .mockResolvedValueOnce({ value: [event('p', '2026-03-01T09:00:00Z')] });
    const result = await handleListEvents({ subject: 'Planning' });

    expect(windowOf(2)[0]).toBe(BACK);
    expect(text(result)).toContain('ID: p');
    expect(text(result)).not.toMatch(/not searched/);
  });
});

describe('list-events: a later read that fails (#239)', () => {
  const outage = Object.assign(
    new Error('API call failed with status 503: secret body'),
    { status: 503, graphCode: 'ServiceUnavailable' }
  );
  const soon = event('soon', '2026-12-29T09:00:00Z');

  test('subject alone keeps the upcoming events when the past fails', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: [soon] })
      .mockRejectedValueOnce(outage);
    const result = await handleListEvents({ subject: 'Standup' });

    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain('ID: soon');
    expect(text(result)).toMatch(
      /Past events could not be read \(503 ServiceUnavailable\)/
    );
    expect(text(result)).not.toContain('secret');
    // Only the part that was read is claimed.
    expect(result._meta.window.start).toBe('2026-12-22T01:00:00.000Z');
    expect(result._meta.incomplete).toBe(true);
  });

  test('a later page that fails keeps the pages before it', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: [soon], '@odata.nextLink': NEXT_LINK })
      .mockRejectedValueOnce(outage);
    const result = await handleListEvents({});

    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain('ID: soon');
    expect(text(result)).toMatch(
      /Not every event in this window could be read \(503 ServiceUnavailable\)/
    );
    expect(result._meta).toMatchObject({ mayHaveMore: true, incomplete: true });
  });

  test('with nothing found yet, the failure is an error', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: [] })
      .mockRejectedValueOnce(outage);
    const result = await handleListEvents({ subject: 'Standup' });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/503 ServiceUnavailable/);
  });
});

describe('list-events untitled events', () => {
  test.each([[null], [''], [undefined]])(
    'a subject of %j reads "(no subject)"',
    async (subject) => {
      callGraphAPI.mockResolvedValue({
        value: [event('u', '2026-12-23T09:00:00Z', { subject })],
      });
      const shown = text(await handleListEvents({}));
      expect(shown).toContain('1. (no subject) - Location: No location');
      expect(shown).not.toMatch(/null|undefined/);
    }
  );
});

describe('list-events all-day events', () => {
  const allDay = (id, start, end) => ({
    ...event(id, start),
    isAllDay: true,
    end: { dateTime: end.replace('Z', '.0000000'), timeZone: 'UTC' },
  });

  test('show their dates, not midnight UTC as a local time', async () => {
    callGraphAPI.mockResolvedValue({
      value: [
        allDay('day', '2026-12-24T00:00:00Z', '2026-12-25T00:00:00Z'),
        allDay('trip', '2026-12-26T00:00:00Z', '2026-12-29T00:00:00Z'),
      ],
    });
    const result = await handleListEvents({});
    const [day, trip] = text(result)
      .split(/\n(?=\d+\. )/)
      .slice(1);

    expect(day).toContain('All day: 2026-12-24\n');
    expect(day).toContain('Start: 2026-12-24T00:00:00.000Z\n');
    expect(day).not.toMatch(/11:00 am/);
    // The end is the midnight after the last day.
    expect(trip).toContain('All day: 2026-12-26 to 2026-12-28\n');
    expect(result._meta.events[0].isAllDay).toBe(true);
  });

  test('an all-day event with other times keeps them', async () => {
    callGraphAPI.mockResolvedValue({
      value: [allDay('odd', '2026-12-24T13:00:00Z', '2026-12-25T13:00:00Z')],
    });
    const listed = text(await handleListEvents({}));

    expect(listed).toContain('All day: yes\n');
    expect(listed).toMatch(/Start: 2026-12-24T13:00:00\.000Z \(25 Dec 2026/);
  });
});

describe('list-events argument validation (audit of #193)', () => {
  test('an invalid date returns isError without authenticating or calling Graph', async () => {
    const result = await handleListEvents({ startAfter: 'not-a-date' });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Invalid startAfter/);
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('injection-style strings in a date are rejected', () => {
    expect(() => planReads({ startAfter: "2026-01-01' or '" }, NOW)).toThrow(
      /Invalid startAfter/
    );
  });

  test('a zone-less datetime is rejected rather than read in server-local time', () => {
    expect(() => planReads({ startAfter: '2026-01-01T00:00:00' }, NOW)).toThrow(
      /with "Z" or a ±hh:mm offset/
    );
  });

  test.each([
    'tomorrow',
    '1',
    '-1',
    'Jan 1 2026',
    '1/2/2026',
    '2026-01-01',
    '2026-02-30T00:00:00Z',
    '0000-01-01T00:00:00Z',
    '+275760-09-13T00:00:00Z',
  ])('rejects non-ISO or out-of-range date %p', (value) => {
    expect(() => planReads({ startBefore: value }, NOW)).toThrow(
      /Invalid startBefore/
    );
  });

  test('accepts fractional seconds and minute precision with an offset', async () => {
    await handleListEvents({ startAfter: '2026-04-03T09:00+10:00' });
    expect(windowOf(0)[0]).toBe('2026-04-02T23:00:00.000Z');
    await handleListEvents({ startAfter: '2026-04-02T23:00:00.123456Z' });
    expect(windowOf(1)[0]).toBe('2026-04-02T23:00:00.123Z');
  });

  test('a non-string subject gets a clean error', async () => {
    const result = await handleListEvents({ subject: 123 });

    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Invalid subject: expected a string.');
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('an over-long subject is rejected', () => {
    expect(() => planReads({ subject: 'x'.repeat(256) }, NOW)).toThrow(
      /at most 255 characters/
    );
    expect(() => planReads({ subject: 'x'.repeat(255) }, NOW)).not.toThrow();
  });

  test('a subject with a lone surrogate is rejected', () => {
    expect(() => planReads({ subject: 'a\uD800b' }, NOW)).toThrow(
      /malformed Unicode/
    );
  });

  test('error messages truncate the echoed input', () => {
    let message = '';
    try {
      planReads({ startAfter: 'x'.repeat(100000) }, NOW);
    } catch (error) {
      message = error.message;
    }
    expect(message).toMatch(/Invalid startAfter/);
    expect(message.length).toBeLessThan(250);
  });

  test('an inverted window is rejected', () => {
    expect(() =>
      planReads(
        {
          startAfter: '2026-02-01T00:00:00Z',
          startBefore: '2026-01-01T00:00:00Z',
        },
        NOW
      )
    ).toThrow(/startAfter must be earlier than startBefore/);
  });
});

describe('handleListEvents — count (#258)', () => {
  test.each([
    [undefined, 10],
    [75, 75],
    [100, 100],
    [500, 100],
    [0, 1],
    [-5, 1],
    [2.7, 2],
    [null, 10],
  ])('count %p sends $top %p', async (count, expected) => {
    await handleListEvents(count === undefined ? {} : { count });

    expect(queryOf().$top).toBe(expected);
  });
});

describe('list-events tool definition (#258)', () => {
  const { calendarTools } = require('../../calendar');
  const tool = calendarTools.find((t) => t.name === 'list-events');

  test('documents the real maximum of 100', () => {
    expect(tool.description).toContain('max 100');
    expect(tool.inputSchema.properties.count.description).toContain('max: 100');
    expect(tool.description).not.toContain('max 50');
  });

  test('does not promise fields the output never includes', () => {
    expect(tool.description).not.toMatch(/attendees|organiser|webLink/);
  });

  test('says what the window is and that occurrences are listed one by one', () => {
    expect(tool.description).toMatch(/With no dates: the next year/);
    expect(tool.description).toMatch(/occurrence/);
    expect(tool.description).toMatch(/under way/);
    expect(tool.description.length).toBeLessThanOrEqual(1024);
  });
});
