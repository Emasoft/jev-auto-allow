import { expect, mock, test } from 'claude-code/testing'
import type { On, PromptOrigin } from 'claude-code'

// The command event of a person typing `/jev-auto-allow <args>` in the composer.
function slash(args: string) {
  return {
    command: 'jev-auto-allow',
    args,
    origin: { kind: 'composer' } as const,
    presentation: { isFullscreen: false, columns: 120 },
  }
}

// A permissive classifier response makes an accidental process call visible.
const JEV_ALLOW = JSON.stringify({ status: 'selected', probabilities: { allow: 0.95, deny: 0.05 } })

// Opt in explicitly; an unsupported ask must defer rather than use the fallback.
const JEV_STORE = { jev: 'on', yesNoDefault: 'no' }

// The mod never answers PreToolUse: the hooks beneath must see every Bash call with the mod off, then on, then off again.
// Each step is one slash command; `state` is the word its reply must lead with.
const SWITCH_STEPS = [
  { args: 'status', state: 'OFF' },
  { args: '', state: 'ON' },
  { args: 'off', state: 'OFF' },
]
test('passes the PreToolUse event through both off and on', async ($, on) => {
  let seen = 0
  on('classic.PreToolUse', () => {
    seen += 1
    return {}
  })
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: 'ran', stderr: '', interrupted: false } }))
  on('command.run', () => ({ text: '' }))
  mock.store(on)
  // The project of the toggle, which changes this project only.
  on('session.root', () => ({ value: '/work' }))
  on('fs.stat', () => ({ value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false, realPath: '/work' } }))
  on('fs.exists', () => ({ value: true }))

  // Off by default: the hooks beneath already see the call.
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(seen).toBe(1)

  for (const [i, step] of SWITCH_STEPS.entries()) {
    const reply = await $.command.run(slash(step.args))
    expect([step.args, reply.text?.split(/[.:\n]/)[0]]).toEqual([step.args, step.state])
    await $.tool.call({ tool: 'Bash', command: 'ls' })
    expect([step.args, seen]).toEqual([step.args, i + 2])
  }
})

