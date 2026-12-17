// TRDD-URD7ZJUY: while jev-auto-allow is on, a call of the menu tool of the claude-menu-system mod is cancelled
// before any pane opens and the agent is told to decide itself; off, the call goes on to the menu mod.
import { expect, mock, test } from "claude-code/testing"
import type { On } from "claude-code"
import { MENU_CANCEL_MESSAGE, MENU_TOOL_NAME, menuCatchCancels } from "../hooks/logic.js"

const MINUTE = 60_000
// STORE_READ_TIMEOUT_MS of hooks/register.tsx, mirrored: no test imports the mod entry module, and register.tsx exports only register.
const STORE_READ_TIMEOUT_MS = 2 * MINUTE
// The engine drops a tool.call hook whose $ calls held it 20 minutes.
const ENGINE_LIMIT_MS = 20 * MINUTE
// A promise still pending reads as PENDING, so a hook that did not answer fails its test instead of hanging it.
const PENDING = Symbol("pending")
const settled = <T>(promise: Promise<T>): Promise<T | typeof PENDING> => Promise.race([promise, Promise.resolve(PENDING)])
const slash = (args: string) => ({ command: "jev-auto-allow", args, origin: { kind: "composer" } as const, presentation: { isFullscreen: false, columns: 120 } })

// Pinned literally, so a change of either fails here: the name is the contract of the menu mod (its docs/cancel-contract.md, seen live as the name a hook sees), the text the owner order of 2026-12-17.
const REAL_NAME = "mcp__claude-menu-system__menu"
const OWNER_TEXT = "jev-auto-allow: the user is not asked while this mod is on. Do not use the menu. Decide yourself from verified facts, say which option you chose and why, and continue."
// A call as the model makes it: n is the template number, ns where the template lives (docs/cancel-contract.md of claude-menu-system).
const MENU_CALL = { tool: REAL_NAME, n: 5, ns: "project" } as const
const QUESTION = { tool: "AskUserQuestion" as const, questions: [{ question: "Pick one", header: "Pick", options: [{ label: "A", description: "a" }], multiSelect: false }] }
// What the menu mod answers for a pick; a call that comes back with it went on to the menu mod.
const PICKED = { status: "answered", action_id: "a", key: "1", label: "A", menu: 5 }

// The store (failing on demand, or holding the next read of holdKey for holdMs on the mocked clock), this session copy of the switch ($.state key enabled, hanging on demand), the permission check beneath, the menu mod as a stub beneath the hooks, and the silent API calls.
function world(on: On, sleep?: (ms: number) => Promise<void>) {
  const kit = { saved: new Map<string, unknown>(), failing: false, holdKey: "enabled", holdMs: 0, hangState: false, logs: [] as string[], reached: [] as string[] }
  on("store.get", async (_$, e) => {
    if (kit.failing) return { deny: "disk unreadable" }
    if (sleep !== undefined && e.key === kit.holdKey && kit.holdMs > 0) {
      const ms = kit.holdMs
      kit.holdMs = 0
      await sleep(ms)
    }
    return { value: kit.saved.get(e.key) }
  })
  on("store.set", (_$, e) => {
    kit.saved.set(e.key, e.value)
    return { value: undefined }
  })
  on("state.get", async (_$, e, next) => {
    if (kit.hangState && e.key === "enabled") await new Promise<never>(() => {})
    return next(e)
  })
  // The kit reaches a tool.call stub only when tool.check allows.
  on("tool.check", () => ({ decision: "allow" as const, reason: "beneath" }))
  // Every MCP tool, the menu tool among them, as a stub beneath the hooks: reached means the call went on.
  on("tool.call", { tool: /^mcp__/ }, (_$, e) => {
    kit.reached.push(e.tool)
    return { result: PICKED }
  })
  on("tool.call", { tool: "AskUserQuestion" }, () => {
    kit.reached.push("AskUserQuestion")
    return { deny: "beneath" }
  })
  on("command.run", () => ({ text: "" }))
  on("ui.status", () => ({ value: undefined }))
  on("ui.log", (_$, e) => {
    kit.logs.push(e.text)
    return { value: undefined }
  })
  return kit
}
const cancelLines = (logs: string[]) => logs.filter((line) => line.includes(`menu cancelled: a call of ${REAL_NAME}`)).length

test("the tool name and the deny text are the ones the menu mod and the owner order name", () => {
  expect(MENU_TOOL_NAME).toBe(REAL_NAME)
  expect(MENU_CANCEL_MESSAGE).toBe(OWNER_TEXT)
})

test("while on, a menu call by its real name is cancelled with the signed text, in the main loop and a subagent, before the menu mod runs", async ($, on) => {
  const kit = world(on)
  await $.command.run(slash("on"))
  const main = await $.tool.call(MENU_CALL)
  const sub = await $.tool.call({ ...MENU_CALL, agentId: "a1" })
  expect([main.deny, sub.deny]).toEqual([OWNER_TEXT, OWNER_TEXT])
  expect(kit.reached).toEqual([])
  // One log line per cancel.
  expect(cancelLines(kit.logs)).toBe(2)
})

test("never switched on (off by default), a menu call goes on to the menu mod untouched", async ($, on) => {
  const kit = world(on)
  const answer = await $.tool.call(MENU_CALL)
  expect([answer.deny, answer.result]).toEqual([undefined, PICKED])
  // The name the menu mod gets is the real one.
  expect(kit.reached).toEqual([REAL_NAME])
  expect(cancelLines(kit.logs)).toBe(0)
})

