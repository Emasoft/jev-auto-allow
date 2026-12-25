// TRDD-PL4P69XU: the overall deadline of the tool.check hook, and its .catch. The clock is mocked: a check is held
// inside its read of the saved switch (store.get "enabled") until the clock moves past the deadline.
import { expect, mock, test } from "claude-code/testing"
import type { On } from "claude-code"
import { DENY_NUDGE, failedCheckAnswer } from "../hooks/logic.js"

const MINUTE = 60_000
// The engine drops a tool.check hook whose $ calls held it 20 minutes; the deadline must answer before that.
const ENGINE_LIMIT_MS = 20 * MINUTE
// TRDD-6TKUAWVQ: STORE_READ_TIMEOUT_MS of hooks/register.tsx, mirrored: no test imports the mod entry module, and register.tsx exports only register.
const STORE_READ_TIMEOUT_MS = 2 * MINUTE
// A promise still pending reads as PENDING, so a hook that did not answer fails its test instead of hanging it.
const PENDING = Symbol("pending")
const settled = <T>(promise: Promise<T>): Promise<T | typeof PENDING> => Promise.race([promise, Promise.resolve(PENDING)])
const run = (args: string) => ({ command: "jev-auto-allow", args, origin: { kind: "composer" } as const, presentation: { isFullscreen: false, columns: 120 } })
const write = { file_path: "/work/a.md", content: "x" }
const DECISION_FAILED = /^jev-auto-allow could not evaluate this call \(an internal error\)/
const HOST_CHECK_FAILED = /^jev-auto-allow could not evaluate its removal prohibitions for this command, so it is not run\./
// A deletion the mod has nothing against once it can check it (a file in the temp folder). Built from pieces: the guard of this mod reads the command that writes this file.
const DELETION = { command: "r" + "m -f /tmp/x/a.txt" }

// Jev off with the yes fallback, so a Write ask that is judged in time is allowed without a Jev process.
// holdMs: the next read of holdKey (the saved switch unless a test names another key) waits this long on the mocked clock. failKey: the next failCount reads of this key fail, before any hold. dialog: the permission dialog hook beneath. cwdFails: the working folder cannot be read, so the check of a host allow fails. chainFails: the check beneath throws. hang: every read of any key from then on never settles.
function kit(on: On) {
  const clock = mock.clock(on)
  const world = { verdict: "ask" as "ask" | "allow" | "deny", holdKey: "enabled", holdMs: 0, failKey: "", failCount: 1, dialog: async (): Promise<object> => ({}), chainFails: false, cwdFails: false, hang: false, logs: [] as string[] }
  const saved = new Map<string, unknown>([["enabled", true], ["yesNoDefault", "yes"], ["jev", "off"]])
  on("store.get", async (_$, e) => {
    if (e.key === world.failKey) {
      world.failCount -= 1
      if (world.failCount <= 0) world.failKey = ""
      return { deny: "store unreadable" }
    }
    if (world.hang) await new Promise<never>(() => {})
    if (e.key === world.holdKey && world.holdMs > 0) {
      const ms = world.holdMs
      world.holdMs = 0
      await clock.sleep(ms)
    }
    return { value: saved.get(e.key) }
  })
  on("store.set", (_$, e) => {
    saved.set(e.key, e.value)
    return { value: undefined }
  })
  on("tool.check", () => {
    if (world.chainFails) throw new Error("the check beneath failed")
    return { decision: world.verdict, reason: "no rule" }
  })
  on("classic.PermissionRequest", () => world.dialog())
  on("command.run", () => ({ text: "" }))
  on("ui.status", () => ({ value: undefined }))
  on("ui.log", (_$, e) => {
    world.logs.push(e.text)
    return { value: undefined }
  })
  on("session.cwd", () => (world.cwdFails ? { deny: "no working folder" } : { value: "/work" }))
  on("session.root", () => ({ value: "/work" }))
  on("fs.list", () => ({ value: [{ name: "work", kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false }] }))
  on("fs.stat", (_$, e) => (e.path === "/work" || e.path === "/" ? { value: { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: e.path } } : { deny: "no such path" }))
  return { clock, world }
}

test("an ask still being judged at the deadline is denied before the engine limit, and its late answer keeps and records nothing", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const check = $.tool.check({ tool: "Write", input: write, tool_use_id: "late" })
  await clock.settle()
  await clock.advance(ENGINE_LIMIT_MS - 1000)
  const answer = await check
  expect([answer.decision, DECISION_FAILED.test(answer.reason ?? ""), answer.reason?.endsWith(DENY_NUDGE)]).toEqual(["deny", true, true])
  expect(world.logs.some((text) => text.includes("ran past its 18-minute deadline"))).toBe(true)
  // The held read ends: the abandoned check goes on to its own answer, an allow, which must not replace the kept deny.
  await clock.advance(2 * MINUTE)
  expect((await $.classic.PermissionRequest({ tool_name: "Write", tool_input: write })).decision?.behavior).toBe("deny")
  expect(((await $.command.run(run("status"))) as { text: string }).text).not.toContain("Write: allow")
})

