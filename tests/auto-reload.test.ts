import { expect, mock, test } from "claude-code/testing"
import type { EngineInterface, On } from "claude-code"
import { checkAfterTurn, resetAutoReload, startAutoReload } from "../hooks/auto-reload.js"

// The mod keeps itself current (TRDD-6Q32XYCM, hooks/auto-reload.ts). Every call is stubbed: no update and no reload ever runs for real.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const PLUGINS = "/Users/fixture-user/.claude/plugins"
const ID = "jev-auto-allow@emasoft-plugins"
const CLAUDE = "/Users/fixture-user/.local/bin/claude"
const RELOAD = "reload-plugins --force"
const REFRESH = `${CLAUDE} plugin marketplace update emasoft-plugins --json`
const UPDATE = `${CLAUDE} plugin update ${ID} --scope user --json`

type Agent = "running" | "completed" | "idle"
function kit(on: On, change: object = {}, saved: Record<string, unknown> = { enabled: true }) {
  const world = {
    // The version this session runs, the one installed at user scope (null: no user entry) and the one the marketplace copy offers.
    running: "0.3.9", installed: "0.3.9" as string | null, offered: "0.3.9",
    // What the two claude commands change: the offered version after a refresh, the installed one after an update.
    refreshed: null as string | null, updated: null as string | null, exitCode: 0, slow: false,
    // Other entries of the install record.
    others: {} as Record<string, unknown>,
    root: `${PLUGINS}/cache/emasoft-plugins/jev-auto-allow/0.3.9`,
    broken: false, noManifest: false, onDisk: true, refuse: null as string | null, asked: null as string | null,
    status: "idle" as "idle" | "busy", agents: [] as Agent[], draft: "",
    env: {} as Record<string, string>,
    ...change,
  }
  const clock = mock.clock(on, { now: 100 * HOUR })
  mock.store(on, saved)
  const reloads: string[] = []
  const runs: string[] = []
  const logs: string[] = []
  on("session.start", () => ({ cwd: "/work" }))
  // asked: the version an earlier load of the mod already asked a reload for, as the engine would still hold it.
  // WHY version 0: it is the version the value really stands at here, so a write over it succeeds and cannot hide a missing guard.
  on("state.get", (_$, e, next) => (world.asked !== null && e.plugin === "jev-auto-allow" && e.key === "reloadedFor" ? { value: { value: world.asked, version: 0 } } : next(e)))
  on("command.register", () => ({ value: { command: "jev-auto-allow" } }))
  on("tool.register", () => ({ value: { tool: "t" } }))
  on("turn.start", (_$, e) => ({ turnId: e.turnId }))
  on("turn.complete", (_$, e) => ({ text: e.answer }))
  on("tool.check", () => ({ decision: "ask", reason: "no rule" }))
  on("ui.status", () => ({ value: undefined }))
  on("ui.log", (_$, e) => {
    logs.push(e.text.replace(/^\d{2}:\d{2}:\d{2} /, ""))
    return { value: undefined }
  })
  on("command.run", (_$, e) => {
    if (e.command === "reload-plugins") reloads.push(`${e.command} ${e.args}`)
    // WHY a throw: the kit has no refusal for an event, and a stub that throws makes the call of the mod reject.
    if (world.refuse !== null) throw new Error(world.refuse)
    return { text: "" }
  })
  on("session.info", () => ({ value: { transcriptPath: "", state: { status: world.status } } }))
  on("agent.list", () => ({
    value: world.agents.map((status, i) => ({
      id: `a${i}`, description: "", label: "", type: "general-purpose", status, kind: "local_agent" as const, taskStatus: "running" as const,
      startTime: 0, cwd: "/work", tokenCount: 0, tokenSamples: [], hasRow: true,
    })),
  }))
  on("prompt.read", () => ({ value: { text: world.draft, cursor: 0 } }))
  on("env.get", (_$, e) => ({ value: e.name === "HOME" ? "/Users/fixture-user" : world.env[e.name] }))
  on("process.hookEnv", () => ({ deny: "no plugin data folder in the tests" }))
  on("http.fetch", () => ({ deny: "no network in the tests" }))
  on("fs.stat", () => ({ value: { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: world.root } }))
  // WHY /x too: the folder of another plugin is complete, so only its name keeps it from being acted on.
  on("fs.exists", (_$, e) => ({ value: e.path === CLAUDE || (world.onDisk && [`${PLUGINS}/cache/emasoft-plugins/jev-auto-allow/${world.installed}`, "/x"].some(folder => e.path === `${folder}/.claude-plugin/plugin.json`)) }))
  on("fs.read", (_$, e) => {
    if (e.path === `${PLUGINS}/installed_plugins.json`) {
      if (world.broken) return { value: "{ half a fi" }
      const own = world.installed === null ? [] : [{ scope: "user", version: world.installed, installPath: `${PLUGINS}/cache/emasoft-plugins/jev-auto-allow/${world.installed}` }]
      return { value: JSON.stringify({ version: 2, plugins: { ...world.others, [ID]: own } }) }
    }
    if (e.path === `${PLUGINS}/marketplaces/emasoft-plugins/.claude-plugin/marketplace.json`) return { value: JSON.stringify({ plugins: [{ name: "another-plugin", version: "9.0.0" }, { name: "jev-auto-allow", version: world.offered }] }) }
    if (e.path.endsWith("/.claude-plugin/plugin.json") && !world.noManifest) return { value: JSON.stringify({ name: "jev-auto-allow", version: world.running }) }
    return { deny: "no such file" }
  })
  on("process.run", async (_$, e) => {
    const line = e.argv.join(" ")
    if (e.argv[0] === CLAUDE) runs.push(line)
    if (line === REFRESH && world.refreshed !== null) world.offered = world.refreshed
    if (line === UPDATE && world.slow) await clock.sleep(3 * MINUTE)
    if (line === UPDATE && world.updated !== null) world.installed = world.updated
    return { value: { exitCode: world.exitCode, stdout: "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } }
  })
  return { world, clock, reloads, runs, logs }
}

const start = { surface: "terminal", isInteractive: true, cwd: "/work" } as const
const ended = (reason: "answer" | "aborted" = "answer", agentId?: string) => ({ answer: "done", durationMs: 1, isAborted: reason === "aborted", turnId: "t", reason, agentId })
// Past the wait after a turn (5 s), well before the slow check (5 minutes).
const AFTER_TURN = 10_000

// --- step two: the installed copy is newer than the running one ---

test("a newer installed version reloads the plugins once, after a turn, with one log line", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on)
  await $.session.start(start)
  await $.turn.complete(ended())
  await kept.clock.advance(AFTER_TURN)
  expect(kept.reloads).toEqual([])
  kept.logs.length = 0
  // Claude Code itself updated the plugin meanwhile.
  kept.world.installed = "0.4.0"
  await $.turn.complete(ended())
  // Never inside the turn end itself: the command is refused there.
  expect(kept.reloads).toEqual([])
  await kept.clock.advance(AFTER_TURN)
  expect(kept.reloads).toEqual([RELOAD])
  expect(kept.logs).toEqual(["version 0.4.0 is installed and this session runs 0.3.9: reloading the plugins, once"])
  // The reload changed nothing (the module still runs 0.3.9): neither a later turn nor the slow check repeats it.
  await $.turn.complete(ended())
  await kept.clock.advance(AFTER_TURN)
  await kept.clock.advance(12 * MINUTE)
  expect(kept.reloads).toEqual([RELOAD])
  // Another new version is another reload.
  kept.world.installed = "0.10.0"
  await $.turn.complete(ended())
  await kept.clock.advance(AFTER_TURN)
  expect(kept.reloads).toEqual([RELOAD, RELOAD])
})

