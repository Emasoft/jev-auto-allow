// Shapes that got past the first version of the message exemptions.
import { expect, test } from "claude-code/testing"
import { codeFloor } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"

const env: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }
const judged = (commands: string[]) => commands.map((command) => [command, codeFloor("Bash", { command }, env)])
const Q = "\x27"
const open = `git commit -m "$(cat <<${Q}EOF${Q}`
const again = `echo "$(cat <<${Q}EOF${Q}\nx\nEOF\n)"`

test("a heredoc that closes inside the substitution hides nothing", () => {
  const cases: Array<[string, string]> = [
    [`${open}\nmsg\nEOF)"; git push --force origin main; ${again}`, "force-push"],
    [`${open}\nmsg\nEOF)"; sudo ls; ${again}`, "sudo"],
    [`${open}\nmsg)"; git push --force origin main; echo "x\nEOF\n)"`, "force-push"],
  ]
  expect(judged(cases.map(([command]) => command))).toEqual(cases)
})

test("a push whose config names a program is denied", () => {
  const cases: Array<[string, string]> = [
    ["git -c gpg.program=/tmp/x.sh push --signed origin main", "push-exec"],
    ["git -c remote.origin.vcs=evil push origin main", "push-exec"],
    ["git -ccore.hooksPath=/dev/null push origin main", "push-exec"],
  ]
  expect(judged(cases.map(([command]) => command))).toEqual(cases)
})
