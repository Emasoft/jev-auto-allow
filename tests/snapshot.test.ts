// The git snapshot taken before a Bash command while the mod is on (TRDD-SICC8TLX, TRDD-EFD0GANV). Synthetic paths only:
// every process call, file lookup and store read is stubbed, so no test touches a real repository.
import { expect, test } from "claude-code/testing"
import type { On } from "claude-code"
import { foldersNamed, isDiscardCommand, refusalAfterHookFailure, SNAPSHOT_SCRIPT } from "../hooks/snapshot.js"
import { nowMs, timedTest } from "./timing.js"

const HOME = "/Users/fixture-user"
const NAME_OF_SNAPSHOT_REASON = "could not save a git snapshot"

const run = (args: string) => ({
  command: "jev-auto-allow",
  args,
  origin: { kind: "composer" } as const,
  presentation: { isFullscreen: false, columns: 120 },
})

type World = {
  root: string
  worktrees?: string[]
  cwd?: string
  dirs?: string[]
  // The exit code the snapshot script answers with (0 when unset); "timeout": the run is refused as a child that timed out.
  snapshotExit?: number | "timeout"
  // What the clock reads (0 when unset). WHY every test sets its own: the 60 s skip after a failure lives in the module, so a later test must start past it.
  now?: number
  verdict?: "ask" | "allow" | "deny"
  // The working folder is no git repository: git answers 128, as it does outside a repository.
  notGit?: boolean
  // The command runs (recorded in `order`), then its run throws, so the tool.run hook fails after next was called (TRDD-EFD0GANV).
  runThrows?: boolean
}
type Call = { argv: string[]; timeoutMs?: number }

// The same stubs as the kit of removal-policy.test.ts, cut to what a snapshot needs. `order` records every sh call and every command that ran, in time order: the snapshot must come first.
function kit(on: On, world: World, store: Record<string, unknown> = { jev: "on", yesNoDefault: "no" }) {
  const saved = new Map<string, unknown>(Object.entries(store))
  on("store.get", (_$, e) => ({ value: saved.get(e.key) }))
  on("store.set", (_$, e) => {
    saved.set(e.key, e.value)
    return { value: undefined }
  })
  on("command.run", () => ({ text: "" }))
  on("ui.status", () => ({ value: undefined }))
  const logs: string[] = []
  on("ui.log", (_$, e) => {
    logs.push(/^\d{2}:\d{2}:\d{2} /.test(e.text) ? e.text.slice(9) : `NO TIME: ${e.text}`) // the time is local; jev-auto-allow.test.ts pins its format
    return { value: undefined }
  })
  on("tool.check", () => ({ decision: world.verdict ?? "allow", reason: "no rule" }))
  const order: string[] = []
  on("tool.call", (_$, e) => {
    order.push(`ran:${String((e as { command?: unknown }).command)}`)
    if (world.runThrows) throw new Error("fixture: the run failed")
    return { result: "ran" }
  })
  on("classic.PermissionRequest", () => ({}))
  on("session.cwd", () => ({ value: world.cwd ?? world.root }))
  on("session.root", () => ({ value: world.root }))
  on("env.get", (_$, e) => ({ value: e.name === "HOME" ? HOME : undefined }))
  on("clock.now", () => ({ value: world.now ?? 0 }))
  on("turn.start", (_$, e) => ({ turnId: e.turnId }))
  on("turn.complete", (_$, e) => ({ text: e.answer }))
  on("classic.PostToolUse", () => ({}))
  on("classic.PostToolUseFailure", () => ({}))
  const dirs = ["/", "/Users", HOME, "/private", "/private/tmp", world.root, ...(world.worktrees ?? []), ...(world.dirs ?? [])]
  on("fs.stat", (_$, e) => (dirs.includes(e.path) ? { value: { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: e.path } } : { deny: "no such path" }))
  on("fs.list", () => ({ deny: "no listing" }))
  on("fs.exists", () => ({ value: false }))
  on("fs.read", () => ({ deny: "no file" }))
  const calls: Call[] = []
  on("process.run", (_$, e) => {
    const argv = [...e.argv]
    calls.push({ argv, timeoutMs: e.init?.timeoutMs })
    const answer = (exitCode = 0, stdout = "", stderr = "") => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    if (argv[0] === "sh") {
      order.push("sh")
      if (world.snapshotExit === "timeout") return { deny: "the child timed out" }
      return answer(world.snapshotExit ?? 0)
    }
    if (argv[0] !== "git") return { deny: "unexpected command" }
    const at = argv.indexOf("-C")
    const sub = argv.slice(at + 2)
    if (world.notGit) return answer(128, "", "fatal: not a git repository (or any of the parent directories): .git")
    if (sub[0] === "worktree") return answer(0, [world.root, ...(world.worktrees ?? [])].map((root) => `worktree ${root}\nHEAD 0000000\nbranch refs/heads/fixture\n`).join("\n"))
    return { deny: "unexpected git" }
  })
  return { calls, order, logs }
}
const shCalls = (calls: Call[]) => calls.filter((call) => call.argv[0] === "sh")
// The folders handed to the script: everything after the script text and its $0.
const foldersOf = (call: Call) => call.argv.slice(4)