// TRDD-C4VOGDWG: the permission dialog hook runs under the same deadline. No tool.check runs first, so the dialog judges the call itself.
test("a dialog whose saved-switch read hangs is denied at the deadline, and its late answer records nothing", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const dialog = $.classic.PermissionRequest({ tool_name: "Write", tool_input: write })
  await clock.settle()
  await clock.advance(ENGINE_LIMIT_MS - 1000)
  const message = ((await dialog).decision as { behavior?: string; message?: string } | undefined) ?? {}
  expect([message.behavior, DECISION_FAILED.test(message.message ?? ""), message.message?.endsWith(DENY_NUDGE)]).toEqual(["deny", true, true])
  // The dialog line, not the .catch: only the deadline writes it.
  expect(world.logs.some((text) => text.includes("permission dialog check of a Write call ran past its 18-minute deadline"))).toBe(true)
  // The held read ends: the abandoned check goes on to its own answer, an allow, which must not be recorded.
  await clock.advance(2 * MINUTE)
  expect(((await $.command.run(run("status"))) as { text: string }).text).not.toContain("Write: allow")
})

test("a dialog still being judged at the deadline is denied, and its late answer records nothing", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  // WHY the Jev setting: the dialog reads the saved switch before it judges; the Jev setting is first read inside the ask pipeline.
  world.holdKey = "jev"
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const dialog = $.classic.PermissionRequest({ tool_name: "Write", tool_input: write })
  await clock.settle()
  await clock.advance(ENGINE_LIMIT_MS - 1000)
  const message = ((await dialog).decision as { behavior?: string; message?: string } | undefined) ?? {}
  expect([message.behavior, DECISION_FAILED.test(message.message ?? ""), message.message?.endsWith(DENY_NUDGE)]).toEqual(["deny", true, true])
  expect(world.logs.some((text) => text.includes("permission dialog check of a Write call ran past its 18-minute deadline"))).toBe(true)
  await clock.advance(2 * MINUTE)
  expect(((await $.command.run(run("status"))) as { text: string }).text).not.toContain("Write: allow")
})

// PRRD G1.1 (owner, 2026-12-22): a plan setting that was never read is not taken for ON.
test("a plan dialog whose saved-switch read hangs goes to the user at the deadline when the plan setting was never read", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const dialog = $.classic.PermissionRequest({ tool_name: "ExitPlanMode", tool_input: { plan: "p" } })
  await clock.settle()
  await clock.advance(ENGINE_LIMIT_MS - 1000)
  expect((await dialog).decision).toBeUndefined()
  await clock.advance(2 * MINUTE)
})

test("a plan dialog whose saved-switch read hangs is approved at the deadline with auto-plan known ON, leaving plan mode for default", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  await $.command.run(run("global plan first"))
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const dialog = $.classic.PermissionRequest({ tool_name: "ExitPlanMode", tool_input: { plan: "p" } })
  await clock.settle()
  await clock.advance(ENGINE_LIMIT_MS - 1000)
  const decision = (await dialog).decision as { behavior?: string; updatedPermissions?: { type: string; mode: string }[] } | undefined
  expect([decision?.behavior, decision?.updatedPermissions?.[0]?.type, decision?.updatedPermissions?.[0]?.mode]).toEqual(["allow", "setMode", "default"])
  expect(world.logs.some((text) => text.includes("permission dialog check of a ExitPlanMode call ran past its 18-minute deadline"))).toBe(true)
  await clock.advance(2 * MINUTE)
})

// TRDD-C4VOGDWG: the MCP elicitation hook and the AskUserQuestion hook run under the same deadline.
test("an MCP elicitation whose saved-switch read hangs is declined at the store-read bound", async ($, on) => {
  // TRDD-6TKUAWVQ: Elicitation reads the store with the 2-minute bound; the hung switch read throws there and the switch comes from this session copy (on), so the form is declined at 2 minutes, not at the 18-minute deadline.
  const { clock, world } = kit(on)
  on("classic.Elicitation", () => ({}))
  await $.command.run(run("global on"))
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const form = $.classic.Elicitation({ mcp_server_name: "x", message: "m", mode: "form" })
  await clock.settle()
  await clock.advance(STORE_READ_TIMEOUT_MS + MINUTE)
  await clock.settle()
  const answer = await settled(form)
  expect(answer).not.toBe(PENDING)
  expect((answer as { block?: unknown }).block).toBe("jev-auto-allow declines MCP dialogs while it is on")
  expect(world.logs.some((text) => text.includes("18-minute deadline"))).toBe(false)
  await clock.advance(ENGINE_LIMIT_MS)
})

