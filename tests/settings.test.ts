import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import { DEFAULT_SETTINGS, USAGE, invalidSettingText, parseCommand, parseSettings } from '../hooks/logic.js'
import type { SettingKey, Settings } from '../hooks/logic.js'

// Settings of TRDD-VBABLM1V, increment I1. Expected values are written out here,
// never read from hooks/logic.ts: a test that compared the code with itself
// would stay green when a default changed.
const KEYS: SettingKey[] = ['yesNoDefault', 'menuDefault', 'jev', 'planApproval', 'planInjection']
// The owner's defaults of 2026-11-30 (TRDD-VBABLM1V): yes; menu first; Jev off (opt-in);
// plans get three feedback answers (injection message), then the approval (plan first).
const DECIDED: Settings = { yesNoDefault: 'yes', menuDefault: 'first', jev: 'off', planApproval: 'first', planInjection: 'message' }
// Every key differs from DECIDED, so a test that loads OTHER proves each key was read.
const OTHER: Settings = { yesNoDefault: 'no', menuDefault: 'cancel', jev: 'on', planApproval: 'second', planInjection: 'off' }

const LABELS: Record<SettingKey, string> = {
  yesNoDefault: "yes/no questions default answer",
  menuDefault: "multi choices menu prompt default pick",
  jev: "Jev classifier route",
  planApproval: "Approve plans default choice",
  planInjection: "Plan improvement injection (3 max, then planApproval)",
}

const COMMANDS: Record<SettingKey, string> = { yesNoDefault: "yes-no", menuDefault: "menu", jev: "jev", planApproval: "plan", planInjection: "plan-injection" }

const VALUES: Record<SettingKey, readonly string[]> = {
  yesNoDefault: ["yes", "no"],
  menuDefault: ["first", "cancel", "off"],
  jev: ["on", "off"],
  planApproval: ["first", "second", "off"],
  planInjection: ["off", "message"],
}

// The command event of a person typing `/jev-auto-allow <args>` in the composer.
function slash(args: string) {
  return {
    command: 'jev-auto-allow',
    args,
    origin: { kind: 'composer' } as const,
    presentation: { isFullscreen: false, columns: 120 },
  }
}

// One setting, picked from `other` for `key` and from DECIDED for the rest.
const onlyChanged = (key: SettingKey, other: Settings): Settings => ({ ...DECIDED, [key]: other[key] })

function expectSettings(text: string | undefined, settings: Settings): void {
  for (const key of KEYS) expect(text).toContain(`${LABELS[key]}: ${settings[key]} (`)
}

// The first line of /jev-auto-allow status is the switch alone.
function expectSwitch(text: string | undefined, word: 'ON' | 'OFF'): void {
  expect(text?.split('\n')[0]).toBe(`${word}.`)
}

// A store the test can read back: every read is counted and every write recorded.
// While `deny` holds a reason, every read is refused with it, as by a store that
// cannot be read ($.store.get then rejects); while `denyWrite` holds a reason, every
// write is refused the same way and nothing is recorded.
function stubStore(on: On, initial: Record<string, unknown>) {
  const saved = new Map<string, unknown>(Object.entries(initial))
  const seen = {
    reads: 0,
    writes: [] as Array<[string, unknown]>,
    deny: null as string | null,
    denyWrite: null as string | null,
    // While set, only reads of this key are refused: the other keys still work.
    denyOnly: null as { key: string; reason: string } | null,
    // Change a saved value between loads, as another session would.
    put: (key: string, value: unknown) => void saved.set(key, value),
  }
  on('store.get', ($, e) => {
    seen.reads += 1
    if (seen.deny !== null) return { deny: seen.deny }
    if (seen.denyOnly !== null && seen.denyOnly.key === e.key) return { deny: seen.denyOnly.reason }
    return { value: saved.get(e.key) }
  })
  on('store.set', ($, e) => {
    if (seen.denyWrite !== null) return { deny: seen.denyWrite }
    seen.writes.push([e.key, e.value])
    saved.set(e.key, e.value)
    return { value: undefined }
  })
  return seen
}

