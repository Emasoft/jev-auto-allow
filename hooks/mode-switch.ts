import { atom, read, update } from "claude-code"
import type { EngineInterface } from "claude-code"
import { logNow } from "./log.js"

// The self-test's permission mode switch (USER 2026-12-11: "the self test must be executed in manual mode
// (ask mode) ... change mode programmatically from the original one of the user (whatever it was) to the
// manual approval mode, and after the test concluded, set it back to the original mode").
//
// WHY a tool the model calls and a PermissionRequest answer: a mod can set the permission mode only as
// `updatedPermissions: [{ type: "setMode" }]` on a classic.PermissionRequest allow (engine types:
// PermissionRequestDecision, PermissionUpdate). Nothing on `$` sets it ($.state.set refuses the engine's
// values), and a mod's own $.tool.call consults no PermissionRequest hook. So the self-test calls this tool,
// tool.check makes its call a hook ask (a person's ask, which a PermissionRequest hook answers in every
// mode, ToolCheckResult.plugin), and the PermissionRequest hook answers it with the mode change.
// The hooks live in register.tsx (one hook without a matcher per event per module, and `$` may be passed
// only to functions declared in the module's own files); they call the functions here.
//
// WHY it can never loosen on the model's word: the tool takes no mode. "start" only goes from a looser mode
// (Accept edits, Auto, Bypass permissions) to Manual, and records the mode it left as the engine reported it.
// "end" only goes from Manual back to that recorded mode, once. Plan and dontAsk are not left: Manual is
// looser than both while this mod answers the asks. A change the user makes by hand drops the record.

export const MODE_TOOL_NAME = "self_test_mode"
export const MODE_TOOL = "mcp__jev-auto-allow__self_test_mode"
export const MANUAL = "default"
// The modes Manual is stricter than, so the only ones "start" leaves.
export const LOOSER_MODES = ["acceptEdits", "auto", "bypassPermissions"] as const
export type SavedMode = (typeof LOOSER_MODES)[number]
export type ModeAction = "start" | "end"
// saved: the mode before the switch; phase: "armed" while the session should go back to it, "restoring"
// once the way back was answered; nudges: how often a turn end sent the model back to call "end";
// told: whether the user was told that the way back is still pending.
export type ModeRecord = { saved: SavedMode; phase: "armed" | "restoring"; nudges: number; told: boolean }

// WHY 3: one per stop cycle (stop_hook_active), and never a loop over the whole session.
export const MODE_NUDGE_MAX = 3

const NAMES: Record<string, string> = {
  default: "Manual",
  acceptEdits: "Accept edits",
  auto: "Auto",
  bypassPermissions: "Bypass permissions",
  plan: "Plan",
  dontAsk: "Don't ask",
}

// "Auto (auto)": the name the footer shows, then the value settings and hooks use.
export function modeName(mode: string | null): string {
  if (mode === null) return "an unknown mode"
  const name = NAMES[mode]
  return name === undefined ? `"${mode}"` : `${name} (${mode})`
}

export function isSavedMode(mode: string | null): mode is SavedMode {
  return mode !== null && (LOOSER_MODES as readonly string[]).includes(mode)
}

export function actionOf(input: unknown): ModeAction | null {
  const action = input !== null && typeof input === "object" ? (input as { action?: unknown }).action : undefined
  return action === "start" || action === "end" ? action : null
}

// The mode from the two places that report it; null when neither does or they disagree.
// WHY null on a disagreement: a mode switch made on a wrong reading could loosen; no switch never does.
export function reconcileMode(engine: unknown, hint: unknown): string | null {
  const a = typeof engine === "string" && engine !== "" ? engine : null
  const b = typeof hint === "string" && hint !== "" ? hint : null
  if (a !== null && b !== null && a !== b) return null
  return a ?? b
}

