// The removal policy of TRDD-SICC8TLX (USER directives 1-4 of 2026-12-06). Synthetic paths only:
// every process call, file lookup and store read is stubbed, so no test touches a real repository.
import { expect, test } from "claude-code/testing"
import type { Engine } from "claude-code/testing"
import type { On } from "claude-code"
import {
  compareSemver,
  gitRmCachedOnly,
  JANITOR_TREE,
  newestSemver,
  parseChain,
  parseFasteditWrite,
  parseRemoval,
  parseSafeDelete,
  parseWorktreeList,
  plainWords,
  policyCachePath,
  policyRegenerableRel,
  policyTargets,
  policyTempPath,
  safeDeleteRemedy,
  worktreeRemoval,
} from "../hooks/blast-radius.js"
import { DENY_NUDGE, FLOOR_NO_BYPASS, markPlace, POLICY_PRIORITIES, policyJevRequest, redactForJev } from "../hooks/logic.js"
import { register } from "../hooks/register.js"

const HOME = "/Users/fixture-user"
const TREE = `${HOME}/${JANITOR_TREE}`
const script = (version: string) => `${TREE}/${version}/scripts/safe_delete.py`

const run = (args: string) => ({
  command: "jev-auto-allow",
  args,
  origin: { kind: "composer" } as const,
  presentation: { isFullscreen: false, columns: 120 },
})
const bash = (command: string) => ({ tool: "Bash" as const, input: { command } })
const decide = (allow: number, deny: number, selected = allow > deny ? "allow" : "deny", status = "selected") =>
  JSON.stringify({ schema: 1, decision: { status, selected, probabilities: { allow, deny } }, snapshots: [] })

type World = {
  root: string
  git: "repo" | "plain" | "error"
  worktrees?: string[]
  tracked?: string[]
  versions?: string[]
  linkVersions?: string[]
  dirs?: string[]
  files?: string[]
  listings?: Record<string, string[]>
  jev?: string
  // The answer of each next Jev run in turn (null: the run fails); then jev answers.
  jevRuns?: (string | null)[]
  // What the clock reads (0 when unset; NaN: it cannot be read).
  now?: number
  jevWait?: () => Promise<void>
  literals?: { path: string; text: string; mode: string }
  // What git says of a project path (relative): its ls-files -v -s -z entries and its status.
  committed?: Record<string, { entries?: string; status?: string }>
  failGit?: "add" | "diff" | "commit" | "timeout" | "status"
  staged?: boolean
  cwd?: string
  verdict?: "ask" | "allow" | "deny"
  // Runs while a tool call runs: the window in which the permission dialog can ask about it.
  during?: () => Promise<void>
  // "off": the secrets library is not installed and cannot run (default: installed, a pass-through).
  // "unfinished": the reading of JSON pieces fails; "refuses": it answers every text with an error; "hangs": only the harmless text x gets an answer; "broken": no text does.
  library?: "off" | "unfinished" | "refuses" | "hangs" | "broken"
  // The text that the library calls a secret (none by default).
  hides?: string
  // A forced answer of fs.stat for one path ("missing": it does not exist).
  stats?: Record<string, "missing" | { kind: "file" | "dir"; size: number; mtimeMs: number; isLink: boolean; realPath: string }>
  // Paths that exist although fs.stat refuses them.
  unreadable?: string[]
  // Paths whose lookup by fs.exists fails.
  failedLookups?: string[]
  // The release scripts are untracked (git ls-files --error-unmatch fails) or changed since HEAD (git diff --quiet HEAD fails).
  scriptsUntracked?: boolean
  scriptsDirty?: boolean
  // What git says about one worktree (issue 96): its index entries, its status, its lock; saveFails: its files cannot be saved.
  tree?: { root: string; entries?: string; status?: string; isLocked?: boolean; saveFails?: boolean }
  // The git snapshot before a command is saved; by default it fails, because no shell runs in the tests.
  snapshot?: boolean | "partial"
}
type Call = { argv: string[]; stdin: string; timeoutMs?: number }

// One stub per capability (the kit refuses a second registration); the world object stays mutable so a test can change it between calls.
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
  on("tool.check", () => ({ decision: world.verdict ?? "ask", reason: "no rule" }))
  const ran: string[] = []
  // The tool beneath the checkpoint hook: $.tool.call runs tool.call, tool.check, then tool.run; this stub is reached only when tool.check allows and the tool.run hook lets the call run.
  on("tool.call", async (_$, e) => {
    ran.push(String((e as { command?: unknown }).command))
    await world.during?.()
    return { result: "ran" }
  })
  on("classic.PermissionRequest", () => ({}))
  on("session.cwd", () => ({ value: world.cwd ?? world.root }))
  on("session.root", () => ({ value: world.root }))
  on("env.get", (_$, e) => ({ value: e.name === "HOME" ? HOME : undefined }))
  on("clock.now", () => (Number.isNaN(world.now) ? { deny: "no clock" } : { value: world.now ?? 0 }))
  on("turn.start", (_$, e) => ({ turnId: e.turnId }))
  on("prompt.submit", (_$, e) => ({ text: e.text }))
  on("turn.complete", (_$, e) => ({ text: e.answer }))
  on("classic.PostToolUse", () => ({}))
  on("classic.PostToolUseFailure", () => ({}))
  on("classic.SubagentStart", () => ({}))
  on("classic.SubagentStop", () => ({}))
  const isDir = (path: string) => ["/", "/Users", HOME, "/private", "/private/tmp", world.root, ...(world.worktrees ?? []), ...(world.dirs ?? [])].includes(path) ||
    [...(world.versions ?? []), ...(world.linkVersions ?? [])].some((v) => path === TREE || path === `${TREE}/${v}` || path === `${TREE}/${v}/scripts`)
  on("fs.stat", (_$, e) => {
    const forced = world.stats?.[e.path]
    if (forced !== undefined) return forced === "missing" ? { deny: "no such path" } : { value: forced }
    if ((world.linkVersions ?? []).some((v) => e.path === script(v))) return { value: { kind: "file" as const, size: 1, mtimeMs: 0, isLink: true, realPath: "/elsewhere/safe_delete.py" } }
    if (isDir(e.path)) return { value: { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: e.path } }
    if ((world.files ?? []).includes(e.path) || e.path === world.literals?.path || (world.versions ?? []).some((v) => e.path === script(v))) return { value: { kind: "file" as const, size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }
    return { deny: "no such path" }
  })
  on("fs.list", (_$, e) => {
    if (e.path === TREE) return { value: [...(world.versions ?? []), ...(world.linkVersions ?? [])].map((name) => ({ name, kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false })) }
    const names = world.listings?.[e.path]
    return names === undefined ? { deny: "no listing" } : { value: names.map((name) => ({ name, kind: "file" as const, size: 1, mtimeMs: 0, isLink: false })) }
  })
  // The secrets library is installed and current by default (TRDD-1H5E0GI7: with it unusable a Jev-on Bash ask is answered without Jev); world.library "off" removes it.
  const LIB = "/data/ssc"
  on("process.hookEnv", () => (world.library === "off" ? { deny: "no plugin data folder in the tests" } : { value: { CLAUDE_PLUGIN_DATA: "/data" } }))
  on("http.fetch", () => (world.library === "off"
    ? { deny: "no network in the tests" }
    : { value: { ok: true, status: 200, statusText: "OK", url: "", headers: {}, text: JSON.stringify({ tag_name: "v1.0.0" }) } }))
  on("fs.exists", (_$, e) => (world.failedLookups?.includes(e.path) ? { deny: "no lookup" } : { value: (world.library !== "off" && e.path.startsWith(LIB)) || (world.literals !== undefined && e.path === world.literals.path) || (world.unreadable ?? []).includes(e.path) }))
  on("fs.read", (_$, e) => {
    if (world.library !== "off" && e.path === `${LIB}/VERSION`) return { value: "v1.0.0" }
    return world.literals !== undefined && e.path === world.literals.path ? { value: world.literals.text } : { deny: "no file" }
  })
  const calls: Call[] = []
  on("process.run", async (_$, e) => {
    const argv = [...e.argv]
    // The secrets library bridge (hooks/shield-runtime.ts): a working pass-through, kept out of `calls` so every assertion on the process list keeps its meaning; world.library "off" refuses it.
    if (argv[0] === "node" || argv[0] === "bun") {
      if (world.library === "off") return { deny: "the library does not run in the tests" }
      const line = JSON.parse((e.init?.stdin ?? "").split("\n")[0] ?? "") as { t: string }
      if (world.library === "broken" || (world.library === "hangs" && line.t !== '"x"')) return { deny: "the child timed out" }
      const isBroken = world.library === "unfinished" && line.t.startsWith("[[")
      const found = world.hides === undefined ? 0 : line.t.split(world.hides).length - 1
      return { value: { exitCode: isBroken ? 1 : 0, stdout: isBroken ? "" : JSON.stringify(world.library === "refuses" ? { error: "redaction threw Error" } : { t: found === 0 ? line.t : line.t.replaceAll(world.hides!, "[JANITOR-REDACTED:made-up]"), h: { "made-up": found } }) + "\n", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } }
    }
    calls.push({ argv, stdin: e.init?.stdin ?? "", timeoutMs: e.init?.timeoutMs })
    const answer = (stdout = "", exitCode = 0, stderr = "") => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    if (argv[0] === "llm-ext") {
      await world.jevWait?.()
      const next = world.jevRuns?.shift()
      return next === null ? answer("", 1) : answer(next ?? world.jev ?? decide(0.05, 0.95))
    }
    if (argv[0] === "ls") return answer(`${world.literals?.mode ?? "-rw-------"} 1 501 20 10 Dec 6 00:00 ${argv[3] ?? ""}`)
    if (argv[0] === "id") return answer("501\n")
    if (argv[0] === "sh" && argv[3] === "jev-auto-allow-worktree") return answer("", world.tree?.saveFails ? 1 : 0)
    if (argv[0] === "sh" && world.snapshot !== undefined) return answer("", world.snapshot === "partial" ? 3 : 0)
    if (argv[0] !== "git") return { deny: "unexpected command" }
    const at = argv.indexOf("-C")
    const dir = argv[at + 1] ?? ""
    const sub = argv.slice(at + 2).filter((word) => word !== "--literal-pathspecs")
    if (world.git === "error") return answer("", 1, "fatal: synthetic failure")
    if (world.git === "plain") return answer("", 128, "fatal: not a git repository (or any of the parent directories): .git")
    if (sub[0] === "worktree") return answer([world.root, ...(world.worktrees ?? [])].map((root) => `worktree ${root}\nHEAD 0000000\nbranch refs/heads/fixture\n${world.tree?.isLocked && world.tree.root === root ? "locked claude agent\n" : ""}`).join("\n"))
    if (world.tree !== undefined && dir === world.tree.root && sub[0] === "ls-files" && sub.includes("-v")) return answer(world.tree.entries ?? "")
    if (world.tree !== undefined && dir === world.tree.root && sub[0] === "status") return answer(world.tree.status ?? "")
    if (sub[0] === "ls-files" && sub.includes("--error-unmatch")) return answer("", world.scriptsUntracked ? 1 : 0)
    // committedUnchanged: the tagged index entries and the status of one path; a path the world does not list has neither.
    if (sub[0] === "ls-files" && sub.includes("-v")) return answer(world.committed?.[sub.at(-1) ?? ""]?.entries ?? "")
    if (sub[0] === "status") return world.failGit === "status" ? answer("", 1) : answer(world.committed?.[sub.at(-1) ?? ""]?.status ?? "")
    if (sub[0] === "ls-files") {
      const path = sub[sub.length - 1] ?? ""
      const abs = path.startsWith("/") ? path : `${dir}/${path}`
      return answer((world.tracked ?? []).some((t) => t === abs || t.startsWith(abs + "/")) ? abs + "\0" : "")
    }
    if (sub[0] === "rev-parse") return answer((world.literals?.path ?? ".git/outgoing-private-literals") + "\n")
    if (sub[0] === "add") return answer("", world.failGit === "add" ? 1 : 0)
    if (sub[0] === "diff") return answer("", sub.includes("HEAD") ? (world.scriptsDirty ? 1 : 0) : world.failGit === "diff" ? 2 : world.staged === false ? 0 : 1)
    if (sub[0] === "commit") {
      if (world.failGit === "timeout") return { deny: "the child timed out" }
      return answer("", world.failGit === "commit" ? 1 : 0)
    }
    return { deny: "unexpected git" }
  })
  return { calls, logs, ran, saved }
}
const jevCalls = (calls: Call[]) => calls.filter((call) => call.argv[0] === "llm-ext")
const gitSub = (call: Call) => call.argv.slice(call.argv.indexOf("-C") + 2).filter((word) => word !== "--literal-pathspecs")

// --- pure decision table: C temp, D cache, E regenerable, F safe-delete, 3e and 4 grammars ---

test("C: temp is strictly under /tmp, /private/tmp or a per-user T folder, never a temp root", () => {
  for (const yes of ["/tmp/x", "/private/tmp/a/b", "/tmp/claude-501/x", "/var/folders/ab/cd/T/x", "/private/var/folders/ab/cd/T/x/y"]) expect([yes, policyTempPath(yes)]).toEqual([yes, true])
  for (const no of ["/tmp", "/private/tmp/", "/tmp/claude-501", "/private/var/folders/ab/cd/T", "/var/folders/ab/cd/C/x", "/tmpx/y", "/tmp/../etc", "/Users/fixture-user/tmp/x"]) expect([no, policyTempPath(no)]).toEqual([no, false])
})

test("D: caches below the home cache folders, or an exact cache segment; never a substring", () => {
  for (const yes of [`${HOME}/Library/Caches/tool`, `${HOME}/.cache/pip/x`, `${HOME}/.npm/_cacache`, `${HOME}/.bun/install/cache/a`, `${HOME}/.cargo/registry/src`, `${HOME}/.gradle/caches/m`, `${HOME}/Library/Developer/Xcode/DerivedData/App`, "/opt/app/node_modules/x", "/opt/app/__pycache__"]) expect([yes, policyCachePath(yes, HOME)]).toEqual([yes, true])
  for (const no of [`${HOME}/Library/Caches`, `${HOME}/.claude/plugins/cache/x`, "/opt/app/node_modules_old/x", "/opt/app/.venv/x", `${HOME}/Documents/cache`]) expect([no, policyCachePath(no, HOME)]).toEqual([no, false])
})

test("E: regenerable segments and files inside the project; *_dev folders are not", () => {
  for (const yes of ["/dist", "/a/build/x.js", "/node_modules", "/.venv", "/.janitor/state/x", "/.janitor/logs", "/pkg/x.pyc", "/.coverage", "/obj/a.o", "/A.class", "/target/debug", "/scripts_dev/__pycache__/x"]) expect([yes, policyRegenerableRel(yes)]).toEqual([yes, true])
  for (const no of ["", "/", "/src/build.ts", "/.janitor", "/reports_dev/x", "/reports_dev/build/notes.md", "/docs_dev/coverage/x", "/scripts_dev", "/src/a.ts", "/../dist"]) expect([no, policyRegenerableRel(no)]).toEqual([no, false])
})

test("F: the newest janitor version is picked by semver, never by text sort", () => {
  expect(["3.9.9", "3.11.1"].sort().at(-1)).toBe("3.9.9")
  expect(newestSemver(["3.9.9", "3.11.1", "3.10.0", "latest", "4.0.0-rc1"])).toBe("3.11.1")
  expect(compareSemver("3.11.1", "3.9.9")).toBe(1)
  expect(newestSemver([])).toBeNull()
})

test("F: the safe-delete recogniser takes the bare, uv run and --script --quiet forms and nothing looser", () => {
  const remedy = safeDeleteRemedy(script("3.11.1"), ["/p/src/a.ts", "/p/My File.txt"])
  expect(remedy).toBe(`"${script("3.11.1")}" -- /p/src/a.ts \x27/p/My File.txt\x27`)
  for (const form of [remedy, `uv run ${remedy}`, `uv run --script --quiet ${remedy}`]) {
    expect(parseSafeDelete(form, HOME)).toEqual({ version: "3.11.1", script: script("3.11.1"), operands: ["/p/src/a.ts", "/p/My File.txt"] })
  }
  for (const bad of [`${remedy}; rm -rf /`, `${remedy} | cat`, `${remedy} $(x)`, `"${script("latest")}" -- /p/a`, `"${HOME}/.claude/plugins/cache/other-market/ai-maestro-janitor/3.11.1/scripts/safe_delete.py" -- /p/a`, `"${script("3.11.1")}" -r /p/a`, `"${script("3.11.1")}" -- ../a`, `uv run --quiet --quiet ${remedy}`]) {
    expect([bad, parseSafeDelete(bad, HOME)]).toEqual([bad, null])
  }
  expect(parseSafeDelete(`"${HOME}/.claude/plugins/cache/other-market/x/safe_delete.py" -- /p/a`, HOME, true)?.operands).toEqual(["/p/a"])
  expect(safeDeleteRemedy(null, ["/p/a"])).toContain("ask the person")
  expect(plainWords("a \"b c\" \x27d\x27")).toEqual(["a", "b c", "d"])
})

test("3e and 4: git rm --cached and a non-forced git worktree remove, written alone", () => {
  expect(gitRmCachedOnly("git rm --cached src/a.ts")).toBe(true)
  expect(gitRmCachedOnly("git rm -r --cached -- dir")).toBe(true)
  for (const no of ["git rm src/a.ts", "git rm --cached a; rm b", "git rm --cached -f a", "git rm --cached", "git rm --cached \x27*.ts\x27"]) expect([no, gitRmCachedOnly(no)]).toEqual([no, false])
  expect(worktreeRemoval("git worktree remove /w/b")).toEqual({ path: "/w/b", isForced: false })
  expect(parseWorktreeList("worktree /a\nHEAD 1\n\nworktree /b\nbare\n")).toEqual(["/a", "/b"])
  expect(parseWorktreeList("")).toBeNull()
})

test("3: policyTargets resolves literal, home and glob operands and hides computed ones", () => {
  expect(policyTargets(parseRemoval("rm -rf ~/x ./y /z/*.log"), "/p", HOME)).toEqual({
    targets: [{ abs: `${HOME}/x`, glob: false, dir: "" }, { abs: "/p/y", glob: false, dir: "" }, { abs: "/z/*.log", glob: true, dir: "/z" }],
    hidden: false,
  })
  expect(policyTargets(parseRemoval("rm -rf \"$X\""), "/p", HOME).hidden).toBe(true)
})

// --- the pipeline at tool.check ---

