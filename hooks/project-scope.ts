import type { EngineInterface } from "claude-code"
import { lexicalPath } from "./blast-radius.js"

// Which project a session belongs to, for the local settings (TRDD-VQ0GTN6U). Owner, 2026-12-23, verbatim: "each project must have its own local config settings."
// The rule is the one Claude Code documents for its memory: a git repository with all its worktrees and subfolders is one project; outside git it is the project folder.
// WHY by reading .git and not by asking git: a process can take minutes on an overloaded machine, and permission decisions wait for this answer.
// LIMIT: a worktree of a submodule is a project of its own, apart from the submodule.

// The key of a session root, once found. WHY kept: a decision reads it again and again, and it does not change while the folder stands.
const keys = new Map<string, string>()

export function resetProjectScope(): void {
  keys.clear()
}

// The real path of the folder that stands for the project. It throws when the folder cannot be read; it never answers a guess, because a wrong project would silently bring the wrong settings.
export async function projectKey($: EngineInterface): Promise<string> {
  const root = await $.session.root()
  const known = keys.get(root)
  if (known !== undefined) return known
  const key = await findProject($, await realFolder($, root))
  keys.set(root, key)
  return key
}

// WHY the real path: one folder can have two spellings (a symbolic link to a volume), and they must not get two sets of settings.
async function realFolder($: EngineInterface, folder: string): Promise<string> {
  const { realPath } = await $.fs.stat(folder, { resolve: true })
  if (typeof realPath !== "string") throw new Error(`the project folder ${folder} has no real path`)
  return realPath
}

async function findProject($: EngineInterface, root: string): Promise<string> {
  for (let folder = root; ; folder = folder.slice(0, folder.lastIndexOf("/"))) {
    const git = `${folder}/.git`
    if (await $.fs.exists(git)) return (await $.fs.stat(git)).kind === "dir" ? folder || "/" : await ownerOf($, folder, await $.fs.read(git))
    if (folder === "" || folder === "/") return root
  }
}

// A .git file names the git folder: <main>/.git/worktrees/<name> for a linked worktree, <parent>/.git/modules/<name> for a submodule.
async function ownerOf($: EngineInterface, folder: string, text: string): Promise<string> {
  const named = /^gitdir:[ \t]*(.+?)[ \t\r]*$/m.exec(text)?.[1]
  if (named === undefined) return folder
  const main = /^(.+)\/worktrees\/[^/]+\/?$/.exec(lexicalPath(named.startsWith("/") ? named : `${folder}/${named}`))?.[1]
  return main === undefined ? folder : await realFolder($, main.endsWith("/.git") ? main.slice(0, -"/.git".length) : main)
}
