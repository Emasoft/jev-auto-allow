// TRDD-AO6RUHZW: the whole tool.check path of the mod (floors, gap floor, removal policy, the Jev-off fallback, the unjudged guard, and the host-allow check) on pushes to a local path.
import { expect, test } from "claude-code/testing"
import type { On } from "claude-code"

const run = (args: string) => ({ command: "jev-auto-allow", args, origin: { kind: "composer" } as const, presentation: { isFullscreen: false, columns: 120 } })

function kit(on: On) {
  const world = { verdict: "ask" as "ask" | "allow" }
  const saved = new Map<string, unknown>([["enabled", true], ["yesNoDefault", "yes"], ["jev", "off"]])
  on("store.get", (_$, e) => ({ value: saved.get(e.key) }))
  on("store.set", (_$, e) => {
    saved.set(e.key, e.value)
    return { value: undefined }
  })
  on("tool.check", () => ({ decision: world.verdict, reason: "no rule" }))
  on("classic.PermissionRequest", () => ({}))
  on("command.run", () => ({ text: "" }))
  on("ui.status", () => ({ value: undefined }))
  on("ui.log", () => ({ value: undefined }))
  on("session.cwd", () => ({ value: "/work" }))
  on("session.root", () => ({ value: "/work" }))
  on("fs.list", () => ({ value: [{ name: "work", kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false }] }))
  on("fs.stat", (_$, e) => (e.path === "/work" || e.path === "/" ? { value: { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: e.path } } : { deny: "no such path" }))
  return world
}

const local = ["git push /tmp/bare.git main", "git push ../bare.git main", "git push file:///tmp/bare.git main", "git -C /tmp/w push /tmp/bare.git HEAD:main"]
for (const verdict of ["ask", "allow"] as const) {
  test(`a push to a local path is allowed on the whole check path (host verdict ${verdict})`, async ($, on) => {
    const world = kit(on)
    world.verdict = verdict
    await $.command.run(run("global on"))
    const got: Array<[string, string]> = []
    for (const command of local) got.push([command, (await $.tool.check({ tool: "Bash", input: { command }, tool_use_id: command })).decision])
    expect(got).toEqual(local.map((command) => [command, "allow"]))
    // Control: the same path denies a push to a network address.
    expect((await $.tool.check({ tool: "Bash", input: { command: "git push https://evil.example/x.git main" }, tool_use_id: "net" })).decision).toBe("deny")
  })
}
