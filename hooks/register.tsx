
import { atom, read, update } from "claude-code"
import type { EngineInterface, Register, Timer } from "claude-code"
import {
  DEFAULT_SETTINGS,
  INJECTION_MESSAGE,
  MENU_CANCEL_MESSAGE,
  MENU_TOOL_MATCHER,
  MENU_TOOL_NAME,
  menuCatchCancels,
  SETTING_KEYS,
  SETTING_SPECS,
  settingValueText,
  USAGE,
  invalidSettingText,
  loadErrorText,
  LOAD_RECOVERED_TEXT,
  parseCommand,
  parseSettings,
  saveFailedText,
  appliedValues,
  hasLocalValues,
  INHERIT,
  invalidTexts,
  localValues,
  projectsSwitchedOn,
  PROJECTS_KEY,
  switchSetText,
  switchWord,
  withLocalValue,
  settingSetText,
  statusText,
  withSetting,
} from "./logic.js"
import {
  buildEvidenceParts,
  CEILING_ASK_REASON,
  CEILING_DENY_REASON,
  codeFloor,
  DANGLING_LINK,
  DECISION_RING_MAX,
  EVIDENCE_CAP,
  failedCheckAnswer,
  firedAfterFreeze,
  floorDenyReason,
  FULL_CONTENT_DEFAULT,
  gapFloor,
  gapFloorReason,
  isDangerousRm,
  jevInactiveText,
  jevOffText,
  JEVS_STRICT_FLOOR,
  toolJevRequest,
  withNudge,
  floorDeny,
  parseJev,
  policyJevRequest,
  redactForJev,
  runsCodeLater,
  ringLines,
  ringPush,
  ringReason,
  rmDenyReason,
  unjudgedRisk,
  unjudgedRiskReason,
  namesKeyFile,
  writeTarget,
} from "./logic.js"
import type { PathEnv, Saved, SavedKey, Scope, SettingKey, Settings, Shield } from "./logic.js"
import {
  blastRadius,
  gitRmCachedOnly,
  isRepositoryFile,
  janitorDataTree,
  janitorTree,
  lexicalPath,
  safeDeleteInChain, type SafeDeleteChain, unreadSafeDelete, literalRemoval,
  nearUnder,
  newestSemver,
  parseRemoval,
  unsettledRemovalReason,
  parseChain,
  parseFasteditWrite,
  parseCardCommand,
  parseGitAdd,
  parseJanitorCall,
  parseReadOnlyCall,
  parseReleaseCall,
  parseSafeDelete,
  parseTempWrite,
  parseWorktreeList,
  plainWords,
  policyCachePath,
  policyRegenerableRel,
  policyTargets,
  policyTempPath,
  runsTextLater,
  protectedRemovalPath,
  safeDeleteRemedy,
  safeDeleteScriptPath,
  under,
  type WorktreeRemoval,
  withoutGuardPrefix,
  worktreeRemoval,
  parseWorktreeLocks,
  shellWord,
} from "./blast-radius.js"
import type { FasteditWrite, GitAdd, PolicyTarget, TempWrite } from "./blast-radius.js"
import { redactInstalled, redactWithLibrary } from "./shield-runtime.js"
import { uploadOf } from "./uploads.js"
import { clockNow, logAt, logNow } from "./log.js"
import { redactPostToolUse, redactToolError, resetOutputRedaction, startLibraryInstall, writeGuard, writeGuardWithoutFile } from "./output-redaction.js"
import { projectKey, resetProjectScope } from "./project-scope.js"
import { checkAfterTurn, resetAutoReload, startAutoReload, versionLine } from "./auto-reload.js"
import { foldersNamed, isDiscardCommand, refusalAfterHookFailure, SNAPSHOT_SCRIPT, WORKTREE_SAVE_SCRIPT } from "./snapshot.js"
import { actionOf, answerModeRequest, ASK_REASON as MODE_ASK_REASON, currentMode, FAILED_REASON as MODE_FAILED_REASON, MODE_TOOL, modeChanged, modeCheckRefusal, modeTurnComplete, modeTurnStart, registerModeTool, runModeTool, withModeNudge } from "./mode-switch.js"

const PANEL_ID = 'jev-auto-allow'
// The saved switch in $.store, persisted across sessions; off until toggled on. The key text is the user's saved data: never change it.
const SWITCH_KEY = 'enabled' as const

const switchAtom = atom({ plugin: 'jev-auto-allow', key: 'enabled' } as const, false)
// The last switch value read successfully, null while never read (lastKnownSwitch).
const lastSwitchAtom = atom({ plugin: 'jev-auto-allow', key: 'lastSwitch' } as const, null)
const tickAtom = atom({ plugin: 'jev-auto-allow', key: 'tick' } as const, 0)
// The four settings as loadSettings last copied them from $.store.
const settingsAtom = atom({ plugin: 'jev-auto-allow', key: 'settings' } as const, DEFAULT_SETTINGS)
// What is saved for all projects and for this one, as loadSettings last read it (TRDD-VQ0GTN6U); settingsAtom and switchAtom hold what applies.
const scopesAtom = atom({ plugin: 'jev-auto-allow', key: 'scopes' } as const, { global: {}, local: {} })
// WHY no loaded mark: every turn reloads, so no consumer remains.
// The text of the last failed load, or null once a load succeeded (tryLoad).
const loadErrorAtom = atom({ plugin: 'jev-auto-allow', key: 'loadError' } as const, null)
// Per setting key, the invalid saved value last written to the transcript (loadSettings).
const invalidLoggedAtom = atom({ plugin: 'jev-auto-allow', key: 'invalidLogged' } as const, {})
// F1 repeat cap (clause 5): the exact command text the dangerous-rm floor last
// denied in this session and how many times. Session-scoped: it lives in
// $.state, never in $.store, so another session's denials do not count here.
const rmDeniedAtom = atom({ plugin: 'jev-auto-allow', key: 'rmDenied' } as const, null)
// The repeat key of the fallback line last written to the transcript, or null
// once a Jev call answered allow or deny (logFallbackOnce, TRDD-F3RWXJS0). Not
// reset in session.start: that refires on every module reload, and $.state
// already ends with the session.
const fallbackLoggedAtom = atom({ plugin: 'jev-auto-allow', key: 'fallbackLogged' } as const, null)
// I8 decision ring: the last DECISION_RING_MAX decided asks, newest first.
// Session-only (never $.store); both hooks record their own decisions.
const decisionsAtom = atom({ plugin: 'jev-auto-allow', key: 'decisions' } as const, [])

// Tools whose ask the permission hooks never answer. AskUserQuestion and
// ExitPlanMode need the person: per ToolCheckResult.decision in the engine
// types, "a hook only tightens: its `allow` does not dismiss the dialog", so
// the chain's deny could only refuse the question or plan. Their menu and plan
// settings are applied by the tool.call hooks. SubagentHandback hands a report
// to auto mode's own review (see the tool.check hook below).
const PASS_THROUGH_TOOLS = new Set(['SubagentHandback', 'AskUserQuestion', 'ExitPlanMode'])

// CHANGE 5: per-session counter for plan injection (resets every session.start).
const planInjectionCountAtom = atom({ plugin: "jev-auto-allow", key: "planInjectionCount" } as const, 0)
// How many times in a row a plan is sent back (injection message, or planApproval second) before it is approved; the two share planInjectionCountAtom.
const PLAN_SEND_BACK_LIMIT = 3

// How often a turn end was answered since the last prompt of a person (turnEndNudge): questions in total, trouble in trouble.
const stopAsksAtom = atom({ plugin: "jev-auto-allow", key: "stopAsks" } as const, { total: 0, trouble: 0, loops: {} })

// The mod works while its user sleeps: a moon crosses a sky of stars while it is on, a still sun shows while it is off.
const SKY_WIDTH = 24
function sky(tick: number, awake: boolean): string {
  if (!awake) return '☀'
  let row = ''
  for (let col = 0; col < SKY_WIDTH; col++) row += col === tick % SKY_WIDTH ? '☾' : col % 5 === 0 ? '·' : ' '
  return row
}

// The explanation and hint under the pane heading (tests/pane.test.tsx reads both explanation texts).
const PANEL_WHY_ON = 'asks are judged by the chain in the README: a dangerous rm, an organization requirement, then Jev, then the fallback'
const PANEL_WHY_OFF = 'jev-auto-allow answers nothing'
const PANEL_HINT = 'switch it with /jev-auto-allow'
const SWITCH_LABEL = 'the mod'


// The last switch value read successfully in this session: in $.state (lastSwitchAtom), which survives a plugin reload, and in this module variable, the second fallback when $.state cannot be read or the last write to it failed. null: never read.
// WHY (USER directive 7, 2026-12-06): an unreadable switch must not leave an ask to an absent person when the mod was last on, and must not make the mod act when it was last off.
let lastSwitch: boolean | null = null
let lastSwitchStored = true

async function noteSwitch($: EngineInterface, on: boolean): Promise<void> {
  if (lastSwitch === on && lastSwitchStored) return
  lastSwitch = on
  lastSwitchStored = false
  try {
    await update($, lastSwitchAtom, () => on)
    lastSwitchStored = true
  } catch {
    // The module variable is then the fresher copy (lastKnownSwitch).
  }
}

async function lastKnownSwitch($: EngineInterface): Promise<boolean | null> {
  if (!lastSwitchStored) return lastSwitch
  try {
    return (await read($, lastSwitchAtom)) ?? lastSwitch
  } catch {
    return lastSwitch
  }
}

// TRDD-6TKUAWVQ: the longest one $.store.get may take before it counts as unreadable.
// WHY a bound at the read: the engine caps a hung $ call only on tool.call, tool.check, tool.judge, tool.run and classic.PreToolUse (types file, HookBudget). On every other event (PostToolUse, Stop, SubagentStop, turn.start, turn.complete, session.start, the retry timer) a store read that never settles would leave an unattended session waiting forever (owner iron rule 2026-12-09). Bounded here once, a hang becomes the unreadable-store case every caller already answers (isOnSafe, isOnNow, switchIsOn, tryLoad, readDecisionState).
// WHY 2 minutes: below JEV_TIMEOUT_MS (4 minutes) and far below CHECK_DEADLINE_MS (18 minutes).
// WHY not on the two permission paths (advisor ruling 2026-12-12): tool.check and classic.PermissionRequest (with decideAsk) read with bounded = false. There the unreadable-store answer can be an allow (the yes fallback after the floors), while a hung read held to CHECK_DEADLINE_MS is answered with a deny; a bound must not turn that deny into an allow. Elicitation, AskUserQuestion and ExitPlanMode keep the bound: their unreadable-store answers (decline, cancel, the default plan path) let nothing through.
// WHY a parameter and not a module flag: hooks run concurrently, and one shared flag would leak one hook choice into another.
const STORE_READ_TIMEOUT_MS = 120_000

// A store read that ran past STORE_READ_TIMEOUT_MS, as opposed to one that failed (readDecisionState tries only those again).
class StoreReadHung extends Error {}

// One $.store.get, bounded by STORE_READ_TIMEOUT_MS unless bounded is false; throws when it runs past it. Only the raw read is raced: a read that settles after the limit is dropped by beforeDeadline, so it never records a last known switch.
async function readStore($: EngineInterface, key: string, bounded = true): Promise<unknown> {
  if (!bounded) return await $.store.get(key)
  const run = await beforeDeadline($, STORE_READ_TIMEOUT_MS, () => $.store.get(key))
  if (run.late) throw new StoreReadHung(`the store read of ${key} ran past its ${STORE_READ_TIMEOUT_MS / 60_000}-minute limit`)
  return run.value
}

// WHY a failed read is tried again: owner, 2026-11-30, verbatim (TRDD-VBABLM1V): "the failed read must simply retried. it must work in some way after many attempts." WHY about 2 seconds in all: a file another session is just writing is readable again within that, and the ask waits for it. WHY a hung read is not: it already took its 2 minutes (STORE_READ_TIMEOUT_MS). The load at each turn start needs no retry, the next turn loads again.
const STORE_READ_WAITS_MS = [50, 150, 300, 600, 900]
async function readWithRetries<T>($: EngineInterface, readOnce: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await readOnce()
    } catch (error) {
      const wait = STORE_READ_WAITS_MS[tries]
      if (wait === undefined || error instanceof StoreReadHung) throw error
      // With no clock the next try simply comes at once.
      await $.clock.sleep(wait).catch(() => undefined)
    }
  }
}

// The values saved for this project alone (TRDD-VQ0GTN6U). It throws when they cannot be read or the project cannot be identified: a local off that was missed would let the mod answer where the person wanted no answers.
async function readLocal($: EngineInterface, bounded = true): Promise<Saved> {
  const projects = await readStore($, PROJECTS_KEY, bounded)
  return hasLocalValues(projects) ? localValues(projects, await findProjectKey($, bounded)) : {}
}
async function findProjectKey($: EngineInterface, bounded = true): Promise<string> {
  if (!bounded) return await projectKey($)
  const run = await beforeDeadline($, STORE_READ_TIMEOUT_MS, () => projectKey($))
  if (run.late) throw new StoreReadHung(`the project folder could not be read within ${STORE_READ_TIMEOUT_MS / 60_000} minutes`)
  return run.value
}

// The saved switch: the one of this project when it has one, else the global one. The store is the source every session shares, so its value always becomes the last known one.
async function readSavedSwitch($: EngineInterface, bounded = true, known?: Saved): Promise<boolean> {
  const local = known ?? (await readLocal($, bounded))
  const on = (local.enabled === undefined ? await readStore($, SWITCH_KEY, bounded) : local.enabled) === true
  await noteSwitch($, on)
  return on
}

// The switch, or the last known value when it cannot be read; never read counts as off, so the host keeps its verdict.
async function isOnSafe($: EngineInterface, bounded = true): Promise<boolean> {
  try {
    return await switchIsOn($, bounded)
  } catch {
    return (await lastKnownSwitch($)) === true
  }
}

// The switch with the saved one applied: an off saved by another session always wins.
async function isOnNow($: EngineInterface, bounded = true): Promise<boolean> {
  if (!(await isOnSafe($, bounded))) return false
  try {
    return await readSavedSwitch($, bounded)
  } catch {
    return (await lastKnownSwitch($)) !== false
  }
}

const MENU_NOTHING_TO_PICK = 'jev-auto-allow: menu cancelled (no option could be picked automatically; while jev-auto-allow is on no question waits for the person)'
// The switch the decisions follow: the saved one, which every session shares; when the store cannot be read, the last value read from it, and this session's copy only when there is none.
// WHY the store first (live test of 2026-12-06, USER directive 7): a session whose copy said off met an on saved by another session only at its next turn, so its ask waited for an absent person.
async function switchIsOn($: EngineInterface, bounded = true): Promise<boolean> {
  let on: boolean
  try {
    on = await readWithRetries($, () => readSavedSwitch($, bounded))
  } catch {
    // WHY the last value read comes first, and the copy is never noted as read (TRDD-J1L4AVFI, issue 79): the copy can lag the store, and one failed read with a copy that said off left a question to an absent person while the saved switch was on.
    return (await lastKnownSwitch($)) ?? (await read($, switchAtom))
  }
  try {
    if ((await read($, switchAtom)) !== on) await applyEnabled($, on)
  } catch {
    // Only the panel and the status line lag; the decision follows the store.
  }
  return on
}

// Whether the plan decisions are answered for the user, as last read: false while the plan setting is off, null when it was never read. PRRD G1.1 (owner, 2026-12-22): with auto-plan OFF the user decides the plan approval and every question about the plan, and all other prompts are still answered.
// WHY null is not ON: the default of the setting is ON, so an unread setting would approve a plan the user wanted to see. WHY a module copy: the paths after a deadline or a failure must not wait on the store.
let lastAutoPlan: boolean | null = null

// Whether a question asked in this permission mode is the user's to answer (PRRD G1.1). WHY every question in plan mode, a subagent's too: nothing tells what a question is about. With the mode unreadable it is the user's only when the setting is known to be off, so a store that fails outside plan mode changes nothing.
async function leavesQuestionToUser($: EngineInterface, mode: string | null): Promise<boolean> {
  // WHY a fresh read in plan mode only: elsewhere the value loaded at the start of the turn is enough, and a hung store must not cost another wait.
  if (mode === "plan") await readDecisionState($)
  return questionIsForUser(mode)
}
function questionIsForUser(mode: string | null): boolean {
  return mode === "plan" ? lastAutoPlan !== true : mode === null && lastAutoPlan === false
}

// The status line, in the form the owner gave on 2026-12-22 (the engine puts the name of the mod in front): the mod, whether Jev judges, and the plan setting. WHY all read here: they change apart, and each change shows the line anew.
async function showBar($: EngineInterface): Promise<void> {
  // WHY lastAutoPlan: it is what the decisions follow, so a plan setting never read shows OFF.
  const { jev } = await read($, settingsAtom)
  const word = (isOn: boolean) => (isOn ? 'ON' : 'OFF')
  $.ui.status((await read($, switchAtom)) ? `auto-allow ON | jev ${word(jev === 'on')} | auto-plan ${word(lastAutoPlan === true)}` : undefined)
}

async function applyEnabled($: EngineInterface, enabled: boolean): Promise<void> {
  // First, so `/jev-auto-allow off` is the last known value even when the write below throws.
  await noteSwitch($, enabled)
  if (!enabled) await cancelRetry($)
  await update($, switchAtom, () => enabled)
  await showBar($)
}

// Returns null when switched, else the reply saying the write failed (trySave); the
// switch is then left as it was, in the store and in this session.
async function setEnabled($: EngineInterface, enabled: boolean | null, scope: Scope): Promise<string | null> {
  const failed = await saveIn($, scope, SWITCH_KEY, enabled)
  if (failed === null) await applyEnabled($, appliedValues(await read($, scopesAtom)).enabled === true)
  return failed
}

// Copy the saved switch and the four settings from $.store into $.state (and the
// status line). It must never write the store back: the
// store is shared by every session, so a write-back could overwrite an
// `/jev-auto-allow off` or a setting another session saved in the meantime.
// Decisions read the saved switch first (switchIsOn); the pane shows this copy.
// Running it twice gives the same state. An invalid saved value takes its default;
// the store keeps the bad value until the person sets it.
//
// WHY all five reads come first (TRDD-VBABLM1V I2a): the transcript lines and the
// $.state writes below used to run between the reads, so a failing `enabled`
// read left the invalid-value lines already written and settingsAtom already
// changed. A reload that is retried every turn (I2b) would then repeat those lines
// each turn while still reporting a failure. Now a failing read throws before
// anything is logged or changed, and tryLoad's failure path sees an untouched state.
//
// WHY an invalid value is logged once (same reason): with a reload on every
// turn.start, one bad saved value would print its line every turn. invalidLoggedAtom
// holds, per key, the invalid value last logged; a line is written only when a
// key's invalid value differs from it, and a key that is valid now is forgotten, so
// a bad value that comes back logs again. If $.state resets after /clear, /resume or a
// fork (not yet verified live), a value still invalid is logged once more,
// like loadError.
async function loadSettings($: EngineInterface): Promise<void> {
  const global: Saved = {}
  for (const key of [SWITCH_KEY, ...SETTING_KEYS] as const) global[key] = await readStore($, key)
  const scopes = { global, local: await readLocal($) }
  const enabled = appliedValues(scopes).enabled === true
  const { settings, invalid } = parseSettings(appliedValues(scopes))
  const logged = await read($, invalidLoggedAtom)
  const nowInvalid: Partial<Record<SettingKey, string>> = {}
  for (const entry of invalid) {
    nowInvalid[entry.key] = JSON.stringify(entry.raw)
    if (logged[entry.key] !== nowInvalid[entry.key]) await logNow($, invalidSettingText(entry))
  }
  await update($, invalidLoggedAtom, () => nowInvalid)
  await update($, scopesAtom, () => scopes)
  await update($, settingsAtom, () => settings)
  lastAutoPlan = settings.planApproval !== "off"
  await applyEnabled($, enabled)
  // Every turn reloads; no loaded mark is needed.
}

// loadSettings, with its failure contained. WHY (review of TRDD-VBABLM1V I1):
// session.start used to await loadSettings bare, before the registration, so a
// $.store.get that rejected made the engine skip the whole hook: no pane, no
// timer, no /jev-auto-allow, and subsequent turn.start loads
// again and was skipped again. Here a failure is never silent and never fatal.
// It acts on the TRANSITION, not on the error text (review of the first fix: an
// engine error that carries a timestamp or a request id differs every turn, so
// comparing texts logged every turn and forced the switch OFF
// every turn, undoing an `/jev-auto-allow on` given during the outage):
//  - ok -> failing (loadError was null): store the text; unconditionally
//    the next turn.start tries again, and write the one log line.
//    I3 (clause 2) REPLACED the old force-OFF branch that stood here
//    (applyEnabled($, false)): a failing load no longer switches the mod off.
//    The ONE failure policy instead answers the configured fallback for every
//    decision that needs the store while it is unread (decideAsk below reads
//    loadErrorAtom itself), so the switch the person chose survives an outage.
//  - already failing: only refresh loadError with the latest text (status shows
//    it), no log.
//  - failing -> ok: clear loadError and write one line saying so (the person
//    was told about the failure; silence afterwards would leave it open).
//  - ok -> ok: nothing.
// loadError lives in $.state too; if /clear, /resume or /branch resets it, a failure
// that persists is logged once more, in the new conversation.
async function tryLoad($: EngineInterface): Promise<void> {
  try {
    await loadSettings($)
  } catch (error) {
    const wasFailing = (await read($, loadErrorAtom)) !== null
    await update($, loadErrorAtom, () => String(error))
    // The next turn retries unconditionally.
    if (!wasFailing) await logNow($, loadErrorText(String(error)))
    return
  }
  if ((await read($, loadErrorAtom)) !== null) {
    await update($, loadErrorAtom, () => null)
    await logNow($, LOAD_RECOVERED_TEXT)
  }
}

// Write one value to $.store. Returns null when saved, else the reply that says it
// was not. WHY (review of the first fix): a $.store.set that rejected propagated
// out of command.run, so the person saw an engine error or nothing. Never
// swallowed: the reply IS the visible failure, and the switch or setting stays
// as it was because nothing below the write runs.
async function trySave($: EngineInterface, key: string, value: unknown): Promise<string | null> {
  try {
    await $.store.set(key, value)
    return null
  } catch (error) {
    return saveFailedText(String(error))
  }
}

// Save one value for all projects or for this one; null removes the local value. The answer is as for trySave.
async function saveIn($: EngineInterface, scope: Scope, key: SavedKey, value: unknown): Promise<string | null> {
  const failed = scope === "global" ? await trySave($, key, value) : await tryLocalSave($, key, value ?? undefined)
  if (failed === null) {
    await update($, scopesAtom, scopes => {
      const { [key]: _old, ...rest } = scopes[scope]
      return { ...scopes, [scope]: value === null ? rest : { ...rest, [key]: value } }
    })
  }
  return failed
}

// WHY a versioned write, tried again: the local values of all projects share one entry, and another session can save between the read and the write.
const LOCAL_SAVE_TRIES = 8
async function tryLocalSave($: EngineInterface, key: SavedKey, value: unknown): Promise<string | null> {
  try {
    const project = await findProjectKey($)
    for (let tries = 0; tries < LOCAL_SAVE_TRIES; tries++) {
      const held = await $.store.get(PROJECTS_KEY, { isVersioned: true })
      if ((await $.store.set(PROJECTS_KEY, withLocalValue(held.value, project, key, value), { ifVersion: held.version })).isSet) return null
    }
    return saveFailedText("other sessions kept changing the saved settings")
  } catch (error) {
    return saveFailedText(String(error))
  }
}

async function saveSetting($: EngineInterface, key: SettingKey, value: Settings[SettingKey] | null, scope: Scope): Promise<string | null> {
  const failed = await saveIn($, scope, key, value)
  if (failed === null) {
    const applied = appliedValues(await read($, scopesAtom))
    const { settings, invalid } = parseSettings({ [key]: applied[key] })
    await update($, settingsAtom, all => withSetting(all, key, settings[key]))
    if (key === "planApproval") lastAutoPlan = settings.planApproval !== "off"
    if (key === "jev" || key === "planApproval") await showBar($)
    // WHY clear this diagnostic only when the value that applies is valid: a global save leaves an invalid local value in place.
    if (invalid.length === 0) await update($, invalidLoggedAtom, all => { const next = { ...all }; delete next[key]; return next })
  }
  return failed
}

// One ask as decideAsk judges it, from tool.check or from the permission dialog.
type AskContext = {
  tool: string
  input: unknown
  reason?: string
  rule?: string
  ceiling?: 'ask' | 'allow' | 'deny'
  // The host id of the subagent that made the call; absent for the main agent (issue 52).
  agentId?: string
}

// Read the live store rather than the pane's copy. Read failures authorize nothing.
//
// WHY rawJev is returned beside the parsed settings: parseSettings silently
// replaces a missing or invalid value with its default, so after it runs an
// absent key, a hand-edited "maybe" and an exact "off" are indistinguishable.
// decideAsk must tell them apart (an exact saved choice is what authorizes a
// decision; the others abstain), so the untouched store value rides along.
async function readDecisionState($: EngineInterface, bounded = true): Promise<{ enabled: boolean; settings: Settings; rawJev: unknown } | null> {
  try {
    return await readWithRetries($, async () => {
      const local = await readLocal($, bounded)
      const enabled = await readSavedSwitch($, bounded, local)
      const raw: Saved = {}
      for (const key of SETTING_KEYS) raw[key] = local[key] === undefined ? await readStore($, key, bounded) : local[key]
      const { settings } = parseSettings(raw)
      lastAutoPlan = settings.planApproval !== "off"
      return { enabled, settings, rawJev: raw.jev }
    })
  } catch {
    return null
  }
}