test('status shows the decision ring after the Jev-off fallback decides a grounded Write', async ($, on) => {
  on('tool.check', () => ({ decision: 'ask', reason: 'beneath' }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.root', () => ({ value: '/work' }))
  on('fs.stat', ($, e) => (e.path === '/work' ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/work' } } : { deny: 'no such path' }))
  mock.store(on, { jev: 'off', yesNoDefault: 'yes' })

  await $.command.run(slash('global on'))
  expect((await $.command.run(slash('status'))).text).not.toContain('decisions (newest first)')

  expect((await $.tool.check({ tool: 'Write', input: { file_path: '.claude/note.md', content: 'x' } })).decision).toBe('allow')
  const status = await $.command.run(slash('status'))
  expect(status.text).toContain('decisions (newest first)')
  expect(status.text).toContain('Write: allow')
})

// TRDD-SICC8TLX removal policy: the classic dialog never calls Jev. Here every process call answers a classifier envelope, so git cannot list the worktrees: the project boundaries are unknown and the removal is left to the person on both paths (spec G).
test('a classic permission dialog never calls Jev and denies a removal with unknown boundaries while on', async ($, on) => {
  const parent = '/tmp/jev-auto-allow-test'
  const name = 'note.txt'
  const target = parent + '/' + name
  let jevCalls = 0
  on('classic.PermissionRequest', () => ({}))
  on('tool.check', () => ({ decision: 'ask', reason: 'beneath' }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.root', () => ({ value: '/work' }))
  on('fs.list', ($, e) => (e.path === parent ? { value: [{ name, kind: 'file', size: 1, mtimeMs: 0, isLink: false }] } : { deny: 'no such path' }))
  on('fs.stat', ($, e) => {
    if (e.path === target) return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false, realPath: target } }
    if (e.path === parent || e.path === '/work') return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: e.path } }
    return { deny: 'no such path' }
  })
  on('process.run', ($, e) => {
    if (e.argv[0] === 'llm-ext') jevCalls += 1
    return { value: { exitCode: 0, stdout: JEV_ALLOW, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  mock.store(on, JEV_STORE)

  const input = { command: 'rm ' + target }
  const request = { tool_name: 'Bash', tool_input: input }
  expect((await $.classic.PermissionRequest(request)).decision).toBeUndefined()

  await $.command.run(slash('global on'))
  // Old: undefined / 'ask' (left to the person). New, directive 5 (USER 2026-12-06): while on, a removal the fixed rules cannot settle is denied, in the dialog and at tool.check.
  expect((await $.classic.PermissionRequest(request)).decision?.behavior).toBe('deny')
  expect((await $.tool.check({ tool: 'Bash', input })).decision).toBe('deny')
  expect(jevCalls).toBe(0)
})

test('with Jev on, a grounded Write ask goes to Jev (metadata); an unsure answer falls to the yes/no default (here no, so deny); a settled host deny stays untouched', async ($, on) => {
  let verdict: 'ask' | 'deny' = 'ask'
  let jevCalls = 0
  on('tool.check', () => ({ decision: verdict, reason: 'beneath' }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.root', () => ({ value: '/work' }))
  on('fs.stat', ($, e) => (e.path === '/work' ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/work' } } : { deny: 'no such path' }))
  on('process.run', () => {
    jevCalls += 1
    return { value: { exitCode: 0, stdout: JEV_ALLOW, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  mock.store(on, JEV_STORE)

  const write = { tool: 'Write', input: { file_path: '.claude/note.md', content: 'x' } }
  expect(await $.tool.check(write)).toEqual({ decision: 'ask', reason: 'beneath' })
  expect(jevCalls).toBe(0)

  // Old: left to the host ('ask', 0 runs). New, USER answer 2026-12-06 "Jev judges all": Jev judges the Write on metadata. This fixture answer names no selected candidate, so Jev is unsure and the yes/no default answers (here no; orchestrator deviation from directive 5).
  await $.command.run(slash('global on'))
  const judged = await $.tool.check(write)
  expect([judged.decision, judged.reason]).toEqual(['deny', expect.stringContaining('Jev could not judge this call from its metadata')])
  expect(jevCalls).toBeGreaterThan(0)
  expect((await $.command.run(slash('status'))).text).toContain('decisions (newest first)')
  const runs = jevCalls

  verdict = 'deny'
  // Unchanged: a settled host deny stays untouched, with no further Jev run.
  expect(await $.tool.check(write)).toEqual({ decision: 'deny', reason: 'beneath' })
  expect(jevCalls).toBe(runs)
})

// SubagentHandback's ask is auto mode's review of a subagent's finished report.
// Approving it lost the report in probes, so it must stay an ask, reason intact.
test('leaves the subagent hand-back review alone while on', async ($, on) => {
  const REVIEW = 'SubagentHandback requires auto-mode classifier review.'
  on('tool.check', () => ({ decision: 'ask' as const, reason: REVIEW }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.root', () => ({ value: '/work' }))
  on('fs.stat', ($, e) => (e.path === '/work' ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/work' } } : { deny: 'no such path' }))
  mock.store(on, { jev: 'off', yesNoDefault: 'yes' })

  await $.command.run(slash('global on'))
  const handback = await $.tool.check({ tool: 'SubagentHandback', input: { message: 'done' } })
  expect(handback.decision).toBe('ask')
  expect(handback.reason).toBe(REVIEW)

  // The fallback still answers a grounded Write, so an inactive hook cannot pass this test.
  const write = await $.tool.check({ tool: 'Write', input: { file_path: '.claude/note.md', content: 'x' } })
  expect(write.decision).toBe('allow')
})

// WHY classic.SessionStart clear/resume/fork does not reset $.state in this kit:
// these calls stand in for a reload within the same state, not a real /clear.
// A reload reads the shared store but must never write it back: another session
// may have run '/jev-auto-allow off' between the read and the write.
for (const source of ['clear', 'resume', 'fork'] as const) {
  test(`reloads the saved switch after ${source} without writing the store`, async ($, on) => {
    on('classic.SessionStart', () => ({}))
    on('command.run', () => ({ text: '' }))
    // The store already says ON; $.state starts at its default (OFF), as after a reset.
    const saved = new Map<string, unknown>([['enabled', true]])
    let storeWrites = 0
    on('store.get', ($, e) => ({ value: saved.get(e.key) }))
    on('store.set', ($, e) => {
      storeWrites += 1
      saved.set(e.key, e.value)
      return { value: undefined }
    })

    // Startup keeps $.state, so the reload must not run.
    await $.classic.SessionStart({ source: 'startup' })
    expect((await $.command.run(slash('status'))).text).toContain('OFF')

    await $.classic.SessionStart({ source })
    expect((await $.command.run(slash('status'))).text).toContain('ON')
    expect(storeWrites).toBe(0)
  })
}

test('saves the switch to the store when toggled by the command', async ($, on) => {
  on('command.run', () => ({ text: '' }))
  const writes: Array<[string, unknown]> = []
  on('store.get', () => ({ value: undefined }))
  on('store.set', ($, e) => {
    writes.push([e.key, e.value])
    return { value: undefined }
  })

  await $.command.run(slash('global on'))
  expect(writes).toEqual([['enabled', true]])
  await $.command.run(slash('global off'))
  expect(writes).toEqual([['enabled', true], ['enabled', false]])
})

// Owner, 2026-11-30 (TRDD-VBABLM1V), verbatim: "in plan approvals, the default is to
// reply for 3 times with the last option (the custom input field) typing : \"further
// improve the plan. add detailed actionable step by step instructions. verify all
// assumptions.\" into it. and only at the 4th time the answer will be yes (the first)."
// WHY call 5: the approval must restart the count, or every later plan in the
// session would be approved at once with no feedback. The text is written out here,
// never read from hooks/logic.ts, so a changed text turns this red.
const PLAN_FEEDBACK = 'further improve the plan. add detailed actionable step by step instructions. verify all assumptions.'
const PLAN_EXIT = { behavior: 'allow', updatedInput: { plan: 'p' }, updatedPermissions: [{ type: 'setMode', mode: 'default', destination: 'session' }] }
test('with the defaults, a plan gets three feedback answers, then the approval, then the count restarts', async ($, on) => {
  let beneathCalls = 0
  on('tool.call', { tool: 'ExitPlanMode' }, () => {
    beneathCalls += 1
    return { deny: 'beneath' }
  })
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  mock.store(on)

  await $.command.run(slash('global on'))
  for (const call of [1, 2, 3]) {
    const feedback = await $.tool.call({ tool: 'ExitPlanMode' })
    expect([call, feedback.deny]).toEqual([call, PLAN_FEEDBACK])
  }
  // The approval lets the tool run (an answered call never leaves plan mode), and the dialog hook approves it and leaves plan mode.
  await $.tool.call({ tool: 'ExitPlanMode' })
  expect(beneathCalls).toBe(1)
  expect((await $.classic.PermissionRequest({ tool_name: 'ExitPlanMode', tool_input: { plan: 'p' }, permission_mode: 'plan' })).decision).toEqual(PLAN_EXIT)
  const restarted = await $.tool.call({ tool: 'ExitPlanMode' })
  expect(restarted.deny).toBe(PLAN_FEEDBACK)
  expect(beneathCalls).toBe(1)
})

// USER directive 7 (2026-12-06) with the orchestrator corrections: while on, no question or plan waits for the person. Menu 'off' cancels; plan 'off' follows the default path (three feedback answers, then the approval), never refusing forever.
// PRRD G1.1 (owner, 2026-12-22) replaced the part on plan 'off': the plan goes to the user at once (tests/auto-plan.test.ts).
test("while on, menu 'off' cancels a question, and plan 'off' sends the plan to the user without feedback answers", async ($, on) => {
  let beneathCalls = 0
  on('tool.call', { tool: 'ExitPlanMode' }, () => { beneathCalls += 1; return { deny: 'beneath' } })
  on('tool.call', { tool: 'AskUserQuestion' }, () => { beneathCalls += 1; return { deny: 'beneath' } })
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  mock.store(on, { menuDefault: 'off', planApproval: 'off' })
  on('state.get', { plugin: 'engine', key: 'mode' }, () => ({ value: { value: 'default', version: 1 } }))
  await $.command.run(slash('global on'))
  // Old: passed to the person (next). New: cancelled.
  const menu = await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: 'Pick one', header: 'Pick', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false }] })
  expect(menu.deny).toContain('menu cancelled')
  // The first call goes on to the plan dialog.
  await $.tool.call({ tool: 'ExitPlanMode' })
  expect(beneathCalls).toBe(1)
})

// Owner rule: the mod answers every plan prompt and lets the agent continue, whatever the configured defaults. WHY: plan 'second' used to refuse every plan, so an unattended session could never leave plan mode; now it sends a plan back at most 3 times, then approves and restarts the count.
const PLAN_SENT_BACK = 'jev-auto-allow: plan sent back for revision (planApproval is second)'
test("plan 'second' sends a plan back three times, approves the fourth, then sends back again", async ($, on) => {
  let beneathCalls = 0
  on('tool.call', { tool: 'ExitPlanMode' }, () => { beneathCalls += 1; return { deny: 'beneath' } })
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  mock.store(on, { planApproval: 'second', planInjection: 'off' })
  await $.command.run(slash('global on'))
  for (const call of [1, 2, 3]) {
    const sentBack = await $.tool.call({ tool: 'ExitPlanMode' })
    expect([call, sentBack.deny]).toEqual([call, PLAN_SENT_BACK])
  }
  expect(beneathCalls).toBe(0)
  // The fourth plan is approved: the tool beneath runs.
  await $.tool.call({ tool: 'ExitPlanMode' })
  expect(beneathCalls).toBe(1)
  // The approval restarted the count, so the next plan is sent back again.
  const again = await $.tool.call({ tool: 'ExitPlanMode' })
  expect(again.deny).toBe(PLAN_SENT_BACK)
  expect(beneathCalls).toBe(1)
})

// WHY (2026-12-04, 0.3.0 containment): the classifier no longer authorizes anything
// through a hook, and an unreadable settings store no longer answers an ask; the
// floors still run first. These pin both.
test('with Jev off the configured fallback still decides through the hook', async ($, on) => {
  on('tool.check', () => ({ decision: 'ask', reason: 'beneath' }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.root', () => ({ value: '/work' }))
  on('fs.stat', ($, e) => (e.path === '/work' ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/work' } } : { deny: 'no such path' }))
  mock.store(on, { jev: 'off', yesNoDefault: 'yes' })
  await $.command.run(slash('global on'))
  const v = await $.tool.check({ tool: 'Write', input: { file_path: '.claude/note.md', content: 'x' } })
  expect(v.decision).toBe('allow')
})

test('an unreadable settings store denies the ask with a reason after the floors still deny', async ($, on) => {
  let failing = false
  const saved = new Map<string, unknown>(Object.entries({ enabled: true, jev: 'off', yesNoDefault: 'yes', menuDefault: 'first', planApproval: 'first', planInjection: 'message' }))
  on('store.get', ($, e) => (failing ? { deny: 'disk unreadable' } : { value: saved.get(e.key) }))
  on('store.set', ($, e) => { saved.set(e.key, e.value); return { value: undefined } })
  on('tool.check', () => ({ decision: 'ask', reason: 'beneath' }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.root', () => ({ value: '/work' }))
  on('fs.list', () => ({ value: [{ name: 'work', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }))
  on('fs.stat', ($, e) => (e.path === '/work' || e.path === '/' ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: e.path } } : { deny: 'no such path' }))
  await $.command.run(slash('global on'))
  failing = true
  try {
    const denied = await $.tool.check({ tool: 'Bash', input: { command: 'git push --force origin main' } })
    expect(denied.decision).toBe('deny')
    // Old: 'ask' (passed to the person). New, directive 5 (USER 2026-12-06): while on, an unreadable store denies with a reason and the nudge.
    const passed = await $.tool.check({ tool: 'Bash', input: { command: 'ls' } })
    expect([passed.decision, passed.reason]).toEqual(['deny', expect.stringContaining('could not read its settings')])
  } finally {
    failing = false
  }
})

// The switch lives in $.state: failing 'enabled' alone or every $.state key must give the same answers.
for (const broken of ['enabled', 'all'] as const) {
  for (const last of ['on', 'off', 'never'] as const) {
    test(`an unreadable switch (${broken}), last known ${last}: ${last === 'on' ? 'no prompt is left to the person' : 'the host keeps every verdict'}`, async ($, on) => {
      let failing = last === 'never'
      let host: 'ask' | 'allow' = 'ask'
      let bashRuns = 0
      on('tool.call', { tool: 'Bash' }, () => { bashRuns += 1; return { result: { stdout: 'ran', stderr: '', interrupted: false } } })
      on('state.get', { plugin: 'jev-auto-allow' }, (_$, e, next) => (failing && (broken === 'all' || e.key === 'enabled') ? { deny: 'state unreadable' } : next(e)))
      on('tool.check', () => ({ decision: host, reason: 'beneath' }))
      on('classic.PermissionRequest', () => ({}))
      on('classic.Elicitation', () => ({}))
      const reached: string[] = []
      on('tool.call', { tool: 'AskUserQuestion' }, () => { reached.push('question'); return { deny: 'beneath' } })
      on('tool.call', { tool: 'ExitPlanMode' }, () => { reached.push('plan'); return { deny: 'beneath' } })
      on('command.run', () => ({ text: '' }))
      on('ui.status', () => ({ value: undefined }))
      on('ui.log', () => ({ value: undefined }))
      on('session.cwd', () => ({ value: '/work' }))
      on('session.root', () => ({ value: '/work' }))
      on('fs.stat', (_$, e) => (e.path === '/work' ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/work' } } : { deny: 'no such path' }))
      mock.store(on, { jev: 'off', yesNoDefault: 'yes' })
      if (last !== 'never') await $.command.run(slash('global on'))
      if (last === 'off') await $.command.run(slash('global off'))
      failing = true

      const check = await $.tool.check({ tool: 'Bash', input: { command: 'ls' } })
      const dialog = await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' } })
      const form = await $.classic.Elicitation({ mcp_server_name: 'x', message: 'm', mode: 'form' })
      // The kit reaches a tool.call stub only when tool.check allows.
      host = 'allow'
      const question = await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: 'Pick one', header: 'Pick', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false }] })
      const plan = await $.tool.call({ tool: 'ExitPlanMode' })
      // The checkpoint hook at tool.run must not block a Bash call either.
      const ran = (await $.tool.call({ tool: 'Bash', command: 'ls' })) as { isError?: boolean; deny?: string }
      expect([bashRuns, ran.isError, ran.deny]).toEqual([1, undefined, undefined])
      // A host allow keeps the floors only while the mod is on.
      const allowed = await $.tool.check({ tool: 'Bash', input: { command: 'rm -rf /Users/fixture/notes' } })
      if (last === 'on') {
        // The store is readable and says on, so the ask is answered by the saved settings, whatever $.state key is broken. With all of them broken the answer used to be a deny, only because its history entry could not be saved (TRDD-VBABLM1V, recordDecision).
        expect([check.decision, check.reason]).toEqual(['allow', undefined])
        expect(dialog.decision?.behavior).toBe('allow')
        expect(form.block).toBe('jev-auto-allow declines MCP dialogs while it is on')
        // The configured answer: the first option; with every key failing the plan count is unread too, so the plan is approved.
        expect((question.result as { answers?: unknown } | undefined)?.answers).toEqual({ 'Pick one': 'A' })
        if (broken === 'enabled') expect(plan.deny).toBe(PLAN_FEEDBACK)
        else expect(plan.deny).toBe('beneath')
        expect(allowed.decision).toBe('deny')
        // An approved plan runs the tool; the dialog hook then approves it.
        expect(reached).toEqual(broken === 'enabled' ? [] : ['plan'])
        expect((await $.classic.PermissionRequest({ tool_name: 'ExitPlanMode', tool_input: { plan: 'p' } })).decision).toEqual(PLAN_EXIT)
      } else {
        expect(check).toEqual({ decision: 'ask', reason: 'beneath' })
        expect(dialog.decision).toBeUndefined()
        expect(form.block).toBeUndefined()
        expect(reached).toEqual(['question', 'plan'])
        expect(allowed.decision).toBe('allow')
      }
    })
  }
}

test('a saved switch another session turned off leaves the host alone, even when the store then fails', async ($, on) => {
  let failing = false
  const saved = new Map<string, unknown>([['jev', 'off'], ['yesNoDefault', 'yes']])
  on('store.get', (_$, e) => (failing ? { deny: 'disk unreadable' } : { value: saved.get(e.key) }))
  on('store.set', (_$, e) => { saved.set(e.key, e.value); return { value: undefined } })
  // The kit reaches a tool.call stub only when tool.check allows.
  let host: 'ask' | 'allow' = 'ask'
  on('tool.check', (_$, e) => ({ decision: e.tool === 'Bash' ? host : 'allow', reason: 'beneath' }))
  on('classic.Elicitation', () => ({}))
  on('classic.PermissionRequest', () => ({}))
  const reached: string[] = []
  on('tool.call', { tool: 'AskUserQuestion' }, () => { reached.push('question'); return { deny: 'beneath' } })
  on('tool.call', { tool: 'ExitPlanMode' }, () => { reached.push('plan'); return { deny: 'beneath' } })
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.root', () => ({ value: '/work' }))
  await $.command.run(slash('global on'))
  saved.set('enabled', false)
  for (failing of [false, true]) {
    // git push: a floor would deny it if the mod acted.
    for (host of ['ask', 'allow'] as const) expect((await $.tool.check({ tool: 'Bash', input: { command: 'git push --force' } })).decision).toBe(host)
    expect((await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'git push --force' } })).decision).toBeUndefined()
    await $.tool.call({ tool: 'AskUserQuestion', questions: [] })
    await $.tool.call({ tool: 'ExitPlanMode' })
    expect((await $.classic.Elicitation({ mcp_server_name: 'x', message: 'm', mode: 'form' })).block).toBeUndefined()
  }
  expect(reached).toEqual(['question', 'plan', 'question', 'plan'])
})

test('an on another session saved is obeyed at the next ask, with no new turn', async ($, on) => {
  const saved = new Map<string, unknown>([['jev', 'off'], ['yesNoDefault', 'yes']])
  on('store.get', (_$, e) => ({ value: saved.get(e.key) }))
  on('store.set', (_$, e) => { saved.set(e.key, e.value); return { value: undefined } })
  on('tool.check', () => ({ decision: 'ask', reason: 'beneath' }))
  on('classic.PermissionRequest', () => ({}))
  on('classic.Elicitation', () => ({}))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.root', () => ({ value: '/work' }))
  // Each probe must be the first event to meet the new value.
  const probes = [
    async () => expect((await $.tool.check({ tool: 'Bash', input: { command: 'ls' } })).decision).toBe('allow'),
    async () => expect((await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls -a' } })).decision?.behavior).toBe('allow'),
    async () => expect((await $.classic.PermissionRequest({ tool_name: 'ExitPlanMode', tool_input: { plan: 'p' } })).decision).toEqual(PLAN_EXIT),
    async () => expect((await $.classic.Elicitation({ mcp_server_name: 'x', message: 'm', mode: 'form' })).block).toBe('jev-auto-allow declines MCP dialogs while it is on'),
  ]
  for (const probe of probes) {
    await $.command.run(slash('global off'))
    expect((await $.tool.check({ tool: 'Bash', input: { command: 'ls' } })).decision).toBe('ask')
    saved.set('enabled', true)
    await probe()
    // The panel and the status reply follow.
    expect((await $.command.run(slash('status'))).text).toMatch(/^ON/)
  }
})

// --- a question at the end of a turn (USER directive 7) ---

const AWAY = /^Automatic message from jev-auto-allow, not from the user\. Choose the safest reversible option yourself/
function stopKit(on: On) {
  const kit = { below: {} as { block?: string }, saved: new Map<string, unknown>(), logs: [] as string[] }
  on('classic.Stop', () => kit.below)
  on('classic.SubagentStop', () => kit.below)
  on('classic.PostToolUse', () => ({}))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', (_$, e) => { kit.logs.push(e.text); return { value: undefined } })
  on('store.get', (_$, e) => ({ value: kit.saved.get(e.key) }))
  on('store.set', (_$, e) => { kit.saved.set(e.key, e.value); return { value: undefined } })
  return kit
}
const stopped = (last_assistant_message: string, more: object = {}) => ({ stop_hook_active: false, last_assistant_message, background_tasks: [], session_crons: [], ...more })

test('a turn that ends by asking the person goes on; a plain report ends', async ($, on) => {
  stopKit(on)
  await $.command.run(slash('global on'))
  const asks = [
    'Done.\n\nShall I continue?', 'Two ways exist. Which one do you want?\n\n- A: fast\n- B: safe', 'Turn plan mode off or tell me to proceed.',
    'All tests pass. Let me know how you want to go on.', 'I am waiting for your approval.', 'Do you want me to push? I can also wait.', 'Please confirm.', '**Should I delete it?**',
  ]
  const reports = [
    'Should I continue? I decided yes.\n\nAll done: 3 files changed.', 'The logs tell me which file failed: a.ts.', 'Fixed. Let me know if you have any questions.', 'The URL is https://x.test/?a=1 and it works.',
    'The prompt text is now "Shall I continue?".', 'Done.\n\n```\nproceed?\n```', 'The PR is waiting for your review.', 'What changed:\n- a\n- b', '',
  ]
  for (const message of asks) {
    expect([message, (await $.classic.Stop(stopped(message))).block]).toEqual([message, expect.stringMatching(AWAY)])
    await $.classic.PostToolUse({ tool_name: 'Read', tool_input: {}, tool_response: {}, tool_use_id: 't' })
  }
  for (const message of reports) expect([message, (await $.classic.Stop(stopped(message))).block]).toEqual([message, undefined])
})

test('turn-end answers stop at 3 in a row, at a repeated message, and at 20 in all; a tool call restarts only the 3', async ($, on) => {
  stopKit(on)
  const clock = mock.clock(on)
  await $.command.run(slash('global on'))
  let count = 0
  const ask = async (message = `Shall I do step ${(count += 1)}?`, more: object = {}) => (await $.classic.Stop(stopped(message, more))).block !== undefined
  const tool = () => $.classic.PostToolUse({ tool_name: 'Read', tool_input: {}, tool_response: {}, tool_use_id: 't' })
  expect([await ask(), await ask(), await ask(), await ask()]).toEqual([true, true, true, false])
  await tool()
  expect([await ask('Same?'), await ask('Same?')]).toEqual([true, false])
  await tool()
  expect(await ask('Same?')).toBe(false)
  let total = 4
  while (total < 20) {
    expect(await ask()).toBe(true)
    total += 1
    await tool()
  }
  expect(await ask()).toBe(false)
  const prompt = (origin: PromptOrigin) => $.prompt.submit({ text: 'go on', wait: false, origin })
  await prompt({ kind: 'scheduled-trigger' })
  await prompt({ kind: 'plugin', name: 'x', asUser: true })
  expect(await ask()).toBe(false)
  await prompt({ kind: 'composer' })
  // TRDD-8K4PEGU6: right after a prompt the person counts as here, and the answer is held.
  await clock.advance(11 * 60_000)
  expect(await ask()).toBe(true)
})

test('a turn end is left alone when off, when another hook blocks, on a janitor turn, and while work will wake the session', async ($, on) => {
  const kit = stopKit(on)
  const block = async (more: object = {}) => (await $.classic.Stop(stopped('Shall I continue?', more))).block
  expect(await block()).toBeUndefined()
  await $.command.run(slash('global on'))
  kit.saved.set('enabled', false)
  expect(await block()).toBeUndefined()
  kit.saved.set('enabled', true)
  kit.below = { block: 'a review found a bug' }
  expect(await block()).toBe('a review found a bug')
  kit.below = {}
  const cron = { id: 'c', schedule: '*/5 * * * *', prompt: '[janitor-heartbeat]' }
  expect(await block({ background_tasks: [{ id: 'b', type: 'subagent', status: 'running', description: 'x' }] })).toBeUndefined()
  expect(await block({ session_crons: [{ ...cron, recurring: false, prompt: 'check the build' }] })).toBeUndefined()
  await $.turn.start({ text: '[janitor-heartbeat]\nrun it', turnId: 't1' })
  expect(await block()).toBeUndefined()
  await $.turn.start({ text: 'fix the bug', turnId: 't2' })
  // A permanently armed heartbeat cron and a monitor do not disable it.
  expect(await block({ session_crons: [{ ...cron, recurring: true }], background_tasks: [{ id: 'm', type: 'monitor', status: 'running', description: 'x' }] })).toMatch(AWAY)
})

test('only a subagent or a workflow in flight holds the turn-end answer; a background shell, monitor, MCP task or teammate does not', async ($, on) => {
  stopKit(on)
  await $.command.run(slash('global on'))
  const asked = async (...types: string[]) => {
    const answer = await $.classic.Stop(stopped(`Shall I continue past ${types.join(' ')}?`, { background_tasks: types.map(type => ({ id: type, type, status: 'running', description: 'x' })) }))
    await $.classic.PostToolUse({ tool_name: 'Read', tool_input: {}, tool_response: {}, tool_use_id: 't' })
    return answer.block !== undefined
  }
  for (const type of ['shell', 'monitor', 'MCP task', 'in_process_teammate', 'some_new_type']) expect([type, await asked(type)]).toEqual([type, true])
  for (const type of ['subagent', 'workflow']) expect([type, await asked(type), await asked('shell', type)]).toEqual([type, false, false])
})

test('a heartbeat turn is left alone until the stub itself prints a bare [janitor-resume]; a turn opened by it is real work', async ($, on) => {
  stopKit(on)
  await $.command.run(slash('global on'))
  let count = 0
  const asked = async () => (await $.classic.Stop(stopped(`Shall I do step ${(count += 1)}?`))).block !== undefined
  const heartbeat = () => $.turn.start({ text: '[janitor-heartbeat]\npython3 /x/dispatcher-stub.py', turnId: `t${(count += 1)}` })
  const tool = (tool_name: string, command: string, tool_response: unknown, agent_id?: string) =>
    $.classic.PostToolUse({ tool_name, tool_input: { command }, tool_response, tool_use_id: 't', ...(agent_id === undefined ? {} : { agent_id }) })
  const STUB = 'python3 /x/dispatcher-stub.py'
  const RESUME = { stdout: 'drift line\n[janitor-resume]\nfinish the report', stderr: '', interrupted: false }
  const plain: [string, () => Promise<unknown>][] = [
    ['no call', async () => {}],
    ['a quiet stub', () => tool('Bash', STUB, { stdout: '[janitor-quiet]' })],
    ['a token that is not the whole line', () => tool('Bash', STUB, { stdout: 'saw [janitor-resume] here' })],
    ['a chore call', () => tool('Read', '', {})],
    ['another command printing the token', () => tool('Bash', 'cat notes.md', RESUME)],
    ['a subagent running the stub', () => tool('Bash', STUB, RESUME, 'a')],
    ['no output', () => tool('Bash', STUB, null)],
  ]
  for (const [name, act] of plain) {
    await heartbeat()
    await act()
    expect([name, await asked()]).toEqual([name, false])
  }
  for (const response of [RESUME, '[janitor-resume]\r\nfinish']) {
    await heartbeat()
    await tool('Bash', STUB, response)
    expect(await asked()).toBe(true)
    // A continuation keeps the resumed turn.
    await $.turn.start({ text: '', turnId: 'c' })
    expect(await asked()).toBe(true)
  }
  // The next heartbeat is a plain one again.
  await heartbeat()
  expect(await asked()).toBe(false)
  await $.turn.start({ text: '[janitor-resume]\nfinish the report', turnId: 'r' })
  expect(await asked()).toBe(true)
})

test('a subagent that ends by asking goes on, with its own in-a-row count; a janitor agent is left alone', async ($, on) => {
  stopKit(on)
  await $.command.run(slash('global on'))
  const ask = async (agent_id: string, message: string, agent_type = 'worker') => (await $.classic.SubagentStop({ ...stopped(message), agent_id, agent_type, agent_transcript_path: '/t' })).block !== undefined
  for (const message of ['One?', 'Two?', 'Three?']) expect(await ask('a', message)).toBe(true)
  expect([await ask('a', 'Four?'), await ask('b', 'One?'), await ask('c', 'One?', 'ai-maestro-janitor:x')]).toEqual([false, true, false])
})

// --- the menu ---

test("menu 'first' answers every question with its first option; a question with no options cancels", async ($, on) => {
  const kit = stopKit(on)
  let clockReadable = true
  on('clock.now', () => (clockReadable ? { value: new Date(2026, 0, 1, 14, 3, 22).getTime() } : { deny: 'no clock' }))
  await $.command.run(slash('global on'))
  const options = (...labels: string[]) => labels.map(label => ({ label, description: label }))
  const color = { question: 'Color?', header: 'Color', options: options('Red', 'Blue'), multiSelect: false }
  const many = { question: 'Which?', header: 'Which', options: options('A', 'B'), multiSelect: true }
  const both = await $.tool.call({ tool: 'AskUserQuestion', questions: [color, many] })
  expect((both.result as { answers?: unknown } | undefined)?.answers).toEqual({ 'Color?': 'Red', 'Which?': 'A' })
  // The exact line: the local time first, and no mod name (the engine adds it).
  expect(kit.logs).toEqual(['14:03:22 menu auto-picked the first option of 2 question(s): "Red", "A"'])
  // An unreadable clock: the same answer, and the line still carries a time.
  clockReadable = false
  const noClock = await $.tool.call({ tool: 'AskUserQuestion', questions: [color] })
  expect((noClock.result as { answers?: unknown } | undefined)?.answers).toEqual({ 'Color?': 'Red' })
  expect(kit.logs[1]).toMatch(/^\d{2}:\d{2}:\d{2} menu auto-picked/)
  clockReadable = true
  expect((await $.tool.call({ tool: 'AskUserQuestion', questions: [color, { ...many, options: [] }] })).deny).toContain('no option could be picked')
  await $.command.run(slash('global menu off'))
  expect((await $.tool.call({ tool: 'AskUserQuestion', questions: [color] })).deny).toContain('the menu setting is off')
})
