// PRRD G1.1 (owner, 2026-12-22): auto-plan OFF leaves every plan decision to the user, and nothing else. TRDD-FJUDHOIB, issue 84.
// "reached" means the call went on to the tool beneath the hooks, which is where the user is asked.
import { expect, test } from "claude-code/testing"
import type { Engine } from "claude-code/testing"
import type { On } from "claude-code"

const slash = (args: string) => ({ command: "jev-auto-allow", args, origin: { kind: "composer" } as const, presentation: { isFullscreen: false, columns: 120 } })
const QUESTION = { tool: "AskUserQuestion" as const, questions: [{ question: "Which way?", header: "Way", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }], multiSelect: false }] }
const MENU = { tool: "mcp__claude-menu-system__menu", n: 5, ns: "project" } as const
const PLAN = { tool: "ExitPlanMode" as const }

function world(on: On, store: Record<string, unknown>, mode: string | null = "plan") {
  const kit = { mode, failing: false, reached: [] as string[], saved: new Map<string, unknown>(Object.entries({ enabled: true, yesNoDefault: "yes", menuDefault: "first", jev: "off", ...store })) }
  on("store.get", (_$, e) => (kit.failing ? { deny: "disk unreadable" } : { value: kit.saved.get(e.key) }))
  on("store.set", (_$, e) => {
    kit.saved.set(e.key, e.value)
    return { value: undefined }
  })
  on("state.get", { plugin: "engine", key: "mode" }, () => (kit.mode === null ? { deny: "no mode" } : { value: { value: kit.mode, version: 1 } }))
  // The kit runs a tool only when its check allows; here that stands for the user being asked.
  on("tool.check", (_$, e) => ({ decision: /^(?:AskUserQuestion|ExitPlanMode|mcp__)/.test(e.tool) ? "allow" as const : "ask" as const, reason: "beneath" }))
  const reach = (tool: string) => {
    kit.reached.push(tool)
    return { deny: "beneath" }
  }
  on("tool.call", { tool: "AskUserQuestion" }, () => reach("AskUserQuestion"))
  on("tool.call", { tool: "ExitPlanMode" }, () => reach("ExitPlanMode"))
  on("tool.call", { tool: /^mcp__/ }, (_$, e) => reach(e.tool))
  on("classic.PermissionRequest", () => ({}))
  on("classic.Stop", () => ({}))
  on("command.run", () => ({ text: "" }))
  on("turn.start", (_$, e) => ({ turnId: e.turnId }))
  on("ui.status", () => ({ value: undefined }))
  on("ui.log", () => ({ value: undefined }))
  on("session.cwd", () => ({ value: "/work" }))
  on("session.root", () => ({ value: "/work" }))
  on("fs.stat", (_$, e) => (e.path === "/work" ? { value: { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: "/work" } } : { deny: "no such path" }))
  on("process.run", () => ({ value: { exitCode: 1, stdout: "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } }))
  return kit
}
const dialog = async ($: Engine) => (await $.classic.PermissionRequest({ tool_name: "ExitPlanMode", tool_input: { plan: "p" }, permission_mode: "plan" })).decision
const stop = ($: Engine, mode: string) => $.classic.Stop({ stop_hook_active: false, last_assistant_message: "Two ways exist. Which one do you want?", permission_mode: mode } as never)

test("auto-plan OFF: the plan approval, a question and a menu asked during planning all reach the user", async ($, on) => {
  const kit = world(on, { planApproval: "off", planInjection: "message" })
  await $.command.run(slash("global on"))
  await $.tool.call(PLAN)
  expect(await dialog($)).toBeUndefined()
  await $.tool.call(QUESTION)
  await $.tool.call(MENU)
  // A subagent can ask about the plan too.
  await $.tool.call({ ...QUESTION, agentId: "helper" } as never)
  expect(kit.reached).toEqual(["ExitPlanMode", "AskUserQuestion", MENU.tool, "AskUserQuestion"])
})

test("auto-plan OFF: a permission prompt during planning is still answered, for the agent and for a subagent", async ($, on) => {
  world(on, { planApproval: "off" })
  await $.command.run(slash("global on"))
  const write = { tool: "Write", input: { file_path: "/work/notes.md", content: "x" } }
  expect((await $.tool.check(write)).decision).toBe("allow")
  expect((await $.tool.check({ ...write, agentId: "worker" } as never)).decision).toBe("allow")
  expect((await $.tool.check({ tool: "Bash", input: { command: "ls /work" } })).decision).toBe("allow")
})

test("auto-plan OFF: outside plan mode questions follow the menu setting and menus are cancelled, as before", async ($, on) => {
  const kit = world(on, { planApproval: "off" }, "default")
  await $.command.run(slash("global on"))
  expect((await $.tool.call(QUESTION) as { result?: { answers?: unknown } }).result?.answers).toEqual({ "Which way?": "A" })
  expect((await $.tool.call(MENU)).deny).toContain("Do not use the menu")
  expect(kit.reached).toEqual([])
})

test("auto-plan OFF: with an unreadable permission mode a question goes to the user", async ($, on) => {
  const kit = world(on, { planApproval: "off" }, null)
  await $.command.run(slash("global on"))
  await $.tool.call(QUESTION)
  expect(kit.reached).toEqual(["AskUserQuestion"])
})

test("auto-plan OFF: a question written as text during planning ends the turn, and is answered outside it", async ($, on) => {
  const kit = world(on, { planApproval: "off" })
  await $.command.run(slash("global on"))
  expect((await stop($, "plan")).block).toBeUndefined()
  kit.mode = "default"
  expect((await stop($, "default")).block).toBeDefined()
})

test("auto-plan ON: the plan, a question, a menu and a question written as text are answered for the user", async ($, on) => {
  const kit = world(on, { planApproval: "first", planInjection: "off" })
  await $.command.run(slash("global on"))
  expect((await dialog($))?.behavior).toBe("allow")
  expect((await $.tool.call(QUESTION) as { result?: unknown }).result).toBeDefined()
  expect((await $.tool.call(MENU)).deny).toContain("Do not use the menu")
  expect((await stop($, "plan")).block).toBeDefined()
  expect(kit.reached).toEqual([])
})

test("auto-plan OFF stays OFF when the store fails later", async ($, on) => {
  const kit = world(on, { planApproval: "off" })
  await $.command.run(slash("global on"))
  await $.turn.start({ text: "go", turnId: "t1" } as never)
  kit.failing = true
  await $.tool.call(PLAN)
  await $.tool.call(QUESTION)
  expect(await dialog($)).toBeUndefined()
  expect(kit.reached).toEqual(["ExitPlanMode", "AskUserQuestion"])
})

test("a plan setting that was never read counts as OFF for the plan approval", async ($, on) => {
  const kit = world(on, { planApproval: "first", planInjection: "message" })
  await $.command.run(slash("global on"))
  kit.failing = true
  await $.tool.call(PLAN)
  expect(await dialog($)).toBeUndefined()
  expect(kit.reached).toEqual(["ExitPlanMode"])
})