export const ASK_REASON = "jev-auto-allow self-test: permission mode switch (the mod answers this itself)"
export const BAD_ACTION = "self_test_mode takes action start or end."
export const MAIN_ONLY = "Only the main conversation may switch the permission mode, not a subagent."
export const OFF_REASON =
  "jev-auto-allow is off, so the self-test does not switch to Manual mode: there every ask would wait for the user. Tell the user to turn it on with /jev-auto-allow on."
export const FAILED_REASON = "jev-auto-allow could not handle the permission mode switch (an internal error), so the mode was not changed."
export const UNKNOWN_REASON = "The permission mode could not be read, so it was not changed. Do not run the self-test steps; report the self-test as INCONCLUSIVE."
export const RECORD_FAILED_REASON = "jev-auto-allow could not save the mode to go back to, so it did not change the mode. Do not run the self-test steps; report the self-test as INCONCLUSIVE."

export function stricterReason(mode: string): string {
  return `The session is in ${modeName(mode)} mode, and Manual mode would loosen it, so the mode was not changed. The self-test switches only from Manual, Accept edits, Auto or Bypass permissions mode. Do not run its steps; tell the user to switch to Manual mode (Shift+Tab) and run it again.`
}

export function standingReason(record: ModeRecord, mode: string): string {
  return `A self-test switch already stands (before it the session was in ${modeName(record.saved)} mode), but the session is now in ${modeName(mode)} mode, so nothing was changed. Call self_test_mode with action end first.`
}

export type StartPlan = { kind: "refuse"; reason: string } | { kind: "keep" } | { kind: "switch"; saved: SavedMode }

// What "start" does at the permission request. A record already armed is never written again: a second
// start must not replace the mode to go back to with Manual.
export function planStart(mode: string | null, record: ModeRecord | null): StartPlan {
  if (mode === null) return { kind: "refuse", reason: UNKNOWN_REASON }
  if (record !== null && record.phase === "armed") return mode === MANUAL ? { kind: "keep" } : { kind: "refuse", reason: standingReason(record, mode) }
  if (mode === MANUAL) return { kind: "keep" }
  if (isSavedMode(mode)) return { kind: "switch", saved: mode }
  return { kind: "refuse", reason: stricterReason(mode) }
}

export type EndPlan = { kind: "refuse"; reason: string } | { kind: "none" } | { kind: "drop" } | { kind: "restore"; saved: SavedMode }

// What "end" does at the permission request: go back only from Manual, the mode "start" set. Any other mode
// was chosen by hand after the switch, so the record is dropped and the mode left alone.
export function planEnd(mode: string | null, record: ModeRecord | null): EndPlan {
  if (record === null || record.phase !== "armed") return { kind: "none" }
  if (mode === null) return { kind: "refuse", reason: "The permission mode could not be read, so it was not changed back." }
  return mode === MANUAL ? { kind: "restore", saved: record.saved } : { kind: "drop" }
}

export type Report = { text: string; clear: boolean; log: string | null }

// What the model reads from "start" once the call runs: the mode as it stands then, never as assumed.
export function startReport(mode: string | null, record: ModeRecord | null): Report {
  const armed = record !== null && record.phase === "armed" ? record : null
  if (mode === MANUAL && armed !== null) {
    return { text: `Manual mode is on for the self-test. Before it the session was in ${modeName(armed.saved)} mode. Run the steps, then call self_test_mode with action end as the last step, also when a step is denied or fails.`, clear: false, log: null }
  }
  if (mode === MANUAL) {
    return { text: "Manual mode is on for the self-test: the session was already in it, so nothing will be changed back. Still call self_test_mode with action end as the last step.", clear: false, log: null }
  }
  if (armed !== null && mode === null) {
    // WHY the record is kept: the switch may have landed, and only the mode could not be read; "end" goes back
    // only once the mode reads Manual, so keeping it never loosens.
    return {
      text: `The permission mode cannot be read after the switch; before the self-test it was in ${modeName(armed.saved)} mode. Do not run the self-test steps; call self_test_mode with action end now and report the self-test as INCONCLUSIVE.`,
      clear: false,
      log: `self-test: the permission mode cannot be read after the switch; before the self-test it was in ${modeName(armed.saved)} mode`,
    }
  }
  if (armed !== null) {
    // WHY the saved mode in both: the record is cleared here, so this is the last place that names the mode the
    // session was in (USER: if restoring is impossible, tell the user which mode they were in).
    return {
      text: `The switch to Manual mode did not take effect: the session is in ${modeName(mode)} mode, and before the self-test it was in ${modeName(armed.saved)} mode. Do not run the self-test steps; report the self-test as INCONCLUSIVE.`,
      clear: true,
      log: `self-test: the switch to Manual mode did not take effect; the session is in ${modeName(mode)} mode, and before the self-test it was in ${modeName(armed.saved)} mode. If the session is in Manual mode, press Shift+Tab to go back to it.`,
    }
  }
  return { text: `The session is in ${modeName(mode)} mode, not Manual. Do not run the self-test steps; report the self-test as INCONCLUSIVE.`, clear: false, log: null }
}

