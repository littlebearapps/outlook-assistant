/**
 * What an event time and an address may look like (#288). Refuse only what
 * can't be one: anything Graph might read is left to Graph.
 */
const { parseDateFilter } = require('../../utils/date-filter');
const { isEventTime, isOneAddress } = require('../../utils/arg-checks');

describe('isEventTime', () => {
  test.each([
    '2026-03-01T09:00:00',
    ' 2026-03-01T09:00 ',
    '2026-03-01T09:00:00Z',
    '2026-03-01T09:00:00.0000000',
    '2026-03-01T09:00:00+10:00',
    '2026-03-01 09:00',
    '2026-03-01 9am',
    '2026-03-01',
    '2028-02-29',
    '03/01/2026 09:00',
    '1 March 2026 9:00 AM',
    // Stored by Graph on 1 January 2027 (#571).
    '2027-03-01T09:00:00.1234567890',
    '2027-03-01T09:00:00,5',
    '2027-03-01T09:00 Z',
    '2027-03-01t09:00z',
    '2027-03-01T09:00 +10:00',
    '2027-03-01T09:00+10',
    '2027-03-01T09:00+1000',
    '2027-03-01T09:00-0330',
    '2027-03-01 9:00',
    '2027-03-01 9:00 PM',
    '2027-03-01 09:00 PM',
    '2027-03-01 09:00:00 GMT',
    '2027-3-1 09:00',
    '2027/03/01 09:00',
    'March 1, 2027',
    'March 1, 2027 09:00',
    '1 March 2027 9am',
    '1 March 2027 9:00 am',
    'March 2027',
    '01/13/2027 09:00',
    'Mon, 01 Mar 2027 09:00:00 GMT',
    '2027-03-01',
    '2027-03-01T09:00',
    ' 2027-03-01T09:00 ',
    '2027-03-01 9am',
    '03/01/2027 09:00',
    '3/1/2027, 9:00:00 AM',
    'March 1, 2027, 9:00 AM',
    '2027 March 1 09:00',
    '2027 Mar 1',
    'Mar. 1, 2027 09:00',
    '1 March 2027, 09:00',
    '2027-03-01, 09:00',
    '9:00 AM March 1, 2027',
    '09:00 2027-03-01',
    'Mon Mar 01 2027 09:00',
    'Mon, 01 Mar 2027 09:00:00 +0000',
    'Monday, 1 March 2027 9:00 am',
    'March 1, 2027 9:00\u202fAM',
    '2027.03.01 09:00',
    '1-3-2027 09:00',
    '01.03.2027 09:00',
    'March 1,2027 09:00',
    '1 March, 2027 09:00',
    '2027-03 ',
    '2027/3/1',
    '2027-03-01  09:00',
    '2027-03-01T09:00:00 +1000',
    'March 1 2027',
    'Mar 1 2027 9 PM',
    '1MAR2027',
    '2027-03-01 12:00 AM',
    '2027-03-01 13:00 PM',
    '2027-03-01T09:00:00-00:00',
    '2027-03-01T09:00+14:00',
    '2027-03-01T09:00+1',
    '29 February 2028 09:00',
    '1 March 2027 9am +10:00',
    '9am +1000, 1 March 2027',
    '1 March 2027 09:00 +530',
    // Other spellings and boundary cases.
    '1 Mar 2027 13:00 PM',
    '2027-03-01T09:00-14',
    '2027-03-01T09:00+1:30',
    '2027-03-01T09:00.5Z',
    '29 Feb 2028 23:59:59',
    '29-Feb-2028 09:00',
    'March 1, 2027 00:01 +1300',
  ])('accepts %j', (value) => expect(isEventTime(value)).toBe(true));

  test.each([
    '',
    '   ',
    '20260301',
    '20260301T090000Z',
    '20270301T090000',
    '20270301',
    '20270301T090000Z',
    '2027-03-01T24:00:00',
    '2027-03-01T09:00+15:00',
    '2027-03-01T09:00-14:01',
    '2027-03-01T09:00+1401',
    '2027-03-01T09:00-15',
    '09:00 2027-02-29',
    '9:00 AM February 30, 2027',
    '09:00 02.30.2027',
    '2027.02.29 09:00',
    '2027 February 30 09:00',
    'Feb. 29, 2027, 09:00',
    '30FEB2027',
    '24:00 March 1, 2027',
    'March 1, 2027, 9:77 AM',
    '25:00 2027-03-01',
    '2027-03-01, 09:00:77',
    '2027-03-01 25pm',
    '2027-03-01 2400',
    '2027-03-01 1260',
    '2027-03-01 2500',
    '2026-03-01T24:00:00',
    '2027-03-01T24:00',
    '2027-03-01 24:00',
    '2027-03-01 24:00:00',
    '2027-03-01T09:00:77',
    '2027-03-01T09:00:60',
    '2027-03-01T10:12zzz',
    '2027-03-01T09:00 AM',
    '2027-03-01T09:00:00 PM',
    '2027-03-01T09:00:00 GMT',
    '2027-03-01T09:00:00Zfoo',
    '2027-03-01T09:00:00.',
    '2027-03-01T09:00[Australia/Melbourne]',
    '2027-03-01T09:00 Australia/Melbourne',
    '2027-03-01T09',
    '2027-03-01T9:00',
    '2027-03-01T0900',
    '2027-03-01T09:00+25:00',
    '2027-03-01T09:00-0360',
    'February 30, 2027 09:00',
    '29 Feb 2027 23:59:59 GMT',
    '02/30/2027 09:00',
    '13/01/2027 09:00',
    'March 1, 2027 9:77',
    'March 1, 2027 25:00',
    '1 Mar 2027 24:00',
    '29-Feb-2027 09:00',
    '1 Mar 2027 09:00:60',
    '2027-03-01 noon',
    'tomorrow',
    'tomorrow at 9:00',
    'tomorrow 2027',
    'tomorrow 9:00 2027',
    'next Tuesday 9am 2027',
    'next week 9am, 2027',
    '9am sometime in 2027',
    'Easter 2027 9am',
    '1 March 2027 9am +25:00',
    '2027-03-01 09:00 +25000',
    '1 March 2027 9am +10000',
    '1 March 2027 09:00 +10:75',
    '9am +99:00 1 March 2027',
    'end of March 2027 9am',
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

// The pre-#571 check, independent of the new parser.
function acceptedBefore(value) {
  const text = value.trim();
  if (!text) return true;
  const date = /^(\d{4})(-?)(\d{2})\2(\d{2})(?!\d)(.*)$/s.exec(text);
  if (!date) return /\d{4}/.test(text) && !Number.isNaN(Date.parse(text));
  const [, year, , month, day, rest] = date;
  if (Number.isNaN(parseDateFilter(`${year}-${month}-${day}`))) return false;
  const time = /^[T ](\d{2}):?(\d{2})/i.exec(rest);
  if (!time) return !rest || /\d/.test(rest);
  return Number(time[2]) < 60 && Number(time[1]) * 60 + Number(time[2]) <= 1440;
}

// These measured refusals are outside the mistakes we check for (#571).
test.each([
  'Tue, 01 Mar 2027 09:00:00 GMT',
  '2027',
  '1st March 2027 09:00',
  'March 1 2027 09:00 EST',
  'March 1, 2027 at 9:00 AM',
  'Mon Mar 01 2027 09:00:00 GMT+1000',
  'Mon Mar 01 2027 09:00:00 GMT+1000 (AEST)',
  '2027-03-01 09',
  '2027-03-01 9:00 A.M.',
  '2027-03-01 9:00 p',
  '2027-03-01 09:00 UTC',
  '2027-03-01 09:00 GMT+10',
  '2027-060',
  '1 Sept 2027 09:00',
  '1 Marching 2027',
])('keeps the previous decision on %j', (value) => {
  expect(isEventTime(value)).toBe(acceptedBefore(value));
});

test.each(['1 Mar 27 09:00', '03/2027'])(
  'Graph stores %j but it was already refused',
  (value) => {
    expect(acceptedBefore(value)).toBe(false);
    expect(isEventTime(value)).toBe(false);
  }
);

test('outside the known mistakes, every previously readable time still passes (#571)', () => {
  const candidates = [];
  const dates = [
    '2027-03-01',
    '2028.02.29',
    '12/31/2027',
    'March 1, 2027',
    '2027 Mar 1',
    '29 Feb 2028',
    'May 2027',
    'Mon, 01 Mar 2027',
  ];
  for (const date of dates) {
    for (const clock of [
      '00:00',
      '9am',
      '09:30 PM',
      '13:00 PM',
      '23:59:59',
      '9:00 GMT',
      '01:01 +1300',
    ]) {
      for (const separator of [' ', ', ', '  ', '\t']) {
        candidates.push(date + separator + clock, clock + separator + date);
      }
    }
  }
  expect(
    candidates.filter((v) => acceptedBefore(v) && !isEventTime(v))
  ).toEqual([]);
});

describe('isOneAddress', () => {
  test.each([
    '',
    'a@example.com',
    ' a@example.com ',
    'sam@localhost',
    '/o=ExchangeLabs/ou=Group/cn=Recipients/cn=sam',
    ' /o=Exchange Labs/ou=Group/cn=Recipients/cn=Sam Smith ',
  ])('accepts %j', (value) => expect(isOneAddress(value)).toBe(true));

  test.each([
    'Bob',
    'a@x.com,b@x.com',
    'a@x.com; b@x.com',
    'a@example.com b@example.com',
    'a@b@example.com',
    '/sam@example.com bob@example.com',
    '/sam@@example.com',
    'sam\t@example.com',
    'Sam <a@example.com>',
    '"Smith, Sam" <a@example.com>',
  ])('refuses %j', (value) => expect(isOneAddress(value)).toBe(false));
});
