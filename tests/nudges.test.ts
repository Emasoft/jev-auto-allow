import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

// Trouble nudges: a turn that showed trouble goes on, and a main turn that ended on an API error gets a continue prompt later.

const slash = (args: string) => ({ command: 'jev-auto-allow', args, origin: { kind: 'composer' } as const, presentation: { isFullscreen: false, columns: 120 } })
const TROUBLE = expect.stringMatching(/^Automatic message from jev-auto-allow, not from the user\. Something in this turn failed or was refused\./)
const CONTINUE = /^Automatic message from jev-auto-allow, not from the user\. The last turn stopped on an API error\./
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

function kit(on: On) {
  const state = {
    sent: [] as string[], refuse: false, submitTakes: 0, saved: new Map<string, unknown>(), below: {} as { additionalContext?: string[] }, clock: mock.clock(on),
    limits: [] as { kind: string; percentUsed: number; resetsAt?: string }[], logs: [] as string[], idleSeconds: null as number | null,
  }
  on('classic.Stop', () => state.below)
  on('classic.SubagentStop', () => state.below)
  on('classic.StopFailure', () => ({}))
  on('classic.PostToolUse', () => ({}))
  on('classic.PostToolUseFailure', () => ({}))
  on('classic.PermissionDenied', () => ({}))
  on('classic.PermissionRequest', () => ({}))
  on('classic.Elicitation', () => ({}))
  on('tool.check', () => ({ decision: 'deny', reason: 'a rule' }))
  on('prompt.submit', async (_$, e) => {
    if (CONTINUE.test(e.text)) {
      state.sent.push(e.text)
      if (state.submitTakes > 0) await state.clock.sleep(state.submitTakes)
    }
    if (state.refuse) throw new Error('not now')
    return { text: e.text }
  })
  on('prompt.edit', (_$, e) => ({ text: e.text + e.inputText, cursor: e.cursor }))
  // idleSeconds: what the machine reports since the last key or mouse event (TRDD-8K4PEGU6); null means it cannot tell.
  on('process.run', (_$, e) => {
    const known = e.argv[0] === 'ioreg' && state.idleSeconds !== null
    return { value: { exitCode: known ? 0 : 1, stdout: known ? '    | "HIDIdleTime" = ' + String((state.idleSeconds ?? 0) * 1e9) : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.start', () => ({ cwd: '/work' }))
  on('session.state', (_$, e) => ({ status: e.status }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000 }, rateLimits: state.limits } }))
  on('command.register', () => ({ value: { command: 'jev-auto-allow' } }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', (_$, e) => { state.logs.push(e.text); return { value: undefined } })
  on('store.get', (_$, e) => ({ value: state.saved.get(e.key) }))
  on('store.set', (_$, e) => { state.saved.set(e.key, e.value); return { value: undefined } })
  return state
}

const stopped = (last_assistant_message: string, more: object = {}) => ({ stop_hook_active: false, last_assistant_message, background_tasks: [], session_crons: [], ...more })
const failure = (more: object = {}) => ({ tool_name: 'Bash', tool_input: {}, error: 'Exit code 1', tool_use_id: 'u', ...more })
const done = (reason: 'answer' | 'error' | 'aborted', more: object = {}) => ({ answer: '', durationMs: 1, isAborted: reason === 'aborted', turnId: 't', reason, ...more })
const ran = { tool_name: 'Read', tool_input: {}, tool_response: {}, tool_use_id: 'ok' }
const typed = { origin: { kind: 'composer' } as const, text: '', cursor: 0, start: 0, end: 0, inputText: 'a' }

// --- the turn end ---

test('a turn with a failed tool call goes on once, with added context; a clean or interrupted one ends', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  expect((await $.classic.Stop(stopped('Done 1.'))).additionalContext).toBeUndefined()
  await $.classic.PostToolUseFailure(failure())
  const nudged = await $.classic.Stop(stopped('Done 2.'))
  expect([nudged.additionalContext, nudged.block]).toEqual([[TROUBLE], undefined])
  // One nudge per trouble.
  expect((await $.classic.Stop(stopped('Done 3.'))).additionalContext).toBeUndefined()
  // A call the person interrupted is no trouble.
  await $.classic.PostToolUseFailure(failure({ is_interrupt: true }))
  expect((await $.classic.Stop(stopped('Done 4.'))).additionalContext).toBeUndefined()
  // The end of a turn ends its trouble.
  await $.classic.PostToolUseFailure(failure())
  await $.turn.complete(done('aborted'))
  expect((await $.classic.Stop(stopped('Done 5.'))).additionalContext).toBeUndefined()
  // What a hook beneath added stays.
  await $.classic.PostToolUse(ran)
  await $.classic.PostToolUseFailure(failure())
  state.below = { additionalContext: ['a note'] }
  expect((await $.classic.Stop(stopped(''))).additionalContext).toEqual(['a note', TROUBLE])
})

test('a refusal of any kind and a recorded API error are trouble', async ($, on) => {
  kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  await $.command.run(slash('global menu off'))
  const sources: [string, () => Promise<unknown>][] = [
    ['an auto mode denial', () => $.classic.PermissionDenied({ tool_name: 'Bash', tool_input: {}, tool_use_id: 'd', reason: 'no' })],
    ['a tool.check deny', () => $.tool.check({ tool: 'Bash', input: { command: 'ls' }, tool_use_id: 'c' })],
    ['a denied permission dialog', () => $.classic.PermissionRequest({ tool_name: 'Write', tool_input: {}, permission_mode: 'plan' })],
    ['a declined elicitation', () => $.classic.Elicitation({ mcp_server_name: 'x', message: 'm', mode: 'form' })],
    ['a cancelled menu', () => $.tool.call({ tool: 'AskUserQuestion', questions: [] })],
    ['a plan sent back', () => $.tool.call({ tool: 'ExitPlanMode' })],
    ['an API error', () => $.classic.StopFailure({ error: 'server_error' })],
  ]
  for (const [name, act] of sources) {
    await $.classic.PostToolUse(ran)
    await act()
    expect([name, (await $.classic.Stop(stopped(`Done after ${name}.`))).additionalContext]).toEqual([name, [TROUBLE]])
  }
})

test('trouble nudges and question answers share 3 in a row, and each has its own 20 per prompt', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  let count = 0
  const trouble = async () => {
    await $.classic.PostToolUseFailure(failure())
    return (await $.classic.Stop(stopped(`Done ${(count += 1)}.`))).additionalContext !== undefined
  }
  const question = async () => (await $.classic.Stop(stopped(`Shall I do step ${(count += 1)}?`))).block !== undefined
  expect([await question(), await trouble(), await question(), await trouble(), await question()]).toEqual([true, true, true, false, false])
  // One note used so far: 19 more, and not a 21st.
  for (let used = 1; used < 20; used += 1) {
    await $.classic.PostToolUse(ran)
    expect([used, await trouble()]).toEqual([used, true])
  }
  await $.classic.PostToolUse(ran)
  expect(await trouble()).toBe(false)
  // The notes took nothing from the questions: 2 were used, 18 are left.
  for (let used = 2; used < 20; used += 1) {
    await $.classic.PostToolUse(ran)
    expect([used, await question()]).toEqual([used, true])
  }
  await $.classic.PostToolUse(ran)
  expect([await trouble(), await question()]).toEqual([false, false])
  await $.prompt.submit({ text: 'go on', wait: false, origin: { kind: 'composer' } })
  // TRDD-8K4PEGU6: right after a prompt the person counts as here, and the messages are held.
  await state.clock.advance(11 * MINUTE)
  expect([await trouble(), await question()]).toEqual([true, true])
})

test('a tool call that works after the trouble ends it, in its own loop only', async ($, on) => {
  kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  await $.classic.PostToolUseFailure(failure())
  await $.classic.PostToolUse(ran)
  expect((await $.classic.Stop(stopped('Done 1.'))).additionalContext).toBeUndefined()
  await $.classic.PostToolUseFailure(failure())
  await $.classic.PostToolUse({ ...ran, agent_id: 'a' })
  expect((await $.classic.Stop(stopped('Done 2.'))).additionalContext).toEqual([TROUBLE])
})

test('no trouble nudge when off, while work will wake the session, or on a janitor turn; a subagent has its own trouble', async ($, on) => {
  const state = kit(on)
  const nudge = async (message: string, more: object = {}) => {
    await $.classic.PostToolUseFailure(failure())
    return (await $.classic.Stop(stopped(message, more))).additionalContext
  }
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  expect(await nudge('a')).toBeUndefined()
  await $.command.run(slash('global on'))
  state.saved.set('enabled', false)
  expect(await nudge('b')).toBeUndefined()
  state.saved.set('enabled', true)
  expect(await nudge('c', { background_tasks: [{ id: 'b', type: 'subagent', status: 'running', description: 'x' }] })).toBeUndefined()
  await $.turn.start({ text: '[janitor-heartbeat]\nrun it', turnId: 'j' })
  expect(await nudge('d')).toBeUndefined()
  await $.turn.start({ text: 'fix the bug', turnId: 't2' })
  await $.turn.complete(done('answer'))
  await $.classic.PostToolUseFailure(failure({ agent_id: 'a' }))
  expect((await $.classic.Stop(stopped('e'))).additionalContext).toBeUndefined()
  const sub = await $.classic.SubagentStop({ ...stopped('f'), agent_id: 'a', agent_type: 'worker', agent_transcript_path: '/t' })
  expect(sub.additionalContext).toEqual([TROUBLE])
})

// --- a used-up usage limit, an open dialog, a cancel under way, a reload ---

const HOUR = 60 * MINUTE
const FIVE_HOURS_ON = new Date(5 * HOUR).toISOString()

test('a used-up usage limit gets one prompt 2 minutes past its reset, which does not count in the backoff', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  const fail = async (error: 'rate_limit' | 'overloaded') => {
    await $.classic.StopFailure({ error })
    await $.turn.complete(done('error'))
  }
  // A backoff already waiting gives way to the reset, and a later error does not bring it back.
  await fail('overloaded')
  state.limits = [{ kind: 'five_hour', percentUsed: 100, resetsAt: FIVE_HOURS_ON }]
  await fail('rate_limit')
  await fail('overloaded')
  await state.clock.advance(5 * HOUR + 2 * MINUTE - 1)
  expect(state.sent.length).toBe(0)
  await state.clock.advance(1)
  expect(state.sent.length).toBe(1)
  state.limits = []
  for (const minutes of [1, 5, 15, 30, 60]) {
    await fail('rate_limit')
    await state.clock.advance(minutes * MINUTE)
  }
  expect(state.sent.length).toBe(6)
})

