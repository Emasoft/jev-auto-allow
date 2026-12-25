import { expect, test } from "claude-code/testing"
import { fastestMs, fastestMsAsync } from "./timing.js"

// The helpers of the speed tests stop early only when the answer cannot change (issue 111). The clock is a number here, so a busy host cannot fail this.
test("the measuring ends with the first run under the limit, and after three runs in any case", async () => {
  const cases: [string, number[], number, number][] = [
    ["under at once", [5, 1, 1], 5, 1],
    ["exactly the limit is not under it", [10, 10, 10], 10, 3],
    ["over, then under", [30, 4, 1], 4, 2],
    ["over in every run: the fastest one counts", [30, 20, 25, 1], 20, 3],
  ]
  for (const [name, costs, fastest, runs] of cases) {
    let time = 0
    let done = 0
    const run = () => { time += costs[done++] as number }
    expect([name, fastestMs(run, 10, () => time), done]).toEqual([name, fastest, runs])
    done = 0
    expect([name, await fastestMsAsync(async () => run(), 10, () => time), done]).toEqual([name, fastest, runs])
  }
})