// What the model reads from "end" once the call runs.
export function endReport(mode: string | null, record: ModeRecord | null): Report {
  if (record === null) return { text: `Nothing to change back: the session is in ${modeName(mode)} mode.`, clear: false, log: null }
  if (record.phase === "armed") {
    return { text: `The mode was not changed back yet: the session is in ${modeName(mode)} mode, and before the self-test it was in ${modeName(record.saved)} mode.`, clear: false, log: null }
  }
  if (mode === record.saved) return { text: `The session is back in ${modeName(record.saved)} mode, where it was before the self-test.`, clear: true, log: null }
  return {
    text: `The mode could not be changed back: the session is in ${modeName(mode)} mode, and before the self-test it was in ${modeName(record.saved)} mode. Tell the user to press Shift+Tab until the mode reads ${modeName(record.saved)}.`,
    clear: true,
    log: `self-test: the mode could not be changed back: the session is in ${modeName(mode)} mode; before the self-test it was in ${modeName(record.saved)} mode. Press Shift+Tab to go back to it.`,
  }
}

export function pendingText(record: ModeRecord): string {
  return `self-test: the session is still in Manual mode; before the self-test it was in ${modeName(record.saved)} mode. It goes back when the model calls the self-test end step, which the mod asks for at the next turn end; press Shift+Tab to go back now.`
}

export function giveUpText(record: ModeRecord): string {
  return `self-test: the mode was not changed back after ${MODE_NUDGE_MAX} requests to the model, so the mod stops acting on the switch. The session stays in Manual mode; before the self-test it was in ${modeName(record.saved)} mode. Press Shift+Tab to go back to it.`
}

export const END_NUDGE = `Before you stop: the jev-auto-allow self-test switched the session to Manual mode. Call ${MODE_TOOL} with action end now (load it with ToolSearch first if it is deferred), so the session goes back to the mode it was in, then finish.`

const MODE_TOOL_DESCRIPTION =
  "For the jev-auto-allow self-test only; call it only when that skill says so. action start: switches the session from Accept edits, Auto or Bypass permissions mode to Manual mode and remembers the mode it left (from Manual it changes nothing; from Plan or Don't ask it refuses). action end: switches back to the remembered mode, only while the session is still in Manual mode. The result says the mode the session is in."

// ===== hooks =====

const modeSwitchAtom = atom({ plugin: "jev-auto-allow", key: "modeSwitch" } as const, null)

async function engineMode($: EngineInterface): Promise<unknown> {
  try {
    return (await $.state.get({ plugin: "engine", key: "mode" })).value
  } catch {
    return undefined
  }
}

export async function currentMode($: EngineInterface, hint?: unknown): Promise<string | null> {
  return reconcileMode(await engineMode($), hint)
}

async function writeRecord($: EngineInterface, value: ModeRecord | null): Promise<boolean> {
  try {
    await update($, modeSwitchAtom, () => value)
    return true
  } catch {
    return false
  }
}

async function readRecord($: EngineInterface): Promise<ModeRecord | null> {
  try {
    return await read($, modeSwitchAtom)
  } catch {
    return null
  }
}