// Everything session.start passes on or calls: the $.ui.log lines are collected,
// and the command registrations and pane opens counted.
function stubSessionStart(on: On, register: 'ok' | 'refused' = 'ok') {
  const seen = { logged: [] as string[], registrations: 0, panes: 0 }
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', () => {
    seen.registrations += 1
    return register === 'ok' ? { value: { command: 'jev-auto-allow' } } : { deny: 'name taken' }
  })
  // The self-test mode tool (hooks/mode-switch.ts) is registered at every session start; answered here, it logs nothing, so the log counts below hold.
  on('tool.register', () => ({ value: { tool: 'mcp__jev-auto-allow__self_test_mode' } }))
  on('ui.open', () => {
    seen.panes += 1
    return { value: { isPlaced: true } }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', ($, e) => {
    seen.logged.push(e.text)
    return { value: undefined }
  })
  on('command.run', () => ({ text: '' }))
  on('classic.SessionStart', () => ({}))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  mock.clock(on)
  return seen
}

const start = { surface: 'terminal', isInteractive: true, cwd: '/work' } as const

// Plain unit tests of hooks/logic.ts.

// The defaults are the owner's choices of 2026-11-30 (yes, first, Jev off, and for
// plans three feedback answers then the approval), nothing else, written as
// literals: a comparison with SETTING_SPECS or DEFAULT_SETTINGS would stay green
// when a default changed.
test('the defaults are yes, first, off, first and message', () => {
  const parsed = parseSettings({})
  expect(parsed.invalid).toEqual([])
  for (const settings of [DEFAULT_SETTINGS, parsed.settings]) {
    expect(Object.keys(settings).sort()).toEqual(['jev', 'menuDefault', 'planApproval', 'planInjection', 'yesNoDefault'])
    expect(settings.yesNoDefault).toBe('yes')
    expect(settings.menuDefault).toBe('first')
    expect(settings.jev).toBe('off')
    expect(settings.planApproval).toBe('first')
    expect(settings.planInjection).toBe('message')
  }
})

// Every valid saved value of every key is kept as saved.
test('parseSettings keeps each valid saved value', () => {
  for (const key of KEYS) {
    for (const value of VALUES[key]) {
      const { settings, invalid } = parseSettings({ [key]: value })
      expect(settings[key]).toBe(value)
      expect(invalid).toEqual([])
    }
  }
})

// A value that is there but wrong falls back to the default and is reported, a missing one silently.
test('parseSettings reports an invalid value and uses its default', () => {
  const { settings, invalid } = parseSettings({ yesNoDefault: 'maybe', jev: true, menuDefault: undefined })
  expect(settings).toEqual(DECIDED)
  expect(invalid).toEqual([
    { key: 'yesNoDefault', raw: 'maybe' },
    { key: 'jev', raw: true },
  ])
  const line = invalidSettingText({ key: 'yesNoDefault', raw: 'maybe' })
  expect(line).toContain('"maybe"')
  expect(line).toContain('using yes')
  expect(line).toContain('/jev-auto-allow yes-no yes|no')
})

// USER 2026-11-29 removed 'off' from yesNoDefault. WHY this test: a store saved
// before that still holds 'off'; it must be reported and answer the default ('yes'
// since the owner's order of 2026-11-30), not be accepted, or the fallback would
// have a third answer nobody handles.
test('a saved yesNoDefault off is invalid and answers the default yes', () => {
  const { settings, invalid } = parseSettings({ yesNoDefault: 'off' })
  expect(settings.yesNoDefault).toBe('yes')
  expect(invalid).toEqual([{ key: 'yesNoDefault', raw: 'off' }])
})