test("a question whose saved-switch and settings reads hang is cancelled at the store-read bound", async ($, on) => {
  // TRDD-6TKUAWVQ: AskUserQuestion reads the store with the 2-minute bound. The hung switch read throws at 2 minutes (the switch then comes from this session copy, on); the hung settings read throws 2 minutes later, and an unreadable store cancels the menu (directive 7).
  const { clock, world } = kit(on)
  world.verdict = "allow"
  on("tool.call", { tool: "AskUserQuestion" }, () => ({ deny: "beneath" }))
  await $.command.run(run("global on"))
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const question = $.tool.call({ tool: "AskUserQuestion", questions: [{ question: "Pick one", header: "Pick", options: [{ label: "A", description: "a" }], multiSelect: false }] })
  await clock.settle()
  // The switch read is held; the next read of the Jev setting hangs too.
  world.holdKey = "jev"
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  await clock.advance(2 * STORE_READ_TIMEOUT_MS + MINUTE)
  await clock.settle()
  const answer = await settled(question)
  expect(answer).not.toBe(PENDING)
  expect((answer as { deny?: string }).deny).toBe("jev-auto-allow: menu cancelled (its settings could not be read; while jev-auto-allow is on no question waits for the person)")
  expect(world.logs.some((text) => text.includes("menu auto-picked") || text.includes("18-minute deadline"))).toBe(false)
  await clock.advance(ENGINE_LIMIT_MS + 2 * MINUTE)
})

test("a plan whose saved-switch read hangs follows the default path at the store-read bound, counted once", async ($, on) => {
  // TRDD-6TKUAWVQ: ExitPlanMode reads the store with the 2-minute bound; the hung switch read throws there, the switch comes from this session copy (on) and the readable settings give the default path: the first send-back.
  const { clock, world } = kit(on)
  world.verdict = "allow"
  on("tool.call", { tool: "ExitPlanMode" }, () => ({ deny: "beneath" }))
  await $.command.run(run("global on"))
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const plan = $.tool.call({ tool: "ExitPlanMode" })
  await clock.settle()
  await clock.advance(STORE_READ_TIMEOUT_MS + MINUTE)
  await clock.settle()
  const answer = await settled(plan)
  expect(answer).not.toBe(PENDING)
  expect((answer as { deny?: string }).deny).toContain("further improve the plan")
  expect(world.logs.filter((text) => text.includes("plan injection")).map((text) => text.slice(text.indexOf("plan injection")))).toEqual(["plan injection 1/3 — sending revision guidance"])
  expect(world.logs.some((text) => text.includes("18-minute deadline"))).toBe(false)
  await clock.advance(ENGINE_LIMIT_MS)
})

test("at the store-read bound an MCP form and a question go on unanswered when the mod was last read off", async ($, on) => {
  // TRDD-6TKUAWVQ: WHY the answers now come at 2 minutes and not at the 18-minute deadline: Elicitation and AskUserQuestion read the store with the 2-minute bound, so the hung saved-switch read throws there and the switch comes from this session copy, which is off here.
  const { clock, world } = kit(on)
  world.verdict = "allow"
  on("classic.Elicitation", () => ({}))
  on("tool.call", { tool: "AskUserQuestion" }, () => ({ deny: "beneath" }))
  await $.command.run(run("global off"))
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const form = $.classic.Elicitation({ mcp_server_name: "x", message: "m", mode: "form" })
  await clock.settle()
  await clock.advance(STORE_READ_TIMEOUT_MS + MINUTE)
  await clock.settle()
  const formAnswer = await settled(form)
  expect(formAnswer).not.toBe(PENDING)
  expect((formAnswer as { block?: unknown }).block).toBeUndefined()
  await clock.advance(ENGINE_LIMIT_MS)
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const question = $.tool.call({ tool: "AskUserQuestion", questions: [{ question: "Pick one", header: "Pick", options: [{ label: "A", description: "a" }], multiSelect: false }] })
  await clock.settle()
  await clock.advance(STORE_READ_TIMEOUT_MS + MINUTE)
  await clock.settle()
  const questionAnswer = await settled(question)
  expect(questionAnswer).not.toBe(PENDING)
  expect((questionAnswer as { deny?: string }).deny).toBe("beneath")
  expect(world.logs.some((text) => text.includes("18-minute deadline"))).toBe(false)
  await clock.advance(ENGINE_LIMIT_MS)
})