test("switched on, then off, a menu call goes on to the menu mod untouched", async ($, on) => {
  const kit = world(on)
  await $.command.run(slash("on"))
  await $.command.run(slash("off"))
  const answer = await $.tool.call(MENU_CALL)
  expect([answer.deny, answer.result]).toEqual([undefined, PICKED])
  expect(kit.reached).toEqual([REAL_NAME])
  expect(cancelLines(kit.logs)).toBe(0)
})

test("on here, but saved off by another session: the saved switch wins and a menu call goes on", async ($, on) => {
  const kit = world(on)
  await $.command.run(slash("on"))
  kit.saved.set("enabled", false)
  const answer = await $.tool.call(MENU_CALL)
  expect([answer.deny, answer.result]).toEqual([undefined, PICKED])
  expect(kit.reached).toEqual([REAL_NAME])
})

for (const last of ["on", "off", "never"] as const) {
  test(`an unreadable store, last known ${last}: a menu call gets the answer a question gets`, async ($, on) => {
    const kit = world(on)
    if (last !== "never") await $.command.run(slash("on"))
    if (last === "off") await $.command.run(slash("off"))
    kit.failing = true
    const question = await $.tool.call(QUESTION)
    const menu = await $.tool.call(MENU_CALL)
    // The question hook cancels exactly when the mod was last on; the menu hook must agree.
    const questionCancelled = question.deny?.startsWith("jev-auto-allow: menu cancelled") === true
    expect([questionCancelled, menu.deny]).toEqual(last === "on" ? [true, OWNER_TEXT] : [false, undefined])
    expect(kit.reached).toEqual(last === "on" ? [] : ["AskUserQuestion", REAL_NAME])
  })
}

test("while on, a tool whose name only resembles the menu tool is not cancelled", async ($, on) => {
  const kit = world(on)
  await $.command.run(slash("on"))
  const others = ["mcp__other-plugin__menu", "mcp__claude-menu-system__menu_extra", "mcp__claude-menu-system__show"] as const
  for (const tool of others) {
    const answer = await $.tool.call({ tool, n: 5 })
    expect([tool, answer.deny]).toEqual([tool, undefined])
  }
  expect(kit.reached).toEqual([...others])
  expect(cancelLines(kit.logs)).toBe(0)
})

for (const last of ["on", "off"] as const) {
  test(`a menu call whose saved-switch read hangs is answered at the store-read bound, last known ${last}`, async ($, on) => {
    // TRDD-6TKUAWVQ: the hung read throws at 2 minutes and the switch comes from this session copy, so the answer comes then, not at the 18-minute deadline.
    const clock = mock.clock(on)
    const kit = world(on, (ms) => clock.sleep(ms))
    await $.command.run(slash("on"))
    if (last === "off") await $.command.run(slash("off"))
    kit.holdMs = ENGINE_LIMIT_MS + MINUTE
    const call = $.tool.call(MENU_CALL)
    await clock.settle()
    await clock.advance(STORE_READ_TIMEOUT_MS + MINUTE)
    await clock.settle()
    const answer = await settled(call)
    expect(answer).not.toBe(PENDING)
    expect((answer as { deny?: string }).deny).toBe(last === "on" ? OWNER_TEXT : undefined)
    expect(kit.reached).toEqual(last === "on" ? [] : [REAL_NAME])
    expect(kit.logs.some((line) => line.includes("18-minute deadline"))).toBe(false)
    await clock.advance(ENGINE_LIMIT_MS)
  })
}

test("a menu call whose switch reads hang past the deadline is cancelled at the deadline when the mod was last on", async ($, on) => {
  // The saved-switch read is held past the store-read bound, and this session copy, read next, never answers: only the 18-minute deadline can answer, from the last known switch.
  const clock = mock.clock(on)
  const kit = world(on, (ms) => clock.sleep(ms))
  await $.command.run(slash("on"))
  kit.holdMs = ENGINE_LIMIT_MS + MINUTE
  kit.hangState = true
  const call = $.tool.call(MENU_CALL)
  await clock.settle()
  await clock.advance(STORE_READ_TIMEOUT_MS + MINUTE)
  await clock.settle()
  expect(await settled(call)).toBe(PENDING)
  await clock.advance(16 * MINUTE)
  await clock.settle()
  const answer = await settled(call)
  expect(answer).not.toBe(PENDING)
  expect((answer as { deny?: string }).deny).toBe(OWNER_TEXT)
  expect(kit.reached).toEqual([])
  expect(kit.logs.some((line) => line.includes(`the switch check of a ${REAL_NAME} call ran past its 18-minute deadline; the call was cancelled`))).toBe(true)
  // The abandoned work logs no cancel of its own.
  expect(cancelLines(kit.logs)).toBe(0)
})

// The .catch of the menu hook (TRDD-URD7ZJUY): a failed hook cancels the call only while the mod was last known on; off or never read, the call goes on; a hook that already passed the call on keeps that verdict. WHY the decision is tested and not a thrown hook: no test makes the handler run (every $ call of the body is guarded, a failed log is dropped by the engine, a hook beneath that throws is skipped by the engine, and a timer value from a test is wrapped by the engine).
test("a failed menu hook cancels only while the mod was last known on, and keeps a call it already passed on", () => {
  const cases: Array<[boolean, boolean | null, boolean]> = [
    [false, true, true],
    [false, false, false],
    [false, null, false],
    [true, true, false],
    [true, false, false],
    [true, null, false],
  ]
  expect(cases.map(([called, last]) => [called, last, menuCatchCancels(called, last)])).toEqual(cases)
})
