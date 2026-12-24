import type { EngineInterface } from "claude-code"
import { logNow } from "./log.js"
import { installLibrary, redactInstalled } from "./shield-runtime.js"

// WHY this module (TRDD-SI80L1C3, owner 2026-12-10: "you can simply do it yourself with secrets-shield-core library on every command or menu that the auto-allow reads before sending the output to the agent"): while the mod is on, a tool result is passed through the installed secrets-shield-core copy (shield-runtime.ts, redactInstalled) before the model reads it. Only the library's changes alter a result: one it leaves alone goes on as the very object the hooks beneath returned. It never blocks or fails a call: a result it cannot redact goes on unredacted, with one log line per cause per load.

// A redaction mark, matched loosely (`[JANITOR-REDACTED:<kind>]` as secrets-shield-core v0.2.1 writes it, `[REDACTED:<kind>]`, `[REDACTED]`, `[X-REDACTED-BY-Y]`) so a release that renames its prefix still has its marks found. A result the library changed without a mark this pattern knows goes on unredacted (redactOutput), so every mark the model is shown is one the write guard refuses.
export const MARK = /\[(?:[A-Z][A-Z0-9]*-)?REDACTED(?:[:-][A-Za-z0-9_.:-]+)?\]/g

// The library's own shape (its MARK_BODY in v0.2.1), refused by the write guard always, whatever the switch and whatever this load delivered.
const LIBRARY_MARK = /^\[JANITOR-REDACTED:[A-Za-z0-9_-]+\]$/
// Looser marks this load handed the model in a redacted result. WHY only those: `[REDACTED]` and its kin are common in code and docs, so a guard that refused every one would refuse ordinary writes in every project, with the mod off. Forgotten on reload (resetOutputRedaction).
const delivered = new Set<string>()
const guarded = (mark: string): boolean => LIBRARY_MARK.test(mark) || delivered.has(mark)

// WHY 1 MiB: the reply comes back through $.process.run, which keeps 4 MiB of stdout, and JSON escaping can grow a text several times. Results are usually far smaller (Bash keeps about 30,000 characters inline, a Read about 25,000 tokens); a larger one goes on unredacted, with one log line.
export const OUTPUT_MAX_CHARS = 1024 * 1024

export function countMarks(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const [mark] of text.matchAll(MARK)) counts.set(mark, (counts.get(mark) ?? 0) + 1)
  return counts
}

// The marks `after` holds more often than `before`: the ones a write would add to a file.
export function addedMarks(after: string, before: string): string[] {
  const had = countMarks(before)
  return [...countMarks(after)].filter(([mark, n]) => n > (had.get(mark) ?? 0)).map(([mark]) => mark)
}

type Path = readonly (string | number)[]

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

// Strings that carry bytes, not text: a Read of an image or a PDF and its page images (`base64`), an MCP resource (`blob`), an MCP image or audio block (`data` beside `type`), Bash stdout flagged `isImage`. WHY they skip the library: they are most of such a result's size, and a mark written inside one would break the image; they hold no secret a person typed.
const BINARY_KEYS = new Set(["base64", "blob"])
const BINARY_BLOCKS = new Set(["image", "audio"])
// Deeper nodes go to the library as they are (nothing is stripped there), which only costs time.
const MAX_DEPTH = 64

function binaryPaths(value: unknown): Path[] {
  const found: Path[] = []
  const walk = (node: unknown, at: Path, depth: number): void => {
    if (depth > MAX_DEPTH) return
    if (Array.isArray(node)) {
      node.forEach((child, i) => walk(child, [...at, i], depth + 1))
      return
    }
    if (!isRecord(node)) return
    for (const [key, child] of Object.entries(node)) {
      if (key === "__proto__") continue
      const bytes = BINARY_KEYS.has(key) || (key === "data" && typeof node.type === "string" && BINARY_BLOCKS.has(node.type)) || (key === "stdout" && node.isImage === true)
      if (bytes && typeof child === "string") found.push([...at, key])
      else walk(child, [...at, key], depth + 1)
    }
  }
  walk(value, [], 0)
  return found
}

function getAt(root: unknown, path: Path): unknown {
  let node = root
  for (const step of path) {
    if (typeof step === "number" ? !Array.isArray(node) : !isRecord(node)) return undefined
    node = (node as Record<string | number, unknown>)[step]
  }
  return node
}

function setAt(root: unknown, path: Path, value: unknown): boolean {
  const parent = getAt(root, path.slice(0, -1))
  const last = path[path.length - 1]
  if (last === undefined || (typeof last === "number" ? !Array.isArray(parent) : !isRecord(parent))) return false
  ;(parent as Record<string | number, unknown>)[last] = value
  return true
}