test("an idle session finds the newer version with the slow check", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on, { installed: "0.4.0" })
  await $.session.start(start)
  await kept.clock.advance(4 * MINUTE)
  expect(kept.reloads).toEqual([])
  await kept.clock.advance(2 * MINUTE)
  expect(kept.reloads).toEqual([RELOAD])
})

test("what an earlier load of the mod asked for is remembered in the session state", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on, { installed: "0.4.0", asked: "0.4.0" })
  await $.session.start(start)
  await $.turn.complete(ended())
  await kept.clock.advance(12 * MINUTE)
  expect(kept.reloads).toEqual([])
  // The control: with nothing remembered the same version is reloaded.
  kept.world.asked = null
  await kept.clock.advance(6 * MINUTE)
  expect(kept.reloads).toEqual([RELOAD])
})

for (const [what, installed] of [["the same", "0.3.9"], ["an older", "0.3.8"], ["an unreadable", "latest"]] as const) {
  test(`${what} installed version reloads nothing`, { timeoutMs: 120_000 }, async ($, on) => {
    const kept = kit(on, { installed })
    await $.session.start(start)
    await $.turn.complete(ended())
    await kept.clock.advance(12 * MINUTE)
    expect(kept.reloads).toEqual([])
  })
}

test("no reload while a turn or a subagent runs or text is in the prompt box; then one", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on, { installed: "0.4.0", status: "busy" })
  await $.session.start(start)
  await $.turn.complete(ended())
  await kept.clock.advance(6 * MINUTE)
  expect(kept.reloads).toEqual([])
  kept.world.status = "idle"
  kept.world.agents = ["completed", "running"]
  await kept.clock.advance(6 * MINUTE)
  expect(kept.reloads).toEqual([])
  kept.world.agents = ["completed", "completed"]
  kept.world.draft = "half a sentence"
  await kept.clock.advance(6 * MINUTE)
  expect(kept.reloads).toEqual([])
  kept.world.draft = ""
  await kept.clock.advance(6 * MINUTE)
  expect(kept.reloads).toEqual([RELOAD])
})

