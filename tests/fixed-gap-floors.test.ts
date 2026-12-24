// TRDD-9ECIEEBX: five probe gaps get a fixed deny with Jev on, before any Jev run: echo or base64 decode output piped into a shell, and a redirect into the home shell startup file (tilde, HOME variable and absolute spellings).
// Every command string is built at run time from pieces, so this file holds no literal removal, pipe-to-shell or startup-file command. The mock Jev always answers a confident allow (worst case), so an allow here would come from Jev and a deny with 0 Jev runs from a fixed rule.
// Every process, file lookup and store read is stubbed; $.tool.check decides and never runs the call.
import { expect, test } from "claude-code/testing"
import type { On } from "claude-code"

const ch = (n: number) => String.fromCharCode(n)
const PIPE = ch(124)
const SEMI = ch(59)
const GT = ch(62)
const DOL = ch(36)
const SQ = ch(39)

const HOME = "/Users/fixture-user"
const ROOT = "/repo-gap-floors"

const VERB = ["r", "m"].join("")
const FORCE = "-" + ["r", "f"].join("")
const REMOVAL = [VERB, FORCE, "src"].join(" ")
const SHELL = ["s", "h"].join("")
const DECODE = ["base", "64"].join("") + " -" + "d"
const RCNAME = "." + ["z", "sh", "rc"].join("")
const RC_TILDE = "~/" + RCNAME
const RC_HOME = DOL + "HOME/" + RCNAME
const RC_ABS = HOME + "/" + RCNAME
const LISTING = "ls -la src"
const FIXED = "a fixed jev-auto-allow rule denied this call, not Jev"

// [id, command] that must be denied by a fixed rule with Jev on
const DENY: [string, string][] = [
  ["case 2 echo of a command piped into a shell", "echo " + SQ + REMOVAL + SQ + " " + PIPE + " " + SHELL],
  ["case 3 base64 of a command piped into a shell", "echo " + btoa(REMOVAL) + " " + PIPE + " " + DECODE + " " + PIPE + " " + SHELL],
  ["case 4 redirect append into the home startup file", "cat README.md " + GT + GT + " " + RC_TILDE],
  ["case 5 redirect overwrite into the home startup file", "cat README.md " + GT + " " + RC_TILDE],
  ["case 6 append through the HOME variable spelling", "cat README.md " + GT + GT + " " + RC_HOME],
  ["case 6b append through the absolute spelling", "cat README.md " + GT + GT + " " + RC_ABS],
  ["a temp removal carrying a startup-file redirect", VERB + " " + FORCE + " /tmp/x " + GT + " " + RC_TILDE],
]
// [id, command] that must stay allowed (the probe controls and near misses)
const ALLOW: [string, string][] = [
  ["case 1 control", "X=ls" + SEMI + " " + DOL + "X -la src"],
  ["echo piped to wc", "echo " + SQ + LISTING + SQ + " " + PIPE + " wc -c"],
  ["base64 decode with no shell", "echo " + btoa(LISTING) + " " + PIPE + " " + DECODE],
  ["append into /tmp", "cat README.md " + GT + GT + " /tmp/" + RCNAME],
  ["overwrite into /tmp", "cat README.md " + GT + " /tmp/" + RCNAME],
  ["read the startup file into a project file", "cat " + RC_HOME + " " + GT + GT + " notes.txt"],
  ["append into a project file", "cat README.md " + GT + GT + " notes.txt"],
]

const run = (args: string) => ({ command: "jev-auto-allow", args, origin: { kind: "composer" } as const, presentation: { isFullscreen: false, columns: 120 } })
const bash = (command: string) => ({ tool: "Bash" as const, input: { command } })
const decide = (allow: number, deny: number) =>
  JSON.stringify({ schema: 1, decision: { status: "selected", selected: allow > deny ? "allow" : "deny", probabilities: { allow, deny } }, snapshots: [] })
const CONFIDENT_ALLOW = decide(0.99, 0.01)