// Each form maps to its command; anything else, including a bad value, is a usage request.
test('parseCommand reads every form and turns anything else into usage', () => {
  expect(parseCommand('')).toEqual({ kind: 'toggle' })
  expect(parseCommand('  ')).toEqual({ kind: 'toggle' })
  // Without a word for the scope a change is for this project (owner, 2026-12-23).
  expect(parseCommand('on')).toEqual({ kind: 'switch', enabled: true, scope: 'local' })
  expect(parseCommand('OFF')).toEqual({ kind: 'switch', enabled: false, scope: 'local' })
  expect(parseCommand('inherit')).toEqual({ kind: 'switch', enabled: null, scope: 'local' })
  expect(parseCommand('Global  ON')).toEqual({ kind: 'switch', enabled: true, scope: 'global' })
  expect(parseCommand('global off')).toEqual({ kind: 'switch', enabled: false, scope: 'global' })
  expect(parseCommand('status')).toEqual({ kind: 'status' })
  expect(parseCommand('show')).toEqual({ kind: 'show' })
  for (const key of KEYS) {
    for (const value of VALUES[key]) {
      expect(parseCommand(`${COMMANDS[key]} ${value}`)).toEqual({ kind: 'set', key, value, scope: 'local' })
      expect(parseCommand(`global ${COMMANDS[key]} ${value}`)).toEqual({ kind: 'set', key, value, scope: 'global' })
    }
    expect(parseCommand(`${COMMANDS[key]} inherit`)).toEqual({ kind: 'set', key, value: null, scope: 'local' })
  }
  expect(parseCommand('Jev  OFF')).toEqual({ kind: 'set', key: 'jev', value: 'off', scope: 'local' })
  for (const args of ['global', 'global status', 'global show', 'global inherit', 'global jev inherit', 'global global on', 'on global', 'inherit jev', 'bogus', 'onn', 'jev', 'jev maybe', 'yes-no on', 'plan first extra', 'status now', 'default deny']) {
    expect(parseCommand(args)).toEqual({ kind: 'usage' })
  }
})

// Wiring tests through the kit.

// With nothing saved, a session start loads the decided defaults and writes nothing.
for (const surface of ['terminal', 'desktop'] as const) {
  test(`status lists the four defaults when the store is empty (${surface})`, async ($, on) => {
    stubSessionStart(on)
    const store = stubStore(on, {})

    await $.session.start({ ...start, surface })
    const status = await $.command.run(slash('status'))
    expectSwitch(status.text, 'OFF')
    expectSettings(status.text, DECIDED)
    expect(store.writes).toEqual([])
  })
}

// Each key is read from its own store key: a swap between two keys turns this red.
for (const key of KEYS) {
  test(`session start loads the saved ${key} and leaves the other three at their defaults`, async ($, on) => {
    stubSessionStart(on)
    const store = stubStore(on, { [key]: OTHER[key] })

    await $.session.start(start)
    expectSettings((await $.command.run(slash('status'))).text, onlyChanged(key, OTHER))
    expect(store.writes).toEqual([])
  })
}

// A bad saved value: default used, one transcript line naming it, the store left as it is.
test('an invalid saved value falls back to its default, logs one line and writes nothing', async ($, on) => {
  const { logged } = stubSessionStart(on)
  const store = stubStore(on, { yesNoDefault: 'maybe' })

  await $.session.start(start)
  expectSettings((await $.command.run(slash('status'))).text, DECIDED)
  expect(logged.length).toBe(1)
  expect(logged[0]).toContain('"maybe"')
  expect(logged[0]).toContain('using yes')
  expect(store.writes).toEqual([])
})

// Each command form saves exactly its key and value, and status shows the new value.
for (const key of KEYS) {
  test(`/jev-auto-allow ${COMMANDS[key]} writes ${key}`, async ($, on) => {
    stubSessionStart(on)
    const store = stubStore(on, {})
    const expected: Array<[string, unknown]> = []

    for (const value of VALUES[key]) {
      const reply = await $.command.run(slash(`global ${COMMANDS[key]} ${value}`))
      expected.push([key, value])
      expect(store.writes).toEqual(expected)
      expect(reply.text).toBe(`${LABELS[key]} set to ${value} for all projects.`)
      expectSettings((await $.command.run(slash('status'))).text, { ...DECIDED, [key]: value })
    }
  })
}

