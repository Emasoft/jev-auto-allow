import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { DECISION_RING_MAX, ringLines, ringPush, ringReason, RING_REASON_MAX } from '../hooks/logic.js'

const run = (args: string) => ({ command: 'jev-auto-allow', args, origin: { kind: 'composer' } as const, presentation: { isFullscreen: false, columns: 120 } })

// The one pane drawing every ring assertion mounts; surfaces and widths are
// covered by tests/pane.test.tsx, so the ring is asserted on one drawing.
const PANE = { plugin: 'jev-auto-allow', surface: 'terminal' as const, component: 'Pane' as const, requestId: 'jev-auto-allow', props: { title: 'jev-auto-allow', isFocused: true, bodyColumns: 120, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 30 }, view: {} } }

// The store the mod reads at decision time: the switch ON and Jev off, so a
// decided ask answers the yes/no default without a Jev process. Registered once
// per test (the kit refuses a second registration); `saved` is mutable.
function stubStore(on: On, enabled: boolean) {
  const saved = new Map<string, unknown>([['enabled', enabled], ['yesNoDefault', 'yes'], ['jev', 'off']])
  on('store.get', ($, e) => ({ value: saved.get(e.key) }))
  on('store.set', ($, e) => { saved.set(e.key, e.value); return { value: undefined } })
  return saved
}