test("snapshot: with the mod on, one sh call carries the script and the cwd checkout, and it runs before the command", async ($, on) => {
  const { calls, order } = kit(on, { root: "/repo-snap" })
  await $.command.run(run("global on"))
  const result = await $.tool.call({ tool: "Bash", command: "ls" })
  expect(result.deny).toBeUndefined()
  const sh = shCalls(calls)
  expect(sh.length).toBe(1)
  expect(sh[0]?.argv.slice(0, 4)).toEqual(["sh", "-c", SNAPSHOT_SCRIPT, "jev-auto-allow"])
  expect(foldersOf(sh[0] as Call)).toEqual(["/repo-snap"])
  expect(sh[0]?.timeoutMs).toBe(20_000)
  expect(order).toEqual(["sh", "ran:ls"])
})

test("snapshot: with the mod off, no sh call is made and the command runs", async ($, on) => {
  const { calls, order } = kit(on, { root: "/repo-off" })
  const result = await $.tool.call({ tool: "Bash", command: "ls" })
  expect(result.deny).toBeUndefined()
  expect(shCalls(calls)).toEqual([])
  expect(order).toEqual(["ran:ls"])
})

test("snapshot: a failed snapshot refuses a command that can discard work, and lets every other command run", async ($, on) => {
  const { calls, order } = kit(on, { root: "/repo-fail", snapshotExit: 1, now: 100_000 })
  await $.command.run(run("global on"))
  const refused = (await $.tool.call({ tool: "Bash", command: "git checkout -- a" })) as { isError?: boolean; text?: string }
  expect([refused.isError, refused.text ?? ""]).toEqual([true, expect.stringContaining(NAME_OF_SNAPSHOT_REASON)])
  expect(order).toEqual(["sh"])
  // The failure started the 60 s skip, so the ordinary command runs with no second sh call (the skip itself is tested below).
  const allowed = await $.tool.call({ tool: "Bash", command: "ls" })
  expect(allowed.deny).toBeUndefined()
  expect(order).toEqual(["sh", "ran:ls"])
  expect(shCalls(calls).length).toBe(1)
})

test("snapshot: a worktree root named in the command is handed to the script too, and one not named is not", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-main", worktrees: ["/repo-main-wt"], now: 200_000 })
  await $.command.run(run("global on"))
  await $.tool.call({ tool: "Bash", command: "ls /repo-main-wt/src" })
  await $.tool.call({ tool: "Bash", command: "ls" })
  const sh = shCalls(calls)
  expect(sh.map(foldersOf)).toEqual([["/repo-main", "/repo-main-wt"], ["/repo-main"]])
})