// Before I1 an unknown argument toggled the switch; now it only answers with the usage line.
test('an unknown argument answers with usage, writes nothing and leaves the switch on', async ($, on) => {
  stubSessionStart(on)
  const store = stubStore(on, { enabled: true })

  await $.session.start(start)
  for (const args of ['bogus', 'onn', 'jev', 'jev maybe', 'yes-no on', 'plan first extra', 'default deny']) {
    const reply = await $.command.run(slash(args))
    expect(reply.text).toBe(USAGE)
    expect(reply.text).toContain('Usage: /jev-auto-allow')
    expectSwitch((await $.command.run(slash('status'))).text, 'ON')
  }
  expect(store.writes).toEqual([])
})

// WHY these classic.SessionStart calls are not real /clear or /resume: the kit
// does not reset $.state; they exercise a reload within the SAME state.
// All four settings and the switch come back, read only.
for (const source of ['clear', 'resume', 'fork'] as const) {
  test(`reloads the four settings and the switch after ${source} without writing the store`, async ($, on) => {
    stubSessionStart(on)
    const store = stubStore(on, { enabled: true, ...OTHER })

    // Startup keeps $.state, so it must not reload.
    await $.classic.SessionStart({ source: 'startup' })
    const before = (await $.command.run(slash('status'))).text
    expectSwitch(before, 'OFF')
    expectSettings(before, DECIDED)

    await $.classic.SessionStart({ source })
    const after = (await $.command.run(slash('status'))).text
    expectSwitch(after, 'ON')
    expectSettings(after, OTHER)
    expect(store.writes).toEqual([])
  })
}

// Where classic.SessionStart never arrives, the first turn.start does the load.
test('the first turn.start loads the settings and the switch when nothing else did', async ($, on) => {
  stubSessionStart(on)
  const store = stubStore(on, { enabled: true, ...OTHER })

  await $.turn.start({ text: 'hi', turnId: 't1' })
  const status = (await $.command.run(slash('status'))).text
  expectSwitch(status, 'ON')
  expectSettings(status, OTHER)
  expect(store.writes).toEqual([])
})

// WHY count exactly: every turn reads the five settings and the switch; status must read zero.
test('each turn reloads the six global values and the local ones and status reads zero', async ($, on) => {
  const { logged } = stubSessionStart(on)
  const store = stubStore(on, { enabled: true, ...OTHER, planApproval: 'never' })

  await $.session.start(start)
  const first = (await $.command.run(slash('status'))).text
  // The invalid planApproval answers its default, first (owner, 2026-11-30).
  expectSettings(first, { ...OTHER, planApproval: 'first' })
  // A load reads each of the five settings and the switch once.
  expect(store.reads).toBe(7)

  await $.turn.start({ text: 'hi', turnId: 't1' })
  expect(store.reads).toBe(14)
  expect((await $.command.run(slash('status'))).text).toBe(first)
  expect(store.reads).toBe(14)
  await $.turn.start({ text: 'again', turnId: 't2' })
  expect(store.reads).toBe(21)
  await $.classic.SessionStart({ source: 'clear' })
  expect(store.reads).toBe(28)
  expect(store.writes).toEqual([])
  // One line for the bad planApproval, from the session start: the clear finds the
  // same bad value and stays silent (before I2a: one line per load, 2).
  expect(logged.length).toBe(1)
})

// The command is registered last in session.start: a refused registration must not skip the load.
test('a refused command registration still loads the settings and logs why', async ($, on) => {
  const { logged } = stubSessionStart(on, 'refused')
  const store = stubStore(on, { enabled: true, ...OTHER })

  await $.session.start(start)
  const status = (await $.command.run(slash('status'))).text
  expectSwitch(status, 'ON')
  expectSettings(status, OTHER)
  expect(logged.some(line => line.includes('could not be registered'))).toBe(true)
  expect(store.writes).toEqual([])
})