test('a reset more than 8 days off, a full window with no reset time, a past reset or a window not full gets the backoff', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  const cases: [string, { percentUsed: number; resetsAt?: string }][] = [
    ['9 days off', { percentUsed: 100, resetsAt: new Date(9 * DAY).toISOString() }],
    ['no reset time', { percentUsed: 100 }],
    ['a reset in the past', { percentUsed: 100, resetsAt: new Date(-HOUR).toISOString() }],
    ['not full', { percentUsed: 99.9, resetsAt: FIVE_HOURS_ON }],
  ]
  for (const [name, window] of cases) {
    await $.turn.complete(done('answer'))
    state.sent.length = 0
    state.limits = [{ kind: 'seven_day', ...window }]
    await $.classic.StopFailure({ error: 'rate_limit' })
    await $.turn.complete(done('error'))
    await state.clock.advance(MINUTE)
    expect([name, state.sent.length]).toEqual([name, 1])
  }
})

test('a keystroke does not drop a usage reset wait days long: it goes out at the reset, or 5-minute looks later when the keystroke is still recent', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  const failUntil = async (reset: number) => {
    state.limits = [{ kind: 'seven_day', percentUsed: 100, resetsAt: new Date(reset).toISOString() }]
    await $.classic.StopFailure({ error: 'rate_limit' })
    await $.turn.complete(done('error'))
  }
  const type = () => ($.prompt as unknown as { edit: (e: typeof typed) => Promise<unknown> }).edit(typed)
  // A key a minute after the error: the prompt still goes out 2 minutes past the reset, 3 days on.
  await failUntil(3 * DAY)
  await state.clock.advance(MINUTE)
  await type()
  await state.clock.advance(3 * DAY + MINUTE - 1)
  expect(state.sent.length).toBe(0)
  await state.clock.advance(1)
  expect(state.sent.length).toBe(1)
  // A key 4 minutes before the due time: the looks at the due time and 5 minutes later hold it, the one 10 minutes later sends it.
  await failUntil(6 * DAY)
  await state.clock.advance(3 * DAY - 4 * MINUTE)
  await type()
  await state.clock.advance(4 * MINUTE)
  expect(state.sent.length).toBe(1)
  await state.clock.advance(10 * MINUTE - 1)
  expect(state.sent.length).toBe(1)
  await state.clock.advance(1)
  expect(state.sent.length).toBe(2)
  await state.clock.advance(HOUR)
  expect(state.sent.length).toBe(2)
})