test("a subagent alone holds the reload back, and its own turn end starts no check", async ($, on) => {
  const kept = kit(on, { installed: "0.4.0", agents: ["running"] })
  await $.session.start(start)
  await $.turn.complete(ended())
  await kept.clock.advance(AFTER_TURN)
  expect(kept.reloads).toEqual([])
  kept.world.agents = ["completed"]
  await $.turn.complete(ended("answer", "a0"))
  await kept.clock.advance(AFTER_TURN)
  expect(kept.reloads).toEqual([])
  await $.turn.complete(ended())
  await kept.clock.advance(AFTER_TURN)
  expect(kept.reloads).toEqual([RELOAD])
})

test("after the person stopped a turn the attempt is kept for later, not lost", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on, { installed: "0.4.0" })
  await $.session.start(start)
  await $.turn.complete(ended("aborted"))
  await kept.clock.advance(12 * MINUTE)
  expect(kept.reloads).toEqual([])
  await $.turn.complete(ended())
  await kept.clock.advance(AFTER_TURN)
  expect(kept.reloads).toEqual([RELOAD])
})

test("off does nothing at all", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on, { installed: "0.4.0", offered: "0.5.0" }, { enabled: false })
  await $.session.start(start)
  await $.turn.complete(ended())
  await kept.clock.advance(12 * MINUTE)
  expect([kept.reloads, kept.runs]).toEqual([[], []])
})

// Each of these leaves the mod as it is, with no line of its own.
for (const [what, change] of [
  ["an install record that cannot be read", { installed: "0.4.0", broken: true }],
  ["an installed version whose folder is missing", { installed: "0.4.0", onDisk: false }],
  ["a newer version of another plugin", { others: { "another-plugin@emasoft-plugins": [{ scope: "user", version: "9.0.0", installPath: "/x" }], "jev-auto-allow@another-marketplace": [{ scope: "user", version: "9.0.0", installPath: "/x" }] } }],
  ["no install at user scope", { installed: null }],
  ["a copy loaded from a developer folder", { installed: "0.4.0", offered: "0.5.0", root: "/work/claude-auto-allow" }],
] as const) {
  test(`${what}: no reload and no log line`, { timeoutMs: 120_000 }, async ($, on) => {
    const kept = kit(on, change)
    await $.session.start(start)
    kept.logs.length = 0
    await $.turn.complete(ended())
    await kept.clock.advance(12 * MINUTE)
    expect([kept.reloads, kept.logs, kept.runs.filter(run => run === UPDATE)]).toEqual([[], [], []])
  })
}

test("a refused reload command is logged once and not tried again", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on, { installed: "0.4.0", refuse: "not here" })
  await $.session.start(start)
  kept.logs.length = 0
  await $.turn.complete(ended())
  await kept.clock.advance(12 * MINUTE)
  expect(kept.reloads).toEqual([RELOAD])
  expect(kept.logs.length).toBe(2)
  expect(kept.logs[1]).toMatch(/^the plugins could not be reloaded \(.+\); to do it by hand: \/reload-plugins --force$/)
})

