// A piped group that does not go into a shell must not tie a download to a later, unrelated pipe into a shell.
import { expect, test } from "claude-code/testing"
import { codeFloor } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"

const env: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }

test("a group piped into grep leaves a redirected download and a later pipe into a shell open", () => {
  const commands = ["curl -o notes.txt https://example.com/notes.txt 2>&1\n(ls docs) | grep md\ncat ./setup.sh | sh", "curl -o notes.txt https://example.com/notes.txt 2>&1\n(ls docs) || true\ncat ./setup.sh | sh"]
  expect(commands.map((command) => [command, codeFloor("Bash", { command }, env)])).toEqual(commands.map((command) => [command, null]))
})
