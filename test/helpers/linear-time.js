// Count both user and system CPU time, excluding waits for a busy core (#609).
function cpuMs(start) {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

async function sample(run, input) {
  const start = process.cpuUsage();
  let elapsed;
  let calls = 0;
  // Batch quick calls so even the smaller sample takes a few milliseconds.
  do {
    await run(input);
    calls++;
    elapsed = cpuMs(start);
  } while (elapsed < 3);
  return { elapsed, perCall: elapsed / calls };
}

// The cap is for the quickest sample: a busy machine can slow one of them.
// One far over it is no hiccup, so don't measure that again.
async function fastest(run, input, cap) {
  let best = Infinity;
  let quickest = Infinity;
  for (let i = 0; i < 3; i++) {
    const { elapsed, perCall } = await sample(run, input);
    best = Math.min(best, perCall);
    quickest = Math.min(quickest, elapsed);
    if (elapsed > cap * 10) break;
  }
  expect(quickest).toBeLessThan(cap);
  return best;
}

// Retry a noisy comparison before failing the growth check (#609).
async function expectGrowth(small, large, run, limit) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const baseline = await fastest(run, small, 250);
    const ratio = (await fastest(run, large, 500)) / baseline;
    if (ratio < limit) return;
    if (attempt === 2) expect(ratio).toBeLessThan(limit);
  }
}

/**
 * Eight times the input costs about 8 times as much, or 64 if quadratic.
 * Check growth on smaller samples before risking the full fixture. Run that
 * once for its result. Make inputs outside the measurement (#609).
 */
async function expectLinear(make, size, run) {
  const full = make(size);
  // Aim for a 4K sample so a quadratic pattern fails before the full run.
  const n = Math.ceil(size / Math.max(8, full.length / 4096));
  await expectGrowth(make(n), make(n * 8), run, 24);
  const start = process.cpuUsage();
  const result = await run(full);
  expect(cpuMs(start)).toBeLessThan(10_000);
  return result;
}

module.exports = { expectGrowth, expectLinear };
