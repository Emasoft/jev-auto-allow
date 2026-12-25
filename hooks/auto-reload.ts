import { atom, read, update } from "claude-code"
import type { EngineInterface, Timer } from "claude-code"
import { compareSemver } from "./blast-radius.js"
import { logNow } from "./log.js"

// The mod keeps itself current (TRDD-6Q32XYCM). Owner, 2026-12-20, verbatim: "it must not auto-reload the plugins if i install the jev-auto-allow plugin. but once it is loaded, if it detects that the plugin has been updated with a version greater than the current installed one, it should update the plugin to the new version and run the /reload-plugins command."
// Two steps: the installed copy is updated when the marketplace offers a newer version, then the plugins are reloaded when the installed copy is newer than the one this session runs. The second step works alone when Claude Code did the update.
// WHY a first install never reloads: only a loaded copy runs this code, and right after an install the loaded copy is the installed one.
// WHY nothing here can touch a permission decision: every check starts from a timer, never from a hook that answers one, and every failure ends inside check().

const PLUGIN_ID = "jev-auto-allow@emasoft-plugins"
// Where Claude Code keeps the copy it installed from that marketplace: <plugins folder>/cache/<marketplace>/<plugin>/<version>.
// WHY only a copy there acts: a reload brings no newer version to one loaded from another folder (--plugin-dir while developing), so it would cost a reload for nothing. Windows paths do not match, so there the mod does nothing.
const INSTALLED_ROOT = /^(.+)\/cache\/emasoft-plugins\/jev-auto-allow\/[^/]+$/

const CHECK_EVERY_MS = 5 * 60_000
// WHY a wait after a turn: the engine reports the session idle only once the turn end has been handled, and a queued prompt may start the next turn at once.
const AFTER_TURN_MS = 5_000
// The least time between two runs of claude for an update, over all sessions: each one uses the network.
const CLAUDE_EVERY_MS = 60 * 60_000
const CLAUDE_RUN_KEY = "selfUpdateAt"
const REFRESH_TIMEOUT_MS = 2 * 60_000
const UPDATE_TIMEOUT_MS = 5 * 60_000

// The installed version this session already asked a reload for. WHY $.state: it survives the reload itself, which module variables do not, and it ends with the session.
const reloadedForAtom = atom({ plugin: "jev-auto-allow", key: "reloadedFor" } as const, null)

type RunningCopy = { version: string; plugins: string }
// Read once: the folder of a version does not change, and Claude Code removes it 14 days after an update, while this session may still run from it. null: not an installed copy; undefined: not read yet.
let running: RunningCopy | null | undefined
// The version read when this copy was loaded; null: it could not be read. WHY at the start: the files of a copy loaded from a folder can change while it runs.
let loaded: Promise<string | null> | undefined
let checking = false
// Whether the person stopped the last main turn. WHY it matters: after a Stop the engine refuses the commands of a mod until the next input of the person, and the one attempt for a version would be lost.
let stopped = false
let afterTurn: Timer | null = null
// The offered version whose failed update was already logged by this load.
let failedFor: string | null = null
// The version whose reload was already logged as refused after a Stop. WHY: a session that only gets heartbeats tries after each of them, and two lines each time would fill the transcript.
let heldFor: string | null = null

export function resetAutoReload(): void {
  running = undefined
  loaded = undefined
  checking = false
  stopped = false
  afterTurn = null
  failedFor = null
  heldFor = null
}

// The slow check of an idle session. WHY isOn is handed in: the switch lives in register.tsx, which imports this file.
export function startAutoReload($: EngineInterface, isOn: () => Promise<boolean>): void {
  loaded ??= ownVersion($).catch(() => null)
  try {
    $.clock.every(CHECK_EVERY_MS, () => void check($, isOn))
  } catch {
    // Only the check after a turn is left.
  }
}

// Called at the end of a main turn. WHY a timer: $.command.run is refused inside a hook the turn waits on.
export function checkAfterTurn($: EngineInterface, isOn: () => Promise<boolean>, wasStopped: boolean): void {
  stopped = wasStopped
  try {
    afterTurn?.cancel()
    afterTurn = $.clock.after(AFTER_TURN_MS, () => void check($, isOn))
  } catch {
    // The slow check looks again.
  }
}