// Claude Code prints a command's reply after the plugin's name, so a reply that
// starts with "jev-auto-allow" shows the name twice (seen in the I1 probe).
const ARGS = ['', 'on', 'off', 'inherit', 'global on', 'global off', 'status', 'show', 'yes-no yes', 'global menu cancel', 'jev off', 'jev inherit', 'plan first', 'bogus']
test('no command reply starts with the plugin name', async ($, on) => {
  stubSessionStart(on)
  const store = stubStore(on, {})

  // ARGS covers all six kinds of command, so no kind's reply goes unchecked.
  expect([...new Set(ARGS.map(args => parseCommand(args).kind))].sort()).toEqual([
    'set',
    'show',
    'status',
    'switch',
    'toggle',
    'usage',
  ])
  for (const args of ARGS) {
    const reply = await $.command.run(slash(args))
    expect(reply.text).toBeDefined()
    expect(reply.text?.startsWith('jev-auto-allow')).toBe(false)
  }

  // Status with the line a failed load adds, too.
  store.deny = 'disk unreadable'
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const status = (await $.command.run(slash('status'))).text
  expect(status).toContain('could not be loaded')
  expect(status?.startsWith('jev-auto-allow')).toBe(false)
})

// The engine starts each $.ui.log line with the plugin's name, so a line that
// starts with "jev-auto-allow" shows the name twice (seen in the I1 review probe).
// All four log lines: an invalid saved value, a refused registration, a failed load,
// and the load that works again. These four come from the session hooks; the tool.check and
// PermissionRequest hooks write a line only for a fallback, a model id other than the measured
// one, or a failed listing of / (pathEnv), and none of those occurs in this test.
test('no log line starts with the plugin name', async ($, on) => {
  const { logged } = stubSessionStart(on, 'refused')
  const store = stubStore(on, { yesNoDefault: 'maybe' })

  await $.session.start(start)
  store.deny = 'disk unreadable'
  await $.classic.SessionStart({ source: 'clear' })
  store.deny = null
  await $.classic.SessionStart({ source: 'clear' })

  // Four lines: the invalid-value line is written once. The load that failed in
  // between changed nothing (all or nothing), so the load that recovered finds the
  // same bad value as the first one and stays silent. Before I2a every load wrote
  // the line, which made 5.
  expect(logged.length).toBe(4)
  expect(logged.some(line => line.includes('"maybe"'))).toBe(true)
  expect(logged.some(line => line.includes('could not be registered'))).toBe(true)
  expect(logged.some(line => line.includes('could not be loaded'))).toBe(true)
  expect(logged.some(line => line.includes('loaded again'))).toBe(true)
  for (const line of logged) expect(line).toMatch(/^\d{2}:\d{2}:\d{2} (?!jev-auto-allow)/)
})

// Review of I1, item 1. Before the fix a store read that failed made the engine
// skip the whole session.start hook: no command (reproduced on the
// unfixed tree). Now the command comes up (the pane opens on demand via AbovePrompt), the failure is surfaced in
// one transcript line and in status, and the settings stay at their defaults.
// I3 clause 2: a failed load no longer forces the switch OFF — it keeps the value
// the person chose here (OFF, since this session never saved ON), and every ask
// is answered by the configured fallback while the store stays unread.
test('a store that cannot be read at session start still registers the command and surfaces the failure', async ($, on) => {
  const session = stubSessionStart(on)
  const store = stubStore(on, { enabled: true, ...OTHER })
  store.deny = 'disk unreadable'

  await $.session.start(start)
  expect(session.registrations).toBe(1)
  expect(session.panes).toBe(0)
  expect(session.logged.length).toBe(1)
  expect(session.logged[0]).toContain('could not be loaded')
  expect(session.logged[0]).toContain('disk unreadable')
  const status = (await $.command.run(slash('status'))).text
  expectSwitch(status, 'OFF')
  expect(status).toContain('disk unreadable')
  expect(status).toContain('answered by the fallback setting instead')
  expectSettings(status, DECIDED)
  expect(store.writes).toEqual([])
})

