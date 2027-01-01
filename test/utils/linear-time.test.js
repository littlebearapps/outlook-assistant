const { expectLinear } = require('../helpers/linear-time');

// Simulate CPU costs so the guard itself has a deterministic test (#609).
let cpu;
beforeEach(() => {
  cpu = 0;
  jest.spyOn(process, 'cpuUsage').mockImplementation((start) => ({
    user: 0,
    system: cpu - (start?.system ?? 0),
  }));
});
afterEach(() => jest.restoreAllMocks());

const make = (n) => 'x'.repeat(n);

test('ignores time off CPU and returns the full-sized result', async () => {
  jest.useFakeTimers();
  try {
    const result = await expectLinear(make, 64000, (text) => {
      jest.advanceTimersByTime(60000);
      cpu += text.length;
      return text.length;
    });
    expect(result).toBe(64000);
  } finally {
    jest.useRealTimers();
  }
});

test('rejects quadratic growth before trying the largest input', async () => {
  const run = jest.fn((text) => {
    cpu += text.length ** 2 / 10000;
  });
  await expect(expectLinear(make, 64000, run)).rejects.toThrow(/24/);
  expect(run.mock.calls.every(([text]) => text.length < 64000)).toBe(true);
});

test('retries a comparison spoiled by a slow batch', async () => {
  let largeRuns = 0;
  await expectLinear(make, 64000, (text) => {
    const slow = text.length === 32768 && ++largeRuns <= 3;
    cpu += text.length * (slow ? 4 : 1);
  });
  expect(largeRuns).toBeGreaterThan(3);
});