test("snapshot: a cwd inside a nested repository is handed to the script too", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-nested", cwd: "/repo-nested/sub", dirs: ["/repo-nested/sub"], now: 3_000_000 })
  await $.command.run(run("global on"))
  await $.tool.call({ tool: "Bash", command: "ls" })
  expect(shCalls(calls).map(foldersOf)).toEqual([["/repo-nested", "/repo-nested/sub"]])
})

test("isDiscardCommand: git checkout, restore, switch, stash drop, clear, pop, --remove-files, zip move and truncate", () => {
  const yes = [
    "git checkout -- a",
    "git -C /x checkout main",
    "git restore a.ts",
    "git switch other",
    "git stash drop",
    "git stash  clear",
    "git stash pop",
    "ls && git checkout a",
    "tar --remove-files -cf a.tar dir",
    "zip -rm out.zip dir",
    "zip -m out.zip a",
    "zip --move out.zip a",
    "truncate -s 0 file",
  ]
  const no = [
    "git status",
    "echo checkout",
    "git log; ls restore",
    "git log && echo switch",
    "git stash",
    "git stash push -- a",
    "zip -r out.zip dir",
    "zip -q out.zip a",
    "ls",
    "",
  ]
  for (const command of yes) expect([command, isDiscardCommand(command)]).toEqual([command, true])
  for (const command of no) expect([command, isDiscardCommand(command)]).toEqual([command, false])
})

timedTest("isDiscardCommand: a very long command is read in linear time", { timeoutMs: 120_000 }, () => {
  const start = nowMs()
  expect(isDiscardCommand("git ".repeat(50_000))).toBe(false)
  expect(isDiscardCommand("zip -".repeat(50_000))).toBe(false)
  expect(isDiscardCommand("zip -" + "m".repeat(200_000) + "1")).toBe(false)
  expect(nowMs() - start).toBeLessThan(1_000)
})

test("snapshot: a command the mod refuses makes no sh call", async ($, on) => {
  const { calls, order } = kit(on, { root: "/repo-refused", verdict: "ask", now: 300_000 })
  await $.command.run(run("global on"))
  const result = (await $.tool.call({ tool: "Bash", command: "rm -rf /" })) as { deny?: unknown; isError?: boolean }
  expect(result.deny !== undefined || result.isError === true).toBe(true)
  expect(shCalls(calls)).toEqual([])
  expect(order).toEqual([])
})

const refusalText = (result: unknown) => (result as { isError?: boolean; text?: string }).text ?? ""

test("snapshot: after a failure or a timeout, a command that cannot discard work skips the snapshot for 60 s; one that can still tries", async ($, on) => {
  const world: World = { root: "/repo-skip", snapshotExit: "timeout", now: 1_000_000 }
  const { calls } = kit(on, world)
  await $.command.run(run("global on"))
  // The timeout fails the snapshot, and the command still runs.
  expect((await $.tool.call({ tool: "Bash", command: "ls" })).deny).toBeUndefined()
  expect(shCalls(calls).length).toBe(1)
  // Inside the 60 s: an ordinary command makes no sh call; one that can discard work does, and is refused while it fails.
  world.now = 1_059_000
  await $.tool.call({ tool: "Bash", command: "ls" })
  expect(shCalls(calls).length).toBe(1)
  expect(refusalText(await $.tool.call({ tool: "Bash", command: "git checkout -- a" }))).toContain(NAME_OF_SNAPSHOT_REASON)
  expect(shCalls(calls).length).toBe(2)
  // That second failure restarted the 60 s; past it an ordinary command tries again, and a success ends the skip.
  world.now = 1_118_000
  await $.tool.call({ tool: "Bash", command: "ls" })
  expect(shCalls(calls).length).toBe(2)
  world.now = 1_120_000
  world.snapshotExit = 0
  await $.tool.call({ tool: "Bash", command: "ls" })
  expect(shCalls(calls).length).toBe(3)
  await $.tool.call({ tool: "Bash", command: "ls" })
  expect(shCalls(calls).length).toBe(4)
})

