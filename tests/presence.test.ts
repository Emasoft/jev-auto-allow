import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

// TRDD-8K4PEGU6: a turn-end message is held while the person is there, and sent once they are not.

const slash = (args: string) => ({ command: 'jev-auto-allow', args, origin: { kind: 'composer' } as const, presentation: { isFullscreen: false, columns: 120 } })
const AUTO = /^Automatic message from jev-auto-allow, not from the user\. Choose the safest reversible option yourself/
const MINUTE = 60_000

function kit(on: On) {
  // idleSeconds: what the machine reports since the last key or mouse event; null means it cannot tell.
  const state = { sent: [] as string[], idleSeconds: null as number | null, idleLimits: [] as (number | undefined)[], saved: new Map<string, unknown>(), clock: mock.clock(on) }
  on('classic.Stop', () => ({}))
  on('classic.SubagentStop', () => ({}))
  on('classic.PostToolUse', () => ({}))
  on('prompt.submit', (_$, e) => { if (AUTO.test(e.text)) state.sent.push(e.text); return { text: e.text } })
  on('prompt.edit', (_$, e) => ({ text: e.text + e.inputText, cursor: e.cursor }))
  on('process.run', (_$, e) => {
    if (e.argv[0] === 'ioreg') state.idleLimits.push(e.init?.timeoutMs)
    const known = e.argv[0] === 'ioreg' && state.idleSeconds !== null
    return { value: { exitCode: known ? 0 : 1, stdout: known ? '    | "HIDIdleTime" = ' + String((state.idleSeconds ?? 0) * 1e9) : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('store.get', (_$, e) => ({ value: state.saved.get(e.key) }))
  on('store.set', (_$, e) => { state.saved.set(e.key, e.value); return { value: undefined } })
  return state
}

test('a prompt that is not from the person leaves a held answer in place', async ($, on) => {
  const state = kit(on)
  state.idleSeconds = 20
  await $.command.run(slash('global on'))
  expect((await $.classic.Stop(stopped())).block).toBeUndefined()
  await $.prompt.submit({ text: 'a build finished', wait: false, origin: { kind: 'plugin', name: 'x' } })
  state.idleSeconds = 3600
  await state.clock.advance(5 * MINUTE)
  expect(state.sent.length).toBe(1)
})

test('use of the machine alone holds an answer for an hour at most', async ($, on) => {
  const state = kit(on)
  state.idleSeconds = 20
  await $.command.run(slash('global on'))
  expect((await $.classic.Stop(stopped())).block).toBeUndefined()
  // TRDD-VLYAEOXA: 3 s could expire on a slow machine, and then nobody counted as here.
  expect(state.idleLimits).toEqual([20_000])
  await state.clock.advance(55 * MINUTE)
  expect(state.sent.length).toBe(0)
  await state.clock.advance(10 * MINUTE)
  expect(state.sent.length).toBe(1)
})

const stopped = (more: object = {}) => ({ stop_hook_active: false, last_assistant_message: 'Shall I continue?', background_tasks: [], session_crons: [], ...more })
const typed = { origin: { kind: 'composer' } as const, text: '', cursor: 0, start: 0, end: 0, inputText: 'a' }
const person = { text: 'hi', wait: false, origin: { kind: 'composer' } as const }

test('nobody around: the question is answered at once, and the answer does not claim the user is away', async ($, on) => {
  const state = kit(on)
  state.idleSeconds = 3600
  await $.command.run(slash('global on'))
  const block = (await $.classic.Stop(stopped())).block
  expect(block).toMatch(AUTO)
  expect(block).not.toMatch(/is away/)
})

test('a recent keystroke holds the answer, and it is sent once the person has been gone', async ($, on) => {
  const state = kit(on)
  await $.command.run(slash('global on'))
  await ($.prompt as unknown as { edit: (e: typeof typed) => Promise<unknown> }).edit(typed)
  expect((await $.classic.Stop(stopped())).block).toBeUndefined()
  await state.clock.advance(5 * MINUTE)
  expect(state.sent.length).toBe(0)
  await state.clock.advance(10 * MINUTE)
  expect(state.sent.length).toBe(1)
  await state.clock.advance(60 * MINUTE)
  expect(state.sent.length).toBe(1)
})

test('a prompt the person just sent holds the answer', async ($, on) => {
  kit(on)
  await $.command.run(slash('global on'))
  await $.prompt.submit(person)
  expect((await $.classic.Stop(stopped())).block).toBeUndefined()
})

test('keyboard or mouse use elsewhere on the machine holds the answer, for as long as it goes on', async ($, on) => {
  const state = kit(on)
  state.idleSeconds = 20
  await $.command.run(slash('global on'))
  expect((await $.classic.Stop(stopped())).block).toBeUndefined()
  await state.clock.advance(30 * MINUTE)
  expect(state.sent.length).toBe(0)
  state.idleSeconds = 3600
  await state.clock.advance(5 * MINUTE)
  expect(state.sent.length).toBe(1)
})

test('a held answer is dropped when the person replies', async ($, on) => {
  const state = kit(on)
  state.idleSeconds = 20
  await $.command.run(slash('global on'))
  expect((await $.classic.Stop(stopped())).block).toBeUndefined()
  await $.prompt.submit(person)
  state.idleSeconds = 3600
  await state.clock.advance(120 * MINUTE)
  expect(state.sent.length).toBe(0)
})

test('a subagent is answered even while the person is there: nobody can reply to it', async ($, on) => {
  const state = kit(on)
  state.idleSeconds = 20
  await $.command.run(slash('global on'))
  expect((await $.classic.SubagentStop({ ...stopped(), agent_id: 'a', agent_type: 'worker', agent_transcript_path: '/tmp/a.jsonl' })).block).toMatch(AUTO)
})

// TRDD-8K4PEGU6, the three defects of the review of 2026-12-16.
test("review 1: a second question while one is held keeps the one-hour cap of the first", async ($, on) => {
  const state = kit(on)
  state.idleSeconds = 20
  await $.command.run(slash("global on"))
  expect((await $.classic.Stop(stopped())).block).toBeUndefined()
  await state.clock.advance(40 * MINUTE)
  expect((await $.classic.Stop(stopped({ last_assistant_message: "Which file should I change?" }))).block).toBeUndefined()
  await state.clock.advance(25 * MINUTE)
  expect(state.sent.length).toBe(1)
})

test("review 3: a held answer is dropped when a later main turn ends with no question and no trouble", async ($, on) => {
  const state = kit(on)
  state.idleSeconds = 20
  await $.command.run(slash("global on"))
  expect((await $.classic.Stop(stopped())).block).toBeUndefined()
  await $.classic.Stop(stopped({ last_assistant_message: "Done: the tests pass." }))
  state.idleSeconds = 3600
  await state.clock.advance(120 * MINUTE)
  expect(state.sent.length).toBe(0)
})

test("review 3: a subagent that ends with no question leaves the held answer of the main loop in place", async ($, on) => {
  const state = kit(on)
  state.idleSeconds = 20
  await $.command.run(slash("global on"))
  expect((await $.classic.Stop(stopped())).block).toBeUndefined()
  await $.classic.SubagentStop({ ...stopped({ last_assistant_message: "Done." }), agent_id: "a", agent_type: "worker", agent_transcript_path: "/tmp/a.jsonl" })
  state.idleSeconds = 3600
  await state.clock.advance(5 * MINUTE)
  expect(state.sent.length).toBe(1)
})

// PRRD G1.1 (TRDD-FJUDHOIB): with auto-plan off a question in plan mode is the user's, but nobody can reply to a subagent, and nothing held may answer for the user.
const planning = (on: On, mode = "plan") => {
  const seen = { mode }
  on("state.get", { plugin: "engine", key: "mode" }, () => ({ value: { value: seen.mode, version: 1 } }))
  return seen
}
test("auto-plan off, plan mode: a subagent that ends by asking still goes on, and the held answer of the main loop stays", async ($, on) => {
  const state = kit(on)
  const seen = planning(on, "default")
  state.idleSeconds = 20
  await $.command.run(slash("global on"))
  await $.command.run(slash("global plan off"))
  expect((await $.classic.Stop(stopped())).block).toBeUndefined()
  seen.mode = "plan"
  expect((await $.classic.SubagentStop({ ...stopped({ last_assistant_message: "Which file should I change?" }), agent_id: "a", agent_type: "worker", agent_transcript_path: "/tmp/a.jsonl" })).block).toMatch(AUTO)
  seen.mode = "default"
  state.idleSeconds = 3600
  await state.clock.advance(5 * MINUTE)
  expect(state.sent.length).toBe(1)
})

test("auto-plan off: an answer held before plan mode began is not sent into the planning", async ($, on) => {
  const state = kit(on)
  const seen = planning(on, "default")
  state.idleSeconds = 20
  await $.command.run(slash("global on"))
  await $.command.run(slash("global plan off"))
  expect((await $.classic.Stop(stopped())).block).toBeUndefined()
  seen.mode = "plan"
  state.idleSeconds = 3600
  await state.clock.advance(120 * MINUTE)
  expect(state.sent.length).toBe(0)
})
