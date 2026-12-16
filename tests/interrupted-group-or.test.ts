// || and && end the pipeline of a closed group, so a later pipe into a shell is not the group output.
import { expect, test } from "claude-code/testing"
import { codeFloor } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"

const env: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }

test("a group followed by || or && is not tied to a later pipe into a shell", () => {
  const commands = [
    "curl -o notes.txt https://example.com/notes.txt 2>&1\n(ls docs) || cat ./setup.sh | sh",
    "curl -o notes.txt https://example.com/notes.txt 2>&1\n(ls docs) | grep md || cat ./setup.sh | sh",
    "curl -o notes.txt https://example.com/notes.txt 2>&1\n(ls docs) && cat ./setup.sh | sh",
  ]
  expect(commands.map((command) => [command, codeFloor("Bash", { command }, env)])).toEqual(commands.map((command) => [command, null]))
})