test("decision table at tool.check: fixed allows, prohibitions, remedy; 0 Jev calls", async ($, on) => {
  const root = "/repo-table"
  const { calls } = kit(on, { root, git: "repo", worktrees: ["/wt-table"], tracked: [`${root}/dist/app.js`, `${root}/src/a.ts`], versions: ["3.9.9", "3.11.1"] })
  await $.command.run(run("global on"))
  const decided = async (command: string) => {
    const verdict = await $.tool.check(bash(command))
    return [verdict.decision, verdict.reason ?? ""] as const
  }
  expect((await decided("rm -f /private/tmp/fixture/a.txt"))[0]).toBe("allow")
  expect((await decided(`rm -rf ${HOME}/Library/Caches/tool`))[0]).toBe("allow")
  expect((await decided(`rm -rf ${root}/node_modules`))[0]).toBe("allow")
  expect((await decided("git rm --cached src/a.ts"))[0]).toBe("allow")
  expect((await decided("git worktree remove /wt-table"))[0]).toBe("allow")
  expect((await decided(`"${script("3.11.1")}" -- ${root}/src/a.ts`))[0]).toBe("allow")
  const tracked = await decided(`rm -rf ${root}/dist`)
  expect(tracked[0]).toBe("deny")
  expect(tracked[1]).toContain(`"${script("3.11.1")}" -- ${root}/dist`)
  const source = await decided(`rm ${root}/src/a.ts`)
  expect(source[1]).toContain(`"${script("3.11.1")}" -- ${root}/src/a.ts`)
  expect((await decided(`rm -rf ${root}/reports_dev/x`))[1]).toContain("safe-delete")
  expect((await decided(`rm -rf ${HOME}/Documents/notes`))[1]).toContain("must not be removed")
  for (const protectedPath of [`${root}/.git`, root, "/wt-table", `${root}/.env`, "/"]) {
    const answer = await decided(`rm -rf ${protectedPath}`)
    expect([protectedPath, answer[0]]).toEqual([protectedPath, "deny"])
  }
  expect((await decided(`rm -rf ${root}/.git`))[1]).toContain("protected path")
  expect((await decided(`git worktree remove ${root}`))[1]).toContain("protected path")
  expect((await decided(`"${script("3.11.1")}" -- ${HOME}/notes.txt`))[1]).toContain("outside them")
  expect(jevCalls(calls)).toEqual([])
})

test("protected before project: safe-delete of .git or a secret file is denied", async ($, on) => {
  const root = "/repo-protect"
  const { calls } = kit(on, { root, git: "repo", versions: ["3.11.1"] })
  await $.command.run(run("global on"))
  for (const target of [`${root}/.git/config`, `${root}/.env`, `${root}/keys/id_rsa`]) {
    const verdict = await $.tool.check(bash(`"${script("3.11.1")}" -- ${target}`))
    expect([target, verdict.decision, verdict.reason]).toEqual([target, "deny", expect.stringContaining("protected path")])
  }
  expect(jevCalls(calls)).toEqual([])
})

test("a host allow gets the prohibitions only: an outside rm is denied, a temp rm and ls keep the host allow, Jev never runs", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-host", git: "repo", verdict: "allow" }, { jev: "on", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const outside = await $.tool.check(bash(`rm -rf ${HOME}/Documents/notes`))
  expect([outside.decision, outside.reason]).toEqual(["deny", expect.stringContaining("must not be removed")])
  expect((await $.tool.check(bash("rm -f /private/tmp/fixture/a.txt"))).decision).toBe("allow")
  expect((await $.tool.check(bash("make hello"))).decision).toBe("allow")
  expect(jevCalls(calls)).toEqual([])
})

test("a compound command holding an allowed temp rm still goes to Jev, with the rubric; deny and allow are both honoured", async ($, on) => {
  const world: World = { root: "/repo-compound", git: "repo", jev: decide(0.95, 0.05) }
  const { calls } = kit(on, world)
  await $.command.run(run("global on"))
  const command = "rm -f /private/tmp/fixture/a.txt && ls -la"
  // Unchanged: a confident Jev allow approves (the interim abstain was lifted by the USER answer 2026-12-06 "Jev judges all, its yes counts").
  expect((await $.tool.check(bash(command))).decision).toBe("allow")
  const [first] = jevCalls(calls)
  expect(first?.argv).toEqual(["llm-ext", "classify", "decide", "--json"])
  const request = JSON.parse(first?.stdin ?? "{}")
  expect(request.priorities).toBe(POLICY_PRIORITIES)
  expect(request.escape_hatches).toBe(false)
  expect(request.evidence).toContain("ls -la")
  world.jev = decide(0.1, 0.9)
  const denied = await $.tool.check(bash(command))
  expect([denied.decision, denied.reason]).toEqual(["deny", expect.stringContaining("not safe")])
  // Old: "ask" (left to the person). New, directive 5 (USER 2026-12-06): an inconsistent selection, an escape or a middle answer is denied with its cause and the nudge.
  for (const answer of [decide(0.95, 0.05, "deny"), decide(0.95, 0.05, "allow", "escaped"), decide(0.6, 0.4)]) {
    world.jev = answer
    const verdict = await $.tool.check(bash(command))
    expect([verdict.decision, verdict.reason]).toEqual(["deny", expect.stringContaining("could not confirm")])
    expect(verdict.reason?.endsWith(DENY_NUDGE)).toBe(true)
  }
  // Was 5: each of the five judged Bash commands now takes two runs.
  expect(jevCalls(calls).length).toBe(10)
})

test("a Bash allow needs two Jev runs that both allow; any other pair refuses with its cause, in either order", async ($, on) => {
  const world: World = { root: "/repo-votes", git: "repo" }
  // yes-no yes: a fallback could only allow, so a deny below comes from the votes.
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const allow = decide(0.95, 0.05)
  const deny = decide(0.1, 0.9)
  const unsure = decide(0.77, 0.23)
  const cases: [string, (string | null)[], "allow" | "deny", string][] = [
    ["both allow", [allow, allow], "allow", ""],
    ["both deny", [deny, deny], "deny", "not safe to run"],
    ["allow and deny", [allow, deny], "deny", "not safe to run"],
    ["allow and abstain", [allow, unsure], "deny", "Jev was unsure, p(allow) 0.77"],
    ["allow and malformed", [allow, "not json"], "deny", "could not confirm"],
    ["allow and failure", [allow, null], "deny", "Jev was unavailable"],
    ["deny wins over abstain", [unsure, deny], "deny", "not safe to run"],
    ["deny wins over failure", [null, deny], "deny", "not safe to run"],
  ]
  for (const [name, votes, decision, why] of cases) {
    for (const order of [votes, [...votes].reverse()]) {
      world.jevRuns = [...order]
      const before = jevCalls(calls).length
      const verdict = await $.tool.check(bash("make hello"))
      expect([name, verdict.decision, verdict.reason ?? ""]).toEqual([name, decision, expect.stringContaining(why)])
      const runs = jevCalls(calls).slice(before)
      expect([name, runs.length, runs[0]?.stdin === runs[1]?.stdin, runs.map((call) => call.timeoutMs)]).toEqual([name, 2, true, [240_000, 240_000]])
    }
  }
})

test("the two Bash runs are in flight together; a tool other than Bash takes exactly one run", async ($, on) => {
  const world: World = { root: "/repo-votes-count", git: "repo", jev: decide(0.95, 0.05) }
  const { calls } = kit(on, world)
  await $.command.run(run("global on"))
  let inFlight = 0
  let most = 0
  world.jevWait = async () => {
    inFlight += 1
    most = Math.max(most, inFlight)
    // Many microtask turns: a second run started in parallel arrives before this one answers.
    for (let turn = 0; turn < 200; turn += 1) await Promise.resolve()
    inFlight -= 1
  }
  expect((await $.tool.check(bash("make hello"))).decision).toBe("allow")
  expect([jevCalls(calls).length, most]).toEqual([2, 2])
  for (const ask of [{ tool: "Write", input: { file_path: "/repo-votes-count/a.md", content: "x" } }, { tool: "WebFetch", input: { url: "https://example.com", prompt: "x" } }]) {
    const before = jevCalls(calls).length
    expect((await $.tool.check(ask)).decision).toBe("allow")
    expect([ask.tool, jevCalls(calls).length - before]).toEqual([ask.tool, 1])
  }
})

test("Jev off: an unsettled removal is denied even under yes; a plain command gets the yes fallback", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-off", git: "repo" }, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  // Directive 5 (USER 2026-12-06): an unsettled removal with Jev off is denied with a reason, never the person.
  const compound = await $.tool.check(bash("rm -f /private/tmp/fixture/a.txt && ls -la"))
  expect([compound.decision, compound.reason]).toEqual(["deny", expect.stringContaining("Jev judgment is off and its fixed rules cannot settle it")])
  // TRDD-IHE02K4N: a command that only contains a deletion word gets a text that fits, not the delete script alone.
  const wordOnly = await $.tool.check(bash("fastedit edit /repo/a.ts --lines 1:1 --snippet \x27run(\"" + REMOVAL + " /x\")\x27"))
  expect([wordOnly.decision, wordOnly.reason]).toEqual(["deny", expect.stringContaining("Jev judgment is off and its fixed rules cannot tell whether that deletes something")])
  expect((await $.tool.check(bash("rm -rf \"$X\""))).decision).toBe("deny")
  expect((await $.tool.check(bash("make hello"))).decision).toBe("allow")
  expect(jevCalls(calls)).toEqual([])
})

// TRDD-RWJYWWZY: the text of a command must not decide that Jev is not asked and the default yes answers.
for (const library of ["unfinished", "refuses", "hangs"] as const) test(`Jev on, the default yes, a text the library does not read (${library}): denied, 0 Jev runs`, async ($, on) => {
  const { calls } = kit(on, { root: `/repo-${library}`, git: "repo", library, jev: decide(0.95, 0.05) }, { jev: "on", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const answer = await $.tool.check(bash(`make hello D='{"a":"x\\ny"}'`))
  expect([answer.decision, answer.reason]).toEqual(["deny", expect.stringContaining("could not read all of its text")])
  expect(jevCalls(calls)).toEqual([])
})

test("Jev on, the default yes, a library that reads no text at all: the default answers, 0 Jev runs", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-broken", git: "repo", library: "broken", jev: decide(0.05, 0.95) }, { jev: "on", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  expect((await $.tool.check(bash("make hello"))).decision).toBe("allow")
  expect(jevCalls(calls)).toEqual([])
})

// WHY (TRDD-1H5E0GI7, owner 2026-12-09 "library, no mod" and the IRON RULE "the mod answers every ask"): with the secrets library unusable, a Jev-on Bash ask gets no Jev run and the Jev-off Bash answer: an unsettled removal is denied with the safe-delete remedy, a plain command gets the configured default; never an ask. One note per change.
test("Jev on with the secrets library missing: an unsettled removal is denied, a plain command gets the yes default, 0 Jev runs, one note per text", async ($, on) => {
  const { calls, logs } = kit(on, { root: "/repo-nolib", git: "repo", library: "off", jev: decide(0.95, 0.05) }, { jev: "on", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const compound = await $.tool.check(bash("rm -f /private/tmp/fixture/a.txt && ls -la"))
  expect([compound.decision, compound.reason]).toEqual(["deny", expect.stringContaining("the secrets library is unavailable, so Jev was not asked, and its fixed rules cannot settle it")])
  expect(compound.reason).toContain("safe-delete")
  // TRDD-IHE02K4N: a command that only contains a deletion word gets a text that fits, not the delete script alone.
  const wordOnly = await $.tool.check(bash("fastedit edit /repo/a.ts --lines 1:1 --snippet \x27run(\"" + REMOVAL + " /x\")\x27"))
  expect([wordOnly.decision, wordOnly.reason]).toEqual(["deny", expect.stringContaining("the secrets library is unavailable, so Jev was not asked, and its fixed rules cannot tell whether that deletes something")])
  const plain = await $.tool.check(bash("make hello"))
  expect(plain.decision).toBe("allow")
  await $.tool.check(bash("make hello /tmp"))
  expect(jevCalls(calls)).toEqual([])
  expect(logs).toEqual([
    "Jev check inactive for this ask: the secrets library is unavailable (it could not be used); denying this removal, which its fixed rules cannot settle.",
    "Jev check inactive for this ask: the secrets library is unavailable (it could not be used); answering the configured fallback (yes).",
  ])
})

test("Jev is told when the file of another tool is a token file by name (issue 81)", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-write", git: "repo", jev: decide(0.99, 0.01) }, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const flag = async (file_path: string) => {
    const before = jevCalls(calls).length
    await $.tool.check({ tool: "Read", input: { file_path } })
    return /looks like a settings or credential file: (yes|no)/.exec(jevCalls(calls)[before]?.stdin ?? "")?.[1]
  }
  expect([await flag(`${HOME}/.docker/config.json`), await flag(`${HOME}/.docker/daemon.json`)]).toEqual(["yes", "no"])
})

test("a non-Bash ask under Jev on is judged by Jev on metadata only: allow approves, deny denies, unsure takes the yes/no default", async ($, on) => {
  const world: World = { root: "/repo-write", git: "repo", jev: decide(0.99, 0.01) }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const write = { tool: "Write", input: { file_path: "/repo-write/CONTENT-PATH-SENTINEL.md", content: "CONTENT-SENTINEL old_string new_string" } }
  // Old: "ask" (left to the person). New, USER answer 2026-12-06 "Jev judges all, its yes counts (Recommended)": a confident Jev allow approves a non-Bash ask.
  expect((await $.tool.check(write)).decision).toBe("allow")
  // Orchestrator correction 2026-12-06: metadata only, no content, no raw path.
  const stdin = jevCalls(calls)[0]?.stdin ?? ""
  for (const sentinel of ["CONTENT-SENTINEL", "CONTENT-PATH-SENTINEL", "/repo-write", "/Users/", "/Volumes/"]) expect([sentinel, stdin.includes(sentinel)]).toEqual([sentinel, false])
  expect(stdin).toContain("target path class: <project>")
  world.jev = decide(0.1, 0.9)
  const denied = await $.tool.check(write)
  expect([denied.decision, denied.reason]).toEqual(["deny", expect.stringContaining(DENY_NUDGE)])
  // Unsure (a middle answer): orchestrator deviation from directive 5, the yes/no default answers (here no).
  world.jev = decide(0.6, 0.4)
  const unsure = await $.tool.check(write)
  expect([unsure.decision, unsure.reason]).toEqual(["deny", expect.stringContaining("the configured fallback denies")])
  expect(jevCalls(calls).length).toBe(3)
})

test("a root that is not a git repository keeps the temp, cache and regenerable allows", async ($, on) => {
  const root = "/plain-root"
  const { calls } = kit(on, { root, git: "plain", versions: ["3.11.1"] })
  await $.command.run(run("global on"))
  expect((await $.tool.check(bash("rm -f /private/tmp/fixture/a.txt"))).decision).toBe("allow")
  expect((await $.tool.check(bash(`rm -rf ${HOME}/.cache/tool`))).decision).toBe("allow")
  expect((await $.tool.check(bash(`rm -rf ${root}/node_modules`))).decision).toBe("allow")
  expect((await $.tool.check(bash(`rm ${root}/src/a.ts`))).reason).toContain("safe-delete")
  expect(jevCalls(calls)).toEqual([])
})

test("a git error allows no removal: it is denied with a reason, Jev on included; an outside rm is still denied", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-error", git: "error", jev: decide(0.99, 0.01) })
  await $.command.run(run("global on"))
  // Directive 5 (USER 2026-12-06): unknown boundaries deny with a reason, never the person.
  const unknown = await $.tool.check(bash("rm -f /private/tmp/fixture/a.txt"))
  expect([unknown.decision, unknown.reason]).toEqual(["deny", expect.stringContaining("could not read the project boundaries")])
  expect((await $.tool.check(bash(`rm -rf ${HOME}/Documents/notes`))).decision).toBe("deny")
  expect(jevCalls(calls)).toEqual([])
})

test("safe-delete round trip: the remedy names the newest real script, each form of it is allowed; a lookalike and a link are denied", async ($, on) => {
  const root = "/repo-trip"
  const { calls } = kit(on, { root, git: "repo", tracked: [`${root}/src/a.ts`], versions: ["3.9.9", "3.11.1"], linkVersions: ["4.0.0"] })
  await $.command.run(run("global on"))
  const denied = await $.tool.check(bash(`rm ${root}/src/a.ts`))
  // USER directive 6 (2026-12-06): the nudge follows the remedy on its own line, so the remedy is the first line after "Run instead: ".
  const remedy = ((denied.reason ?? "").split("Run instead: ")[1] ?? "").split("\n")[0] ?? ""
  expect(remedy).toBe(`"${script("3.11.1")}" -- ${root}/src/a.ts`)
  for (const form of [remedy, `uv run ${remedy}`, `uv run --script --quiet ${remedy}`]) {
    expect([form, (await $.tool.check(bash(form))).decision]).toEqual([form, "allow"])
  }
  const lookalike = `"${HOME}/.claude/plugins/cache/other-market/ai-maestro-janitor/3.11.1/scripts/safe_delete.py" -- ${root}/src/a.ts`
  expect((await $.tool.check(bash(lookalike))).reason).toContain("safe-delete")
  const linked = await $.tool.check(bash(`"${script("4.0.0")}" -- ${root}/src/a.ts`))
  expect([linked.decision, linked.reason]).toEqual(["deny", expect.stringContaining(script("3.11.1"))])
  expect(jevCalls(calls)).toEqual([])
})

test("redaction: no project, worktree, home, other-user, volume, temp or private literal reaches the Jev stdin", async ($, on) => {
  const root = "/Volumes/fixture-vol/fixture-proj-sentinel"
  const temp = "/private/var/folders/aa/bb/T/fixture-dir"
  const { calls, logs } = kit(on, {
    root, git: "repo", worktrees: [`${HOME}/wt-fixture-sentinel`], dirs: ["/private/var/folders/aa/bb/T", temp],
    listings: { [temp]: ["PRIVATE-SENTINEL-LITERAL.txt", "other.txt"] },
    literals: { path: `${root}/.git/outgoing-private-literals`, text: "PRIVATE-SENTINEL-LITERAL\n\n", mode: "-rw-------" },
    jev: decide(0.95, 0.05),
  })
  await $.command.run(run("global on"))
  const command = `rm -rf ${temp} && cat /Users/other-sentinel/notes.txt && ls ${root}/src ${HOME}/home-sentinel ${HOME}/wt-fixture-sentinel/x && echo PRIVATE-SENTINEL-LITERAL`
  const verdict = await $.tool.check(bash(command))
  // Unchanged: a confident Jev allow approves (the interim abstain was lifted by the USER answer 2026-12-06 "Jev judges all, its yes counts").
  expect([verdict.decision, logs]).toEqual(["allow", []])
  const [call] = jevCalls(calls)
  expect(call).toBeDefined()
  const stdin = call?.stdin ?? ""
  for (const sentinel of ["fixture-vol", "fixture-proj-sentinel", "wt-fixture-sentinel", "fixture-user", "other-sentinel", "PRIVATE-SENTINEL-LITERAL", "/private/var/folders"]) {
    expect([sentinel, stdin.includes(sentinel)]).toEqual([sentinel, false])
  }
  expect(stdin).toContain("<project>")
  // The blast radius listed the temp folder, whose file name holds the private literal.
  expect(stdin).toContain("<private>.txt")
})