test('nothing is sent or counted while a dialog is open; it is looked at again every 5 minutes', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  const fail = async () => {
    await $.classic.StopFailure({ error: 'overloaded' })
    await $.turn.complete(done('error'))
  }
  await $.session.state({ status: 'waiting', waitingFor: 'dialog open' })
  await fail()
  await state.clock.advance(11 * MINUTE)
  expect(state.sent.length).toBe(0)
  await $.session.state({ status: 'idle' })
  await state.clock.advance(5 * MINUTE - 1)
  expect(state.sent.length).toBe(0)
  await state.clock.advance(1)
  expect(state.sent.length).toBe(1)
  // One prompt counted, not the looks: the next wait is the second of the backoff.
  await fail()
  await state.clock.advance(5 * MINUTE - 1)
  expect(state.sent.length).toBe(1)
  await state.clock.advance(1)
  expect(state.sent.length).toBe(2)
})

// WHY the 8 days are not walked through: that is 2304 looks, minutes of work on a busy host. The first looks and the start of the hold are the mod's own; then the saved start is moved back, until the mod saves again. LIMIT: a fault that shows only after hundreds of looks is not seen.
test('a dialog open for 8 days ends the wait with one log line', { timeoutMs: 120_000 }, async ($, on) => {
  const state = kit(on)
  let movedBack = 0
  on('state.get', async (_$, e, next) => {
    const answer = await next(e)
    const series = answer.value?.value as { sent: number; wait: { dialogSince?: number } | null } | undefined
    if (movedBack === 0 || e.key !== 'retry' || answer.value === undefined || series?.wait?.dialogSince === undefined) return answer
    return { value: { ...answer.value, value: { ...series, wait: { ...series.wait, dialogSince: series.wait.dialogSince - movedBack } } } }
  })
  on('state.set', async (_$, e, next) => {
    if (e.key === 'retry') movedBack = 0
    return next(e)
  })
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  const gaveUp = () => state.logs.filter(line => line.includes('for 8 days a dialog has been open or the person has been typing')).length
  await $.session.state({ status: 'waiting', waitingFor: 'dialog open' })
  await $.classic.StopFailure({ error: 'overloaded' })
  await $.turn.complete(done('error'))
  // Looks at 1, 6 and 11 minutes; the hold began at the first.
  await state.clock.advance(11 * MINUTE)
  movedBack = 8 * DAY - 20 * MINUTE
  // The look at 16 minutes is 5 minutes short of 8 days, the one at 21 minutes is exactly 8 days after the start.
  await state.clock.advance(10 * MINUTE - 1)
  expect([gaveUp(), movedBack]).toEqual([0, 0])
  await state.clock.advance(1)
  expect(gaveUp()).toBe(1)
  await $.session.state({ status: 'idle' })
  await state.clock.advance(HOUR)
  expect([gaveUp(), state.sent.length]).toEqual([1, 0])
})

