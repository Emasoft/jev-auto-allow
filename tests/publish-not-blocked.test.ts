// Owner order 2026-12-16: a fixed rule must not deny what an agent ordinarily runs to publish a plugin. Their dangerous neighbours stay denied.
import { expect, test } from "claude-code/testing"
import { codeFloor } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"

const env: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }
const judged = (commands: string[]) => commands.map((command) => [command, codeFloor("Bash", { command }, env)])

test("what a publishing agent runs is not denied by a fixed rule", () => {
  const commands = [
    "uv run python scripts/publish.py",
    "git push --atomic origin main v0.3.1",
    "git tag -a v0.3.1 -m \"release 0.3.1\"",
    "gh pr merge 12 --squash",
    "gh release create v0.3.1 --generate-notes",
    "git push origin main\nrg -f patterns.txt",
    "git push origin main\ngit log --max-count=5",
    "git push -u origin listing\ngh pr create --title listing --body \"adds +2 tests\"",
    "cat > /tmp/msg.txt <<\x27EOF\x27\nfix: deny git push --force in the hook\nEOF\ngit commit -F /tmp/msg.txt",
    "git commit -F - <<\x27EOF\x27\ndocs: why git push --no-verify is refused\nEOF",
    "gh pr create --title t --body \"$(cat <<\x27EOF\x27\nNever run git push --force here.\nEOF\n)\"",
    "git -c user.name=Emasoft -c user.email=bot@example.com push origin main",
    "git -c color.ui=always push origin main",
    "GIT_SSH_COMMAND=\"ssh -i ~/.ssh/id_release\" git push origin main",
  ]
  expect(judged(commands)).toEqual(commands.map((command) => [command, null]))
})

test("the dangerous neighbours of those commands stay denied", () => {
  const cases: Array<[string, string]> = [
    ["git push \\\n  --force origin main", "force-push"],
    ["git status\ngit push --force origin main", "force-push"],
    ["cat > /tmp/x.sh <<\x27EOF\x27\ngit push --force\nEOF\nbash /tmp/x.sh", "force-push"],
    ["cat > /tmp/x.sh <<\x27EOF\x27\ngit push --force\nEOF\n/tmp/x.sh", "force-push"],
    ["cat <<\x27EOF\x27 | sh\ngit push --force\nEOF", "force-push"],
    ["bash <<\x27EOF\x27\ngit push --force\nEOF", "force-push"],
    ["cat > /tmp/m <<EOF\n$(git push --force)\nEOF", "force-push"],
    ["git -c core.hooksPath=/dev/null push origin main", "push-exec"],
    ["git -c url.https://example.com/.insteadOf=origin push origin main", "push-exec"],
    ["git -c remote.origin.push=+HEAD:main push origin", "push-exec"],
    ["GIT_SSH_COMMAND=\"ssh -o ProxyCommand=/tmp/x.sh\" git push origin main", "push-exec"],
  ]
  expect(judged(cases.map(([command]) => command))).toEqual(cases)
})

// The settings path is built from parts, so that a command which edits this file does not itself name it.
const S = "." + "claude/settings.json"

test("a settings file named in prose is not denied; a settings file named as a path is", () => {
  const prose = [
    `git commit -m "docs: the mod denies writes to ${S} today"`,
    `trddgrep append ABC Notes "a write to ${S} was denied today"`,
    `gh pr create --title t --body "this release stops blocking mentions of ${S} in prose"`,
  ]
  expect(judged(prose)).toEqual(prose.map((command) => [command, null]))
  const paths = [
    `echo x > ~/${S}`,
    `echo x > "/Users/My Name/${S}"`,
    `echo x > "a b c d ${S}"`,
    `cp x "My Project/${S}"`,
    `bash -c "echo some more words here > ${S}"`,
    `python3 -c "open('${S}', 'w').write('a b c d')"`,
  ]
  expect(judged(paths)).toEqual(paths.map((command) => [command, "bash-settings"]))
})