// What every decided ask needs besides the store: the permission check beneath,
// the silent API calls, and a cwd the path floors can resolve against.
function stubWorld(on: On) {
  on('classic.Elicitation', () => ({}))
  on('tool.check', () => ({ decision: 'ask' as const, reason: 'no rule' }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.root', () => ({ value: '/work' }))
  on('fs.list', () => ({ value: [{ name: 'work', kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false }] }))
  on('fs.stat', ($, e) => (e.path === '/work' || e.path === '/' ? { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false, realPath: e.path } } : { deny: 'no such path' }))
}

// The switch is held in $.state (switchAtom), loaded from the store by
// session.start or a command: the Elicitation handler reads the atom, so a test
// turns it on through the command, as a person would.
const switchOn = ($: Engine) => $.command.run(run('global on'))
const switchOff = ($: Engine) => $.command.run(run('global off'))

// --- Elicitation (I8, item 1) ---

test('an MCP elicitation is declined while the mod is on, and passed through while off', async ($, on) => {
  stubWorld(on)
  stubStore(on, true)
  // ON: the hook blocks, which the engine reads as a decline (ClassicResultFields
  // has no Elicitation entry, so `block` is the only answer a mod can give).
  await switchOn($)
  const onResult = await $.classic.Elicitation({ mcp_server_name: 'x', message: 'm', mode: 'form' })
  expect(onResult.block).toBe('jev-auto-allow declines MCP dialogs while it is on')
  // OFF: the next(e) result, untouched.
  await switchOff($)
  const offResult = await $.classic.Elicitation({ mcp_server_name: 'x', message: 'm', mode: 'form' })
  expect(offResult.block).toBeUndefined()
})

test('an elicitation after the switch is turned off mid-session is no longer declined', async ($, on) => {
  stubWorld(on)
  stubStore(on, true)
  await switchOn($)
  expect((await $.classic.Elicitation({ mcp_server_name: 'x', message: 'm', mode: 'form' })).block).toBeDefined()
  await switchOff($)
  expect((await $.classic.Elicitation({ mcp_server_name: 'x', message: 'm', mode: 'form' })).block).toBeUndefined()
})

// TRDD-VBABLM1V: the history is only shown to the person, so a failed write of it must not change an answer.
test("an allowed call stays allowed when its history entry cannot be saved", async ($, on) => {
  stubWorld(on)
  stubStore(on, true)
  let tries = 0
  on("state.set", (_$, e, next) => {
    if (e.key !== "decisions") return next(e)
    tries += 1
    return { deny: "state unwritable" }
  })
  await switchOn($)
  expect((await $.tool.check({ tool: "Bash", input: { command: "make hello" } })).decision).toBe("allow")
  expect(tries).toBe(1)
})

// Owner, 2026-11-30: "the failed read must simply retried. it must work in some way after many attempts."
test("a store read that fails is tried again: the saved settings still decide after several failures, and a store that stays down denies", async ($, on) => {
  stubWorld(on)
  const saved = new Map<string, unknown>([["enabled", true], ["yesNoDefault", "yes"], ["jev", "off"]])
  let failures = 0
  let waits: number[] = []
  // Only one key fails, so that no other read of the store uses up a failure.
  on("store.get", (_$, e) => (e.key === "jev" && failures > 0 && failures-- > 0 ? { deny: "busy" } : { value: saved.get(e.key) }))
  on("store.set", (_$, e) => { saved.set(e.key, e.value); return { value: undefined } })
  on("clock.sleep", (_$, e) => { waits.push(e.ms); return { value: undefined } })
  await switchOn($)
  const ask = async () => (await $.tool.check({ tool: "Bash", input: { command: "make hello" } })).decision
  failures = 5
  waits = []
  expect([await ask(), waits]).toEqual(["allow", [50, 150, 300, 600, 900]])
  failures = Number.POSITIVE_INFINITY
  expect(await ask()).toBe("deny")
})
// --- the decision ring (I8, item 2) ---

test('the ring keeps only the last 20 entries, newest first', () => {
  let ring: ReturnType<typeof ringPush> = []
  for (let n = 1; n <= 25; n++) {
    ring = ringPush(ring, { tool: `Tool${n}`, decision: n % 2 === 0 ? 'allow' : 'deny', reason: `r${n}` })
  }
  expect(ring.length).toBe(DECISION_RING_MAX)
  expect(DECISION_RING_MAX).toBe(20)
  // Newest first: the last pushed is first, and the first five fell off the end.
  expect(ring[0]?.tool).toBe('Tool25')
  expect(ring[19]?.tool).toBe('Tool6')
  expect(ring.some(entry => entry.tool === 'Tool5')).toBe(false)
})

test('ringPush never mutates the ring it was given', () => {
  const ring = [{ tool: 'Write', decision: 'allow' as const, reason: 'x' }]
  const next = ringPush(ring, { tool: 'Bash', decision: 'deny', reason: 'y' })
  expect(ring.length).toBe(1)
  expect(next.length).toBe(2)
  expect(next).not.toBe(ring)
})

test('ringReason keeps one line and cuts a long reason', () => {
  expect(ringReason(undefined)).toBe('')
  expect(ringReason('first line\nsecond line')).toBe('first line')
  const long = ringReason('x'.repeat(RING_REASON_MAX + 10))
  expect(long.length).toBe(RING_REASON_MAX)
  expect(long.endsWith('...')).toBe(true)
})

test('ringLines numbers the rows newest first', () => {
  expect(ringLines([
    { tool: 'Write', decision: 'allow', reason: 'the Jev answer was malformed' },
    { tool: 'Bash', decision: 'deny', reason: '' },
  ])).toEqual(['1. Write: allow - the Jev answer was malformed', '2. Bash: deny'])
})

test('every decided ask at tool.check appends one ring entry, a pass-through none', async ($, on) => {
  stubWorld(on)
  stubStore(on, true)
  await switchOn($)
  // ON, an ask: decided (yes/no default yes) and recorded once.
  await $.tool.check({ tool: 'Write', input: { file_path: '/work/a.md', content: 'x' } })
  let ui = await $.ui.mount(PANE)
  try {
    expect(await ui.find({ type: 'Text', text: '1. Write: allow' })).toBeDefined()
  } finally { await ui.unmount() }
  // OFF: the ask passes through and nothing is recorded.
  await switchOff($)
  await $.tool.check({ tool: 'Write', input: { file_path: '/work/b.md', content: 'x' } })
  ui = await $.ui.mount(PANE)
  try {
    // Still exactly one entry: the OFF ask added none.
    expect(await ui.findAll({ type: 'Text', text: /^\d+\. / })).toHaveLength(1)
  } finally { await ui.unmount() }
})

test('a PermissionRequest decision also appends one ring entry', async ($, on) => {
  stubWorld(on)
  stubStore(on, true)
  on('classic.PermissionRequest', () => ({}))
  await switchOn($)
  const answer = await $.classic.PermissionRequest({ tool_name: 'Write', tool_input: { file_path: '/work/a.md', content: 'x' } })
  expect(answer.decision?.behavior).toBe('allow')
  const ui = await $.ui.mount(PANE)
  try {
    expect(await ui.find({ type: 'Text', text: '1. Write: allow' })).toBeDefined()
  } finally { await ui.unmount() }
})

test("a declined MCP form appends one ring entry, one passed through while off none", async ($, on) => {
  stubWorld(on)
  stubStore(on, true)
  await switchOn($)
  await $.classic.Elicitation({ mcp_server_name: "x", message: "m", mode: "form" })
  await switchOff($)
  await $.classic.Elicitation({ mcp_server_name: "x", message: "m", mode: "form" })
  const ui = await $.ui.mount(PANE)
  try {
    expect(await ui.findAll({ type: "Text", text: /^\d+\. / })).toHaveLength(1)
    expect(await ui.find({ type: "Text", text: "1. MCP form: deny - MCP dialogs are declined while the mod is on" })).toBeDefined()
  } finally { await ui.unmount() }
})
test('the pane shows no ring section before the first decision', async ($, on) => {
  stubWorld(on)
  stubStore(on, true)
  await switchOn($)
  const ui = await $.ui.mount(PANE)
  try {
    expect(await ui.find({ type: 'Text', text: /decisions \(newest first\)/ })).toBeUndefined()
  } finally { await ui.unmount() }
})