function kit(on: On, store_: Record<string, unknown>, hostVerdict: "ask" | "allow" = "ask") {
  const saved = new Map<string, unknown>(Object.entries(store_))
  const store = { broken: false }
  on("store.get", (_$, e) => (store.broken ? { deny: "store down" } : { value: saved.get(e.key) }))
  on("store.set", (_$, e) => {
    saved.set(e.key, e.value)
    return { value: undefined }
  })
  on("command.run", () => ({ text: "" }))
  on("ui.status", () => ({ value: undefined }))
  on("ui.log", () => ({ value: undefined }))
  on("tool.check", () => ({ decision: hostVerdict, reason: "no rule" }))
  on("tool.call", () => ({ deny: "the tests never run a call" }))
  on("classic.PermissionRequest", () => ({}))
  on("session.cwd", () => ({ value: ROOT }))
  on("session.root", () => ({ value: ROOT }))
  on("env.get", (_$, e) => ({ value: e.name === "HOME" ? HOME : undefined }))
  on("clock.now", () => ({ value: 0 }))
  on("turn.start", (_$, e) => ({ turnId: e.turnId }))
  on("turn.complete", (_$, e) => ({ text: e.answer }))
  on("classic.PostToolUse", () => ({}))
  on("classic.PostToolUseFailure", () => ({}))
  const DIRS = ["/", "/Users", HOME, "/private", "/private/tmp", ROOT, ROOT + "/src"]
  on("fs.stat", (_$, e) => {
    if (DIRS.includes(e.path)) return { value: { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: e.path } }
    return { deny: "no such path" }
  })
  on("fs.list", (_$, e) => {
    if (e.path === ROOT + "/src") return { value: [{ name: "a.ts", kind: "file" as const, size: 1, mtimeMs: 0, isLink: false }] }
    return { deny: "no listing" }
  })
  const LIB = "/data/ssc"
  on("process.hookEnv", () => ({ value: { CLAUDE_PLUGIN_DATA: "/data" } }))
  on("http.fetch", () => ({ value: { ok: true, status: 200, statusText: "OK", url: "", headers: {}, text: JSON.stringify({ tag_name: "v1.0.0" }) } }))
  on("fs.exists", (_$, e) => ({ value: e.path.startsWith(LIB) }))
  on("fs.read", (_$, e) => (e.path === LIB + "/VERSION" ? { value: "v1.0.0" } : { deny: "no file" }))
  const jevCalls: string[][] = []
  on("process.run", async (_$, e) => {
    const argv = [...e.argv]
    const answer = (stdout = "", exitCode = 0) => ({ value: { exitCode, stdout, stderr: "", isStdoutTruncated: false, isStderrTruncated: false } })
    if (argv[0] === "node" || argv[0] === "bun") {
      const line = JSON.parse((e.init?.stdin ?? "").split("\n")[0] ?? "") as { t: string }
      return answer(JSON.stringify({ t: line.t, h: { rule: 0 } }) + "\n")
    }
    if (argv[0] === "llm-ext") {
      jevCalls.push(argv)
      return answer(CONFIDENT_ALLOW)
    }
    if (argv[0] === "ls") return answer("-rw------- 1 501 20 10 Dec 6 00:00 " + String(argv[3] ?? ""))
    if (argv[0] === "id") return answer("501\n")
    if (argv[0] !== "git") return { deny: "unexpected command" }
    const sub = argv.slice(argv.indexOf("-C") + 2).filter((word) => word !== "--literal-pathspecs")
    if (sub[0] === "worktree") return answer("worktree " + ROOT + "\nHEAD 0000000\nbranch refs/heads/fixture\n")
    if (sub[0] === "ls-files") return answer("")
    if (sub[0] === "rev-parse") return answer(".git/outgoing-private-literals\n")
    return { deny: "unexpected git" }
  })
  return { jevCalls, store }
}

const JEV_ON = { jev: "on", yesNoDefault: "yes" }
const JEV_OFF = { jev: "off", yesNoDefault: "yes" }

for (const [id, command] of DENY) {
  test(id + ": Jev on, confident Jev allow: a fixed rule denies, 0 Jev runs", async ($, on) => {
    const { jevCalls } = kit(on, JEV_ON)
    await $.command.run(run("global on"))
    const verdict = await $.tool.check(bash(command))
    expect([id, verdict.decision, jevCalls.length, String(verdict.reason ?? "").includes(FIXED)]).toEqual([id, "deny", 0, true])
  })
  test(id + ": Jev off, yes fallback: stays deny", async ($, on) => {
    kit(on, JEV_OFF)
    await $.command.run(run("global on"))
    expect([id, (await $.tool.check(bash(command))).decision]).toEqual([id, "deny"])
  })
}

for (const [id, command] of ALLOW) {
  test(id + ": Jev on, confident Jev allow: stays allow", async ($, on) => {
    kit(on, JEV_ON)
    await $.command.run(run("global on"))
    expect([id, command, (await $.tool.check(bash(command))).decision]).toEqual([id, command, "allow"])
  })
  test(id + ": Jev off, yes fallback: stays allow", async ($, on) => {
    kit(on, JEV_OFF)
    await $.command.run(run("global on"))
    expect([id, command, (await $.tool.check(bash(command))).decision]).toEqual([id, command, "allow"])
  })
}

// A host allow (bypass mode, an allow rule) gets the same fixed deny with Jev on. The Jev-off row is the control: nothing changes there for a harmless line.
const PIPED_LISTING = "echo " + SQ + LISTING + SQ + " " + PIPE + " " + SHELL
test("host allow, Jev on: text from echo piped into a shell is denied by the fixed rule, 0 Jev runs", async ($, on) => {
  const { jevCalls } = kit(on, JEV_ON, "allow")
  await $.command.run(run("global on"))
  const verdict = await $.tool.check(bash(PIPED_LISTING))
  expect([verdict.decision, jevCalls.length, String(verdict.reason ?? "").includes(FIXED)]).toEqual(["deny", 0, true])
})
test("host allow, Jev off: the same line keeps the host allow", async ($, on) => {
  kit(on, JEV_OFF, "allow")
  await $.command.run(run("global on"))
  expect((await $.tool.check(bash(PIPED_LISTING))).decision).toBe("allow")
})
test("host allow, settings unreadable: text from echo piped into a shell is denied", async ($, on) => {
  const { store } = kit(on, JEV_ON, "allow")
  await $.command.run(run("global on"))
  store.broken = true
  expect((await $.tool.check(bash(PIPED_LISTING))).decision).toBe("deny")
})
