// TRDD-6TKUAWVQ: with the mod on and every store read hung (never settling), the hooks that have no engine cap on a hung $ call must still settle on the mocked clock, at the store-read bound of hooks/register.tsx.
// WHY two bounds for Stop, SubagentStop, turn.complete and sendRetry: they read the switch through isOnNow, which reads the saved switch twice in a row (isOnSafe, then readSavedSwitch), each read bounded on its own, so a fully hung store holds them about 2 x STORE_READ_TIMEOUT_MS. session.start and turn.start stop at the first bounded read (loadSettings throws, tryLoad contains it).
// prompt.submit reads no store key at all (cancelRetry and one state update), so it settles with no clock move.
import { expect, mock, test } from "claude-code/testing"
import type { On } from "claude-code"

const MINUTE = 60_000
// STORE_READ_TIMEOUT_MS of hooks/register.tsx, mirrored: register.tsx exports only register.
const STORE_READ_TIMEOUT_MS = 2 * MINUTE
const SECOND = 1000
const CONTINUE = /^Automatic message from jev-auto-allow, not from the user\. The last turn stopped on an API error\./
const run = (args: string) => ({ command: "jev-auto-allow", args, origin: { kind: "composer" } as const, presentation: { isFullscreen: false, columns: 120 } })
const stopped = (last_assistant_message: string, more: object = {}) => ({ stop_hook_active: false, last_assistant_message, background_tasks: [], session_crons: [], ...more })
const done = (reason: "answer" | "error") => ({ answer: "", durationMs: 1, isAborted: false, turnId: "t", reason })
const start = { surface: "terminal", isInteractive: true, cwd: "/work" } as const

// hang: every store read from then on never settles. sent: the continue prompts the retry timer submitted.
function kit(on: On) {
  const clock = mock.clock(on)
  const world = { hang: false, logs: [] as string[], sent: [] as string[] }
  const saved = new Map<string, unknown>([["enabled", true], ["yesNoDefault", "yes"], ["jev", "off"]])
  on("store.get", async (_$, e) => {
    if (world.hang) await new Promise<never>(() => {})
    return { value: saved.get(e.key) }
  })
  on("store.set", (_$, e) => {
    saved.set(e.key, e.value)
    return { value: undefined }
  })
  on("classic.Stop", () => ({}))
  on("classic.SubagentStop", () => ({}))
  on("classic.StopFailure", () => ({}))
  on("session.start", () => ({ cwd: "/work" }))
  on("turn.start", (_$, e) => ({ turnId: e.turnId }))
  on("turn.complete", (_$, e) => ({ text: e.answer }))
  on("prompt.submit", (_$, e) => {
    if (CONTINUE.test(e.text)) world.sent.push(e.text)
    return { text: e.text }
  })
  on("command.register", () => ({ value: { command: "jev-auto-allow" } }))
  on("tool.register", () => ({ value: { tool: "mcp__jev-auto-allow__self_test_mode" } }))
  on("ui.open", () => ({ value: { isPlaced: true } }))
  on("command.run", () => ({ text: "" }))
  on("ui.status", () => ({ value: undefined }))
  on("ui.log", (_$, e) => {
    world.logs.push(e.text)
    return { value: undefined }
  })
  return { clock, world }
}

// A hook call whose settling the test can see without awaiting it.
function watch<T>(promise: Promise<T>) {
  const seen = { done: false, value: undefined as T | undefined }
  void promise.then((value) => {
    seen.done = true
    seen.value = value
  })
  return seen
}

test("classic.Stop with a question to the person settles after two store-read bounds and keeps the turn going", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.hang = true
  const stop = watch($.classic.Stop(stopped("Shall I continue?")))
  await clock.settle()
  expect(stop.done).toBe(false)
  await clock.advance(STORE_READ_TIMEOUT_MS + SECOND)
  await clock.settle()
  // The second read of isOnNow is under way.
  expect(stop.done).toBe(false)
  await clock.advance(STORE_READ_TIMEOUT_MS + SECOND)
  await clock.settle()
  expect(stop.done).toBe(true)
  // Unreadable switch: the session copy (on) decides, so the question is answered with a block.
  expect((stop.value as { block?: unknown }).block).toBeDefined()
})

