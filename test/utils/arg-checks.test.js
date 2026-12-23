/**
 * What an event time and an address may look like (#288). Refuse only what
 * can't be one: anything Graph might read is left to Graph.
 */
const { isEventTime, isOneAddress } = require('../../utils/arg-checks');

describe('isEventTime', () => {
  test.each([
    '',
    '2026-03-01T09:00:00',
    ' 2026-03-01T09:00 ',
    '2026-03-01T09:00:00Z',
    '2026-03-01T09:00:00.0000000',
    '2026-03-01T09:00:00+10:00',
    '2026-03-01 09:00',
    '2026-03-01 9am',
    '2026-03-01',
    '2028-02-29',
    '20260301',
    '20260301T090000Z',
    '2026-03-01T24:00:00',
    '03/01/2026 09:00',
    '1 March 2026 9:00 AM',
  ])('accepts %j', (value) => expect(isEventTime(value)).toBe(true));

  test.each([
    'tomorrow',
    'tomorrow at 9:00',
    'next Monday 9:00',
    '09:00',
    '5',
    '1772355600000',
    '2026-02-29',
    '2026-02-30T09:00:00',
    '2026-13-01T09:00:00',
    '20260230T090000',
    '2026-03-01T25:00',
    '2026-03-01T09:60',
    '2026-03-01 morning',
  ])('refuses %j', (value) => expect(isEventTime(value)).toBe(false));
});

describe('isOneAddress', () => {
  test.each([
    '',
    'a@example.com',
    ' a@example.com ',
    'Sam <a@example.com>',
    '"Smith, Sam" <a@example.com>',
    'sam@localhost',
    '/o=ExchangeLabs/ou=Group/cn=Recipients/cn=sam',
  ])('accepts %j', (value) => expect(isOneAddress(value)).toBe(true));

  test.each(['Bob', 'a@x.com,b@x.com', 'a@x.com; b@x.com'])(
    'refuses %j',
    (value) => expect(isOneAddress(value)).toBe(false)
  );
});
