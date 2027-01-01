/** Local dates and times in human-readable text (#587). */
const fs = require('fs');
const path = require('path');
const config = require('../../config');
const { formatLocal, formatDay } = require('../../utils/datetime');
const {
  formatDate,
  formatEmailListAsTable,
} = require('../../utils/response-formatter');

beforeEach(() =>
  jest.replaceProperty(config, 'DEFAULT_TIMEZONE', 'Australia/Melbourne')
);
afterEach(() => jest.restoreAllMocks());

test('both occurrences of a repeated hour have their own offset', () => {
  expect(formatDate('2026-04-04T15:30:00Z')).toBe(
    '5 Apr 2026, 2:30 am GMT+11:00'
  );
  expect(formatDate('2026-04-04T16:30:00Z')).toBe(
    '5 Apr 2026, 2:30 am GMT+10:00'
  );
});

test('tables keep the full moment even west of UTC', () => {
  config.DEFAULT_TIMEZONE = 'America/Los_Angeles';
  const receivedDateTime = '2026-03-01T04:30:00Z';
  const expected = '28 Feb 2026, 8:30 pm GMT-08:00';
  expect(formatDate(receivedDateTime)).toBe(expected);
  expect(
    formatEmailListAsTable([{ id: 'm', receivedDateTime }], 'inbox')
  ).toContain(expected);
});

test('missing, bad and zone-less values never use the host clock', () => {
  expect(formatLocal('2026-03-01T12:00', 'UTC')).toBe('');
  expect(formatDate(undefined)).toBe('Unknown');
  expect(formatDate('2026-03-01T12:00')).toBe('2026-03-01T12:00');
  expect(formatDate('bad\n<img>')).toBe('bad &lt;img>');
  config.DEFAULT_TIMEZONE = 'Unknown/Zone';
  expect(formatDay('2026-03-01T04:30:00Z')).toBe('2026-03-01T04:30:00Z');
  expect(formatDate('2026-03-01T04:30:00Z')).toBe('2026-03-01T04:30:00Z');
});

test('only the shared helpers make locale calls, always with a locale', () => {
  const root = path.resolve(__dirname, '../..');
  const files = require('../../package.json').files.flatMap((name) =>
    name.endsWith('/')
      ? fs
          .readdirSync(path.join(root, name), { recursive: true })
          .map((file) => name + file)
      : [name]
  );
  files.push(
    ...fs
      .readdirSync(root)
      .filter((file) => file.endsWith('.js') && !files.includes(file))
  );
  const unexpected = [];
  for (const name of files.filter((file) => file.endsWith('.js'))) {
    const source = fs.readFileSync(path.join(root, name), 'utf8');
    const calls =
      /(?:\.toLocale(?:Date|Time)?String|Intl\.DateTimeFormat)\s*\(\s*/g;
    for (const match of source.matchAll(calls)) {
      const after = source.slice(match.index + match[0].length);
      const number =
        name === 'utils/response-formatter.js' &&
        match[0].startsWith('.toLocaleString') &&
        after.startsWith("'en-AU')");
      if (
        !number &&
        (name !== 'utils/datetime.js' || !/^'en(?:-AU|-US)?',/.test(after))
      ) {
        unexpected.push(`${name}: ${match[0]}${after.split('\n')[0]}`);
      }
    }
  }
  expect(unexpected).toEqual([]);
});

test('ICU spacing in local dates is normalised', () => {
  jest
    .spyOn(Date.prototype, 'toLocaleString')
    .mockReturnValue('3 Apr 2026, 9:00\u202fam\u00a0GMT+11:00');
  expect(formatLocal('2026-04-02T22:00:00Z', 'Australia/Melbourne')).toBe(
    '3 Apr 2026, 9:00 am GMT+11:00'
  );
});