async function check($: EngineInterface, isOn: () => Promise<boolean>): Promise<void> {
  if (checking) return
  checking = true
  try {
    if (!(await isOn())) return
    if (running === undefined) running = await readRunningCopy($)
    if (running === null) return
    let installed = await installedCopy($, running.plugins)
    if (installed === null) return
    if (compareSemver(installed.version, running.version) <= 0) {
      if (!(await updateInstalled($, running.plugins, installed.version))) return
      installed = await installedCopy($, running.plugins)
      if (installed === null) return
    }
    await reloadOnce($, installed, running.version)
  } catch {
    // WHY no log line: a file being rewritten or a call that failed is looked at again in 5 minutes, and a line each time would fill the transcript. A failed update and a refused reload log their own.
  } finally {
    checking = false
  }
}

async function readRunningCopy($: EngineInterface): Promise<RunningCopy | null> {
  const { realPath } = await $.fs.stat($.plugin.root, { resolve: true })
  const plugins = INSTALLED_ROOT.exec(realPath ?? "")?.[1]
  if (plugins === undefined) return null
  const version = await ownVersion($)
  return version === null ? null : { version, plugins }
}

// The version in the plugin.json of the copy this code was loaded from.
async function ownVersion($: EngineInterface): Promise<string | null> {
  const { version } = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)) as { version?: unknown }
  return typeof version === "string" ? version : null
}

// The line of the status reply that says which version this session runs (TRDD-FHN2E3AB). WHY: on 2026-12-24 a session went on with the old version after a refused reload, and only one log line hours back said so.
// WHY the hint only for a copy from the marketplace: a reload brings no newer version to a copy loaded from another folder. WHY it never throws: the rest of the status must come.
export async function versionLine($: EngineInterface): Promise<string> {
  try {
    if (running === undefined) running = await readRunningCopy($)
    loaded ??= ownVersion($).catch(() => null)
    const version = running?.version ?? (await loaded)
    if (version === null) return "version: unknown"
    const installed = running === null ? null : await installedCopy($, running.plugins).catch(() => null)
    if (installed === null || compareSemver(installed.version, version) <= 0) return `version: ${version}`
    return `version: ${version}; ${installed.version} is installed, and /reload-plugins --force loads it (the next request then reads the whole conversation again at full price)`
  } catch {
    return "version: unknown"
  }
}

type InstalledCopy = { version: string; path: string }
// What Claude Code has installed for this plugin, and only for it, at user scope.
async function installedCopy($: EngineInterface, plugins: string): Promise<InstalledCopy | null> {
  const record = JSON.parse(await $.fs.read(`${plugins}/installed_plugins.json`)) as { plugins?: Record<string, { scope?: unknown; version?: unknown; installPath?: unknown }[]> }
  const entry = record.plugins?.[PLUGIN_ID]?.find(item => item.scope === "user")
  return typeof entry?.version === "string" && typeof entry.installPath === "string" ? { version: entry.version, path: entry.installPath } : null
}

// The version in the local copy of the marketplace list, "" when it names none (compareSemver then calls nothing newer). WHY the local copy: reading it costs no network. Claude Code refreshes it in its own update pass, and updateInstalled does when that is due.
async function offeredVersion($: EngineInterface, plugins: string): Promise<string> {
  const list = JSON.parse(await $.fs.read(`${plugins}/marketplaces/emasoft-plugins/.claude-plugin/marketplace.json`)) as { plugins?: { name?: unknown; version?: unknown }[] }
  const version = list.plugins?.find(item => item.name === "jev-auto-allow")?.version
  return typeof version === "string" ? version : ""
}

// Nothing runs and nobody types: no main turn or open dialog, no agent at work, an empty prompt box.
// WHY the engine is asked and the subagent hooks are not counted: a reload empties a count, and an agent that was killed may never report its stop.
async function isIdle($: EngineInterface): Promise<boolean> {
  if (stopped) return false
  const { state } = await $.session.info()
  if (state?.status !== "idle") return false
  const agents = await $.agent.list()
  if (agents.some(agent => agent.status === "pending" || agent.status === "running" || agent.status === "waiting")) return false
  return (await $.prompt.read()).text === ""
}

