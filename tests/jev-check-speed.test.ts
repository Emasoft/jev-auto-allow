// Speed tests of jev-check.test.ts, here and in jev-check-speed-long.test.ts. WHY files of their own: the test runner ends a file after ten minutes, and on a busy machine (load 110 to 240, 2026-12-26) one file did not fit. The limits are the old ones; where a test ran a command once for the answer and again for the time, one run now gives both.
import { expect } from "claude-code/testing"
import { codeFloor } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"
import { fastestMs, nowMs, timedTest } from "./timing.js"

// The same as in jev-check.test.ts.
const penv: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }
const floorOf = (command: string): string | null => codeFloor("Bash", { command }, penv)

// WHY: the git prefix runs synchronously on every Bash ask; a long run of value-taking options must not backtrack (disjoint branches keep the match linear). The bound is loose because CI hosts vary.
timedTest("a long run of -c, -C or --git-dir tokens, quoted values too, is floored as nothing and fast", { timeoutMs: 120_000 }, () => {
  for (const option of [" -c", " -C", " --git-dir", ` -C "a"`, " -C 'a'"]) {
    const command = "git" + option.repeat(60) + " x"
    const start = nowMs()
    const hit = codeFloor("Bash", { command }, penv)
    const ms = nowMs() - start
    expect([option, hit]).toEqual([option, null])
    expect([option, ms < 2500]).toEqual([option, true])
  }
})

// WHY (TRDD-SICC8TLX item H): the floor table and the word pass run synchronously on every Bash ask; the fork-bomb pattern must not go quadratic on a long word that never reaches a ( (anchor at a word start, name bounded at 64), the rm pattern not on a long run of rm words, and the rm word pass not on one rm with many operands (right-to-left tables, no slice per head). The bound is loose because CI hosts vary.
timedTest("TRDD-SICC8TLX item H: a long run of a, of rm words, or of rm operands is floored as nothing and fast", { timeoutMs: 120_000 }, () => {
  for (const command of ["a".repeat(100000) + "(", "a".repeat(100000) + " ( ) {", "rm ".repeat(50000) + "x", "rm " + "x ".repeat(50000), "f ".repeat(50000) + "(){ f|f"]) {
    let hit: string | null = "not run"
    const ms = fastestMs(() => (hit = codeFloor("Bash", { command }, penv)), 2500)
    expect([command.slice(0, 12), hit]).toEqual([command.slice(0, 12), null])
    expect([command.slice(0, 12), ms < 2500]).toEqual([command.slice(0, 12), true])
  }
})

// WHY (TRDD-SICC8TLX floor3): git takes -C<dir> and -c<k=v> attached, sudo can follow a slash or a backslash or be quoted, and the db-wipe test must read client and keyword on one line, in linear time.
timedTest("TRDD-SICC8TLX floor3: attached git -C/-c values, path or quoted sudo, db-wipe per line, and the timing", { timeoutMs: 120_000 }, () => {
  const fires: Array<[string, string]> = [
    ["git -C/tmp push --force", "force-push"],
    ["git -c/tmp push --force", "force-push"],
    [`git -C"my dir" push --force`, "force-push"],
    ["git -cuser.name=x push --force origin main", "force-push"],
    ["/usr/bin/sudo ls", "sudo"],
    ["\\sudo ls", "sudo"],
    ["\x27sudo\x27 ls", "sudo"],
    [`echo "$(/usr/bin/sudo ls)"`, "sudo"],
    ["echo \"$(\\sudo ls)\"", "sudo"],
    // WHY: a quoted sudo after env or xargs is at or before the command word, so the command-position pre-check fires; a sudo word that is only an argument (the quiet rows below) is not a floor.
    ["xargs \x27sudo\x27 ls", "sudo"],
    ["env \x27sudo\x27 ls", "sudo"],
    ["x; /usr/bin/sudo ls", "sudo"],
    ["echo `\\sudo ls`", "sudo"],
    ["echo \"$(true\n/usr/bin/sudo ls)\"", "sudo"],
    ["echo \"$({ /usr/bin/sudo ls; })\"", "sudo"],
    [`psql -c "DROP TABLE users"`, "db-wipe"],
    ["echo x; mysql -e \x27TRUNCATE TABLE t\x27", "db-wipe"],
  ]
  for (const [command, name] of fires) expect([command, codeFloor("Bash", { command }, penv)]).toEqual([command, name])
  const quiet = ["git -Cfoo status", `echo "sudo"`, `grep "sudo" f`, `psql -c "select 1"`, "echo DROP TABLE x", "psql x\necho DROP TABLE t", "git commit -m sudo", `git commit -m "sudo"`, "brew info sudo", "apt-get install sudo", "command -v sudo", "test -x /usr/bin/sudo", "ls -l /usr/bin/sudo /bin/ls", "cat /usr/bin/sudo"]
  for (const command of quiet) expect([command, codeFloor("Bash", { command }, penv)]).toEqual([command, null])
  for (const command of ["psql ".repeat(40000), "git -C".repeat(20000) + "x", "/a".repeat(50000) + "sudo"]) {
    let hit: string | null = "not run"
    const ms = fastestMs(() => (hit = codeFloor("Bash", { command }, penv)), 2500)
    expect([command.slice(0, 12), hit]).toEqual([command.slice(0, 12), null])
    expect([command.slice(0, 12), ms < 2500]).toEqual([command.slice(0, 12), true])
  }
})

// WHY (A): the flattening is two single-pass regexes; a long run of glued empty substitutions or of $IFS must stay linear (this table runs synchronously on every Bash ask). The bound is loose because CI hosts vary.
timedTest("floor gaps A: a long run of glued empty substitutions or $IFS words is floored as nothing and fast", { timeoutMs: 120_000 }, () => {
  for (const command of ["r$(true)".repeat(20000) + "m", "r$IFS".repeat(20000) + "m", "x`".repeat(20000), "$( ".repeat(20000), "a${IFS".repeat(20000)]) {
    let hit: string | null = "not run"
    const ms = fastestMs(() => (hit = floorOf(command)), 2500)
    expect([command.slice(0, 12), hit]).toEqual([command.slice(0, 12), null])
    expect([command.slice(0, 12), ms < 2500]).toEqual([command.slice(0, 12), true])
  }
})

// SGQ1V1U7: the sudo floor regex restarted at every newline and then scanned all the whitespace after it, so a long blank run froze the permission hook. The input ends in a sudo that does not match: without the word, the plugin test runtime answers fast even with the old regex and the test proves nothing. The last row is the control: the floor still fires after such a run.
timedTest("floor: a long run of newlines is read in linear time", { timeoutMs: 120_000 }, () => {
  const blank = " \n".repeat(120000)
  const started = nowMs()
  codeFloor("Bash", { command: "ls" + blank + "x /tmp/sudo_notes" }, penv)
  expect(nowMs() - started).toBeLessThan(2500)
  expect(codeFloor("Bash", { command: "ls" + blank + "  " + ["", "usr", "bin", "sudo"].join("/") + " true" }, penv)).toBe("sudo")
})