// WHY a stand-in engine: the kit replaces the text of a refused command by its own, and this text decides.
test("a reload refused because the session was stopped is tried again after the next turn, not before", async () => {
  const folder = `${PLUGINS}/cache/emasoft-plugins/jev-auto-allow`
  let refusal: string | null = "jev-auto-allow: $.command.run: the session was stopped and nobody has sent input since"
  let kept: unknown = null
  let slow = () => {}, soon = () => {}
  const reloads: string[] = [], logs: string[] = []
  const engine = {
    clock: { every: (_ms: number, run: () => void) => { slow = run }, after: (_ms: number, run: () => void) => { soon = run; return { cancel: () => {} } }, now: async () => 0 },
    plugin: { root: `${folder}/0.3.9` },
    fs: { stat: async () => ({ realPath: `${folder}/0.3.9` }), exists: async () => true, read: async (path: string) => JSON.stringify(path.endsWith("installed_plugins.json") ? { plugins: { [ID]: [{ scope: "user", version: "0.4.0", installPath: `${folder}/0.4.0` }] } } : { version: "0.3.9" }) },
    session: { info: async () => ({ state: { status: "idle" } }) }, agent: { list: async () => [] }, prompt: { read: async () => ({ text: "" }) },
    state: { get: async () => ({ value: kept, version: 0 }), set: async (_key: unknown, value: unknown) => { kept = value; return { isSet: true } } },
    ui: { log: async (text: string) => { logs.push(text) } },
    command: { run: async ({ command, args }: { command: string; args: string }) => {
      reloads.push(`${command} ${args}`)
      if (refusal !== null) throw new Error(refusal)
    } },
  } as unknown as EngineInterface
  const isOn = async () => true
  const run = async (timer: () => void) => { timer(); for (let i = 0; i < 200; i++) await null }
  resetAutoReload()
  startAutoReload(engine, isOn)
  await run(() => slow())
  expect([reloads, logs[1]]).toEqual([[RELOAD], expect.stringContaining("the session is stopped, so the plugins are not reloaded yet")])
  await run(() => slow())
  expect(reloads).toEqual([RELOAD])
  // Turns that nobody typed, such as heartbeats: tried again after each, without another line.
  for (let i = 0; i < 2; i++) {
    checkAfterTurn(engine, isOn, false)
    await run(() => soon())
  }
  expect([reloads.length, logs.length]).toEqual([3, 2])
  refusal = null
  checkAfterTurn(engine, isOn, false)
  await run(() => soon())
  expect(reloads).toHaveLength(4)
  checkAfterTurn(engine, isOn, false)
  await run(() => soon())
  await run(() => slow())
  expect([reloads.length, logs.length]).toEqual([4, 2])
  resetAutoReload()
})

// --- step one: the marketplace offers a newer version than the installed one ---

test("a newer offered version is installed, then the plugins are reloaded once", async ($, on) => {
  const kept = kit(on, { offered: "0.4.0", updated: "0.4.0" })
  await $.session.start(start)
  kept.logs.length = 0
  await $.turn.complete(ended())
  await kept.clock.advance(AFTER_TURN)
  expect(kept.runs).toEqual([UPDATE])
  expect(kept.reloads).toEqual([RELOAD])
  expect(kept.logs).toEqual(["updated itself from 0.3.9 to 0.4.0", "version 0.4.0 is installed and this session runs 0.3.9: reloading the plugins, once"])
})

test("with nothing newer in the local copy it is refreshed at most once an hour; a newer version found so is installed", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on)
  await $.session.start(start)
  await $.turn.complete(ended())
  await kept.clock.advance(AFTER_TURN)
  expect(kept.runs).toEqual([REFRESH])
  await $.turn.complete(ended())
  await kept.clock.advance(50 * MINUTE)
  expect(kept.runs).toEqual([REFRESH])
  kept.world.refreshed = "0.4.0"
  kept.world.updated = "0.4.0"
  await kept.clock.advance(20 * MINUTE)
  expect(kept.runs).toEqual([REFRESH, REFRESH, UPDATE])
  expect(kept.reloads).toEqual([RELOAD])
})