// A string or an object key the library could find a secret in; nothing to scan means no child process at all.
function hasText(node: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return true
  if (typeof node === "string") return node !== ""
  if (Array.isArray(node)) return node.some((child) => hasText(child, depth + 1))
  if (!isRecord(node)) return false
  return Object.entries(node).some(([key, child]) => key !== "" || hasText(child, depth + 1))
}

// partial: the result was read for secrets, but not completely (shield-runtime.ts, unfinished). error: this module failed itself (noteError).
export type PassCause = "library" | "size" | "mark" | "shape" | "partial" | "error"

export type OutputVerdict =
  | { kind: "same" }
  | { kind: "redacted"; value: unknown; marks: string[] }
  | { kind: "passed"; cause: PassCause; reason: string }

// One tool result through the installed library: "same" when there is nothing to change, "redacted" with the library's value (binary strings put back), "passed" when it could not be redacted. `now` is injectable for tests only.
export async function redactOutput($: EngineInterface, value: unknown, now?: () => number): Promise<OutputVerdict> {
  const whole = JSON.stringify(value)
  if (whole === undefined) return { kind: "same" }
  const sent = JSON.parse(whole) as unknown
  const binaries = binaryPaths(sent).map((path) => ({ path, text: getAt(sent, path) }))
  for (const { path } of binaries) setAt(sent, path, "")
  if (!hasText(sent)) return { kind: "same" }
  const serialized = JSON.stringify(sent)
  if (serialized.length > OUTPUT_MAX_CHARS) return { kind: "passed", cause: "size", reason: `the result is larger than ${OUTPUT_MAX_CHARS} characters` }
  const done = await redactInstalled($, sent, now)
  if (!done.ok) return { kind: "passed", cause: "library", reason: done.reason }
  if (done.unfinished) await notePassed($, { cause: "partial", reason: "the library refused a part of it, or a further reading failed or found no time left" })
  const out = JSON.stringify(done.value) ?? ""
  if (out === serialized) return { kind: "same" }
  const marks = addedMarks(out, serialized)
  if (marks.length === 0) return { kind: "passed", cause: "mark", reason: "the library changed it but wrote no mark the write guard knows" }
  for (const { path, text } of binaries) {
    if (getAt(done.value, path) !== "" || !setAt(done.value, path, text)) return { kind: "passed", cause: "shape", reason: "the library changed the shape of the result" }
  }
  for (const mark of marks) delivered.add(mark)
  return { kind: "redacted", value: done.value, marks }
}

// ===== one log line per cause per load (the continuity rule: never a line per tool call) =====

const logged = new Set<PassCause>()
let install: { state: "running" } | { state: "done" } | { state: "failed"; reason: string } = { state: "done" }

// Called by register: a reload starts with no lines logged and the session.start that follows installs again.
// Called by register: a reload starts with no lines logged, no delivered marks remembered, and the session.start that follows installs again.
export function resetOutputRedaction(): void {
  logged.clear()
  delivered.clear()
  install = { state: "done" }
}

// WHY un-awaited: the engine awaits the first session.start before turn one, and the install makes a network lookup and maybe a download; a tool result that comes before it ends uses whatever copy is there. A failure is kept for the first unredacted result's log line, and the next session start tries again. Never throws.
export function startLibraryInstall($: EngineInterface): void {
  try {
    install = { state: "running" }
    void installLibrary($).then(
      (result) => {
        install = result.ok || result.hasCopy ? { state: "done" } : { state: "failed", reason: result.reason }
      },
      () => {
        install = { state: "done" }
      },
    )
  } catch {
    install = { state: "done" }
  }
}

function installNote(): string {
  if (install.state === "running") return " (the install started at session start had not finished)"
  if (install.state === "failed") return ` (the install at session start failed: ${install.reason}; the next session start tries again)`
  return ""
}

export async function notePassed($: EngineInterface, verdict: { cause: PassCause; reason: string }): Promise<void> {
  if (logged.has(verdict.cause)) return
  logged.add(verdict.cause)
  const what = verdict.cause === "partial" ? "a tool result was not read completely for secrets, so one may be visible to the model" : "a tool result went to the model unredacted"
  try {
    await logNow($, `${what}: ${verdict.reason}${verdict.cause === "library" ? installNote() : ""}. Not logged again for this cause until the next session start.`)
  } catch {
    // A log that fails must not reach the tool result.
  }
}

