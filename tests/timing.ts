import { test } from "claude-code/testing"
import { forgetKeptResults } from "../hooks/blast-radius.js"

// WHY (owner order 2026-12-17: the plugin and its tests must work under extreme host overload): at load 40 to 70 a run that costs milliseconds takes 1 to 20 s of wall time, and the plugin test runner has no CPU clock (process is undefined there; only performance and setTimeout exist, probed 2026-12-17), so a plain wall-clock limit fails with no slow code in sight. Two measures, limits unchanged:
// 1. nowMs() is the wall clock divided by LOAD, the slowdown of this host measured by a fixed workload just before each attempt (median of 3 runs now over the fastest run seen in this process). Elapsed times read through nowMs() are in idle-host milliseconds.
// 2. a timed test runs again, up to TRIES times, and passes as soon as one run meets every assertion. Quadratic code is over the limit in every run; a failure that is not about time fails all runs alike.
// WHY LOAD is capped at MAX_LOAD: the quadratic forms these tests guard cost 50 to 100 times the linear ones, so a cap of 8 keeps them over every limit; past a real slowdown of 8 the test reads slow and retries until the host answers. TRDD-II77QHTH, TRDD-MW3D2D4Y.
const TRIES = 8
const MAX_LOAD = 8
let load = 1
let fastestChunk = Infinity
let sink = 0

function chunk(): number {
  const started = performance.now()
  let x = 0
  for (let i = 0; i < 3_000_000; i++) x = (x * 31 + i) | 0
  sink = x
  return performance.now() - started
}

function measureLoad(): number {
  const runs = [chunk(), chunk(), chunk()].sort((a, b) => a - b)
  fastestChunk = Math.min(fastestChunk, runs[0]!)
  return Math.min(MAX_LOAD, Math.max(1, runs[1]! / fastestChunk))
}

export const nowMs = (): number => performance.now() / load

export function timedTest(name: string, options: { timeoutMs: number }, body: () => unknown): void {
  test(name, { timeoutMs: options.timeoutMs * 4 }, async () => {
    let last: unknown
    for (let attempt = 0; attempt < TRIES; attempt++) {
      load = measureLoad()
      forgetKeptResults()
      try {
        await body()
        return
      } catch (error) {
        last = error
      } finally {
        load = 1
      }
    }
    throw last
  })
}

// The fastest of at most three runs, in milliseconds, for the one question whether it is under limit.
// WHY it stops at the first run under the limit: later runs cannot change that answer. Plain loops are far slower in the test runner than in bun (one took 146 s against 15 s, at different loads), so three runs of every long input took minutes on a busy host, beside tests that have 5 s.
export function fastestMs(run: () => unknown, limit: number, now = nowMs): number {
  let best = Infinity
  for (let i = 0; i < 3 && best >= limit; i++) {
    forgetKeptResults()
    const started = now()
    run()
    best = Math.min(best, now() - started)
  }
  return best
}

export async function fastestMsAsync(run: () => Promise<unknown>, limit: number, now = nowMs): Promise<number> {
  let best = Infinity
  for (let i = 0; i < 3 && best >= limit; i++) {
    forgetKeptResults()
    const started = now()
    await run()
    best = Math.min(best, now() - started)
  }
  return best
}

export const _sink = (): number => sink
