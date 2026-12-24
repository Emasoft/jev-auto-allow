import { expect, test } from "claude-code/testing"
import type { Engine } from "claude-code/testing"
import type { On } from "claude-code"
import { withNudge } from "../hooks/logic.js"

const run = (args: string) => ({ command: "jev-auto-allow", args, origin: { kind: "composer" } as const, presentation: { isFullscreen: false, columns: 120 } })
const write = { file_path: "/work/a.md", content: "x" }
const SETTINGS_UNREADABLE = "jev-auto-allow denied this: it could not read its settings at decision time, so it cannot judge the call safe. Retry it in a moment."
const FALLBACK_NO = "the configured fallback denies (Jev judgment is off)"

// Mod on in the store, Jev off, the saved fallback given. failing: from then on every store read fails. failKey: the next read of this key fails, once (as failKey in check-deadline.test.ts). failSwitch: how many of the next reads of the saved switch fail.
function kit(on: On, fallback: "yes" | "no") {
  const saved = new Map<string, unknown>([["enabled", true], ["yesNoDefault", fallback], ["jev", "off"]])
  const world = { failing: false, failKey: "", failSwitch: 0, saved }
  on("store.get", (_$, e) => {
    if (world.failing) return { deny: "store unreadable" }
    if (e.key === "enabled" && world.failSwitch > 0) {
      world.failSwitch -= 1
      return { deny: "store unreadable" }
    }
    if (e.key === world.failKey) {
      world.failKey = ""
      return { deny: "store unreadable" }
    }
    return { value: saved.get(e.key) }
  })
  on("store.set", (_$, e) => {
    saved.set(e.key, e.value)
    return { value: undefined }
  })
  on("tool.check", () => ({ decision: "ask" as const, reason: "no rule" }))
  on("classic.PermissionRequest", () => ({}))
  on("command.run", () => ({ text: "" }))
  on("ui.status", () => ({ value: undefined }))
  on("ui.log", () => ({ value: undefined }))
  on("session.cwd", () => ({ value: "/work" }))
  on("session.root", () => ({ value: "/work" }))
  on("fs.list", () => ({ value: [{ name: "work", kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false }] }))
  on("fs.stat", (_$, e) => (e.path === "/work" || e.path === "/" ? { value: { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: e.path } } : { deny: "no such path" }))
  return world
}
const dialogOf = (answer: { decision?: unknown }) => answer.decision as { behavior?: string; message?: string } | undefined