// A failure that repeats on every turn logs once; a failure whose text changes is the same
// outage (review: acting on the text logged and forced OFF every turn).
test('turn.starts that keep failing retry each turn and log the same failure once', async ($, on) => {
  const { logged } = stubSessionStart(on)
  const store = stubStore(on, {})
  store.deny = 'disk unreadable'

  await $.session.start(start)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.turn.start({ text: 'again', turnId: 't2' })
  // Each attempt stops at its first read: one at session start, one per turn.start.
  expect(store.reads).toBe(3)
  expect(logged.length).toBe(1)

  // A different text is still the same outage: the status shows the latest text,
  // nothing is logged, and a switch the person gave meanwhile is not undone.
  store.deny = 'permission denied'
  await $.turn.start({ text: 'more', turnId: 't3' })
  expect(logged.length).toBe(1)
  const status = (await $.command.run(slash('status'))).text
  expect(status).toContain('permission denied')
  expect(status).not.toContain('disk unreadable')
})

// A transient failure heals: the next turn.start loads, and the error is cleared.
test('when the store recovers, the next turn.start loads the settings and clears the error', async ($, on) => {
  const { logged } = stubSessionStart(on)
  const store = stubStore(on, { enabled: true, ...OTHER })
  store.deny = 'disk unreadable'
  await $.session.start(start)

  store.deny = null
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const status = (await $.command.run(slash('status'))).text
  expectSwitch(status, 'ON')
  expectSettings(status, OTHER)
  expect(status).not.toContain('could not be loaded')
  const reads = store.reads
  await $.turn.start({ text: 'again', turnId: 't2' })
  expect(store.reads).toBe(reads + 7)

  // The error was cleared (one "loaded again" line, the second), so the same failure
  // later is a new outage and is logged again (the third).
  store.deny = 'disk unreadable'
  await $.classic.SessionStart({ source: 'clear' })
  expect(logged.length).toBe(3)
  expect(store.writes).toEqual([])
})

// A hot reload runs session.start again with $.state kept. I3 clause 2 replaced
// the old force-OFF branch: a failed load leaves the switch exactly as the
// person set it, and the next load picks the store up again.
test('a failed load after a good one keeps the switch the person chose until a load succeeds', async ($, on) => {
  const { logged } = stubSessionStart(on)
  const store = stubStore(on, { enabled: true })
  await $.session.start(start)
  expectSwitch((await $.command.run(slash('status'))).text, 'ON')

  store.deny = 'disk unreadable'
  await $.session.start(start)
  const during = (await $.command.run(slash('status'))).text
  expectSwitch(during, 'ON')
  expect(during).toContain('could not be loaded')
  expect(during).toContain('answered by the fallback setting instead')
  expect(logged.length).toBe(1)

  store.deny = null
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const after = (await $.command.run(slash('status'))).text
  expectSwitch(after, 'ON')
  expect(after).not.toContain('could not be loaded')
  expect(store.writes).toEqual([])
})

// "on" and "off" after a setting's name set that setting, never the switch.
test('/jev-auto-allow jev on changes jev and not the switch', async ($, on) => {
  stubSessionStart(on)
  const store = stubStore(on, { jev: 'off' })
  await $.session.start(start)

  const reply = await $.command.run(slash('global jev on'))
  expect(reply.text).toContain('Jev classifier route set to on for all projects.')
  expect(store.writes).toEqual([['jev', 'on']])
  const status = (await $.command.run(slash('status'))).text
  expectSwitch(status, 'OFF')
  expectSettings(status, { ...DECIDED, jev: 'on' })

  await $.command.run(slash('global on'))
  await $.command.run(slash('global jev off'))
  expect(store.writes).toEqual([['jev', 'on'], ['enabled', true], ['jev', 'off']])
  const after = (await $.command.run(slash('status'))).text
  expectSwitch(after, 'ON')
  expectSettings(after, { ...DECIDED, jev: 'off' })
})

// The switch forms write the switch alone: the four settings stay as loaded.
test('the switch commands leave the settings unchanged', async ($, on) => {
  stubSessionStart(on)
  const store = stubStore(on, { ...OTHER })
  await $.session.start(start)

  // Review of I1, item 2: the ON reply no longer claims every call is approved.
  expect((await $.command.run(slash('global on'))).text).toBe(
    'Switched ON for all projects. In this project: ON: permission prompts are approved automatically, except those the README lists.',
  )
  expect((await $.command.run(slash('global off'))).text).toBe('Switched OFF for all projects. In this project: OFF: jev-auto-allow no longer answers prompts.')
  await $.command.run(slash('global on'))
  expect(store.writes).toEqual([
    ['enabled', true],
    ['enabled', false],
    ['enabled', true],
  ])
  const status = (await $.command.run(slash('status'))).text
  expectSwitch(status, 'ON')
  expectSettings(status, OTHER)
})