test("snapshot: the first failure after a good snapshot logs one line, the status shows it until a snapshot succeeds", async ($, on) => {
  const world: World = { root: "/repo-log", now: 2_000_000 }
  const { logs } = kit(on, world)
  await $.command.run(run("global on"))
  await $.tool.call({ tool: "Bash", command: "ls" })
  const line = "could not save a git snapshot; commands run without one."
  expect(logs).not.toContain(line)
  expect(((await $.command.run(run("status"))) as { text: string }).text).not.toContain("snapshot failed")
  world.snapshotExit = 1
  world.now = 2_100_000
  await $.tool.call({ tool: "Bash", command: "ls" })
  await $.tool.call({ tool: "Bash", command: "git checkout -- a" })
  expect(logs.filter((text) => text === line)).toEqual([line])
  expect(((await $.command.run(run("status"))) as { text: string }).text).toContain("the last git snapshot failed")
  world.snapshotExit = 0
  world.now = 2_300_000
  await $.tool.call({ tool: "Bash", command: "ls" })
  expect(((await $.command.run(run("status"))) as { text: string }).text).not.toContain("snapshot failed")
  // A new failure after a good one logs again.
  world.snapshotExit = 1
  world.now = 2_400_000
  await $.tool.call({ tool: "Bash", command: "ls" })
  expect(logs.filter((text) => text === line).length).toBe(2)
})

test("refusalAfterHookFailure: a removal or a discard command is refused, every other command runs, an unreadable command counts as a removal", () => {
  const table: [string, "removal" | "discard" | null][] = [
    ["rm -f /private/tmp/fixture/a.txt", "removal"],
    ["rm -rf \"$X\"", "removal"],
    ["git rm src/a.ts", "removal"],
    // A safe-delete step of a chain (issue 116); a chain that only names the script runs.
    ["/x/scripts/safe_delete.py -- /repo/src/a.ts; ls", "removal"],
    ["cd /repo && uv run --script /x/scripts/safe_delete.py src/a.ts", "removal"],
    ['echo "/x/scripts/safe_delete.py -- a.ts"; ls', null],
    // Paths that cannot be read count as well, alone and in a chain (issue 115); with -n nothing is moved.
    ["/x/scripts/safe_delete.py --force src/a.ts", "removal"],
    ["ls; /x/scripts/safe_delete.py ../a.ts", "removal"],
    ["/x/scripts/safe_delete.py -n src/a.ts", null],
    ["git checkout -- a", "discard"],
    ["git stash drop", "discard"],
    ["ls", null],
    ["git status", null],
    ["echo checkout", null],
    ["", null],
  ]
  for (const [command, expected] of table) expect([command, refusalAfterHookFailure(command)]).toEqual([command, expected])
  // A parser that throws (here on a value that is no string) is not called harmless.
  expect(refusalAfterHookFailure(undefined as unknown as string)).toBe("removal")
})

test("foldersNamed: the folders named after cd, pushd and -C, each read against the cwd and against the cd before it", () => {
  const table: [string, string[]][] = [
    ["cd inner && git checkout -- x", ["/w/inner"]],
    ["cd a && cd b", ["/w/a", "/w/b", "/w/a/b"]],
    ["cd a;cd b", ["/w/a", "/w/b", "/w/a/b"]],
    ["git -C inner checkout -- x", ["/w/inner"]],
    ["cd \"my dir\" && ls", ["/w/my dir"]],
    ["cd ~/x && ls", ["/h/x"]],
    ["cd $X && ls", []],
    ["echo abcd x", []],
    ["cd .. && ls", ["/"]],
    ["cd /elsewhere && ls", ["/elsewhere"]],
    ["bash -c \"cd inner && git checkout -- x\"", ["/w/inner"]],
    ["cd -P inner && ls", ["/w/inner"]],
    ["cd -- inner && ls", ["/w/inner"]],
    ["git -Cinner checkout -- x", ["/w/inner"]],
    ["cd -Cinner && ls", ["/w/-Cinner"]],
  ]
  for (const [command, expected] of table) expect([command, foldersNamed(command, "/w", "/h")]).toEqual([command, expected])
  const twelve = Array.from({ length: 12 }, (_, i) => `cd a${i}`).join(" && ")
  expect(foldersNamed(twelve, "/w", "/h")).toHaveLength(8)
})