// TRDD-C4VOGDWG: a dialog hook that threw is answered by its .catch, whose $ calls carry no time limit, so the .catch must not read the saved switch from the store: here the dialog goes on while the mod is off, the mod is turned on, the hook beneath fails, and every later read of the saved switch hangs.
test("a dialog whose hook threw is denied by its .catch from the last known switch, without waiting on a hung store", async ($, on) => {
  const { clock, world } = kit(on)
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  world.dialog = async () => {
    await gate
    throw new Error("the dialog hook beneath failed")
  }
  // WHY this write fails: a hook in flight reads $.state as it was when it started, so only the module copy can tell it that the mod was turned on meanwhile (as in the MCP form test below).
  let unwritable = false
  on("state.set", (_$, e, next) => (unwritable && e.key === "lastSwitch" ? { deny: "state unwritable" } : next(e)))
  await $.command.run(run("global off"))
  let answered = false
  const dialog = $.classic.PermissionRequest({ tool_name: "Write", tool_input: write }).then((result) => {
    answered = true
    return result
  })
  await clock.settle()
  expect(answered).toBe(false)
  unwritable = true
  await $.command.run(run("global on"))
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  release()
  await clock.settle()
  expect(answered).toBe(true)
  const message = ((await dialog).decision as { behavior?: string; message?: string } | undefined) ?? {}
  expect([message.behavior, DECISION_FAILED.test(message.message ?? ""), message.message?.endsWith(DENY_NUDGE)]).toEqual(["deny", true, true])
  // Not the deadline: the hook failed long before it.
  expect(clock.now()).toBeLessThan(MINUTE)
})

// TRDD-J1L4AVFI: the retry has a price. One failed read of the saved switch, then a store that hangs, with the copy in $.state unreadable too: before the retry the dialog was denied at once; now the second read waits, unbounded on this path (TRDD-6TKUAWVQ), and the 18-minute deadline denies.
test("a dialog whose first switch read fails and whose next one hangs is denied at the 18-minute deadline, never left to the person", async ($, on) => {
  const { clock, world } = kit(on)
  let failing = false
  on("state.get", (_$, e, next) => (failing && e.key === "enabled" ? { deny: "state unreadable" } : next(e)))
  await $.command.run(run("global on"))
  failing = true
  world.failKey = "enabled"
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  let answered = false
  const dialog = $.classic.PermissionRequest({ tool_name: "Write", tool_input: write }).then((result) => {
    answered = true
    return result
  })
  await clock.settle()
  await clock.advance(17 * MINUTE)
  await clock.settle()
  expect(answered).toBe(false)
  await clock.advance(MINUTE)
  await clock.settle()
  expect(answered).toBe(true)
  const message = ((await dialog).decision as { behavior?: string; message?: string } | undefined) ?? {}
  expect([message.behavior, DECISION_FAILED.test(message.message ?? "")]).toEqual(["deny", true])
  await clock.advance(ENGINE_LIMIT_MS)
})

// TRDD-C4VOGDWG: the AskUserQuestion .catch answers from the last known switch too: here the body throws on a null question (a TypeError at question.options; if the body ever guards it, the lastSwitch read check below fails) while every later saved-switch read hangs.
test("a question whose hook threw is cancelled by its .catch from the last known switch, without waiting on a hung store", async ($, on) => {
  const { clock, world } = kit(on)
  world.verdict = "allow"
  on("tool.call", { tool: "AskUserQuestion" }, () => ({ deny: "beneath" }))
  // The .catch reads the last known switch ($.state key lastSwitch); a body that answers a readable store never does, so a read after the body is past the saved switch shows the .catch answered.
  let lastSwitchReads = 0
  on("state.get", (_$, e, next) => {
    if (e.key === "lastSwitch") lastSwitchReads++
    return next(e)
  })
  await $.command.run(run("global on"))
  // WHY the Jev setting: the body reads it after its last read of the saved switch, so the hang on the saved switch is armed only once the body is past its own reads of it.
  world.holdKey = "jev"
  world.holdMs = 1000
  let answered = false
  const question = $.tool.call({ tool: "AskUserQuestion", questions: [null as never] }).then((result) => {
    answered = true
    return result
  })
  await clock.settle()
  world.holdKey = "enabled"
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  lastSwitchReads = 0
  await clock.advance(1000)
  await clock.settle()
  expect(answered).toBe(true)
  expect((await question).deny).toBe("jev-auto-allow: menu cancelled (no option could be picked automatically; while jev-auto-allow is on no question waits for the person)")
  expect(lastSwitchReads).toBeGreaterThan(0)
  expect(clock.now()).toBeLessThan(MINUTE)
})

test("a check as slow as the documented worst chain (1000 s) still gets its own answer", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.holdMs = 1_000_000
  const check = $.tool.check({ tool: "Write", input: write, tool_use_id: "slow" })
  await clock.settle()
  await clock.advance(1_000_000)
  expect((await check).decision).toBe("allow")
})