test('a keystroke holds the continue prompt back, sending and counting nothing, while it is under 10 minutes old; then the prompt goes out', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  const fail = async () => {
    await $.classic.StopFailure({ error: 'overloaded' })
    await $.turn.complete(done('error'))
  }
  await fail()
  await ($.prompt as unknown as { edit: (e: typeof typed) => Promise<unknown> }).edit(typed)
  // Looked at after 1 and 6 minutes, both under 10 minutes from the keystroke; the look at 11 minutes sends it.
  await state.clock.advance(11 * MINUTE - 1)
  expect(state.sent.length).toBe(0)
  await state.clock.advance(1)
  expect(state.sent.length).toBe(1)
  // One prompt counted, not the looks: the next wait is the second of the backoff.
  await fail()
  await state.clock.advance(5 * MINUTE - 1)
  expect(state.sent.length).toBe(1)
  await state.clock.advance(1)
  expect(state.sent.length).toBe(2)
})

test('a cancel while a prompt is being sent stops the retry its failure would schedule', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  state.refuse = true
  state.submitTakes = MINUTE
  await $.classic.StopFailure({ error: 'overloaded' })
  await $.turn.complete(done('error'))
  await state.clock.advance(MINUTE)
  expect(state.sent.length).toBe(1)
  // The person interrupts while the send is still under way; then it fails.
  await $.turn.complete(done('aborted'))
  await state.clock.advance(HOUR)
  expect(state.sent.length).toBe(1)
})

