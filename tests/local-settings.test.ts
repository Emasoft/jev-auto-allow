// Global and local settings (TRDD-VQ0GTN6U). Owner, 2026-12-23: "local settings must have priority over global settings. if i change any parameter of the settings locally, it should not affect the other claude code projects."
import { expect, mock, test } from "claude-code/testing"
import type { EngineInterface, On } from "claude-code"
import { hasLocalValues, withLocalValue } from "../hooks/logic.js"
import { projectKey, resetProjectScope } from "../hooks/project-scope.js"

// The folders of these tests: two repositories, one worktree of the first in it and one beside it, a submodule, a second spelling of the first, and a folder without git.
const DIRS = ["/", "/code", "/code/a", "/code/a/.git", "/code/a/src", "/code/a/src/deep", "/code/a/.claude", "/code/a/.claude/worktrees", "/code/a/.claude/worktrees/w", "/code/w2", "/code/a/sub", "/code/b", "/code/b/.git", "/plain", "/plain/x"]
const FILES: Record<string, string> = {
  "/code/a/.claude/worktrees/w/.git": "gitdir: /code/a/.git/worktrees/w\n",
  "/code/w2/.git": "gitdir: ../a/.git/worktrees/w2\r\n",
  "/code/a/sub/.git": "gitdir: ../.git/modules/sub\n",
}
const LINKS: Record<string, string> = { "/home/code/a": "/code/a" }
const real = (path: string) => LINKS[path] ?? path
const stat = (path: string) => {
  const at = real(path)
  if (DIRS.includes(at)) return { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: at }
  if (at in FILES) return { kind: "file" as const, size: 1, mtimeMs: 0, isLink: false, realPath: at }
  return null
}

test("a project is its git repository, with worktrees and subfolders; a submodule and a clone are their own", async () => {
  let root = "", isBroken = false, reads = 0
  const engine = {
    session: { root: async () => root },
    fs: {
      stat: async (path: string) => { reads++; const found = isBroken ? null : stat(path); if (found === null) throw new Error("no such file"); return found },
      exists: async (path: string) => stat(path) !== null,
      read: async (path: string) => FILES[path] ?? "",
    },
  } as unknown as EngineInterface
  resetProjectScope()
  for (const [from, project] of [
    ["/code/a", "/code/a"], ["/code/a/src/deep", "/code/a"], ["/home/code/a", "/code/a"], ["/code/a/.claude/worktrees/w", "/code/a"], ["/code/w2", "/code/a"],
    ["/code/a/sub", "/code/a/sub"], ["/code/b", "/code/b"], ["/plain/x", "/plain/x"], ["/", "/"],
  ] as const) {
    root = from
    expect([from, await projectKey(engine)]).toEqual([from, project])
  }
  // Kept: a second question reads nothing.
  reads = 0
  await projectKey(engine)
  expect(reads).toBe(0)
  // A failed lookup is an error and never a guess, and it is not kept.
  resetProjectScope()
  root = "/code/b"
  isBroken = true
  await expect(projectKey(engine)).rejects.toThrow()
  isBroken = false
  expect(await projectKey(engine)).toBe("/code/b")
  resetProjectScope()
})

test("one local value changes nothing else in the list, and an empty project leaves it", () => {
  const one = withLocalValue(undefined, "/code/a", "jev", "on")
  expect(one).toEqual({ "/code/a": { jev: "on" } })
  const two = withLocalValue(withLocalValue(one, "/code/b", "enabled", false), "/code/a", "enabled", true)
  expect(two).toEqual({ "/code/a": { jev: "on", enabled: true }, "/code/b": { enabled: false } })
  expect(withLocalValue(two, "/code/b", "enabled", undefined)).toEqual({ "/code/a": { jev: "on", enabled: true } })
  // The names every object has are ordinary names here, and a damaged list counts as empty.
  expect(withLocalValue({}, "constructor", "jev", "on")).toEqual({ constructor: { jev: "on" } })
  for (const damaged of [undefined, null, "x", [], [{ jev: "on" }], { "/code/a": "x" }, { "/code/a": {} }]) expect([damaged, hasLocalValues(damaged)]).toEqual([damaged, false])
})