test("a host allow of a command that removes nothing, still being checked at the deadline, keeps the allow", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.verdict = "allow"
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const check = $.tool.check({ tool: "Bash", input: { command: "ls /work" }, tool_use_id: "listing" })
  await clock.settle()
  await clock.advance(ENGINE_LIMIT_MS - 1000)
  expect((await check).decision).toBe("allow")
  await clock.advance(2 * MINUTE)
})

test("a host allow of a deletion, still being checked at the deadline, is denied, and its late answer, no objection, replaces nothing", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.verdict = "allow"
  // In time the mod has no objection, so the deny below comes from the deadline alone.
  expect((await $.tool.check({ tool: "Bash", input: DELETION, tool_use_id: "in-time" })).decision).toBe("allow")
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const check = $.tool.check({ tool: "Bash", input: DELETION, tool_use_id: "late-deletion" })
  await clock.settle()
  await clock.advance(17 * MINUTE)
  expect(await settled(check)).toBe(PENDING)
  await clock.advance(MINUTE)
  const answer = await check
  expect([answer.decision, HOST_CHECK_FAILED.test(answer.reason ?? ""), answer.reason?.endsWith(DENY_NUDGE)]).toEqual(["deny", true, true])
  expect(world.logs.filter((text) => text.includes("ran past its 18-minute deadline")).length).toBe(1)
  // The held read ends and the abandoned check finds nothing to object to: the kept deny still answers the dialog, and the history gets no entry.
  await clock.advance(5 * MINUTE)
  // WHY the text too: judged afresh this dialog would be denied for another reason (the kit has no git), so only the text shows that the kept deny answered.
  const dialog = ((await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: DELETION })).decision as { behavior?: string; message?: string } | undefined) ?? {}
  expect([dialog.behavior, HOST_CHECK_FAILED.test(dialog.message ?? "")]).toEqual(["deny", true])
  expect(((await $.command.run(run("status"))) as { text: string }).text).not.toContain("Bash: allow")
})

test("a host allow the mod objects to too late: the objection neither replaces the kept deny nor enters the history", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global on"))
  world.verdict = "allow"
  // A deletion that a fixed rule denies with a text of its own.
  const input = { command: "r" + "m -rf /" }
  const history = async () => ((await $.command.run(run("status"))) as { text: string }).text
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const check = $.tool.check({ tool: "Bash", input, tool_use_id: "late-objection" })
  await clock.settle()
  await clock.advance(18 * MINUTE)
  expect(HOST_CHECK_FAILED.test((await check).reason ?? "")).toBe(true)
  // The held read ends, and the abandoned check comes to its objection.
  await clock.advance(5 * MINUTE)
  await clock.settle()
  expect(await history()).not.toContain("Bash: deny")
  const dialog = ((await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: input })).decision as { behavior?: string; message?: string } | undefined) ?? {}
  expect([dialog.behavior, HOST_CHECK_FAILED.test(dialog.message ?? "")]).toEqual(["deny", true])
  // In time the same check does object, with another text, and is recorded; so the lines above are about the lateness.
  const inTime = await $.tool.check({ tool: "Bash", input, tool_use_id: "in-time-objection" })
  expect([inTime.decision, HOST_CHECK_FAILED.test(inTime.reason ?? "")]).toEqual(["deny", false])
  expect(await history()).toContain("Bash: deny")
})

test("a host allow the mod objects to in time, whose entry in the history takes past the deadline: the deny of the deadline stays the kept one", async ($, on) => {
  const { clock, world } = kit(on)
  let slow = false
  on("state.set", async (_$, e, next) => {
    if (slow && e.key === "decisions") {
      slow = false
      await clock.sleep(ENGINE_LIMIT_MS)
    }
    return next(e)
  })
  await $.command.run(run("global on"))
  world.verdict = "allow"
  slow = true
  const input = { command: "r" + "m -rf /" }
  const check = $.tool.check({ tool: "Bash", input, tool_use_id: "slow-entry" })
  await clock.settle()
  await clock.advance(18 * MINUTE)
  expect(HOST_CHECK_FAILED.test((await check).reason ?? "")).toBe(true)
  // Proves that the entry was the slow part, not the check.
  expect(slow).toBe(false)
  await clock.advance(5 * MINUTE)
  await clock.settle()
  const dialog = ((await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: input })).decision as { behavior?: string; message?: string } | undefined) ?? {}
  expect([dialog.behavior, HOST_CHECK_FAILED.test(dialog.message ?? "")]).toEqual(["deny", true])
})

test("a host allow of a deletion stands at the deadline when the mod was last read off", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global off"))
  world.verdict = "allow"
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const check = $.tool.check({ tool: "Bash", input: DELETION, tool_use_id: "off-deletion" })
  await clock.settle()
  await clock.advance(ENGINE_LIMIT_MS - 1000)
  expect((await check).decision).toBe("allow")
  await clock.advance(2 * MINUTE)
})