// pins today's answer for a store that throws; whether it should be a deny is open (TRDD-TF2ZEHTP)
for (const fallback of ["yes", "no"] as const) {
  // Every read fails: the saved fallback is never read, so both fallbacks give the same answer.
  test(`store throws on every read, switch read earlier (on), fallback ${fallback} unread: tool.check on a Write ask denies with the settings-unreadable text`, async ($, on) => {
    const world = kit(on, fallback)
    await $.command.run(run("global on"))
    world.failing = true
    const answer = await $.tool.check({ tool: "Write", input: write, tool_use_id: `seeded-${fallback}` })
    expect([answer.decision, answer.reason]).toEqual(["deny", withNudge(SETTINGS_UNREADABLE)])
  })

  test(`store throws on every read, switch never read (session copy off by default), fallback ${fallback} unread: tool.check on a Write ask passes the host ask through`, async ($, on) => {
    const world = kit(on, fallback)
    world.failing = true
    const answer = await $.tool.check({ tool: "Write", input: write, tool_use_id: `unread-${fallback}` })
    expect([answer.decision, answer.reason]).toEqual(["ask", "no rule"])
  })

  test(`store throws on every read, switch read earlier (on), fallback ${fallback} unread: the permission dialog of a Write denies with the settings-unreadable text`, async ($, on) => {
    const world = kit(on, fallback)
    await $.command.run(run("global on"))
    world.failing = true
    const decision = dialogOf(await $.classic.PermissionRequest({ tool_name: "Write", tool_input: write }))
    expect([decision?.behavior, decision?.message]).toEqual(["deny", withNudge(SETTINGS_UNREADABLE)])
  })

  test(`store throws on every read, switch never read (session copy off by default), fallback ${fallback} unread: the permission dialog of a Write goes to the host`, async ($, on) => {
    const world = kit(on, fallback)
    world.failing = true
    const answer = await $.classic.PermissionRequest({ tool_name: "Write", tool_input: write })
    expect(answer.decision).toBeUndefined()
  })

  // One failed read of the saved switch (failKey) is tried again (TRDD-J1L4AVFI; until then the switch came from the session copy, and a switch never read left the ask to the host): the saved fallback decides, whether the switch was read earlier or not.
  const fallbackAnswer = fallback === "yes" ? ["allow", undefined] : ["deny", withNudge(FALLBACK_NO)]
  test(`store throws once on the switch read, switch read earlier (on), fallback ${fallback}: tool.check on a Write ask answers the fallback`, async ($, on) => {
    const world = kit(on, fallback)
    await $.command.run(run("global on"))
    world.failKey = "enabled"
    const answer = await $.tool.check({ tool: "Write", input: write, tool_use_id: `once-${fallback}` })
    expect([answer.decision, answer.reason]).toEqual(fallbackAnswer)
  })

  test(`store throws once on the switch read, switch never read (session copy off by default), fallback ${fallback}: tool.check on a Write ask answers the fallback`, async ($, on) => {
    const world = kit(on, fallback)
    world.failKey = "enabled"
    const answer = await $.tool.check({ tool: "Write", input: write, tool_use_id: `once-unread-${fallback}` })
    expect([answer.decision, answer.reason]).toEqual(fallbackAnswer)
  })

  test(`store throws once on the switch read, switch read earlier (on), fallback ${fallback}: the permission dialog of a Write answers the fallback`, async ($, on) => {
    const world = kit(on, fallback)
    await $.command.run(run("global on"))
    world.failKey = "enabled"
    const decision = dialogOf(await $.classic.PermissionRequest({ tool_name: "Write", tool_input: write }))
    expect([decision?.behavior, decision?.message]).toEqual(fallback === "yes" ? ["allow", undefined] : ["deny", withNudge(FALLBACK_NO)])
  })

  test(`store throws once on the switch read, switch never read (session copy off by default), fallback ${fallback}: the permission dialog of a Write answers the fallback`, async ($, on) => {
    const world = kit(on, fallback)
    world.failKey = "enabled"
    const decision = dialogOf(await $.classic.PermissionRequest({ tool_name: "Write", tool_input: write }))
    expect([decision?.behavior, decision?.message]).toEqual(fallbackAnswer)
  })
}

// The first switch read of the session fails in all six tries and the ask goes to the host; the store is healthy at the next ask, so the switch is read again and the saved fallback decides.
test("a first switch read that failed heals at the next ask", async ($, on) => {
  const world = kit(on, "no")
  world.failSwitch = 6
  const first = await $.tool.check({ tool: "Write", input: write, tool_use_id: "heal-first" })
  expect([first.decision, first.reason, world.failSwitch]).toEqual(["ask", "no rule", 0])
  const second = await $.tool.check({ tool: "Write", input: write, tool_use_id: "heal-second" })
  expect([second.decision, second.reason]).toEqual(["deny", withNudge(FALLBACK_NO)])
})

// --- the saved switch cannot be read (TRDD-J1L4AVFI, issue 79) ---
// Owner, 2026-11-30, verbatim: "the failed read must simply retried. it must work in some way after many attempts."
const QUESTION = { tool: "AskUserQuestion" as const, questions: [{ question: "Pick one", header: "Pick", options: [{ label: "A", description: "a" }], multiSelect: false }] }

