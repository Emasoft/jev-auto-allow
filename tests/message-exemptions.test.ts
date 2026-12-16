// The exemptions for commit messages and PR bodies must not open a way around the fixed rules.
import { expect, test } from "claude-code/testing"
import { codeFloor } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"

const env: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }
const judged = (commands: string[]) => commands.map((command) => [command, codeFloor("Bash", { command }, env)])
// Built from parts, so that a command which edits this file does not itself name the settings file.
const S = "." + "claude/settings.json"
const Q = "\x27"

test("text that only looks like a message heredoc hides nothing", () => {
  const cases: Array<[string, string]> = [
    [`echo "cat <<${Q}EOF${Q}"\ngit push --force origin main\nEOF`, "force-push"],
    [`# cat <<${Q}EOF${Q}\ngit push --force origin main\nEOF`, "force-push"],
    [`echo "cat <<${Q}EOF${Q}"\nsudo ls\nEOF`, "sudo"],
    [`git commit -F - <<${Q}EOF${Q}\nmsg\nEOF\ngit push --force origin main\nEOF`, "force-push"],
    [`cat > /tmp/x.txt <<${Q}EOF${Q}\ngit push --force\nEOF\npython3 /tmp/x.txt`, "force-push"],
    [`cat > .git/hooks/pre-push <<${Q}EOF${Q}\ngit push --force\nEOF\ngit commit -F .git/hooks/pre-push`, "force-push"],
  ]
  expect(judged(cases.map(([command]) => command))).toEqual(cases)
})

test("a settings file stays protected outside the message argument of a known command", () => {
  const commands = [
    `cp x.json "My Very Cool Project/${S}"`,
    `tee "one two three four ${S}"`,
    `mv x "one two three four ${S}"`,
    `git commit -m "one two three four" && cp a ${S}`,
  ]
  expect(judged(commands)).toEqual(commands.map((command) => [command, "bash-settings"]))
})

test("GIT_SSH_COMMAND passes only as ssh with a key file", () => {
  const cases: Array<[string, string | null]> = [
    [`GIT_SSH_COMMAND="ssh -i ~/.ssh/id_release -o IdentitiesOnly=yes" git push origin main`, null],
    [`GIT_SSH_COMMAND="ssh -i k; /tmp/x.sh" git push origin main`, "push-exec"],
    [`GIT_SSH_COMMAND="ssh -i $(/tmp/x.sh)" git push origin main`, "push-exec"],
    [`GIT_SSH_COMMAND="ssh -F /tmp/cfg" git push origin main`, "push-exec"],
  ]
  expect(judged(cases.map(([command]) => command))).toEqual(cases)
})
