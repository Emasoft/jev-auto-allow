// TRDD-N4ABQBQH: which pushes the fixed rules still deny, run through codeFloor itself.
import { expect, test } from "claude-code/testing"
import { codeFloor } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"
import { fastestMs, timedTest } from "./timing.js"

const env: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }
const floorOf = (command: string) => codeFloor("Bash", { command }, env)

const denied: Array<[string, string[]]> = [
  ["force-push", ["git push -fu origin main", "git push -4f origin main", "git push --m origin", `git push "--force" origin main`, `git push origin "+HEAD:main"`, `git "push" --force origin main`, `bash -c "git push -fu origin main"`]],
  ["push-no-verify", ["git push --no-veri origin main", `git push "--no-verify"`]],
  ["push-exec", ["git push --e=x /tmp/b main", "git push --receive-pack=x /tmp/b main", "git -c core.hooksPath=/dev/null push", "git -c \x27core.sshCommand=touch /tmp/x\x27 push origin main", `git -c "credential.helper=!/tmp/x.sh" push`, "git -c core.askPass=/tmp/x.sh push", "git --config-env core.sshCommand=X push", "GIT_SSH_COMMAND=/tmp/x.sh git push"]],
]

for (const [name, commands] of denied) {
  test(`${name}: every spelling is denied`, () => {
    for (const command of commands) expect([command, floorOf(command)]).toEqual([command, name])
  })
}

test("ordinary pushes, stash pushes, overrides on other subcommands and quoted mentions are not denied", () => {
  const open = ["git push", "git push -u origin main", "git push --follow-tags", "git push --recurse-submodules=check origin main", "git stash push -- a", "git -c core.pager=cat stash push", "git -c user.name=x commit -m wip", "GIT_SSH_COMMAND=/tmp/x.sh git fetch", `grep "git push --force" notes.md`, `echo ssh h "git push --force"`, "echo \x27git push --force\x27"]
  for (const command of open) expect([command, floorOf(command)]).toEqual([command, null])
})

test("escaped quotes, escaped spaces and an exec path do not hide a push", () => {
  const cases: Array<[string, string]> = [
    [String.raw`git commit -m "say \"hi" && git push "--force" origin main`, "force-push"],
    [String.raw`echo \" && git "push" --force origin main`, "force-push"],
    [String.raw`git -C My\ Project push --force origin main`, "force-push"],
    [String.raw`git -c core.sshCommand=touch\ /tmp/x push origin main`, "push-exec"],
    ["git --exec-path=/tmp/x push origin main", "push-exec"],
  ]
  const got = cases.map(([command]) => [command, floorOf(command)])
  expect(got).toEqual(cases)
})

timedTest("a long run of git words is judged fast", { timeoutMs: 120_000 }, () => {
  for (const command of ["git ".repeat(20000) + "push", "git -c a=b ".repeat(5000) + "status"]) {
    const ms = fastestMs(() => floorOf(command), 3000)
    expect(ms).toBeLessThan(3000)
  }
})
