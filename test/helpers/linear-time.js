// Count both user and system CPU time, excluding waits for a busy core (#609).
function cpuMs(start) {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

async function sample(run, input, cap) {
  const start = process.cpuUsage();
  let elapsed;
  let calls = 0;
  // Batch quick calls so even the smaller sample takes a few milliseconds.
  do {
    await run(input);
    calls++;
    elapsed = cpuMs(start);
  } while (elapsed < 3);
  expect(elapsed).toBeLessThan(cap);
  return elapsed / calls;
}

async function fastest(run, input, cap) {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    best = Math.min(best, await sample(run, input, cap));
  }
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