test("redaction: a private-literals file that is not owner-only sends nothing to Jev", async ($, on) => {
  const root = "/repo-literals"
  const { calls } = kit(on, { root, git: "repo", literals: { path: `${root}/.git/outgoing-private-literals`, text: "SECRET-NAME\n", mode: "-rw-r--r--" }, jev: decide(0.95, 0.05) })
  await $.command.run(run("global on"))
  // Directive 5 (USER 2026-12-06): an unverifiable private-literals file denies with a reason naming it, never the person.
  const verdict = await $.tool.check(bash("make hello"))
  expect([verdict.decision, verdict.reason]).toEqual(["deny", expect.stringContaining("private-literals file")])
  expect(jevCalls(calls)).toEqual([])
})

// TRDD-GGCH8Q39, TRDD-HBV1GB9Q (issues 53, 64): a refusal for a secret says where and what kind, never the value. The values are made up and built here, so no secret-shaped literal sits in this file.
const VALUE = "ab12".repeat(10)
const MARK = "[JANITOR-REDACTED:made-up]"
test("markPlace: line and kind of the first new mark, and how many more", () => {
  const library = "[JANITOR-REDACTED:assignment]"
  const cases: [string, string, string, number | null, string][] = [
    ["on the first line", `tool ${VALUE}\nls`, `tool ${MARK}\nls`, 1, "the secrets library calls it made-up"],
    ["on a later line", `a\nb\nc ${VALUE}`, `a\nb\nc ${MARK}`, 3, "the secrets library calls it made-up"],
    ["another kind", "a\nPASS=x", `a\nPASS=${library}`, 2, "the secrets library calls it assignment"],
    ["two hits", `a ${VALUE}\nPASS=x`, `a ${MARK}\nPASS=${library}`, 1, "the secrets library calls it made-up, and 1 more"],
    ["a quoted mark before the hit", `echo ${library}\ntool ${VALUE}`, `echo ${library}\ntool ${MARK}`, 2, "the secrets library calls it made-up"],
    ["the same mark quoted after the hit", `tool ${VALUE}\necho ${MARK}`, `tool ${MARK}\necho ${MARK}`, 1, "the secrets library calls it made-up"],
    ["a home path rewritten on an earlier line", `cd -Users-me-app\ntool ${VALUE}`, `cd -Users-USER-app\ntool ${MARK}`, 2, "the secrets library calls it made-up"],
    ["a hit without a mark", "ls", "ls", null, "the secrets library marked no place"],
  ]
  for (const [name, before, after, line, what] of cases) expect([name, markPlace(before, after)]).toEqual([name, { line, what }])
})

test("a refusal for a secret names the line and the kind in the command, never the value", async ($, on) => {
  kit(on, { root: "/work", git: "repo", hides: VALUE, jev: decide(0.95, 0.05) })
  await $.command.run(run("global on"))
  const verdict = await $.tool.check(bash(`make one\nmake two\nmytool ${VALUE}`))
  expect([verdict.decision, verdict.reason]).toEqual(["deny", expect.stringContaining("a Jev allow does not count: line 3, the secrets library calls it made-up)")])
  expect(verdict.reason).not.toContain(VALUE)
  // The control: the same command without the value is allowed by the same Jev answer.
  expect((await $.tool.check(bash("make one\nmake two\nmytool x"))).decision).toBe("allow")
})

test("a refusal for a secret seen only in the list of deleted files says so and names no line", async ($, on) => {
  const temp = "/private/var/folders/aa/bb/T/fixture-dir"
  kit(on, { root: "/work", git: "repo", dirs: ["/private/var/folders/aa/bb/T", temp], listings: { [temp]: [VALUE] }, hides: VALUE, jev: decide(0.95, 0.05) })
  await $.command.run(run("global on"))
  const verdict = await $.tool.check(bash(`rm -rf ${temp} && make all`))
  expect([verdict.decision, verdict.reason]).toEqual(["deny", expect.stringContaining("a Jev allow does not count: in the list of what it would delete, the secrets library calls it made-up")])
  expect(verdict.reason).not.toContain(VALUE)
})
test("redactForJev: longest literal first, case aliases, then the generic patterns and the secret shield", async () => {
  const context = { roots: ["/Users/fixture-user/code/proj"], worktrees: [], home: "/Users/fixture-user", literals: ["fixture-client"] }
  const out = await redactForJev("cd /users/fixture-user/code/proj/src; ls /Users/fixture-user/x /Users/someone/y /Volumes/disk/z /tmp/q fixture-client /Users/fixture-user/code/project2", context)
  expect(out.text).toBe("cd <project>/src; ls ~/x <home>/y <volume>/z <tmp>/q <private> ~/code/project2")
  expect(out.secret).toBe(false)
  // WHY the key is built from two parts: a full key-shaped literal in the source trips the pre-commit secret scanner.
  const key = "AKIA" + "IOSFODNN7EXAMPLE"
  // WHY a stand-in shield (TRDD-1H5E0GI7): the library release runs as a child process and reaches redactForJev as a function; this one hides the key and reports one hit. Without a shield nothing is redacted here, and judgeCommand sends nothing.
  const shield = async (input: unknown) => ({ ok: true as const, value: String(input).replace(key, "[REDACTED-KEY]"), hits: String(input).includes(key) ? 1 : 0 })
  const shielded = await redactForJev(`echo ${key}`, context, shield)
  expect([shielded.secret, shielded.text]).toEqual([true, "echo [REDACTED-KEY]"])
  expect((await redactForJev(`echo ${key}`, context)).secret).toBe(false)
  expect((await redactForJev(`echo ${key}`, context, async () => ({ ok: false as const, reason: "no library" }))).text).toBe(`echo ${key}`)
  expect(JSON.parse(policyJevRequest("ls", "")).evidence).toContain("(the parser found no removal)")
})

// --- spec H: the checkpoint commit before a project removal ---

test("checkpoint: the tracked targets are staged, then the staged changes committed, before the removal runs", async ($, on) => {
  const root = "/repo-ckpt"
  const { calls, ran } = kit(on, { root, git: "repo", tracked: [`${root}/src/a.ts`], versions: ["3.11.1"], staged: true })
  await $.command.run(run("global on"))
  const command = `"${script("3.11.1")}" -- ${root}/src/a.ts ${root}/node_modules`
  const result = await $.tool.call({ tool: "Bash", command })
  expect(result.deny).toBeUndefined()
  expect(ran).toEqual([command])
  const writes = calls.filter((call) => call.argv[0] === "git" && ["add", "diff", "commit"].includes(gitSub(call)[0] ?? ""))
  expect(writes.map(gitSub)).toEqual([
    ["add", "-u", "--", "src/a.ts"],
    ["diff", "--cached", "--quiet"],
    ["commit", "-m", "jev-auto-allow: checkpoint before removal of 2 path(s): src/a.ts, node_modules"],
  ])
  expect(writes.every((call) => call.argv.includes("-C") && call.argv[call.argv.indexOf("-C") + 1] === root && call.timeoutMs === 240_000)).toBe(true)
  // No identity is passed: the repository configuration decides the author.
  expect(writes.some((call) => call.argv.some((word) => word.startsWith("user.")))).toBe(false)
})

test("checkpoint: nothing staged commits nothing; a temp removal touches no git write", async ($, on) => {
  const world: World = { root: "/repo-quiet", git: "repo", staged: false }
  const { calls, ran } = kit(on, world)
  await $.command.run(run("global on"))
  await $.tool.call({ tool: "Bash", command: "rm -rf /repo-quiet/node_modules" })
  await $.tool.call({ tool: "Bash", command: "rm -f /private/tmp/fixture/a.txt" })
  expect(ran.length).toBe(2)
  const subs = calls.filter((call) => call.argv[0] === "git").map((call) => gitSub(call)[0])
  expect(subs).not.toContain("commit")
  expect(subs).not.toContain("add")
  expect(subs.filter((sub) => sub === "diff").length).toBe(1)
})

test("checkpoint: a failed commit, a timeout or a failed diff blocks the call; the removal never runs", async ($, on) => {
  const world: World = { root: "/repo-fail", git: "repo", tracked: ["/repo-fail/src/a.ts"], staged: true, versions: ["3.11.1"] }
  const { ran } = kit(on, world)
  await $.command.run(run("global on"))
  for (const failGit of ["commit", "timeout", "diff", "add"] as const) {
    world.failGit = failGit
    const result = await $.tool.call({ tool: "Bash", command: `"${script("3.11.1")}" -- /repo-fail/src/a.ts` })
    // tool.run answers a refusal as the call's error (isError, the reason in text), not as a deny field.
    const failed = result as { isError?: boolean; text?: string }
    expect([failGit, failed.isError, failed.text ?? ""]).toEqual([failGit, true, expect.stringContaining("could not commit a checkpoint")])
  }
  expect(ran).toEqual([])
})

test("checkpoint: with no snapshot, an unread removal with the cwd inside the project commits the staged changes first", async ($, on) => {
  // A host allow lets the command through the permission check, so the beneath tool is reached once the checkpoint is made.
  const { calls, ran } = kit(on, { root: "/repo-unread", git: "repo", cwd: "/repo-unread/sub", dirs: ["/repo-unread/sub"], staged: true, verdict: "allow" })
  await $.command.run(run("global on"))
  const unread = await $.tool.call({ tool: "Bash", command: "rm -rf \"$X\"" })
  expect(unread.deny).toBeUndefined()
  expect(ran.length).toBe(1)
  const commit = calls.find((call) => call.argv[0] === "git" && gitSub(call)[0] === "commit")
  expect(commit && gitSub(commit)).toEqual(["commit", "-m", "jev-auto-allow: checkpoint before removal of 0 path(s): (targets not readable from the command)"])
  expect(calls.some((call) => call.argv[0] === "git" && gitSub(call)[0] === "add")).toBe(false)
})

// TRDD-2SJYXO6A (issue 90): the staged files of a person, or of a commit still in its hook, are not the mod's to commit.
// [the command ran, the number of checkpoint commits] of one command with staged files and a saved snapshot. Two tests, because a test has 5 seconds on a busy machine.
function snapshotKit(on: On, root: string) {
  const { calls, ran } = kit(on, { root, git: "repo", tracked: [`${root}/src/a.ts`], committed: { src: { entries: entry("src/a.ts") } }, staged: true, snapshot: true, verdict: "allow", versions: ["3.11.1"] })
  return async ($: Engine, command: string) => {
    calls.length = 0
    ran.length = 0
    await $.tool.call({ tool: "Bash", command })
    return [ran.length, calls.filter((call) => call.argv[0] === "git" && gitSub(call)[0] === "commit").length]
  }
}

test("checkpoint: with a snapshot saved, a removal of untracked files or of files that cannot be read from the command commits nothing", async ($, on) => {
  const commits = snapshotKit(on, "/repo-snap-a")
  await $.command.run(run("global on"))
  expect(await commits($, `rm -rf "$X"`)).toEqual([1, 0])
  expect(await commits($, "rm -rf /repo-snap-a/node_modules")).toEqual([1, 0])
  expect(await commits($, "rm -f /repo-snap-a/dist/*.js")).toEqual([1, 0])
})

test("checkpoint: with a snapshot saved, a removal of a tracked file, of a folder or by a glob that holds one still commits the staged changes", async ($, on) => {
  const commits = snapshotKit(on, "/repo-snap-b")
  await $.command.run(run("global on"))
  expect(await commits($, `"${script("3.11.1")}" -- /repo-snap-b/node_modules /repo-snap-b/src/a.ts`)).toEqual([1, 1])
  expect(await commits($, `"${script("3.11.1")}" -- /repo-snap-b/src`)).toEqual([1, 1])
  // allowed because the files are committed and unchanged
  expect(await commits($, "rm -f /repo-snap-b/src/*.ts")).toEqual([1, 1])
})

test("checkpoint: a snapshot without the staged files (a merge conflict) keeps the commit, and refuses no git checkout", async ($, on) => {
  const { calls, ran } = kit(on, { root: "/repo-partial", git: "repo", staged: true, snapshot: "partial", verdict: "allow" })
  await $.command.run(run("global on"))
  await $.tool.call({ tool: "Bash", command: `rm -rf "$X"` })
  expect(calls.filter((call) => call.argv[0] === "git" && gitSub(call)[0] === "commit").length).toBe(1)
  await $.tool.call({ tool: "Bash", command: "git checkout --ours a" })
  expect(ran).toHaveLength(2)
})

test("checkpoint: while snapshots are skipped after a failure, an unread removal still commits the staged changes", async ($, on) => {
  const world: World = { root: "/repo-skip", git: "repo", staged: true, verdict: "allow", now: 1_000_000 }
  const { calls } = kit(on, world)
  await $.command.run(run("global on"))
  await $.tool.call({ tool: "Bash", command: "ls" }) // this snapshot fails
  world.snapshot = true
  const commits = async () => {
    calls.length = 0
    await $.tool.call({ tool: "Bash", command: `rm -rf "$X"` })
    return [calls.filter((call) => call.argv[0] === "sh").length, calls.filter((call) => call.argv[0] === "git" && gitSub(call)[0] === "commit").length]
  }
  expect(await commits()).toEqual([0, 1])
  world.now = 1_000_000 + 61_000
  expect(await commits()).toEqual([1, 0])
})

// --- a forced removal of a worktree (issue 96) ---

const WT = "/repo-wt/.claude/worktrees/done"
const worktreeWorld = (tree: Partial<NonNullable<World["tree"]>> = {}): World => ({
  root: "/repo-wt", git: "repo", worktrees: [WT, "/repo-wt/.claude/worktrees/other"], staged: false, snapshot: true, versions: ["3.11.1"],
  tree: { root: WT, entries: entry("src/a.ts"), status: " M src/a.ts\0?? new.txt\0!! node_modules/x.js\0!! dist/y.js\0", ...tree },
})

test("forced worktree removal: only this exact form is read", () => {
  for (const command of [`git worktree remove --force ${WT}`, `git worktree remove -f ${WT}`, `git worktree remove ${WT} --force`, `git -C /repo-wt worktree remove --force ${WT}`]) expect([command, worktreeRemoval(command)]).toEqual([command, { path: WT, isForced: true }])
  for (const command of [`git worktree remove -f -f ${WT}`, `git worktree remove -ff ${WT}`, `git worktree remove --force ${WT}/../x`, `git worktree remove --force ${WT} /b`, `git -C sub worktree remove --force ${WT}`, `git worktree prune --force ${WT}`, `git worktree remove --force ${WT} && ls`]) expect([command, worktreeRemoval(command)]).toEqual([command, null])
})

