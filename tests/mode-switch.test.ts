import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import { changeAction, modeCheckRefusal } from '../hooks/mode-switch.js'

// The self-test permission mode switch (hooks/mode-switch.ts): only tightens to Manual (default), goes back
// once to the mode it recorded itself, and never sends its own ask to the person.

const TOOL = 'mcp__jev-auto-allow__self_test_mode'
const slash = (args: string) => ({ command: 'jev-auto-allow', args, origin: { kind: 'composer' } as const, presentation: { isFullscreen: false, columns: 120 } })
const stopped = (more: object = {}) => ({ stop_hook_active: false, last_assistant_message: 'Done.', background_tasks: [], session_crons: [], ...more })
const done = (reason: 'answer' | 'error' | 'aborted') => ({ answer: '', durationMs: 1, isAborted: reason === 'aborted', turnId: 't', reason })

// The world beneath: the engine's mode (applied when a permission answer carries setMode, as the engine
// applies it), the core verdict of the mode tool, and the log lines the user sees.
function kit(on: On, start: string) {
  const state = { mode: start, logs: [] as string[], core: 'ask' as 'ask' | 'deny', beneath: {} as object }
  on('state.get', { plugin: 'engine', key: 'mode' }, () => ({ value: { value: state.mode, version: 1 } }))
  on('tool.check', () => ({ decision: state.core, reason: 'beneath' }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', (_$, e) => {
    state.logs.push(e.text)
    return { value: undefined }
  })
  on('classic.PermissionRequest', () => state.beneath)
  on('classic.Stop', () => ({}))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  mock.store(on)
  return state
}

type Answer = { decision?: { behavior: string; updatedPermissions?: readonly { type: string; mode?: string }[] } }

// The mode a permission answer sets, if any; the kit's engine takes it on.
function modeSet(answer: Answer): string | undefined {
  const decision = answer.decision
  if (decision?.behavior !== 'allow') return undefined
  return decision.updatedPermissions?.find((update) => update.type === 'setMode')?.mode
}

test('from Auto, Accept edits and Bypass permissions: start switches to Manual and end goes back once', async ($, on) => {
  const state = kit(on, 'auto')
  await $.command.run(slash('global on'))
  for (const before of ['auto', 'acceptEdits', 'bypassPermissions']) {
    state.mode = before
    const check = await $.tool.check({ tool: TOOL, input: { action: 'start' } })
    expect([before, check.decision]).toEqual([before, 'ask'])
    const start = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: before })
    expect([before, modeSet(start)]).toEqual([before, 'default'])
    state.mode = 'default'
    expect(JSON.stringify(await $.tool.run({ tool: TOOL, action: 'start', tool_use_id: 'u1' }))).toContain('Manual mode is on for the self-test')
    const end = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' })
    expect([before, modeSet(end)]).toEqual([before, before])
    state.mode = before
    expect(JSON.stringify(await $.tool.run({ tool: TOOL, action: 'end', tool_use_id: 'u2' }))).toContain('back in')
    // One-shot: a second end changes nothing.
    const again = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: before })
    expect([before, again.decision?.behavior, modeSet(again)]).toEqual([before, 'allow', undefined])
  }
  expect(state.logs.some((line) => line.includes('Auto (auto) -> Manual (default)'))).toBe(true)
})

test('never loosens: Plan and dontAsk are refused, Manual changes nothing', async ($, on) => {
  const state = kit(on, 'plan')
  await $.command.run(slash('global on'))
  for (const before of ['plan', 'dontAsk']) {
    state.mode = before
    const start = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: before })
    expect([before, start.decision?.behavior, modeSet(start)]).toEqual([before, 'deny', undefined])
  }
  state.mode = 'default'
  const start = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'default' })
  expect([start.decision?.behavior, modeSet(start)]).toEqual(['allow', undefined])
  expect(JSON.stringify(await $.tool.run({ tool: TOOL, action: 'start', tool_use_id: 'u3' }))).toContain('the session was already in it')
  const end = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' })
  expect([end.decision?.behavior, modeSet(end)]).toEqual(['allow', undefined])
})

test('an unknown or disagreeing mode refuses the switch', async ($, on) => {
  const state = kit(on, '')
  await $.command.run(slash('global on'))
  const unknown = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' } })
  expect([unknown.decision?.behavior, modeSet(unknown)]).toEqual(['deny', undefined])
  state.mode = 'auto'
  const disagree = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'default' })
  expect([disagree.decision?.behavior, modeSet(disagree)]).toEqual(['deny', undefined])
})

test('a second start keeps the first saved mode', async ($, on) => {
  const state = kit(on, 'auto')
  await $.command.run(slash('global on'))
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'auto' }))).toBe('default')
  state.mode = 'default'
  const second = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'default' })
  expect([second.decision?.behavior, modeSet(second)]).toEqual(['allow', undefined])
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' }))).toBe('auto')
})

