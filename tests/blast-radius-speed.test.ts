// The two heaviest speed tests of blast-radius.test.ts, moved here; only the empty folder listing below is new, and no command in them lists a folder. WHY a file of their own: the test runner ends a file after ten minutes, and on a busy machine these two took nearly all of it (2026-12-25).
import { expect } from "claude-code/testing"
import type { EngineInterface } from "claude-code"
import { blastRadius, parseRemoval, RADIUS_STRICT } from "../hooks/blast-radius.js"
import type { RadiusOptions } from "../hooks/blast-radius.js"
import { fastestMs, fastestMsAsync, timedTest } from "./timing.js"

const $ = { fs: { list: async () => [] } } as unknown as EngineInterface
const opts: RadiusOptions = { resolve: async (abs) => abs, home: "/Users/dev", root: "/work", cwd: "/work", budget: 2000, tmpdir: null }

timedTest("C1: the mention scan is linear on long text", { timeoutMs: 60_000 }, () => {
  parseRemoval("echo clean")
  const long = [" ".repeat(50000) + "remove", "git " + "remove ".repeat(20000), "worktree ".repeat(10000) + "remove", "echo clean ".repeat(10000) + "git"]
  // WHY 1250 ms (batch 3b, raised 5x from 250 ms on 2026-12-11 for a host at load 60 to 100): measured on the orchestrator machine, the quadratic form of this regex took 8980 ms on the first input and the linear form 8.8 ms; 1250 ms is far from both, so load does not flake it and a quadratic regression still fails.
  for (const command of long) {
    const ms = fastestMs(() => parseRemoval(command), 1250)
    expect([command.length, ms < 1250]).toEqual([command.length, true])
  }
})

timedTest("audit 4: case-changing expansions are obfuscation forms, and the command-word tests are linear on a long word", { timeoutMs: 240_000 }, async () => {
  for (const command of ["${RM,,} dist", "${X^^} a", "${X@L} a"]) {
    const radius = await blastRadius($, command, opts)
    expect([command, RADIUS_STRICT.test(radius)]).toEqual([command, true])
  }
  // WHY 160000 and 2500 ms (review): the old bracket regexp is quadratic, 80000 of them already cost 2.7 s standalone (and about 0.9 s under the plugin runner, so about 3.6 s at 160000), so 160000 separates it from the linear form (a few ms on an idle machine) even on a fast machine. Raised 2.5x from 1000 ms on 2026-12-11, not 5x, so it stays under the 3.6 s of the quadratic form. Measured 2026-12-11 under the plugin runner at load 56 to 68: the linear form took 1.5 to 10.5 s per word at 160000 (about 2x the 80000 times), so at that load this row still fails; no bound can both pass there and catch the quadratic form.
  for (const word of ["[".repeat(160000) + "x", "${".repeat(160000) + "x", "$(".repeat(160000) + "x", "$x".repeat(160000)]) {
    const ms = await fastestMsAsync(() => blastRadius($, word + " -rf dist", opts), 2500)
    expect([word.slice(0, 4), ms < 2500]).toEqual([word.slice(0, 4), true])
  }
})
