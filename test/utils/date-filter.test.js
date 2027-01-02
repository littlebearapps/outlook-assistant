/**
 * #402: the one validator for received-date filters (`receivedAfter`,
 * `receivedBefore`), shared by search-emails, its conversation listing and
 * export, so an invalid date is refused the same way everywhere instead of
 * being dropped (which widened the search) or rolled over (`2026-02-30`
 * became 2 March).
 */
const {
  parseDateFilter,
  readReceivedWindow,
  DATE_FILTER_FORMAT,
} = require('../../utils/date-filter');

const config = require('../../config');

beforeEach(() => {
  jest.replaceProperty(config, 'DEFAULT_TIMEZONE', 'Australia/Melbourne');
});
afterEach(() => jest.restoreAllMocks());

describe('parseDateFilter', () => {
  test.each([
    ['2026-02-28', '2026-02-27T13:00:00.000Z'],
    ['0001-01-01 10:00Z', '0001-01-01T10:00:00.000Z'],
    ['0050-01-01 10:00+1000', '0050-01-01T00:00:00.000Z'],
    ['2028-02-29', '2028-02-28T13:00:00.000Z'],
    ['2000-02-29', '2000-02-28T13:00:00.000Z'],
    ['2026-12-31T23:59:59Z', '2026-12-31T23:59:59.000Z'],
    ['2026-02-28T09:30:00Z', '2026-02-28T09:30:00.000Z'],
    ['2026-02-28T09:30:00+10:00', '2026-02-27T23:30:00.000Z'],
    ['2026-02-28T09:30:00-05:00', '2026-02-28T14:30:00.000Z'],
    ['2026-02-28T09:30:00+1000', '2026-02-27T23:30:00.000Z'],
    ['2026-02-28T09:30:00.123Z', '2026-02-28T09:30:00.123Z'],
    ['2026-02-28T09:30:00.123456789Z', '2026-02-28T09:30:00.123Z'],
    ['2026-02-28T09:30Z', '2026-02-28T09:30:00.000Z'],
    ['2026-02-28t09:30:00z', '2026-02-28T09:30:00.000Z'],
    ['2026-02', '2026-01-31T13:00:00.000Z'],
    ['2026', '2025-12-31T13:00:00.000Z'],
  ])('accepts %j', (value, iso) => {
    expect(new Date(parseDateFilter(value)).toISOString()).toBe(iso);
  });

  test.each(['2026-02-28T09:30', '2026-02-28T09:30:00', '2026-02-28 09:30:00'])(
    'accepts the zone-less date-time %j in Melbourne (#587)',
    (value) => {
      expect(parseDateFilter(value)).toBe(Date.parse('2026-02-27T22:30Z'));
    }
  );

  test.each([
    '2026-02-30', // rolled over to 2 March by Date
    '2026-02-29', // not a leap year
    '1900-02-29', // century, not a leap year
    '2026-04-31',
    '2026-02-31T10:00:00Z',
    '2026-13-01',
    '2026-00-10',
    '2026-02-00',
    '2026-02-28T24:00:00Z',
    '2026-02-28T23:60Z',
    '2026-02-28T23:59:60Z',
    '2026-02-28T25:00:00Z',
    '2026-02-28T09:30:00+25:00',
    '2026-02-28 09:30+9900',
    '2026-02-28 09:30-2400',
    '2026-02-28T09:30:00+10',
    'not-a-date',
    'yesterday',
    'Feb 28 2026',
    '2026/02/28',
    '20260228',
    '2026-2-28',
    '',
    42,
    true,
    {},
  ])('refuses %j', (value) => {
    expect(parseDateFilter(value)).toBeNaN();
  });
});

describe('readReceivedWindow', () => {
  // Later comparisons parse the returned text again (#569).
  test.each([' ', 'T', 't'])('normalises dates with %j', (separator) => {
    config.DEFAULT_TIMEZONE = 'UTC';
    const time = `0050-01-01${separator}10:00:00.1234567`;
    for (const [zone, utc] of [
      ['', '10:00:00'],
      ['z', '10:00:00'],
      ['Z', '10:00:00'],
      ['+1000', '00:00:00'],
      ['+10:00', '00:00:00'],
      ['-0530', '15:30:00'],
    ]) {
      const expected = `0050-01-01T${utc}.1234567Z`;
      const { window } = readReceivedWindow({ receivedAfter: time + zone });
      expect(window.receivedAfter).toBe(expected);
      expect(parseDateFilter(time + zone)).toBe(Date.parse(expected));
    }
  });

  test('no dates: an empty window and no error', () => {
    for (const source of [{}, { receivedAfter: '', receivedBefore: null }]) {
      expect(readReceivedWindow(source)).toEqual({
        window: { receivedAfter: '', receivedBefore: '' },
      });
    }
  });

  test('valid dates come back trimmed', () => {
    expect(
      readReceivedWindow({
        receivedAfter: ' 2026-02-01 ',
        receivedBefore: '2026-02-28T09:30:00+10:00',
      })
    ).toEqual({
      window: {
        receivedAfter: '2026-01-31T13:00:00Z',
        receivedBefore: '2026-02-27T23:30:00Z',
      },
    });
  });

  test.each([
    ['receivedAfter', '2026-02-30'],
    ['receivedBefore', 'not-a-date'],
  ])('an invalid %s is a tool error naming it and the format', (key, value) => {
    const { error, window } = readReceivedWindow({ [key]: value });
    expect(window).toBeUndefined();
    expect(error.isError).toBe(true);
    const text = error.content[0].text;
    expect(text).toContain(`\`${key}\` is not a valid date: "${value}"`);
    expect(text).toContain(
      `Next step: Give \`${key}\` as ${DATE_FILTER_FORMAT}`
    );
  });

  test('a prefix names the nested parameter', () => {
    const { error } = readReceivedWindow(
      { receivedBefore: '2026-02-30' },
      'searchQuery.'
    );
    expect(error.content[0].text).toContain(
      '`searchQuery.receivedBefore` is not a valid date'
    );
  });

  test('receivedAfter is checked first', () => {
    const { error } = readReceivedWindow({
      receivedAfter: 'x',
      receivedBefore: 'y',
    });
    expect(error.content[0].text).toContain('`receivedAfter`');
  });

  test('a long value is cut in the message', () => {
    const { error } = readReceivedWindow({ receivedAfter: 'z'.repeat(500) });
    expect(error.content[0].text.length).toBeLessThan(400);
  });
});