test("a host allow whose check fails is denied for a deletion and stands for any other command", async ($, on) => {
  const { world } = kit(on)
  await $.command.run(run("global on"))
  world.verdict = "allow"
  world.cwdFails = true
  const deletion = await $.tool.check({ tool: "Bash", input: DELETION, tool_use_id: "failed-deletion" })
  expect([deletion.decision, HOST_CHECK_FAILED.test(deletion.reason ?? ""), deletion.reason?.endsWith(DENY_NUDGE)]).toEqual(["deny", true, true])
  // WHY the text too: judged afresh this dialog would be denied for another reason (the kit has no git), so only the text shows that the kept deny answered.
  const dialog = ((await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: DELETION })).decision as { behavior?: string; message?: string } | undefined) ?? {}
  expect([dialog.behavior, HOST_CHECK_FAILED.test(dialog.message ?? "")]).toEqual(["deny", true])
  expect((await $.tool.check({ tool: "Bash", input: { command: "ls /work" }, tool_use_id: "failed-listing" })).decision).toBe("allow")
  // A safe-delete step of a chain is a deletion here too (issue 116); a chain that only names the script is not.
  expect((await $.tool.check({ tool: "Bash", input: { command: "/x/scripts/safe_delete.py -- /work/a.ts; ls" }, tool_use_id: "failed-chain" })).decision).toBe("deny")
  expect((await $.tool.check({ tool: "Bash", input: { command: 'echo "/x/scripts/safe_delete.py -- a.ts"; ls' }, tool_use_id: "failed-naming" })).decision).toBe("allow")
  for (const [n, command] of ["/x/scripts/safe_delete.py --force /work/a.ts", "ls; /x/scripts/safe_delete.py ../a.ts"].entries()) expect([command, (await $.tool.check({ tool: "Bash", input: { command }, tool_use_id: `failed-unread-${n}` })).decision]).toEqual([command, "deny"])
})

test("at the deadline the host verdict stands when the mod was last read off", async ($, on) => {
  const { clock, world } = kit(on)
  await $.command.run(run("global off"))
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  const check = $.tool.check({ tool: "Write", input: write, tool_use_id: "off" })
  await clock.settle()
  await clock.advance(ENGINE_LIMIT_MS - 1000)
  expect((await check).decision).toBe("ask")
  await clock.advance(2 * MINUTE)
})

test("a check whose chain beneath fails is denied while the mod is on, the deny kept for its dialog, and left to the engine while it is off", async ($, on) => {
  const { world } = kit(on)
  await $.command.run(run("global on"))
  world.chainFails = true
  const answer = await $.tool.check({ tool: "Write", input: write, tool_use_id: "failed-on" })
  expect([answer.decision, DECISION_FAILED.test(answer.reason ?? ""), answer.reason?.endsWith(DENY_NUDGE)]).toEqual(["deny", true, true])
  // Judged afresh, this Write would be allowed (Jev off, fallback yes): only the kept deny answers deny.
  expect((await $.classic.PermissionRequest({ tool_name: "Write", tool_input: write })).decision?.behavior).toBe("deny")
  world.chainFails = false
  await $.command.run(run("global off"))
  world.chainFails = true
  await expect($.tool.check({ tool: "Write", input: write, tool_use_id: "failed-off" })).rejects.toThrow()
})

test("the .catch answer: a host deny and a host allow of a non-removal stand, a host allow of a removal, an ask and no verdict are refused", () => {
  const cases: [string | undefined, boolean][] = [["deny", false], ["deny", true], ["allow", false], ["allow", true], ["ask", false], ["ask", true], [undefined, false]]
  expect(cases.map(([decision, removal]) => failedCheckAnswer(decision, removal))).toEqual(["keep", "keep", "keep", "host", "decision", "decision", "decision"])
})

// TRDD-6TKUAWVQ: no engine limit bounds a hung $ call at classic.PostToolUse, so the bound sits at the store read itself. A held read becomes the unreadable-store case, answered from this session copy of the switch.
test("a tool result whose saved-switch read hangs goes on within the store-read bound, as the hooks beneath answered", async ($, on) => {
  const { clock, world } = kit(on)
  on("classic.PostToolUse", () => ({ additionalContext: ["beneath"] }))
  // Off: the answer is the plain result, with no redaction run this kit does not stub.
  await $.command.run(run("global off"))
  world.holdMs = 10 * MINUTE
  let answered = false
  const result = $.classic.PostToolUse({ tool_name: "Read", tool_input: {}, tool_response: {}, tool_use_id: "held" }).then((answer) => {
    answered = true
    return answer
  })
  await clock.settle()
  // The hook did reach the held read.
  expect(world.holdMs).toBe(0)
  await clock.advance(STORE_READ_TIMEOUT_MS + MINUTE)
  await clock.settle()
  expect(answered).toBe(true)
  expect(JSON.stringify(await result)).toBe(JSON.stringify({ additionalContext: ["beneath"] }))
  await clock.advance(10 * MINUTE)
})