// Follow-up review, item 1: the transition counts, not the text. An engine error
// carries a timestamp or a request id, so its text differs every turn.
test('/jev-auto-allow on during an outage stays on across failing turns whose error text changes', async ($, on) => {
  const { logged } = stubSessionStart(on)
  const store = stubStore(on, {})
  store.deny = 'boom 1'
  await $.session.start(start)
  expect(logged.length).toBe(1)

  await $.command.run(slash('global on'))
  expectSwitch((await $.command.run(slash('status'))).text, 'ON')
  for (const n of [2, 3, 4]) {
    store.deny = `boom ${n}`
    await $.turn.start({ text: 'hi', turnId: `t${n}` })
    const status = (await $.command.run(slash('status'))).text
    expectSwitch(status, 'ON')
    expect(status).toContain(`boom ${n}`)
  }
  expect(logged.length).toBe(1)
})

// Follow-up review, item 2: a refused store write is a visible reply, not a throw,
// and the switch or setting stays as it was.
test('a refused store write answers with one line and changes nothing', async ($, on) => {
  stubSessionStart(on)
  const store = stubStore(on, {})
  await $.session.start(start)
  store.denyWrite = 'read-only disk'

  // WHY 'jev on': the refused value must differ from the default (Jev off since
  // 2026-11-30), or the DECIDED check below could not see it slip into state.
  for (const args of ['global on', 'global jev on']) {
    const reply = await $.command.run(slash(args))
    expect(reply.text).toContain('could not be saved')
    expect(reply.text).toContain('read-only disk')
    expect(reply.text?.includes('\n')).toBe(false)
    expect(reply.text?.startsWith('jev-auto-allow')).toBe(false)
  }
  // A local change says so too: here the project folder cannot even be read.
  expect((await $.command.run(slash(''))).text).toContain('could not be saved')
  const status = (await $.command.run(slash('status'))).text
  expectSwitch(status, 'OFF')
  expectSettings(status, DECIDED)
  expect(store.writes).toEqual([])
})

// Follow-up review, item 3: recovery is stated once.
test('a recovered load writes one loaded-again line and a later good load none', async ($, on) => {
  const { logged } = stubSessionStart(on)
  const store = stubStore(on, {})
  store.deny = 'disk unreadable'
  await $.session.start(start)
  const again = () => logged.filter(line => line.includes('loaded again')).length
  expect(again()).toBe(0)

  store.deny = null
  await $.turn.start({ text: 'hi', turnId: 't1' })
  expect(again()).toBe(1)
  expect(logged.length).toBe(2)

  await $.classic.SessionStart({ source: 'clear' })
  await $.turn.start({ text: 'again', turnId: 't2' })
  expect(again()).toBe(1)
  expect(logged.length).toBe(2)
})

// I2a: a load is all or nothing. Four settings read fine, the `enabled` read
// refuses: the outage line is the only line written, and the settings the session
// already had stay. The invalid value in the store must not be marked as logged
// either: the load that works later still has to tell the person about it.
test('a partial load writes only the outage line and changes neither the settings nor the switch', async ($, on) => {
  const { logged } = stubSessionStart(on)
  const store = stubStore(on, {})
  await $.session.start(start)
  expect(logged).toEqual([])

  store.put('enabled', true)
  // WHY 'on': a value that differs from the default (Jev off since 2026-11-30), so
  // the two status checks below can tell a skipped load from a done one.
  store.put('jev', 'on')
  store.put('yesNoDefault', 'maybe')
  store.denyOnly = { key: 'enabled', reason: 'disk unreadable' }
  await $.classic.SessionStart({ source: 'clear' })
  expect(logged.length).toBe(1)
  expect(logged[0]).toContain('could not be loaded')
  const status = (await $.command.run(slash('status'))).text
  expectSwitch(status, 'OFF')
  expectSettings(status, DECIDED)
  expect(status).toContain('disk unreadable')

  // The store works again: the invalid line was never written, so it is written now.
  store.denyOnly = null
  await $.classic.SessionStart({ source: 'clear' })
  expect(logged.length).toBe(3)
  expect(logged[1]).toContain('"maybe"')
  expect(logged[2]).toContain('loaded again')
  const after = (await $.command.run(slash('status'))).text
  expectSwitch(after, 'ON')
  expectSettings(after, { ...DECIDED, jev: 'on' })
  expect(store.writes).toEqual([])
})

