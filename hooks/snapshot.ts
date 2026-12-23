import { lexicalPath, parseRemoval, parseSafeDelete } from "./blast-radius.js"

// The snapshot script run before a Bash command while the mod is on (TRDD-SICC8TLX, TRDD-EFD0GANV).
// WHY an array of quoted lines and not a template string: the script holds `${...}` expansions, which a template or String.raw literal would read as its own placeholders. The runtime text is the lines joined with a newline, byte-identical to the tested script.
export const SNAPSHOT_SCRIPT: string = [
  "# Args: checkout folders. Saves tracked changes and stashes under refs/jev-auto-allow; changes no branch, index or file.",
  "export GIT_AUTHOR_NAME=jev-auto-allow GIT_AUTHOR_EMAIL=jev-auto-allow@localhost GIT_COMMITTER_NAME=jev-auto-allow GIT_COMMITTER_EMAIL=jev-auto-allow@localhost GIT_OPTIONAL_LOCKS=0",
  "export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=false GIT_CONFIG_KEY_1=core.hooksPath GIT_CONFIG_VALUE_1=/dev/null",
  "snap() {",
  "  cd \"$1\" || return 1",
  "  for s in $(git stash list --format=%H); do",
  "    git rev-parse -q --verify \"refs/jev-auto-allow/stashes/$s\" >/dev/null || git update-ref \"refs/jev-auto-allow/stashes/$s\" \"$s\" || return 1",
  "  done",
  "  index=$(git rev-parse --git-path index) || return 1",
  "  [ -f \"$index\" ] || return 0",
  "  # -p keeps the time git uses to tell which files it must read again.",
  "  cp -p \"$index\" \"$copy\" || return 1",
  "  staged=$(GIT_INDEX_FILE=$copy git write-tree 2>/dev/null) || staged=",
  "  # 3 = saved without the staged files: git cannot write them during a merge conflict.",
  "  [ -n \"$staged\" ] && ok=0 || ok=3",
  "  GIT_INDEX_FILE=$copy git add -u || return 1",
  "  tree=$(GIT_INDEX_FILE=$copy git write-tree) || return 1",
  "  head=$(git rev-parse -q --verify 'HEAD^{commit}') || head=",
  "  if [ -n \"$head\" ] && [ \"$tree\" = \"$(git rev-parse \"$head^{tree}\")\" ] && { [ -z \"$staged\" ] || [ \"$staged\" = \"$tree\" ]; }; then return $ok; fi",
  "  # Named by content: the same state is saved once, in every session.",
  "  ref=refs/jev-auto-allow/snapshots/$tree-${staged:-conflict}",
  "  git rev-parse -q --verify \"$ref\" >/dev/null && return $ok",
  "  set -- ${head:+-p \"$head\"}",
  "  if [ -n \"$staged\" ]; then",
  "    second=$(git commit-tree \"$staged\" \"$@\" -m 'jev-auto-allow: staged files') || return 1",
  "    set -- \"$@\" -p \"$second\"",
  "  fi",
  "  commit=$(git commit-tree \"$tree\" \"$@\" -m 'jev-auto-allow: snapshot before a command') || return 1",
  "  git update-ref \"$ref\" \"$commit\" || return 1",
  "  return $ok",
  "}",
  "dir=$(mktemp -d \"${TMPDIR:-/tmp}/jev-auto-allow.XXXXXX\") || exit 1",
  "copy=$dir/index",
  "trap 'rm -f \"$copy\" \"$copy.lock\"; rmdir \"$dir\"' EXIT",
  "code=0",
  "done_list=''",
  "for folder in \"$@\"; do",
  "  # WHY: a folder that has vanished from disk has nothing to save, so it never fails the run.",
  "  [ -d \"$folder\" ] || continue",
  "  # WHY: inside .git, or in a bare repository, git answers false: there are no working files to save, and that is no failure.",
  "  [ \"$(git -C \"$folder\" rev-parse --is-inside-work-tree 2>/dev/null)\" = false ] && continue",
  "  # WHY any failure counts: a git error here means work may not have been saved.",
  "  top=$(git -C \"$folder\" rev-parse --show-toplevel 2>/dev/null) || { code=1; continue; }",
  "  case \"$done_list\" in *\"|$top|\"*) continue;; esac",
  "  done_list=\"$done_list|$top|\"",
  "  ( snap \"$top\" )",
  "  case $? in 0) ;; 3) [ $code = 1 ] || code=3;; *) code=1;; esac",
  "done",
  "exit $code",
  "",
].join("\n")

