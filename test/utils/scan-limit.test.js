const { readScanLimit, pageSizePastLimit } = require('../../utils/scan-limit');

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

// A scan reads one item past its limit (#436, #486) in no more pages than the
// limit alone would take, whatever the limit.
test('pageSizePastLimit makes room for one more item, in no more pages', () => {
  expect(pageSizePastLimit(500, 50)).toBe(51);
  expect(pageSizePastLimit(2000, 100)).toBe(101);
  for (let limit = 1; limit <= 5000; limit++) {
    const size = pageSizePastLimit(limit, 50);
    expect(size).toBeLessThanOrEqual(51);
    expect(Math.ceil((limit + 1) / size)).toBeLessThanOrEqual(
      Math.ceil(limit / 50)
    );
  }
});
