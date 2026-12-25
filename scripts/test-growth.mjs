// How a test bounds the cost of work without measuring the machine. A bound in milliseconds fails on a
// loaded or slow host (a shared CI runner took 847 ms for what a laptop does in 300) and passes a
// regression on a fast one. Count the work where the code exposes it (statements, rows, iterations);
// otherwise compare the cost at two sizes: four times the input costs about four times as much when
// the work is linear and sixteen times when it is quadratic.

/** The CPU time `work` takes, in milliseconds (user + system of this process). */
export async function cpuMs(work) {
  const before = process.cpuUsage();
  await work();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
}

/** The least CPU time of `runs` runs of `work`, after one warm-up run. */
export async function leastCpuMs(work, runs = 3) {
  await work();
  let least = Infinity;
  for (let run = 0; run < runs; run += 1) least = Math.min(least, await cpuMs(work));
  return least;
}

/**
 * How much more `work(size)` costs than `work(size / 4)`: about 4 when linear, about 16 when
 * quadratic, so assert `ratio < 8` (GROWTH_LIMIT). A floor (`floorMs`, default 5) keeps timer noise on a
 * tiny quarter from reading as growth. `message` names both costs for the assertion.
 */
export async function growthRatio(work, size, { floorMs = 5 } = {}) {
  let least = { ratio: Infinity, message: "" };
  // A garbage collection in one of the two reads as growth; quadratic work is above the limit every time.
  for (let round = 0; round < 3 && least.ratio >= GROWTH_LIMIT; round += 1) {
    const quarter = await leastCpuMs(() => work(Math.max(1, Math.floor(size / 4))));
    const whole = await leastCpuMs(() => work(size));
    const ratio = whole / Math.max(quarter, floorMs);
    if (ratio < least.ratio) least = { ratio, message: `${whole.toFixed(1)} ms at ${size}, ${quarter.toFixed(1)} ms at a quarter` };
  }
  return least;
}

/** Linear work stays under this growth ratio; quadratic work (about 16) does not. */
export const GROWTH_LIMIT = 8;
