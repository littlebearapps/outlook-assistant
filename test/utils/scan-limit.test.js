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

// A scan reads one item past its limit (#436, #486). For no limit and no
// mailbox size may that take more requests than reading the limit alone did.
describe('pageSizePastLimit', () => {
  /** Requests to read `max` of `total` items, `size` to a page. */
  const requests = (total, size, max) => {
    let read = 0;
    let n = 0;
    for (;;) {
      n++;
      const page = Math.min(size, total - read);
      read += page;
      // Graph links on from any full page, even the last.
      if (read >= max || page < size) return n;
    }
  };

  test.each([
    [500, 50, 51],
    [2000, 100, 101],
    [120, 50, 51],
    [7, 50, 8],
    [1, 50, 2],
  ])('limit %i, pages of %i: %i', (limit, pageSize, expected) => {
    expect(pageSizePastLimit(limit, pageSize)).toBe(expected);
  });

  test('never a request more than the limit alone took', () => {
    const worse = [];
    for (let limit = 1; limit <= 700; limit++) {
      const size = pageSizePastLimit(limit, 50);
      for (let total = 0; total <= limit + 60; total++) {
        const now = requests(total, size, limit + 1);
        const before = requests(total, Math.min(50, limit), limit);
        if (now > before) worse.push({ limit, total, now, before });
      }
    }
    expect(worse.slice(0, 5)).toEqual([]);
  });
});