// WHY the longer time: each session start adds the one-second pane ticker, and the clock steps run every tick.
test('after a reload the saved wait is armed again, once, with the saved count; a dropped wait stays dropped', { timeoutMs: 120_000 }, async ($, on) => {
  const state = kit(on)
  // What an earlier load left in $.state: while set, the mod reads it as its saved series, until it first writes its own.
  let left: { sent: number; wait: { due: number; armId: number; counts: boolean } } | null = null
  on('state.get', async (_$, e, next) => {
    const answer = await next(e)
    if (left === null || e.key !== 'retry' || answer.value === undefined) return answer
    return { value: { ...answer.value, value: left } }
  })
  on('state.set', async (_$, e, next) => {
    if (e.key === 'retry') left = null
    return next(e)
  })
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  const reload = () => $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const fail = async () => {
    await $.classic.StopFailure({ error: 'overloaded' })
    await $.turn.complete(done('error'))
  }
  await fail()
  await $.turn.complete(done('aborted'))
  await reload()
  await state.clock.advance(2 * MINUTE)
  expect(state.sent.length).toBe(0)
  // 4 sent, the 5th waiting.
  left = { sent: 4, wait: { due: state.clock.now() + MINUTE, armId: 1, counts: true } }
  await reload()
  await reload()
  await reload()
  await state.clock.advance(MINUTE - 1)
  expect(state.sent.length).toBe(0)
  await state.clock.advance(1)
  expect(state.sent.length).toBe(1)
  // It was the last of the five.
  await fail()
  await state.clock.advance(2 * MINUTE)
  expect(state.sent.length).toBe(1)
  // A wait already due is not sent as the plugin loads: the engine says only afterwards that a dialog is open.
  left = { sent: 0, wait: { due: state.clock.now() - MINUTE, armId: 2, counts: true } }
  await reload()
  await state.clock.settle()
  expect(state.sent.length).toBe(1)
  await $.session.state({ status: 'waiting', waitingFor: 'dialog open' })
  await state.clock.advance(MINUTE)
  expect(state.sent.length).toBe(1)
  await $.session.state({ status: 'idle' })
  await state.clock.advance(5 * MINUTE)
  expect(state.sent.length).toBe(2)
})