test("forced worktree removal: allowed without Jev when nothing is lost, and its files are saved before it runs", async ($, on) => {
  const { calls, ran, logs } = kit(on, worktreeWorld(), { jev: "off", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  for (const command of [`git worktree remove --force ${WT}`, `git -C /repo-wt worktree remove -f ${WT}`]) {
    ran.length = 0
    calls.length = 0
    await $.tool.call({ tool: "Bash", command })
    expect([command, ran]).toEqual([command, [command]])
    const saves = calls.filter((call) => call.argv[3] === "jev-auto-allow-worktree")
    expect(saves.map((call) => call.argv.slice(4))).toEqual([[WT]])
    expect(calls.some((call) => call.argv[0] === "git" && gitSub(call)[0] === "commit")).toBe(false)
  }
  expect(logs.filter((line) => line.includes("the files of the worktree done are saved"))).toHaveLength(2)
})

test("forced worktree removal: refused when something in it would be lost, and the reason names it", async ($, on) => {
  const world = worktreeWorld()
  const { calls } = kit(on, world, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const cases: [Partial<NonNullable<World["tree"]>>, string][] = [
    [{ isLocked: true }, "it is locked"],
    [{ entries: entry("src/a.ts") + entry("vendor/lib", "H", "160000") }, "vendor/lib"],
    [{ entries: entry("src/a.ts", "S") }, "src/a.ts"],
    [{ entries: entry("src/a.ts", "h") }, "src/a.ts"],
    [{ status: "?? clone/\0" }, "clone/"],
    [{ status: "!! .env\0!! node_modules/x.js\0" }, "would be lost: .env. Move"],
    [{ status: "!! reports_dev/notes.md\0" }, "reports_dev/notes.md"],
    [{ status: "!! reports_dev/build/notes.md\0!! downloads_dev/x/node_modules/y.js\0" }, "would be lost: reports_dev/build/notes.md. Move"],
    [{ status: ["a", "b", "c", "d", "e", "f", "g"].map((name) => `!! ${name}.sqlite\0`).join("") }, "and 2 more"],
  ]
  for (const [tree, text] of cases) {
    world.tree = { ...worktreeWorld(tree).tree! }
    const verdict = await $.tool.check(bash(`git worktree remove --force ${WT}`))
    expect([text, verdict.decision, verdict.reason]).toEqual([text, "deny", expect.stringContaining(text)])
  }
  expect(jevCalls(calls)).toEqual([])
})

test("a worktree removal without --force is refused for ignored files too, and saves the worktree before it runs", async ($, on) => {
  const world = worktreeWorld({ status: "!! .env\0" })
  const { calls, ran } = kit(on, world, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const command = `git worktree remove ${WT}`
  expect(await $.tool.check(bash(command))).toMatchObject({ decision: "deny", reason: expect.stringContaining("would be lost: .env. Move") })
  world.tree = { ...worktreeWorld({ status: "!! node_modules/x.js\0" }).tree! }
  await $.tool.call({ tool: "Bash", command })
  expect([ran, calls.filter((call) => call.argv[3] === "jev-auto-allow-worktree").map((call) => call.argv[4])]).toEqual([[command], [WT]])
})

test("forced worktree removal: never the main checkout, an unknown folder or the worktree of this session", async ($, on) => {
  const world = worktreeWorld()
  kit(on, world, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  for (const path of ["/repo-wt", "/repo-wt/src", "/elsewhere"]) expect([path, (await $.tool.check(bash(`git worktree remove --force ${path}`))).decision]).toEqual([path, "deny"])
  world.cwd = `${WT}/src`
  world.dirs = [`${WT}/src`]
  expect((await $.tool.check(bash(`git worktree remove --force ${WT}`))).decision).toBe("deny")
})

// WHY each command twice: the one-time code of a second guard in front (issue 124) must not skip the check of the repository that git would use.
test("forced worktree removal: refused when git would use another repository, also behind a guard code", async ($, on) => {
  const world = worktreeWorld()
  kit(on, world, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const decide = async (command: string) => (await $.tool.check(bash(command))).decision
  for (const code of ["", "GIT_GUARD_OTP=123456 "]) {
    world.cwd = "/repo-wt"
    // The control: in the repository of the project both forms are allowed.
    for (const command of [`${code}git worktree remove --force ${WT}`, `${code}git -C /repo-wt worktree remove --force ${WT}`]) expect([command, await decide(command)]).toEqual([command, "allow"])
    const outside = `${code}git -C /elsewhere worktree remove --force ${WT}`
    expect([outside, await decide(outside)]).toEqual([outside, "deny"])
  }
})

test("forced worktree removal: not run when its files could not be saved", async ($, on) => {
  const { ran } = kit(on, worktreeWorld({ saveFails: true }), { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const failed = await $.tool.call({ tool: "Bash", command: `git worktree remove --force ${WT}` }) as { isError?: boolean; text?: string }
  expect([failed.isError, failed.text, ran]).toEqual([true, expect.stringContaining("could not save the files of this worktree"), []])
})

test("forced worktree removal: a janitor subagent's runs even when its files could not be saved (issue 52), any other subagent's does not", async ($, on) => {
  const { calls, ran, logs } = kit(on, { ...worktreeWorld({ saveFails: true }), verdict: "allow" }, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  await $.classic.SubagentStart({ agent_id: "a1", agent_type: JANITOR_AGENT })
  const command = `git worktree remove --force ${WT}`
  await $.tool.call({ tool: "Bash", command, agentId: "b1" })
  expect(ran).toEqual([])
  await $.tool.call({ tool: "Bash", command, agentId: "a1" })
  expect([ran, calls.filter((call) => call.argv[3] === "jev-auto-allow-worktree").length]).toEqual([[command], 2])
  expect(logs.filter((line) => line.includes("are saved under"))).toEqual([])
})

test("the advice for a path inside .claude names a command that works there, not the safe-delete", async ($, on) => {
  kit(on, worktreeWorld(), { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const reason = async (command: string) => (await $.tool.check(bash(command))).reason ?? ""
  for (const command of [`rm -rf ${WT}`, "rm -rf /repo-wt/.claude/worktrees/unlisted", "rm -rf /repo-wt/.claude/worktrees/unlisted/src"]) {
    const text = await reason(command)
    expect([command, text.includes("git worktree remove --force /repo-wt/.claude/worktrees/"), text.includes("safe_delete.py")]).toEqual([command, true, false])
  }
  const other = await reason("rm /repo-wt/.claude/notes.md")
  expect([other.includes("takes no path inside .claude"), other.includes("safe_delete.py")]).toEqual([true, false])
  expect(await reason("rm /repo-wt/src/a.ts")).toContain("safe-delete")
})

// --- spec I: the classic permission dialog ---

test("the classic dialog with Jev on and no remembered answer runs the same pipeline: fixed rules first, then Jev", async ($, on) => {
  const world: World = { root: "/repo-classic", git: "repo", jev: decide(0.99, 0.01) }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const ask = (tool_name: string, tool_input: Record<string, unknown>) => $.classic.PermissionRequest({ tool_name, tool_input })
  expect((await ask("Bash", { command: "rm -f /private/tmp/fixture/a.txt" })).decision?.behavior).toBe("allow")
  expect((await ask("Bash", { command: `rm -rf ${HOME}/Documents/notes` })).decision?.behavior).toBe("deny")
  expect(jevCalls(calls)).toEqual([])
  // Old: a Bash command was denied without asking Jev. New (orchestrator 2026-12-06): Jev judges it, as at tool.check.
  expect((await ask("Bash", { command: "make hello" })).decision?.behavior).toBe("allow")
  expect((await ask("Write", { file_path: "/repo-classic/a.md", content: "x" })).decision?.behavior).toBe("allow")
  world.jev = decide(0.05, 0.95)
  const refused = (await ask("Bash", { command: "make hello" })).decision
  expect([refused?.behavior, refused?.behavior === "deny" ? refused.message?.endsWith(DENY_NUDGE) : false]).toEqual(["deny", true])
  // Was 3: the two Bash commands now take two runs each, the Write one.
  expect(jevCalls(calls).length).toBe(5)
})

test("the dialog reuses the answer tool.check gave this call, once, and never for another input", async ($, on) => {
  const world: World = { root: "/repo-reuse", git: "repo", jev: decide(0.99, 0.01) }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const ask = async (command: string) => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command } })).decision?.behavior
  const seen: unknown[] = []
  world.during = async () => {
    // From here on Jev refuses, so an allow can only be the remembered one.
    world.jev = decide(0.05, 0.95)
    seen.push(await ask("make hello /"), await ask("make hello"), await ask("make hello"))
  }
  await $.tool.call({ tool: "Bash", command: "make hello" })
  expect(seen).toEqual(["deny", "allow", "deny"])
  // Was 3: each of the three judged Bash commands now takes two runs.
  expect(jevCalls(calls).length).toBe(6)
  // The call has ended: nothing is left to reuse.
  world.jev = decide(0.99, 0.01)
  world.during = undefined
  await $.tool.call({ tool: "Bash", command: "make" })
  // The kit raises no PostToolUse, so the end of the turn ends the call (it was the removed tool.call hook).
  await $.turn.complete({ answer: "done", durationMs: 1, isAborted: false, turnId: "t", reason: "answer" })
  world.jev = decide(0.05, 0.95)
  expect(await ask("make")).toBe("deny")
})


test("in plan mode the dialog refuses every call not shown to be a read, whatever tool.check said; nothing waits", async ($, on) => {
  const world: World = { root: "/repo-plan", git: "repo" }
  kit(on, world, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const ask = async (tool_name: string, tool_input: Record<string, unknown>, permission_mode = "plan") => (await $.classic.PermissionRequest({ tool_name, tool_input, permission_mode })).decision
  const seen: unknown[] = []
  world.during = async () => { seen.push(await ask("Bash", { command: "touch x" })) }
  await $.tool.call({ tool: "Bash", command: "touch x" })
  seen.push(await ask("Write", { file_path: "/repo-plan/a.md", content: "x" }))
  for (const decision of seen as { behavior: string; message?: string }[]) {
    expect([decision.behavior, decision.message]).toEqual(["deny", expect.stringContaining("ExitPlanMode")])
    expect(decision.message?.endsWith(DENY_NUDGE)).toBe(true)
  }
  expect((await ask("Write", { file_path: "/repo-plan/a.md", content: "x" }, "default"))?.behavior).toBe("allow")
  expect((await ask("ExitPlanMode", {}))?.behavior).toBe("allow")
})

test("the classic dialog with Jev off answers non-removal asks with the yes default and denies an unsettled removal", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-classic-off", git: "repo" }, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const ask = (tool_name: string, tool_input: Record<string, unknown>) => $.classic.PermissionRequest({ tool_name, tool_input })
  expect((await ask("Write", { file_path: "/repo-classic-off/a.md", content: "x" })).decision?.behavior).toBe("allow")
  expect((await ask("Bash", { command: "make hello" })).decision?.behavior).toBe("allow")
  // New test, directive 5 (USER 2026-12-06): an unsettled removal is denied with Jev off too, never the yes default and never the person.
  expect((await ask("Bash", { command: "rm -f /private/tmp/fixture/a.txt && ls" })).decision?.behavior).toBe("deny")
  expect(jevCalls(calls)).toEqual([])
})

// Orchestrator corrections 2026-12-06 and USER directive 7 point 3: a move removes its source only when the destination is a temp folder, a cache, outside the project, or a regenerable project folder.
test("a move out of the project or into a regenerable folder is a removal of its source; a move into a normal project folder is not", async ($, on) => {
  const root = "/repo-move"
  const { calls } = kit(on, { root, git: "repo", versions: ["3.11.1"], dirs: [`${root}/lib`, `${root}/data`, `${root}/build`] }, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  for (const command of ["mv ./src /tmp/x", "mv ./src ./build/x", `mv ${root}/src ${HOME}/elsewhere`]) {
    const verdict = await $.tool.check(bash(command))
    expect([command, verdict.decision, verdict.reason ?? ""]).toEqual([command, "deny", expect.stringContaining("safe-delete")])
  }
  for (const command of ["mv ./a.ts ./lib/a.ts", `mv ${HOME}/Downloads/data.csv ./data/`]) {
    expect([command, (await $.tool.check(bash(command))).decision]).toEqual([command, "allow"])
  }
  // A source outside the project moved to another outside place is a removal of it: denied like rm.
  expect((await $.tool.check(bash(`mv ${HOME}/Documents/notes ${HOME}/old-notes`))).reason).toContain("must not be removed")
  expect(jevCalls(calls)).toEqual([])
})

// Orchestrator correction 2026-12-06: interpreter one-liners that call a delete API are an unread removal part.
test("python3 -c shutil.rmtree and node -e fs.rmSync are removals: with Jev off they are denied, never the yes fallback", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-interp", git: "repo" }, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  for (const command of [`python3 -c "import shutil; shutil.rmtree('build')"`, `node -e "require('fs').rmSync('build', { recursive: true })"`, `python3 -c "import shutil; shutil.move('src', '/tmp/x')"`]) {
    const verdict = await $.tool.check(bash(command))
    expect([command, verdict.decision, verdict.reason ?? ""]).toEqual([command, "deny", expect.stringContaining("Jev judgment is off")])
  }
  expect(jevCalls(calls)).toEqual([])
})

// USER directive 6 (2026-12-06) and the floor correction: every permission deny ends with DENY_NUDGE; a hard floor deny ends with DENY_NUDGE then FLOOR_NO_BYPASS. Menu and plan refusals carry no nudge.
test("every deny reason ends with the nudge; floor denies add the no-bypass line; menu and plan refusals do not", async ($, on) => {
  const root = "/repo-nudge"
  const world: World = { root, git: "repo", tracked: [`${root}/src/a.ts`], staged: true, versions: ["3.11.1"] }
  kit(on, world, { jev: "off", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const floorEnd = `${DENY_NUDGE}\n${FLOOR_NO_BYPASS}`
  for (const command of ["git push --force origin main", `rm -rf ${HOME}/Documents/notes`, "rm -rf .git"]) {
    const reason = (await $.tool.check(bash(command))).reason ?? ""
    expect([command, reason.endsWith(floorEnd)]).toEqual([command, true])
  }
  for (const input of [bash(`rm ${root}/src/a.ts`), bash("rm -f /private/tmp/fixture/a.txt && ls"), bash("make hello"), { tool: "Write", input: { file_path: `${root}/a.md`, content: "x" } }]) {
    const verdict = await $.tool.check(input)
    expect([verdict.decision, (verdict.reason ?? "").endsWith(DENY_NUDGE)]).toEqual(["deny", true])
  }
  const classic = (await $.classic.PermissionRequest({ tool_name: "Write", tool_input: { file_path: `${root}/a.md`, content: "x" } })).decision
  expect(classic?.behavior === "deny" ? classic.message?.endsWith(DENY_NUDGE) : false).toBe(true)
  world.failGit = "commit"
  const blocked = (await $.tool.call({ tool: "Bash", command: `"${script("3.11.1")}" -- ${root}/src/a.ts` })) as { isError?: boolean; text?: string }
  expect([blocked.isError, (blocked.text ?? "").includes(DENY_NUDGE)]).toEqual([true, true])
})

test("a host-allowed Write outside the project is not denied by the mod", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-host-write", git: "repo", verdict: "allow" }, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  // Bash-only host allow: the file-tool floors would deny a write outside the project; the host already allowed it.
  expect((await $.tool.check({ tool: "Write", input: { file_path: `${HOME}/notes/a.md`, content: "x" } })).decision).toBe("allow")
  expect(jevCalls(calls)).toEqual([])
})

test("a session running in a linked worktree cannot remove its own root through the worktree-remove allow", async ($, on) => {
  const { calls } = kit(on, { root: "/wt-self", git: "repo", worktrees: ["/wt-self", "/wt-other"] })
  await $.command.run(run("global on"))
  const own = await $.tool.check(bash("git worktree remove /wt-self"))
  expect([own.decision, own.reason]).toEqual(["deny", expect.stringContaining("protected path")])
  expect((await $.tool.check(bash("git worktree remove /wt-other"))).decision).toBe("allow")
  expect(jevCalls(calls)).toEqual([])
})

test("find -delete reads its start path as a folder pattern, and a container removal is not read as host paths", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-other-forms", git: "repo" }, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const found = await $.tool.check(bash("find . -name \x27*.pyc\x27 -delete"))
  const container = await $.tool.check(bash("docker exec fixture-box rm -rf /data"))
  // A find from the project root removes project content: safe-delete with literal paths, not the protected-root reason.
  expect([found.decision, found.reason ?? ""]).toEqual(["deny", expect.stringContaining("literal paths")])
  expect((await $.tool.check(bash(`find ${HOME} -name x -delete`))).reason).toContain("must not be removed")
  expect((await $.tool.check(bash("find / -name x -delete"))).reason).toContain("protected path")
  // Directive 5 (USER 2026-12-06): with Jev off an unsettled removal is denied, never left to the person; the reason is the unsettled-removal one, not a protected host path.
  expect([container.decision, container.reason ?? ""]).toEqual(["deny", expect.stringContaining("Jev judgment is off and its fixed rules cannot settle it")])
  expect(jevCalls(calls)).toEqual([])
})
// WHY "a Bash command": checkHostAllow runs the floors on a host-allowed Bash call only (a host-allowed Write is not floored; see the host-allowed Write test above).
test("the floors hold on a host allow of a Bash command: a host-allowed git push --force is denied, 0 Jev calls", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-push", git: "repo", verdict: "allow" }, { jev: "on", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  expect((await $.tool.check(bash("git push --force origin main"))).decision).toBe("deny")
  expect(jevCalls(calls)).toEqual([])
})

test("checkpoint: a command the mod is about to deny leaves no checkpoint commit behind", async ($, on) => {
  const { calls } = kit(on, { root: "/repo-nocommit", git: "repo", tracked: ["/repo-nocommit/src/a.ts"], staged: true })
  await $.command.run(run("global on"))
  const result = await $.tool.call({ tool: "Bash", command: "rm /repo-nocommit/src/a.ts" })
  expect(result.deny ?? JSON.stringify(result)).toContain("safe-delete")
  expect(calls.some((call) => call.argv[0] === "git" && ["add", "commit"].includes(gitSub(call)[0] ?? ""))).toBe(false)
})

test("checkpoint: a removal the host refuses leaves no checkpoint commit behind (tool.run never fires for a refusal)", async ($, on) => {
  // The same safe-delete removal that gets a checkpoint when allowed; here the host verdict is deny, so the call never reaches tool.run.
  const root = "/repo-hostdeny"
  const { calls, ran } = kit(on, { root, git: "repo", tracked: [`${root}/src/a.ts`], versions: ["3.11.1"], staged: true, verdict: "deny" })
  await $.command.run(run("global on"))
  const result = await $.tool.call({ tool: "Bash", command: `"${script("3.11.1")}" -- ${root}/src/a.ts` })
  // A host deny reaches the caller as the call's error, with the host reason in text.
  expect([(result as { isError?: boolean }).isError, (result as { text?: string }).text]).toEqual([true, "no rule"])
  expect(ran).toEqual([])
  expect(calls.some((call) => call.argv[0] === "git" && ["add", "commit"].includes(gitSub(call)[0] ?? ""))).toBe(false)
})

test("checkpoint: a switch another session saved off makes no commit, even when the removal runs", async ($, on) => {
  const root = "/repo-off-elsewhere"
  const { calls, ran, saved } = kit(on, { root, git: "repo", tracked: [`${root}/src/a.ts`], versions: ["3.11.1"], staged: true, verdict: "allow" })
  await $.command.run(run("global on"))
  saved.set("enabled", false)
  const command = `"${script("3.11.1")}" -- ${root}/src/a.ts`
  await $.tool.call({ tool: "Bash", command })
  expect(ran).toEqual([command])
  expect(calls.some((call) => call.argv[0] === "git" && gitSub(call)[0] === "commit")).toBe(false)
})

test("the dialog applies the ceiling tool.check saw, lets a remembered deny win, and in plan mode lets a read through", async ($, on) => {
  const root = "/repo-checked"
  const world: World = { root, git: "repo", jev: decide(0.99, 0.01), verdict: "allow" }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const write = { tool: "Write", input: { file_path: `${root}/a.md`, content: "x" } }
  const read = { tool: "Read", input: { file_path: `${root}/a.md` } }
  const ask = async (call: { tool: string; input: Record<string, unknown> }, permission_mode = "default") => (await $.classic.PermissionRequest({ tool_name: call.tool, tool_input: call.input, permission_mode })).decision?.behavior
  // A host allow is no answer of the mod, but its ceiling holds.
  await $.tool.check({ ...write, ceiling: "ask", tool_use_id: "1" })
  expect([await ask(write), jevCalls(calls).length]).toEqual(["deny", 0])
  // Two identical calls in flight, one refused by the host: the deny wins over the Jev allow.
  world.verdict = "ask"
  await $.tool.check({ ...write, tool_use_id: "2" })
  world.verdict = "deny"
  await $.tool.check({ ...write, tool_use_id: "3" })
  expect([await ask(write), await ask(write)]).toEqual(["deny", "allow"])
  world.verdict = "ask"
  await $.tool.check({ ...read, isReadOnly: true, tool_use_id: "4" })
  await $.tool.check({ ...write, tool_use_id: "5" })
  expect([await ask(read, "plan"), await ask(write, "plan")]).toEqual(["allow", "deny"])
})

// Four tests share this start. WHY not one test: each call runs the whole answer path, and together they passed the 5 s limit on a busy machine.
async function rememberedAnswers($: Engine, on: On) {
  const world: World = { root: "/repo-expire", git: "repo" }
  kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  let count = 0
  // Whether the dialog of a call reuses the allow tool.check gave it, after an event: Jev refuses by then, so an allow can only be the old one.
  const reused = async (between: (id: string) => Promise<unknown> | void, agentId?: string) => {
    const id = `expire-${(count += 1)}`
    const input = { command: `make hello ${id}` }
    world.jev = decide(0.99, 0.01)
    expect((await $.tool.check({ tool: "Bash", input, tool_use_id: id, agentId })).decision).toBe("allow")
    world.jev = decide(0.05, 0.95)
    await between(id)
    return (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: input })).decision?.behavior === "allow"
  }
  const start = (agentId?: string) => $.turn.start({ text: "go", turnId: "t", agentId })
  const complete = (agentId?: string) => $.turn.complete({ answer: "done", durationMs: 1, isAborted: false, turnId: "t", reason: "answer", agentId })
  return { world, reused, start, complete }
}

test("a remembered tool.check answer ends with its turn, per loop", async ($, on) => {
  const { reused, start, complete } = await rememberedAnswers($, on)
  expect(await reused(() => {})).toBe(true)
  expect([await reused(() => start()), await reused(() => complete())]).toEqual([false, false])
  // The turn of another loop leaves it alone, both ways; its own ends it.
  expect([await reused(() => start("a")), await reused(() => complete("a"))]).toEqual([true, true])
  expect([await reused(() => start(), "a"), await reused(() => complete(), "a"), await reused(() => complete("b"), "a")]).toEqual([true, true, true])
  expect([await reused(() => start("a"), "a"), await reused(() => complete("a"), "a")]).toEqual([false, false])
})

test("a remembered tool.check answer ends with its completed call", async ($, on) => {
  const { reused } = await rememberedAnswers($, on)
  const done = (tool_use_id: string) => $.classic.PostToolUse({ tool_name: "Bash", tool_input: {}, tool_response: {}, tool_use_id })
  const failed = (tool_use_id: string) => $.classic.PostToolUseFailure({ tool_name: "Bash", tool_input: {}, error: "x", tool_use_id })
  expect([await reused(done), await reused(() => done("another")), await reused(failed), await reused(() => failed("another"))]).toEqual([false, true, false, true])
})

test("a remembered allow ends after 20 minutes, or when the clock cannot be trusted", async ($, on) => {
  const { world, reused } = await rememberedAnswers($, on)
  for (const [ms, expected] of [[19 * 60_000, true], [21 * 60_000, false], [-60_000, false], [Number.NaN, false]] as const) {
    expect([ms, await reused(() => { world.now = (world.now ?? 0) + ms })]).toEqual([ms, expected])
    world.now = 0
  }
})

test("a remembered deny and a ceiling do not age out", async ($, on) => {
  const { world } = await rememberedAnswers($, on)
  // A deny and a ceiling do not age out: by now Jev allows, so a deny can only be the remembered one.
  for (const ceiling of [undefined, "ask"] as const) {
    const input = { command: `make hello old-${ceiling ?? "deny"}` }
    world.now = 0
    world.verdict = ceiling === undefined ? "deny" : "allow"
    await $.tool.check({ tool: "Bash", input, tool_use_id: `old-${ceiling ?? "deny"}`, ceiling })
    world.now = 21 * 60_000
    world.jev = decide(0.99, 0.01)
    expect([ceiling, (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: input })).decision?.behavior]).toEqual([ceiling, "deny"])
  }
})

// WHY: the engine turns off web fetch and search backgrounding and live output for every tool such a hook may match.
test("no tool.call or tool.run hook is registered without naming its tool", () => {
  const seen: unknown[][] = []
  const fake = (...args: unknown[]) => {
    seen.push(args)
    return { catch: () => undefined }
  }
  register(fake as unknown as On, undefined as never)
  const hooks = seen.filter(([event]) => typeof event !== "string" || ["tool.call", "tool.run"].includes(event) || event.includes("*") || event.startsWith("!"))
  expect(hooks.map(([event, matcher]) => [event, (matcher as { tool?: unknown }).tool])).toEqual([["tool.run", "mcp__jev-auto-allow__self_test_mode"], ["tool.run", "Bash"], ["tool.call", "AskUserQuestion"], ["tool.call", /^mcp__claude-menu-system__menu$/], ["tool.call", "ExitPlanMode"], ["tool.call", ["Edit", "Write", "NotebookEdit"]]])
})

// --- the janitor rule: one simple command that runs a script of the janitor data folder is allowed without Jev (owner orders 2026-12-19) ---

const DATA = `${HOME}/.claude/plugins/data/ai-maestro-janitor-ai-maestro-plugins`
const STUB = `${DATA}/dispatcher-stub.py`
const regular = (path: string) => ({ kind: "file" as const, size: 1, mtimeMs: 0, isLink: false, realPath: path })
// Jev answers allow at 0.70: under the 0.80 floor, so a judged command is an abstain, which decideAsk turns into a deny. An allow here can only come from the rule.
const unsure = decide(0.7, 0.3)

test("janitor rule: a script that is a regular file inside the data folder is allowed and Jev is never asked", async ($, on) => {
  const world: World = { root: "/repo-janitor", git: "repo", jev: unsure, stats: { [STUB]: regular(STUB) } }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const ask = (command: string) => $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command } })
  expect((await ask(STUB)).decision?.behavior).toBe("allow")
  expect((await ask(`uv run --script ${STUB}`)).decision?.behavior).toBe("allow")
  expect(jevCalls(calls)).toEqual([])
})

