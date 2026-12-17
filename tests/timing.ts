// WHY: an absolute time limit is exceeded by one stall of this busy host (2 to 20 s for a single run). The fastest of 3 runs keeps the limit exactly and still catches code that is slow every time (quadratic code is slow in all 3 runs). TRDD-II77QHTH, TRDD-MW3D2D4Y.
export function fastestMs(run: () => unknown, runs = 3): number {
  let best = Infinity
  for (let i = 0; i < runs; i++) {
    const started = performance.now()
    run()
    best = Math.min(best, performance.now() - started)
  }
  return best
}

export async function fastestMsAsync(run: () => Promise<unknown>, runs = 3): Promise<number> {
  let best = Infinity
  for (let i = 0; i < runs; i++) {
    const started = performance.now()
    await run()
    best = Math.min(best, performance.now() - started)
  }
  return best
}