test("a permission request is answered while a slow update still runs", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on, { offered: "0.4.0", updated: "0.4.0", slow: true })
  await $.session.start(start)
  const ask = async () => (await $.tool.check({ tool: "Read", input: { file_path: "/work/a.txt" } })).decision
  const before = await ask()
  await $.turn.complete(ended())
  await kept.clock.advance(AFTER_TURN)
  expect(kept.runs).toEqual([UPDATE])
  // The clock stands still, so an answer that waited for the update would never come.
  expect(await ask()).toBe(before)
  expect(kept.reloads).toEqual([])
  // A turn started meanwhile: the update ends inside it, and the reload waits for the turn.
  kept.world.status = "busy"
  await kept.clock.advance(4 * MINUTE)
  expect([kept.world.installed, kept.reloads]).toEqual(["0.4.0", []])
  kept.world.status = "idle"
  await $.turn.complete(ended())
  await kept.clock.advance(AFTER_TURN)
  expect(kept.reloads).toEqual([RELOAD])
})
test("another session that ran claude less than an hour ago holds this one back", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on, { offered: "0.4.0", updated: "0.4.0" }, { enabled: true, selfUpdateAt: 100 * HOUR - 52 * MINUTE })
  await $.session.start(start)
  await $.turn.complete(ended())
  await kept.clock.advance(6 * MINUTE)
  expect(kept.runs).toEqual([])
  await kept.clock.advance(6 * MINUTE)
  expect(kept.runs).toEqual([UPDATE])
})

test("no update while a subagent runs, or where the person turned automatic updates off", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on, { offered: "0.4.0", updated: "0.4.0", agents: ["running"] })
  await $.session.start(start)
  await kept.clock.advance(6 * MINUTE)
  expect(kept.runs).toEqual([])
  kept.world.agents = []
  kept.world.env = { DISABLE_AUTOUPDATER: "1" }
  await kept.clock.advance(6 * MINUTE)
  expect(kept.runs).toEqual([])
  kept.world.env = {}
  await kept.clock.advance(6 * MINUTE)
  expect(kept.runs).toEqual([UPDATE])
})

test("an update that installs nothing is tried once an hour and logged once, and reloads nothing", { timeoutMs: 120_000 }, async ($, on) => {
  const kept = kit(on, { offered: "0.4.0", exitCode: 1 })
  await $.session.start(start)
  kept.logs.length = 0
  await kept.clock.advance(70 * MINUTE)
  expect(kept.runs).toEqual([UPDATE, UPDATE])
  expect(kept.reloads).toEqual([])
  expect(kept.logs).toEqual([`could not update itself from 0.3.9 to 0.4.0 (claude exited with 1); to do it by hand: claude plugin update ${ID}`])
})

const statusOf = async ($: { command: { run: (call: never) => Promise<{ text?: string }> } }) =>
  (await $.command.run({ command: "jev-auto-allow", args: "status", origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 120 } } as never)).text?.split("\n").filter((line) => line.startsWith("version:"))

test("the status names the running version, and a newer installed one with the way to load it", async ($, on) => {
  const { world } = kit(on)
  resetAutoReload()
  expect(await statusOf($ as never)).toEqual(["version: 0.3.9"])
  world.installed = "0.3.10"
  expect(await statusOf($ as never)).toEqual([expect.stringMatching(/^version: 0\.3\.9; 0\.3\.10 is installed, and \/reload-plugins --force loads it \(.*full price\)$/)])
  // An older installed copy, or none, is no reason to reload.
  world.installed = "0.3.8"
  expect(await statusOf($ as never)).toEqual(["version: 0.3.9"])
  world.installed = null
  expect(await statusOf($ as never)).toEqual(["version: 0.3.9"])
})

test("the status of a copy loaded from another folder names its version and never a reload", async ($, on) => {
  const { world } = kit(on, { root: "/work/jev-auto-allow", installed: "0.3.10" })
  resetAutoReload()
  await $.session.start(start)
  // The files of that folder change while the session runs: the loaded code is still the old one.
  world.running = "0.4.0"
  expect(await statusOf($ as never)).toEqual(["version: 0.3.9"])
})

test("a version that cannot be read is unknown, and the rest of the status still comes; a damaged install record hides nothing", async ($, on) => {
  const { world } = kit(on, { noManifest: true })
  resetAutoReload()
  const { text } = await $.command.run({ command: "jev-auto-allow", args: "status", origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 120 } })
  expect(text?.split("\n")).toEqual(expect.arrayContaining([expect.stringContaining("yes/no questions default answer"), "version: unknown"]))
  world.noManifest = false
  world.broken = true
  resetAutoReload()
  expect(await statusOf($ as never)).toEqual(["version: 0.3.9"])
})