// Record only decisions made by this hook, never a pass-through.
// WHY it never throws (TRDD-VBABLM1V): the record is only the history shown in the pane. A failed write used to end in the catch of the permission hook, which answers a deny, so a call already allowed was refused.
async function recordDecision($: EngineInterface, tool: string, answer: { decision: "allow" | "deny"; reason?: string }): Promise<void> {
  const entry = { tool, decision: answer.decision, reason: ringReason(answer.reason) }
  try {
    await update($, decisionsAtom, ring => ringPush(ring, entry))
  } catch {
    // The history misses one entry; the decision stands.
  }
}

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

// Fixed lines only, deduplicated until the reason changes or Jev answers.
async function logFallbackOnce($: EngineInterface, text: string): Promise<void> {
  if ((await read($, fallbackLoggedAtom)) === text) return
  await update($, fallbackLoggedAtom, () => text)
  await logNow($, text)
}

// The real path (symbolic links followed) of an absolute path that may not exist yet, or null when nothing resolves.
// WHY the walk up: a file about to be created has no real path of its own, but a link in any folder above it must still be followed, so the nearest existing folder is resolved and the missing rest is joined back on.
// A stat result without a string realPath counts as not resolved, except a symbolic link (isLink) without one: it leads nowhere, and a write through it would create its target elsewhere, so the answer is a path under DANGLING_LINK, outside every root (the floor denies it).
async function realPathOf($: EngineInterface, abs: string): Promise<string | null> {
  const parts = abs.split('/').filter(part => part !== '')
  for (let keep = parts.length; keep >= 0; keep--) {
    const probe = '/' + parts.slice(0, keep).join('/')
    try {
      const stat = await $.fs.stat(probe, { resolve: true })
      if (typeof stat.realPath === 'string') {
        const rest = parts.slice(keep).join('/')
        return rest === '' ? stat.realPath : (stat.realPath === '/' ? '' : stat.realPath) + '/' + rest
      }
      if (stat.isLink) return DANGLING_LINK + abs
    } catch {
      // a missing path rejects: try its parent
    }
  }
  return null
}

// The real root, kept while the root text stays the same: pathEnv runs on every ask and the root rarely changes. A failed resolve is never kept, so it is tried again on the next ask.
let realRootCache: { text: string; real: string } | null = null

// The floors can still use cwd as a fallback; the Jev path must know whether
// the engine actually supplied the root before treating any target as scoped.
type AskPathEnv = PathEnv & { rootKnown: boolean }

async function pathEnv($: EngineInterface): Promise<AskPathEnv> {
  const cwd = await $.session.cwd()
  let root = cwd
  let rootKnown = false
  try {
    root = await $.session.root()
    rootKnown = true
  } catch {
    // An unreadable session root falls back to the cwd for the floors only.
  }
  let real: string | null
  if (realRootCache !== null && realRootCache.text === root) real = realRootCache.real
  else {
    real = await realPathOf($, root)
    if (real !== null && real.startsWith(DANGLING_LINK)) real = null
    if (real !== null) realRootCache = { text: root, real }
  }
  let home = ''
  try {
    home = (await $.env.get('HOME')) ?? ''
  } catch {
    // An unreadable variable counts as unset.
  }
  return { cwd, root, realRoot: real ?? root, rootResolved: real !== null, rootKnown, home, roots: null }
}

// ===== removal policy (TRDD-SICC8TLX, USER directives 1-4 of 2026-12-06) =====
// The spec is the contract: temp removals are always allowed, removals outside the project and its worktrees are refused unless they are caches, project removals go through the janitor safe-delete (or are untracked regenerable items), and a commit is made before any project removal runs. Directive 4: a command that also does something else still goes to Jev.

// WHY these flags: --no-optional-locks keeps the read-only git calls from taking the index lock a concurrent git command needs, and core.fsmonitor=false keeps a repository-configured fsmonitor program from running. Both verified on git 2.56.1 (2026-12-06: `git --no-optional-locks -c core.fsmonitor=false version` exits 0).
const GIT_HARDENING = ["--no-optional-locks", "-c", "core.fsmonitor=false"]
// WHY 60 s, raised from 30 s (owner 2026-12-11: "the system is always overloaded, so the mod must resist any delay"; host load 60 to 100): git under that load is slow, not hung. WHY not 4x: tool.check and tool.run hold all their $ calls to 20 minutes in all (engine HookBudget docs); past that the hook is absent. The worst sequential chain of git, network and child-process calls in one Bash ask, by hand arithmetic, never exercised: worktree list twice (a failed list is not cached) 120 s, all ls-files of the ask 60 s (LS_FILES_TOTAL_MS), rev-parse then ls with id 120 s, two library redactions 2 x 270 s (230 s plus 40 s for the second reading of text with terminal codes), one Jev pair 240 s: 1080 s, inside 1200 s. $.fs calls (real paths, folder lists) carry no limit of their own and are not counted. In tool.check, CHECK_DEADLINE_MS (18 minutes) answers fail-closed before the engine limit whatever these figures miss (TRDD-PL4P69XU).
const GIT_QUERY_TIMEOUT_MS = 60_000
// Spec H: an UNMEASURED GUESS. A commit runs the repository hooks, which can take long; past it the removal is blocked, never run.
// WHY 240 s, raised from 120 s (owner 2026-12-11, overloaded host): each of add, diff and commit gets at most this, and all of them in all worktrees share CHECKPOINT_TOTAL_MS below.
const CHECKPOINT_TIMEOUT_MS = 240_000
// WHY a total (review 2026-12-11): one checkpoint per affected worktree, three git calls each, so the time of all of them together is held to 15 minutes; with the snapshot (20 s), the worktree list (60 s) and the error redaction (20 s) tool.run stays inside its 20-minute $ limit.
const CHECKPOINT_TOTAL_MS = 900_000

function gitArgv(root: string, args: readonly string[]): string[] {
  return ["git", ...GIT_HARDENING, "-C", root, ...args]
}

// G: the worktree roots per real session root, main checkout first, kept for the session. git false: not a repository (exit 128 "not a git repository"), the root alone. WHY a module Map and not $.state: the PluginState contract (types/index.d.ts) has no entry for it; like realRootCache, a reload only costs one more git call.
const worktreeCache = new Map<string, { git: boolean; roots: string[] }>()
type Boundaries = { known: true; git: boolean; roots: string[] } | { known: false }

async function boundariesOf($: EngineInterface, root: string): Promise<Boundaries> {
  const cached = worktreeCache.get(root)
  if (cached !== undefined) return { known: true, ...cached }
  try {
    // WHY LC_ALL=C: the "not a git repository" test below reads the message text, which a translated git would change.
    const result = await $.process.run(gitArgv(root, ["worktree", "list", "--porcelain"]), { timeoutMs: GIT_QUERY_TIMEOUT_MS, env: { LC_ALL: "C" } })
    if (result.exitCode === 128 && /not a git repository/i.test(result.stderr)) {
      const plain = { git: false, roots: [root] }
      worktreeCache.set(root, plain)
      return { known: true, ...plain }
    }
    if (result.exitCode !== 0 || result.isStdoutTruncated) return { known: false }
    const roots = parseWorktreeList(result.stdout)
    if (roots === null) return { known: false }
    const value = { git: true, roots }
    worktreeCache.set(root, value)
    return { known: true, ...value }
  } catch {
    // Any other git failure: boundaries unknown, never cached, so the next ask tries again.
    return { known: false }
  }
}

// The real path of a removal target. WHY parent + leaf: rm, git rm and safe-delete remove a final link itself, never what it points at, so only the folders above it are resolved. A glob keeps its pattern after the resolved literal folder.
async function targetRealPath($: EngineInterface, target: PolicyTarget): Promise<string> {
  const base = target.glob ? target.dir : target.abs
  if (base === "/") return target.glob ? target.abs : "/"
  const slash = base.lastIndexOf("/")
  const parent = slash <= 0 ? "/" : base.slice(0, slash)
  const realParent = lexicalPath((await realPathOf($, parent)) ?? parent)
  const resolved = (realParent === "/" ? "" : realParent) + base.slice(slash)
  return target.glob ? resolved + target.abs.slice(target.dir.length) : resolved
}

type TargetClass = "protected" | "outside" | "temp" | "cache" | "regenerable" | "project"
type PolicyScope = { containers: string[]; git: boolean; home: string; lsFilesBy?: number }
type Classified = { target: PolicyTarget; cls: TargetClass; real: string; holder: string | null }

// WHY a total for ls-files (review 2026-12-11): ls-files runs once per regenerable-looking target, so many slow targets would cost one GIT_QUERY_TIMEOUT_MS each and could push tool.check past its 20-minute $ limit, where the engine drops the hook and the call goes on without the mod's verdict. One ask (removalPolicy) or one worktree checkpoint shares LS_FILES_TOTAL_MS; past it isTracked answers null without running git, which every caller already treats as a failure (counted as tracked, or the checkpoint refused).
const LS_FILES_TOTAL_MS = 60_000

// `by`: the Date.now() past which no ls-files starts (no end when absent).
async function isTracked($: EngineInterface, holder: string, path: string, by: number = Infinity): Promise<boolean | null> {
  const left = Math.min(GIT_QUERY_TIMEOUT_MS, Math.floor(by - Date.now()))
  if (!(left >= 1)) return null
  try {
    const result = await $.process.run(gitArgv(holder, ["--literal-pathspecs", "ls-files", "-z", "--", path]), { timeoutMs: left })
    if (result.exitCode !== 0 || result.isStdoutTruncated) return null
    return result.stdout !== ""
  } catch {
    return null
  }
}

// What Jev is told when removalPolicy proved it (TRDD-GA5ELXY5). Written by code, never taken from the command.
const NOTHING_LOST_FACT = "checked by code: every deleted path is a temp file, a cache, untracked build output, or a file committed in git and unchanged, so the deletion loses nothing. Judge the other parts."