test('a cancel while the wait is still being saved leaves nothing for a reload to arm', async ($, on) => {
  const state = kit(on)
  let holdNextSave = false
  on('state.set', async (_$, e, next) => {
    if (holdNextSave && e.key === 'retry') {
      holdNextSave = false
      await state.clock.sleep(1000)
    }
    return next(e)
  })
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  await $.classic.StopFailure({ error: 'overloaded' })
  holdNextSave = true
  const ending = $.turn.complete(done('error'))
  await state.clock.settle()
  // The person interrupts while the save is held.
  await $.turn.complete(done('aborted'))
  await state.clock.advance(1000)
  await ending
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await state.clock.advance(2 * MINUTE)
  expect([holdNextSave, state.sent.length]).toEqual([false, 0])
})

// --- the continue prompt after an API error ---

test('an API error sends the continue prompt after 1, 5, 15, 30 and 60 minutes, then every 60 minutes', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  const fail = async () => {
    await $.classic.StopFailure({ error: 'rate_limit' })
    await $.turn.complete(done('error'))
  }
  let sent = 0
  for (const minutes of [1, 5, 15, 30, 60]) {
    await fail()
    await state.clock.advance(minutes * MINUTE - 1)
    expect([minutes, state.sent.length]).toEqual([minutes, sent])
    await state.clock.advance(1)
    sent += 1
    expect([minutes, state.sent.length]).toEqual([minutes, sent])
  }
  // After the five growing waits the last one repeats with no end.
  await fail()
  await state.clock.advance(60 * MINUTE - 1)
  expect(state.sent.length).toBe(5)
  await state.clock.advance(1)
  expect(state.sent.length).toBe(6)
  await fail()
  await state.clock.advance(60 * MINUTE)
  expect(state.sent.length).toBe(7)
  // The prompt of a plugin does not restart the series.
  await $.prompt.submit({ text: 'x', wait: false, origin: { kind: 'plugin', name: 'x' } })
  await fail()
  await state.clock.advance(60 * MINUTE - 1)
  expect(state.sent.length).toBe(7)
  await state.clock.advance(1)
  expect(state.sent.length).toBe(8)
  // An answered turn does, from the first delay.
  await $.turn.complete(done('answer'))
  await fail()
  await state.clock.advance(MINUTE)
  expect(state.sent.length).toBe(9)
  // So does the prompt of a person, and the prompt is held back while it is under 10 minutes old (TRDD-8K4PEGU6 review, defect 2): looked at after 1 and 6 minutes, sent at the look after 11 minutes. A series that did not restart would wait 60 minutes.
  await $.prompt.submit({ text: "go on", wait: false, origin: { kind: "composer" } })
  await fail()
  await state.clock.advance(MINUTE)
  expect(state.sent.length).toBe(9)
  await state.clock.advance(10 * MINUTE)
  expect(state.sent.length).toBe(10)
})

test('a continue prompt that cannot be sent is tried again after the next wait, and keeps coming every 60 minutes', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  state.refuse = true
  await $.classic.StopFailure({ error: 'overloaded' })
  await $.turn.complete(done('error'))
  await state.clock.advance(MINUTE)
  expect(state.sent.length).toBe(1)
  await state.clock.advance(5 * MINUTE)
  expect(state.sent.length).toBe(2)
  // 5 backoff attempts reach minute 111; then one per 60 minutes within the 1446 minutes since the error: 5 + floor((1446 - 111) / 60) = 27.
  await state.clock.advance(DAY)
  expect(state.sent.length).toBe(27)
})

test('every kind of API error sends the continue prompt', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  const after = async (error: string) => {
    await $.turn.complete(done('answer'))
    state.sent.length = 0
    await $.classic.StopFailure({ error: error as 'unknown' })
    await $.turn.complete(done('error'))
    await state.clock.advance(2 * MINUTE)
    return [error, state.sent.length]
  }
  for (const error of ['rate_limit', 'overloaded', 'server_error', 'max_output_tokens', 'unknown', 'authentication_failed', 'billing_error', 'invalid_request', 'model_not_found', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required', 'cloud_credential_error']) {
    expect(await after(error)).toEqual([error, 1])
  }
  // An error turn with no reported kind sends nothing: the kind of the turn before is not reused.
  state.sent.length = 0
  await $.turn.complete(done('error'))
  await state.clock.advance(DAY)
  expect(state.sent).toEqual([])
})

