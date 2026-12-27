// TRDD-6HBA9BSZ (issue 70): a Markdown file directly in the home plans folder of Claude Code is not a write outside the project.
import { expect, test } from "claude-code/testing"
import { codeFloor, DANGLING_LINK } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"

const env: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }
const SH = "sh"
const PLANS = "/Users/dev/.claude/plans"
const writes = (tool: string, path: string, real: string | null | undefined) => codeFloor(tool, { file_path: path }, env, real)

test("a Markdown file directly in the home plans folder is not denied as outside the project", () => {
  for (const tool of ["Write", "Edit", "MultiEdit"]) expect([tool, writes(tool, PLANS + "/a-plan.md", PLANS + "/a-plan.md")]).toEqual([tool, null])
  expect(writes("Write", "~/.claude/plans/a-plan.md", PLANS + "/a-plan.md")).toBeNull()
})

test("its neighbours stay denied: a link, a subfolder, another ending, dots, another folder", () => {
  const cases: Array<[string, string, string | null | undefined]> = [
    ["link to another file", PLANS + "/a.md", "/Users/dev/notes.md"],
    ["real path unknown", PLANS + "/a.md", null],
    ["no real path", PLANS + "/a.md", undefined],
    ["subfolder", PLANS + "/sub/a.md", PLANS + "/sub/a.md"],
    ["other ending", PLANS + "/a." + SH, PLANS + "/a." + SH],
    ["double ending", PLANS + "/a.md." + SH, PLANS + "/a.md." + SH],
    ["dots in the path", PLANS + "/../plans/a.md", PLANS + "/a.md"],
    ["dots out of the folder", PLANS + "/../a.md", "/Users/dev/.claude/a.md"],
    ["a sibling of the folder", "/Users/dev/.claude/plans.md", "/Users/dev/.claude/plans.md"],
    ["another folder", "/Users/dev/.claude/agents/a.md", "/Users/dev/.claude/agents/a.md"],
    ["a file that may be read as instructions", PLANS + "/CLAUDE.md", PLANS + "/CLAUDE.md"],
    ["the same in another spelling", PLANS + "/claude.local.md", PLANS + "/claude.local.md"],
    ["the same for other agents", PLANS + "/AGENTS.md", PLANS + "/AGENTS.md"],
    ["the same for one more agent", PLANS + "/GEMINI.md", PLANS + "/GEMINI.md"],
    ["the same with a letter that the disk takes for an s", PLANS + "/agent\u017F.md", PLANS + "/agent\u017F.md"],
    // Long enough that the text after the length of the folder still ends in .md and holds no slash.
    ["a long name in the home folder", "/Users/dev/a-long-file-name-here.md", "/Users/dev/a-long-file-name-here.md"],
    ["another home", "/Users/other/.claude/plans/a.md", "/Users/other/.claude/plans/a.md"],
    ["a plans folder elsewhere", "/Users/dev/x/.claude/plans/a.md", "/Users/dev/x/.claude/plans/a.md"],
  ]
  expect(cases.map(([id, path, real]) => [id, writes("Write", path, real)])).toEqual(cases.map(([id]) => [id, "file-outside-project"]))
  expect(writes("Write", PLANS + "/a.md", DANGLING_LINK + PLANS + "/a.md")).toBe("file-unresolved-link")
  expect(codeFloor("Write", { file_path: "/.claude/plans/a.md" }, { ...env, home: "" }, "/.claude/plans/a.md")).toBe("file-outside-project")
})