// The save before a forced removal of a worktree (issue 96). WHY apart from the snapshot above: that one leaves untracked files out, and here the folder itself goes.
export const WORKTREE_SAVE_SCRIPT: string = [
  "# Args: a worktree folder. Saves everything in it that git does not ignore under refs/jev-auto-allow/worktrees; changes no branch, index or file.",
  "export GIT_AUTHOR_NAME=jev-auto-allow GIT_AUTHOR_EMAIL=jev-auto-allow@localhost GIT_COMMITTER_NAME=jev-auto-allow GIT_COMMITTER_EMAIL=jev-auto-allow@localhost GIT_OPTIONAL_LOCKS=0",
  "export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=false GIT_CONFIG_KEY_1=core.hooksPath GIT_CONFIG_VALUE_1=/dev/null",
  "cd \"$1\" || exit 1",
  "# The folder must be the top of a checkout, or the files of another one would be saved.",
  "[ \"$(git rev-parse --show-toplevel)\" = \"$(pwd -P)\" ] || exit 1",
  "index=$(git rev-parse --git-path index) || exit 1",
  "dir=$(mktemp -d \"${TMPDIR:-/tmp}/jev-auto-allow.XXXXXX\") || exit 1",
  "copy=$dir/index",
  "trap 'rm -f \"$copy\" \"$copy.lock\"; rmdir \"$dir\"' EXIT",
  "cp -p \"$index\" \"$copy\" || exit 1",
  "staged=$(GIT_INDEX_FILE=$copy git write-tree) || exit 1",
  "GIT_INDEX_FILE=$copy git add -A || exit 1",
  "# A nested repository or a submodule is kept as a link only, without its files.",
  "GIT_INDEX_FILE=$copy git ls-files -s > \"$dir/list\" || exit 1",
  "links=$(grep -c '^160000 ' \"$dir/list\"); rm -f \"$dir/list\"",
  "[ \"$links\" = 0 ] || exit 1",
  "tree=$(GIT_INDEX_FILE=$copy git write-tree) || exit 1",
  "head=$(git rev-parse -q --verify 'HEAD^{commit}') || exit 1",
  "ref=refs/jev-auto-allow/worktrees/$head-$tree-$staged",
  "set -- -p \"$head\"",
  "if [ \"$staged\" != \"$tree\" ]; then",
  "  second=$(git commit-tree \"$staged\" -p \"$head\" -m 'jev-auto-allow: staged files') || exit 1",
  "  set -- \"$@\" -p \"$second\"",
  "fi",
  "commit=$(git commit-tree \"$tree\" \"$@\" -m 'jev-auto-allow: worktree before its removal') || exit 1",
  "git update-ref \"$ref\" \"$commit\"",
  "",
].join("\n")

// WHY this exists: it decides two things: whether a FAILED snapshot refuses the command, and whether the command still tries a snapshot in the 60 s after a failure. A miss lets the command run without a snapshot after a failure; a false hit costs a refusal.
// WHY per segment and by the FIRST git or zip word: one regex over the whole text rescans the rest from every "git", which is quadratic on a long command, and this runs before every Bash command.
export function isDiscardCommand(command: string): boolean {
  return command.split(/[;&|\n]/).some((segment) => {
    if (/--remove-files\b|\btruncate\b/.test(segment)) return true
    const git = segment.search(/\bgit\b/)
    if (git >= 0 && /\b(?:checkout|restore|switch|stash[ \t]+(?:drop|clear|pop))\b/.test(segment.slice(git + 3))) return true
    const zip = segment.search(/\bzip\b/)
    return zip >= 0 && segment.slice(zip + 3).split(/[ \t]+/).some((word) => word === "--move" || (word.includes("m") && /^-[A-Za-z]+$/.test(word)))
  })
}

// What a tool.run hook that failed before next must still refuse: a removal (its checkpoint was not made) or a command that can discard work (its snapshot was not taken); null for every other command, which runs. WHY a parser that throws counts as a removal: a command that cannot be read cannot be called harmless.
export function refusalAfterHookFailure(command: string): "removal" | "discard" | null {
  try {
    const parsed = parseRemoval(command)
    if (parsed.isRemoval || parsed.unread || parseSafeDelete(command, "", true) !== null) return "removal"
    return isDiscardCommand(command) ? "discard" : null
  } catch {
    return "removal"
  }
}

// WHY: `cd inner && git checkout -- x` and `git -C inner ...` work in a folder other than the cwd, and a nested repository there needs its own snapshot. Each folder is read against the cwd and against the cd before it. WHY no full shell parse: an extra folder costs one git lookup, and a computed one ($X) cannot be known before it runs.
const FOLDER_WORD = /(?<=^|[\s;&|("'`])(?:(cd|pushd)[ \t]+(?:(?:-[A-Za-z]+|--)[ \t]+)*|(-C)[ \t]*)(?:"([^"$`\n]+)"|'([^'\n]+)'|([^\s;&|()"'$`]+))/g
const FOLDERS_MAX = 8
export function foldersNamed(command: string, cwd: string, home: string): string[] {
  const found = new Set<string>()
  let base = cwd
  for (const match of command.matchAll(FOLDER_WORD)) {
    const word = match[3] ?? match[4] ?? match[5] ?? ""
    const text = word === "~" || word.startsWith("~/") ? home + word.slice(1) : word
    const absolute = text.startsWith("/")
    for (const from of absolute ? [""] : [cwd, base]) found.add(lexicalPath(absolute ? text : `${from}/${text}`))
    if (match[2] === undefined) base = lexicalPath(absolute ? text : `${base}/${text}`)
    if (found.size >= FOLDERS_MAX) break
  }
  return [...found].slice(0, FOLDERS_MAX)
}