test('a waiting continue prompt is dropped when the person submits, interrupts, or the mod is turned off', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  const fail = async () => {
    await $.classic.StopFailure({ error: 'overloaded' })
    await $.turn.complete(done('error'))
  }
  const drops: [string, () => Promise<unknown>][] = [
    ['a prompt of the person', () => $.prompt.submit({ text: 'stop', wait: false, origin: { kind: 'composer' } })],
    ['an interrupt', () => $.turn.complete(done('aborted'))],
    ['an answered turn', () => $.turn.complete(done('answer'))],
    ['off', async () => {
      await $.command.run(slash('global off'))
      await $.command.run(slash('global on'))
    }],
    ['off saved by another session', async () => { state.saved.set('enabled', false) }],
  ]
  for (const [name, drop] of drops) {
    await fail()
    await drop()
    await state.clock.advance(DAY)
    expect([name, state.sent.length]).toEqual([name, 0])
    state.saved.set('enabled', true)
  }
})

test('one continue prompt waits at a time; none for a subagent, a janitor turn or a mod that is off', async ($, on) => {
  const state = kit(on)
  await $.turn.start({ text: 'fix the bug', turnId: 't' })
  const fail = async (agent: { agent_id?: string; agentId?: string } = {}) => {
    await $.classic.StopFailure({ error: 'server_error', ...(agent.agent_id === undefined ? {} : { agent_id: agent.agent_id }) })
    await $.turn.complete(done('error', agent.agentId === undefined ? {} : { agentId: agent.agentId }))
  }
  await fail()
  await $.command.run(slash('global on'))
  await state.clock.advance(DAY)
  expect(state.sent.length).toBe(0)
  await fail({ agent_id: 'a', agentId: 'a' })
  await state.clock.advance(DAY)
  expect(state.sent.length).toBe(0)
  await $.turn.start({ text: '[janitor-heartbeat]\nrun it', turnId: 'j' })
  await fail()
  await state.clock.advance(DAY)
  expect(state.sent.length).toBe(0)
  await $.turn.start({ text: 'fix the bug', turnId: 't2' })
  await fail()
  await fail()
  // A heartbeat that is answered meanwhile does not drop it.
  await $.turn.start({ text: '[janitor-heartbeat]\nrun it', turnId: 'j2' })
  await $.turn.complete(done('answer'))
  await state.clock.advance(DAY)
  expect(state.sent.length).toBe(1)
})

// TRDD-8K4PEGU6 review, defect 2: the continue prompt after an API error is held by the same signals as a held turn-end message.
test("use of the machine holds the continue prompt back, for an hour of holding at most", async ($, on) => {
  const state = kit(on)
  state.idleSeconds = 20
  await $.command.run(slash("global on"))
  await $.turn.start({ text: "fix the bug", turnId: "t" })
  await $.classic.StopFailure({ error: "overloaded" })
  await $.turn.complete(done("error"))
  // Looked at after 1 minute, then every 5 minutes; the look 60 minutes after the hold began sends it.
  await state.clock.advance(55 * MINUTE)
  expect(state.sent.length).toBe(0)
  await state.clock.advance(10 * MINUTE)
  expect(state.sent.length).toBe(1)
})

test("a prompt the person sent under 10 minutes ago holds the continue prompt back", async ($, on) => {
  const state = kit(on)
  await $.command.run(slash("global on"))
  await $.prompt.submit({ text: "fix the bug", wait: false, origin: { kind: "composer" } })
  await $.turn.start({ text: "fix the bug", turnId: "t" })
  await $.classic.StopFailure({ error: "overloaded" })
  await $.turn.complete(done("error"))
  await state.clock.advance(9 * MINUTE)
  expect(state.sent.length).toBe(0)
  await state.clock.advance(3 * MINUTE)
  expect(state.sent.length).toBe(1)
})