// The switches with which a person turns off the automatic plugin updates of Claude Code itself: they hold for this one too.
async function updatesAreOff($: EngineInterface): Promise<boolean> {
  const isSet = (value: string | undefined) => value !== undefined && value !== "" && value !== "0" && value !== "false"
  if (isSet(await $.env.get("FORCE_AUTOUPDATE_PLUGINS"))) return false
  return isSet(await $.env.get("DISABLE_UPDATES")) || isSet(await $.env.get("DISABLE_AUTOUPDATER")) || isSet(await $.env.get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"))
}

// Takes the one run of claude per hour. WHY in $.store with ifVersion: all sessions share it, so ten open sessions start one update and not ten.
async function takeHourlyRun($: EngineInterface): Promise<boolean> {
  const now = await $.clock.now()
  const { value, version } = await $.store.get(CLAUDE_RUN_KEY, { isVersioned: true })
  // WHY the second test: a clock that moved back must not hold the next run off for longer than an hour.
  if (typeof value === "number" && now - value < CLAUDE_EVERY_MS && now >= value) return false
  return (await $.store.set(CLAUDE_RUN_KEY, now, { ifVersion: version })).isSet
}

// WHY full paths first: the Desktop app does not have the PATH of the shell.
async function claudePath($: EngineInterface): Promise<string> {
  const home = await $.env.get("HOME")
  for (const path of [`${home}/.local/bin/claude`, `${home}/.claude/local/claude`, "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]) {
    if (await $.fs.exists(path)) return path
  }
  return "claude"
}

// Updates the installed copy when the marketplace offers a newer version; whether a newer one is installed now.
async function updateInstalled($: EngineInterface, plugins: string, installed: string): Promise<boolean> {
  if (!(await isIdle($)) || (await updatesAreOff($)) || !(await takeHourlyRun($))) return false
  const claude = await claudePath($)
  let offered = await offeredVersion($, plugins)
  if (compareSemver(offered, installed) <= 0) {
    await $.process.run([claude, "plugin", "marketplace", "update", "emasoft-plugins", "--json"], { timeoutMs: REFRESH_TIMEOUT_MS })
    offered = await offeredVersion($, plugins)
    if (compareSemver(offered, installed) <= 0) return false
  }
  // WHY never --yes: without it claude refuses a command the marketplace would run, and no person is here to accept one.
  const outcome = await $.process.run([claude, "plugin", "update", PLUGIN_ID, "--scope", "user", "--json"], { timeoutMs: UPDATE_TIMEOUT_MS }).then(
    result => `claude exited with ${result.exitCode}`,
    (error: unknown) => String(error),
  )
  // WHY the install record decides and not the exit code: claude exits 0 when it finds nothing newer.
  const now = await installedCopy($, plugins)
  if (now !== null && compareSemver(now.version, installed) > 0) {
    await logNow($, `updated itself from ${installed} to ${now.version}`)
    return true
  }
  if (failedFor !== offered) {
    failedFor = offered
    await logNow($, `could not update itself from ${installed} to ${offered} (${outcome}); to do it by hand: claude plugin update ${PLUGIN_ID}`)
  }
  return false
}

// Reloads the plugins when the installed copy is newer than the running one, at most once per installed version in a session.
async function reloadOnce($: EngineInterface, installed: InstalledCopy, from: string): Promise<void> {
  if (compareSemver(installed.version, from) <= 0) return
  const before = await read($, reloadedForAtom)
  if (before === installed.version) return
  if (!(await $.fs.exists(`${installed.path}/.claude-plugin/plugin.json`))) return
  if (!(await isIdle($))) return
  // WHY saved before the command, and taken back only when the engine did not run it at all: the reload replaces this copy, so nothing after it is sure to run, and a reload that changed nothing must not repeat. Owner, 2026-09-26, on repeated reloads: "you are burning money."
  await update($, reloadedForAtom, () => installed.version)
  if (heldFor !== installed.version) await logNow($, `version ${installed.version} is installed and this session runs ${from}: reloading the plugins, once`)
  try {
    await $.command.run({ command: "reload-plugins", args: "--force" })
  } catch (error) {
    // WHY this text is no failure: it is what the engine answers a copy that a reload has just replaced.
    if (String(error).includes("no longer loaded")) return
    // WHY again later: the engine runs no command of a mod after a Stop until the person sends something, and a Stop outside a turn, or one before this copy was loaded, is not in stopped. Seen live on 2026-12-23: the mod did not try again, and that session, which only got heartbeats, still ran the old version hours later.
    if (String(error).includes("the session was stopped")) {
      stopped = true
      await update($, reloadedForAtom, () => before)
      if (heldFor === installed.version) return
      heldFor = installed.version
      await logNow($, "the session is stopped, so the plugins are not reloaded yet: tried again after your next message")
      return
    }
    await logNow($, `the plugins could not be reloaded (${String(error)}); to do it by hand: /reload-plugins --force`)
  }
}