test("classic.SubagentStop with a question to the person settles after two store-read bounds and keeps the subagent going", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.hang = true
  const stop = watch($.classic.SubagentStop(stopped("Shall I continue?", { agent_id: "sub", agent_type: "general-purpose" }) as never))
  await clock.settle()
  expect(stop.done).toBe(false)
  await clock.advance(STORE_READ_TIMEOUT_MS + SECOND)
  await clock.settle()
  expect(stop.done).toBe(false)
  await clock.advance(STORE_READ_TIMEOUT_MS + SECOND)
  await clock.settle()
  expect(stop.done).toBe(true)
  expect((stop.value as { block?: unknown }).block).toBeDefined()
})

test("turn.start settles at the store-read bound and logs the load failure", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.hang = true
  const turn = watch($.turn.start({ text: "go", turnId: "t1" }))
  await clock.settle()
  expect(turn.done).toBe(false)
  await clock.advance(STORE_READ_TIMEOUT_MS + SECOND)
  await clock.settle()
  expect(turn.done).toBe(true)
  expect((turn.value as { turnId?: string }).turnId).toBe("t1")
  expect(world.logs.some((text) => text.includes("could not be loaded") && text.includes("2-minute limit"))).toBe(true)
})

test("turn.complete after an API error settles after two store-read bounds and still arms the continue prompt", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  await $.turn.start({ text: "fix the bug", turnId: "t" })
  world.hang = true
  await $.classic.StopFailure({ error: "overloaded" })
  const complete = watch($.turn.complete(done("error")))
  await clock.settle()
  expect(complete.done).toBe(false)
  await clock.advance(STORE_READ_TIMEOUT_MS + SECOND)
  await clock.settle()
  expect(complete.done).toBe(false)
  await clock.advance(STORE_READ_TIMEOUT_MS + SECOND)
  await clock.settle()
  expect(complete.done).toBe(true)
  expect((complete.value as { text?: string }).text).toBe("")
  // Unreadable switch: the session copy (on) decides, so the retry was armed: with the store readable again, one continue prompt goes out a minute later.
  world.hang = false
  await clock.advance(MINUTE)
  await clock.settle()
  expect(world.sent.length).toBe(1)
})

test("session.start settles at the store-read bound and logs the load failure", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.hang = true
  const session = watch($.session.start(start))
  await clock.settle()
  expect(session.done).toBe(false)
  await clock.advance(STORE_READ_TIMEOUT_MS + SECOND)
  await clock.settle()
  expect(session.done).toBe(true)
  expect((session.value as { cwd?: string }).cwd).toBe("/work")
  expect(world.logs.some((text) => text.includes("could not be loaded") && text.includes("2-minute limit"))).toBe(true)
})

test("prompt.submit settles with the store hung and no clock move, because it reads no store key", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.hang = true
  const prompt = watch($.prompt.submit({ text: "go on", wait: false, origin: { kind: "composer" } }))
  await clock.settle()
  expect(prompt.done).toBe(true)
})

test("the sendRetry timer path settles after two store-read bounds and sends the continue prompt", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  await $.turn.start({ text: "fix the bug", turnId: "t" })
  await $.classic.StopFailure({ error: "overloaded" })
  await $.turn.complete(done("error"))
  world.hang = true
  // The 1-minute wait ends: sendRetry starts and reads the switch from the hung store.
  await clock.advance(MINUTE)
  await clock.settle()
  expect(world.sent.length).toBe(0)
  await clock.advance(STORE_READ_TIMEOUT_MS + SECOND)
  await clock.settle()
  expect(world.sent.length).toBe(0)
  await clock.advance(STORE_READ_TIMEOUT_MS + SECOND)
  await clock.settle()
  // Unreadable switch: the session copy (on) decides, so the prompt goes out.
  expect(world.sent.length).toBe(1)
})
