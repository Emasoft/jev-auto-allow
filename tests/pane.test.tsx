import { expect, mock, test } from "claude-code/testing"
import type { On } from "claude-code"

const keys = ["yesNoDefault", "menuDefault", "jev", "planApproval", "planInjection"] as const
const labels = ["yes/no questions default answer", "multi choices menu prompt default pick", "Jev classifier route", "Approve plans default choice", "Plan improvement injection (3 max, then planApproval)"] as const
// WHY these defaults: the owner's orders of 2026-11-30 (yes; menu first; Jev off, opt-in; plan first after the three injection messages).
const defaults = ["yes", "first", "off", "first", "message"] as const
const alternatives = ["no", "cancel", "on", "second", "off"] as const
const values = [["yes", "no"], ["first", "cancel", "off"], ["on", "off"], ["first", "second", "off"], ["off", "message"]] as const
const command = (args: string) => ({ command: "jev-auto-allow", args, origin: { kind: "composer" } as const, presentation: { isFullscreen: false, columns: 120 } })
function setup(on: On, invalid = false) {
  const saved = new Map<string, unknown>(keys.map((key, i) => [key, invalid ? "maybe" : defaults[i]]))
  saved.set("enabled", true)
  const seen = { writes: [] as unknown[][], logs: [] as string[], refuse: false, opens: [] as unknown[], reads: 0, saved }
  on("store.get", ($, e) => { seen.reads++; return { value: saved.get(e.key) } })
  on("store.set", ($, e) => { if (seen.refuse) return { deny: "read-only disk" }; seen.writes.push([e.key, e.value]); saved.set(e.key, e.value); return { value: undefined } })
  on("session.start", () => ({ cwd: "/work" }))
  on("command.register", () => ({ value: { command: "jev-auto-allow" } }))
  on("tool.register", () => ({ value: { tool: "mcp__jev-auto-allow__self_test_mode" } }))
  on("command.run", () => ({ text: "" }))
  on("turn.start", ($, e) => ({ turnId: e.turnId }))
  on("ui.open", ($, e) => { seen.opens.push(e); return { value: { isPlaced: true } } })
  on("ui.status", () => ({ value: undefined }))
  on("ui.log", ($, e) => { seen.logs.push(e.text); return { value: undefined } })
  mock.clock(on)
  return seen
}
// WHY identical assertions at both widths and surfaces: one render path must expose all rows.
for (const surface of ["terminal", "desktop"] as const) for (const width of [40, 160]) {
  const pane = { plugin: "jev-auto-allow", surface, component: "Pane" as const, requestId: "jev-auto-allow", props: { title: "jev-auto-allow", isFocused: true, bodyColumns: width, placement: "dock" as const, scroll: { offset: 0, bodyRows: 30 }, view: {} } }
  test(`rows save and redraw every setting (${surface} ${width})`, async ($, on) => {
    const seen = setup(on)
    await $.session.start({ surface, isInteractive: true, cwd: "/work" })
    await $.command.run(command("show"))
    expect(seen.opens[0]).toMatchObject({ focus: true, closeOnEscape: true })
    const ui = await $.ui.mount(pane)
    try {
      // The switch and the five settings, in the local and in the global section.
      expect((await ui.findAll({ type: "Select" })).length).toBe(12)
      for (const [i, key] of keys.entries()) {
        const row = await ui.find({ key })
        expect(row?.props.label).toBe(labels[i])
        expect(row?.props.options).toEqual(values[i]!.map(value => ({ value })))
        expect(row?.props.value).toBe(defaults[i])
        expect(row?.props.autoFocus).toBeUndefined()
        await ui.select({ key, value: alternatives[i]! })
        expect(seen.writes[i]).toEqual([key, alternatives[i]])
        expect((await ui.find({ key }))?.props.value).toBe(alternatives[i])
      }
      // The chain line replaced an older "except questions, plans and subagent reports" claim, so it must say what the chain now does; without this the pane text has no test at all.
      expect(await ui.find({ type: "Text", text: /asks are judged by the chain in the README/ })).toBeDefined()
      expect(await ui.find({ type: "Text", text: /a dangerous rm, an organization requirement, then Jev, then the fallback/ })).toBeDefined()
    } finally { await ui.unmount() }
  })
  test(`failed pane saves stay visible and preserve values (${surface} ${width})`, async ($, on) => {
    const seen = setup(on, true)
    await $.session.start({ surface, isInteractive: true, cwd: "/work" })
    seen.refuse = true
    const ui = await $.ui.mount(pane)
    try {
      for (const [i, key] of keys.entries()) {
        await ui.select({ key, value: alternatives[i]! })
        expect(seen.logs[keys.length + i]).toContain("could not be saved")
        expect(seen.logs[keys.length + i]).toContain("read-only disk")
        expect(seen.logs[keys.length + i]).toMatch(/^\d{2}:\d{2}:\d{2} (?!jev-auto-allow)/)
        expect((await ui.find({ key }))?.props.value).toBe(defaults[i])
        expect(await ui.find({ type: "Text", text: `${labels[i]}: ${defaults[i]} (saved value "maybe" is invalid)` })).toBeDefined()
      }
      expect(seen.writes).toEqual([])
    } finally { await ui.unmount() }
  })
  test(`invalid values persist until successfully saved (${surface} ${width})`, async ($, on) => {
    setup(on, true)
    await $.session.start({ surface, isInteractive: true, cwd: "/work" })
    const ui = await $.ui.mount(pane)
    try {
      for (const [i, key] of keys.entries()) {
        const text = `${labels[i]}: ${defaults[i]} (saved value "maybe" is invalid)`
        expect((await $.command.run(command("status"))).text).toContain(text)
        expect(await ui.find({ type: "Text", text })).toBeDefined()
        await ui.select({ key, value: alternatives[i]! })
        expect(await ui.find({ type: "Text", text })).toBeUndefined()
        expect((await $.command.run(command("status"))).text).not.toContain(text)
        // WHY assert the NEW value is clean: merely losing the old text misses stale diagnostics.
        const stale = `${labels[i]}: ${alternatives[i]} (saved value "maybe" is invalid)`
        expect((await $.command.run(command("status"))).text).not.toContain(stale)
        expect(await ui.find({ type: "Text", text: stale })).toBeUndefined()
      }
    } finally { await ui.unmount() }
  })
  // WHY huge malformed store values must not flood status or the animated pane.
  test(`invalid diagnostics are bounded (${surface} ${width})`, async ($, on) => {
    const seen = setup(on)
    seen.saved.set("yesNoDefault", "x".repeat(200))
    await $.session.start({ surface, isInteractive: true, cwd: "/work" })
    const ui = await $.ui.mount(pane)
    try {
      const text = `${labels[0]}: yes (saved value ${JSON.stringify("x".repeat(200)).slice(0, 77)}... is invalid)`
      expect((await $.command.run(command("status"))).text).toContain(text)
      expect(await ui.find({ type: "Text", text })).toBeDefined()
    } finally { await ui.unmount() }
  })
  test(`next turn imports another sessions switch and settings (${surface} ${width})`, async ($, on) => {
    const seen = setup(on)
    await $.session.start({ surface, isInteractive: true, cwd: "/work" })
    const ui = await $.ui.mount(pane)
    try {
      keys.forEach((key, i) => seen.saved.set(key, alternatives[i]))
      seen.saved.set("enabled", false)
      await $.turn.start({ text: "next", turnId: "t1" })
      expect(seen.reads).toBe(14)
      const status = (await $.command.run(command("status"))).text
      expect(seen.reads).toBe(14)
      expect(status?.split("\n")[0]).toBe("OFF.")
      for (const [i, key] of keys.entries()) {
        expect((await ui.find({ key }))?.props.value).toBe(alternatives[i])
        expect(status).toContain(`${labels[i]}: ${alternatives[i]}`)
      }
      // The pane has two states; the ON text is asserted in "rows save and redraw every setting", not in this test. Without this check the OFF branch could be hard-wired to the ON text and nothing would fail.
      expect(await ui.find({ type: "Text", text: "jev-auto-allow answers nothing" })).toBeDefined()
      expect(await ui.find({ type: "Text", text: /asks are judged by the chain/ })).toBeUndefined()
      expect(seen.writes).toEqual([])
    } finally { await ui.unmount() }
  })
}