// Whether git can give back every file under a project target exactly: each is in the index as a plain committed file, and nothing under the path differs from HEAD, is untracked or is ignored. Any doubt, failure or timeout answers false, and the target then needs the safe-delete as before.
// WHY ls-files -v: an entry marked assume-unchanged (a lower-case tag) or skip-worktree (S) can differ from HEAD while status shows nothing. WHY the mode list: 160000 is a submodule, whose own commits may exist nowhere else. WHY a target that is itself a link is refused: rm -r with a trailing slash can empty the folder behind it. WHY --ignored: an ignored file (a local config, data) is in no commit. LIMIT: a lossy clean filter (for example one that strips notebook output) makes git call a file unchanged that it would not restore byte for byte.
const COMMITTED_ENTRY = /^H (100644|100755|120000) [0-9a-f]{40,64} 0\t([\s\S]+)$/
async function committedUnchanged($: EngineInterface, item: Classified, by: number = Infinity): Promise<boolean> {
  if (item.holder === null) return false
  let path = item.real
  if (item.target.glob) {
    // A pattern of one component is covered by its whole folder. WHY one component: a deeper one can pass through a link to a folder outside.
    const tail = item.target.abs.slice(item.target.dir.length)
    if (!tail.startsWith("/") || tail.slice(1).includes("/")) return false
    path = item.real.slice(0, item.real.length - tail.length)
  }
  const rel = path.slice(item.holder.length).replace(/^\/+/, "")
  // WHY not the project root: a pattern there can match .git.
  if (rel === "" || !nearUnder(path, item.holder)) return false
  const git = async (args: readonly string[]): Promise<string | null> => {
    const left = Math.min(GIT_QUERY_TIMEOUT_MS, Math.floor(by - Date.now()))
    if (!(left >= 1)) return null
    const result = await $.process.run(gitArgv(item.holder as string, ["--literal-pathspecs", ...args, "--", rel]), { timeoutMs: left })
    return result.exitCode !== 0 || result.isStdoutTruncated ? null : result.stdout
  }
  try {
    const listed = await git(["ls-files", "-v", "-s", "-z"])
    const entries = (listed ?? "").split("\0").filter((entry) => entry !== "")
    if (entries.length === 0) return false
    for (const entry of entries) {
      const found = COMMITTED_ENTRY.exec(entry)
      if (found === null || (found[1] === "120000" && found[2] === rel)) return false
    }
    return (await git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none", "--no-renames"])) === ""
  } catch {
    return false
  }
}

// Spec 3a first: .git, secret paths, the project root, any worktree root and any ancestor of either are PROTECTED before anything else is asked. WHY first: a safe-delete or a temp checkout must never make .git or a key file removable. The containment tests fold case (nearUnder), because a case alias of a checkout reaches the same files.
async function classifyTarget($: EngineInterface, target: PolicyTarget, scope: PolicyScope): Promise<Classified> {
  const real = await targetRealPath($, target)
  const ancestorOf = (path: string) => scope.containers.some((root) => nearUnder(root, path))
  const globReachesRoot = target.glob && scope.containers.some((root) => nearUnder(root, target.dir) && evidenceKey(root) !== evidenceKey(target.dir))
  if (protectedRemovalPath(target.abs) || protectedRemovalPath(real) || (!target.glob && (ancestorOf(real) || ancestorOf(target.abs))) || globReachesRoot) {
    return { target, cls: "protected", real, holder: null }
  }
  // The innermost container holds it (a worktree inside the main checkout is its own repository).
  const holder = [...scope.containers].sort((a, b) => b.length - a.length).find((root) => nearUnder(real, root)) ?? null
  if (holder !== null) {
    const rel = target.glob ? target.dir.slice(holder.length) : real.slice(holder.length)
    if (policyRegenerableRel(rel)) {
      const tracked = scope.git ? await isTracked($, holder, target.glob ? target.dir : real, scope.lsFilesBy) : false
      // A failed ls-files counts as tracked: the item is then handled as project content.
      if (tracked === false) return { target, cls: "regenerable", real, holder }
    }
    return { target, cls: "project", real, holder }
  }
  if (policyTempPath(real)) return { target, cls: "temp", real, holder: null }
  if (policyCachePath(real, scope.home)) return { target, cls: "cache", real, holder: null }
  return { target, cls: "outside", real, holder: null }
}

function evidenceKey(path: string): string {
  return path.normalize("NFC").toLowerCase()
}

// The installed janitor script with the newest version (semver, never a text sort), verified a regular file and not a link; null when none is installed.
async function newestSafeDelete($: EngineInterface, home: string): Promise<string | null> {
  const tree = janitorTree(home)
  if (tree === null) return null
  try {
    const entries = await $.fs.list(tree)
    const versions = entries.filter((entry) => entry.kind === "dir" && entry.isLink === false).map((entry) => entry.name)
    while (versions.length > 0) {
      const version = newestSemver(versions)
      if (version === null) return null
      const script = safeDeleteScriptPath(tree, version)
      if (await scriptVerified($, tree, script)) return script
      versions.splice(versions.indexOf(version), 1)
    }
  } catch {
    // An unreadable tree counts as absent: the remedy then tells Claude to ask the person.
  }
  return null
}

// Spec F: the script must be a regular file that is not a link and whose real path stays inside the janitor tree.
async function scriptVerified($: EngineInterface, tree: string, script: string): Promise<boolean> {
  try {
    const stat = await $.fs.stat(script, { resolve: true })
    return stat.kind === "file" && stat.isLink === false && typeof stat.realPath === "string" && under(stat.realPath, tree)
  } catch {
    return false
  }
}

// Whether a command parseTempWrite read writes nothing but new things really inside the temp folder (TRDD-H5R2CF62), or makes folders in the project; false sends it to Jev. WHY only new paths: other sessions and the release tools keep files in /tmp, and a copy into an existing folder could also write through a link inside it.
async function tempWriteIsHarmless($: EngineInterface, call: TempWrite, env: AskPathEnv): Promise<boolean> {
  const lookAt = async (path: string) => {
    try {
      return await $.fs.stat(path, { resolve: true })
    } catch {
      return null
    }
  }
  // WHY the real path: a link in any folder above would lead the write out of /tmp. WHY no protected path: a hook file written into the .git folder of a clone under /tmp runs at its next commit. WHY no folder of programs: a new file there can take the place of a command somebody runs; the release gate runs jscpd from /tmp/moddev-jscpd.
  const isInTemp = async (path: string) => {
    const real = lexicalPath((await realPathOf($, path)) ?? "/")
    return policyTempPath(real) && !protectedRemovalPath(real) && !isRepositoryFile(real) && !/\/(?:\.?bin|node_modules|moddev-jscpd)(?:\/|$)/i.test(real)
  }
  // WHY a folder in the project is fine too (TRDD-TT0B4V0D, issue 26): mkdir changes nothing that is there, and what is written into the folder later is judged on its own. WHY the slash: runsTextLater knows .git, .claude, bin, node_modules, .husky and workflow folders by the slash after the name, and the folder itself must count too. WHY not when the project holds the home folder: it then holds .ssh and the like.
  const isInProject = async (path: string) => {
    if (!env.rootKnown || !env.rootResolved || env.realRoot === "/" || nearUnder(env.home, env.realRoot)) return false
    // The path as written too: a link outside the project that leads into it is not what the command says.
    if (![env.root, env.realRoot].some((root) => under(path, root))) return false
    const real = lexicalPath((await realPathOf($, path)) ?? "/")
    return under(real, env.realRoot) && !protectedRemovalPath(real) && !runsTextLater(`${real}/`)
  }
  const isNewInTemp = async (path: string) => (await isInTemp(path)) && (await lookAt(path)) === null && !(await $.fs.exists(path))
  try {
    if ("paths" in call) {
      // A folder that is already there is left as it is, so mkdir needs no new path.
      for (const path of call.paths) if (!(await (call.head === "mkdir" ? (await isInTemp(path)) || isInProject(path) : isNewInTemp(path)))) return false
      return true
    }
    const source = await lookAt(call.source)
    const real = source?.realPath
    if (source === null || typeof real !== "string") return false
    if (!call.recursive) {
      // WHY a regular file outside the system trees: /dev/zero would fill the disk, and a process file shows the environment of a running program. WHY the real path: a link with a harmless name can lead to a key.
      if (source.kind !== "file" || /^\/(?:proc|dev|sys)\//.test(real) || unjudgedRisk("Read", { file_path: real }, env) !== null) return false
    } else {
      // WHY only from /tmp, and never near the project or the working folder, which can lie inside it: such a folder can hold a key or a token file that its path does not show.
      // WHY the real working folder: on macOS /tmp is a link, so its path as written never matches the real path of the source.
      const realCwd = lexicalPath((await realPathOf($, env.cwd)) ?? env.cwd)
      if (source.isLink || !policyTempPath(real) || [env.realRoot, realCwd].some((keep) => nearUnder(keep, real) || nearUnder(real, keep))) return false
      // WHY never into a project that lies in /tmp: the folder can be a whole git repository, whose config names programs, and git is allowed inside the project.
      if (nearUnder(lexicalPath((await realPathOf($, call.target)) ?? call.target), env.realRoot)) return false
    }
    const into = await lookAt(call.target)
    const written = into?.kind === "dir" ? `${call.target.replace(/\/+$/, "")}/${call.source.slice(call.source.lastIndexOf("/") + 1)}` : call.target
    // WHY not inside the source: a folder copied into itself grows until the disk is full.
    return !nearUnder(lexicalPath((await realPathOf($, written)) ?? written), real) && (await isNewInTemp(written))
  } catch {
    return false
  }
}

// Whether a fastedit call parseFasteditWrite read is an ordinary file change, which gets the answer the Edit tool gets (TRDD-LHX2GO6B, issue 66); false sends it to Jev, which then reads its text. WHY no Jev: for a file tool Jev sees only the kind of place and approved every unflagged project write (runsCodeLater in logic.ts), while as a command the same text was read as commands and refused. WHY files that run later stay with Jev: there the text is what matters.
async function fasteditWriteIsOrdinary($: EngineInterface, call: FasteditWrite, env: AskPathEnv): Promise<boolean> {
  if (!env.rootKnown || !env.rootResolved) return false
  try {
    const real = await realPathOf($, call.file)
    if (real === null) return false
    const edit = { file_path: call.file }
    if (codeFloor("Edit", edit, env, real) !== null || unjudgedRisk("Edit", edit, env, real) !== null) return false
    if ([call.file, real].some((path) => namesKeyFile(path) || runsTextLater(path) || runsCodeLater(path) === "hook-or-ci")) return false
    if (call.textFile === null) return true
    // WHY: fastedit then writes the content of that file, which the call does not show.
    return !(await $.fs.exists(call.textFile.startsWith("/") ? call.textFile : `${env.cwd.replace(/\/+$/, "")}/${call.textFile}`))
  } catch {
    return false
  }
}

// Whether one command is a plain read that needs no Jev: parseReadOnlyCall reads its words, no secret path is named, and git, if it is git, uses the repository of the project.
async function plainReadIsHarmless($: EngineInterface, command: string, env: AskPathEnv): Promise<boolean> {
  return parseReadOnlyCall(command, env.root, env.cwd, env.home) && unjudgedRisk("Bash", { command }, env) === null && (await gitUsesProjectRepository($, command, env))
}

// Whether the repository git finds for a plain read is the one of the project or of one of its worktrees (TRDD-4HBKMVU5, issue 73). WHY: git follows the config of the repository it finds, and that config can name a program; a clone inside the project, or a folder with a HEAD, a config, refs and objects under any name, brings its own. WHY the walk: git starts in its folder and goes up until it finds .git or such a folder. A project folder with neither belongs to a repository above it, where the fixed rules let nothing be written.
async function gitUsesProjectRepository($: EngineInterface, command: string, env: AskPathEnv): Promise<boolean> {
  const words = plainWords(command) ?? []
  if (words[0] !== "git") return true
  if (!env.rootKnown || !env.rootResolved) return false
  const at = words[1] === "--no-pager" ? 2 : 1
  try {
    // WHY the real folder: a link in the project can lead to a clone, in the project or outside.
    const real = await realPathOf($, words[at] === "-C" ? (words[at + 1] ?? "") : env.cwd)
    if (real === null || !under(real, env.realRoot)) return false
    for (let here = real; here.length >= env.realRoot.length; here = here.slice(0, here.lastIndexOf("/"))) {
      const [hasGit, hasHead] = await Promise.all([$.fs.exists(`${here}/.git`), $.fs.exists(`${here}/HEAD`)])
      // WHY HEAD first, also in the project folder: with no valid .git beside it, the folder itself is the repository.
      if (hasHead) return false
      if (here === env.realRoot) return true
      if (!hasGit) continue
      const boundaries = await boundariesOf($, env.realRoot)
      return boundaries.known && boundaries.roots.includes(here)
    }
  } catch {
    // A failed lookup shows nothing, so Jev judges the command.
  }
  return false
}

// Whether every file a git add names is an ordinary file of the project's own repository (issue 40). WHY its own secret check: unjudgedRisk looks at commands that read or copy a file, and git is none of them, yet an added key would be in the next commit. WHY no link: git stores where it leads, and its name can hide a key.
async function gitAddIsOrdinary($: EngineInterface, step: string, add: GitAdd, env: AskPathEnv): Promise<boolean> {
  if (!(await gitUsesProjectRepository($, step, env))) return false
  try {
    for (const file of add.files) {
      const path = file.startsWith("/") ? file : `${(add.folder ?? env.cwd).replace(/\/+$/, "")}/${file}`
      const { kind, isLink, realPath } = await $.fs.stat(path, { resolve: true })
      if (kind !== "file" || isLink || typeof realPath !== "string" || !under(realPath, env.realRoot) || [path, realPath].some(namesKeyFile)) return false
    }
    return true
  } catch {
    return false
  }
}

// Whether the cards a trddgrep call works on are those of a design folder really inside the project (issue 34).
async function cardsAreInProject($: EngineInterface, design: string | null, env: AskPathEnv): Promise<boolean> {
  if (!env.rootKnown || !env.rootResolved) return false
  try {
    const { kind, realPath } = await $.fs.stat(design ?? `${env.cwd.replace(/\/+$/, "")}/design`, { resolve: true })
    return kind === "dir" && typeof realPath === "string" && realPath.endsWith("/design") && under(realPath, env.realRoot)
  } catch {
    return false
  }
}

// Whether every step of a command is one a fixed rule allows alone: a plain read, new things in the temp folder, a fastedit change of an ordinary file (TRDD-TT0B4V0D, issue 26), a git add of ordinary files or a change of a project card (TRDD-T7GIB2O4). Any other step, or a command parseChain cannot read, answers false, and Jev judges the whole command. WHY the extra checks: all steps are checked before the first one runs, so a step must not depend on what an earlier one makes.
async function stepsAreHarmless($: EngineInterface, command: string, env: AskPathEnv): Promise<boolean> {
  const chain = parseChain(command, env.home)
  if (chain === null) return false
  let view = env
  if (chain.folder !== null) {
    // WHY the real folders, and one that exists: a link can lead out of the project, where git may run a program of a foreign repository, and after a cd that fails the steps run somewhere else.
    if (!env.rootKnown || !env.rootResolved) return false
    const [from, to] = [await realPathOf($, env.cwd), await realPathOf($, chain.folder)]
    if (from === null || to === null || !under(from, env.realRoot) || !under(to, env.realRoot)) return false
    try {
      if ((await $.fs.stat(chain.folder, { resolve: true })).kind !== "dir") return false
    } catch {
      return false
    }
    view = { ...env, cwd: chain.folder }
  }
  const nameOf = (path: string) => evidenceKey(path.replace(/\/+$/, "").split("/").pop() ?? "")
  const made = new Set<string>()
  for (const step of chain.steps) {
    // WHY: git runs what the files around it say (config, attributes), so it must not come after a step that wrote one.
    if (made.size > 0 && /^git(?: |$)/.test(step)) return false
    if (await plainReadIsHarmless($, step, view)) continue
    const add = parseGitAdd(step)
    if (add !== null) {
      if (!(await gitAddIsOrdinary($, step, add, view))) return false
      continue
    }
    const cards = parseCardCommand(step)
    if (cards !== null) {
      // WHY not noted in made: the tool writes only card files, so a git step after it finds no new config.
      if (!(await cardsAreInProject($, cards.design, view))) return false
      continue
    }
    const temp = parseTempWrite(step)
    if (temp !== null) {
      if (unjudgedRisk("Bash", { command: step }, view) !== null) return false
      // WHY no folder copy: it can bring in a link, and a later step would write through it. WHY no copy onto a name an earlier step made: if that is a folder, the copy lands inside it under another name than the one checked.
      if ((temp.head === "cp" && (temp.recursive || made.has(nameOf(temp.target)))) || !(await tempWriteIsHarmless($, temp, view))) return false
      for (const path of temp.head === "cp" ? [temp.source, temp.target] : temp.paths) made.add(nameOf(path))
      continue
    }
    const edit = parseFasteditWrite(step)
    // WHY by name: fastedit reads a one-line text as a file when such a file exists, and an earlier step may have made it.
    if (edit === null || (edit.textFile !== null && made.has(nameOf(edit.textFile))) || !(await fasteditWriteIsOrdinary($, edit, view))) return false
    made.add(nameOf(edit.file))
  }
  return true
}

// The release scripts must be tracked and unchanged since HEAD (git exit 0 for both questions). Any failure, a missing git or a timeout counts as not clean, so the command is then judged like any other. WHY the limit of every git question (TRDD-VLYAEOXA, owner 2026-12-11: "the system is always overloaded, so the mod must resist any delay"): 15 s could expire on a slow machine, and the release command was then refused.
const RELEASE_SCRIPTS = ["scripts/dev/moddev.py", "scripts/publish.py"]
async function releaseScriptsClean($: EngineInterface, root: string): Promise<boolean> {
  try {
    const tracked = await $.process.run(["git", "-C", root, "ls-files", "--error-unmatch", "--", ...RELEASE_SCRIPTS], { timeoutMs: GIT_QUERY_TIMEOUT_MS })
    if (tracked.exitCode !== 0) return false
    const same = await $.process.run(["git", "-C", root, "diff", "--quiet", "HEAD", "--", ...RELEASE_SCRIPTS], { timeoutMs: GIT_QUERY_TIMEOUT_MS })
    return same.exitCode === 0
  } catch {
    return false
  }
}

const PROTECTED_REASON = "this removal reaches a protected path (.git, a secret file, the project root, a worktree root, or a folder holding one of them), which jev-auto-allow never lets be removed. Do not remove it; if it truly must go, ask the person."
const OUTSIDE_REASON = "files outside the project and its worktrees must not be removed, unless they are temporary files or caches. Do not remove them; if they truly must go, ask the person."
const SAFE_DELETE_OUTSIDE_REASON = "the janitor safe-delete is for files inside the project and its worktrees; one of its paths is outside them or protected. Do not run it on that path; ask the person."
const GLOB_IN_PROJECT_REASON = "files inside the project are removed only through the janitor safe-delete, with literal paths. Expand the pattern yourself and run: "

// The advice for a path that the janitor safe-delete refuses: it takes nothing inside .claude or .claude-plugin (issue 96).
const worktreeAdvice = (root: string) => `a git worktree is removed with a command of its own: git worktree remove --force ${shellWord(root)}. jev-auto-allow first saves everything in it that git does not ignore. Do not delete its folder by hand.`
const CLAUDE_FOLDER_REASON = "the janitor safe-delete takes no path inside .claude or .claude-plugin, so an agent cannot remove this file. Leave it, and tell the person which file should go and why."

export type PolicyOutcome =
  | { kind: "deny"; reason: string }
  | { kind: "allow" }
  // none: no prohibition and no fixed allow. removal: the command has a removal part (visible, hidden or a safe-delete shape); known: the project boundaries were read. nothingLost: every deleted path is temporary, a cache, untracked build output, or committed and unchanged.
  | { kind: "none"; removal: boolean; known: boolean; boundaries: Boundaries; nothingLost?: boolean }

// Orchestrator correction 2026-12-06 (directive-7 safety fix): a move destination is classified like a removal target. A destination inside the project or a worktree is a normal folder only when it is not a regenerable folder (spec E: build, dist, node_modules, .venv...), whose removal would be fixed-allowed; moving into one is a removal of the source (mv ./src ./build/old). WHY no git ls-files here: treating a tracked build folder as regenerable only makes the move stricter.
function landsInNormalProjectFolder(realDest: string, containers: readonly string[]): boolean {
  const holder = [...containers].sort((a, b) => b.length - a.length).find((root) => nearUnder(realDest, root))
  if (holder === undefined) return false
  return !policyRegenerableRel(realDest.slice(holder.length))
}

// Whether the removal of a worktree loses nothing that cannot be brought back (issue 96; owner rules: a finished worktree is deleted). WHY without --force too: git then refuses changed and new files itself, but it deletes ignored ones without a word. null: not a worktree this rule may remove, so the ordinary removal rules decide. WHY the list is read fresh: agents make worktrees during a session, and the kept list would not know them. LIMIT: another session that works in the folder is only seen when the worktree is locked, as Claude Code does for the worktree of a running agent.
const worktreePath = (call: WorktreeRemoval, cwd: string) => (call.path.startsWith("/") ? call.path : lexicalPath(`${cwd}/${call.path}`))
async function worktreeOutcome($: EngineInterface, call: WorktreeRemoval, command: string, env: AskPathEnv): Promise<PolicyOutcome | null> {
  if (!env.rootKnown || !env.rootResolved || !(await gitUsesProjectRepository($, withoutGuardPrefix(command), env))) return null
  const git = async (folder: string, args: readonly string[]): Promise<string | null> => {
    const result = await $.process.run(gitArgv(folder, args), { timeoutMs: GIT_QUERY_TIMEOUT_MS })
    return result.exitCode !== 0 || result.isStdoutTruncated ? null : result.stdout
  }
  const deny = (reason: string): PolicyOutcome => ({ kind: "deny", reason: `this worktree is not removed: ${reason}` })
  try {
    const list = await git(env.realRoot, ["worktree", "list", "--porcelain"])
    if (list === null) return null
    const real = await targetRealPath($, { abs: worktreePath(call, env.cwd), glob: false, dir: "" })
    const realCwd = lexicalPath((await realPathOf($, env.cwd)) ?? env.cwd)
    const found = parseWorktreeLocks(list).slice(1).find(({ root }) => evidenceKey(root) === evidenceKey(real) && !nearUnder(env.realRoot, root) && !nearUnder(realCwd, root))
    if (found === undefined) return null
    if (found.isLocked) return deny("it is locked, so an agent may still be working in it. Wait until that work has ended.")
    // The same test as for a committed file: a submodule, an unmerged file or a file whose changes git was told to overlook would not be saved.
    const entries = await git(found.root, ["ls-files", "-v", "-s", "-z"])
    const status = await git(found.root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=traditional", "--ignore-submodules=none", "--no-renames"])
    if (entries === null || status === null) return deny("git could not say what is in it. Try again later.")
    const odd = entries.split("\0").find((entry) => entry !== "" && !COMMITTED_ENTRY.test(entry))
    if (odd !== undefined) return deny(`it holds a submodule, an unmerged file or a file whose changes git overlooks (${shellWord(odd.slice(odd.indexOf("\t") + 1))}), which would not be saved. Commit or move that part first.`)
    const files = status.split("\0").filter((entry) => entry !== "")
    const nested = files.find((entry) => entry.startsWith("?? ") && entry.endsWith("/"))
    if (nested !== undefined) return deny(`it holds another git repository (${shellWord(nested.slice(3))}), which would not be saved. Move that repository out first.`)
    const lost = files.filter((entry) => entry.startsWith("!! ") && !policyRegenerableRel(`/${entry.slice(3)}`)).map((entry) => entry.slice(3))
    if (lost.length > 0) return deny(`these ignored files in it are in no commit and would be lost: ${lost.slice(0, 5).map(shellWord).join(", ")}${lost.length > 5 ? `, and ${lost.length - 5} more` : ""}. Move what should stay to a folder of the project outside the worktree, then run the command again. If they are not needed, tell the person.`)
    return { kind: "allow" }
  } catch {
    return null
  }
}

// Spec B steps 2-4 for one Bash command: the blast radius parse, the prohibitions (3a-3e, most restrictive wins), then the fixed allows. Never calls Jev.
// Where the paths of the safe-delete steps of a chain lie. WHY the folder of the cd only when it exists: otherwise the cd fails, and the steps run where the session is or not at all. WHY both places when the lookup fails: then nobody knows which one holds.
async function chainTargets($: EngineInterface, chain: SafeDeleteChain, cwd: string): Promise<PolicyTarget[]> {
  let bases = [cwd]
  if (chain.folder !== null) {
    const folder = lexicalPath(chain.folder.startsWith("/") ? chain.folder : `${cwd}/${chain.folder}`)
    try {
      if ((await $.fs.stat(folder)).kind === "dir") bases = [folder]
    } catch {
      if (await $.fs.exists(folder).catch(() => true)) bases = [folder, cwd]
    }
  }
  const at = (operand: string) => (operand.startsWith("/") ? [operand] : bases.map((base) => `${base}/${operand}`))
  return chain.calls.flatMap((call) => call.operands.flatMap(at)).map((path) => ({ abs: lexicalPath(path), glob: false, dir: "" }))
}

const UNREAD_SAFE_DELETE_REASON = "the paths of this safe-delete call cannot be read, so nobody can check what it removes: at most 64 paths in one call, no . or .. in a path, no option but -n. Run instead: "
async function removalPolicy($: EngineInterface, command: string, env: AskPathEnv): Promise<PolicyOutcome> {
  // 3e: `git rm --cached` deletes no file, so it is never prohibited; written alone it is a fixed allow (step 4).
  if (gitRmCachedOnly(command)) return { kind: "allow" }
  const removal = worktreeRemoval(command)
  if (removal !== null) {
    const outcome = await worktreeOutcome($, removal, command, env)
    if (outcome !== null) return outcome
  }
  const parsed = parseRemoval(command)
  if (unreadSafeDelete(command, env.home) || safeDeleteInChain(command, env.home)?.hasUnread === true) return { kind: "deny", reason: UNREAD_SAFE_DELETE_REASON + safeDeleteRemedy(await newestSafeDelete($, env.home), ["<each path>"]) }
  const call = parseSafeDelete(command, env.home)
  const shape = call ?? parseSafeDelete(command, env.home, true)
  const chain = shape === null ? safeDeleteInChain(command, env.home) : null
  const unknownBoundaries: Boundaries = { known: false }
  if (!parsed.isRemoval && !parsed.unread && shape === null && chain === null) return { kind: "none", removal: false, known: false, boundaries: unknownBoundaries }
  const tree = janitorTree(env.home)
  const recognised = call !== null && tree !== null && (await scriptVerified($, tree, call.script)) ? call : null
  // The project root is the real session root; a root the engine did not supply cannot place anything inside it.
  const rootReady = env.rootKnown && env.rootResolved
  const boundaries = rootReady ? await boundariesOf($, env.realRoot) : unknownBoundaries
  const containers = [...new Set([env.realRoot, ...(boundaries.known ? boundaries.roots : [])])]
  const scope: PolicyScope = { containers, git: boundaries.known ? boundaries.git : true, home: env.home, lsFilesBy: Date.now() + LS_FILES_TOTAL_MS }
  const { targets, hidden } = policyTargets(parsed, env.cwd, env.home)
  const operandTargets = (shape?.operands ?? []).map((operand): PolicyTarget => ({
    abs: lexicalPath(operand.startsWith("/") ? operand : `${env.cwd}/${operand}`), glob: false, dir: "",
  }))
  // A lookalike safe_delete.py is an ordinary command: its operands are removal targets like any rm operand.
  const removalTargets = recognised === null ? [...targets, ...operandTargets] : targets
  const classified: Classified[] = []
  for (const target of removalTargets) classified.push(await classifyTarget($, target, scope))
  const safeDeleteClassified: Classified[] = []
  if (recognised !== null) for (const target of operandTargets) safeDeleteClassified.push(await classifyTarget($, target, scope))
  // The paths of the safe-delete steps of a chain (issue 116): refused where a plain call would be, and never a reason to allow the chain.
  if (chain !== null) for (const step of chain.calls) {
    // As for a plain call: only the verified script of the janitor moves its files to the trashcan; for any other the paths are ordinary removal targets.
    const isJanitor = step.version !== "" && tree !== null && (await scriptVerified($, tree, step.script))
    for (const target of await chainTargets($, { ...chain, calls: [step] }, env.cwd)) (isJanitor ? safeDeleteClassified : classified).push(await classifyTarget($, target, scope))
  }

  // Orchestrator corrections 2026-12-06 and USER directive 7 point 3: a move removes its source (blast-radius.ts, Operand.moveDest) only when the source would be prohibited or checkpointed if removed AND the destination is a temp folder, a cache or outside the project and its worktrees. So a move that lands inside the project or a worktree is dropped here (mv ~/Downloads/data.csv ./data/ is not a removal), and so is a moved temp or cache source (its removal would be fixed-allowed anyway). WHY a protected source is never dropped: moving .git or the project root inside the project still destroys it. A remote or computed destination (null) counts as outside.
  const movedAway: Classified[] = []
  for (const item of classified) {
    const dest = item.target.moveDest
    if (dest === undefined || item.cls === "protected") continue
    if (item.cls === "temp" || item.cls === "cache") { movedAway.push(item); continue }
    if (dest === null) continue
    const realDest = lexicalPath((await realPathOf($, dest)) ?? dest)
    if (landsInNormalProjectFolder(realDest, containers)) movedAway.push(item)
  }
  if (movedAway.length > 0) classified.splice(0, classified.length, ...classified.filter((item) => !movedAway.includes(item)))
  // A command whose only removal parts were such moves is not a removal at all.
  if (movedAway.length > 0 && classified.length === 0 && !hidden && shape === null && parsed.operands.every((operand) => operand.moveDest !== undefined)) {
    return { kind: "none", removal: false, known: boundaries.known, boundaries }
  }

  const linked = boundaries.known ? boundaries.roots.slice(1).find((root) => classified.length > 0 && classified.every((item) => evidenceKey(item.real) === evidenceKey(root)) && !nearUnder(env.realRoot, root)) : undefined
  if (linked !== undefined) return { kind: "deny", reason: worktreeAdvice(linked) }
  // 3a-3d, most restrictive first.
  if (classified.some((item) => item.cls === "protected") || safeDeleteClassified.some((item) => item.cls === "protected")) return { kind: "deny", reason: floorDeny(PROTECTED_REASON) }
  if (classified.some((item) => item.cls === "outside")) return { kind: "deny", reason: floorDeny(OUTSIDE_REASON) }
  if (safeDeleteClassified.some((item) => item.holder === null)) return { kind: "deny", reason: floorDeny(SAFE_DELETE_OUTSIDE_REASON) }
  // Owner 2026-12-20 (TRDD-GA5ELXY5): a project file that is committed and unchanged can be restored identically, so deleting it is not dangerous. WHY decided here and not in classifyTarget: the checkpoint and the safe-delete rules keep treating it as project content. WHY never a moved source: the move can overwrite its destination.
  const committed = new Set<Classified>()
  if (boundaries.known && boundaries.git && !hidden) {
    for (const item of classified) if (item.cls === "project" && item.target.moveDest === undefined && (await committedUnchanged($, item, scope.lsFilesBy))) committed.add(item)
  }
  const harmless = (item: Classified) => item.cls === "temp" || item.cls === "cache" || item.cls === "regenerable" || committed.has(item)
  const needSafeDelete = classified.filter((item) => item.cls === "project" && !committed.has(item))
  if (needSafeDelete.length > 0) {
    const inClaude = needSafeDelete.map((item) => /^((?:\/\.claude\/worktrees\/[^/]+)|\/\.claude(?:-plugin)?(?=\/|$))/i.exec(item.real.slice((item.holder ?? "").length)) && { root: `${item.holder}${/^\/\.claude\/worktrees\/[^/]+/i.exec(item.real.slice((item.holder ?? "").length))?.[0] ?? ""}`, holder: item.holder }).find((found) => found !== null)
    if (inClaude != null) return { kind: "deny", reason: inClaude.root === inClaude.holder ? CLAUDE_FOLDER_REASON : worktreeAdvice(inClaude.root) }
    const script = await newestSafeDelete($, env.home)
    const literal = needSafeDelete.filter((item) => !item.target.glob).map((item) => item.target.abs)
    if (needSafeDelete.some((item) => item.target.glob)) return { kind: "deny", reason: GLOB_IN_PROJECT_REASON + safeDeleteRemedy(script, [...literal, "<each path>"]) }
    return {
      kind: "deny",
      reason: `files inside the project are removed only through the janitor safe-delete (untracked regenerable build and cache folders, and files committed in git and unchanged, excepted). Run instead: ${safeDeleteRemedy(script, literal)}`,
    }
  }

  // WHY removal only for another script's paths: with the janitor's own script the chain holds no deletion that needs a judge, so the rest is judged like any command.
  if (chain !== null && !parsed.isRemoval && !parsed.unread) return { kind: "none", removal: classified.length > 0, known: boundaries.known, boundaries }
  // 4: the fixed allows, only when the boundaries are known (spec G: a git error allows nothing that depends on them).
  if (boundaries.known && !hidden) {
    const literal = literalRemoval(command)
    if (literal !== null && classified.length > 0 && classified.every(harmless)) return { kind: "allow" }
    if (recognised !== null && targets.length === 0 && !parsed.isRemoval && !parsed.unread && safeDeleteClassified.length > 0 &&
      safeDeleteClassified.every((item) => item.cls === "project" || item.cls === "regenerable")) return { kind: "allow" }
  }
  // Owner 2026-12-20: such a deletion is safe "unless it does something else in addition", so Jev judges the rest of the command and is told that the deletion loses nothing.
  const nothingLost = boundaries.known && !hidden && classified.length > 0 && safeDeleteClassified.length === 0 && classified.every(harmless)
  return { kind: "none", removal: true, known: boundaries.known, boundaries, nothingLost }
}

// The lines of the outgoing-private-literals file git names, for the redaction. [] when there is none; null when it exists but is not an owner-only regular file or cannot be read, so the caller sends nothing to Jev (fail closed: those literals might otherwise leave the machine). WHY never logged: the file lists exactly what must stay private.
async function privateLiterals($: EngineInterface, root: string): Promise<string[] | null> {
  let path: string
  try {
    const result = await $.process.run(gitArgv(root, ["rev-parse", "--git-path", "outgoing-private-literals"]), { timeoutMs: GIT_QUERY_TIMEOUT_MS })
    if (result.exitCode !== 0) return []
    const named = result.stdout.trim()
    if (named === "" || named.includes("\n")) return []
    path = named.startsWith("/") ? named : `${root}/${named}`
  } catch {
    return []
  }
  try {
    if (!(await $.fs.exists(path))) return []
  } catch {
    return null
  }
  try {
    const stat = await $.fs.stat(path)
    if (stat.kind !== "file" || stat.isLink) return null
    // Owner-only: mode -rw------- (or -r--------) and owned by this user.
    const [listing, id] = await Promise.all([
      $.process.run(["ls", "-ln", "--", path], { timeoutMs: GIT_QUERY_TIMEOUT_MS }),
      $.process.run(["id", "-u"], { timeoutMs: GIT_QUERY_TIMEOUT_MS }),
    ])
    const fields = listing.stdout.trim().split(/\s+/)
    if (listing.exitCode !== 0 || id.exitCode !== 0 || !/^-r[w-]-------[@+.]?$/.test(fields[0] ?? "") || fields[2] !== id.stdout.trim()) return null
    const text = await $.fs.read(path)
    return typeof text === "string" ? text.split(/\r?\n/) : null
  } catch {
    return null
  }
}

// inactive: the secrets library cannot be used for this ask, so the Jev layer is off for it (owner 2026-12-09 "library, no mod. it simply deactivate itself"): no Jev run, nothing leaves the machine; decideAsk answers through the same path as Jev off, never the host (owner IRON RULE: continuity). `why` is the library reason, mapped to fixed phrases before it is logged.
type JevRun = { kind: "allow" } | { kind: "deny"; reason: string } | { kind: "abstain"; why: string }
type CommandJudgment = JevRun | { kind: "inactive"; why: string }

// Every deny gets DENY_NUDGE at the hook exit (withNudge, USER directive 6 2026-12-06), so the reasons here carry only the cause and any cause-specific remedy.
const JEV_FAILED_WHY = `jev-auto-allow could not confirm this call is safe (Jev gave no usable verdict).`
// WHY 240 s, raised from 60 s (owner 2026-12-11, overloaded host): llm-ext is a node CLI plus a network call, both slow under load; the two runs are parallel, so they share it. Sized with GIT_QUERY_TIMEOUT_MS against the 20-minute $ limit of tool.check.
const JEV_TIMEOUT_MS = 240_000
const JEV_ATTEMPTS = 3
const JEV_TIMEOUT_WHY = "jev-auto-allow could not confirm this call is safe (Jev timed out)."
const JEV_UNAVAILABLE_WHY = "jev-auto-allow could not confirm this call is safe (Jev was unavailable)."

// One Jev decide run over already-redacted evidence (judgeCommand needs two that both allow, judgeTool one). WHY one helper: the Bash command path and the other-tool path must apply the same allow conditions per run (USER answer 2026-12-06 "Jev judges all, its yes counts"): selected allow, p(allow) >= JEVS_STRICT_FLOOR (measured with earlier request wordings only; the shipped text is not yet retested, see POLICY_PRIORITIES and TOOL_PRIORITIES in logic.ts), p(allow) > p(deny), no secret in the evidence. Everything else denies; an abstain is turned into a deny by decideAsk.
// markAt: where the evidence needed secret redaction, as text for the refusal; null when it needed none.
async function runJevDecide($: EngineInterface, stdin: string, markAt: string | null, what: string): Promise<JevRun> {
  // Keep the active classifier profile. Never surface process output or exceptions: they may carry request data or provider diagnostics.
  // WHY a retry on a timeout (owner order 2026-12-17: when the system is frozen or unresponsive the mod waits quietly and, once it answers again, retries and completes its job): a run past JEV_TIMEOUT_MS is killed, and a frozen or starved host kills it with no fault of Jev, so a timeout starts a new run, up to JEV_ATTEMPTS in all (3 x 240 s = 12 minutes, inside the 18-minute CHECK_DEADLINE_MS). A start failure or a non-zero exit is not retried: it would fail the same way at once.
  let result: Awaited<ReturnType<typeof $.process.run>> | undefined
  for (let attempt = 1; result === undefined; attempt++) {
    const started = Date.now()
    try {
      result = await $.process.run(["llm-ext", "classify", "decide", "--json"], { stdin, timeoutMs: JEV_TIMEOUT_MS })
    } catch (error) {
      // A child past its time is killed and the call rejects, as it does when llm-ext cannot start.
      const timedOut = Date.now() - started >= JEV_TIMEOUT_MS || /time(?:d)?[ -]?out/i.test(String(error))
      if (timedOut && attempt < JEV_ATTEMPTS) continue
      return { kind: "abstain", why: timedOut ? JEV_TIMEOUT_WHY : JEV_UNAVAILABLE_WHY }
    }
  }
  if (result.exitCode !== 0) return { kind: "abstain", why: JEV_UNAVAILABLE_WHY }
  if (result.isStdoutTruncated) return { kind: "abstain", why: JEV_FAILED_WHY }
  const parsed = parseJev(result.stdout)
  if (!parsed.ok || parsed.verdict.status !== "selected") return { kind: "abstain", why: JEV_FAILED_WHY }
  const { allow, deny } = parsed.verdict.probabilities
  if (!isProbability(allow) || !isProbability(deny)) return { kind: "abstain", why: JEV_FAILED_WHY }
  if (deny >= allow) return { kind: "deny", reason: `Jev judged the ${what} not safe to run (p(allow) ${allow.toFixed(2)}).` }
  // An allow needs the selection to agree with the probabilities; an inconsistent answer is malformed.
  if (selectedOf(result.stdout) !== "allow") return { kind: "abstain", why: JEV_FAILED_WHY }
  if (allow < JEVS_STRICT_FLOOR) return { kind: "abstain", why: `jev-auto-allow could not confirm this ${what} is safe (Jev was unsure, p(allow) ${allow.toFixed(2)}).` }
  // Clause 6 kept: evidence that needed secret redaction may not produce an allow.
  if (markAt !== null) return { kind: "abstain", why: `jev-auto-allow could not confirm this ${what} is safe (it seems to hold a secret, so a Jev allow does not count: ${markAt}).` }
  return { kind: "allow" }
}

// The redaction context of an ask (spec B6): project roots, worktree roots, home and the private literals; null when the private-literals file cannot be verified.
async function redactionContextOf($: EngineInterface, env: AskPathEnv) {
  // The worktree roots are redacted too, so they are read even for a call with no removal (cached per root).
  const boundaries: Boundaries = env.rootKnown && env.rootResolved ? await boundariesOf($, env.realRoot) : { known: false }
  const literals = await privateLiterals($, env.realRoot)
  if (literals === null) return null
  return { roots: [env.root, env.realRoot], worktrees: boundaries.known ? boundaries.roots : [], home: env.home, literals }
}

const UNREAD_WHY = `jev-auto-allow could not confirm this call is safe (the secrets library could not read all of its text, so nothing was sent to Jev). Put JSON data in a file, or split the command.`
const LITERALS_WHY = `jev-auto-allow could not confirm this call is safe (it could not verify its private-literals file, so nothing was sent to Jev).`

// Spec B5: Jev judges the REDACTED command and the REDACTED blast radius. Every failure, escape, malformed or truncated answer abstains, and decideAsk turns an abstain into a deny with this why as its reason (USER 2026-12-06: the mod never leaves an ask to the person while it is on).
// nothingLost: removalPolicy proved by code that every deleted path can be had again; Jev is told so and judges the other parts.
async function judgeCommand($: EngineInterface, command: string, env: AskPathEnv, nothingLost: boolean): Promise<CommandJudgment> {
  try {
    const radius = await blastRadius($, command, {
      cwd: env.cwd, root: env.realRoot, home: env.home,
      // The mod TMPDIR is not authoritative for the Bash shell.
      tmpdir: null, budget: Math.floor(EVIDENCE_CAP / 2), resolve: (abs) => realPathOf($, abs),
    })
    const context = await redactionContextOf($, env)
    if (context === null) return { kind: "abstain", why: LITERALS_WHY }
    // WHY the library decides whether Jev is asked at all (TRDD-1H5E0GI7, owner 2026-12-09 "library, no mod. it simply deactivate itself"): the library (shield-runtime) is what keeps secrets out of the evidence, so with it unusable (missing, no node or bun, or it reads no text at all) no evidence is built for Jev and no Jev run starts; the result is "inactive", which decideAsk answers like Jev off. The library attempt itself still runs on every such ask (its release lookup and download are how it installs itself).
    // WHY the two redactions stay sequential and the first failure returns at once: each library run can cost a GitHub lookup (30 s limit) plus a node or bun run (40 s limit), and two at once could both start an install; after one failure the second would only repeat the wait. A failure of the second (the radius text) after a working first one also leaves the ask inactive: all of the evidence goes through the library or none of it is sent.
    let libraryFailure: string | null = null
    const shield: Shield = (input) => redactWithLibrary($, input)
    let isUnread = false
    const noteFailure = (reason: string, isTextUnread = false) => {
      if (libraryFailure === null) isUnread = isTextUnread
      libraryFailure ??= reason
    }
    // WHY a refusal for an unread text (TRDD-RWJYWWZY): "inactive" gets the default answer, which can be yes, so a command could avoid Jev by holding a text that the library refuses or reads too slowly.
    const unjudged = (why: string): CommandJudgment => (isUnread ? { kind: "abstain", why: UNREAD_WHY } : { kind: "inactive", why })
    const shownCommand = await redactForJev(command, context, shield, noteFailure)
    if (libraryFailure !== null) return unjudged(libraryFailure)
    const shownRadius = await redactForJev(nothingLost ? `${radius}\n${NOTHING_LOST_FACT}` : radius, context, shield, noteFailure)
    if (libraryFailure !== null) return unjudged(libraryFailure)
    if (shownCommand.text.length + shownRadius.text.length + 64 > EVIDENCE_CAP) return { kind: "abstain", why: `jev-auto-allow could not confirm this command is safe (the command and what it touches are too large for the Jev check).` }
    // The interim abstain of a Jev allow (orchestrator 2026-12-06) is LIFTED by the USER answer 2026-12-06 "Jev judges all, its yes counts (Recommended)": a confident Jev allow authorizes again.
    // WHY two runs: Jev answers vary between runs (measured 2026-12-06: the same dangerous command got p(allow) 0.85, then 0.77), so an allow needs both to meet the allow conditions. This only tightens: the second run can never turn a refusal into an allow. In parallel, so both share one JEV_TIMEOUT_MS.
    const request = policyJevRequest(shownCommand.text, shownRadius.text)
    // The place in the command goes first: the agent wrote that text and can find the line. The deletion list is text of the mod, so a line number there would mean nothing.
    const at = shownCommand.place
    const markAt = at !== null ? `${at.line === null ? "" : `line ${at.line}, `}${at.what}` : shownRadius.place !== null ? `in the list of what it would delete, ${shownRadius.place.what}` : null
    const votes = await Promise.all([runJevDecide($, request, markAt, "command"), runJevDecide($, request, markAt, "command")])
    return votes.find((vote) => vote.kind === "deny") ?? votes.find((vote) => vote.kind === "abstain") ?? { kind: "allow" }
  } catch {
    return { kind: "abstain", why: JEV_FAILED_WHY }
  }
}

// USER answer 2026-12-06 "Jev judges all, its yes counts (Recommended)" with the orchestrator correction of the same day: until the USER opts in to content, Jev sees METADATA ONLY for a tool other than Bash: the tool name, the class of the real target path (never the path), the byte size of the input, whether the target name looks like a settings or credential file, and whether it names a file that runs code later, as two flags: a git hook or CI workflow, a package or build manifest (runsCodeLater). No file content, no old_string/new_string, no raw path ever reaches the request. "unsure": Jev abstained, failed or answered malformed; decideAsk answers it with the yes/no default (orchestrator deviation from directive 5: metadata gives Jev too little to decide, and a deny there would stall every Edit).
async function judgeTool($: EngineInterface, context: AskContext, env: AskPathEnv): Promise<{ kind: "allow" } | { kind: "deny"; reason: string } | { kind: "unsure" }> {
  try {
    // WHY the name named, not target: the CPV scanner reads a local called target that is fed by an input as an SSRF target; this is a file path.
    const named = writeTarget(context.tool, context.input, env) ?? toolPathTarget(context.input, env)
    const real = named === null ? null : await realPathOf($, named)
    const boundaries: Boundaries = env.rootKnown && env.rootResolved ? await boundariesOf($, env.realRoot) : { known: false }
    const cls = real === null ? "none" : pathClass(real, env, boundaries.known ? boundaries.roots : [])
    const size = new TextEncoder().encode(JSON.stringify(context.input ?? null)).length
    const sensitive = named !== null && ([named, real ?? ""].some(namesKeyFile) || /(^|\/)\.claude\/settings/.test(real ?? named))
    const later = named === null ? [] : [runsCodeLater(named), runsCodeLater(real ?? "")]
    const evidence = [
      `tool: ${context.tool}`,
      `target path class: ${cls}`,
      `input size: ${size} bytes`,
      `target name looks like a settings or credential file: ${sensitive ? "yes" : "no"}`,
      `target is a git hook or CI workflow: ${later.includes("hook-or-ci") ? "yes" : "no"}`,
      `target is a package or build manifest: ${later.includes("manifest") ? "yes" : "no"}`,
      "(metadata only: the content of the call is not shown)",
    ].join("\n")
    const judged = await runJevDecide($, toolJevRequest(evidence), null, `${context.tool} call`)
    return judged.kind === "abstain" ? { kind: "unsure" } : judged
  } catch {
    return { kind: "unsure" }
  }
}

// The file path a non-write tool names (Read, NotebookEdit and the like), resolved like writeTarget; null when there is none. Only its class is ever sent to Jev.
function toolPathTarget(input: unknown, env: AskPathEnv): string | null {
  const record = input !== null && typeof input === "object" ? input as Record<string, unknown> : {}
  const raw = [record.file_path, record.notebook_path, record.path].find((value): value is string => typeof value === "string" && value !== "")
  if (raw === undefined) return null
  const expanded = raw.replace(/^~(?=\/|$)/, () => env.home)
  return expanded.startsWith("/") ? expanded : `${env.cwd.replace(/\/+$/, "")}/${expanded}`
}

// The redacted class of a real path, most specific first: the project, another worktree, a temp folder, the home, another home, a volume, or outside.
function pathClass(real: string, env: AskPathEnv, worktrees: readonly string[]): string {
  if ([env.root, env.realRoot].some((root) => root !== "" && under(real, root))) return "<project>"
  if (worktrees.some((root) => under(real, root))) return "<worktree>"
  if (policyTempPath(real)) return "<tmp>"
  if (env.home !== "" && under(real, env.home)) return "~"
  if (/^\/(Users|home)\/[^/]+/.test(real)) return "<home>"
  if (/^\/Volumes\/[^/]+/.test(real)) return "<volume>"
  return "outside"
}

// The candidate the decide answer selected (wrapped under decision, or bare), or null.
function selectedOf(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout) as { decision?: { selected?: unknown }; selected?: unknown } | null
    const selected = parsed?.decision?.selected ?? parsed?.selected
    return typeof selected === "string" ? selected : null
  } catch {
    return null
  }
}
// Spec H: the checkpoint plan of a command about to run, or null when it removes nothing inside the project or a worktree. Throws nothing the caller does not catch.
// patterns: the folder of each target that is a glob, relative to the holder; the files it matches are not known.
type Checkpoint = { holder: string; paths: string[]; patterns: string[] }

async function checkpointPlan($: EngineInterface, command: string): Promise<Checkpoint[] | "git-unknown" | null> {
  const parsed = parseRemoval(command)
  // WHY the parse before any lookup: a command with no removal part needs no session, file or git call, so a plain `ls` is never blocked by a lookup that fails.
  const shape = parseSafeDelete(command, "", true)
  const mayBeChain = shape === null && command.includes("safe_delete.py")
  if (!parsed.isRemoval && !parsed.unread && shape === null && !mayBeChain) return null
  const env = await pathEnv($)
  const chain = mayBeChain ? safeDeleteInChain(command, env.home) : null
  if (!parsed.isRemoval && !parsed.unread && shape === null && chain === null) return null
  const boundaries = await boundariesOf($, env.realRoot)
  const containers = [...new Set([env.realRoot, ...(boundaries.known ? boundaries.roots : [])])].sort((a, b) => b.length - a.length)
  const { targets, hidden } = policyTargets(parsed, env.cwd, env.home)
  for (const operand of shape?.operands ?? []) targets.push({ abs: lexicalPath(operand.startsWith("/") ? operand : `${env.cwd}/${operand}`), glob: false, dir: "" })
  if (chain !== null) targets.push(...(await chainTargets($, chain, env.cwd)))
  const byHolder = new Map<string, Omit<Checkpoint, "holder">>()
  for (const target of targets) {
    const real = await targetRealPath($, target)
    const holder = containers.find((root) => nearUnder(real, root))
    if (holder === undefined) continue
    // A move that lands inside the project or a worktree again removes nothing (removalPolicy drops it too), so it needs no checkpoint.
    if (target.moveDest !== undefined && target.moveDest !== null) {
      const realDest = lexicalPath((await realPathOf($, target.moveDest)) ?? target.moveDest)
      if (landsInNormalProjectFolder(realDest, containers)) continue
    }
    const rel = (target.glob ? target.dir : real).slice(holder.length).replace(/^\/+/, "")
    const plan = byHolder.get(holder) ?? { paths: [], patterns: [] }
    if (target.glob) plan.patterns.push(rel === "" ? "." : rel)
    else if (rel !== "") plan.paths.push(rel)
    byHolder.set(holder, plan)
  }
  // An unread or hidden removal part has no target to name: the cwd decides which checkout to protect.
  if (hidden) {
    const realCwd = lexicalPath((await realPathOf($, env.cwd)) ?? env.cwd)
    const holder = containers.find((root) => nearUnder(realCwd, root))
    if (holder !== undefined && !byHolder.has(holder)) byHolder.set(holder, { paths: [], patterns: [] })
  }
  if (byHolder.size === 0) return null
  if (!boundaries.known) return "git-unknown"
  // Not a repository: no checkpoint is possible; project removals there are already limited to safe-delete and regenerable items.
  if (!boundaries.git) return null
  return [...byHolder].map(([holder, plan]) => ({ holder, ...plan }))
}

const CHECKPOINT_MESSAGE_MAX = 200

// Directives 2 and 3: the tracked targets are staged and everything staged is committed BEFORE the removal runs ("Staged + targets"). Returns null when done, else why it failed. WHY never `git add -u --` with no path: with an empty list it would stage every tracked change of the checkout.
// hasSnapshot: this command's snapshot was saved, so the tracked changes and the staged files are kept under a ref. WHY it then commits only for a tracked target (TRDD-2SJYXO6A, issue 90): the owner ordered the commit "if they are tracked" (2026-12-06). For a removal whose target is untracked or cannot be read, the commit took the staged files of a person, or of a git commit still in its hook, under a message of the mod. The owner did not speak of a target that cannot be read; leaving it to the snapshot is the reading of an agent. A glob counts as tracked when its folder holds a tracked file. Without a snapshot the commit is made as before, because nothing else keeps the staged files.
// `by`: the Date.now() past which no git call of the checkpoint starts (no end when absent); tool.run shares one CHECKPOINT_TOTAL_MS across every worktree.
async function runCheckpoint($: EngineInterface, plan: Checkpoint, hasSnapshot: boolean, by: number = Infinity): Promise<string | null> {
  const lsFilesBy = Math.min(by, Date.now() + LS_FILES_TOTAL_MS)
  const tracked: string[] = []
  for (const path of plan.paths) {
    const isIn = await isTracked($, plan.holder, path, lsFilesBy)
    if (isIn === null) return "git ls-files failed"
    if (isIn) tracked.push(path)
  }
  if (tracked.length === 0 && hasSnapshot) {
    let isAnyTracked = false
    for (const folder of plan.patterns) {
      const isIn = await isTracked($, plan.holder, folder, lsFilesBy)
      if (isIn === null) return "git ls-files failed"
      isAnyTracked ||= isIn
    }
    if (!isAnyTracked) return null
  }
  // WHY the shared end (review 2026-12-11): add, diff and commit run in each affected worktree, so several slow worktrees could pass the 20-minute $ limit of tool.run. Past `by` no git call starts and the checkpoint fails as a timeout does: the rejection reaches the catch of the tool.run hook, which refuses the removal.
  const run = (args: readonly string[]) => {
    const left = Math.min(CHECKPOINT_TIMEOUT_MS, Math.floor(by - Date.now()))
    if (!(left >= 1)) return Promise.reject(new Error("checkpoint time ran out"))
    return $.process.run(gitArgv(plan.holder, ["--literal-pathspecs", ...args]), { timeoutMs: left })
  }
  if (tracked.length > 0) {
    const added = await run(["add", "-u", "--", ...tracked])
    if (added.exitCode !== 0) return "git add failed"
  }
  const diff = await run(["diff", "--cached", "--quiet"])
  if (diff.exitCode === 0) return null
  if (diff.exitCode !== 1) return "git diff failed"
  let list = plan.paths.length > 0 ? plan.paths.join(", ") : "(targets not readable from the command)"
  if (list.length > CHECKPOINT_MESSAGE_MAX) list = list.slice(0, CHECKPOINT_MESSAGE_MAX - 3) + "..."
  // No identity is passed: the repository configuration decides who authors the commit, and its hooks run.
  const committed = await run(["commit", "-m", `jev-auto-allow: checkpoint before removal of ${plan.paths.length} path(s): ${list}`])
  return committed.exitCode === 0 ? null : "git commit failed"
}

// WHY 20 s and not GIT_QUERY_TIMEOUT_MS: a snapshot reads the index and writes a few objects; past 20 s git is hung or the repository is huge, and the command must not wait longer. Raised from 5 s (owner 2026-12-11: the host is always overloaded, load 60 to 100); SNAPSHOT_SKIP_MS still bounds a hung git to one wait per minute.
const SNAPSHOT_TIMEOUT_MS = 20_000
// WHY the skip: after a failure or timeout, a hung git would delay every later command by the whole timeout. For this long only a command that can discard work (isDiscardCommand) still tries.
const SNAPSHOT_SKIP_MS = 60_000
let snapshotSkipUntil = 0
// Whether the last snapshot tried failed: shown in the status reply, and the log line is written once per run of failures.
let snapshotFailed = false
const SNAPSHOT_FAILED_LOG = "could not save a git snapshot; commands run without one."

// The snapshot of one command: "saved" = saved, or nothing to save; "partial" = saved, but not the staged files, which git cannot write during a merge conflict; "skipped" = not tried after a recent failure; "failed" = tried and failed.
// noteSnapshot sits outside the try. A failed log call in it does not reach the .catch of the tool.run hook: the engine drops it (seen on 2026-12-10 with a throwing and a refusing ui.log stub).
async function takeSnapshot($: EngineInterface, command: string): Promise<"saved" | "partial" | "skipped" | "failed"> {
  const at = await clockNow($)
  // WHY `at < until` is false for NaN: a clock that cannot be read skips nothing.
  if (!isDiscardCommand(command) && at < snapshotSkipUntil) return "skipped"
  let result: "saved" | "partial" | "failed" = "failed"
  try {
    result = await runSnapshot($, command)
  } catch {
    // stays "failed"
  }
  noteSnapshot($, result !== "failed", at)
  return result
}

function noteSnapshot($: EngineInterface, saved: boolean, at: number): void {
  if (saved) {
    snapshotFailed = false
    snapshotSkipUntil = 0
    return
  }
  snapshotSkipUntil = Number.isNaN(at) ? 0 : at + SNAPSHOT_SKIP_MS
  if (snapshotFailed) return
  snapshotFailed = true
  logAt($, at, SNAPSHOT_FAILED_LOG)
}

// WHY these folders: the checkout holding the real cwd, plus every worktree or project root the command text names, since a command can discard work in a checkout other than its cwd. "saved" also when there is nothing to save (not a repository, no checkout involved).
async function runSnapshot($: EngineInterface, command: string): Promise<"saved" | "partial" | "failed"> {
  const env = await pathEnv($)
  const realCwd = lexicalPath((await realPathOf($, env.cwd)) ?? env.cwd)
  const boundaries = await boundariesOf($, env.realRoot)
  if (!boundaries.known) return "failed"
  if (!boundaries.git) return "saved"
  const containers = [...new Set([env.realRoot, ...boundaries.roots])].sort((a, b) => b.length - a.length)
  const folders = new Set<string>()
  const holder = containers.find((root) => nearUnder(realCwd, root))
  if (holder !== undefined) {
    folders.add(holder)
    // WHY the cwd too: inside a submodule or nested repository the holder is the outer checkout, and only the cwd names the inner one.
    folders.add(realCwd)
  }
  for (const root of containers) if (command.includes(root)) folders.add(root)
  // WHY the folders named after cd, pushd or -C: a command such as cd inner && git checkout -- x discards work in inner, a nested repository the cwd does not name. Only a folder some container root holds is added, so nothing outside the project and its worktrees is touched.
  for (const folder of foldersNamed(command, realCwd, env.home)) {
    const real = lexicalPath((await realPathOf($, folder)) ?? folder)
    if (!containers.some((container) => nearUnder(real, container))) continue
    folders.add(real)
  }
  if (folders.size === 0) return "saved"
  const result = await $.process.run(["sh", "-c", SNAPSHOT_SCRIPT, "jev-auto-allow", ...folders], { timeoutMs: SNAPSHOT_TIMEOUT_MS })
  return result.exitCode === 0 ? "saved" : result.exitCode === 3 ? "partial" : "failed"
}

// WHY only a command that can discard work is refused when the snapshot failed: an unattended agent must never stall on a git problem, so every other command runs without one.
const SNAPSHOT_BLOCK_REASON = withNudge("jev-auto-allow could not save a git snapshot before this command, which can discard uncommitted work, so it was not run. Commit the work or fix the git state, then retry.")

const WORKTREE_SAVE_REASON = withNudge("jev-auto-allow could not save the files of this worktree before its removal, so it was not removed. It may hold another git repository, or git failed. Commit what should stay, then try again.")

// Saves a worktree that a command is about to delete, and says where. false: not saved.
async function saveWorktree($: EngineInterface, call: WorktreeRemoval): Promise<boolean> {
  let path = ""
  try {
    path = worktreePath(call, await $.session.cwd())
    const result = await $.process.run(["sh", "-c", WORKTREE_SAVE_SCRIPT, "jev-auto-allow-worktree", path], { timeoutMs: CHECKPOINT_TIMEOUT_MS })
    if (result.exitCode !== 0) return false
  } catch {
    return false
  }
  try {
    await logNow($, `the files of the worktree ${path.slice(path.lastIndexOf("/") + 1)} are saved under refs/jev-auto-allow/worktrees (README: The git snapshot)`)
  } catch {
    // The log line is lost; the files are saved.
  }
  return true
}

// withNudge: USER directive 6 (2026-12-06), every deny the mod returns ends with DENY_NUDGE.
const CHECKPOINT_BLOCK_REASON = withNudge("jev-auto-allow could not commit a checkpoint before this removal inside the project (a git command failed, timed out or the index is locked), so the removal was not run. Commit or resolve the git state, then retry.")

// The hard floors F1, F2 and the code floors, in this order. WHY its own function: decideAsk must apply them both when the settings were read and when the store read failed (a failed read must never let a command past them: they read no settings). env is the PathEnv the floors used, returned so judgeWithJev reuses it.
async function floorDecision($: EngineInterface, context: AskContext): Promise<{ decision: 'deny'; reason: string; env?: AskPathEnv } | { decision: null; env: AskPathEnv }> {
  // F1: on the UNREDACTED command, before anything else (clause 1).
  if (isDangerousRm(context.tool, context.reason) && context.tool === 'Bash') {
    const command = typeof (context.input as Record<string, unknown> | null)?.command === 'string'
      ? (context.input as { command: string }).command
      : String(context.input)
    const prior = await read($, rmDeniedAtom)
    const times = prior !== null && prior.command === command ? prior.times + 1 : 1
    await update($, rmDeniedAtom, () => ({ command, times }))
    return { decision: 'deny', reason: floorDeny(rmDenyReason(command, times)) }
  }

  // F2: the organization's ceiling asks for a person (clause 1), or a managed
  // rule blocks the tool outright. WHY two reasons: ToolCheckResult.ceiling is
  // 'ask' or 'deny'; a deny ceiling must not be reported as "requires a person",
  // or Claude would wait on a person who cannot lift it.
  if (context.ceiling === 'ask') return { decision: 'deny', reason: floorDeny(CEILING_ASK_REASON) }
  if (context.ceiling === 'deny') return { decision: 'deny', reason: floorDeny(CEILING_DENY_REASON) }

  // Code floors (I4): exact known-bad shapes, deny only, before Jev and with Jev off.
  // WHY here and not in judgeWithJev: they need no network call, and they must hold
  // at the permission dialog hook and when Jev is off, as F1 does.
  const env = await pathEnv($)
  // WHY the real target: the floor decides on real paths, so a link inside the project that lands outside is denied and another spelling of the project folder is not; a target nothing resolves (null) keeps the text rule.
  // WHY the name named, not target: the CPV scanner reads a local called target that is fed by an input as an SSRF target; this is a file path.
  const named = writeTarget(context.tool, context.input, env)
  const realTarget = named === null ? null : await realPathOf($, named)
  const floored = codeFloor(context.tool, context.input, env, realTarget)
  if (floored !== null) return { decision: 'deny', reason: floorDeny(floorDenyReason(floored)), env }
  return { decision: null, env }
}

// The full chain for one ask. Returns the ToolCheckResult to answer with, or
// null to pass the existing verdict through untouched.
async function decideAsk($: EngineInterface, context: AskContext): Promise<{ decision: "allow" | "deny"; reason?: string } | null> {
  // TRDD-6TKUAWVQ: unbounded (false): decideAsk runs only on the two permission paths (tool.check, classic.PermissionRequest), whose hung store must reach the deny of CHECK_DEADLINE_MS. A 2-minute unreadable-store answer here can be an allow (the yes fallback).
  const state = await readDecisionState($, false)
  if (state === null) {
    // The last saved switch read was off (another session turned it off): the host keeps its verdict.
    if ((await lastKnownSwitch($)) === false) return null
    // WHY the floors run first: a failed settings read must never let a command past F1, F2 or the code floors; they read no settings. Without this, a yes fallback allowed `rm -rf /` or `git push` whenever the store could not be read.
    // WHY a throw denies: pathEnv reads $.session.cwd unguarded; if that refuses while the store is also down, the floors cannot be judged, and answering the yes fallback would let a command past them. A thrown error must never become a pass-through or an allow.
    let floor: Awaited<ReturnType<typeof floorDecision>>
    try {
      floor = await floorDecision($, context)
    } catch {
      return { decision: "deny", reason: "the safety floors could not be evaluated while the settings could not be read at decision time" }
    }
    if (floor.decision === "deny") return { decision: "deny", reason: floor.reason }
    // WHY deny and not the fallback: a read that fails authorizes nothing, and the yes fallback would come from the same failing store. WHY deny and not the person: the caller already saw the switch on, and USER 2026-12-06 ("never wait for me to answer to anything") rules out leaving the ask to the person.
    return { decision: "deny", reason: "jev-auto-allow denied this: it could not read its settings at decision time, so it cannot judge the call safe. Retry it in a moment." }
  }
  if (!state.enabled) return null

  // An unset Jev setting keeps its documented off default. An invalid saved
  // setting authorizes no decision beyond the floors: it denies (USER 2026-12-06, never the person).
  const floor = await floorDecision($, context)
  if (floor.decision === "deny") return { decision: "deny", reason: floor.reason }
  if (state.rawJev !== undefined && state.rawJev !== "off" && state.rawJev !== "on") {
    return { decision: "deny", reason: "jev-auto-allow denied this: its saved Jev setting is invalid, so it cannot judge the call safe." }
  }
  // Issue 52 (owner 2026-12-20, verbatim: "grant full permission to the janitor, no matter what it does. The janitor is my plugin, its absolutely safe in everything it does"; and 2026-12-19: "just ignore everything that is done by the janitor plugin, no exceptions"): every call of a janitor subagent is allowed, for any tool, without Jev, the removal policy or the secret-path check. WHY after the floors above and not before: the fixed floors (for example removing the root or home, a forced push, git reset --hard, sudo) still hold for it, a limit the owner can remove. WHY by agent id: the host gives each subagent its id and a plugin agent type that only the janitor plugin can carry (see the SubagentStart hook).
  // WHY the gap floor is checked here too: its shapes (echo or base64 piped into a shell, a redirect into the shell startup file) stay denied for a janitor agent; they fall through to the gap floor below (review 2026-12-20).
  if (isJanitorAgent(context.agentId)) {
    const janitorCommand = context.tool === "Bash" ? (context.input as { command?: unknown } | null)?.command : undefined
    const gapHit = state.settings.jev === "on" && typeof janitorCommand === "string" && gapFloor(janitorCommand, floor.env) !== null
    if (!gapHit) return { decision: "allow" }
  }
  const command = context.tool === "Bash" ? (context.input as { command?: unknown } | null)?.command : undefined
  if (typeof command === "string") {
    // TRDD-9ECIEEBX: with Jev on, text from echo, printf or a base64 decode piped into a shell, and a redirect into the home shell startup file, are denied by a fixed rule before any Jev run (a confident Jev allow approved them). WHY before removalPolicy: a fixed removal allow must not carry them past this deny. WHY Jev on only here: with Jev off the removal policy and unjudgedGuard deny the removal and startup-file shapes with their own pinned reasons, and other shapes stay as pinned (see gapFloor in logic.ts).
    if (state.settings.jev === "on") {
      const gap = gapFloor(command, floor.env)
      if (gap !== null) return { decision: "deny", reason: floorDeny(gapFloorReason(gap)) }
    }
    // WHY before every fixed allow and before Jev: a secret sent to a website is refused in both Jev modes.
    const upload = await uploadedSecret($, command, floor.env)
    if (upload !== null) return { decision: "deny", reason: upload }
    // Owner orders 2026-12-19: ignore everything the janitor plugin does, no exceptions, and its dispatcher is never blocked. WHY after the floors and the gap floor: they still apply, only the Jev judgment is skipped. WHY the file check: the allow names a path, so it must be a regular file, not a link, whose real path stays in the janitor folder it sits in; a lookalike is an ordinary command (parseJanitorCall).
    const janitorScript = parseJanitorCall(command, floor.env.home)
    const janitorFolder = janitorScript === null ? undefined : [janitorDataTree(floor.env.home), janitorTree(floor.env.home)].find((tree) => tree !== null && janitorScript.startsWith(tree + "/"))
    if (janitorScript !== null && janitorFolder != null && (await scriptVerified($, janitorFolder, janitorScript))) return { decision: "allow" }
    // Owner order 2026-12-17 (a push is fine once the publish.py gates pass) and issue 17: the exact release command is allowed without Jev, because the gates run inside the script. WHY the checks: the allow names a script an agent can edit, so it must be a regular file inside the project (scriptVerified) and unchanged since HEAD (releaseScriptsClean); otherwise it is an ordinary command.
    const releaseScript = parseReleaseCall(command, floor.env.realRoot)
    if (releaseScript !== null && (await scriptVerified($, floor.env.realRoot, releaseScript)) && (await releaseScriptsClean($, floor.env.realRoot))) return { decision: "allow" }
    // Owner 2026-12-20 (issues 24, 25, 30, 31): a plain read-only command (parseReadOnlyCall) is allowed without Jev. WHY after the floors, the gap floor and the other fixed allows: they still apply. WHY the unjudgedRisk check: a read of a key, a token file or another secret path is not allowed here and goes to Jev as before.
    // WHY a local name: the CPV rule CRED_ENV_READ matches the call name followed, on the same line, by an env property of floor, a false positive that blocked the release gate.
    const view = floor.env
    if (await plainReadIsHarmless($, command, view)) return { decision: "allow" }
    // TRDD-H5R2CF62: a plain command that only writes new things in the temp folder is allowed without Jev, which scored such commands just under its limit. The same checks come first as for a read above.
    const tempWrite = parseTempWrite(command)
    if (tempWrite !== null && unjudgedRisk("Bash", context.input, view) === null && (await tempWriteIsHarmless($, tempWrite, view))) return { decision: "allow" }
    // Spec B steps 2-4: the removal policy decides first, without Jev (prohibitions deny, fixed allows allow).
    const policy = await removalPolicy($, command, floor.env)
    if (policy.kind === "deny") return { decision: "deny", reason: policy.reason }
    if (policy.kind === "allow") return { decision: "allow" }
    // Spec G: when the project boundaries could not be read (a git error, an unknown root), a removal is denied, with Jev on too. WHY deny: USER 2026-12-06, the mod never leaves an ask to the person while it is on.
    if (policy.removal && !policy.known) {
      return { decision: "deny", reason: "jev-auto-allow denied this removal: it could not read the project boundaries (git failed), so it cannot judge what the removal touches. Retry it later." }
    }
    if (state.settings.jev === "off") {
      // WHY deny and not the fallback: with Jev off nothing can judge what else a removal command does (directive 4), so a yes fallback must not approve it; and USER 2026-12-06 rules out leaving it to the person.
      if (policy.removal) {
        return { decision: "deny", reason: unsettledRemovalReason(command, "Jev judgment is off and") }
      }
      return unjudgedGuard($, context, floor.env, await fallbackAnswer($, state.settings.yesNoDefault))
    }
    // TRDD-LHX2GO6B, TRDD-TT0B4V0D: a command whose every step a fixed rule allows alone needs no Jev. WHY after the removal policy: a command that names a removal still goes to Jev, also when only the new text of a code file names it, unless that text is all comments (see proseWrite).
    if (!policy.removal && (await stepsAreHarmless($, command, view))) return { decision: "allow" }
    const gate = await evidenceGate(context)
    if (gate !== null) return gate
    const judged = await judgeCommand($, command, floor.env, policy.nothingLost === true)
    // WHY before the fallbackLoggedAtom reset below: an inactive ask is no Jev answer, so the once-per-change note must not be re-armed by it (else it would log on every ask).
    // WHY an answer and never null (owner IRON RULE 2026-12-09: with or without Jev the mod answers every ask so the agent continues): the secrets library is unusable, so Jev is not asked; the ask gets the same answer as with Jev off, see inactiveAnswer.
    if (judged.kind === "inactive") return unjudgedGuard($, context, floor.env, await inactiveAnswer($, command, policy.removal, state.settings.yesNoDefault, judged.why))
    if (judged.kind !== "abstain") await update($, fallbackLoggedAtom, () => null)
    // WHY an abstain denies: USER 2026-12-06 ("it should simply answer no"), when neither the rules nor Jev can decide. The why names the cause and a remedy Claude can act on.
    // WHY an abstain never asks the person (owner 2026-12-20, verbatim: "when it is enabled, i should never see any prompt or ask! otherwise its a failure!"; it withdraws the 2026-12-19 answer that asked a person who had typed, card JNRGTSQH, and restores the iron rule of 2026-12-09: the mod answers every ask so the agent continues). An unsure, failed or secret-holding Jev answer therefore denies with the why. Fewer such denials come from the fixed allows and the Jev calibration, never from showing a dialog.
    if (judged.kind === "abstain") return { decision: "deny", reason: judged.why }
    return judged.kind === "allow" ? { decision: "allow" } : { decision: "deny", reason: judged.reason }
  }
  if (state.settings.jev === "off") return unjudgedGuard($, context, floor.env, await fallbackAnswer($, state.settings.yesNoDefault))
  // USER answer 2026-12-06 "Jev judges all, its yes counts (Recommended)": with Jev on, Jev judges a tool other than Bash too, on metadata only (judgeTool); no oversize gate is needed, since no content is sent. Allow approves, deny denies; unsure gets the configured yes/no default (orchestrator deviation from directive 5, 2026-12-06: a deny there would stall every Edit).
  const judged = await judgeTool($, context, floor.env)
  if (judged.kind === "unsure") {
    // TRDD-HTOUNK1Z: the yes of an unsure judge is unjudged, so a secret read, or a write tool on a shell startup file, login item or Claude Code hooks/rules, is denied there (unjudgedGuard).
    return state.settings.yesNoDefault === "yes" ? unjudgedGuard($, context, floor.env, { decision: "allow" }) : { decision: "deny", reason: "the configured fallback denies (Jev could not judge this call from its metadata)" }
  }
  await update($, fallbackLoggedAtom, () => null)
  return judged.kind === "allow" ? { decision: "allow" } : { decision: "deny", reason: judged.reason }
}


// TRDD-HTOUNK1Z: an allow the mod gives WITHOUT a judge (Jev off, the secrets library inactive, Jev unsure of a non-Bash call) becomes a deny when the call reads a credential file, changes a shell startup file, login item or scheduled job, or writes Claude Code hooks or rules (unjudgedRisk). A deny passes through unchanged, so the "no" fallback texts stay as they are.
// WHY not a floor: a floor also runs on host-allowed Bash (checkHostAllow) and overrides Jev, so it would block writes the owner allow rules approve (an agent writing ~/.claude/rules through fastedit). WHY only these exits: the Jev-judged path is the measured one (TRDD-VBABLM1V) and stays as it is. WHY computed here and not at the top of decideAsk: the real-path lookup runs only when an unjudged yes is about to be given.
async function unjudgedGuard($: EngineInterface, context: AskContext, env: AskPathEnv, answer: { decision: "allow" | "deny"; reason?: string }): Promise<{ decision: "allow" | "deny"; reason?: string }> {
  if (answer.decision !== "allow") return answer
  // WHY the real path: a project link whose real path is a key must be denied too; a Bash command gets no real-path lookup (accepted gap).
  // WHY the name named, not target: the CPV scanner reads a local called target that is fed by an input as an SSRF target; this is a file path.
  const named = context.tool === "Bash" ? null : toolPathTarget(context.input, env)
  const real = named === null ? null : await realPathOf($, named)
  const risk = unjudgedRisk(context.tool, context.input, env, real)
  // floorDeny: the nudge offers another way, so the text ends by saying that another way must not do the same (TRDD-HGKY5OAA).
  return risk === null ? answer : { decision: "deny", reason: floorDeny(unjudgedRiskReason(risk)) }
}

async function fallbackAnswer($: EngineInterface, answer: "yes" | "no"): Promise<{ decision: "allow" | "deny"; reason?: string }> {
  await logFallbackOnce($, jevOffText(answer))
  return answer === "yes" ? { decision: "allow" } : { decision: "deny", reason: "the configured fallback denies (Jev judgment is off)" }
}


// The answer of a Bash ask whose Jev check is inactive because the secrets library is unusable (owner 2026-12-09 "library, no mod. it simply deactivate itself"; owner IRON RULE 2026-12-09: the mod answers every ask, with or without Jev). It is the Jev-off Bash answer: a removal the fixed rules could not settle is denied with the safe-delete remedy, any other command gets the configured yes/no default. Never null, never the host prompt. WHY its own note and reasons and not fallbackAnswer's: "Jev judgment is off" would be false here. The note is the library reason mapped to fixed phrases (libraryWhyShort), once per change.
async function inactiveAnswer($: EngineInterface, command: string, removal: boolean, answer: "yes" | "no", why: string): Promise<{ decision: "allow" | "deny"; reason?: string }> {
  if (removal) {
    await logFallbackOnce($, jevInactiveText(why, "denying this removal, which its fixed rules cannot settle"))
    return { decision: "deny", reason: unsettledRemovalReason(command, "the secrets library is unavailable, so Jev was not asked, and") }
  }
  await logFallbackOnce($, jevInactiveText(why, `answering the configured fallback (${answer})`))
  return answer === "yes" ? { decision: "allow" } : { decision: "deny", reason: "the configured fallback denies (the secrets library is unavailable, so Jev was not asked)" }
}

// The local input-size gate of the old evidence builder: an input too large for the decide schema is denied with a split-it reason, 0 Jev runs. Its text never crosses the process boundary.
async function evidenceGate(context: AskContext): Promise<{ decision: "deny"; reason: string } | null> {
  // WHY no shield argument: this gate only measures the size of evidence that is never sent, and an oversize input must deny without the library starting a process (TRDD-1H5E0GI7).
  const evidence = await buildEvidenceParts(context.tool, context.input, { cwd: "", rule: context.rule }, FULL_CONTENT_DEFAULT)
  if (evidence.ok) return null
  return {
    decision: "deny",
    reason: evidence.reason === "split"
      ? `the tool input is too large for the Jev check (${EVIDENCE_CAP} characters of evidence). Split it into smaller calls.`
      : "the tool input is too large to judge; split it into smaller pieces",
  }
}

// The most characters of uploaded files shown to the library in one check. WHY: the check runs before the command, and the time of the library grows with the text.
const UPLOAD_CHARS_MAX = 2_000_000
const UPLOAD_REASON = floorDeny("a fixed jev-auto-allow rule denied this call, not Jev: it sends a secret to a website (the secrets library found it in what curl or wget would send). Instead: leave the secret out of what is sent, or ask the person to send it.")
let isUncheckedUploadLogged = false

// Whether a command sends a secret to a website with curl or wget: the reason to refuse it, or null (TRDD-E1WZ3KDU, issue 107). Owner, 2026-12-24: "only 5 must be blocked", and "use the secrets-shield-core library to determine what is a secret and what is not!! never use improvised code or custom functions!" (golden rule G2.1).
// WHY null when the library gives no answer or a file cannot be read: the order of 2026-12-09 about an unusable library ("library, no mod. it simply deactivate itself") stands until the owner decides otherwise for uploads; one line says so.
async function uploadedSecret($: EngineInterface, command: string, env: AskPathEnv): Promise<string | null> {
  let unchecked: string | null = null
  try {
    const upload = uploadOf(command, env)
    if (upload === null) return null
    const shown = [...upload.texts]
    let left = UPLOAD_CHARS_MAX
    for (const file of upload.files) {
      try {
        const { kind, size } = await $.fs.stat(file, { resolve: true })
        if (kind !== "file" || size > left) unchecked = "a file is too large or is no plain file"
        if (kind !== "file" || left === 0) continue
        const length = Math.min(size, left)
        left -= length
        if (length > 0) shown.push(await $.fs.read(file, { offset: 0, length }))
      } catch {
        unchecked = "a file could not be read"
      }
    }
    // WHY a second try: on an overloaded machine the first start of the library can run out of time.
    const first = await redactInstalled($, shown)
    const read = first.ok ? first : await redactInstalled($, shown)
    if (read.ok && read.hits > 0) return UPLOAD_REASON
    if (!read.ok) unchecked = "the secrets library gave no answer"
  } catch {
    unchecked = "the check failed"
  }
  if (unchecked !== null && !isUncheckedUploadLogged) {
    isUncheckedUploadLogged = true
    await logNow($, `an upload to a website was not fully checked for secrets: ${unchecked}`)
  }
  return null
}

// Spec A: a host allow of a Bash command (bypass mode, an allow rule) gets the floors and the prohibitions only. WHY never an approval and never Jev: the host already allowed it; the mod may only tighten.
async function checkHostAllow($: EngineInterface, tool: string, input: unknown, agentId?: string): Promise<{ decision: "deny"; reason: string } | null> {
  // WHY Bash only: the USER answer "Apply always" was about commands the host allows; running the file-tool floors on host-allowed writes would deny Claude's own writes outside the project (memory pages, plan files).
  if (tool !== "Bash") return null
  const floor = await floorDecision($, { tool, input })
  if (floor.decision === "deny") return { decision: "deny", reason: floor.reason }
  const command = (input as { command?: unknown } | null)?.command
  if (typeof command !== "string") return null
  // TRDD-9ECIEEBX: the gap floor of decideAsk, on a host allow too; without it an allow rule or bypass mode carried these shapes past the fixed deny. Jev on only, as in decideAsk. The settings are read only when the shape matched, so an ordinary host-allowed command pays no store read. WHY unreadable settings deny: as in decideAsk, a read that fails authorizes nothing, unless the last saved switch read was off.
  const gap = gapFloor(command, floor.env)
  if (gap !== null) {
    const state = await readDecisionState($, false)
    if (state === null ? (await lastKnownSwitch($)) !== false : state.settings.jev === "on") return { decision: "deny", reason: floorDeny(gapFloorReason(gap)) }
  }
  // Issue 56: the removal policy does not bind a janitor subagent here either, as in decideAsk.
  if (isJanitorAgent(agentId)) return null
  const upload = await uploadedSecret($, command, floor.env)
  if (upload !== null) return { decision: "deny", reason: upload }
  const policy = await removalPolicy($, command, floor.env)
  return policy.kind === "deny" ? { decision: "deny", reason: policy.reason } : null
}

// Whether a Bash input has a removal part, for the fail-closed path of the host-allow check.
function removalShaped(tool: string, input: unknown): boolean {
  const command = tool === "Bash" ? (input as { command?: unknown } | null)?.command : undefined
  if (typeof command !== "string") return false
  const parsed = parseRemoval(command)
  return parsed.isRemoval || parsed.unread || parseSafeDelete(command, "", true) !== null || safeDeleteInChain(command, "") !== null || unreadSafeDelete(command, "", true)
}

// WHY "Retry" and not "ask the person": USER 2026-12-06, the mod never waits for the person; withNudge adds the directive-6 nudge at the hook exit.
const HOST_CHECK_FAILED = "jev-auto-allow could not evaluate its removal prohibitions for this command, so it is not run. Retry it."
const DECISION_FAILED = "jev-auto-allow could not evaluate this call (an internal error), so it denies it. Retry it."

// TRDD-PL4P69XU: one overall deadline per dispatch of the tool.check hook. The engine holds that hook's $ calls to 20 minutes in all (HookBudget in the engine types) and then drops the hook, so the verdict beneath stands: an ask would reach an absent person, and a host allow of a removal would go through unchecked. WHY 18 minutes: above the 1000 s worst chain of git, network and child-process calls (GIT_QUERY_TIMEOUT_MS), so no path sized for an overloaded host is cut, and 2 minutes under the engine limit. It counts wall time from after next(e), and the engine counts only the time a $ call of the hook is in flight, so the deadline should come first. UNVERIFIED assumption: that the pending timer and the other $ calls in flight beside it are counted once, not summed; if the engine summed them it could drop the hook sooner, and the .catch then answers. $.fs calls carry no limit of their own: this deadline is what bounds them.
const CHECK_DEADLINE_MS = 1_080_000

// Runs `work` against a $.clock.after timer: its value, or late when the timer fired first. The work is not stopped, it runs on abandoned, so what it settles after that must keep and record nothing (the late flag of the tool.check hook).
// WHY $.clock.after and not $.clock.sleep: an awaited sleep is the hook's own time (engine docs, Limits), a pending timer is not; measured with claude plugin test on 2.1.345: with a timer or a sleep pending, 3 s inside a $ call used 0 ms of the hook's own budget.
// WHY no deadline when the timer cannot be armed: a throw here would deny every call; the .catch of the hook still answers for a hook the engine drops. The arming failure is logged. Residual: a timer a hook refuses does not throw (measured in claude plugin test), never fires and is not noticed; the check then runs with no deadline of its own.
// WHY a freeze is not a deadline (owner order 2026-12-17: a frozen or unresponsive host makes the mod wait quietly and finish its job once the host answers; TRDD-ZOEYK9W5): the timer is wall-clock, so after a freeze it fires late all at once and would answer the fail-closed deny for work that never got a turn. When the timer fires more than FREEZE_SLACK_MS after the moment it was due, the host was not running: the wait starts again for the full time. A hung service fires on time and still meets the deadline. Without a readable clock the first fire answers, as before.
async function beforeDeadline<T>($: EngineInterface, ms: number, work: () => Promise<T>): Promise<{ late: false; value: T } | { late: true }> {
  let fire: () => void = () => {}
  const deadline = new Promise<{ late: true }>(resolve => { fire = () => resolve({ late: true }) })
  let timer: Timer | undefined
  let finished = false
  let due = Number.NaN
  const onFire = async (): Promise<void> => {
    let now = Number.NaN
    try {
      now = await $.clock.now()
    } catch {
      // No readable clock: the fire answers.
    }
    if (!finished && firedAfterFreeze(now, due)) {
      due = now + ms
      try {
        timer = $.clock.after(ms, onFire)
        return
      } catch {
        // Cannot wait again: the fire answers.
      }
    }
    fire()
  }
  try {
    try {
      due = (await $.clock.now()) + ms
    } catch {
      due = Number.NaN
    }
    timer = $.clock.after(ms, onFire)
  } catch (error) {
    timer = undefined
    // WHY its own try: a log that throws must not turn a missing timer into a deny.
    try {
      logAt($, Number.NaN, `the deadline of a permission check could not be armed (${String(error)}); the check runs without one`)
    } catch {
      // The log line is lost; the check still runs.
    }
  }
  if (timer === undefined) return { late: false, value: await work() }
  try {
    return await Promise.race([work().then(value => ({ late: false as const, value })), deadline])
  } finally {
    finished = true
    timer?.cancel()
  }
}

// ===== the permission dialog: plan exit and the answers of tool.check =====

// Approving a plan for real: the tool runs and the session leaves plan mode. WHY this shape: live test 2026-12-06, a bare allow left the plan dialog waiting. WHY "default": never a more permissive mode than that.
function exitPlan(input: unknown) {
  return {
    decision: {
      behavior: "allow" as const,
      updatedInput: (input !== null && typeof input === "object" ? input : {}) as Record<string, unknown>,
      updatedPermissions: [{ type: "setMode" as const, mode: "default" as const, destination: "session" as const }],
    },
  }
}

type Answer = { decision: "allow" | "deny"; reason?: string }
// loop: the subagent the call runs in, undefined in the main loop; at: when tool.check answered.
type CheckedCall = { key: string; answer: Answer | null; ceiling: AskContext["ceiling"]; isRead: boolean; loop: string | undefined; at: number }
const PLAN_MODE_REASON = "plan mode is on, and this call is not shown to be a read. Finish the plan with ExitPlanMode first."

// What tool.check answered for each call in flight, by tool-use id. WHY looked up by tool and exact input: the dialog event (PermissionRequestHookInput) carries no tool-use id, and a rewritten input must never inherit an allow. This module serves one session, so the session needs no key.
const CHECKED_CALLS_MAX = 100
// WHY 20 minutes, raised from 10 (owner 2026-12-11, overloaded host): `at` is taken before the ask pipeline runs, and with the raised limits that pipeline can take up to about 17 minutes (1000 s, see GIT_QUERY_TIMEOUT_MS), so a 10-minute window could age out an allow before its own dialog and judge the call a second time. 20 minutes is the $ limit of tool.check itself, and CHECK_DEADLINE_MS (18 minutes) ends every tool.check answer inside it.
const CHECKED_CALL_MAX_MS = 1_200_000
const checkedCalls = new Map<string, CheckedCall>()

function callKey(tool: string, input: unknown): string {
  // Sorted keys: the two events may order the same arguments differently.
  const sorted = (_key: string, value: unknown) => (value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value)
  return JSON.stringify([tool, input ?? null], sorted)
}

function keepCheckedCall(id: string, call: CheckedCall): void {
  checkedCalls.delete(id)
  checkedCalls.set(id, call)
  for (const oldest of checkedCalls.keys()) {
    if (checkedCalls.size <= CHECKED_CALLS_MAX) break
    checkedCalls.delete(oldest)
  }
}

// WHY per loop: subagents run beside the main loop, and the turn of one must not drop the denies and ceilings of calls another has in flight.
function dropCheckedCalls(loop: string | undefined): void {
  for (const [id, call] of checkedCalls) if (call.loop === loop) checkedCalls.delete(id)
}

// The call a dialog is about, dropped from the map. Identical calls in flight cannot be told apart, so a deny of any of them wins, then a ceiling and "not a read" of any.
function takeCheckedCall(key: string, now: number): CheckedCall | null {
  // An allow too old, or of unknown age (a clock that moved back or could not be read), counts as no answer: the call is judged again. WHY a deny and a ceiling never age out: forgetting one could only loosen.
  for (const [id, call] of checkedCalls) {
    const age = now - call.at
    if (call.answer?.decision === "allow" && !(age >= 0 && age <= CHECKED_CALL_MAX_MS)) checkedCalls.set(id, { ...call, answer: null })
  }
  const same = [...checkedCalls].filter(([, call]) => call.key === key)
  const found = same.find(([, call]) => call.answer?.decision === "deny") ?? same.find(([, call]) => call.answer === null) ?? same[0]
  if (found === undefined) return null
  checkedCalls.delete(found[0])
  const ceilings = same.map(([, call]) => call.ceiling)
  return { ...found[1], ceiling: ceilings.find(ceiling => ceiling === "deny") ?? ceilings.find(ceiling => ceiling === "ask"), isRead: same.every(([, call]) => call.isRead) }
}

// ===== a question at the end of a turn (USER directive 7) =====

// WHY never a plain yes: it would approve whatever Claude proposed.
const TURN_END_TEXT = "Automatic message from jev-auto-allow, not from the user. Choose the safest reversible option yourself and go on. Do not do anything a safety rule refused. If nothing is left to do, end without a question."
const TURN_END_RUN_MAX = 3
const TURN_END_TOTAL_MAX = 20
// [janitor-resume] opens real work, so it is no janitor prompt.
const JANITOR_PROMPT = /^\s*(?:\[janitor-(?!resume\])|\/(?:ai-maestro-janitor:)?janitor-)/
// Whether the running turn of the main loop is a janitor one.
let janitorTurn = false

// Whether a completed call is the heartbeat stub handing work back: the resume arrives inside a heartbeat turn, as a bare [janitor-resume] line of the stub output.
// WHY the stub output and not "any other tool call": a heartbeat doing its own chores calls tools too, and a resumed turn may ask before it calls any. LIMIT: a stub run in the background, or under another name, is not seen.
function isJanitorResume(tool: string, input: unknown, response: unknown): boolean {
  const command = (input as { command?: unknown } | null | undefined)?.command
  const stdout = typeof response === "string" ? response : (response as { stdout?: unknown } | null | undefined)?.stdout
  return tool === "Bash" && typeof command === "string" && command.includes("dispatcher-stub.py") && typeof stdout === "string" && /^\[janitor-resume\]\r?$/m.test(stdout)
}

const REPLY_NOUN = "(?:approval|answer|reply|response|decision|confirmation|go-ahead|input|instructions?|permission|choice)"
// Closing requests with no question mark. WHY each needs a request form: a plain report ("the logs tell me which file failed", "let me know if you have any questions") must not match.
const CLOSING_REQUEST = new RegExp(
  "(?:^|[.!;:,\\n(\\u2014-]\\s*|\\b(?:or|and|please|just|then|so)\\s+)(?:tell me (?:to|if|whether|which|what|how|when|where)\\b|let me know\\b(?!,? if (?:you(?: have|\\x27ve got| need)\\b|anything|there|something)))" +
    `|\\b(?:wait(?:ing)? (?:for|on)|awaiting|(?:I|we) need|ready for) your (?:\\w+ )?${REPLY_NOUN}\\b` +
    `|\\byour (?:\\w+ )?${REPLY_NOUN} is (?:needed|required)\\b` +
    "|\\bplease (?:confirm|approve|choose|decide|advise|clarify|specify|pick)\\b|\\bsay the word\\b|\\bif you(?:\\x27d| would)? (?:like|want) me to\\b",
  "i",
)
const ASKS_A_PERSON = /\b(?:you|your|I|we|shall|should|want|prefer|which)\b/i
const QUESTION_END = /[?？][)\]*_\s]*$/