function setMode(mode: SavedMode | typeof MANUAL) {
  return { type: "setMode" as const, mode, destination: "session" as const }
}

function deny(message: string) {
  return { decision: { behavior: "deny" as const, message } }
}

function allow(input: unknown, mode?: SavedMode | typeof MANUAL) {
  const updatedInput = (input !== null && typeof input === "object" ? input : {}) as Record<string, unknown>
  // WHY updatedInput as well: the same shape as the live-tested plan approval (register.tsx, exitPlan).
  return { decision: mode === undefined ? { behavior: "allow" as const, updatedInput } : { behavior: "allow" as const, updatedInput, updatedPermissions: [setMode(mode)] } }
}

// The permission request of the mode tool (register.tsx), answered here always: it never reaches the person (the user is away).
export async function answerModeRequest($: EngineInterface, e: { tool_input: unknown; permission_mode?: string; agent_id?: string }, isOn: boolean) {
  const action = actionOf(e.tool_input)
  if (action === null) return deny(BAD_ACTION)
  if (e.agent_id !== undefined) return deny(MAIN_ONLY)
  const mode = await currentMode($, e.permission_mode)
  const record = await readRecord($)
  if (action === "start") {
    if (!isOn) return deny(OFF_REASON)
    const plan = planStart(mode, record)
    if (plan.kind === "refuse") return deny(plan.reason)
    if (plan.kind === "keep") return allow(e.tool_input)
    // WHY the record first: a switch made without the mode to go back to could not be undone.
    if (!(await writeRecord($, { saved: plan.saved, phase: "armed", nudges: 0, told: false }))) return deny(RECORD_FAILED_REASON)
    await logNow($, `self-test: permission mode ${modeName(plan.saved)} -> Manual (default); it goes back at the end of the test`)
    return allow(e.tool_input, MANUAL)
  }
  const plan = planEnd(mode, record)
  if (plan.kind === "refuse") return deny(plan.reason)
  if (plan.kind === "none") return allow(e.tool_input)
  if (plan.kind === "drop") {
    await writeRecord($, null)
    return allow(e.tool_input)
  }
  // WHY marked before answering: a record still armed after the way back could take the session back again later.
  if (record === null || !(await writeRecord($, { ...record, phase: "restoring" }))) return deny("jev-auto-allow could not record the way back, so the mode was not changed back.")
  await logNow($, `self-test: permission mode Manual (default) -> ${modeName(plan.saved)} (back to the mode before the test)`)
  return allow(e.tool_input, plan.saved)
}

// Registers the mode tool; called from register.tsx's session.start hook (one session.start hook per module).
export async function registerModeTool($: EngineInterface): Promise<void> {
  try {
    const { tool } = await $.tool.register({
      name: MODE_TOOL_NAME,
      title: "jev-auto-allow self-test mode",
      description: MODE_TOOL_DESCRIPTION,
      searchHint: "jev-auto-allow self-test permission mode",
      inputSchema: { type: "object", properties: { action: { type: "string", enum: ["start", "end"] } }, required: ["action"], additionalProperties: false },
    })
    if (tool !== MODE_TOOL) await logNow($, `the self-test mode tool was registered as ${tool}, not ${MODE_TOOL}; the self-test cannot switch the mode`)
  } catch (error) {
    await logNow($, `the self-test mode tool could not be registered: ${String(error)}`)
  }
}

// Called from register.tsx's turn.start hook: a new prompt ends a way back that was answered but never reported.
export async function modeTurnStart($: EngineInterface, e: { agentId?: string; text: string }): Promise<void> {
  try {
    if (e.agentId !== undefined || e.text === "") return
    const record = await readRecord($)
    if (record !== null && record.phase === "restoring") await writeRecord($, null)
  } catch {
    // Nothing to undo: a restoring record does nothing until it is cleared.
  }
}