// ownClock: the test brings a clock it can move.
function kit(on: On, initial: Record<string, unknown> = {}, ownClock = false) {
  const saved = new Map<string, unknown>(Object.entries(initial)), versions = new Map<string, number>()
  const world = {
    root: "/code/a", saved, isFsBroken: false, isFsHung: false, lookups: 0, logs: [] as string[], bar: undefined as string | undefined,
    // Another session saves this just before the next write.
    meanwhile: null as (() => void) | null, isAlwaysLate: false,
    put: (key: string, value: unknown) => { saved.set(key, value); versions.set(key, (versions.get(key) ?? 0) + 1) },
  }
  if (!ownClock) {
    on("clock.now", () => ({ value: 0 }))
    on("clock.every", () => ({ value: undefined }))
  }
  on("session.root", () => ({ value: world.root }))
  on("session.cwd", () => ({ value: world.root }))
  on("env.get", (_$, e) => ({ value: e.name === "HOME" ? "/home" : undefined }))
  // The waits before a failed read is tried again are over at once. WHY no clock.after: an answered timer fires at once in the kit, and without one the mod sets no deadline.
  if (!ownClock) on("clock.sleep", () => ({ value: undefined }))
  on("session.start", () => ({ cwd: world.root }))
  on("fs.stat", async (_$, e) => { if (world.isFsHung) await new Promise(() => {}); const found = world.isFsBroken ? null : stat(e.path); return found === null ? { deny: "no such file" } : { value: found } })
  on("fs.exists", (_$, e) => (world.lookups++, world.isFsBroken ? { deny: "disk gone" } : { value: stat(e.path) !== null }))
  on("fs.read", (_$, e) => ({ value: FILES[e.path] ?? "" }))
  on("store.get", (_$, e) => ({ value: saved.get(e.key), version: versions.get(e.key) ?? 0 }))
  on("store.set", (_$, e) => {
    world.meanwhile?.()
    if (!world.isAlwaysLate) world.meanwhile = null
    if (e.ifVersion !== undefined && e.ifVersion !== (versions.get(e.key) ?? 0)) return { value: { isSet: false, version: versions.get(e.key) ?? 0 } }
    world.put(e.key, e.value)
    return { value: { isSet: true, version: versions.get(e.key)! } }
  })
  on("command.register", () => ({ value: { command: "jev-auto-allow" } }))
  on("tool.register", () => ({ value: { tool: "t" } }))
  on("command.run", () => ({ text: "" }))
  on("turn.start", (_$, e) => ({ turnId: e.turnId }))
  on("tool.check", () => ({ decision: "ask", reason: "no rule" }))
  on("ui.open", () => ({ value: { isPlaced: true } }))
  on("ui.status", (_$, e) => { world.bar = e.text; return { value: undefined } })
  on("ui.log", (_$, e) => { world.logs.push(e.text); return { value: undefined } })
  return world
}
type Test = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>[0]
const say = async ($: Test, args: string) => (await $.command.run({ command: "jev-auto-allow", args, origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 120 } })).text ?? ""
let turns = 0
// The next turn of a session in this folder.
const goTo = async ($: Test, world: { root: string }, root: string) => { world.root = root; await $.turn.start({ text: "hi", turnId: `t${(turns += 1)}` }) }
const start = ($: Test) => $.session.start({ surface: "terminal", isInteractive: true, cwd: "/code/a" })
// What the mod answers an ask that no rule settles: its yes/no setting while it is on, the host's own ask while it is off.
const answer = async ($: Test) => (await $.tool.check({ tool: "SomeTool", input: { a: 1 } })).decision

test("a local change holds in its project and its worktree and nowhere else; a global change holds where nothing is local", async ($, on) => {
  const world = kit(on, { enabled: true })
  await start($)
  expect(await answer($)).toBe("allow")
  expect(await say($, "yes-no no")).toBe("yes/no questions default answer set to no for this project. For all projects: /jev-auto-allow global yes-no no")
  expect(await answer($)).toBe("deny")
  for (const [root, decision] of [["/code/b", "allow"], ["/plain", "allow"], ["/code/a/.claude/worktrees/w", "deny"], ["/code/a/src/deep", "deny"], ["/home/code/a", "deny"]] as const) {
    await goTo($, world, root)
    expect([root, await answer($)]).toEqual([root, decision])
  }
  // The shared values are untouched, so older versions and other projects read what they read before.
  expect(Object.fromEntries(world.saved)).toEqual({ enabled: true, projects: { "/code/a": { yesNoDefault: "no" } } })
  await goTo($, world, "/code/a")
  expect(await say($, "global yes-no yes")).toBe("yes/no questions default answer set to yes for all projects. This project keeps its own value no.")
  expect(await answer($)).toBe("deny")
  expect(await say($, "status")).toContain("yes/no questions default answer: no (/jev-auto-allow yes-no yes|no), set for this project; global: yes")
  await goTo($, world, "/code/b")
  expect(await say($, "status")).not.toContain("set for this project")
  await goTo($, world, "/code/a")
  expect(await say($, "yes-no inherit")).toBe("yes/no questions default answer: this project uses the global value again (yes).")
  expect([await answer($), world.saved.get("projects")]).toEqual(["allow", {}])
})