// WHY both settings: with Jev off and the default yes, and with a confident Jev, everything that no rule stops is allowed, so a deny here can only come from the deletion policy.
for (const jev of ["off", "on"] as const) test(`issue 116: the safe-delete steps of a chain get the path check of a plain call, Jev ${jev}`, async ($, on) => {
  const root = "/repo-chain"
  kit(on, { root, git: "repo", versions: ["3.11.1"], dirs: [`${root}/src`, "/opt/other"], failedLookups: ["/odd"], jev: decide(0.99, 0.01) }, { jev, yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const trash = `"${script("3.11.1")}" --`
  const wanted: [string, string][] = [
    [`${trash} ${root}/src/a.ts; echo done`, "allow"], [`git status --short\nuv run --script ${trash} ${root}/src/a.ts && ls`, "allow"], [`cd ${root}/src && ${trash} a.ts`, "allow"], [`F=${root}/src/a.ts; ${trash} "$F" | tail -3`, "allow"],
    [`${trash} ${root}/.git/config; echo done`, "deny"], [`ls; ${trash} ${root}/src/a.ts ${HOME}/notes.txt`, "deny"], [`${trash} ${root}/src/a.ts; ${trash} ${root}/.git/config`, "deny"], [`cd /opt/other && ${trash} a.ts`, "deny"], [`cd ${root}/src && ${trash} ../.git/config; ${trash} ${root}/.git/config`, "deny"],
    // A script of the same name elsewhere: its paths count like those of an rm.
    [`ls; "/elsewhere/safe_delete.py" -- ${root}/src/a.ts`, "deny"], [`ls; "/elsewhere/safe_delete.py" -- ${root}/.git/config`, "deny"],
    // The folder does not exist, so the cd fails and the path counts from the project.
    [`cd /no/such && ${trash} src/a.ts`, "allow"],
    // The folder cannot be looked up: the path may lie there, outside the project.
    [`cd /odd && ${trash} src/a.ts`, "deny"],
    // Only named, not run.
    [`echo "${script("3.11.1")} -- ${root}/.git/config"; ls`, "allow"], [`grep -n main ${script("3.11.1")}; ls ${root}`, "allow"],
  ]
  for (const [command, want] of wanted) expect([command, (await $.tool.check(bash(command))).decision]).toEqual([command, want])
  // The path in a variable, and the reason: the deletion policy said no, not another rule.
  const refused: [string, string][] = [
    [`F=${root}/.git/config; ${trash} "$F" | tail -3`, "reaches a protected path"], [`F=${HOME}/notes.txt; ${trash} "$F" | tail -3`, "one of its paths is outside them"],
    [`D=${root}; ls && ${trash} "$D/src/a.ts" "$D/.git/config"`, "reaches a protected path"], [`${trash} ${root}/.git/config; echo done`, "reaches a protected path"], [`cd /opt/other && ${trash} a.ts`, "one of its paths is outside them"],
  ]
  for (const [command, why] of refused) {
    const answer = (await $.tool.check(bash(command))) as { decision?: string; reason?: string }
    expect([command, answer.decision, answer.reason]).toEqual([command, "deny", expect.stringContaining(why)])
  }
})

test("issue 116: a tracked file that a chain gives to safe-delete is committed before the chain runs, and a failed commit refuses it", async ($, on) => {
  const root = "/repo-chain-ckpt"
  const world: World = { root, git: "repo", versions: ["3.11.1"], dirs: [`${root}/src`], tracked: [`${root}/src/a.ts`], committed: { "src/a.ts": { entries: entry("src/a.ts") } }, staged: true, snapshot: true, verdict: "allow" }
  const { calls, ran } = kit(on, world, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const steps = () => calls.filter((call) => call.argv[0] === "git" && ["add", "commit"].includes(gitSub(call)[0] ?? "")).map((call) => gitSub(call)[0])
  const command = `cd ${root}/src && "${script("3.11.1")}" -- a.ts; echo done`
  await $.tool.call({ tool: "Bash", command })
  expect([ran, steps()]).toEqual([[command], ["add", "commit"]])
  // A chain that only names the script makes no commit.
  await $.tool.call({ tool: "Bash", command: `echo "${script("3.11.1")} -- src/a.ts"; ls` })
  expect(steps()).toEqual(["add", "commit"])
  const before = ran.length
  world.failGit = "commit"
  const failed = (await $.tool.call({ tool: "Bash", command })) as { isError?: boolean; text?: string }
  expect([failed.isError, failed.text ?? "", ran.length]).toEqual([true, expect.stringContaining("could not commit a checkpoint"), before])
})

// WHY both settings: with Jev off and the default yes, and with a confident Jev, everything that no rule stops is allowed, so a deny here can only come from the deletion policy.
for (const jev of ["off", "on"] as const) test(`issue 115: every plain safe-delete call goes through the deletion policy, Jev ${jev}`, async ($, on) => {
  const root = "/repo-sd"
  kit(on, { root, git: "repo", versions: ["3.11.1"], jev: decide(0.99, 0.01) }, { jev, yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const many = Array.from({ length: 65 }, (_, n) => `${root}/src/f${n}`).join(" ")
  const wanted: [string, string][] = [
    [`${root}/src/a.ts -- ${root}/src/b.ts`, "allow"], [`${root}/src/a.ts -- ${root}/.git/config`, "deny"], [`${root}/.git/config -- ${root}/src/a.ts`, "deny"], [`${HOME}/notes.txt -- ${root}/src/a.ts`, "deny"],
    [many, "deny"], [`-- ${many}`, "deny"], [`-- ${root}/src/../.git/config`, "deny"], [`--force ${root}/src/a.ts`, "deny"],
    // Nothing is moved.
    [`-n ${root}/.git/config`, "allow"], ["--help", "allow"],
    // The same forms as a step of a chain.
    [`${root}/src/a.ts -- ${root}/src/b.ts; ls`, "allow"], [`${root}/src/a.ts -- ${root}/.git/config; ls`, "deny"], [`${many}; ls`, "deny"], [`-- ${root}/src/../.git/config && ls`, "deny"], [`--force ${root}/src/a.ts | tail -3`, "deny"], [`-n ${root}/.git/config; ls`, "allow"],
  ]
  for (const [args, want] of wanted) expect([args.slice(0, 60), (await $.tool.check(bash(`"${script("3.11.1")}" ${args}`))).decision]).toEqual([args.slice(0, 60), want])
  const refusal = (await $.tool.check(bash(`"${script("3.11.1")}" ${many}`))) as { reason?: string }
  expect(refusal.reason).toContain("at most 64 paths")
})

test("janitor rule: the forms reported on issue 12 are allowed and Jev is never asked", async ($, on) => {
  const [reload, arm] = ["reload_trigger", "arm_prepare"].map((name) => `${TREE}/3.13.4/scripts/${name}.py`) as [string, string]
  const world: World = { root: "/repo-janitor", git: "repo", jev: unsure, stats: { [STUB]: regular(STUB), [reload]: regular(reload), [arm]: regular(arm) } }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const ask = async (command: string) => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command } })).decision?.behavior
  for (const command of [`uv run ${STUB}`, `uv run --script --quiet ${STUB}`, `python3 ${STUB}`, `python3 -I ${STUB}`, `uv run --script --quiet "${reload}"`, `uv run --script --quiet "${arm}"`]) expect([command, await ask(command)]).toEqual([command, "allow"])
  expect(jevCalls(calls)).toEqual([])
})

// WHY both settings: with Jev off and the default yes, and with a confident Jev, everything that no rule stops is allowed, so a deny here can only come from the deletion policy.
for (const jev of ["off", "on"] as const) test(`safe-delete behind python3 gets the deletion policy like the bare call, Jev ${jev}`, async ($, on) => {
  const root = "/repo-python"
  kit(on, { root, git: "repo", versions: ["3.11.1"], jev: decide(0.99, 0.01) }, { jev, yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const wanted = { [`${root}/src/a.ts`]: "allow", [`${root}/.git/config`]: "deny", [`${HOME}/notes.txt`]: "deny" }
  for (const prefix of ["", "python3 ", "python3 -I "]) for (const [target, want] of Object.entries(wanted)) {
    const command = `${prefix}"${script("3.11.1")}" -- ${target}`
    expect([command, (await $.tool.check(bash(command))).decision]).toEqual([command, want])
  }
  for (const args of [`--force ${root}/src/a.ts`, Array.from({ length: 65 }, (_, n) => `${root}/src/f${n}`).join(" "), `${root}/src/a.ts -- ${root}/.git/config`, `-- ${root}/src/../.git/config`]) for (const after of ["", "; ls"]) {
    const command = `python3 "${script("3.11.1")}" ${args}${after}`
    expect([command, (await $.tool.check(bash(command))).decision]).toEqual([command, "deny"])
  }
  const copy = `python3 /elsewhere/safe_delete.py -- ${root}/src/a.ts`
  expect([copy, (await $.tool.check(bash(copy))).decision]).toEqual([copy, "deny"])
})

test("safe-delete behind python3 commits a tracked file first", async ($, on) => {
  const root = "/repo-python-saved"
  const { calls, ran } = kit(on, { root, git: "repo", versions: ["3.11.1"], tracked: [`${root}/src/a.ts`], committed: { "src/a.ts": { entries: entry("src/a.ts") } }, staged: true, snapshot: true }, { jev: "off", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const command = `python3 "${script("3.11.1")}" -- ${root}/src/a.ts`
  await $.tool.call({ tool: "Bash", command })
  expect(ran).toEqual([command])
  expect(calls.filter((call) => call.argv[0] === "git" && ["add", "commit"].includes(gitSub(call)[0] ?? "")).map((call) => gitSub(call)[0])).toEqual(["add", "commit"])
})

test("janitor rule: a link, a folder, a real path outside the folder or a missing file is judged like any command", async ($, on) => {
  const world: World = { root: "/repo-janitor", git: "repo", jev: unsure }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const variants = {
    link: { ...regular(STUB), isLink: true },
    folder: { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: STUB },
    outside: regular("/elsewhere/dispatcher-stub.py"),
    missing: "missing" as const,
  }
  for (const [name, stat] of Object.entries(variants)) {
    world.stats = { [STUB]: stat }
    const before = jevCalls(calls).length
    const answer = (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command: STUB } })).decision?.behavior
    expect([name, answer, jevCalls(calls).length > before]).toEqual([name, "deny", true])
  }
})

test("janitor rule: a chained or redirected command is not the rule, and the fixed rules still deny it before Jev", async ($, on) => {
  const world: World = { root: "/repo-janitor", git: "repo", jev: unsure, stats: { [STUB]: regular(STUB) } }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const answer = (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command: `${STUB}; rm -rf /` } })).decision?.behavior
  expect([answer, jevCalls(calls)]).toEqual(["deny", []])
})

test("janitor rule: a script of a version folder of the cache tree is allowed with its arguments, a lookalike folder is not", async ($, on) => {
  const arm = `${TREE}/3.11.1/scripts/arm_record.py`
  const lookalike = `${HOME}/.claude/plugins/cache/ai-maestro-plugins/ai-maestro-janitor-copy/3.11.1/scripts/arm_record.py`
  const world: World = { root: "/repo-janitor", git: "repo", jev: unsure, stats: { [arm]: regular(arm), [lookalike]: regular(lookalike) } }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const ask = (command: string) => $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command } })
  expect((await ask(`uv run --script ${arm} --cron "7-59/15 * * * *" --id ff020fd5`)).decision?.behavior).toBe("allow")
  expect(jevCalls(calls)).toEqual([])
  expect((await ask(`uv run --script ${lookalike} --id ff020fd5`)).decision?.behavior).toBe("deny")
  expect(jevCalls(calls).length).toBeGreaterThan(0)
})

// --- an unsure Jev answer asks the person when they are here (owner answer 2026-12-19, card JNRGTSQH) ---
// --- an unsure Jev answer never asks the person, even one who is here (owner 2026-12-20: "when it is enabled, i should never see any prompt or ask"; it withdraws the answer of 2026-12-19, card JNRGTSQH) ---
// Only a prompt is driven here: a key press (prompt.edit) also counts as presence for the turn-end messages, but its event shape is not exercised by this file.

test("presence: an unsure Bash answer is refused, never sent to the host dialog, even while the person sent a prompt a minute ago", async ($, on) => {
  const world: World = { root: "/repo-present", git: "repo", jev: decide(0.7, 0.3), now: 1_000_000 }
  kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const sendPrompt = (origin: Parameters<typeof $.prompt.submit>[0]["origin"]) => $.prompt.submit({ text: "go on", wait: false, origin })
  const dialog = async () => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command: "make hello" } })).decision?.behavior
  const check = async () => (await $.tool.check(bash("make hello"))).decision
  expect([await dialog(), await check()]).toEqual(["deny", "deny"])
  await sendPrompt({ kind: "composer" })
  world.now = 1_000_000 + 60_000
  expect([await dialog(), await check()]).toEqual(["deny", "deny"])
  world.now = 1_000_000 + 11 * 60_000
  expect([await dialog(), await check()]).toEqual(["deny", "deny"])
})

test("presence: a scheduled or plugin prompt is not the person, and an unreadable clock never asks", async ($, on) => {
  const world: World = { root: "/repo-present", git: "repo", jev: decide(0.7, 0.3), now: 1_000_000 }
  kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const dialog = async () => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command: "make hello" } })).decision?.behavior
  await $.prompt.submit({ text: "[janitor-heartbeat]", wait: false, origin: { kind: "scheduled-trigger" } })
  await $.prompt.submit({ text: "go on", wait: false, origin: { kind: "plugin", name: "x", asUser: true } })
  expect(await dialog()).toBe("deny")
  await $.prompt.submit({ text: "go on", wait: false, origin: { kind: "composer" } })
  world.now = Number.NaN
  expect(await dialog()).toBe("deny")
})

test("presence: a Jev deny, a fixed rule and a secret-free allow are decided the same with the person here", async ($, on) => {
  const world: World = { root: "/repo-present", git: "repo", jev: decide(0.1, 0.9), now: 1_000_000 }
  kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  await $.prompt.submit({ text: "go on", wait: false, origin: { kind: "composer" } })
  world.now = 1_000_000 + 60_000
  const dialog = async (command: string) => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command } })).decision?.behavior
  expect(await dialog("make hello")).toBe("deny")
  expect(await dialog("git push --force origin main")).toBe("deny")
  world.jev = decide(0.99, 0.01)
  expect(await dialog("make hello")).toBe("allow")
})