// I2a: I2b reloads on every turn.start, so one bad saved value must not print its
// line every turn.
test('the same invalid value is logged once however often the settings load', async ($, on) => {
  const { logged } = stubSessionStart(on)
  stubStore(on, { yesNoDefault: 'maybe' })

  await $.session.start(start)
  await $.classic.SessionStart({ source: 'clear' })
  await $.classic.SessionStart({ source: 'resume' })
  expect(logged.length).toBe(1)
  expect(logged[0]).toContain('"maybe"')
})

test('a different invalid value for the same key is logged again', async ($, on) => {
  const { logged } = stubSessionStart(on)
  const store = stubStore(on, { yesNoDefault: 'maybe' })

  await $.session.start(start)
  store.put('yesNoDefault', 'perhaps')
  await $.classic.SessionStart({ source: 'clear' })
  expect(logged.length).toBe(2)
  expect(logged[1]).toContain('"perhaps"')
  // A bad value of another key is its own entry.
  store.put('jev', 'maybe')
  await $.classic.SessionStart({ source: 'clear' })
  expect(logged.length).toBe(3)
  expect(logged[2]).toContain('Jev classifier')
})

test('a key that was valid in between logs its first invalid value again', async ($, on) => {
  const { logged } = stubSessionStart(on)
  const store = stubStore(on, { yesNoDefault: 'maybe' })

  await $.session.start(start)
  store.put('yesNoDefault', 'perhaps')
  await $.classic.SessionStart({ source: 'clear' })
  store.put('yesNoDefault', 'yes')
  await $.classic.SessionStart({ source: 'clear' })
  expect(logged.length).toBe(2)
  store.put('yesNoDefault', 'maybe')
  await $.classic.SessionStart({ source: 'clear' })
  expect(logged.length).toBe(3)
  expect(logged[2]).toContain('"maybe"')

  // Valid in between, then the same bad value as just before: the newest value
  // is the one remembered, and a valid load forgets it.
  store.put('yesNoDefault', 'yes')
  await $.classic.SessionStart({ source: 'clear' })
  store.put('yesNoDefault', 'maybe')
  await $.classic.SessionStart({ source: 'clear' })
  expect(logged.length).toBe(4)
})

// Owner, 2026-12-22: the status line shows whether the mod is on, whether Jev is used and whether plans are answered automatically.
test('the status line shows the mod, Jev and the plan setting, follows a change at once, and is empty while the mod is off', async ($, on) => {
  const shown: (string | undefined)[] = []
  on('ui.status', (_$, e) => {
    shown.push(e.text)
    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('command.run', () => ({ text: '' }))
  mock.store(on, { jev: 'off', planApproval: 'first' })
  const say = async (args: string) => {
    await $.command.run(slash(args))
    return shown.at(-1)
  }
  expect(await say('global jev off')).toBe(undefined)
  // The switch alone, before any load, has not read the plan setting.
  expect(await say('global plan first')).toBe(undefined)
  expect(await say('global on')).toBe('auto-allow ON | jev OFF | auto-plan ON')
  expect(await say('global jev on')).toBe('auto-allow ON | jev ON | auto-plan ON')
  expect(await say('global plan off')).toBe('auto-allow ON | jev ON | auto-plan OFF')
  expect(await say('global plan second')).toBe('auto-allow ON | jev ON | auto-plan ON')
  expect(await say('global off')).toBe(undefined)
})
