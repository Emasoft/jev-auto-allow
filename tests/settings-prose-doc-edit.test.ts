// Text written into a Markdown file may name a settings path. A call that could touch the settings file may not. The path is built from parts so this file can be written while the rule is live.
import { expect, test } from "claude-code/testing"
import { codeFloor } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"

const env: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }
const denied = (command: string) => codeFloor("Bash", { command }, env) !== null
const P = [".claude", "settings"].join("/")
const F = "/Users/dev/" + P + ".json"
const edit = (file: string, text: string) => "fastedit edit " + file + " --lines 1:1 --snippet " + text
const q = (text: string) => "\x27" + text + "\x27"

test("there is no exemption for a fastedit edit, not even of a README", () => {
  const commands = [edit("/work/app/README.md", q("Bash commands naming `" + P + "` are denied.")), edit("\"/work/app/docs/README.md\"", q("See " + P + ".json\nfor the switches."))]
  expect(commands.map((command) => [command, denied(command)])).toEqual(commands.map((command) => [command, true]))
})

test("any other call that names a settings path stays denied", () => {
  const commands = [
    edit(F, q("{}")),
    // .md files that Claude Code loads as agents, skills, commands or instructions, some with hooks
    edit("/Users/dev/.claude/agents/x.md", q("see " + P)),
    edit("/Users/dev/.claude/skills/x/SKILL.md", q("see " + P)),
    edit("/Users/dev/.claude/commands/README.md", q("see " + P)),
    edit("\"/Users/dev/.CLAUDE/agents/README.md\"", q("see " + P)),
    edit("/work/app/docs/../.claude/agents/README.md", q("see " + P)),
    edit("/work/app/skills/x/SKILL.md", q("see " + P)),
    edit("/work/app/CLAUDE.md", q("see " + P)),
    edit("/work/app/docs/rules.md", q("see " + P)),
    edit("README.md", q("see " + P)),
    edit("/Users/dev/" + P + ".md", q("x")),
    edit("/work/app/config.json", q("see " + P)),
    edit("\"$F\"", q("see " + P)),
    edit("/work/app/README.md", "\"$(cp evil.json " + F + ")\""),
    edit("/work/app/README.md", q("x")) + " && cp evil.json " + F,
    edit("/work/app/README.md", q("x")) + "\ncp evil.json " + F,
    "cp evil.json " + F + "; " + edit("/work/app/README.md", q("see " + P)),
  ]
  expect(commands.map((command) => [command, denied(command)])).toEqual(commands.map((command) => [command, true]))
})