test('a mode changed by hand during the test is never changed back', async ($, on) => {
  const state = kit(on, 'bypassPermissions')
  await $.command.run(slash('global on'))
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'bypassPermissions' }))).toBe('default')
  state.mode = 'acceptEdits'
  const end = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'acceptEdits' })
  expect([end.decision?.behavior, modeSet(end)]).toEqual(['allow', undefined])
  // The record is gone: a later Manual mode is never taken back to Bypass permissions.
  state.mode = 'default'
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' }))).toBe(undefined)
})

test('off, start is refused before any dialog; a subagent and a core deny are refused; nothing reaches the person', async ($, on) => {
  const state = kit(on, 'auto')
  const offCheck = await $.tool.check({ tool: TOOL, input: { action: 'start' } })
  expect(offCheck.decision).toBe('deny')
  const offRequest = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'auto' })
  expect([offRequest.decision?.behavior, modeSet(offRequest)]).toEqual(['deny', undefined])
  await $.command.run(slash('global on'))
  const sub = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'auto', agent_id: 'a1' })
  expect([sub.decision?.behavior, modeSet(sub)]).toEqual(['deny', undefined])
  const bad = await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'loosen' }, permission_mode: 'auto' })
  expect(bad.decision?.behavior).toBe('deny')
  state.core = 'deny'
  expect((await $.tool.check({ tool: TOOL, input: { action: 'start' } })).decision).toBe('deny')
  state.core = 'ask'
  const check = await $.tool.check({ tool: TOOL, input: { action: 'end' } })
  expect([check.decision, check.reason]).toEqual(['ask', expect.stringContaining('the mod answers this itself')])
})
test('an interrupted test: the user is told once, the next turn end asks the model to go back, and no other approval changes the mode', async ($, on) => {
  const state = kit(on, 'auto')
  await $.command.run(slash('global on'))
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'auto' }))).toBe('default')
  state.mode = 'default'
  await $.turn.complete(done('aborted'))
  await $.turn.complete(done('aborted'))
  expect(state.logs.filter((line) => line.includes('still in Manual mode') && line.includes('Auto (auto)')).length).toBe(1)
  // Another tool's approval never carries a mode change.
  state.beneath = { decision: { behavior: 'allow' } }
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: 'AskUserQuestion', tool_input: {}, permission_mode: 'default' }))).toBe(undefined)
  // The next turn: its end sends the model back to call end, which goes back to Auto.
  await $.turn.start({ text: 'go on', turnId: 't2' })
  expect((await $.classic.Stop(stopped())).block).toContain(`Call ${TOOL} with action end`)
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' }))).toBe('auto')
})

test('a turn end with the switch standing sends the model back once per stop cycle, at most 3 times', async ($, on) => {
  const state = kit(on, 'auto')
  await $.command.run(slash('global on'))
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'auto' }))).toBe('default')
  state.mode = 'default'
  expect((await $.classic.Stop(stopped({ stop_hook_active: true }))).block).toBe(undefined)
  const sent: unknown[] = []
  for (let i = 0; i < 5; i += 1) sent.push((await $.classic.Stop(stopped())).block)
  expect(sent.filter((block) => typeof block === 'string' && block.includes(`Call ${TOOL} with action end`)).length).toBe(3)
  expect(sent.slice(3)).toEqual([undefined, undefined])
})

test('no turn-end nudge once the mode went back', async ($, on) => {
  const state = kit(on, 'acceptEdits')
  await $.command.run(slash('global on'))
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'acceptEdits' }))).toBe('default')
  state.mode = 'default'
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' }))).toBe('acceptEdits')
  state.mode = 'acceptEdits'
  expect((await $.classic.Stop(stopped())).block).toBe(undefined)
  await $.turn.complete(done('answer'))
  expect(state.logs.some((line) => line.includes('still in Manual mode'))).toBe(false)
})

// The settings tests stub tool.register the same way (tests/settings.test.ts, stubSessionStart), so their log counts hold.
test('session start registers the mode tool with no log line; a refused registration logs one', async ($, on) => {
  const state = kit(on, 'auto')
  let refuse = false
  const names: string[] = []
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', () => ({ value: { command: 'jev-auto-allow' } }))
  on('tool.register', (_$, e) => {
    names.push(e.name)
    return refuse ? { deny: 'name taken' } : { value: { tool: TOOL } }
  })
  mock.clock(on)
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  expect(names).toEqual(['self_test_mode'])
  expect(state.logs.filter((line) => line.includes('self-test mode tool'))).toEqual([])
  refuse = true
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  expect(state.logs.filter((line) => line.includes('the self-test mode tool could not be registered')).length).toBe(1)
})

