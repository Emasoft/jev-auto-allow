// Speed tests of jev-check.test.ts, here and in jev-check-speed.test.ts. WHY files of their own: the test runner ends a file after ten minutes, and on a busy machine (load 110 to 240, 2026-12-26) one file did not fit. The limits are the old ones; where a test ran a command once for the answer and again for the time, one run now gives both.
import { expect } from "claude-code/testing"
import { codeFloor } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"
import { fastestMs, nowMs, timedTest } from "./timing.js"

// The same as in jev-check.test.ts.
const penv: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }
const floorOf = (command: string): string | null => codeFloor("Bash", { command }, penv)

// WHY medians of several runs (measured 2026-12-05): one cold short run often reads 0 ms on a warm host, so the limit collapsed to the bare 200 ms floor while a real long run took 25-125 ms, and the test flaked under any load. WHY the comment above stays as it was: the ratio reasoning is unchanged; only the sampling and the floor are.
timedTest("TRDD-SICC8TLX T3-1/T3-2: the new rm checks stay linear on long commands", { timeoutMs: 120_000 }, () => {
  // The median of five runs. Three runs under the limit already put it under the limit, so the rest are left out.
  const medians = (command: string, limit = 0): [unknown, number] => {
    const runs: number[] = []
    let hit: unknown = undefined
    for (let run = 0; run < 5 && runs.filter((ms) => ms < limit).length < 3; run++) {
      const start = nowMs()
      hit = codeFloor("Bash", { command }, penv)
      runs.push(nowMs() - start)
    }
    runs.sort((a, b) => a - b)
    return [hit, runs[2]!]
  }
  const shapes: Array<(n: number) => string> = [
    (n) => "rm -rf " + "/Users/dev/proj ".repeat(n),
    (n) => "rm x ".repeat(n) + "-f",
    (n) => "rm -f ".repeat(n),
    (n) => "echo " + `"$(rm x)" `.repeat(n),
    (n) => "echo \"" + "$(".repeat(n) + "\"",
  ]
  for (const shape of shapes) {
    const [shortHit, shortMs] = medians(shape(200))
    const [longHit, longMs] = medians(shape(20000), 250 * shortMs + 5000)
    expect([shape(1).slice(0, 12), shortHit, longHit]).toEqual([shape(1).slice(0, 12), null, null])
    // WHY the floor is 5000 and the factor 250 (raised 5x from 1000 and 50 on 2026-12-11: the host runs at load 60 to 100, and this test failed there on a linear run): a quadratic scan on 100x the input is about 10000x slower, so any linear run passes with room and a quadratic one still fails; the floor only stops a 0 ms short median from making the bound meaningless.
    expect([shape(1).slice(0, 12), longMs < 250 * shortMs + 5000]).toEqual([shape(1).slice(0, 12), true])
  }
})

// WHY (B): the new pipe bookkeeping and the literal-script pass run on every Bash ask; many pipes and many shell words must stay linear.
timedTest("floor gaps B: long pipelines and long shell words stay fast", { timeoutMs: 120_000 }, () => {
  // WHY no run of bare shell words here: the older shell -c lookup in quotedFloor is quadratic in the number of shell words of one command. Measured once on the base commit (git archive HEAD, under load): sh repeated 5000 times 214 ms, repeated 20000 times 9350 ms. This test does not own it.
  for (const command of ["echo x | sh | ".repeat(20000) + "cat", "echo x | sh <<< x ".repeat(20000), "env sudo ".repeat(20000) + "x", "echo \x27a\x27 | sh -c ".repeat(5000)]) {
    const ms = fastestMs(() => floorOf(command), 10000)
    expect([command.slice(0, 12), ms < 10000]).toEqual([command.slice(0, 12), true])
  }
})

// WHY (C): the find tables are one pass and a prefix count; many find words, a long option run or many -exec words must stay linear.
timedTest("floor gaps C: many find words, option words or exec words stay fast", { timeoutMs: 120_000 }, () => {
  for (const command of ["find / ".repeat(30000), "find -D ".repeat(30000) + "x", "find -H ".repeat(30000) + "/", "find / " + "-exec env ".repeat(30000), "find / -exec sudo -exec sudo ".repeat(10000), "find ".repeat(50000) + "-delete"]) {
    const ms = fastestMs(() => floorOf(command), 10000)
    expect([command.slice(0, 12), ms < 10000]).toEqual([command.slice(0, 12), true])
  }
})