timedTest("foldersNamed: a 200000-character command is read in under a second", { timeoutMs: 120_000 }, () => {
  const start = nowMs()
  expect(foldersNamed("cd ".repeat(66_666) + "x", "/w", "/h").length).toBeLessThanOrEqual(8)
  expect(foldersNamed("cd" + " ".repeat(200_000), "/w", "/h")).toEqual([])
  expect(foldersNamed("cd " + "a".repeat(200_000), "/w", "/h")).toHaveLength(1)
  expect(nowMs() - start).toBeLessThan(1_000)
})

test("snapshot: a folder named by cd inside the project is handed to the script too", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-cd", dirs: ["/repo-cd/inner"], now: 4_200_000 })
  await $.command.run(run("global on"))
  await $.tool.call({ tool: "Bash", command: "cd inner && git checkout -- x" })
  expect(shCalls(calls).length).toBe(1)
  expect(foldersOf(shCalls(calls)[0] as Call)).toContain("/repo-cd/inner")
})

test("snapshot: a folder named by cd outside the project is not handed to the script", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-cd", now: 4_100_000 })
  await $.command.run(run("global on"))
  await $.tool.call({ tool: "Bash", command: "cd /elsewhere && ls" })
  expect(shCalls(calls).length).toBe(1)
  expect(foldersOf(shCalls(calls)[0] as Call)).not.toContain("/elsewhere")
})

test("snapshot: a folder named by cd inside the project is handed over with the cwd outside it", async ($, on) => {
  const { calls } = kit(on, { root: "/a/x", cwd: "/a/b", now: 4_300_000 })
  await $.command.run(run("global on"))
  await $.tool.call({ tool: "Bash", command: "cd ../x/inner && git checkout -- y" })
  expect(shCalls(calls).length).toBe(1)
  expect(foldersOf(shCalls(calls)[0] as Call)).toEqual(["/a/x/inner"])
})

test("snapshot: a working folder outside git runs the command with no snapshot", async ($, on) => {
  const { calls, order } = kit(on, { root: "/plain-folder", notGit: true, now: 4_400_000 })
  await $.command.run(run("global on"))
  const result = await $.tool.call({ tool: "Bash", command: "git checkout -- a" })
  expect(result.deny).toBeUndefined()
  expect(shCalls(calls)).toEqual([])
  expect(order).toEqual(["ran:git checkout -- a"])
})

// TRDD-EFD0GANV: the .catch of the tool.run hook, where the hook failed after next was called. WHY a removal and a discard: by the
// .catch table both would be refused; once the command ran, the handler must replay its run (next.called), never run it again or refuse it.
// The failure before next is not tested here: no stub tried made the hook fail before next (a throwing or refusing ui.log stub is dropped by the engine).
test("snapshot: a hook that fails after the command ran neither runs it again nor refuses it", async ($, on) => {
  const { order } = kit(on, { root: "/repo-ran", runThrows: true, now: 4_500_000 })
  await $.command.run(run("global on"))
  for (const command of ["rm -f /private/tmp/fixture/a.txt", "git checkout -- a"]) {
    const outcome = await $.tool.call({ tool: "Bash", command }).then(
      (result) => ({ result }),
      (error: unknown) => ({ error: String(error) }),
    )
    // The run failed, so the call fails with it; a refusal would resolve with a reason instead.
    expect([command, "error" in outcome]).toEqual([command, true])
    expect(JSON.stringify(outcome)).not.toContain("could not")
  }
  expect(order).toEqual(["sh", "ran:rm -f /private/tmp/fixture/a.txt", "sh", "ran:git checkout -- a"])
})