test('a switch that does not land is reported and logged, and leaves nothing to change back', async ($, on) => {
  const state = kit(on, 'auto')
  await $.command.run(slash('global on'))
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'auto' }))).toBe('default')
  // The engine did not apply it: the session is still in Auto.
  const report = JSON.stringify(await $.tool.run({ tool: TOOL, action: 'start', tool_use_id: 'u4' }))
  expect([report.includes('did not take effect'), report.includes('Auto (auto)'), report.includes('INCONCLUSIVE')]).toEqual([true, true, true])
  expect(state.logs.some((line) => line.includes('did not take effect'))).toBe(true)
  // The record is gone: a Manual mode the engine applies later (the stricter side) is never taken back to Auto, and no turn end asks for it.
  state.mode = 'default'
  expect((await $.classic.Stop(stopped())).block).toBe(undefined)
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' }))).toBe(undefined)
})

test('a switch whose result cannot be read names the saved mode and keeps the way back', async ($, on) => {
  const state = kit(on, 'bypassPermissions')
  await $.command.run(slash('global on'))
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'bypassPermissions' }))).toBe('default')
  // The mode cannot be read when the call runs: the report and the log name the saved mode, and the record stays.
  state.mode = ''
  const report = JSON.stringify(await $.tool.run({ tool: TOOL, action: 'start', tool_use_id: 'u7' }))
  expect([report.includes('cannot be read'), report.includes('before the self-test it was in Bypass permissions (bypassPermissions) mode'), report.includes('action end')]).toEqual([true, true, true])
  expect(state.logs.some((line) => line.includes('cannot be read') && line.includes('Bypass permissions (bypassPermissions)'))).toBe(true)
  // While unreadable, end changes nothing; once the mode reads Manual, end goes back.
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' } }))).toBe(undefined)
  state.mode = 'default'
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' }))).toBe('bypassPermissions')
})

test('a way back that does not land tells the model and the user the mode it was in', async ($, on) => {
  const state = kit(on, 'bypassPermissions')
  await $.command.run(slash('global on'))
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'bypassPermissions' }))).toBe('default')
  state.mode = 'default'
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' }))).toBe('bypassPermissions')
  // The engine did not apply it: the session is still in Manual.
  const report = JSON.stringify(await $.tool.run({ tool: TOOL, action: 'end', tool_use_id: 'u5' }))
  expect([report.includes('could not be changed back'), report.includes('Bypass permissions (bypassPermissions)'), report.includes('Shift+Tab')]).toEqual([true, true, true])
  expect(state.logs.some((line) => line.includes('could not be changed back') && line.includes('Bypass permissions (bypassPermissions)'))).toBe(true)
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' }))).toBe(undefined)
})

test('a new prompt clears a way back that was answered but never reported', async ($, on) => {
  const state = kit(on, 'auto')
  await $.command.run(slash('global on'))
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'auto' }))).toBe('default')
  state.mode = 'default'
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' }))).toBe('auto')
  state.mode = 'auto'
  await $.turn.start({ text: 'next task', turnId: 't3' })
  expect(JSON.stringify(await $.tool.run({ tool: TOOL, action: 'end', tool_use_id: 'u6' }))).toContain('Nothing to change back')
})

test('a janitor heartbeat turn is never sent back; after the cap the switch is dropped and the user told', async ($, on) => {
  const state = kit(on, 'acceptEdits')
  await $.command.run(slash('global on'))
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'start' }, permission_mode: 'acceptEdits' }))).toBe('default')
  state.mode = 'default'
  await $.turn.start({ text: '[janitor-heartbeat]\npython3 /x/dispatcher-stub.py', turnId: 'h1' })
  expect((await $.classic.Stop(stopped())).block).toBe(undefined)
  await $.turn.start({ text: 'go on', turnId: 't4' })
  for (let i = 0; i < 3; i += 1) expect((await $.classic.Stop(stopped())).block).toContain('with action end')
  expect((await $.classic.Stop(stopped())).block).toBe(undefined)
  expect(state.logs.some((line) => line.includes('stops acting on the switch') && line.includes('Accept edits (acceptEdits)'))).toBe(true)
  expect(modeSet(await $.classic.PermissionRequest({ tool_name: TOOL, tool_input: { action: 'end' }, permission_mode: 'default' }))).toBe(undefined)
})

test('the pure rules: refusals before the ask, and what a mode change does to the record', () => {
  expect(modeCheckRefusal({ action: 'start' }, 'a1', true)).toContain('not a subagent')
  expect(modeCheckRefusal({ action: 'start' }, undefined, false)).toContain('jev-auto-allow is off')
  expect(modeCheckRefusal({ action: 'end' }, undefined, false)).toBe(null)
  expect(modeCheckRefusal({ action: 'loosen' }, undefined, true)).toContain('start or end')
  const armed = { saved: 'auto', phase: 'armed', nudges: 0, told: false } as const
  const restoring = { ...armed, phase: 'restoring' } as const
  expect([changeAction(null, 'auto'), changeAction(armed, 'default'), changeAction(armed, 'auto'), changeAction(armed, 'plan'), changeAction(restoring, 'auto'), changeAction(restoring, 'plan')]).toEqual(['keep', 'keep', 'drop', 'drop-log', 'keep', 'drop'])
})