test("the switch is local too: off here leaves the other projects on, and a global off does not reach a local on", async ($, on) => {
  const world = kit(on, { enabled: true })
  await start($)
  expect(await say($, "off")).toBe("OFF: jev-auto-allow no longer answers prompts. This holds for this project; /jev-auto-allow global off changes all projects.")
  expect([await answer($), world.bar, (await say($, "status")).split("\n").slice(0, 2)]).toEqual(["ask", undefined, ["OFF.", "switch: OFF, set for this project; global: ON"]])
  await goTo($, world, "/code/b")
  expect([await answer($), (await say($, "status")).split("\n")[0]]).toEqual(["allow", "ON."])
  // No argument turns this project only.
  expect(await say($, "")).toContain("OFF: ")
  expect(await say($, "")).toContain("ON: ")
  expect([world.saved.get("enabled"), world.saved.get("projects")]).toEqual([true, { "/code/a": { enabled: false }, "/code/b": { enabled: true } }])
  expect(await say($, "global off")).toBe("Switched OFF for all projects. 1 project has a switch of its own that is on and stays on. In this project: ON: permission prompts are approved automatically, except those the README lists.")
  expect(await answer($)).toBe("allow")
  await goTo($, world, "/plain")
  expect(await answer($)).toBe("ask")
  await goTo($, world, "/code/b")
  expect(await say($, "inherit")).toBe("This project uses the global switch again. OFF: jev-auto-allow no longer answers prompts.")
  expect(await answer($)).toBe("ask")
})

test("a switch saved by another session of the project counts at once, without a new turn", async ($, on) => {
  const world = kit(on, { enabled: true })
  await start($)
  world.put("projects", { "/code/a": { enabled: false } })
  expect(await answer($)).toBe("ask")
  world.put("projects", { "/code/b": { enabled: false } })
  expect(await answer($)).toBe("allow")
})

test("two sessions that save at the same time lose nothing", async ($, on) => {
  const world = kit(on, { enabled: true })
  await start($)
  world.meanwhile = () => world.put("projects", { "/code/b": { jev: "on" }, "/code/a": { menuDefault: "cancel" } })
  await say($, "yes-no no")
  expect(world.saved.get("projects")).toEqual({ "/code/b": { jev: "on" }, "/code/a": { menuDefault: "cancel", yesNoDefault: "no" } })
  // Beaten every time: the reply says that nothing was saved, and nothing changes.
  let n = 0
  world.isAlwaysLate = true
  world.meanwhile = () => world.put("projects", { "/code/b": { jev: n++ % 2 === 0 ? "on" : "off" } })
  expect(await say($, "yes-no yes")).toContain("could not be saved (other sessions kept changing")
  expect(world.saved.get("projects")).not.toHaveProperty("/code/a")
})

test("a project that cannot be identified never gets the wrong settings", async ($, on) => {
  const world = kit(on, { enabled: true, projects: { "/code/b": { enabled: false } } })
  world.isFsBroken = true
  world.root = "/code/b"
  await start($)
  // Never read: the host keeps its verdict, although the global switch is on.
  expect(await answer($)).toBe("ask")
  expect(world.logs.some(line => line.includes("could not be loaded"))).toBe(true)
  expect(await say($, "on")).toContain("could not be saved")
  expect(world.saved.get("projects")).toEqual({ "/code/b": { enabled: false } })
  // Without any local value nothing is looked up, so the same broken disk changes nothing.
  world.put("projects", {})
  world.lookups = 0
  await goTo($, world, "/code/b")
  expect([world.bar, world.lookups]).toEqual(["auto-allow ON | jev OFF | auto-plan ON", 0])
})

test("a damaged local value: the switch counts as off, a setting takes its default and is named", async ($, on) => {
  const world = kit(on, { enabled: true, yesNoDefault: "no", projects: { "/code/a": { enabled: "yes" }, "/code/b": { yesNoDefault: "maybe" } } })
  await start($)
  expect(await answer($)).toBe("ask")
  await goTo($, world, "/code/b")
  expect(await say($, "status")).toContain('yes/no questions default answer: yes (saved value "maybe" is invalid) (/jev-auto-allow yes-no yes|no), set for this project; global: no')
})

