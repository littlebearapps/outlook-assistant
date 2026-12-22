const { readScanLimit } = require('../../utils/scan-limit');

test.each([
  [undefined, 500],
  ['', 500],
  ['  ', 500],
  ['1', 1],
  [' 1200 ', 1200],
  ['5000', 5000],
])('%j gives %i without a warning', (raw, limit) => {
  expect(readScanLimit(raw)).toEqual({ limit, warning: null });
});

test.each([
  ['0', 500],
  ['-5', 500],
  ['lots', 500],
  ['9000', 5000],
  ['1,000', 1],
  ['300 messages', 300],
])('%j gives %i and says so', (raw, limit) => {
  const result = readScanLimit(raw);
  expect(result.limit).toBe(limit);
  expect(result.warning).toBe(
    `OUTLOOK_SEARCH_SCAN_LIMIT is not a whole number from 1 to 5000, so the local search scan reads up to ${limit} messages.`
  );
});
