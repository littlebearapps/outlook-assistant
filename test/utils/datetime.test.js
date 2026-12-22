const {
  parseIsoInstant,
  toGraphDateTimeTimeZone,
  InvalidDateTimeError,
  zonedParts,
  zonedWallTimeToUtcMs,
} = require('../../utils/datetime');

describe('parseIsoInstant', () => {
  it('parses Z and offset instants to epoch ms', () => {
    expect(parseIsoInstant('2026-03-01T09:00:00Z')).toBe(
      Date.UTC(2026, 2, 1, 9)
    );
    expect(parseIsoInstant('2026-03-01T09:00:00+10:00')).toBe(
      Date.UTC(2026, 1, 28, 23)
    );
  });

  it.each([
    '2026-03-01T09:00:00',
    '2026-03-01',
    '2026-02-30T09:00:00Z',
    '1899-12-31T00:00:00Z',
    'soon',
    42,
  ])('returns NaN for %j', (value) => {
    expect(parseIsoInstant(value)).toBeNaN();
  });
});

describe('toGraphDateTimeTimeZone', () => {
  it('sends zoned values as UTC without a trailing Z', () => {
    expect(toGraphDateTimeTimeZone('2026-03-01T09:00:00+10:00', 'due')).toEqual(
      { dateTime: '2026-02-28T23:00:00', timeZone: 'UTC' }
    );
  });

  it('keeps naive values in the given timezone', () => {
    expect(
      toGraphDateTimeTimeZone('2026-03-01T09:00', 'due', 'Europe/London')
    ).toEqual({ dateTime: '2026-03-01T09:00', timeZone: 'Europe/London' });
  });

  it('throws InvalidDateTimeError naming the parameter', () => {
    expect(() => toGraphDateTimeTimeZone('tomorrow', 'dueDateTime')).toThrow(
      InvalidDateTimeError
    );
    expect(() => toGraphDateTimeTimeZone('tomorrow', 'dueDateTime')).toThrow(
      /Invalid dueDateTime/
    );
  });
});

describe('zone conversion', () => {
  it('converts wall-clock time in a zone to UTC on both sides of DST', () => {
    // Melbourne: AEST (+10) until 4 Oct 2026, then AEDT (+11).
    expect(
      zonedWallTimeToUtcMs('2026-10-01T09:00:00', 'Australia/Melbourne')
    ).toBe(Date.UTC(2026, 8, 30, 23));
    expect(
      zonedWallTimeToUtcMs('2026-10-05T09:00:00', 'Australia/Melbourne')
    ).toBe(Date.UTC(2026, 9, 4, 22));
  });

  // A time the clocks skip has no instant. It used to move forward in zones
  // east of UTC and back in zones west of it, so New York's 01:45 to 02:30 on
  // 8 March 2026 came out reversed.
  it.each([
    ['America/New_York', '2026-03-08T02:30:00', '2026-03-08T07:30:00Z'],
    ['America/Los_Angeles', '2026-03-08T02:00:00', '2026-03-08T10:00:00Z'],
    ['Europe/London', '2026-03-29T01:30:00', '2026-03-29T01:30:00Z'],
    ['Europe/Paris', '2026-03-29T02:59:59', '2026-03-29T01:59:59Z'],
    ['Australia/Melbourne', '2026-10-04T02:30:00', '2026-10-03T16:30:00Z'],
    // Half-hour change, and a whole skipped day.
    ['Australia/Lord_Howe', '2026-10-04T02:15:00', '2026-10-03T15:45:00Z'],
    ['Pacific/Apia', '2011-12-30T12:00:00', '2011-12-30T22:00:00Z'],
  ])('moves a skipped time forward in %s', (zone, wall, instant) => {
    expect(new Date(zonedWallTimeToUtcMs(wall, zone)).toISOString()).toBe(
      new Date(instant).toISOString()
    );
  });

  it.each([
    ['America/New_York', '2026-03-08T01:59:59', '2026-03-08T06:59:59Z'],
    ['America/New_York', '2026-03-08T03:00:00', '2026-03-08T07:00:00Z'],
    ['America/New_York', '2026-11-01T01:30:00', '2026-11-01T05:30:00Z'],
    ['Europe/London', '2026-03-29T02:00:00', '2026-03-29T01:00:00Z'],
    ['Australia/Melbourne', '2026-10-04T01:59:59', '2026-10-03T15:59:59Z'],
    ['Australia/Melbourne', '2026-10-04T03:00:00', '2026-10-03T16:00:00Z'],
    ['Australia/Melbourne', '2026-04-05T02:30:00', '2026-04-04T16:30:00Z'],
  ])('leaves times beside a change alone in %s: %s', (zone, wall, instant) => {
    expect(new Date(zonedWallTimeToUtcMs(wall, zone)).toISOString()).toBe(
      new Date(instant).toISOString()
    );
  });

  it('returns NaN for an unknown zone', () => {
    expect(zonedWallTimeToUtcMs('2026-10-01T09:00:00', 'Not/AZone')).toBeNaN();
    expect(zonedParts(Date.UTC(2026, 0, 1), 'Not/AZone')).toBeNull();
  });

  it('reads wall-clock parts in a zone', () => {
    expect(
      zonedParts(Date.UTC(2026, 2, 1, 9), 'Australia/Melbourne')
    ).toMatchObject({ date: '2026-03-01', time: '20:00:00' });
  });
});