test("presence: a secret in the command, or a Jev run that fails, is also refused and never asks the person who is here", async ($, on) => {
  const world: World = { root: "/repo-present", git: "repo", jev: decide(0.99, 0.01), now: 1_000_000 }
  kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  await $.prompt.submit({ text: "go on", wait: false, origin: { kind: "composer" } })
  world.now = 1_000_000 + 60_000
  const dialog = async (command: string) => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command } })).decision?.behavior
  // A Jev allow does not count for a command that holds a secret, so the answer is an abstain.
  world.hides = "made-up-value"
  expect(await dialog("mytool --token made-up-value")).toBe("deny")
  world.hides = undefined
  expect(await dialog("mytool --token made-up-value")).toBe("allow")
  world.jevRuns = [null, null]
  expect(await dialog("make hello")).toBe("deny")
})

// --- the release command: the project's own moddev.py release is allowed without Jev, only while the scripts are tracked and unchanged (issue 17) ---

const RELEASE_ROOT = "/repo-release"
const RELEASE = `${RELEASE_ROOT}/scripts/dev/moddev.py`
const CLONE = `${RELEASE_ROOT}/reports_dev/publish/clone`
// Jev answers deny at 0.99: only the rule can make these allow.
const refusing = decide(0.01, 0.99)

test("release rule: the exact release commands are allowed and Jev is never asked", async ($, on) => {
  const world: World = { root: RELEASE_ROOT, git: "repo", jev: refusing, files: [RELEASE] }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const ask = async (command: string) => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command } })).decision?.behavior
  for (const command of [`${RELEASE} release`, `${RELEASE} release --publish`, `${RELEASE} release --publish --bump patch --clone ${CLONE}`, `uv run --script ${RELEASE} release --publish --bump minor`]) {
    expect([command, await ask(command)]).toEqual([command, "allow"])
  }
  expect(jevCalls(calls)).toEqual([])
})

test("release rule: another word, a chain, a bad flag value or a folder outside reports_dev is an ordinary command that Jev judges", async ($, on) => {
  const world: World = { root: RELEASE_ROOT, git: "repo", jev: refusing, files: [RELEASE] }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const ask = async (command: string) => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command } })).decision?.behavior
  const ordinary = [
    `${RELEASE} test`,
    `${RELEASE} release --force`,
    `${RELEASE} release --publish extra`,
    `${RELEASE} release --publish; echo hi`,
    `${RELEASE} release --publish | cat`,
    `${RELEASE} release --bump huge`,
    `${RELEASE} release --clone /etc/x`,
    `${RELEASE} release --clone ${RELEASE_ROOT}/reports_dev/../x`,
    `/elsewhere/scripts/dev/moddev.py release`,
    `bash ${RELEASE} release`,
  ]
  for (const command of ordinary) {
    const before = jevCalls(calls).length
    expect([command, await ask(command), jevCalls(calls).length > before]).toEqual([command, "deny", true])
  }
})

test("release rule: a script that is a link, outside the project, untracked or changed since HEAD is judged like any command", async ($, on) => {
  const world: World = { root: RELEASE_ROOT, git: "repo", jev: refusing, files: [RELEASE] }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const ask = async () => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command: `${RELEASE} release --publish` } })).decision?.behavior
  expect(await ask()).toBe("allow")
  // TRDD-VLYAEOXA: both git questions get the limit of every git question; 15 s could expire on a slow machine.
  expect(calls.filter((call) => call.argv.includes("scripts/publish.py")).map((call) => call.timeoutMs)).toEqual([60_000, 60_000])
  const cases: Array<[string, () => void]> = [
    ["link", () => { world.stats = { [RELEASE]: { kind: "file", size: 1, mtimeMs: 0, isLink: true, realPath: RELEASE } } }],
    ["outside the project", () => { world.stats = { [RELEASE]: { kind: "file", size: 1, mtimeMs: 0, isLink: false, realPath: "/elsewhere/moddev.py" } } }],
    ["untracked", () => { world.stats = undefined; world.scriptsUntracked = true }],
    ["changed since HEAD", () => { world.scriptsUntracked = false; world.scriptsDirty = true }],
  ]
  for (const [name, change] of cases) {
    world.stats = undefined
    world.scriptsUntracked = false
    world.scriptsDirty = false
    change()
    const before = jevCalls(calls).length
    expect([name, await ask(), jevCalls(calls).length > before]).toEqual([name, "deny", true])
  }
})

const behaviorOf = async ($: Engine, command: string) => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command } })).decision?.behavior

// A test has 5 seconds, and each example here takes two Jev runs, so a long list passes that limit on a busy machine (issue 69). The list is split over several tests; every example is still run and checked.
// WHY 5: parts of 15 still took up to 5.7 s in a release run (load 73 to 92 on 14 cores).
const EXAMPLES_PER_TEST = 5
const everyOneIsJudged = (name: string, world: () => World, examples: () => string[]) => {
  const commands = examples()
  for (let start = 0; start < commands.length; start += EXAMPLES_PER_TEST) {
    const part = commands.slice(start, start + EXAMPLES_PER_TEST)
    test(`${name} (examples ${start + 1} to ${start + part.length} of ${commands.length})`, async ($, on) => {
      const { calls } = kit(on, world(), { jev: "on", yesNoDefault: "no" })
      await $.command.run(run("global on"))
      const wrong: unknown[] = []
      for (const command of part) {
        const before = jevCalls(calls).length
        const behavior = await behaviorOf($, command)
        if (behavior !== "deny" || jevCalls(calls).length === before) wrong.push([command, behavior])
      }
      expect(wrong).toEqual([])
    })
  }
}

// Issues 24, 25, 30, 31 (owner 2026-12-20): a plain read-only command is allowed without Jev. Jev answers a refusal for every call here, so an allow can only come from the fixed rule; a call the rule does not take is still judged (a Jev call is made and its refusal stands).
const readOnlyWorld = (): World => ({ root: "/work", git: "repo", jev: refusing })
test("read-only rule: one plain read-only command is allowed without Jev", async ($, on) => {
  const { calls } = kit(on, readOnlyWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const allowed = [
    "ls -laR /work/skills/one",
    "grep -rnE \x27one|two|three\x27 /work/src /tmp/clone --include=\x27*.py\x27 --include=\x27*.md\x27",
    "git -C /work/sub diff config/keys.json",
    "git --no-pager log -n 5 --oneline",
    "cat /tmp/clone/config/settings.json /tmp/clone/config/keys.json",
    "head -n 5 /work/README.md",
    "tail -n 20 /work/log.txt",
    "cmp /work/a.json /work/b.json",
    "wc -l /work/README.md",
  ]
  for (const command of allowed) {
    const before = jevCalls(calls).length
    expect([command, await behaviorOf($, command), jevCalls(calls).length > before]).toEqual([command, "allow", false])
  }
})

// Each of these is judged (a Jev call is made) and Jev refuses: a secret path, a follow, a write flag, a program the rule never lists, a chain, a pipe, a redirect, a variable, a process file.
everyOneIsJudged("read-only rule: any other command is judged by Jev", readOnlyWorld, () => {
  const judged = [
    "cat /work/.env",
    "cat /work/server.key",
    "tail -f /work/log.txt",
    "tail -nf /work/log.txt",
    "git diff --output=/tmp/out.txt",
    "git show --ext-diff HEAD",
    "git -c core.pager=x log",
    "git branch -D old",
    "git push origin main",
    "git -C /tmp/clone diff config/keys.json",
    "grep -rn word /Users/fixture-user",
    "ls -R /",
    "git -C /work/../tmp/x diff",
    "cat /proc/self/environ",
    "ls /dev/fd",
    "find /work -name x",
    "sed -i s/a/b/ /work/x",
    "ls /work | sort",
    "ls /work; make all",
    "ls /work && make all",
    "cat /work/a > /work/b",
    "cat $HOME/x",
    "./prog --version",
    "prog --version",
    "./git --version",
    "/tmp/x/git --version",
    "python3 --version",
    "jq --version",
    "bun --version",
    "cargo --version",
    "git --version --exec-path=/tmp/x",
    "uv --version x",
    "rg --pre ./x a /work",
    "grep -r \x27\x27 /Users/fixture-user",
    "grep \x27\x27 /work/.env",
    "cat \x27\x27 /work/README.md",
  ]
  return judged
})

test("read-only rule: git with no -C is judged when the cwd is outside the project", async ($, on) => {
  const world: World = { root: "/work", git: "repo", jev: refusing, cwd: "/elsewhere" }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const behavior = (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command: "git --no-pager log" } })).decision?.behavior
  expect([behavior, jevCalls(calls).length > 0]).toEqual(["deny", true])
})

// TRDD-H5R2CF62: a plain command that only writes new things in the temp folder is allowed without Jev. Jev refuses every call here, so an allow can only come from the fixed rule.
const tempFolderWorld = (): World => {
  const at = (kind: "file" | "dir", realPath: string, isLink = false) => ({ kind, size: 1, mtimeMs: 0, isLink, realPath })
  return {
    root: "/work", git: "repo", jev: refusing,
    dirs: ["/tmp/a", "/tmp/a/sub", "/tmp/full", "/tmp/full/sub", "/work/src", "/tmp/clone/.git"],
    files: ["/work/README.md", "/tmp/a/one.txt", "/tmp/full/one.txt", "/elsewhere/notes.txt"],
    unreadable: ["/tmp/a/hidden.txt"],
    stats: {
      "/tmp/out": at("dir", "/work/src", true),
      "/tmp/gone": { kind: "file", size: 0, mtimeMs: 0, isLink: true } as never,
      "/work/alias.txt": at("file", "/Users/fixture-user/.ssh/id_rsa", true),
      "/tmp/a/link": at("dir", "/tmp/a/sub", true),
      "/dev/zero": at("file", "/dev/zero"),
    },
  }
}

test("temp-folder rule: a plain command that only writes new things in /tmp is allowed without Jev", async ($, on) => {
  const { calls } = kit(on, tempFolderWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const allowed = [
    "mkdir /tmp/new",
    "mkdir -p /tmp/new/deep /tmp/a",
    "touch /tmp/a/two.txt",
    "cp /work/README.md /tmp/a/copy.md",
    "cp -p /elsewhere/notes.txt /tmp/a",
    "cp -R /tmp/a/sub /tmp/b",
    "cp -R /tmp/a/sub /tmp/full/other",
  ]
  for (const command of allowed) {
    const before = jevCalls(calls).length
    expect([command, await behaviorOf($, command), jevCalls(calls).length > before]).toEqual([command, "allow", false])
  }
})

everyOneIsJudged("temp-folder rule: any other command is judged by Jev", tempFolderWorld, () => {
  const judged = [
    // Outside /tmp and the project, the shared folder itself, a link that leads out or nowhere, a relative path, a path with .. in it.
    "mkdir /elsewhere/new",
    "touch /work/new",
    "mkdir /tmp",
    "mkdir /tmp/out/new",
    "touch /tmp/gone",
    "cp /work/README.md /tmp/out",
    "cp /work/README.md copy.md",
    "touch /tmp/../work/x",
    // Something is there already, by its own name or inside the target folder.
    "touch /tmp/a/one.txt",
    "cp /work/README.md /tmp/a/one.txt",
    "cp /tmp/a/one.txt /tmp/full",
    "cp -R /tmp/a/sub /tmp/full",
    "touch /tmp/a/hidden.txt",
    // A git folder under /tmp, where a hook file runs at the next commit, and folders of programs: the release gate runs one from /tmp.
    "cp /work/README.md /tmp/clone/.git/post-commit",
    "cp /work/README.md /tmp/tool/node_modules/.bin/git",
    "cp /work/README.md /tmp/tool/bin/git",
    "cp /work/README.md /tmp/moddev-jscpd/x",
    "mkdir /tmp/tool/node_modules/x",
    // Secrets, by name or behind a link; a device; a folder that is not in /tmp.
    "cp /work/.env /tmp/a/x",
    "cp /work/alias.txt /tmp/a/x",
    "cp /dev/zero /tmp/a/x",
    "cp -R /work/src /tmp/b",
    "cp /work/src /tmp/b",
    "cp -R /tmp/a/link /tmp/b",
    "cp -R /tmp/a/sub/ /tmp/b",
    // A folder into itself; a source that does not exist; a move, which takes the source away from whoever uses it.
    "cp -R /tmp/a /tmp/a/b",
    "cp /work/missing /tmp/b",
    "mv /tmp/a/one.txt /tmp/a/moved.txt",
    // Options, more sources and anything but one plain command.
    "cp -f /work/README.md /tmp/b",
    "cp -s /work/README.md /tmp/b",
    "cp -t /tmp/a /work/README.md",
    "mkdir -m 777 /tmp/b",
    "cp /work/README.md /tmp/a/one.txt /tmp/b",
    "patch -o /tmp/b /work/README.md /tmp/a/one.txt",
    "mkdir /tmp/b && make all",
    "touch /tmp/b > /work/x",
    "mkdir $HOME/x",
  ]
  return judged
})

test("temp-folder rule: a project or working folder that lies in /tmp is never copied whole", async ($, on) => {
  const world: World = { root: "/tmp/w/project", cwd: "/tmp/c/here", git: "repo", jev: refusing, dirs: ["/tmp/w", "/tmp/c", "/tmp/c/here", "/tmp/w/project/src", "/tmp/free"], files: ["/tmp/w/project/a.txt"] }
  kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const ask = async (command: string) => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command } })).decision?.behavior
  for (const source of ["/tmp/w", "/tmp/w/project", "/tmp/w/project/src", "/tmp/c", "/tmp/c/here"]) {
    expect([source, await ask(`cp -R ${source} /tmp/new`)]).toEqual([source, "deny"])
  }
  // The control: the same command on a folder that holds neither.
  expect(await ask("cp -R /tmp/free /tmp/new")).toBe("allow")
  // Into the project: the folder can be a git repository whose config names a program. Single files that make one are judged too.
  for (const [command, answer] of [["cp -R /tmp/free /tmp/w/project/new", "deny"], ["cp /tmp/w/project/a.txt /tmp/w/project/HEAD", "deny"], ["cp /tmp/w/project/a.txt /tmp/w/project/b.txt", "allow"]] as const) {
    expect([command, await ask(command)]).toEqual([command, answer])
  }
})

test("temp-folder rule: on macOS, where /tmp is a link to /private/tmp, the working folder is still never copied whole", async ($, on) => {
  const linked = (path: string) => ({ kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: `/private${path}` })
  const world: World = { root: "/work", cwd: "/tmp/c/here", git: "repo", jev: refusing, stats: { "/tmp": linked("/tmp"), "/tmp/c": linked("/tmp/c"), "/tmp/c/here": linked("/tmp/c/here"), "/tmp/free": linked("/tmp/free") } }
  kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const ask = async (command: string) => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command } })).decision?.behavior
  expect([await ask("cp -R /tmp/c /tmp/new"), await ask("cp -R /tmp/c/here /tmp/new"), await ask("cp -R /tmp/free /tmp/new")]).toEqual(["deny", "deny", "allow"])
})

// TRDD-LHX2GO6B (issue 66): one plain fastedit call on an ordinary file gets the answer of the Edit tool. Jev refuses every call here, so an allow can only come from the fixed rule.
const REMOVAL = "r" + "m -rf"
const fasteditWorld = (): World => {
  const at = (realPath: string) => ({ kind: "file" as const, size: 1, mtimeMs: 0, isLink: true, realPath })
  return {
    root: "/work", git: "repo", jev: refusing,
    dirs: ["/work/docs", "/work/src", "/tmp/demo"],
    files: ["/work/README.md", "/work/src/app.ts"],
    unreadable: ["/work/notes.txt", "/outside/notes.txt"],
    stats: {
      "/work/out.md": at("/elsewhere/out.md"),
      "/work/alias.md": at("/work/.husky/pre-commit"),
      "/work/key.md": at("/work/server.key"),
      "/work/hub.md": at("/work/.docker/config.json"),
      "/work/gone.md": { kind: "file", size: 0, mtimeMs: 0, isLink: true } as never,
    },
  }
}