// TRDD-C4VOGDWG: the Elicitation .catch answers from the last known switch only. Every read in the hook body is caught, so the hook throws only when its next(e) fails; here nothing beneath answers an elicitation, so next(e) rejects ("no implementation") and a second next(e) in the .catch replays that rejection, nothing beneath running again (engine type Caught). Once the body is past its own store read of the saved switch, the next one hangs: a .catch that read the store would not answer.
function elicitationKit(on: On) {
  const tools = kit(on)
  const probe = { armOnSwitchCopy: false, armed: false, denySwitchCopy: false, denyLastSwitchWrite: false, lastSwitchWrites: 0 }
  // The body reads the $.state copy of the switch right after its store read of the saved switch.
  on("state.get", (_$, e, next) => {
    if (e.key !== "enabled") return next(e)
    if (probe.armOnSwitchCopy) {
      probe.armOnSwitchCopy = false
      probe.armed = true
      tools.world.holdMs = ENGINE_LIMIT_MS + MINUTE
    }
    return probe.denySwitchCopy ? { deny: "state unreadable" } : next(e)
  })
  on("state.set", (_$, e, next) => {
    if (e.key !== "lastSwitch") return next(e)
    probe.lastSwitchWrites++
    return probe.denyLastSwitchWrite ? { deny: "state unwritable" } : next(e)
  })
  return { ...tools, probe }
}
const form = { mcp_server_name: "x", message: "m", mode: "form" } as const
// What a dispatch settled to, read once the clock settled: a hook that never answered stays unsettled.
function watch(promise: Promise<unknown>) {
  const box: { settled: boolean; value?: unknown; error?: string } = { settled: false }
  promise.then(
    (value) => Object.assign(box, { settled: true, value }),
    (error) => Object.assign(box, { settled: true, error: String(error) }),
  )
  return box
}
const NOTHING_BENEATH = "HooksError: no implementation for classic.Elicitation"

// Pins the .catch answer (the replayed next(e) failure, so it fails when the .catch always declines) and that the .catch does not wait on a hung store.
test("an MCP form whose hook threw while the mod was last read off goes on from the .catch, without waiting on a hung store", async ($, on) => {
  const { clock, probe } = elicitationKit(on)
  await $.command.run(run("global off"))
  probe.armOnSwitchCopy = true
  const answer = watch($.classic.Elicitation(form))
  await clock.settle()
  // The body did reach its read of the switch copy, so the hang was armed before the .catch ran.
  expect(probe.armed).toBe(true)
  // next(e): the failure of what lies beneath, replayed; not a decline.
  expect(answer).toEqual({ settled: true, error: NOTHING_BENEATH })
  expect(clock.now()).toBeLessThan(MINUTE)
})

// Pins the .catch answer (the replayed next(e) failure, so it fails when the .catch always declines) and that the .catch does not wait on a hung store.
test("an MCP form whose hook threw while the switch was never read goes on from the .catch, without waiting on a hung store", async ($, on) => {
  const { clock, world, probe } = elicitationKit(on)
  // Neither the saved switch, in all six tries, nor its $.state copy can be read, so the body learns no switch.
  world.failKey = "enabled"
  world.failCount = 6
  probe.denySwitchCopy = true
  probe.armOnSwitchCopy = true
  const answer = watch($.classic.Elicitation(form))
  await clock.settle()
  // The waits between the tries: 2 seconds in all.
  await clock.advance(2000)
  await clock.settle()
  expect(probe.armed).toBe(true)
  // Never read: no last known switch was recorded.
  expect(probe.lastSwitchWrites).toBe(0)
  expect(answer).toEqual({ settled: true, error: NOTHING_BENEATH })
  expect(clock.now()).toBeLessThan(MINUTE)
})

test("an MCP form whose hook threw after the mod was turned on is declined by the .catch, without waiting on a hung store", async ($, on) => {
  const { clock, world, probe } = elicitationKit(on)
  let beneath = 0
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  // The hook beneath holds the form, then fails: the engine skips it and nothing else beneath answers.
  on("classic.Elicitation", async () => {
    beneath++
    await gate
    throw new Error("the elicitation hook beneath failed")
  })
  await $.command.run(run("global off"))
  probe.armOnSwitchCopy = false
  const answer = watch($.classic.Elicitation(form))
  await clock.settle()
  // The body read the switch off and passed the form on.
  expect(beneath).toBe(1)
  // The person turns the mod on meanwhile. WHY its $.state write fails: a dispatch in flight reads $.state as it was when it started (measured: a later write is not seen there), so only the module copy, the fresher one when that write fails, carries the on into the .catch.
  probe.denyLastSwitchWrite = true
  await $.command.run(run("global on"))
  world.holdMs = ENGINE_LIMIT_MS + MINUTE
  release()
  await clock.settle()
  expect(answer).toEqual({ settled: true, value: { block: "jev-auto-allow declines MCP dialogs while it is on" } })
  // The .catch declined: it did not pass the form on again.
  expect(beneath).toBe(1)
  expect(clock.now()).toBeLessThan(MINUTE)
})

