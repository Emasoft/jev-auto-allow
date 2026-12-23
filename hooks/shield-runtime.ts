import type { EngineInterface } from "claude-code"

// WHY this module (TRDD-1H5E0GI7): Jev evidence is redacted by the Emasoft/secrets-shield-core release, which a mod cannot import (imports stay inside the plugin directory), so its single-file redact_bridge.mjs release asset is downloaded into CLAUDE_PLUGIN_DATA and run as a child process under node, or bun when node cannot run it.
// WHY it never throws: the caller decides what an unusable library means (owner: let Jev decide, or the configured default answer); a thrown error would turn that choice into a crash.

// unread: the library works, but it refused this text, failed on it or did not read all of it. WHY apart from a library that cannot be used: the content of a command must never decide that Jev is not asked.
// unfinished: a further reading was needed and failed, was refused or found no time left, so a secret may still be in the value.
export type ShieldResult = { ok: true; value: unknown; hits: number; unfinished?: true } | { ok: false; reason: string; unread?: true }

const REPO = "Emasoft/secrets-shield-core"
const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`
// WHY a strict tag shape: the tag from the network is spliced into a URL and a file name; anything that is not a plain version could carry a path or a query.
const TAG_SHAPE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/
const BRIDGE_ASSET = "redact_bridge.mjs"
const HEX64 = /^[0-9a-fA-F]{64}$/
// WHY these limits (owner 2026-12-11: "the system is always overloaded, so the mod must resist any delay"): raised from 10 s, 60 s and 10 s. The bridge run (a node or bun start) is what load slows most, so it got 4x; the lookup 3x; the download, the least load-bound and the largest term, 1.5x. One Bash ask can run all of them twice, with all bridge runs of one text inside twice BRIDGE_TIMEOUT_MS (wayOf), and after the first failure one harmless request to each runner (answersAtAll), inside the 20-minute $ limit of tool.check (sized together with the git and Jev limits in register.tsx).
const API_TIMEOUT_MS = 30_000
const DOWNLOAD_TIMEOUT_MS = 90_000
const BRIDGE_TIMEOUT_MS = 40_000
// WHY a 5 s share: one ask redacts twice (command text, radius text), and the unauthenticated release lookup is limited to about 60 requests an hour per IP. Calls within 5 s share one lookup, settled or not; a lookup after that is fresh, so each new ask (a new hook run) still checks the latest release.
const LOOKUP_SHARE_MS = 5_000
// WHY 4 MiB: $.http.stream holds bodies to it anyway; a larger count means something is wrong with the download.
const DOWNLOAD_MAX_BYTES = 4 * 1024 * 1024
// node first (the .mjs bridge runs on it), bun when node cannot run it.
const RUNNERS = ["node", "bun"] as const

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("")
}

function toBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function latestTag($: EngineInterface): Promise<string> {
  const res = await $.http.fetch(API_LATEST, {
    headers: { accept: "application/vnd.github+json", "user-agent": "claude-auto-allow" },
    timeoutMs: API_TIMEOUT_MS,
  })
  if (!res.ok) throw new Error(`release lookup answered ${res.status}`)
  const tag = asRecord(JSON.parse(res.text))?.tag_name
  if (typeof tag !== "string" || !TAG_SHAPE.test(tag)) throw new Error("release lookup returned no usable tag_name")
  return tag
}

let sharedLookup: { at: number; promise: Promise<string> } | undefined

function sharedLatestTag($: EngineInterface, now: number): Promise<string> {
  if (sharedLookup !== undefined && now >= sharedLookup.at && now - sharedLookup.at < LOOKUP_SHARE_MS) return sharedLookup.promise
  const promise = latestTag($)
  sharedLookup = { at: now, promise }
  return promise
}

async function installedVersion($: EngineInterface, ssc: string, bridge: string): Promise<string | undefined> {
  try {
    if (!(await $.fs.exists(bridge))) return undefined
    const text = await $.fs.read(`${ssc}/VERSION`)
    return typeof text === "string" ? text.trim() : undefined
  } catch {
    return undefined
  }
}

async function download($: EngineInterface, url: string): Promise<Uint8Array> {
  const feed = $.http.stream(url, { timeoutMs: DOWNLOAD_TIMEOUT_MS }, { as: "bytes" })
  const pieces: Uint8Array[] = []
  let total = 0
  for await (const chunk of feed) {
    if (chunk.base64 === undefined) throw new Error("download gave a text piece")
    const piece = fromBase64(chunk.base64)
    total += piece.length
    if (total > DOWNLOAD_MAX_BYTES) throw new Error("download is larger than 4 MiB")
    pieces.push(piece)
  }
  const response = await feed.result
  if (!response.ok) throw new Error(`download answered ${response.status}`)
  const all = new Uint8Array(total)
  let at = 0
  for (const piece of pieces) {
    all.set(piece, at)
    at += piece.length
  }
  return all
}

async function install($: EngineInterface, ssc: string, bridge: string, tag: string): Promise<void> {
  const base = `https://github.com/${REPO}/releases/download/${tag}/${BRIDGE_ASSET}`
  const sumRes = await $.http.fetch(`${base}.sha256`, { timeoutMs: API_TIMEOUT_MS })
  if (!sumRes.ok) throw new Error(`checksum asset answered ${sumRes.status}`)
  const expected = (sumRes.text.trim().split(/\s+/)[0] ?? "").toLowerCase()
  if (!HEX64.test(expected)) throw new Error("checksum asset holds no sha256")
  const bytes = await download($, base)
  const actual = hex(await crypto.subtle.digest("SHA-256", bytes))
  if (actual !== expected) throw new Error("downloaded bridge does not match its sha256")

  // WHY a temp name then a rename: a write is not atomic ("a reader can find the file empty or part written"), and a half-written bridge would run as the library; rename moves one regular file in one step, replacing the old copy, so the bridge path always holds a whole file.
  const tmp = `${bridge}.tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  try {
    await $.fs.write(tmp, { base64: toBase64(bytes) })
    await $.fs.rename(tmp, bridge)
    await $.fs.write(`${ssc}/VERSION`, tag)
  } finally {
    await $.fs.remove(tmp).catch(() => undefined)
  }
}

type Attempt = { kind: "unrunnable" } | { kind: "reply"; reply: Record<string, unknown>; exitCode: number; isTruncated: boolean }

// A runner counts as runnable when it started and its first stdout line is a JSON object: a reply or the library's own error line. A runner that is missing, times out, or dies without such a line (a node too old for the file, a syntax error) is not runnable and the next runner is tried.
// `timeoutMs` is the output path's shorter bound (redactInstalled); the Jev path passes none and keeps BRIDGE_TIMEOUT_MS.
async function attempt($: EngineInterface, runner: string, bridge: string, stdin: string, timeoutMs: number = BRIDGE_TIMEOUT_MS): Promise<Attempt> {
  try {
    const ran = await $.process.run([runner, bridge], { stdin, timeoutMs })
    const reply = asRecord(JSON.parse(ran.stdout.split("\n")[0] ?? ""))
    if (reply === undefined) return { kind: "unrunnable" }
    return { kind: "reply", reply, exitCode: ran.exitCode, isTruncated: ran.isStdoutTruncated }
  } catch {
    return { kind: "unrunnable" }
  }
}

type LibraryPaths = { ssc: string; bridge: string }

// Where the installed copy lives: CLAUDE_PLUGIN_DATA/ssc, the plugin's own data folder, which survives plugin updates.
async function libraryPaths($: EngineInterface): Promise<LibraryPaths | undefined> {
  const data = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
  if (typeof data !== "string" || !data.startsWith("/")) return undefined
  const ssc = `${data}/ssc`
  return { ssc, bridge: `${ssc}/${BRIDGE_ASSET}` }
}

const NO_DATA_FOLDER = "CLAUDE_PLUGIN_DATA is not an absolute path"

// The reply of the last runner tried, read as the result of one redaction (shared by the Jev path and the output path). `homeOnly`: every hit was a home-path rewrite, which writes no mark and hides no secret.
function parseReply(got: Attempt): ShieldResult & { homeOnly?: boolean } {
  // Fixed text on purpose: the error of a child fed secrets must not be echoed.
  if (got.kind === "unrunnable") return { ok: false, reason: "neither node nor bun could run the library" }
  const { reply } = got
  if (got.isTruncated) return { ok: false, reason: "the library reply is too large" }
  if (typeof reply.error === "string") return { ok: false, reason: `the library refused the input: ${reply.error}` }
  if (got.exitCode !== 0) return { ok: false, reason: `the library exited ${got.exitCode}` }
  const counts = asRecord(reply.h)
  if (typeof reply.t !== "string" || counts === undefined) return { ok: false, reason: "the library reply has no t and h" }
  let hits = 0
  let other = 0
  for (const [kind, count] of Object.entries(counts)) {
    if (typeof count !== "number" || !Number.isFinite(count)) return { ok: false, reason: "the library reply has a non-numeric hit count" }
    hits += count
    if (kind !== "home-path") other += count
  }
  try {
    return { ok: true, value: JSON.parse(reply.t), hits, homeOnly: hits > 0 && other === 0 }
  } catch {
    return { ok: false, reason: "the redacted text is not JSON" }
  }
}

// secretsOnly: home paths stay as they are. WHY only for the results that Claude reads (TRDD-SZY4SXSY, issue 2): a path rewritten to ~ does not lead to the file. Text for Jev keeps the rewrite, because a home path holds the name of the user.
const requestLine = (serialized: string, secretsOnly = false): string => JSON.stringify({ op: "jsonl", t: serialized, homes: [], ...(secretsOnly ? { passes: ["secrets"] } : {}) }) + "\n"

// How a caller asks: the limit of one run, whether home paths stay, and the time at which no further run starts (endsAt, by the clock `now`).
type Way = { timeoutMs: number; secretsOnly: boolean; now: () => number; endsAt: number }
// WHY one limit of twice timeoutMs for all runs of one text: most texts take one run, but terminal codes (readWithoutCodes), JSON with escapes (readInPieces), a refusal (readAsPlain) and a run that failed early (ask) each add one.
const wayOf = (timeoutMs: number, secretsOnly: boolean, now: () => number): Way => ({ timeoutMs, secretsOnly, now, endsAt: now() + 2 * timeoutMs })

const refused = (got: Attempt): boolean => got.kind === "reply" && typeof got.reply.error === "string"

// One request. WHY a second try without the option: a library that does not know it may answer with an error, crash or write no usable reply, and a result that could not be redacted goes on with its secrets visible. No second try once the first one used up the limit: a hung library would cost the limit twice. None after "redaction threw" either: the library reads the options first, so it failed on the text and would again.
async function ask($: EngineInterface, runner: string, bridge: string, serialized: string, way: Way): Promise<Attempt> {
  const send = async (secretsOnly: boolean): Promise<Attempt> => {
    const left = way.endsAt - way.now()
    return left <= 0 ? { kind: "unrunnable" } : await attempt($, runner, bridge, requestLine(serialized, secretsOnly), Math.min(way.timeoutMs, left))
  }
  const started = way.now()
  const got = await send(way.secretsOnly)
  const failedOnText = got.kind === "reply" && String(got.reply.error).startsWith("redaction threw")
  if (!way.secretsOnly || parseReply(got).ok || failedOnText || way.now() - started >= way.timeoutMs) return got
  return await send(false)
}

// WHY (issue #9): the bridge does not see through terminal codes. A token right after one has no word boundary (a code ends in a letter), and a code between KEY= and its value hides the value. So a result with codes is read a second time without them. That second reading replaces the first only when it hides something more: the colors of the whole result are lost then, and only then.
// The text is split on ESC rather than matched with a regex holding control characters. AFTER_ESC is what belongs to the code: a bracket code, a string code (ESC ] P X ^ _: link, title, device string) with its text up to its end, or a short code such as the charset switch ESC ( B.
const ESC = String.fromCharCode(27)
const CSI = String.fromCharCode(0x9b)
const AFTER_ESC = /^(?:\[[0-?]*[ -/]*[@-~]|[\]PX^_]\P{Cc}*|[ -/]*[0-~])/u
// A code that moves the cursor separates what is on screen, so it becomes a space; color, erase, charset and link codes leave no gap.
const MOVES_CURSOR = /^(?:\[[0-?]*[ -/]*[A-HSTdf]|[DEM8])$/
const STRING_CODE = /^[\]PX^_]/
const BEL = String.fromCharCode(7)
function stripText(text: string): string {
  const [head = "", ...pieces] = text.replaceAll(CSI, `${ESC}[`).split(ESC)
  return head + pieces.map((piece) => {
    const code = AFTER_ESC.exec(piece)?.[0]
    // a lone ESC stays: the library already reads past it
    if (code === undefined) return ESC + piece
    // a string code (link, title) may end in BEL instead of ESC backslash: the BEL goes with it, or it splits a token written around a link
    const end = code.length + (STRING_CODE.test(code) && piece.charAt(code.length) === BEL ? 1 : 0)
    return (MOVES_CURSOR.test(code) ? " " : "") + piece.slice(end)
  }).join("")
}
const stripCodes = (_key: string, value: unknown): unknown => (typeof value === "string" ? stripText(value) : value)

type Reading = ReturnType<typeof parseReply>

async function readWithoutCodes($: EngineInterface, runner: string, bridge: string, first: Reading, way: Way): Promise<Reading> {
  if (!first.ok) return first
  const shown = JSON.stringify(first.value, stripCodes)
  if (shown === JSON.stringify(first.value)) return first
  const second = parseReply(await ask($, runner, bridge, shown, way))
  // A failed or empty second reading keeps the first: what the first one hid stays hidden.
  if (!second.ok) return { ...first, unfinished: true }
  if (second.hits === 0 || second.homeOnly) return first
  return { ...first, value: second.value, hits: first.hits + second.hits, homeOnly: false }
}

// The value with f applied to every text in it. The order is always the same, so a list made in one pass can be put back in the next.
const mapTexts = (value: unknown, f: (text: string, key: string) => string): unknown => JSON.parse(JSON.stringify(value, (key, node: unknown) => (typeof node === "string" ? f(node, key) : node)))
function textsOf(value: unknown): { text: string; key: string }[] {
  const texts: { text: string; key: string }[] = []
  mapTexts(value, (text, key) => {
    texts.push({ text, key })
    return text
  })
  return texts
}
function putTexts(value: unknown, texts: string[]): unknown {
  let at = 0
  return mapTexts(value, (text) => texts[at++] ?? text)
}

function isJsonDocument(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === "object" && value !== null
  } catch {
    return false
  }
}

// The text before, the JSON object or array, and the text after it, for a line that holds one; null for any other line.
function cutLine(line: string): [string, string, string] | null {
  for (const [open, close] of ["{}", "[]"] as const) {
    const from = line.indexOf(open)
    const to = line.lastIndexOf(close) + 1
    if (from >= 0 && to > from && isJsonDocument(line.slice(from, to))) return [line.slice(0, from), line.slice(from, to), line.slice(to)]
  }
  return null
}

// The text as pieces that join to it again: each JSON object or array that holds an escape is a piece of its own, whatever stands between two of them is one piece.
function piecesOf(text: string): string[] {
  const pieces = [""]
  text.split("\n").forEach((line, at) => {
    const cut = line.includes("\\") ? cutLine(line) : null
    const [before, ...rest] = cut ?? [line]
    pieces[pieces.length - 1] += (at === 0 ? "" : "\n") + before
    pieces.push(...rest)
  })
  return pieces
}

const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string")

// WHY (TRDD-B6KWD0R2, issue 88): the library decodes the escapes of JSON only in a string that is one JSON document. In several lines of a .jsonl file, or in a log line with a time before the JSON, a value behind a written \n or in escaped quotes stayed visible. So a result with such a line is read once more with each JSON piece as a string of its own. The texts go in one request, so a value found in one piece is hidden in all. LIMIT: two JSON objects on one line, and JSON over several lines beside other text, are not cut.
async function readInPieces($: EngineInterface, runner: string, bridge: string, first: Reading, way: Way): Promise<Reading> {
  if (!first.ok) return first
  const cut = textsOf(first.value).map(({ text }) => piecesOf(text))
  if (cut.every((pieces) => pieces.length === 1)) return first
  const second = parseReply(await ask($, runner, bridge, JSON.stringify(cut), way))
  const lists = second.ok ? second.value : undefined
  if (!second.ok || !Array.isArray(lists) || lists.length !== cut.length || !lists.every(isTextList)) return { ...first, unfinished: true }
  if (second.hits === 0 || second.homeOnly) return first
  return { ...first, value: putTexts(first.value, lists.map((pieces) => pieces.join(""))), hits: first.hits + second.hits, homeOnly: false }
}

// WHY (TRDD-B6KWD0R2, issue 88): one JSON key that ends in "password=" makes the library fail on the whole result, and every secret in it then stayed visible. With this prefix no text is a JSON document, so the library reads each one as plain text and does not fail. One request holds all texts: the library ends at the first request it refuses. The name of the field goes before its text, because a value such as that of api_key is a secret only by its name. It sees less than the usual reading, so the result counts as unfinished. LIMIT: inside a text that is JSON, the value of a key that ends in "password=" stays visible.
const PLAIN = ":\n"
function leadOf(key: string): string {
  const name = key.replace(/[^\w.-]+/g, "")
  // An index of a list says nothing, and a very long key is no name.
  return /^\d*$/.test(name) || name.length > 64 ? PLAIN : `${PLAIN}${name}: `
}
async function readAsPlain($: EngineInterface, runner: string, bridge: string, value: unknown, failed: Reading, way: Way): Promise<Reading> {
  const texts = textsOf(value).map(({ text, key }) => ({ text, lead: leadOf(key) }))
  const reading = parseReply(await ask($, runner, bridge, JSON.stringify(texts.map(({ text, lead }) => lead + text)), way))
  if (!reading.ok) return failed
  const read = reading.value
  if (!isTextList(read) || read.length !== texts.length || !texts.every(({ lead }, at) => read[at]?.startsWith(lead))) return failed
  return { ...reading, value: putTexts(value, texts.map(({ lead }, at) => (read[at] ?? "").slice(lead.length))), unfinished: true }
}

// Whether the library can read a harmless text. WHY (TRDD-RWJYWWZY): a run that timed out, crashed or gave an unusable reply looks the same when the library cannot run at all and when only this text broke it. If the harmless text is read, this text was the cause.
async function answersAtAll($: EngineInterface, bridge: string): Promise<boolean> {
  for (const runner of RUNNERS) if (parseReply(await attempt($, runner, bridge, requestLine(JSON.stringify("x")))).ok) return true
  return false
}

async function run($: EngineInterface, input: unknown, now: () => number): Promise<ShieldResult> {
  const serialized = JSON.stringify(input)
  if (serialized === undefined) return { ok: false, reason: "input is not JSON-serializable" }

  const paths = await libraryPaths($)
  if (paths === undefined) return { ok: false, reason: NO_DATA_FOLDER }
  const { ssc, bridge } = paths

  // Owner decision: check the latest release on every run; any failure keeps the installed copy.
  let updateNote = ""
  try {
    const latest = await sharedLatestTag($, now())
    if (latest !== (await installedVersion($, ssc, bridge))) await install($, ssc, bridge, latest)
  } catch (error) {
    updateNote = ` (update failed: ${describe(error)})`
  }
  if (!(await $.fs.exists(bridge).catch(() => false))) return { ok: false, reason: `library is not installed${updateNote}` }

  const way = wayOf(BRIDGE_TIMEOUT_MS, false, now)
  const stdin = requestLine(serialized)
  let got: Attempt = { kind: "unrunnable" }
  let used: (typeof RUNNERS)[number] = RUNNERS[0]
  for (const runner of RUNNERS) {
    used = runner
    got = await attempt($, runner, bridge, stdin)
    if (got.kind === "reply") break
  }
  const { homeOnly, ...result } = await readInPieces($, used, bridge, await readWithoutCodes($, used, bridge, parseReply(got), way), way)
  // WHY a failure (issue 92): this text goes to an outside service, so a text that was not read completely is not sent.
  if (result.ok && result.unfinished) return { ok: false, reason: "a further reading for secrets did not finish", unread: true }
  if (!result.ok && (refused(got) || (await answersAtAll($, bridge)))) return { ...result, unread: true }
  // WHY the rewritten text stays and only the count goes (issue #77): a home path is private, so its rewrite must reach Jev and not the name, but it is no secret. Counted as one, it voided every Jev allow of a command that names a folder under ~/.claude/projects, whose name holds the home path with dashes.
  return homeOnly && result.ok ? { ...result, hits: 0 } : result
}

// `now` is injectable for tests only (the clock of the 5 s lookup share); callers pass two arguments.
export async function redactWithLibrary($: EngineInterface, input: unknown, now: () => number = Date.now): Promise<ShieldResult> {
  try {
    return await run($, input, now)
  } catch (error) {
    return { ok: false, reason: `library redaction failed: ${describe(error)}` }
  }
}

// ===== the output path (TRDD-SI80L1C3): install at session start, then redact tool results with the installed copy =====

export type InstallResult = { ok: true; version: string } | { ok: false; reason: string; hasCopy: boolean }

// WHY at session start (owner 2026-12-10: the library "can be installed in the CLAUDE_PLUGIN_DATA folder like any node module library when the plugin itself is installed or updated"): the plugin docs' dependency pattern is a start-up check that installs when the copy is missing or its version changed. Here the version is the latest release tag, checked and fetched with the same lookup, sha256 check and rename as the Jev path; nothing runs an npm install script. It never throws: the caller starts it un-awaited and only records the result.
// WHY its own lookup, not the 5 s share: the share belongs to the Jev path (one ask's two redactions), which the owner ordered to check the release on every run (2026-12-09); a session-start lookup must not stand in for an ask's own.
export async function installLibrary($: EngineInterface): Promise<InstallResult> {
  let paths: LibraryPaths | undefined
  try {
    paths = await libraryPaths($)
    if (paths === undefined) return { ok: false, reason: NO_DATA_FOLDER, hasCopy: false }
    const latest = await latestTag($)
    if (latest !== (await installedVersion($, paths.ssc, paths.bridge))) await install($, paths.ssc, paths.bridge, latest)
    return { ok: true, version: latest }
  } catch (error) {
    const bridge = paths?.bridge
    const hasCopy = bridge === undefined ? false : await $.fs.exists(bridge).catch(() => false)
    return { ok: false, reason: describe(error), hasCopy }
  }
}

// WHY 20 s, not the Jev path's 40 s: this runs on every tool result while the mod is on, so a hung library must cost little; a result it cannot redact in time goes on unredacted (the caller logs that once). Raised from 5 s (owner 2026-12-11: the host is always overloaded; a tiny result once took 3.6 s at load 110 to 140).
const OUTPUT_TIMEOUT_MS = 20_000
// The runner that last answered, tried first next time, so a machine with no node pays the missing node once per load.
let outputRunner: (typeof RUNNERS)[number] | undefined

// The output path: the installed copy only, never a release lookup or a download (installLibrary keeps it current at session start), and no second runner after a timeout, so a slow machine costs one timeout per result, not two. `now` is injectable for tests only. Never throws.
export async function redactInstalled($: EngineInterface, input: unknown, now: () => number = Date.now): Promise<ShieldResult> {
  try {
    const serialized = JSON.stringify(input)
    if (serialized === undefined) return { ok: false, reason: "input is not JSON-serializable" }
    const paths = await libraryPaths($)
    if (paths === undefined) return { ok: false, reason: NO_DATA_FOLDER }
    if (!(await $.fs.exists(paths.bridge).catch(() => false))) return { ok: false, reason: "library is not installed" }
    const order = outputRunner === undefined ? [...RUNNERS] : [outputRunner, ...RUNNERS.filter((r) => r !== outputRunner)]
    const way = wayOf(OUTPUT_TIMEOUT_MS, true, now)
    let got: Attempt = { kind: "unrunnable" }
    for (const runner of order) {
      const started = now()
      got = await ask($, runner, paths.bridge, serialized, way)
      if (got.kind === "reply") {
        outputRunner = runner
        break
      }
      if (now() - started >= OUTPUT_TIMEOUT_MS) return { ok: false, reason: `the library gave no answer within ${OUTPUT_TIMEOUT_MS / 1000} s` }
    }
    // WHY the input goes back when only home paths were rewritten (issue #2): that rewrite writes no mark, so it was logged as an unredacted result and used up the one warning per cause. The op stays "jsonl": it decodes each string first, while op "all" scans the raw JSON text and misses a secret at the start of a line.
    const runner = outputRunner ?? RUNNERS[0]
    const asked = parseReply(got)
    const whole = refused(got) ? await readAsPlain($, runner, paths.bridge, input, asked, way) : asked
    const { homeOnly, ...result } = await readInPieces($, runner, paths.bridge, await readWithoutCodes($, runner, paths.bridge, whole, way), way)
    // A refused result in which the plain reading hid nothing is still reported as not redacted: the plain reading sees less.
    if (!asked.ok && result.ok && (homeOnly || result.hits === 0)) return asked
    return homeOnly && result.ok ? { ...result, value: input, hits: 0 } : result
  } catch (error) {
    return { ok: false, reason: `library redaction failed: ${describe(error)}` }
  }
}