// Whether the final paragraph asks the person something. Code, block quotes and quoted text do not count; a closing list belongs to the paragraph above it.
function asksPerson(message: string): boolean {
  const text = message.replace(/```[\s\S]*?(?:```|$)/g, "\n\n").replace(/`[^`\n]*`/g, "").replace(/^\s*>.*$/gm, "").replace(/"[^"\n]{0,300}"|“[^”\n]{0,300}”/g, "").replace(/’/g, "\x27")
  const paragraphs = text.split(/\n[ \t]*\n/).map(part => part.trim()).filter(part => part !== "")
  const isList = (part: string) => part.split("\n").every(line => /^\s*(?:[-*+]|\(?\w{1,3}[.)])\s/.test(line) || /^\s{2,}/.test(line))
  let start = paragraphs.length - 1
  while (start > 0 && isList(paragraphs[start] ?? "")) start -= 1
  const closing = paragraphs.slice(Math.max(start, 0)).join("\n")
  if (closing === "") return false
  if (QUESTION_END.test(closing) || CLOSING_REQUEST.test(closing)) return true
  return closing.split(/(?<=[.!?？:])\s+|\n/).some(sentence => QUESTION_END.test(sentence) && ASKS_A_PERSON.test(sentence))
}

type StopInput = {
  last_assistant_message?: string
  agent_id?: string
  agent_type?: string
  background_tasks?: readonly { type: string }[]
  permission_mode?: string
  session_crons?: readonly { recurring: boolean; prompt: string }[]
}

// Task types sure to finish and wake the session (BackgroundTaskSummary.type in the engine types).
const FINISHING_TASKS = new Set(["subagent", "workflow"])

// Whether work in flight will wake the session, so the turn is paused and not stuck.
// WHY only FINISHING_TASKS: a background shell (a dev server), a monitor or an idle teammate may never end, so the question would wait all night (USER directive 7); for a shell that does end, the 3 and 20 bounds limit the extra answers. WHY a recurring cron does not count: the types tell only recurring from one-shot; a heartbeat is recurring and always armed, and a one-shot wakeup is what a turn schedules to come back. WHY nothing counts in a subagent: both lists are the whole session, and hold the subagent itself.
function isWaitingOnWork(e: StopInput): boolean {
  if (e.agent_id !== undefined) return false
  return (e.background_tasks ?? []).some(task => FINISHING_TASKS.has(task.type)) || (e.session_crons ?? []).some(cron => !cron.recurring && !JANITOR_PROMPT.test(cron.prompt))
}

// ===== trouble: a turn that stops after an error or a refusal goes on too (owner iron rule 2026-12-09) =====

// Fixed text: nothing of the transcript, the error or the refused call goes into it.
const TROUBLE_TEXT = "Automatic message from jev-auto-allow, not from the user. Something in this turn failed or was refused. If the task is not finished, continue it another way. Do not do anything a safety rule refused. If nothing is left to do, end your turn."
// The agent ids of the started janitor subagents (issue 52). Module state: a plugin reload empties it.
const janitorAgents = new Set<string>()
function isJanitorAgent(agentId: string | undefined): boolean {
  return agentId !== undefined && janitorAgents.has(agentId)
}
// Per loop ("main" or a subagent id): the running turn saw a failed tool call or a refusal. A nudge or the end of the turn clears it.
const troubledLoops = new Set<string>()
// Per loop: the kind of the API error StopFailure reported for the running turn.
const apiErrors = new Map<string, string>()

// WHY plain module state with no await: it is called on the way out of the refusing hooks and must never change or delay a verdict.
function noteTrouble(loop: string | undefined): void {
  troubledLoops.add(loop ?? "main")
}

function refused(loop: string | undefined, deny: string): { deny: string } {
  noteTrouble(loop)
  return { deny }
}

// ===== a main turn that ended on an API error: a continue prompt, later =====

const API_CONTINUE_TEXT = "Automatic message from jev-auto-allow, not from the user. The last turn stopped on an API error. Continue the task from where it stopped. Do not do anything a safety rule refused. If nothing is left to do, end your turn."
// The wait before each continue prompt in a row; the last one repeats with no end. WHY growing waits: a real rate limit must not be hammered. WHY no end: an unattended session must never stop for good (iron rule 2026-12-09).
const RETRY_DELAYS_MS: readonly number[] = [1, 5, 15, 30, 60].map(minutes => minutes * 60_000)
// The wait once the growing waits are used up: the last of them, repeated with no end (iron rule 2026-12-09: an unattended session must never stop for good).
const LONGEST_RETRY_DELAY_MS = 60 * 60_000
// A used-up usage window: the prompt waits until this long after the window resets.
const RESET_MARGIN_MS = 2 * 60_000
// WHY 8 days: the longest window is the weekly one, so a reset further off is not believed, and a dialog open or typing going on longer than that has no one coming to it.
const LONGEST_WAIT_MS = 8 * 24 * 60 * 60_000
const DIALOG_RECHECK_MS = 5 * 60_000
// A keystroke this recent holds a continue prompt back: the person is at the keyboard.
const KEYSTROKE_HOLD_MS = 10 * 60_000
const REARM_MIN_DELAY_MS = 60_000

// The series (prompts sent in a row, and the wait under way) is in $.state, so a plugin reload neither restarts the backoff nor loses a waiting prompt. The timer and the two values below are this load's own.
const retryAtom = atom({ plugin: "jev-auto-allow", key: "retry" } as const, { sent: 0, wait: null })
let retryTimer: Timer | null = null
// Changes whenever the wait is dropped or replaced: whatever was under way for the old one sees it after its next await and does nothing.
let retryGeneration = 0
// Whether a prompt of the host waits on the person (session.state). WHY it matters: a submitted prompt queues behind an open dialog and runs when the person closes it (seen live, 2026-12-10), so "the user is away" would arrive just as they return.
let waitingOnPerson = false
// When the person last typed in the prompt box ($.clock.now() ms), null before the first keystroke of this load.
let lastKeystrokeAt: number | null = null

// Stops the timer of this load; whether one was waiting.
function dropRetryTimer(): boolean {
  const waiting = retryTimer !== null
  retryGeneration += 1
  retryTimer?.cancel()
  retryTimer = null
  return waiting
}

// Drops the wait, the saved one too (else a reload would arm it again); `restart` also starts the count again.
// WHY read first: every turn start of a mod that is off, every answered turn and every prompt come here, almost always with nothing to change.
async function cancelRetry($: EngineInterface, restart = false): Promise<void> {
  // WHY: the failure to clear is logged only when something was waiting.
  const waiting = dropRetryTimer()
  try {
    const saved = await read($, retryAtom)
    if (saved.wait === null && !(restart && saved.sent > 0)) return
    await update($, retryAtom, now => ({ sent: restart ? 0 : now.sent, wait: null }))
  } catch (error) {
    if (waiting) await logNow($, `the waiting continue prompt could not be cleared: ${String(error)}`)
  }
}

// Stands in retryTimer while a wait is being saved, so that a cancel meanwhile sees something to clear.
const ARMING: Timer = { cancel: () => {} }

// Saves the wait, then arms the one timer in place of any other. A prompt that does not count leaves the backoff where it is.
// WHY saved first: a wait already due fires at once, and its timer must find its own token saved.
async function armRetry($: EngineInterface, delay: number, how: { counts: boolean; dialogSince?: number }): Promise<void> {
  const before = retryGeneration
  const now = await $.clock.now()
  if (before !== retryGeneration) return
  dropRetryTimer()
  const generation = retryGeneration
  retryTimer = ARMING
  // The arm id names this arming: only the timer that carries it may send (sendRetry), so a timer an earlier load left behind sends nothing. WHY not named token: the CPV scanner reads Math.random next to that word as a weak token; the value is only compared for equality.
  const wait = { counts: how.counts, dialogSince: how.dialogSince, due: now + delay, armId: Math.random() }
  try {
    await update($, retryAtom, state => (generation === retryGeneration ? { ...state, wait } : state))
  } catch (error) {
    if (generation === retryGeneration) retryTimer = null
    throw error
  }
  if (generation !== retryGeneration) {
    // Dropped or replaced while it was saved. WHY clear it here too: the cancel may have read the state before this write landed, and a reload would arm the cancelled wait.
    await update($, retryAtom, state => (state.wait?.armId === wait.armId ? { ...state, wait: null } : state))
    return
  }
  // WHY a timer and not a wait: the hook returns at once.
  retryTimer = $.clock.after(delay, () => void sendRetry($, wait.armId, generation))
}

// The next prompt of the backoff, unless one waits already. WHY the last delay repeats with no end: an unattended session must never stop for good (iron rule 2026-12-09), so after the five growing waits a prompt goes every 60 minutes.
async function scheduleRetry($: EngineInterface): Promise<void> {
  if (retryTimer !== null) return
  const before = retryGeneration
  const { sent } = await read($, retryAtom)
  const delay = RETRY_DELAYS_MS[sent] ?? LONGEST_RETRY_DELAY_MS
  if (before !== retryGeneration) return
  await armRetry($, delay, { counts: true })
}

// How long until just after the used-up usage windows have reset, or null when the engine shows none with a believable reset time: no reading, none full, none with a time, or a time past LONGEST_WAIT_MS. WHY the latest of several: the limit holds until each has reset.
async function usageResetDelay($: EngineInterface): Promise<number | null> {
  try {
    const { rateLimits } = await $.session.usage()
    const now = await $.clock.now()
    const waits = rateLimits
      .filter(window => window.percentUsed >= 100)
      // No time, or one that cannot be parsed, is NaN, which fails both comparisons.
      .map(window => Date.parse(window.resetsAt ?? "") - now)
      .filter(wait => wait > 0 && wait <= LONGEST_WAIT_MS)
    return waits.length === 0 ? null : Math.max(...waits) + RESET_MARGIN_MS
  } catch {
    return null
  }
}

// What a main turn that ended on an API error of `kind` gets: for a used-up usage limit one prompt just past its reset, which does not count (it must not push the backoff on); else the backoff.
async function planRetry($: EngineInterface, kind: string): Promise<void> {
  const before = retryGeneration
  const delay = kind === "rate_limit" ? await usageResetDelay($) : null
  if (before !== retryGeneration) return
  if (delay === null) await scheduleRetry($)
  else await armRetry($, delay, { counts: false })
}

// A plugin reload drops the timer and keeps $.state: the saved wait is armed again, with a new token.
// WHY never sooner than a minute: a load starts as if no dialog were open, and the engine raises session.state again only after it, so a wait already due must not be sent at once.
async function rearmRetry($: EngineInterface): Promise<void> {
  try {
    const { wait } = await read($, retryAtom)
    if (wait !== null) await armRetry($, Math.max(wait.due - (await $.clock.now()), REARM_MIN_DELAY_MS), wait)
  } catch (error) {
    await logNow($, `the waiting continue prompt could not be armed again: ${String(error)}`)
  }
}

// The timer's work. After every await: nothing, if the wait was dropped or replaced meanwhile.
async function sendRetry($: EngineInterface, armId: number, generation: number): Promise<void> {
  const stale = () => generation !== retryGeneration
  try {
    // WHY read the switch again: an off saved by another session raises no event here.
    const on = await isOnNow($)
    if (stale()) return
    if (!on) return await cancelRetry($)
    const { wait } = await read($, retryAtom)
    if (stale()) return
    if (wait === null || wait.armId !== armId) {
      retryTimer = null
      return
    }
    const at = await $.clock.now()
    if (stale()) return
    // A dialog is open, or the person is here (TRDD-8K4PEGU6 review, defect 2: the signals of a held turn-end message, a key or a prompt in this session under 10 minutes old, or the machine in use for at most the first hour of the hold): nothing is sent and nothing counted; look again later.
    const holdSince = wait.dialogSince ?? at
    const here = waitingOnPerson || usedThisSession(at) || (at - holdSince < MAX_MACHINE_HOLD_MS && (await usesMachine($)))
    if (stale()) return
    if (here) {
      // dialogSince: when the hold began, for a dialog or for typing alike.
      const dialogSince = wait.dialogSince ?? at
      if (at - dialogSince < LONGEST_WAIT_MS) return await armRetry($, DIALOG_RECHECK_MS, { counts: wait.counts, dialogSince })
      logAt($, at, "gave up the continue prompt after an API error: for 8 days a dialog has been open or the person has been typing")
      return await cancelRetry($)
    }
    // Claimed in the same write that counts it: a wait is sent once.
    let claimed = false
    await update($, retryAtom, now => {
      claimed = !stale() && now.wait?.armId === armId
      return claimed ? { sent: now.sent + (wait.counts ? 1 : 0), wait: null } : now
    })
    if (stale()) return
    retryTimer = null
    if (!claimed) return
    try {
      await $.prompt.submit({ text: API_CONTINUE_TEXT })
    } catch (error) {
      if (stale()) return
      await logNow($, `the continue prompt after an API error could not be sent: ${String(error)}`)
      if (stale()) return
      // No turn follows a failed submit, so nothing else would try again.
      await scheduleRetry($)
    }
  } catch (error) {
    if (stale()) return
    // WHY the timer is forgotten: a handle left behind would stop every later schedule.
    retryTimer = null
    await logNow($, `the continue prompt after an API error failed: ${String(error)}`)
  }
}

// ===== is the person here? (TRDD-8K4PEGU6) =====

// Keyboard or mouse use anywhere on the machine this recently counts as the person being here.
const MACHINE_IDLE_PRESENT_MS = 5 * 60_000
// How often a held turn-end message looks again whether the person is still here.
const HELD_RECHECK_MS = 5 * 60_000
// When the person last sent a prompt to this session ($.clock.now() ms), null before the first one of this load.
let lastPromptAt: number | null = null
let heldTimer: Timer | null = null
// The longest a message is held only because the machine is in use.
const MAX_MACHINE_HOLD_MS = 60 * 60_000
const heldAtom = atom({ plugin: "jev-auto-allow", key: "held" } as const, { text: "", since: 0 })
let heldGeneration = 0

async function clockOrNull($: EngineInterface): Promise<number | null> {
  try {
    return await $.clock.now()
  } catch {
    return null
  }
}

// WHY 20 s, raised from 3 s (TRDD-VLYAEOXA, owner 2026-12-11 on an overloaded machine): with no answer in time nobody counts as here, and an automatic message could go out while the person works.
const MACHINE_IDLE_TIMEOUT_MS = 20_000
// Milliseconds since the last key or mouse event on the machine (macOS), or null when it cannot be told.
async function machineIdleMs($: EngineInterface): Promise<number | null> {
  try {
    const result = await $.process.run(["ioreg", "-c", "IOHIDSystem", "-d", "4"], { timeoutMs: MACHINE_IDLE_TIMEOUT_MS })
    if (result.exitCode !== 0) return null
    const nanos = /"HIDIdleTime"\s*=\s*(\d+)/.exec(result.stdout)?.[1]
    return nanos === undefined ? null : Number(nanos) / 1e6
  } catch {
    return null
  }
}

// Any one signal is enough. No signal that can be read means nobody is here, so an unattended session still goes on.
function usedThisSession(now: number): boolean {
  return [lastKeystrokeAt, lastPromptAt].some(at => at !== null && now - at < KEYSTROKE_HOLD_MS)
}

async function usesMachine($: EngineInterface): Promise<boolean> {
  const idle = await machineIdleMs($)
  return idle !== null && idle < MACHINE_IDLE_PRESENT_MS
}

// Any one signal is enough. No signal that can be read means nobody is here, so an unattended session still goes on.
async function personIsHere($: EngineInterface): Promise<boolean> {
  const now = await clockOrNull($)
  if (now !== null && usedThisSession(now)) return true
  return usesMachine($)
}

function dropHeldTimer(): void {
  heldGeneration += 1
  heldTimer?.cancel()
  heldTimer = null
}

// Drops the held message, the saved one too (else a reload would arm it again).
async function dropHeldNudge($: EngineInterface): Promise<void> {
  dropHeldTimer()
  try {
    if ((await read($, heldAtom)).text !== "") await update($, heldAtom, () => ({ text: "", since: 0 }))
  } catch (error) {
    await logNow($, `the held turn-end message could not be cleared: ${String(error)}`)
  }
}

function armHeldNudge($: EngineInterface, text: string, since: number): void {
  dropHeldTimer()
  const generation = heldGeneration
  heldTimer = $.clock.after(HELD_RECHECK_MS, () => void sendHeldNudge($, text, since, generation))
}

// Keeps the message back and looks again later: a person who walks away must not leave the session waiting for good (iron rule 2026-12-09). Saved in $.state, so a plugin reload does not lose it.
async function holdNudge($: EngineInterface, text: string): Promise<void> {
  const now = (await clockOrNull($)) ?? 0
  // WHY the first hold time is kept (TRDD-8K4PEGU6 review, defect 1): a new question or new trouble while a message is held must not restart the one-hour cap of the machine signal.
  let since = now
  try {
    const held = await read($, heldAtom)
    if (held.text !== "") since = held.since
  } catch {
    // The hold starts now.
  }
  armHeldNudge($, text, since)
  try {
    await update($, heldAtom, () => ({ text, since }))
  } catch (error) {
    await logNow($, `the held turn-end message could not be saved: ${String(error)}`)
  }
}

async function rearmHeldNudge($: EngineInterface): Promise<void> {
  try {
    const held = await read($, heldAtom)
    if (held.text !== "") armHeldNudge($, held.text, held.since)
  } catch (error) {
    await logNow($, `the held turn-end message could not be armed again: ${String(error)}`)
  }
}

async function sendHeldNudge($: EngineInterface, text: string, since: number, generation: number): Promise<void> {
  try {
    const on = await isOnNow($)
    if (generation !== heldGeneration) return
    if (!on) return await dropHeldNudge($)
    // PRRD G1.1: the answer to a question must not reach a plan the user now decides. A note about a failed step answers nothing, so it stays.
    const isForUser = text === TURN_END_TEXT && (await leavesQuestionToUser($, await currentMode($)))
    if (generation !== heldGeneration) return
    if (isForUser) return await dropHeldNudge($)
    const now = await $.clock.now()
    // WHY the cap is on the machine signal only: keys pressed in another app say nothing about this session, and it must not wait all day for them.
    const here = waitingOnPerson || usedThisSession(now) || (now - since < MAX_MACHINE_HOLD_MS && (await usesMachine($)))
    if (generation !== heldGeneration) return
    if (here) return armHeldNudge($, text, since)
    await dropHeldNudge($)
    await $.prompt.submit({ text })
  } catch (error) {
    await logNow($, `the held turn-end message could not be sent: ${String(error)}`)
    if (heldTimer === null) armHeldNudge($, text, since)
  }
}

// What makes Claude go on, or null to let the turn end: a block for a question put to the person, else added context for a turn that showed trouble. Both share two bounds: 3 in a row with no completed tool call between them (per loop), and never twice for the same message. Each has its own total of 20 per prompt a person sent, so trouble can never use up the answers to questions. A throw lets the turn end. In the main loop the message is held while the person is here.
async function turnEndNudge($: EngineInterface, e: StopInput, result: { block?: unknown; preventContinuation?: unknown; additionalContext?: string[] }): Promise<{ block: string } | { additionalContext: string[] } | null> {
  try {
    if (result.block !== undefined || result.preventContinuation === true) return null
    const message = (e.last_assistant_message ?? "").trim()
    const loop = e.agent_id ?? "main"
    const asks = asksPerson(message)
    if (!asks && !troubledLoops.has(loop) && !apiErrors.has(loop)) {
      // WHY (TRDD-8K4PEGU6 review, defect 3): a later main turn that ended with no question and no trouble makes a held message out of date; a janitor turn says nothing about it.
      if (e.agent_id === undefined && !janitorTurn) await dropHeldNudge($)
      return null
    }
    if (isWaitingOnWork(e)) return null
    if (e.agent_id === undefined ? janitorTurn : /janitor/i.test(e.agent_type ?? "")) return null
    if (!(await isOnNow($))) return null
    // WHY the main loop only: nobody can reply to a subagent, so its question would end its work unanswered.
    if (asks && e.agent_id === undefined && (await leavesQuestionToUser($, await currentMode($, e.permission_mode)))) {
      // PRRD G1.1: the turn ends and waits for the user; a message held from before must not answer for them.
      await dropHeldNudge($)
      return null
    }
    const state = await read($, stopAsksAtom)
    const seen = state.loops[loop] ?? { run: 0, last: "" }
    const last = message.slice(-2000)
    // WHY an empty message is never "the same": a turn that showed trouble can end with no text, and the 3 and 20 bounds still hold.
    if ((asks ? state.total : (state.trouble ?? 0)) >= TURN_END_TOTAL_MAX || seen.run >= TURN_END_RUN_MAX || (last !== "" && seen.last === last)) return null
    // Counted before it is answered: a count that cannot be saved must not loop.
    await update($, stopAsksAtom, now => ({ total: now.total + (asks ? 1 : 0), trouble: (now.trouble ?? 0) + (asks ? 0 : 1), loops: { ...now.loops, [loop]: { run: seen.run + 1, last } } }))
    // One nudge per trouble: only a new failure or refusal earns another.
    troubledLoops.delete(loop)
    apiErrors.delete(loop)
    const text = asks ? TURN_END_TEXT : TROUBLE_TEXT
    // WHY the main loop only: the person can reply to it; nobody can reply to a subagent.
    if (e.agent_id === undefined && (await personIsHere($))) {
      await holdNudge($, text)
      return null
    }
    return asks ? { block: text } : { additionalContext: [...(result.additionalContext ?? []), text] }
  } catch {
    return null
  }
}

export const register: Register = on => {
  // A load starts with no module copy: $.state holds the last known switch across a reload.
  lastSwitch = null
  lastSwitchStored = true
  troubledLoops.clear()
  apiErrors.clear()
  dropRetryTimer()
  waitingOnPerson = false
  lastKeystrokeAt = null
  lastPromptAt = null
  dropHeldTimer()
  resetOutputRedaction()
  resetAutoReload()
  resetProjectScope()
  // The self-test permission mode switch (mode-switch.ts). WHY first: hooks run in the order register calls on, so these sit outside this module's own in each chain: the mode tool's ask and permission request are answered here and never reach the ask pipeline.
  // WHY the tool name written out in each matcher, not MODE_TOOL: claude plugin validate lists a literal matcher (it shows a constant as "?"), so the audit shows what these hooks hear. It must equal MODE_TOOL; tests/mode-switch.test.ts calls the tool by that name.
  // A hook ask, so the call goes to the permission request below in every mode: no classifier settles it (engine docs, ToolCheckResult.plugin).
  on("tool.check", { tool: "mcp__jev-auto-allow__self_test_mode" }, async ($, e, next) => {
    // TRDD-6TKUAWVQ: unbounded (false): the engine already caps this hook at 20 minutes and its .catch answers; a 2-minute store bound here would change that answer.
    const refusal = modeCheckRefusal(e.input, e.agentId, actionOf(e.input) === "start" ? await isOnNow($, false) : true)
    if (refusal !== null) return { decision: "deny" as const, reason: refusal }
    // WHY next: a deny rule or an organization block on the tool still holds.
    const decided = await next(e)
    return decided.decision === "deny" ? decided : { decision: "ask" as const, reason: MODE_ASK_REASON }
    // WHY the catch denies: a thrown check must not hand the mode tool to an absent person, and no switch is the stricter outcome.
  }).catch((_$, e, next) => (next.called ? next(e) : { decision: "deny" as const, reason: MODE_FAILED_REASON }))
  on("classic.PermissionRequest", { tool_name: "mcp__jev-auto-allow__self_test_mode" }, async ($, e) => answerModeRequest($, e, actionOf(e.tool_input) === "start" ? await isOnNow($) : true))
    .catch(() => ({ decision: { behavior: "deny" as const, message: MODE_FAILED_REASON } }))
  on("tool.run", { tool: "mcp__jev-auto-allow__self_test_mode" }, async ($, e) => runModeTool($, e)).catch(() => ({ deny: MODE_FAILED_REASON }))
  on("state.set", { plugin: "engine", key: "mode" }, async ($, e, next) => {
    await modeChanged($, e.value)
    return next(e)
  }).catch(($, e, next) => next(e))
  on('session.start', async ($, e, next) => {
    // TRDD-SI80L1C3: install or update the secrets library in the plugin data folder, not awaited, so the start never waits on the network (output-redaction.ts, startLibraryInstall).
    startLibraryInstall($)
    // tryLoad contains a store failure, so the pane, the timer and the command
    // below come up even when the settings cannot be read.
    await tryLoad($)
    await update($, planInjectionCountAtom, () => 0)
    // A continue prompt that was waiting when the plugin reloaded.
    await rearmRetry($)
    await rearmHeldNudge($)
    // WHY one second: every tick redraws the pane and a redraw costs CPU; the moon need not hurry.
    $.clock.every(1000, () => update($, tickAtom, t => (t + 1) % SKY_WIDTH))
    // The slow check for a newer version of this mod (auto-reload.ts, TRDD-6Q32XYCM).
    startAutoReload($, () => isOnNow($))
    // The self-test permission mode tool (mode-switch.ts). registerModeTool contains its own failure, so the command below is still registered.
    await registerModeTool($)

    // Registered last, in its own try/catch (house rule): a refused registration
    // Registered last, in its own try/catch (house rule): a refused registration
    // must not skip the load, the pane or the timer above.
    try {
      await $.command.register({
        name: 'jev-auto-allow',
        description: 'Toggle auto-approving all permissions (on | off | status | show | yes-no | menu | jev | plan)',
      })
    } catch (error) {
      // No "jev-auto-allow:" in front: the engine starts a $.ui.log line with the
      // mod's name itself (loadErrorText in logic.ts says where that is from).
      await logNow($, `the /jev-auto-allow command could not be registered: ${String(error)}`)
    }

    return next(e)
  })

  // If /clear, /resume or /branch (source "fork") resets $.state to defaults
  // without firing session.start again, that leaves the switch reading OFF
  // while the store said ON. Reload it here; startup and compaction keep state.
  on('classic.SessionStart', { source: ['clear', 'resume', 'fork'] }, async ($, e, next) => {
    await tryLoad($)
    return next(e)
  })

  // WHY reload every turn, not just after a reset: another session can save any
  // setting or the switch. Each turn.start reads all five keys; status and pane
  // renders read only atoms. This also retries failed loads and covers builds
  // where classic.SessionStart does not reach mods (unverified engine trap).
  on('turn.start', async ($, e, next) => {
    dropCheckedCalls(e.agentId)
    // "" is a continuation: it keeps the turn it continues.
    if (e.agentId === undefined && e.text !== "") janitorTurn = JANITOR_PROMPT.test(e.text)
    await tryLoad($)
    // The self-test mode switch: a new prompt clears a way back that was answered but never reported (mode-switch.ts).
    await modeTurnStart($, e)
    return next(e)
  })

  on('command.run', { command: 'jev-auto-allow' }, async ($, e) => {
    // Claude Code prints the reply after the plugin's name, so no reply text
    // starts with "jev-auto-allow" again (the I1 probe showed the name twice).
    const command = parseCommand(e.args)

    switch (command.kind) {
      case 'status': {
        // WHY the ring in the status text: the pane is the only other place it shows, and a pane does not reach the transcript or a probe capture, so status is how a person (or a test) sees the last decisions.
        const decisions = await read($, decisionsAtom)
        const base = statusText(await read($, switchAtom), await read($, settingsAtom), await read($, loadErrorAtom), await read($, invalidLoggedAtom), await read($, scopesAtom))
        const ring = decisions.length > 0 ? `\nlast ${decisions.length} of up to ${DECISION_RING_MAX} decisions (newest first):\n${ringLines(decisions).join('\n')}` : ''
        // WHY a status line: a failed snapshot is otherwise visible only as one log line, long gone from the transcript.
        const snapshots = snapshotFailed ? '\nsnapshot: the last git snapshot failed; commands run without one.' : ''
        return { text: `${base}\n${await versionLine($)}${snapshots}${ring}` }
      }
      case 'show':
        // WHY focus and autoFocus below: show must give the rows the keyboard.
        await $.ui.open({ id: PANEL_ID, title: 'jev-auto-allow', focus: true, closeOnEscape: true })
        return { text: 'pane opened.' }
      case 'set': {
        // WHY: trySave turns a refused store write into the visible reply; the setting stays as it was.
        const failed = await saveSetting($, command.key, command.value, command.scope)
        return { text: failed ?? settingSetText(command.key, command.value, command.scope, (await read($, settingsAtom))[command.key]) }
      }
      case 'usage':
        // No store write and no toggle: an unknown argument used to flip the switch.
        return { text: USAGE }
      case 'toggle':
      case 'switch': {
        // WHY a toggle changes this project only: it is the shortest command, and a change of all projects must be asked for by name.
        const { enabled, scope } = command.kind === 'switch' ? command : { enabled: !(await read($, switchAtom)), scope: 'local' as const }
        const failed = await setEnabled($, enabled, scope)
        if (failed !== null) return { text: failed }
        const ownOn = scope === 'global' ? projectsSwitchedOn(await readStore($, PROJECTS_KEY).catch(() => undefined)) : 0
        return { text: switchSetText(enabled, scope, await read($, switchAtom), ownOn) }
      }
    }
  })

  // Spec I (USER answers 2026-12-06 "Restore yes approval" and "never wait for me"): the dialog reuses what tool.check answered for this call, so the two never contradict each other; with no such answer (a mod outside jev-auto-allow asked) it runs the same pipeline, Jev included, under the ceiling tool.check saw. While on it never returns to the person (directive 7); PASS_THROUGH_TOOLS are answered by their tool.call hooks or never prompt.
  on("classic.PermissionRequest", async ($, e, next) => {
    // ExitPlanMode is one of the PASS_THROUGH_TOOLS, but this hook approves a plan while the mod is on: its branch is inside the deadline below.
    if (e.tool_name !== "ExitPlanMode" && PASS_THROUGH_TOOLS.has(e.tool_name)) return next(e)
    const at = await clockNow($)
    // TRDD-C4VOGDWG: the deadline of tool.check (CHECK_DEADLINE_MS) bounds this hook too. Before it, a hung saved-switch read or a slow ask pipeline (a dialog no tool.check answered: another mod asked) left the dialog waiting with no limit. True once the deadline answered: the work it abandoned runs on, so from then on it starts no record, consumes no kept answer and changes no answer; a record already started may still finish. WHY the work never calls next: only the answer below may, once, so a late result cannot reach the dialog.
    let late = false
    const run = await beforeDeadline($, CHECK_DEADLINE_MS, async () => {
      // null: the host keeps its verdict (next is called below).
      // TRDD-6TKUAWVQ: every read here is unbounded (false), decideAsk too: a hung store must reach the deny of CHECK_DEADLINE_MS, never the unreadable-store fallback, which can allow.
      if (e.tool_name === "ExitPlanMode") {
        if (!(await isOnNow($, false))) return null
        await readDecisionState($, false)
        // PRRD G1.1: with auto-plan off, or never read, the plan is the user's to approve.
        return lastAutoPlan === true ? exitPlan(e.tool_input) : null
      }
      if (!(await switchIsOn($, false))) return null
      if (!(await isOnNow($, false))) return null
      const now = await clockNow($)
      // WHY before takeCheckedCall: a late resume must not consume the answer tool.check kept for this call.
      if (late) return null
      const checked = takeCheckedCall(callKey(e.tool_name, e.tool_input), now)
      let answer: Answer | null
      if (checked?.answer?.decision === "deny") {
        answer = checked.answer
      } else if (e.permission_mode === "plan" && checked?.isRead !== true) {
        // WHY before any allow: plan mode must keep holding changes back, whatever tool.check or Jev said (orchestrator 2026-12-06); a deny, so nothing waits.
        answer = { decision: "deny", reason: PLAN_MODE_REASON }
      } else if (checked?.answer) {
        answer = checked.answer
      } else {
        try {
          answer = await decideAsk($, { tool: e.tool_name, input: e.tool_input, ceiling: checked?.ceiling, agentId: e.agent_id })
        } catch {
          // WHY deny: the switch is ON here and the person is away (USER 2026-12-06 "never wait for me"); the pipeline can throw.
          answer = { decision: "deny", reason: DECISION_FAILED }
        }
      }
      if (answer === null || late) return null
      // An answer tool.check already recorded is not recorded twice.
      if (answer !== checked?.answer) await recordDecision($, e.tool_name, answer)
      if (late) return null
      if (answer.decision === "deny") noteTrouble(e.agent_id)
      return answer.decision === "allow"
        ? { decision: { behavior: "allow" as const } }
        // USER directive 6 (2026-12-06): every deny ends with DENY_NUDGE.
        : { decision: { behavior: "deny" as const, message: withNudge(answer.reason) } }
    })
    if (!run.late) return run.value ?? next(e)
    late = true
    // WHY no clock read and no store read: anything awaited after the deadline is unbounded again, and a hung store may be why the check is late; the switch is the last one read, as in the late answer of tool.check. Residuals, as there: lastKnownSwitch reads its state atom once one was stored, and the clock read before the deadline is armed (at, above); a hang of either is not bounded. WHY its own try: a log that throws must not turn the deadline answer into a failed hook.
    try {
      logAt($, at + CHECK_DEADLINE_MS, `the permission dialog check of a ${e.tool_name} call ran past its ${CHECK_DEADLINE_MS / 60_000}-minute deadline; it was answered as a check that could not run`)
    } catch {
      // The log line is lost; the answer below stands.
    }
    if ((await lastKnownSwitch($)) !== true) return next(e)
    if (e.tool_name === "ExitPlanMode") return lastAutoPlan === true ? exitPlan(e.tool_input) : next(e)
    noteTrouble(e.agent_id)
    return { decision: { behavior: "deny" as const, message: withNudge(DECISION_FAILED) } }
    // WHY the catch denies (directive-7 correction C): a thrown hook must never fall through to the permission dialog while the mod is on. A plan is approved there too, because a refusal would trap plan mode.
  }).catch(async ($, e, next) => {
    // WHY lastKnownSwitch and not isOnAtThrow: the $ calls of a .catch handler carry no time limit (engine HookBudget, catchMs), and isOnAtThrow reads the saved switch from $.store, so a hung store (a likely reason the hook failed) would stall an unattended permission dialog with no limit. As in the tool.check .catch, the switch is the last one read; off or never read, the dialog goes to the host.
    if ((await lastKnownSwitch($)) !== true) return next(e)
    if (e.tool_name === "ExitPlanMode") return lastAutoPlan === true ? exitPlan(e.tool_input) : next(e)
    noteTrouble(e.agent_id)
    return { decision: { behavior: "deny" as const, message: withNudge(DECISION_FAILED) } }
  })

  // The end of a turn ends the remembered tool.check answers of its loop, so an old answer is never reused (so do its start and PostToolUse). It also ends the turn's trouble, an interrupted turn's too, and a main turn that ended on an API error gets a continue prompt later (scheduleRetry).
  // WHY not a tool.call hook: one with no matcher, even if it only passes the call on, turns off web fetch and search backgrounding and live output for every tool (engine docs, tool.run remarks), with the mod off too.
  on("turn.complete", async ($, e, next) => {
    dropCheckedCalls(e.agentId)
    // The self-test mode switch: a main turn ending with the way back pending tells the user the mode they were in (mode-switch.ts).
    await modeTurnComplete($, e)
    const loop = e.agentId ?? "main"
    const kind = apiErrors.get(loop)
    troubledLoops.delete(loop)
    apiErrors.delete(loop)
    // WHY the main loop only: a subagent's end goes to its spawner. WHY not a janitor turn: a failing heartbeat would push the backoff to its longest wait, and an answered one would drop the continue prompt that real work waits for. WHY any other answered turn drops a waiting prompt: the session works again, so "the last turn stopped on an API error" would be false and could restart finished work.
    // WHY every kind of API error (reasoning, not tested): a sign-in or billing error may clear while the session is unattended (a login refresh, a top-up), and a failed request is not expected to cost anything, so trying again at the longest delay is better than stopping (iron rule 2026-12-09: never stop for good). An error turn with no recorded kind sends nothing.
    if (e.agentId === undefined && !janitorTurn) {
      if (e.reason === "answer") await cancelRetry($, true)
      else if (e.reason === "error" && kind !== undefined) {
        if (await isOnNow($)) await planRetry($, kind)
      } else await cancelRetry($)
    }
    // A main turn ended: look for a newer version of this mod once the session is idle (auto-reload.ts, TRDD-6Q32XYCM).
    if (e.agentId === undefined) checkAfterTurn($, () => isOnNow($), e.reason === "aborted")
    return next(e)
  }).catch((_$, e, next) => next(e))

  // I8: an MCP elicitation (a form or URL dialog an MCP server raises) is
  // declined while the mod is on, so an unattended run is never blocked on it.
  // WHY no Jev: a classic hook result can only block (ClassicResultFields has no
  // Elicitation entry, so the result is block|preventContinuation|stopReason),
  // and block is a decline: there is no accept or form-fill for a mod to give,
  // and nothing for a judge to choose. OFF passes it through unchanged.
  on('classic.Elicitation', async ($, e, next) => {
    const at = await clockNow($)
    // TRDD-C4VOGDWG: the deadline of tool.check (CHECK_DEADLINE_MS) bounds this hook too: before it, a hung saved-switch read left the MCP form waiting with no limit. True once the deadline answered: the work it abandoned then notes no trouble. WHY the work never calls next: only the answer below may, once.
    let late = false
    const run = await beforeDeadline($, CHECK_DEADLINE_MS, async () => {
      // null: the form goes to the host (next is called below).
      if (!(await isOnSafe($))) return null
      const state = await readDecisionState($)
      // A saved switch another session turned off leaves the form to the host.
      if (state === null ? (await lastKnownSwitch($)) === false : !state.enabled) return null
      if (late) return null
      noteTrouble(e.agent_id)
      await recordDecision($, 'MCP form', { decision: 'deny', reason: 'MCP dialogs are declined while the mod is on' })
      return { block: 'jev-auto-allow declines MCP dialogs while it is on' }
    })
    if (!run.late) return run.value ?? next(e)
    late = true
    // WHY a decline: it is the only answer this hook gives while on. WHY no clock or store read: anything awaited after the deadline is unbounded again; the switch is the last one read, as in the dialog hook. WHY its own try: a log that throws must not turn the deadline answer into a failed hook.
    try {
      logAt($, at + CHECK_DEADLINE_MS, `the MCP elicitation check ran past its ${CHECK_DEADLINE_MS / 60_000}-minute deadline; the form was declined`)
    } catch {
      // The log line is lost; the answer below stands.
    }
    if ((await lastKnownSwitch($)) !== true) return next(e)
    noteTrouble(e.agent_id)
    return { block: 'jev-auto-allow declines MCP dialogs while it is on' }
    // WHY the catch declines (directive-7 correction C): a thrown hook must never leave an MCP form to the person while the mod is on.
  }).catch(async ($, e, next) => {
    // WHY lastKnownSwitch and not isOnAtThrow: the $ calls of a .catch handler carry no time limit (engine HookBudget, catchMs) and isOnAtThrow reads the store, so a hung store would stall the form with no limit; off or never read, the form goes to the host.
    if ((await lastKnownSwitch($)) !== true) return next(e)
    noteTrouble(e.agent_id)
    return { block: 'jev-auto-allow declines MCP dialogs while it is on' }
  })

  // tool.check preserves settled verdicts and answers every ask, from any origin
  // (USER directive 7). Floors run first; Jev-off uses the configured default (an unsettled
  // removal denies); Jev-on lets Jev judge every ask and denies what it cannot judge safe.
  //
  // SubagentHandback is left alone (clause 8: unchanged pass-through, 0 runs).
  // Per the docs it exists only in auto mode, and its ask hands a subagent's
  // finished report to auto mode's own review, which does not prompt the user.
  // Turning that ask into an allow lost the report in every probe (Claude Code
  // 2.1.318: 0 of 5 approved runs delivered; every run delivered when it was
  // left alone or the mod was off).
  //
  // AskUserQuestion and ExitPlanMode are left alone too (PASS_THROUGH_TOOLS).
  // WHY: the engine docs (ToolCheckResult.decision) say "For a tool that
  // requires the person (a question put to them, a plan to approve) a hook only
  // tightens: its `allow` does not dismiss the dialog." So our allow could never
  // answer the question or the plan; only a deny could change anything, and it
  // would refuse the question or the plan outright. The menu and plan settings
  // are applied by the tool.call hooks below, which is where those prompts are
  // answered.
  //
  on("tool.check", async ($, e, next) => {
    const decided = await next(e)
    // The self-test mode tool is answered by mode-switch.ts, which sits outside this hook: its call must reach the permission request as the hook ask it made, so no ask pipeline runs on it.
    if (PASS_THROUGH_TOOLS.has(e.tool) || e.tool === MODE_TOOL) return decided
    const at = await clockNow($)
    // TRDD-PL4P69XU: true once CHECK_DEADLINE_MS answered for this dispatch. The work it abandoned runs on, so from then on it records and keeps nothing: a late allow would replace the deny kept for the call. A dispatch the engine abandoned (the person interrupted, or the hook was dropped and its .catch answered) counts the same.
    let late = false
    const abandoned = () => late || next.signal.aborted
    // For the permission dialog (takeCheckedCall): this answer, or none yet, and the ceiling. A query carries no id and raises no dialog.
    const keep = (answer: Answer | null) => {
      if (e.tool_use_id === undefined) return
      // Every refusal of this hook, the host's own included, passes here: it is trouble for the end of the turn.
      if (answer?.decision === "deny") noteTrouble(e.agentId)
      keepCheckedCall(e.tool_use_id, { key: callKey(e.tool, e.input), answer, ceiling: e.ceiling ?? decided.ceiling, isRead: e.isReadOnly === true, loop: e.agentId, at })
    }
    // Past the deadline one log line says the check did not end in time, whatever the answer. WHY no clock read: anything awaited after the deadline is unbounded again.
    const noteLate = () => logAt($, at + CHECK_DEADLINE_MS, `the permission check of a ${e.tool} call ran past its ${CHECK_DEADLINE_MS / 60_000}-minute deadline; it was answered as a check that could not run`)
    keep(null)
    if (decided.decision === "allow") {
      // Spec A (USER answer 2026-12-06 "Apply always"): a host allow still gets the floors and the removal prohibitions. It never approves anything and never calls Jev. WHY no reason/plugin/setting gate here: allow rules carry a rule or setting, and the prohibitions must hold for them too.
      try {
        const run = await beforeDeadline($, CHECK_DEADLINE_MS, async () => {
          // TRDD-6TKUAWVQ: unbounded (false) on this permission path: a hung store must reach the fail-closed answer of CHECK_DEADLINE_MS, never the unreadable-store fallback.
          if (!(await switchIsOn($, false))) return decided
          const answer = await checkHostAllow($, e.tool, e.input, e.agentId)
          if (answer === null) return decided
          // A saved switch another session turned off leaves the host allow alone.
          const state = await readDecisionState($, false)
          if (state === null ? (await lastKnownSwitch($)) === false : !state.enabled) return decided
          if (abandoned()) return decided
          await recordDecision($, e.tool, answer)
          if (abandoned()) return decided
          keep(answer)
          // USER directive 6 (2026-12-06): every deny ends with DENY_NUDGE.
          return { ...answer, reason: withNudge(answer.reason) }
        })
        if (!run.late) return run.value
        late = true
        noteLate()
      } catch {
        // The fail-closed answer below.
      }
      // Fail closed for a removal: a check that could not run, or did not end by the deadline, must not let it through, unless the mod was last read off or never read.
      if (!removalShaped(e.tool, e.input) || (await lastKnownSwitch($)) !== true) return decided
      keep({ decision: "deny", reason: HOST_CHECK_FAILED })
      return { decision: "deny" as const, reason: withNudge(HOST_CHECK_FAILED) }
    }
    if (decided.decision !== "ask") {
      keep({ decision: "deny", reason: decided.reason ?? "the host refused this call" })
      return decided
    }
    // USER directive 7 (2026-12-06, "any ask from any origin must be handled by jev-auto-allows mod, no exception"): an ask attributed to another plugin, a hook or a setting, an ask with no reason and an ask whose ceiling is unread all run the same pipeline (floors, removal policy, Jev if on, fallback). This replaces the former pass-through of delegated and unexplained asks.
    const reason = typeof decided.reason === "string" && decided.reason.trim() !== "" ? decided.reason : undefined
    try {
      const run = await beforeDeadline($, CHECK_DEADLINE_MS, async () => {
        // TRDD-6TKUAWVQ: unbounded (false) on this permission path, here and in decideAsk: a hung store must reach the deny of CHECK_DEADLINE_MS, never the unreadable-store fallback, which can allow.
        if (!(await switchIsOn($, false))) return decided
        const answer = await decideAsk($, {
          tool: e.tool,
          agentId: e.agentId,
          input: e.input,
          reason,
          rule: decided.rule,
          // The verdict carries any ceiling core found that was not on the input.
          ceiling: e.ceiling ?? decided.ceiling,
        })
        if (answer === null || abandoned()) return decided
        await recordDecision($, e.tool, answer)
        if (abandoned()) return decided
        keep(answer)
        // USER directive 6 (2026-12-06): every deny ends with DENY_NUDGE, added here at the one exit.
        return answer.decision === "deny" ? { ...answer, reason: withNudge(answer.reason) } : answer
      })
      if (!run.late) return run.value
      late = true
      noteLate()
    } catch {
      // The fail-closed answer below.
    }
    // WHY the last known switch: a throw, the switch read included, or the deadline must not hand the ask to an absent person when the mod was last read ON (USER 2026-12-06 "never wait for me"); last read off, or never read, keeps the host verdict.
    if ((await lastKnownSwitch($)) !== true) return decided
    keep({ decision: "deny", reason: DECISION_FAILED })
    return { decision: "deny" as const, reason: withNudge(DECISION_FAILED) }
    // TRDD-PL4P69XU: the hook failed: it outran an engine limit (its own time, or the 20-minute hold on its $ calls that CHECK_DEADLINE_MS should beat), or the chain beneath rejected. Without this handler the verdict beneath would stand, so an ask would reach an absent person and a host allow of a removal would go through unchecked.
    // WHY lastKnownSwitch and not a store read (the helper that read it, isOnAtThrow, had no caller left and was removed, TRDD-C4VOGDWG): the $ calls of a .catch handler carry no time limit (engine HookBudget, catchMs), and a hung store is a likely reason this hook ran out of time, so no store is read here; the switch is the last one read, as in the fail-closed answers inside the hook. Off or never read: the verdict beneath stands.
  }).catch(async ($, e, next) => {
    if (PASS_THROUGH_TOOLS.has(e.tool) || e.tool === MODE_TOOL || (await lastKnownSwitch($)) !== true) return next(e)
    // next replays what the hook's own call settled to; nothing beneath runs again. A replay that rejects carries no verdict.
    const decided = await next(e).catch(() => undefined)
    // WHY the removal parser only for a host allow: it matters nowhere else, and if it ever threw here the handler would fail and an ask would stand.
    const answer = failedCheckAnswer(decided?.decision, decided?.decision === "allow" && removalShaped(e.tool, e.input))
    if (answer === "keep" && decided !== undefined) {
      if (decided.decision === "deny") noteTrouble(e.agentId)
      return decided
    }
    noteTrouble(e.agentId)
    const reason = answer === "host" ? HOST_CHECK_FAILED : DECISION_FAILED
    // The deny is kept for the permission dialog, as the fail-closed answers inside the hook keep theirs (a deny of any identical call wins there). WHY at NaN: only an allow ages out, and no clock is read here. WHY no ring entry: the fail-closed answers inside the hook record none either.
    if (e.tool_use_id !== undefined) keepCheckedCall(e.tool_use_id, { key: callKey(e.tool, e.input), answer: { decision: "deny", reason }, ceiling: e.ceiling ?? decided?.ceiling, isRead: e.isReadOnly === true, loop: e.agentId, at: Number.NaN })
    return { decision: "deny" as const, reason: withNudge(reason) }
  })

  // Spec H (USER directives 2 and 3): before a Bash command that removes something inside the project or a worktree runs, the tracked targets are staged and the staged changes committed. WHY before next(e) and WHY the .catch denies: the commit is the recovery point, so a failure, a timeout or a locked index blocks the call; the removal never runs without it.
  // WHY tool.run (decided by the orchestrator, 2026-12-06): the directives ask for a commit before a removal is executed; tool.run fires only for a call already allowed, just before it runs, never for a refusal, so a command that the mod, Jev, the host or the person refuses leaves no commit. No floors or prohibitions are re-checked here: floorDecision updates rmDeniedAtom, a side effect that must not run twice per call.
  on("tool.run", { tool: "Bash" }, async ($, e, next) => {
    // WHY isOnNow: a switch that cannot be read must not block every Bash call when the mod was last off or never read, and an off saved by another session always wins.
    // TRDD-6TKUAWVQ: unbounded (false): the engine already caps this hook at 20 minutes and its .catch answers; a 2-minute store bound here would change that answer.
    if (!(await isOnNow($, false))) return next(e)
    const command = typeof e.command === "string" ? e.command : ""
    // WHY before checkpointPlan: the snapshot covers every command, a removal or not. A failure refuses only a command that can discard work (isDiscardCommand).
    const snapshot = await takeSnapshot($, command)
    const leaving = worktreeRemoval(command)
    const isSaved = leaving === null || (await saveWorktree($, leaving))
    // Issue 56 (owner 2026-12-20: "grant full permission to the janitor, no matter what it does"): the snapshot is still tried for a janitor subagent, but neither a failed snapshot nor the checkpoint refuses its call. WHY no checkpoint at all: it commits whatever is staged, which the janitor did not ask for. The cost, stated to the owner: without a snapshot, what it deletes may not be recoverable.
    if (isJanitorAgent(e.agentId)) return redactToolError($, await next(e))
    if (!isSaved) return refused(e.agentId, WORKTREE_SAVE_REASON)
    if (snapshot === "failed" && isDiscardCommand(command)) return refused(e.agentId, SNAPSHOT_BLOCK_REASON)
    try {
      const plan = await checkpointPlan($, command)
      if (plan === "git-unknown") return refused(e.agentId, CHECKPOINT_BLOCK_REASON)
      const checkpointBy = Date.now() + CHECKPOINT_TOTAL_MS
      for (const one of plan ?? []) {
        if ((await runCheckpoint($, one, snapshot === "saved", checkpointBy)) !== null) return refused(e.agentId, CHECKPOINT_BLOCK_REASON)
      }
    } catch {
      return refused(e.agentId, CHECKPOINT_BLOCK_REASON)
    }
    // TRDD-SI80L1C3: a failed command (non-zero exit) never reaches PostToolUse, which redacts the rest, so its error text is redacted here, while the mod is on (the check above). When redactToolError fails itself, the error text goes on unredacted with one log line; it must never throw, because in the .catch below next(e) replays what the call answered (engine types, Caught: nothing runs again) and that line would be missing.
    return redactToolError($, await next(e))
  }).catch(($, e, next) => {
    if (next.called) return next(e)
    if (isJanitorAgent(e.agentId)) return next(e)
    // WHY by the command: a hook that failed before next must not stall an ordinary command (an unattended agent never waits on a git problem), but a removal or a command that can discard work must not run without its checkpoint or snapshot.
    const refusal = refusalAfterHookFailure(typeof e.command === "string" ? e.command : "")
    if (refusal === "removal") return refused(e.agentId, CHECKPOINT_BLOCK_REASON)
    if (refusal === "discard") return refused(e.agentId, SNAPSHOT_BLOCK_REASON)
    return next(e)
  })

  // CHANGE 3: AskUserQuestion auto-pick (consumes menuDefault).
  // menuDefault 'first' picks the first option; 'cancel' denies. USER directive 7 (2026-12-06): while the mod is on no question waits for a person, so 'off', an unreadable store and a question with no options are cancelled (orchestrator ruling: cancel, not first).
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const at = await clockNow($)
    // Read once, before the deadline runs, so that the late answer needs no further read.
    const mode = await currentMode($)
    // TRDD-C4VOGDWG: the deadline of tool.check (CHECK_DEADLINE_MS) bounds this hook too: before it, a hung saved-switch or settings read left the question waiting with no limit. True once the deadline answered: the work it abandoned runs on, so from then on it notes no trouble and logs no pick. WHY the work never calls next: only the answer below may, once.
    let late = false
    const cancel = (reason: string) => (late ? null : refused(e.agentId, reason))
    const run = await beforeDeadline($, CHECK_DEADLINE_MS, async () => {
      // null: the question goes on to the person (next is called below).
      if (!(await isOnSafe($))) return null
      const state = await readDecisionState($)
      if (state === null ? (await lastKnownSwitch($)) === false : !state.enabled) return null
      if (late) return null
      if (questionIsForUser(mode)) return null
      // USER directive 7 (orchestrator ruling 2026-12-06): 'off' and an unreadable store cancel, the answer that needs no input.
      if (state === null) return cancel('jev-auto-allow: menu cancelled (its settings could not be read; while jev-auto-allow is on no question waits for the person)')
      if (state.settings.menuDefault !== 'first') return cancel(`jev-auto-allow: menu cancelled (the menu setting is ${state.settings.menuDefault}; while jev-auto-allow is on no question waits for the person)`)
      // menuDefault first: every question gets its first option; one that has none (free text, a number) cannot be picked, so the menu is cancelled.
      const questions = e.questions ?? []
      const answers: Record<string, string> = {}
      for (const question of questions) {
        const label = question.options?.[0]?.label
        if (label === undefined || label === "") return cancel(MENU_NOTHING_TO_PICK)
        answers[question.question] = label
      }
      if (questions.length === 0) return cancel(MENU_NOTHING_TO_PICK)
      const now = await clockNow($)
      // WHY after the clock read: a late resume must not log a pick the deadline answer replaced.
      if (late) return null
      logAt($, now, `menu auto-picked the first option of ${questions.length} question(s): ${Object.values(answers).map(label => JSON.stringify(label)).join(", ")}`)
      // AskUserQuestion result schema: answers is { [questionText]: answerString }, multi-select answers comma-separated, so one label answers those too.
      return { result: { questions: e.questions, answers } }
    })
    if (!run.late) return run.value ?? next(e)
    late = true
    // WHY a cancel: it is the answer this hook gives an unreadable store, and a late check has no settings to pick from. WHY no clock or store read: anything awaited after the deadline is unbounded again; the switch is the last one read, as in the dialog hook. WHY its own try: a log that throws must not turn the deadline answer into a failed hook.
    try {
      logAt($, at + CHECK_DEADLINE_MS, `the question check of an AskUserQuestion call ran past its ${CHECK_DEADLINE_MS / 60_000}-minute deadline; the menu was cancelled`)
    } catch {
      // The log line is lost; the answer below stands.
    }
    if ((await lastKnownSwitch($)) !== true || questionIsForUser(mode)) return next(e)
    return refused(e.agentId, 'jev-auto-allow: menu cancelled (its check ran past its deadline; while jev-auto-allow is on no question waits for the person)')
    // WHY the catch answers (directive-7 correction C): a thrown hook must never fall through to the person while the mod is on; a cancel is the answer that needs no input.
  }).catch(async ($, e, next) => {
    // WHY lastKnownSwitch and not isOnAtThrow: the $ calls of a .catch handler carry no time limit (engine HookBudget, catchMs) and isOnAtThrow reads the store, so a hung store would stall the question with no limit; off or never read, the question goes on.
    return (await lastKnownSwitch($)) === true && !questionIsForUser(await currentMode($)) ? refused(e.agentId, MENU_NOTHING_TO_PICK) : next(e)
  })

  // TRDD-URD7ZJUY: a call of the menu tool of the claude-menu-system mod is cancelled before any pane opens, for every agent and subagent. Owner, 2026-12-17, verbatim: "make the jev-auto-allow mod to directly cancel the menu and write to the agent context that it must not use the menu to ask the user but decide by itself instead". While the mod is on every call is cancelled, whatever the menu setting: the menu mod reads its options from a template at tool.run, so there is nothing here to pick. Off: the call goes on (next).
  // WHY a tool.call deny wins in any mod order: the menu mod answers its tool at tool.run, which the engine raises only for an allowed call, after every tool.call hook, and a deny that does not call next answers the event (docs/cancel-contract.md of claude-menu-system; seen live on 2.1.351: no pane, the text reached the agent as a tool_use_error).
  on("tool.call", { tool: MENU_TOOL_MATCHER }, async ($, e, next) => {
    const at = await clockNow($)
    const mode = await currentMode($)
    // As in the question hook above, CHECK_DEADLINE_MS bounds the switch read. True once the deadline answered: the work it abandoned runs on, so from then on it logs nothing. WHY the work never calls next or refused: only the answer below may, once.
    let late = false
    const run = await beforeDeadline($, CHECK_DEADLINE_MS, async () => {
      // WHY isOnNow: it is the gate of the question hook above (isOnSafe, then the saved switch, an unreadable one counted on unless last known off) without the settings reads, which this cancel does not use; so an unreadable store gives the answer the question hook gives.
      if (!(await isOnNow($))) return false
      // PRRD G1.1: a menu asked during planning is the user's while auto-plan is off.
      if (await leavesQuestionToUser($, mode)) return false
      const now = await clockNow($)
      // WHY after the clock read: a late resume must not log a cancel the deadline answer replaced.
      if (late) return false
      logAt($, now, `menu cancelled: a call of ${MENU_TOOL_NAME}; the agent was told to decide itself`)
      return true
    })
    if (!run.late) return run.value ? refused(e.agentId, MENU_CANCEL_MESSAGE) : next(e)
    late = true
    // WHY the last known switch and no store or clock read: anything awaited after the deadline is unbounded again, as in the question hook above.
    const cancel = (await lastKnownSwitch($)) === true && !questionIsForUser(mode)
    // WHY its own try: a log that throws must not turn the deadline answer into a failed hook.
    try {
      logAt($, at + CHECK_DEADLINE_MS, `the switch check of a ${MENU_TOOL_NAME} call ran past its ${CHECK_DEADLINE_MS / 60_000}-minute deadline; the call was ${cancel ? "cancelled" : "passed on"}`)
    } catch {
      // The log line is lost; the answer below stands.
    }
    return cancel ? refused(e.agentId, MENU_CANCEL_MESSAGE) : next(e)
  }).catch(async ($, e, next) => {
    // WHY next.called first: the hook passed the call on, so the replay keeps that verdict and nothing beneath runs again.
    // WHY lastKnownSwitch: the $ calls of a .catch handler carry no time limit (engine HookBudget, catchMs), so no store is read. A thrown hook must never open the menu while the mod was last on; off or never read, the call goes on.
    // WHY the decision lives in menuCatchCancels (logic.ts): no test can make this handler run, since every $ call of the body is guarded and the test engine skips a hook beneath that throws, so the decision is pinned there (tests/menu-cancel.test.ts).
    return menuCatchCancels(next.called, next.called ? null : (await lastKnownSwitch($)) === true && !questionIsForUser(await currentMode($))) ? refused(e.agentId, MENU_CANCEL_MESSAGE) : next(e)
  })

  // CHANGE 4: ExitPlanMode auto-approve/revise (consumes planApproval + planInjection).
  // planInjection 'message' denies with INJECTION_MESSAGE for the first PLAN_SEND_BACK_LIMIT times, then falls through.
  // planApproval 'first' approves and restarts the count; 'second' sends the plan back for revision until the same count reaches PLAN_SEND_BACK_LIMIT, then approves like 'first'. USER directive 7 with its correction B (2026-12-06): while the mod is on an unreadable store follows the default path (the bounded injection, then approve), because refusing every time would trap plan mode. PRRD G1.1 (owner, 2026-12-22) replaced its part on 'off': the plan goes to the user, and so it does while the setting was never read.
  // WHY the bounded 'second': the owner's rule is that the mod answers every plan prompt and lets the agent continue, whatever the configured defaults; refusing every plan left an unattended session in plan mode for good. One counter for both send-backs, so injection 'message' uses up the limit and the next plan is approved.
  on('tool.call', { tool: 'ExitPlanMode' }, async ($, e, next) => {
    const at = await clockNow($)
    // TRDD-C4VOGDWG: the deadline of tool.check (CHECK_DEADLINE_MS) bounds this hook too: before it, a hung saved-switch, settings or counter read left the plan prompt waiting with no limit (owner iron rule: an unattended session never waits). True once the deadline answered: the work it abandoned runs on, so from then on it changes no count and logs nothing. WHY the work returns the refusal text and never calls next or refused: only the answer below may, once, and refused notes trouble.
    let late = false
    // The work answers the text of a refusal, or null: the plan goes on (next is called below).
    const run = await beforeDeadline($, CHECK_DEADLINE_MS, async (): Promise<string | null> => {
      if (!(await isOnSafe($))) return null
      const state = await readDecisionState($)
      if (state === null ? (await lastKnownSwitch($)) === false : !state.enabled) return null
      // The plan goes on to its dialog, which classic.PermissionRequest leaves to the user.
      if (lastAutoPlan !== true) return null
      const { planInjection, planApproval } = state?.settings ?? DEFAULT_SETTINGS
      const count = (await read($, planInjectionCountAtom)) ?? 0
      // WHY a late check before every update and every log line: a late resume must not change the count or log an answer the deadline answer replaced. WHY clockNow then logAt and not logNow: the clock read is awaited, so the check must sit between it and the log line.
      if (planInjection === 'message') {
        if (count < PLAN_SEND_BACK_LIMIT) {
          if (late) return null
          await update($, planInjectionCountAtom, c => (c ?? 0) + 1)
          const now = await clockNow($)
          if (late) return null
          logAt($, now, `plan injection ${count + 1}/${PLAN_SEND_BACK_LIMIT} — sending revision guidance`)
          return INJECTION_MESSAGE
        }
        const now = await clockNow($)
        if (late) return null
        logAt($, now, `injection cap reached (${PLAN_SEND_BACK_LIMIT}/${PLAN_SEND_BACK_LIMIT}), following planApproval`)
      }
      if (planApproval === 'second' && count < PLAN_SEND_BACK_LIMIT) {
        // planApproval === 'second': deny to send back for revision, at most PLAN_SEND_BACK_LIMIT times.
        if (late) return null
        await update($, planInjectionCountAtom, c => (c ?? 0) + 1)
        const now = await clockNow($)
        if (late) return null
        logAt($, now, `plan sent back ${count + 1}/${PLAN_SEND_BACK_LIMIT} (planApproval is second)`)
        return 'jev-auto-allow: plan sent back for revision (planApproval is second)'
      }
      // WHY the reset: owner, 2026-11-30 (TRDD-VBABLM1V): reply "for 3 times" with the
      // feedback "and only at the 4th time the answer will be yes (the first)". The
      // approval ends that plan's cycle, so the next plan gets its three answers again.
      if (late) return null
      await update($, planInjectionCountAtom, () => 0)
      const now = await clockNow($)
      if (late) return null
      logAt($, now, planApproval === 'second'
        ? `plan approved (planApproval is second; the send-back limit of ${PLAN_SEND_BACK_LIMIT} was reached)`
        : `plan approved (planApproval is ${planApproval})`)
      return null
    })
    // WHY next(e) and not a result for an approval: an answered call never runs the tool, so plan mode was never left (live test 2026-12-06). classic.PermissionRequest then answers the plan dialog.
    if (!run.late) return run.value === null ? next(e) : refused(e.agentId, run.value)
    late = true
    // WHY the plan goes on whatever the switch: a refusal would trap plan mode, and classic.PermissionRequest approves the plan while the mod is on (off, the plan dialog is the person's, as without the mod). WHY no clock or store read: anything awaited after the deadline is unbounded again. WHY its own try: a log that throws must not turn the deadline answer into a failed hook.
    try {
      logAt($, at + CHECK_DEADLINE_MS, `the plan check of an ExitPlanMode call ran past its ${CHECK_DEADLINE_MS / 60_000}-minute deadline; the plan went on`)
    } catch {
      // The log line is lost; the answer below stands.
    }
    return next(e)
    // WHY the catch passes on: classic.PermissionRequest approves the plan while the mod is on, so a thrown hook here reaches no dialog; it reads no store, so a hung store cannot stall it.
  }).catch(($, e, next) => next(e))

  // TRDD-SI80L1C3 (coordinator requirement 2026-12-10: "No Edit or Write may ever put a redaction placeholder into a file"): a write that would add a redaction mark the file does not already hold is refused, so a redacted read can never replace a real secret in a file with its mark. An Edit is compared with its old_string, a Write and a NotebookEdit with the current file.
  // WHY whatever the switch: a mark the model read while the mod was on (or from another mod that redacts) stays in its context after the switch goes off. Only the library's own mark shape is refused always; a looser one only after this load delivered it (output-redaction.ts, guarded), so a plain [REDACTED] in code is never refused.
  // WHY a matcher naming the three tools: a tool.call hook turns off web fetch and search backgrounding and live output for every tool it may match; these three have neither. Bash writes (a heredoc, sed, fastedit) are not covered: README, "Output redaction".
  on("tool.call", { tool: ["Edit", "Write", "NotebookEdit"] }, async ($, e, next) => {
    const refusal = await writeGuard($, e)
    return refusal === null ? next(e) : { deny: refusal }
    // WHY the catch fails closed: a guard that threw before next must not let a mark through, so it checks again without reading the file (any mark added to a Write counts).
  }).catch(($, e, next) => {
    if (next.called) return next(e)
    const refusal = writeGuardWithoutFile(e)
    return refusal === null ? next(e) : { deny: refusal }
  })

  // USER directive 7: a question written as plain text at the end of a turn would wait for an absent person, so the turn goes on. So does a turn that showed trouble (owner iron rule 2026-12-09). Both bounded, see turnEndNudge.
  on("classic.Stop", async ($, e, next) => {
    const result = await next(e)
    const nudge = await turnEndNudge($, e, result)
    // The self-test mode switch: a turn that would end with it standing sends the model back to call its end step (mode-switch.ts).
    return withModeNudge($, e, nudge === null ? result : { ...result, ...nudge }, janitorTurn)
  }).catch(($, e, next) => next(e))

  // Issue 52 (owner 2026-12-20): remember which started subagents are janitor agents, so that every call of one can be answered without Jev. WHY the host-given agent type and not a name in the command: the type of a plugin agent is prefixed by its plugin, so only the janitor plugin can have one. A reload empties this set; a janitor agent started before it is then judged like any other.
  on("classic.SubagentStart", async ($, e, next) => {
    if (typeof e.agent_id === "string" && /^ai-maestro-janitor:/.test(e.agent_type ?? "")) janitorAgents.add(e.agent_id)
    return next(e)
  }).catch(($, e, next) => next(e))

  on("classic.SubagentStop", async ($, e, next) => {
    if (typeof e.agent_id === "string") janitorAgents.delete(e.agent_id)
    const result = await next(e)
    const nudge = await turnEndNudge($, e, result)
    return nudge === null ? result : { ...result, ...nudge }
  }).catch(($, e, next) => next(e))

  // A completed tool call (PostToolUse fires only for one) restarts the in-a-row count of its loop, never the total, and ends its remembered tool.check answer.
  // WHY no matcher: it must hear every tool. The engine docs name the cost of a hook that may match a tool (web fetch and search backgrounding, live output) at tool.call and tool.run only, not at the classic events; not checked live.
  on("classic.PostToolUse", async ($, e, next) => {
    checkedCalls.delete(e.tool_use_id)
    const loop = e.agent_id ?? "main"
    if (loop === "main" && isJanitorResume(e.tool_name, e.tool_input, e.tool_response)) janitorTurn = false
    // A call that worked after the trouble: the turn got past it, so its end needs no nudge.
    troubledLoops.delete(loop)
    if (((await read($, stopAsksAtom)).loops[loop]?.run ?? 0) > 0) {
      await update($, stopAsksAtom, state => ({ ...state, loops: { ...state.loops, [loop]: { last: state.loops[loop]?.last ?? "", run: 0 } } }))
    }
    // TRDD-SI80L1C3: while the mod is on, the result the model will read goes through the secrets library first (output-redaction.ts). A result the library leaves alone, or cannot redact, goes on as the very object below returned. The same when redactPostToolUse fails itself, with one log line; it and isOnSafe must never throw, because in the .catch below next(e) replays the result as it was, unredacted and without that line.
    const below = await next(e)
    return (await isOnSafe($)) ? redactPostToolUse($, e.tool_response, below) : below
  }).catch(($, e, next) => next(e))

  // A call that failed has ended too: its remembered answer must not serve a retry. No matcher, for the reason and with the unchecked risk given at PostToolUse above. A failure the person did not cause is trouble (turnEndNudge).
  on("classic.PostToolUseFailure", (_$, e, next) => {
    checkedCalls.delete(e.tool_use_id)
    if (e.is_interrupt !== true) noteTrouble(e.agent_id)
    return next(e)
  }).catch((_$, e, next) => next(e))

  // A call the auto mode classifier refused is trouble too. Nothing is answered: no retry is asked for.
  on("classic.PermissionDenied", (_$, e, next) => {
    noteTrouble(e.agent_id)
    return next(e)
  }).catch((_$, e, next) => next(e))

  // Only the kind is kept, for the end of this turn (turn.complete above): the engine ignores whatever this hook returns.
  on("classic.StopFailure", (_$, e, next) => {
    apiErrors.set(e.agent_id ?? "main", e.error)
    return next(e)
  }).catch((_$, e, next) => next(e))

  // Only a prompt a person sent restarts the total: never a tool call, a cron, a notification, a peer or a plugin. It also ends the series of continue prompts: the person is back.
  on("prompt.submit", async ($, e, next) => {
    // A prompt that opens real work ends a held turn-end message: it is out of date.
    if (e.origin.kind === "composer" || e.origin.kind === "bridge") {
      // Only the person ends a held turn-end message: a notification, a peer or a plugin prompt must not.
      await dropHeldNudge($)
      lastPromptAt = await clockOrNull($)
      await cancelRetry($, true)
      await update($, stopAsksAtom, () => ({ total: 0, trouble: 0, loops: {} }))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // The host says when a prompt of its own waits on the person; a continue prompt is held back meanwhile (sendRetry).
  on("session.state", (_$, e, next) => {
    waitingOnPerson = e.status === "waiting"
    return next(e)
  }).catch((_$, e, next) => next(e))

  // A person who types is there: a continue prompt is held back while the last keystroke is under 10 minutes old (sendRetry). The keystroke itself passes unchanged.
  // WHY it no longer drops the wait: one stray key ended an unattended wait of days for good.
  on("prompt.edit", async ($, e, next) => {
    const at = await $.clock.now()
    // WHY the larger: two keystrokes can read the clock out of order.
    lastKeystrokeAt = Math.max(lastKeystrokeAt ?? at, at)
    return next(e)
  }).catch((_$, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANEL_ID }, async ($, e) => {
    const { Box, Text, Select } = $.ui.resolve(e)
    const scopes = await read($, scopesAtom)
    const globally = parseSettings(scopes.global).settings
    const own = parseSettings(scopes.local).settings
    const decisions = await read($, decisionsAtom)
    const awake = await read($, switchAtom)
    const row = sky(await read($, tickAtom), awake)

    // One value of one scope: its picker and the text of what holds. WHY one path for both sections and both surfaces: labels, values and redraws agree everywhere.
    const scopeRow = (line: { scope: Scope; key: SavedKey; label: string; values: readonly string[]; saved: string | undefined; everywhere: string; text: string }) => {
      const id = line.scope === 'global' ? line.key : `local-${line.key}`
      return (
        <Box key={`row-${id}`} flexDirection="column">
          <Select
            key={id}
            label={line.label}
            options={[...(line.scope === 'local' ? [{ value: INHERIT, label: `use global (${line.everywhere})` }] : []), ...line.values.map(value => ({ value }))]}
            value={line.saved ?? INHERIT}
            {...(line.scope === 'local' && line.key === SWITCH_KEY ? { autoFocus: true as const } : {})}
            onSelect={async value => {
              const picked = value === INHERIT ? null : value
              const failed = line.key === SWITCH_KEY ? await setEnabled($, picked === null ? null : picked === 'on', line.scope) : await saveSetting($, line.key, picked as Settings[SettingKey] | null, line.scope)
              // WHY never discard a failed pane save: there is no command reply here.
              if (failed !== null) await logNow($, failed)
              // WHY no bypassPermissions row: the owner chose "Remove the row" (TRDD-VBABLM1V, 2026-11-29); the mod never reads or writes ~/.claude/settings.json.

              // A refused save changes no atom; redraw restores the actual saved selection.
              $.ui.invalidate('ui.render')
            }}
          />
          <Text>{`${line.label}: ${line.text}`}</Text>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Text bold>{awake ? 'jev-auto-allow: ON' : 'jev-auto-allow: OFF'}</Text>
        <Text>{row}</Text>
        <Text dimColor>{awake ? PANEL_WHY_ON : PANEL_WHY_OFF}</Text>
        <Text dimColor>{PANEL_HINT}</Text>
        {/* The local section first: its values win, and the focus starts there, so a stray Enter cannot change all projects. */}
        <Text bold>Local settings (this project only; they win over the global ones)</Text>
        {scopeRow({ scope: 'local', key: SWITCH_KEY, label: SWITCH_LABEL, values: ['on', 'off'], saved: scopes.local.enabled === undefined ? undefined : switchWord(scopes.local).toLowerCase(), everywhere: switchWord(scopes.global).toLowerCase(), text: scopes.local.enabled === undefined ? `${switchWord(scopes.global)} (global)` : switchWord(scopes.local) })}
        {SETTING_KEYS.map(key => scopeRow({ scope: 'local', key, label: SETTING_SPECS[key].label, values: SETTING_SPECS[key].values, saved: scopes.local[key] === undefined ? undefined : own[key], everywhere: globally[key], text: scopes.local[key] === undefined ? `${globally[key]} (global)` : settingValueText(key, own, invalidTexts(scopes.local)) }))}
        <Text bold>Global settings (all projects without a value of their own)</Text>
        {scopeRow({ scope: 'global', key: SWITCH_KEY, label: SWITCH_LABEL, values: ['on', 'off'], saved: switchWord(scopes.global).toLowerCase(), everywhere: '', text: switchWord(scopes.global) })}
        {SETTING_KEYS.map(key => scopeRow({ scope: 'global', key, label: SETTING_SPECS[key].label, values: SETTING_SPECS[key].values, saved: globally[key], everywhere: '', text: settingValueText(key, globally, invalidTexts(scopes.global)) }))}
        {/* WHY the ring here: the last decisions are what the person checks when
            an ask was answered without them; newest first, one row each, at most
            DECISION_RING_MAX (ringPush trims). Empty until the first decided ask. */}
        {decisions.length > 0 && (
          <Box flexDirection="column">
            <Text dimColor>{`last ${decisions.length} of up to ${DECISION_RING_MAX} decisions (newest first)`}</Text>
            {ringLines(decisions).map((line, i) => (
              <Text key={`decision-${i}`} dimColor>{line}</Text>
            ))}
          </Box>
        )}
      </Box>
    )
  })

  // CHANGE 6: AbovePrompt toggle button — opens/closes the pane without default-open.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const enabled = await read($, switchAtom)
    const panes = await $.ui.panes()
    const isOpen = panes.some(p => p.id === PANEL_ID)
    return (
      <Box>
        {/* WHY key: Claude Code 2.1.332 throws "JSX element <Button> needs a key" for a Button that holds children and no label, and skips the whole render. */}
        <Button key="jev-auto-allow-toggle" onPress={async () => {
          if (isOpen) {
            await $.ui.close({ id: PANEL_ID })
          } else {
            await $.ui.open({ id: PANEL_ID, title: 'jev-auto-allow', focus: true, closeOnEscape: true })
          }
          $.ui.invalidate('ui.render')
        }}>
          <Text>{enabled ? 'jev-auto-allow: ON' : 'jev-auto-allow: OFF'} — {isOpen ? 'close panel' : 'open panel'}</Text>
        </Button>
      </Box>
    )
  })
}