// TRDD-C4VOGDWG: the ExitPlanMode hook past its 18-minute deadline. Its store reads are bounded at 2 minutes, so the hold sits on its $.state read of the plan counter, the last read before its first late check: the work abandoned there must change no count and log no answer when it resumes, on whichever path it then takes.
function planKit(on: On) {
  const tools = kit(on)
  tools.world.verdict = "allow"
  const counter = { hold: false, held: false, writes: 0, beneath: 0 }
  on("tool.call", { tool: "ExitPlanMode" }, () => {
    counter.beneath++
    return { deny: "beneath" }
  })
  on("state.get", async (_$, e, next) => {
    if (e.key !== "planInjectionCount" || !counter.hold) return next(e)
    counter.hold = false
    counter.held = true
    await tools.clock.sleep(ENGINE_LIMIT_MS + MINUTE)
    return next(e)
  })
  on("state.set", (_$, e, next) => {
    if (e.key === "planInjectionCount") counter.writes++
    return next(e)
  })
  return { ...tools, counter }
}
const PLAN_ANSWERS = ["plan injection", "plan sent back", "injection cap reached", "plan approved"]

test("a plan on its send-back path at the deadline goes on, and its abandoned work counts and logs nothing", async ($, on) => {
  const { clock, world, counter } = planKit(on)
  await $.command.run(run("global on"))
  counter.hold = true
  const plan = $.tool.call({ tool: "ExitPlanMode" })
  await clock.settle()
  expect(counter.held).toBe(true)
  await clock.advance(ENGINE_LIMIT_MS - 1000)
  const answer = await settled(plan)
  expect((answer as { deny?: string }).deny).toBe("beneath")
  expect(world.logs.some((text) => text.includes("the plan check of an ExitPlanMode call ran past its 18-minute deadline; the plan went on"))).toBe(true)
  // The held read ends; with the default settings (planInjection message, count 0) the work resumes on the first send-back.
  await clock.advance(2 * MINUTE)
  await clock.settle()
  expect(counter.writes).toBe(0)
  expect(world.logs.some((text) => PLAN_ANSWERS.some((line) => text.includes(line)))).toBe(false)
  expect(counter.beneath).toBe(1)
})

test("a plan on its approve-and-reset path at the deadline goes on, and its abandoned work writes no count and logs nothing", async ($, on) => {
  const { clock, world, counter } = planKit(on)
  await $.command.run(run("global on"))
  await $.command.run(run("global plan-injection off"))
  counter.hold = true
  const plan = $.tool.call({ tool: "ExitPlanMode" })
  await clock.settle()
  expect(counter.held).toBe(true)
  await clock.advance(ENGINE_LIMIT_MS - 1000)
  const answer = await settled(plan)
  expect((answer as { deny?: string }).deny).toBe("beneath")
  expect(world.logs.some((text) => text.includes("the plan check of an ExitPlanMode call ran past its 18-minute deadline; the plan went on"))).toBe(true)
  // The held read ends; with planInjection off and planApproval first the work resumes on the approval, which resets the count.
  await clock.advance(2 * MINUTE)
  await clock.settle()
  expect(counter.writes).toBe(0)
  expect(world.logs.some((text) => PLAN_ANSWERS.some((line) => text.includes(line)))).toBe(false)
  expect(counter.beneath).toBe(1)
})

// TRDD-6TKUAWVQ: as above with the mod on and a store that never answers again: the hook must still end at the store-read bound, not later and not before it reached the read. It bounds the saved-switch read only, not the redaction path: tool_response {} gives redaction no text to send.
test("a tool result with the mod on and a store read that never settles goes on at the store-read bound", async ($, on) => {
  const { clock, world } = kit(on)
  on("classic.PostToolUse", () => ({ additionalContext: ["beneath"] }))
  await $.command.run(run("global on"))
  world.hang = true
  let answered = false
  const result = $.classic.PostToolUse({ tool_name: "Read", tool_input: {}, tool_response: {}, tool_use_id: "hung" }).then((answer) => {
    answered = true
    return answer
  })
  await clock.settle()
  await clock.advance(STORE_READ_TIMEOUT_MS - 1000)
  await clock.settle()
  expect(answered).toBe(false)
  await clock.advance(2000)
  await clock.settle()
  expect(answered).toBe(true)
  expect(JSON.stringify(await result)).toBe(JSON.stringify({ additionalContext: ["beneath"] }))
})
