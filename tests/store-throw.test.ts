import { expect, test } from "claude-code/testing"
import type { On } from "claude-code"
import { withNudge } from "../hooks/logic.js"

const run = (args: string) => ({ command: "jev-auto-allow", args, origin: { kind: "composer" } as const, presentation: { isFullscreen: false, columns: 120 } })
const write = { file_path: "/work/a.md", content: "x" }
const SETTINGS_UNREADABLE = "jev-auto-allow denied this: it could not read its settings at decision time, so it cannot judge the call safe. Retry it in a moment."
const FALLBACK_NO = "the configured fallback denies (Jev judgment is off)"

// Mod on in the store, Jev off, the saved fallback given. failing: from then on every store read fails. failKey: the next read of this key fails, once (as failKey in check-deadline.test.ts).
function kit(on: On, fallback: "yes" | "no") {
  const world = { failing: false, failKey: "" }
  const saved = new Map<string, unknown>([["enabled", true], ["yesNoDefault", fallback], ["jev", "off"]])
  on("store.get", (_$, e) => {
    if (world.failing) return { deny: "store unreadable" }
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
    await $.command.run(run("on"))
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
    await $.command.run(run("on"))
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

  // One failed read of the saved switch (failKey): the switch comes from the session copy, the settings are then read, so the saved fallback decides.
  const fallbackAnswer = fallback === "yes" ? ["allow", undefined] : ["deny", withNudge(FALLBACK_NO)]
  test(`store throws once on the switch read, switch read earlier (on), fallback ${fallback}: tool.check on a Write ask answers the fallback`, async ($, on) => {
    const world = kit(on, fallback)
    await $.command.run(run("on"))
    world.failKey = "enabled"
    const answer = await $.tool.check({ tool: "Write", input: write, tool_use_id: `once-${fallback}` })
    expect([answer.decision, answer.reason]).toEqual(fallbackAnswer)
  })

  test(`store throws once on the switch read, switch never read (session copy off by default), fallback ${fallback}: tool.check on a Write ask passes the host ask through`, async ($, on) => {
    const world = kit(on, fallback)
    world.failKey = "enabled"
    const answer = await $.tool.check({ tool: "Write", input: write, tool_use_id: `once-unread-${fallback}` })
    expect([answer.decision, answer.reason]).toEqual(["ask", "no rule"])
  })

  test(`store throws once on the switch read, switch read earlier (on), fallback ${fallback}: the permission dialog of a Write answers the fallback`, async ($, on) => {
    const world = kit(on, fallback)
    await $.command.run(run("on"))
    world.failKey = "enabled"
    const decision = dialogOf(await $.classic.PermissionRequest({ tool_name: "Write", tool_input: write }))
    expect([decision?.behavior, decision?.message]).toEqual(fallback === "yes" ? ["allow", undefined] : ["deny", withNudge(FALLBACK_NO)])
  })

  test(`store throws once on the switch read, switch never read (session copy off by default), fallback ${fallback}: the permission dialog of a Write goes to the host`, async ($, on) => {
    const world = kit(on, fallback)
    world.failKey = "enabled"
    const answer = await $.classic.PermissionRequest({ tool_name: "Write", tool_input: write })
    expect(answer.decision).toBeUndefined()
  })
}

// The first switch read of the session fails once and the ask goes to the host (as the "throws once, switch never read" tests pin); the store is healthy at the next ask, so the switch is read again and the saved fallback decides.
test("a first switch read that failed heals at the next ask", async ($, on) => {
  const world = kit(on, "no")
  world.failKey = "enabled"
  const first = await $.tool.check({ tool: "Write", input: write, tool_use_id: "heal-first" })
  expect([first.decision, first.reason, world.failKey]).toEqual(["ask", "no rule", ""])
  const second = await $.tool.check({ tool: "Write", input: write, tool_use_id: "heal-second" })
  expect([second.decision, second.reason]).toEqual(["deny", withNudge(FALLBACK_NO)])
})