// WHY (issue 97): a failure of this module lets the result go on with its secrets visible, and that was silent. Only the name of the error is written: its message can quote the text.
async function noteError($: EngineInterface, error: unknown): Promise<void> {
  await notePassed($, { cause: "error", reason: `the redaction failed (${error instanceof Error ? error.name : typeof error})` })
}

// ===== the two rewrite points =====

type PostToolUseAnswer = { updatedToolOutput?: unknown; updatedMCPToolOutput?: unknown }

// classic.PostToolUse: what the model will read is a settings hook's rewrite when one was made, else the tool's own result. The redacted copy goes back in the same field (`updatedToolOutput` works for every tool, MCP included, per the hooks reference). Returns `below` itself when nothing changes, also when it fails itself (one log line). Never throws.
export async function redactPostToolUse<A extends PostToolUseAnswer>($: EngineInterface, toolResponse: unknown, below: A): Promise<A> {
  try {
    const field = below.updatedToolOutput === undefined && below.updatedMCPToolOutput !== undefined ? "updatedMCPToolOutput" : "updatedToolOutput"
    const verdict = await redactOutput($, below[field] ?? toolResponse)
    if (verdict.kind === "redacted") return { ...below, [field]: verdict.value } as A
    if (verdict.kind === "passed") await notePassed($, verdict)
    return below
  } catch (error) {
    await noteError($, error)
    return below
  }
}

// tool.run for Bash: a failed command (non-zero exit) never reaches PostToolUse, whose failure event cannot rewrite, so its error text is redacted here and handed back as the call's error (`{ deny }` "is the call's error, as a tool's own"). The error reads as core's `{ isError, text }` or, from a hook beneath, as `{ deny }`; both are what the model reads. Returns `ran` itself otherwise, also when it fails itself (one log line). Never throws: in the hook's .catch next(e) replays what the call answered, so the text would go on unredacted without that line.
export async function redactToolError<R>($: EngineInterface, ran: R): Promise<R | { deny: string }> {
  try {
    const answer = ran as { isError?: unknown; text?: unknown; deny?: unknown }
    const error = typeof answer.deny === "string" ? answer.deny : answer.isError === true && typeof answer.text === "string" ? answer.text : undefined
    if (error === undefined) return ran
    const verdict = await redactOutput($, error)
    if (verdict.kind === "redacted" && typeof verdict.value === "string") return { deny: verdict.value }
    if (verdict.kind === "passed") await notePassed($, verdict)
    return ran
  } catch (error) {
    await noteError($, error)
    return ran
  }
}

// ===== the write guard: no Edit, Write or NotebookEdit puts a mark into a file =====

type Write = { file: string | undefined; added: string; replaced: string | undefined }

// What a call would write and what it replaces: an Edit's old_string (the file holds it, so its marks are already there), else the current file, read by the caller.
function writeOf(input: unknown): Write | undefined {
  if (!isRecord(input)) return undefined
  const text = (key: string): string | undefined => (typeof input[key] === "string" ? (input[key] as string) : undefined)
  if (input.tool === "Edit") return { file: undefined, added: text("new_string") ?? "", replaced: text("old_string") ?? "" }
  if (input.tool === "Write") return { file: text("file_path"), added: text("content") ?? "", replaced: undefined }
  if (input.tool === "NotebookEdit" && input.edit_mode !== "delete") return { file: text("notebook_path"), added: text("new_source") ?? "", replaced: undefined }
  return undefined
}

export function writeRefusal(marks: string[]): string {
  return `jev-auto-allow refused this write: it would put ${marks.join(", ")} into the file. That mark stands where a secret was hidden from a tool result you read; writing it would replace the real value in the file. Leave that part of the file as it is and edit around it, or ask the person for the value.`
}

// The refusal for a call that would add a guarded mark the file does not already hold, or null. A file that cannot be read counts as empty (fail closed).
export async function writeGuard($: EngineInterface, input: unknown): Promise<string | null> {
  const write = writeOf(input)
  if (write === undefined || ![...countMarks(write.added).keys()].some(guarded)) return null
  let before = write.replaced
  if (before === undefined) {
    before = ""
    if (write.file !== undefined) {
      try {
        before = await $.fs.read(write.file)
      } catch {
        before = ""
      }
    }
  }
  const marks = addedMarks(write.added, before).filter(guarded)
  return marks.length === 0 ? null : writeRefusal(marks)
}

// The guard with no file read, for the hook's .catch: an Edit against its old_string, any other write against nothing.
export function writeGuardWithoutFile(input: unknown): string | null {
  const write = writeOf(input)
  if (write === undefined) return null
  const marks = addedMarks(write.added, write.replaced ?? "").filter(guarded)
  return marks.length === 0 ? null : writeRefusal(marks)
}