// Called from register.tsx's turn.complete hook: a main turn that ends with the way back still pending
// (interrupted, an API error, or end never called) tells the user once which mode the session was in.
export async function modeTurnComplete($: EngineInterface, e: { agentId?: string }): Promise<void> {
  try {
    if (e.agentId !== undefined) return
    const record = await readRecord($)
    if (record === null || record.phase !== "armed" || record.told) return
    await writeRecord($, { ...record, told: true })
    await logNow($, pendingText(record))
  } catch {
    // The user is told at the next turn end instead.
  }
}

// Called from register.tsx's classic.Stop hook with the result it is about to return: a turn that would end with
// the switch standing sends the model back to call end, once per stop cycle and MODE_NUDGE_MAX times in all.
// WHY the record is dropped after that: an armed record must not stand for the rest of the session; the user is
// told the mode to go back to, and the mod stops acting on the switch.
export async function withModeNudge<R extends { block?: string; preventContinuation?: boolean }>($: EngineInterface, e: { stop_hook_active: boolean; permission_mode?: string }, result: R, isJanitorTurn: boolean): Promise<R> {
  try {
    if (result.preventContinuation === true || e.stop_hook_active || isJanitorTurn) return result
    const record = await readRecord($)
    if (record === null || record.phase !== "armed") return result
    if ((await currentMode($, e.permission_mode)) !== MANUAL) return result
    if (record.nudges >= MODE_NUDGE_MAX) {
      if (await writeRecord($, null)) await logNow($, giveUpText(record))
      return result
    }
    // Counted before it is sent: a count that cannot be saved must not loop.
    if (!(await writeRecord($, { ...record, nudges: record.nudges + 1 }))) return result
    return { ...result, block: typeof result.block === "string" && result.block !== "" ? `${result.block}\n\n${END_NUDGE}` : END_NUDGE }
  } catch {
    return result
  }
}

// tool.check of the mode tool (register.tsx): why it is refused before any ask, or null when it may be asked.
// isOn: the mod's switch, read by register.tsx (a "start" needs it on: off, every ask in Manual mode would wait for the user).
export function modeCheckRefusal(input: unknown, agentId: string | undefined, isOn: boolean): string | null {
  const action = actionOf(input)
  if (action === null) return BAD_ACTION
  if (agentId !== undefined) return MAIN_ONLY
  if (action === "start" && !isOn) return OFF_REASON
  return null
}

// tool.run of the mode tool (register.tsx): the call runs once allowed, and reports the mode as it now stands.
export async function runModeTool($: EngineInterface, e: unknown): Promise<{ result: string } | { deny: string }> {
  const action = actionOf(e)
  if (action === null) return { deny: BAD_ACTION }
  const mode = await currentMode($)
  const record = await readRecord($)
  const report = action === "start" ? startReport(mode, record) : endReport(mode, record)
  if (report.clear) await writeRecord($, null)
  if (report.log !== null) await logNow($, report.log)
  return { result: report.text }
}

// What a change of the engine mode does to the record: "keep" it; "drop" it, the mode the session went to being
// the one it should go back to, or the way back already answered; or "drop-log", a change by hand to another
// mode while the switch is armed, which the user is told about. Manual mode, the one the switch set, keeps it.
export function changeAction(record: ModeRecord | null, value: unknown): "keep" | "drop" | "drop-log" {
  if (record === null || typeof value !== "string" || value === MANUAL) return "keep"
  if (record.phase === "restoring") return value === record.saved ? "keep" : "drop"
  return value === record.saved ? "drop" : "drop-log"
}

// state.set of the engine mode (register.tsx): a change by hand while the switch is armed means the user took
// over, so the record is dropped and never acted on again.
export async function modeChanged($: EngineInterface, value: unknown): Promise<void> {
  try {
    const record = await readRecord($)
    const action = changeAction(record, value)
    if (action === "keep" || record === null) return
    await writeRecord($, null)
    if (action === "drop-log") {
      await logNow($, `self-test: the permission mode was changed to ${modeName(String(value))} by hand, so the mod will not change it back (before the self-test it was ${modeName(record.saved)} mode)`)
    }
  } catch {
    // A record left armed still needs Manual mode to act, which this change ended.
  }
}