test("the plan setting is local too, so auto-plan can differ between projects (golden rule G1.1)", async ($, on) => {
  const world = kit(on, { enabled: true, planApproval: "off" })
  await start($)
  expect(world.bar).toBe("auto-allow ON | jev OFF | auto-plan OFF")
  await say($, "plan first")
  expect(world.bar).toBe("auto-allow ON | jev OFF | auto-plan ON")
  await goTo($, world, "/code/b")
  expect(world.bar).toBe("auto-allow ON | jev OFF | auto-plan OFF")
})

const openPane = ($: Test, surface: "terminal" | "desktop") => $.ui.mount({ plugin: "jev-auto-allow", surface, component: "Pane", requestId: "jev-auto-allow", props: { title: "jev-auto-allow", isFocused: true, bodyColumns: 100, placement: "dock", scroll: { offset: 0, bodyRows: 40 }, view: {} } })
for (const surface of ["terminal", "desktop"] as const) {
  test(`the panel shows both scopes and changes the local Jev setting (${surface})`, async ($, on) => {
    const world = kit(on, { enabled: true, jev: "on" })
    await start($)
    const ui = await openPane($, surface)
    try {
      expect(await ui.find({ type: "Text", text: /^Local settings/ })).toBeDefined()
      expect(await ui.find({ type: "Text", text: /^Global settings/ })).toBeDefined()
      const local = () => ui.find({ key: "local-jev" })
      expect((await local())?.props).toMatchObject({ value: "inherit", options: [{ value: "inherit", label: "use global (on)" }, { value: "on" }, { value: "off" }] })
      expect((await ui.find({ key: "local-enabled" }))?.props).toMatchObject({ value: "inherit", autoFocus: true })
      expect(await ui.find({ type: "Text", text: "Jev classifier route: on (global)" })).toBeDefined()
      await ui.select({ key: "local-jev", value: "off" })
      expect([(await local())?.props.value, (await ui.find({ key: "jev" }))?.props.value, world.saved.get("jev"), world.saved.get("projects")]).toEqual(["off", "on", "on", { "/code/a": { jev: "off" } }])
      expect(world.bar).toBe("auto-allow ON | jev OFF | auto-plan ON")
      await ui.select({ key: "local-jev", value: "inherit" })
      expect([(await local())?.props.value, world.saved.get("projects"), world.bar]).toEqual(["inherit", {}, "auto-allow ON | jev ON | auto-plan ON"])
    } finally { await ui.unmount() }
  })
  test(`the panel changes the switch in both sections, and another project shows the global values (${surface})`, async ($, on) => {
    const world = kit(on, { enabled: true, jev: "on" })
    await start($)
    const ui = await openPane($, surface)
    try {
      await ui.select({ key: "local-enabled", value: "off" })
      expect([await answer($), world.saved.get("enabled")]).toEqual(["ask", true])
      await ui.select({ key: "enabled", value: "off" })
      await ui.select({ key: "local-enabled", value: "on" })
      expect([await answer($), world.saved.get("enabled"), (await ui.find({ key: "enabled" }))?.props.value]).toEqual(["allow", false, "off"])
      // A project where nothing is local shows the global values.
      await goTo($, world, "/code/b")
      expect([(await ui.find({ key: "local-enabled" }))?.props.value, await ui.find({ type: "Text", text: "jev-auto-allow: OFF" }) !== undefined]).toEqual(["inherit", true])
    } finally { await ui.unmount() }
  })
}

test("a project lookup that hangs ends at the deadlines, never with the global switch", { timeoutMs: 60_000 }, async ($, on) => {
  const clock = mock.clock(on)
  const world = kit(on, { enabled: true, projects: { "/code/b": { enabled: false } } }, true)
  world.isFsHung = true
  world.root = "/code/b"
  const load = $.turn.start({ text: "hi", turnId: "hung" })
  await clock.advance(121_000)
  await load
  expect(world.logs.some(line => line.includes("could not be read within 2 minutes"))).toBe(true)
  // A decision ends at its own deadline. The switch of this project was never read, so the host keeps its verdict, although the global switch is on.
  const asked = answer($)
  await clock.advance(19 * 60_000)
  expect(await asked).toBe("ask")
})