// The kit above, with: stuckCopy, this session's copy of the switch can no longer be written.
function switchKit(on: On, enabled: boolean) {
  const world = Object.assign(kit(on, "yes"), { stuckCopy: false })
  world.saved.set("enabled", enabled)
  on("state.set", (_$, e, next) => (world.stuckCopy && e.plugin === "jev-auto-allow" && e.key === "enabled" ? { deny: "state unwritable" } : next(e)))
  return world
}
type Asks = { question: () => Promise<string>; plan: () => Promise<string>; write: () => Promise<string> }
function asks($: Engine): Asks {
  let id = 0
  return {
    question: async () => {
      const answer = await $.tool.call(QUESTION)
      // The mod answers with a pick or cancels; anything else went on to the person.
      return (answer.result as { answers?: object } | undefined)?.answers !== undefined ? "answered" : answer.deny?.startsWith("jev-auto-allow: menu cancelled") === true ? "cancelled" : "person"
    },
    plan: async () => dialogOf(await $.classic.PermissionRequest({ tool_name: "ExitPlanMode", tool_input: { plan: "do it" } }))?.behavior ?? "person",
    write: async () => (await $.tool.check({ tool: "Write", input: write, tool_use_id: `switch-${(id += 1)}` })).decision,
  }
}

for (const failures of [1, 5]) {
  test(`the saved switch is on, this session says off, and ${failures} read(s) fail: the mod still answers a question, a plan and a permission ask`, async ($, on) => {
    const world = switchKit(on, false)
    const { question, plan, write: writeAsk } = asks($)
    expect([await question(), await plan(), await writeAsk()]).toEqual(["person", "person", "ask"])
    const seen: string[] = []
    for (const ask of [question, plan, writeAsk]) {
      // Off here and off as the last value read, then another session turns the mod on.
      world.saved.set("enabled", false)
      await question()
      world.saved.set("enabled", true)
      world.failSwitch = failures
      seen.push(await ask())
    }
    expect(seen).toEqual(["answered", "allow", "allow"])
  })
}

test("the last value read is on, this session's copy says off, and every read fails: a question is not left to the person, a plan is approved, a permission ask is answered", async ($, on) => {
  const world = switchKit(on, true)
  // The copy cannot be written, so the first read is known but the copy stays off.
  world.stuckCopy = true
  const { question, plan, write: writeAsk } = asks($)
  expect(await question()).toBe("answered")
  world.failing = true
  expect([await question(), await plan(), await writeAsk()]).toEqual(["cancelled", "allow", "deny"])
  // The failed reads did not turn the last value read into off.
  expect(await question()).toBe("cancelled")
})

test("the last value read is off, this session's copy says on, and every read fails: everything is left to the person", async ($, on) => {
  const world = switchKit(on, true)
  const { question, plan, write: writeAsk } = asks($)
  expect(await question()).toBe("answered")
  world.stuckCopy = true
  world.saved.set("enabled", false)
  expect(await question()).toBe("person")
  world.failing = true
  expect([await question(), await plan(), await writeAsk()]).toEqual(["person", "person", "ask"])
})

test("the switch was never read and every read fails: everything is left to the person", async ($, on) => {
  const world = switchKit(on, true)
  world.failing = true
  const { question, plan, write: writeAsk } = asks($)
  expect([await question(), await plan(), await writeAsk()]).toEqual(["person", "person", "ask"])
})

// TRDD-PL4P69XU: this kit has no clock, so the timer of the deadline is refused. The engine reports that and does not throw, so the check runs with no deadline of its own (the residual named at beforeDeadline); it must still be judged.
test("a check whose deadline timer is refused is still judged", async ($, on) => {
  kit(on, "no")
  await $.command.run(run("global on"))
  const answer = await $.tool.check({ tool: "Write", input: write, tool_use_id: "no-clock" })
  expect([answer.decision, answer.reason]).toEqual(["deny", withNudge(FALLBACK_NO)])
})