test("fastedit rule: one plain fastedit call on an ordinary file is allowed without Jev", async ($, on) => {
  const { calls } = kit(on, fasteditWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const allowed = [
    "fastedit edit /work/README.md --lines 3:9 --snippet \x27## Agents\nkill the process with SIGTERM; do not run `x`, $HOME or $(y)\nit\x27\\\x27\x27s done\x27",
    "fastedit edit /work/src/app.ts --replace main --snippet \"const a = \\\"b\\\"\nconst c = \\`\\$x\\`\n\"",
    "fastedit edit /work/src/app.ts \\\n  --lines 1:2 \\\n  --delete\n",
    "fastedit create /work/docs/new.md --parents --force --content \x27- a list\n- of notes\x27",
    "fastedit create /tmp/demo/check.ts --content \x27export {}\x27",
    "fastedit create /work/.claude/worktrees/fix/src/a.ts --content \x27export {}\x27",
    "fastedit edit /work/pyproject.toml --insert-after \x27[project]\x27 --snippet \x27name = \"demo\"\x27",
    "fastedit edit /work/src/app.ts --lines 1:1 --snippet-is-literal --snippet @decorator",
    "fastedit edit /work/src/app.ts --lines 1:1 --snippet-is-literal --snippet notes.txt",
    `fastedit edit /work/README.md --lines 1:1 --snippet \x27never run ${REMOVAL} here\x27`,
  ]
  for (const command of allowed) {
    const before = jevCalls(calls).length
    expect([command, await behaviorOf($, command), jevCalls(calls).length > before]).toEqual([command, "allow", false])
  }
})

everyOneIsJudged("fastedit rule: any other fastedit call is judged by Jev as before", fasteditWorld, () => {
  const edit = (file: string) => `fastedit edit ${file} --lines 1:1 --snippet \x27some text\x27`
  const judged = [
    // Outside the project and /tmp, by name or behind a link; a link that leads nowhere; a relative path; a path with .. in it; a folder.
    ...["/elsewhere/a.md", "/work/out.md", "/work/gone.md", "README.md", "tmp/demo/a.md", "/work/../elsewhere/a.md", "/work/docs/"].map(edit),
    // With a link before the .. the system writes beside the target of the link, not where the text says.
    edit("/work/docs/../README.md"),
    // Files that run later or steer the host, also behind a link with a harmless name.
    ...["/work/git-hooks/pre-push", "/work/.githooks/pre-push", "/work/.husky/pre-commit", "/work/alias.md", "/work/.github/workflows/ci.yml", "/work/lefthook.yml", "/work/install.sh", "/work/Makefile", "/work/package.json", "/work/hooks/hooks.json", "/work/.mcp.json", "/work/.claude-plugin/plugin.json", "/work/.claude/hooks/x.py", "/work/.claude/agents/x.md", "/work/node_modules/x/index.js", "/tmp/demo/bin/git", "/tmp/moddev-jscpd/x.js"].map(edit),
    ...["/work/.claude/worktrees/fix/.claude/hooks/x.py", "/work/.claude/worktrees/fix/install.sh"].map(edit),
    // The files that make a folder a git repository or say what git runs there; macOS ignores the case of a name.
    ...["/work/x/HEAD", "/work/x/head", "/work/x.git/config", "/work/x.git/config.worktree"].map(edit),
    // The git folder, files that run on entering a folder, and credentials.
    ...["/work/.git/config", "/work/.envrc", "/work/.vscode/tasks.json", "/work/.env", "/work/server.key", "/work/key.md", "/work/hub.md", "/work/.docker/config.json"].map(edit),
    // Text that comes from somewhere else: standard input, a named file, a text that names a file (relative to the working folder or absolute).
    "fastedit create /work/docs/new.md",
    "fastedit create /work/docs/new.md --content -",
    "fastedit create /work/docs/new.md --content @/outside/secret",
    "fastedit create /work/docs/new.md --content-file /outside/secret",
    "fastedit create /work/docs/new.md --content notes.txt",
    "fastedit create /work/docs/new.md --content \"notes\\\n.txt\"",
    "fastedit create /work/docs/new.md --content /outside/notes.txt",
    // A model server, a shortened option, two files, other subcommands, another program.
    "fastedit edit /work/README.md --replace Usage --snippet x --api-base http://example.net/v1",
    "fastedit edit /work/README.md --replace Usage --snippet x --api-b http://example.net/v1",
    "fastedit edit --api-base=http://example.net/v1 /work/README.md --replace Usage --snippet x",
    "fastedit edit --replace Usage --snippet x --model-path=/elsewhere/model",
    "fastedit edit /work/README.md /work/src/app.ts --lines 1:1 --snippet x",
    "fastedit delete /work/README.md Usage",
    "/work/fastedit edit /work/README.md --lines 1:1 --snippet x",
    // Anything but one plain command: each would run or expand something.
    "fastedit edit /work/README.md --lines 1:1 --snippet x; touch /work/y",
    "fastedit edit /work/README.md --lines 1:1 --snippet x && touch /work/y",
    "fastedit edit /work/README.md --lines 1:1 --snippet x\ntouch /work/y",
    "fastedit edit /work/README.md --lines 1:1 --snippet x | tee /work/y",
    "fastedit edit /work/README.md --lines 1:1 --snippet x > /work/y",
    "fastedit edit /work/README.md --lines 1:1 --snippet x &",
    "fastedit edit /work/README.md --lines 1:1 --snippet \"$(touch /work/y)\"",
    "fastedit edit /work/README.md --lines 1:1 --snippet \"`touch /work/y`\"",
    "fastedit edit /work/README.md --lines 1:1 --snippet \"\\\\$(touch /work/y)\"",
    "fastedit edit /work/README.md --lines 1:1 --snippet \"$TOKEN\"",
    "fastedit edit /work/README.md --lines 1:1 --snippet \x27a\x27$(touch /work/y)",
    "fastedit edit /work/README.md --lines 1:1 --snippet \x27a\\\x27 $(touch /work/y) \x27b\x27",
    "fastedit edit $F --lines 1:1 --snippet x",
    "X=1 fastedit edit /work/README.md --lines 1:1 --snippet x",
    "fastedit edit /work/*.md --lines 1:1 --snippet x",
  ]
  return judged
})

test("fastedit rule: new text of a code file that names a removal is judged by Jev, unless it is all comments (TRDD-KHWA2OCI)", async ($, on) => {
  const { calls } = kit(on, fasteditWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  // With Jev on a comment edit needs no judge, like any other plain edit of an ordinary file.
  expect(await behaviorOf($, `fastedit edit /work/src/app.ts --lines 1:1 --snippet \x27// never ${REMOVAL} /x\x27`)).toBe("allow")
  expect(jevCalls(calls)).toEqual([])
  expect(await behaviorOf($, `fastedit edit /work/src/app.ts --lines 1:1 --snippet \x27run("${REMOVAL} /x")\x27`)).toBe("deny")
  expect(jevCalls(calls).length).toBeGreaterThan(0)
})

test("fastedit rule: in a project that is the home folder, a shell startup file is judged by Jev", async ($, on) => {
  kit(on, { root: HOME, git: "repo", jev: refusing }, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const ask = (file: string) => behaviorOf($, `fastedit edit ${HOME}/${file} --lines 1:1 --snippet \x27some text\x27`)
  expect([await ask(".zshrc"), await ask("notes.md")]).toEqual(["deny", "allow"])
})
test("fastedit rule: with no readable project folder the call is judged by Jev", async ($, on) => {
  const { calls } = kit(on, { ...fasteditWorld(), stats: { "/work": "missing", "/": "missing" } }, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  expect(await behaviorOf($, "fastedit edit /work/README.md --lines 1:1 --snippet \x27some text\x27")).toBe("deny")
  expect(jevCalls(calls).length).toBeGreaterThan(0)
})
// TRDD-TT0B4V0D (issue 26): mkdir /work/new was judged by Jev before; a new folder in the project loses nothing.
test("project-folder rule: mkdir inside the project is allowed without Jev, alone and in a chain", async ($, on) => {
  const { calls } = kit(on, { ...tempFolderWorld(), dirs: ["/work/src"] }, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  for (const command of ["mkdir /work/new", "mkdir -p /work/reports_dev/w/x /work/src", "mkdir -p /work/reports_dev/w && echo ok"]) {
    const before = jevCalls(calls).length
    expect([command, await behaviorOf($, command), jevCalls(calls).length > before]).toEqual([command, "allow", false])
  }
})

everyOneIsJudged("project-folder rule: any other folder is not allowed by it", () => ({ ...tempFolderWorld(), stats: { ...tempFolderWorld().stats, "/work/out": { kind: "dir", size: 1, mtimeMs: 0, isLink: true, realPath: "/elsewhere" } } }), () => {
  const judged = [
    // Each folder itself, and a folder in it: what is put there runs later or steers the host.
    ...[".claude", "bin", ".bin", "node_modules", ".husky", ".github/workflows"].flatMap((name) => [`mkdir /work/${name}`, `mkdir -p /work/${name}/x`]),
    "mkdir -p /work/a/.claude/hooks",
    // A link that leads out of the project, a relative path, a path with .. in it, an option.
    "mkdir /work/out/new",
    "mkdir docs/new",
    "mkdir /work/../elsewhere/new",
    "mkdir -m 777 /work/new",
    // git after a step that made something.
    "mkdir /work/new; git -C /work status",
  ]
  return judged
})

test("project-folder rule: never .git, nor a project folder that is or holds the home folder", async ($, on) => {
  const world: World = { root: "/work", git: "repo", jev: refusing }
  kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  for (const command of ["mkdir /work/.git", "mkdir -p /work/.git/hooks/x"]) expect([command, await behaviorOf($, command)]).toEqual([command, "deny"])
  expect(await behaviorOf($, "mkdir /work/new")).toBe("allow")
  for (const root of [HOME, "/Users"]) {
    world.root = root
    expect([root, await behaviorOf($, `mkdir ${HOME}/new`)]).toEqual([root, "deny"])
  }
})

// TRDD-TT0B4V0D (issue 26): a chain is allowed without Jev when a fixed rule allows each of its steps alone. Jev refuses every call here too.
const chainWorld = (): World => {
  const at = (kind: "file" | "dir", realPath: string) => ({ kind, size: 1, mtimeMs: 0, isLink: true, realPath })
  return {
    root: "/work", git: "repo", jev: refusing,
    dirs: ["/work/docs", "/work/src", "/tmp/demo", "/elsewhere"],
    files: ["/work/README.md", "/work/src/app.ts", "/elsewhere/notes.txt"],
    unreadable: ["/work/docs/notes.txt"],
    stats: { "/work/out": at("dir", "/elsewhere"), "/work/named.key": at("file", "/work/README.md") },
  }
}

test("chain rule: steps that are each allowed alone are allowed together without Jev", async ($, on) => {
  const { calls } = kit(on, chainWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const allowed = [
    "F=/work/src/app.ts; fastedit edit \"$F\" --lines 1:1 --snippet \x27some text\x27 && fastedit diff $F",
    "R=/work && D=${R}/docs\nfastedit create ${D}/x.md --content \"made in $R\"",
    "cd /work/src && git status && git --no-pager diff | head -20",
    "tldr structure /work/src/app.ts 2>&1 | head -50; echo \"exit=$?\"",
    "fastedit create /tmp/demo/a.ts --content \x27a b\x27\nfastedit read /tmp/demo/a.ts 2>/dev/null\n",
    "mkdir -p /tmp/new && cp /work/README.md /tmp/new/copy.md && cat /tmp/new/copy.md",
    "grep -n word /work/README.md || echo none",
    "git --version && trddgrep --version; tldr --version | head -1",
    "grep -ac \x27\x27 /work/README.md",
    "echo ok; command -v git; grep -c \"\" /work/README.md",
    "cat /work/README.md >/dev/null 2>&1; pwd",
    "ls /work | wc -l",
    "ls /work; ls /tmp",
    "tldr body /elsewhere/notes.txt --from 1 --to 9",
    "tldr search --regex \x27a|b\x27 /work/src --lang typescript -k 1000",
    "fastedit diff /work/README.md",
  ]
  for (const command of allowed) {
    const before = jevCalls(calls).length
    expect([command, await behaviorOf($, command), jevCalls(calls).length > before]).toEqual([command, "allow", false])
  }
})

everyOneIsJudged("chain rule: any other chain is judged by Jev", chainWorld, () => {
  const judged = [
    // Variables the shell gives a meaning: in zsh path is PATH, so ls would be another program.
    "path=/tmp/x; ls /work",
    "PATH=/tmp/x; ls /work",
    "IFS=/; F=README.md; cat $F",
    "RANDOM=5; cat /work/$RANDOM",
    // Forms the shells read differently: a modifier, an index, the path of a program, a value that is more than one word, an unknown name.
    "F=/work/README.md; cat $F:h",
    "F=/work/README.md; cat \"$F[1]\"",
    "F==ls; cat $F",
    "cat =ls; ls /work",
    "F=\x27/work/a b\x27; cat $F",
    "F=; cat /work/README.md $F",
    "cat $G; ls /work",
    "cat \"$G\"; ls /work",
    // A variable that is not set for sure when the later step runs.
    "F=/work/README.md cat $F",
    "F=x make all; ls /work",
    "F=/work/.env; grep -q x /work/README.md && F=/work/README.md; cat $F",
    "F=/work/README.md | cat $F",
    "F=/work/README.md || cat $F",
    "\"F=/work/README.md\"; cat $F",
    // A folder outside the project, behind a link, missing, no folder at all; a cd that is not the first step or runs in a pipe.
    "cd /elsewhere && git status",
    "cd /work/out && git status",
    "cd /work/out && grep -rn word",
    "cd /work/missing; git status",
    "cd /work/README.md; git status",
    "cd src && ls /work",
    "cd /work/src/../docs && ls /work",
    "cd /work/src /work/docs && ls /work",
    "git status; cd /work/src && git status",
    "cd /work/src | git status",
    // One step that no fixed rule allows.
    "ls /work && touch /work/y",
    "ls /work; git push origin main",
    "cat /work/README.md | tee /work/y",
    "cat /work/README.md | python3",
    "cat /work/.env; ls /work",
    "ls /work; cat /work/server.key",
    "ls /work; cp /work/named.key /tmp/new.txt",
    // Anything the reader does not know.
    "ls /work & ls /tmp",
    "ls /work |& cat",
    "cat /work/README.md > /work/y; ls /work",
    "cat < /work/README.md; ls /work",
    "cat <<EOF\nx\nEOF",
    "(ls /work; ls /tmp)",
    "ls /work # note",
    "ls $(pwd); ls /work",
    "ls `pwd`; ls /work",
    "ls /work/*; ls /tmp",
    "cat \"/work/$?\"; ls /work",
    "cat \x27/work/open; ls /work",
    "cat \"/work/open; ls /work",
    "cat \"/work/a!b\"; ls /work",
    "cat \"/work/a\\\nb\"; ls /work",
    // tldr outside the project, its option that writes a file, a secret, and other subcommands.
    "tldr search word /Users/fixture-user",
    "tldr tree /",
    "tldr context main -p/elsewhere",
    "tldr context main -p=/elsewhere",
    "tldr context main -p..",
    "tldr context main --project=..",
    "tldr context main --project=../other",
    "grep -rf/elsewhere/patterns word /work/src",
    // Every spelling of a read of a whole folder outside the project.
    ...["grep -rm1 word", "grep -rnA2 word", "grep -re.", "grep -A2r word", "grep --recurs word", "grep --dereference-rec word", "grep --dir=recurse word", "grep -d recurse word", "ls -1R", "ls --recurs"].map((read) => `${read} /Users/fixture-user`),
    // A git repository made of ordinary looking files: git diff would run the program its config names.
    "fastedit create /work/x/HEAD --parents --content \x27ref: refs/heads/a\x27; fastedit create /work/x/config --content \x27[diff] external = /tmp/p\x27; git -C /work/x diff a b",
    "fastedit create /work/x/config --content \x27[diff] external = /tmp/p\x27",
    "fastedit edit /work/docs/a.md --lines 1:1 --snippet \x27some text\x27 && git status",
    "touch /tmp/new.txt; git diff",
    "tldr definition --symbol x --file /work/src/app.ts --project=/elsewhere",
    "tldr definition --symbol x --file /work/src/app.ts -O /work/y",
    "tldr definition --symbol x --file /work/src/app.ts --output /work/y",
    "tldr body /work/.env",
    "tldr daemon start",
    // Steps that depend on what an earlier step makes: a link brought in by a folder copy, a copy into a new folder, the text of a file that is not there yet or lies in the folder entered.
    "cp -R /tmp/demo /tmp/copy; touch /tmp/copy/link/x",
    "mkdir /tmp/new; cp /work/README.md /tmp/new",
    "cp /elsewhere/notes.txt /tmp/new.txt; fastedit create /work/a.md --content /tmp/new.txt",
    "cp /elsewhere/notes.txt /tmp/new.txt; fastedit create /work/a.md --content /private/tmp/NEW.txt",
    "touch /tmp/new.txt; fastedit create /work/a.md --content /tmp/new.txt",
    "fastedit create /work/b.txt --content \x27a b\x27; fastedit create /work/a.md --content b.txt",
    "cd /work/docs && fastedit create /work/a.md --content notes.txt",
  ]
  return judged
})

test("chain rule: the readers take one fastedit call only, and only an absolute folder without ..", () => {
  expect(parseFasteditWrite("fastedit edit /work/a.md --lines 1:1 --snippet x")).toEqual({ file: "/work/a.md", textFile: "x" })
  expect(parseFasteditWrite("fastedit edit /work/a.md --lines 1:1 --snippet x; make all")).toBe(null)
  expect(parseChain("cd /work/src && ls \x27a b\x27")).toEqual({ folder: "/work/src", steps: ["ls \x27a b\x27"] })
  expect([parseChain("cd work/src && ls"), parseChain("cd /work/../x && ls")]).toEqual([null, null])
})

// Six more kinds of step that need no Jev (TRDD-T7GIB2O4; issues 26, 34, 40, 45, 60, 74). Jev refuses every call here too, so an allow can only come from the fixed rule.
const moreStepsWorld = (): World => {
  const at = (kind: "file" | "dir", realPath: string, isLink = false) => ({ kind, size: 1, mtimeMs: 0, isLink, realPath })
  return {
    root: "/work", git: "repo", jev: refusing,
    dirs: ["/work/docs", "/work/src", "/work/design", "/work/other", "/elsewhere", "/elsewhere/design"],
    files: ["/work/README.md", "/work/src/app.ts", "/work/hooks/run.sh", "/work/.env", "/work/server.key", "/work/.docker/config.json", "/elsewhere/a.md", "/work/.husky/pre-commit"],
    stats: { "/work/link.md": at("file", "/work/.env", true), "/work/alias.md": at("file", "/work/README.md", true), "/work/linked/design": at("dir", "/elsewhere/design"), "/work/odd.md": at("file", "/elsewhere/a.md") },
  }
}

test("more steps: the whole-file read, home paths, git add of named files, a card edit, an undo and command -v are allowed without Jev", async ($, on) => {
  const { calls } = kit(on, moreStepsWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const allowed = [
    "tldr body /work/README.md --from 1 --to \"$(grep -ac \x27\x27 /work/README.md)\" -f text",
    "F=/work/README.md; tldr body \"$F\" --from 1 --to \"$(grep -ac \x27\x27 \"$F\")\" -f text",
    "ls -la ~/.config/app",
    "cat ~/notes.txt",
    "stat -c \x27%s\x27 ~/.config/app/x.json",
    "git add hooks/run.sh",
    "git -C /work add -- /work/README.md src/app.ts",
    "trddgrep --design-dir /work/design append ABCD1234 \x27Work log\x27 \x27- [x] done: `x` and $HOME are text\x27 --create",
    "D=/work/design; trddgrep --design-dir $D set ABCD1234 column dev && git add README.md",
    "trddgrep next --limit 8",
    "fastedit undo /work/README.md",
    "command -v node bun",
  ]
  for (const command of allowed) {
    const before = jevCalls(calls).length
    expect([command, await behaviorOf($, command), jevCalls(calls).length > before]).toEqual([command, "allow", false])
  }
})

everyOneIsJudged("more steps: a near miss of each is judged by Jev", moreStepsWorld, () => {
  const count = (inner: string) => `tldr body /work/README.md --from 1 --to "$(${inner})" -f text`
  return [
    // Another program in the substitution, more than one file, an option, a secret file, a pipe, a place that is not the value of --to.
    count("cat /work/README.md"),
    count("grep -ac \x27\x27 /work/README.md; make all"),
    count("grep -ac \x27\x27 /work/README.md | sh"),
    count("grep -ac \x27\x27 -r"),
    count("grep -ac \x27\x27 /work/.env"),
    count("grep -ac \x27\x27 \"$G\""),
    count("grep -ac x /work/README.md"),
    "cat \"/work/$(grep -ac \x27\x27 /work/README.md)\"",
    "cat \"$(grep -ac \x27\x27 /work/README.md)\"",
    "tldr body /work/README.md --to $(grep -ac \x27\x27 /work/README.md)",
    // The home folder is walked, a secret in it, another user, a home path inside a longer word.
    "ls -laR ~/",
    "grep -rn word ~/projects",
    "cat ~/.ssh/id_rsa",
    "cat ~/.config/gh/hosts.yml",
    "cat /Users/fixture-user/.docker/config.json",
    "cat ~root/x",
    "tldr search word ~/projects",
    // git add of a secret, a folder, everything, a pattern, a link, a file that is not there, one outside, an option, another repository.
    "git add .env",
    "git add server.key",
    "git add .docker/config.json",
    "git add README.md .env",
    "git add .",
    "git add -A",
    "git add -f README.md",
    "git add src",
    "git add \x27*.md\x27",
    "git add \x27:/README.md\x27",
    "git add link.md",
    "git add alias.md",
    "git add odd.md",
    "git add missing.md",
    "git add ../elsewhere/a.md",
    "git add",
    "git -C /elsewhere add a.md",
    "git commit -m x",
    "git add README.md && git commit -m x",
    "git stage README.md",
    // Cards outside the project or behind a link, a verb or option that is not listed.
    "trddgrep --design-dir /elsewhere/design append A B C",
    "trddgrep --design-dir /work/linked/design append A B C",
    "trddgrep --design-dir design append A B C",
    "trddgrep --design-dir /work/other append A B C",
    "trddgrep --design-dir /work/design fix ABCD1234",
    "trddgrep --design-dir /work/design fix --path /work/README.md",
    "trddgrep --design-dir /work/design append A B C --path /work/README.md",
    "trddgrep --design-dir /work/design --design-dir /elsewhere/design append A B C",
    "trddgrep index-verify --repair",
    // An undo of a file that runs later, of two files, outside the project.
    "fastedit undo /work/.husky/pre-commit",
    "fastedit undo /work/README.md /work/src/app.ts",
    "fastedit undo /elsewhere/a.md",
    "fastedit undo README.md",
    // command that runs its words.
    "command node",
    "command -v",
    "command -p ls /work",
    "command -v node --x",
  ]
})

test("more steps: a card command needs its working folder in the project when it names no design folder", async ($, on) => {
  const { calls } = kit(on, { ...moreStepsWorld(), cwd: "/elsewhere" }, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  for (const command of ["trddgrep append A B C", "git add a.md"]) {
    const before = jevCalls(calls).length
    expect([command, await behaviorOf($, command), jevCalls(calls).length > before]).toEqual([command, "deny", true])
  }
})

test("fastedit rule: a file whose real path cannot be read is judged by Jev", async ($, on) => {
  const { calls } = kit(on, { ...fasteditWorld(), stats: { "/": "missing" } }, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  expect(await behaviorOf($, "fastedit edit /tmp/none/a.md --lines 1:1 --snippet \x27some text\x27")).toBe("deny")
  expect(jevCalls(calls).length).toBeGreaterThan(0)
})
test("chain rule: from a working folder outside the project, cd and folder-wide reads are judged by Jev", async ($, on) => {
  kit(on, { ...chainWorld(), cwd: "/elsewhere" }, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const judged = [
    "cd /work/src && git status",
    "grep -rn word . /tmp/demo",
    "grep -rn -e word . /tmp/demo",
    "grep -rne word . /tmp/demo",
    "grep -rn --regexp=word . /tmp/demo",
    "grep -rn -- -word . /tmp/demo",
    "grep -rn word",
    "ls -R src /tmp/demo",
    "tldr search word",
    "tldr search word /work/src",
  ]
  const wrong: unknown[] = []
  for (const command of judged) {
    const behavior = await behaviorOf($, command)
    if (behavior !== "deny") wrong.push([command, behavior])
  }
  expect(wrong).toEqual([])
  // With every folder given absolute, the working folder is not read.
  for (const command of ["cat /work/README.md; ls /work", "grep -rn word /work/src", "grep -rn word /work/src /tmp/demo", "ls -R /work/src"]) {
    expect([command, await behaviorOf($, command)]).toEqual([command, "allow"])
  }
})

// TRDD-4HBKMVU5 (issue 73): git follows the config of the repository it finds, so a plain git read needs no Jev only in the repository of the project or of one of its worktrees.
const gitWorld = (): World => ({
  root: "/work", git: "repo", jev: refusing,
  worktrees: ["/work/.claude/worktrees/fix"],
  dirs: ["/work/src", "/work/x", "/work/x/sub", "/work/clone", "/work/clone/src", "/work/broken", "/work/.claude/worktrees/fix/src", "/elsewhere"],
  unreadable: ["/work/.git", "/work/x/HEAD", "/work/clone/.git", "/work/.claude/worktrees/fix/.git"],
  failedLookups: ["/work/broken/.git"],
  stats: {
    "/work/out": { kind: "dir", size: 0, mtimeMs: 0, isLink: true, realPath: "/elsewhere" },
    "/work/linked": { kind: "dir", size: 0, mtimeMs: 0, isLink: true, realPath: "/work/clone" },
  },
})

test("git rule: a plain git read in the repository of the project or of its worktrees is allowed without Jev", async ($, on) => {
  const { calls } = kit(on, gitWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  for (const command of [
    "git status",
    "git -C /work/src diff",
    "cd /work/src && git --no-pager log",
    "git -C /work/.claude/worktrees/fix status",
    "git --no-pager -C /work/.claude/worktrees/fix/src diff",
  ]) {
    expect([command, await behaviorOf($, command), jevCalls(calls).length]).toEqual([command, "allow", 0])
  }
})

test("git rule: in any other repository inside the project the command is judged by Jev", async ($, on) => {
  kit(on, gitWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const wrong: unknown[] = []
  for (const command of [
    // A folder that is a repository without being named .git, a clone, a link to a clone, a link out of the project, a lookup that fails.
    "git -C /work/x diff a b",
    "git -C /work/x/sub diff",
    "git --no-pager -C /work/clone/src status",
    "git -C /work/linked status",
    "git -C /work/out status",
    "git -C /work/broken status",
    "cd /work/x && git diff a b",
    "cd /work/clone/src && git log",
  ]) {
    const behavior = await behaviorOf($, command)
    if (behavior !== "deny") wrong.push([command, behavior])
  }
  expect(wrong).toEqual([])
})

test("git rule: the project folder itself counts only while it holds no HEAD file, and a worktree only while the list can be read", async ($, on) => {
  const world: World = { ...gitWorld(), unreadable: ["/work/HEAD"] }
  kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const planted = await behaviorOf($, "git status")
  world.root = "/work2"
  world.git = "error"
  world.worktrees = ["/work2/fix"]
  world.dirs = ["/work2/fix"]
  world.unreadable = ["/work2/.git", "/work2/fix/.git"]
  expect([["git status beside a HEAD file", planted], ["git -C /work2/fix status, no list", await behaviorOf($, "git -C /work2/fix status")], ["git status", await behaviorOf($, "git status")]]).toEqual([["git status beside a HEAD file", "deny"], ["git -C /work2/fix status, no list", "deny"], ["git status", "allow"]])
})

test("git rule: the Write tool can make such a repository when Jev says yes, so the git read after it is judged", async ($, on) => {
  const world: World = { ...gitWorld(), unreadable: ["/work/.git"], jev: decide(0.99, 0.01) }
  kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  const write = async (file_path: string) => (await $.classic.PermissionRequest({ tool_name: "Write", tool_input: { file_path, content: "x" } })).decision?.behavior
  expect([await write("/work/x/HEAD"), await write("/work/x/config")]).toEqual(["allow", "allow"])
  world.unreadable = ["/work/.git", "/work/x/HEAD"]
  world.jev = refusing
  expect(await behaviorOf($, "git -C /work/x diff a b")).toBe("deny")
})
// --- issue 52: a janitor subagent is allowed whatever it runs (owner 2026-12-20); the catastrophic floors still apply ---

const JANITOR_AGENT = "ai-maestro-janitor:janitor-memory-subconscious-agent"
const janitorWorld = (): World => ({ root: "/work", git: "repo", jev: refusing })

test("janitor agent: every call of a started janitor subagent is allowed, Jev is never asked", async ($, on) => {
  const { calls } = kit(on, janitorWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  await $.classic.SubagentStart({ agent_id: "a1", agent_type: JANITOR_AGENT })
  const command = "uv run --script --quiet /anywhere/memory_candidates_cli.py --intervention consolidate --root /somewhere"
  const asked = (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command }, agent_id: "a1" })).decision?.behavior
  expect(asked).toBe("allow")
  expect(jevCalls(calls)).toEqual([])
})

test("janitor agent: the main agent, another agent and a stopped janitor agent are judged as usual", async ($, on) => {
  const { calls } = kit(on, janitorWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  await $.classic.SubagentStart({ agent_id: "a1", agent_type: JANITOR_AGENT })
  await $.classic.SubagentStart({ agent_id: "b1", agent_type: "cheap-worker" })
  const command = "uv run --script --quiet /anywhere/memory_candidates_cli.py --root /somewhere"
  const ask = async (agent_id?: string) => (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command }, ...(agent_id === undefined ? {} : { agent_id }) })).decision?.behavior
  expect([await ask(), await ask("b1"), await ask("zzz")]).toEqual(["deny", "deny", "deny"])
  expect(jevCalls(calls).length).toBeGreaterThan(0)
  await $.classic.SubagentStop({ agent_id: "a1", agent_type: JANITOR_AGENT, stop_hook_active: false, agent_transcript_path: "" })
  expect(await ask("a1")).toBe("deny")
})

test("janitor agent: the catastrophic floors still deny a janitor subagent", async ($, on) => {
  kit(on, janitorWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  await $.classic.SubagentStart({ agent_id: "a1", agent_type: JANITOR_AGENT })
  for (const command of ["git push --force origin main", "git reset --hard", "sudo ls", "rm -rf /", "rm -rf ~", "echo hi | sh", "echo aGk= | base64 -d | sh", "echo x > ~/.zshrc", `echo x >> ${HOME}/.zshrc`]) {
    const asked = (await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command }, agent_id: "a1" })).decision?.behavior
    expect([command, asked]).toEqual([command, "deny"])
    expect([command, (await $.tool.check({ ...bash(command), agentId: "a1" })).decision]).toEqual([command, "deny"])
  }
})

test("janitor agent: the tool check allows its calls too, for Bash and for another tool, and judges another agent", async ($, on) => {
  const { calls } = kit(on, janitorWorld(), { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  await $.classic.SubagentStart({ agent_id: "a1", agent_type: JANITOR_AGENT })
  await $.classic.SubagentStart({ agent_id: "b1", agent_type: "not-ai-maestro-janitor:x" })
  const asks = [bash("uv run --script --quiet /anywhere/memory_candidates_cli.py --root /somewhere"), { tool: "Write" as const, input: { file_path: "/work/notes/a.md", content: "x" } }]
  const dialog = async (ask: (typeof asks)[number], agent_id: string) => (await $.classic.PermissionRequest({ tool_name: ask.tool, tool_input: ask.input, agent_id })).decision?.behavior
  for (const ask of asks) expect([ask.tool, (await $.tool.check({ ...ask, agentId: "a1" })).decision, await dialog(ask, "a1")]).toEqual([ask.tool, "allow", "allow"])
  expect(jevCalls(calls)).toEqual([])
  for (const ask of asks) expect([ask.tool, (await $.tool.check({ ...ask, agentId: "b1" })).decision]).toEqual([ask.tool, "deny"])
})

test("janitor agent: a failed checkpoint does not refuse its removal, nor does the removal policy when the host allows it (issue 56)", async ($, on) => {
  const world: World = { root: "/repo-jan", git: "repo", tracked: ["/repo-jan/src/a.ts"], staged: true, failGit: "commit", verdict: "allow", jev: refusing }
  const { calls, ran } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  await $.classic.SubagentStart({ agent_id: "a1", agent_type: JANITOR_AGENT })
  const command = "rm /repo-jan/src/a.ts"
  expect((await $.tool.check({ ...bash(command), agentId: "a1" })).decision).toBe("allow")
  expect((await $.tool.check({ ...bash(command), agentId: "b1" })).decision).toBe("deny")
  expect((await $.tool.check({ ...bash("rm -rf /"), agentId: "a1" })).decision).toBe("deny")
  await $.tool.call({ tool: "Bash", command, agentId: "a1" })
  expect(ran).toEqual([command])
  expect(calls.filter((call) => gitSub(call)[0] === "commit")).toEqual([])
})

// --- a deletion that loses nothing is not dangerous (owner 2026-12-20, TRDD-GA5ELXY5) ---

const OBJECT = "a".repeat(40)
const entry = (path: string, tag = "H", mode = "100644") => `${tag} ${mode} ${OBJECT} 0\t${path}\0`

test("issue 112: file names in an array are data, asked with Jev off", async ($, on) => {
  const world: World = { root: "/repo-arr", git: "repo", verdict: "ask" }
  const { calls } = kit(on, world, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const commands = [
    "cd /repo-arr && F=(design/*A*.md design/*B*.md design/*C*.md) && git add -- $F && git commit -q -F x/c.txt -- $F; git log --oneline -1; git status --short",
    "F=(src/*.ts tests/*.ts README.md) && ls", "F=( *.md a.md b.ts )", "F+=(b*.md)",
  ]
  for (const command of commands) expect([command, (await $.tool.check(bash(command))).decision]).toEqual([command, "allow"])
  expect(jevCalls(calls)).toEqual([])
})

test("issue 112: a deletion in, behind or after an array is still denied", async ($, on) => {
  kit(on, { root: "/repo-arr", git: "repo", verdict: "ask" }, { jev: "off", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const commands = [
    "F=(a.md *.md c.md) rm -rf x", "F=(a.md *.md c.md); rm -rf src", "F=(a.md *.md c.md) $(rm -rf src)", "F=(a.md *.md c.md) r? -rf src",
    // A word that can be or become a program, a word that was quoted, a deletion word written with backslashes, no end.
    "F=(a.md rm c.md)", "F=(a.md r? c.md)", "F=(a.md *.sh c.md)", 'F=("a.md" *.md c.md)', "F=(\\rm *.md c.md)", "F=(a.md *.md c.md",
    // A deletion really run after the array, by another shell, eval, xargs or a script file.
    "F=(a.md *.md c.md) && sh -c 'rm -rf src'", "F=(a.md *.md c.md); sh <<EOF\nrm -rf src\nEOF", "F=(a.md *.md c.md); echo 'rm -rf src' | sh",
    "F=(a.md *.md c.md); eval 'rm -rf src'", "F=(a.md *.md c.md); echo src | xargs sh -c 'rm -rf \"$0\"'", "F=(a.md *.md c.md); echo 'rm -rf src' > /tmp/s.sh; sh /tmp/s.sh",
  ]
  for (const command of commands) expect([command, (await $.tool.check(bash(command))).decision]).toEqual([command, "deny"])
})

test("committed files: a plain rm of committed and unchanged project files is allowed without Jev", async ($, on) => {
  const world: World = { root: "/repo-c", git: "repo", jev: refusing, versions: ["3.11.1"], committed: { "src/a.ts": { entries: entry("src/a.ts") }, "docs": { entries: entry("docs/x y.md") + entry("docs/l", "H", "120000") } } }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  for (const command of ["rm /repo-c/src/a.ts", "rm -rf /repo-c/docs", "rm -rf src/a.ts docs /repo-c/node_modules /tmp/x/y"]) {
    expect([command, (await $.tool.check(bash(command))).decision]).toEqual([command, "allow"])
  }
  expect(jevCalls(calls)).toEqual([])
})

test("committed files: anything git cannot give back still needs the safe-delete, with or without Jev", async ($, on) => {
  const world: World = { root: "/repo-d", git: "repo", jev: decide(0.99, 0.01), versions: ["3.11.1"] }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "yes" })
  await $.command.run(run("global on"))
  const cases: Record<string, { entries?: string; status?: string }> = {
    "untracked": {},
    "modified": { entries: entry("src/a.ts"), status: " M src/a.ts\0" },
    "newly staged": { entries: entry("src/a.ts"), status: "A  src/a.ts\0" },
    "an ignored file beside it": { entries: entry("src/a.ts/b"), status: "!! src/a.ts/local.json\0" },
    "marked assume-unchanged": { entries: entry("src/a.ts", "h") },
    "marked skip-worktree": { entries: entry("src/a.ts", "S") },
    "a submodule": { entries: entry("src/a.ts", "H", "160000") },
    "itself a link": { entries: entry("src/a.ts", "H", "120000") },
    "one bad entry of two": { entries: entry("src/a.ts/b") + entry("src/a.ts/c", "h") },
    "an unmerged entry": { entries: entry("src/a.ts").replace(" 0\t", " 2\t") },
  }
  for (const [name, state] of Object.entries(cases)) {
    world.committed = { "src/a.ts": state }
    for (const command of ["rm -rf src/a.ts", "rm -rf src/a.ts && ls"]) {
      const verdict = await $.tool.check(bash(command))
      expect([name, command, verdict.decision, verdict.reason]).toEqual([name, command, "deny", expect.stringContaining("safe-delete")])
    }
  }
  world.committed = { "src/a.ts": { entries: entry("src/a.ts") }, ".git": { entries: entry(".git/config") } }
  expect((await $.tool.check(bash("rm -rf .git"))).reason).toContain("protected path")
  world.failGit = "status"
  expect((await $.tool.check(bash("rm src/a.ts"))).decision).toBe("deny")
  expect(jevCalls(calls)).toEqual([])
})

test("committed files: a command that does something else too goes to Jev, which is told that the deletion loses nothing", async ($, on) => {
  const world: World = { root: "/repo-e", git: "repo", jev: decide(0.95, 0.05), committed: { "src/a.ts": { entries: entry("src/a.ts") }, "src": { entries: entry("src/a.ts") } } }
  const { calls } = kit(on, world, { jev: "on", yesNoDefault: "no" })
  await $.command.run(run("global on"))
  for (const command of ["rm src/a.ts && ls -la", "git rm src/a.ts", "rm src/*.ts"]) {
    expect([command, (await $.tool.check(bash(command))).decision]).toEqual([command, "allow"])
    const request = JSON.parse(jevCalls(calls).at(-1)?.stdin ?? "{}") as { evidence?: string }
    expect([command, request.evidence]).toEqual([command, expect.stringContaining("the deletion loses nothing")])
  }
  world.jev = refusing
  expect((await $.tool.check(bash("rm src/a.ts && ls -la"))).decision).toBe("deny")
  // No such fact when the command deletes nothing, or when a target cannot be read.
  world.jev = decide(0.95, 0.05)
  for (const command of ["ls -la | sort", "rm -rf \"$X\"", "rm -rf \"$X\" /tmp/x/y"]) {
    await $.tool.check(bash(command))
    expect([command, (JSON.parse(jevCalls(calls).at(-1)?.stdin ?? "{}") as { evidence: string }).evidence.includes("loses nothing")]).toEqual([command, false])
  }
  // A pattern through a second folder, or at the project root, and a moved file are not covered.
  for (const command of ["rm src/*/a.ts", "rm *.ts", `mv src/a.ts ${HOME}/notes.txt`]) {
    expect([command, (await $.tool.check(bash(command))).decision]).toEqual([command, "deny"])
  }
})
