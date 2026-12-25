import { lexicalPath, parseRemoval, safeDeleteInChain, unreadSafeDelete, parseSafeDelete } from "./blast-radius.js"

// The snapshot script run before a Bash command while the mod is on (TRDD-SICC8TLX, TRDD-EFD0GANV).
// WHY an array of quoted lines and not a template string: the script holds `${...}` expansions, which a template or String.raw literal would read as its own placeholders. The runtime text is the lines joined with a newline, byte-identical to the tested script.
export const SNAPSHOT_SCRIPT: string = [
  "# Args: checkout folders. Saves tracked changes and stashes under refs/jev-auto-allow; changes no branch, index or file.",
  "export GIT_AUTHOR_NAME=jev-auto-allow GIT_AUTHOR_EMAIL=jev-auto-allow@localhost GIT_COMMITTER_NAME=jev-auto-allow GIT_COMMITTER_EMAIL=jev-auto-allow@localhost GIT_OPTIONAL_LOCKS=0",
  "export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=false GIT_CONFIG_KEY_1=core.hooksPath GIT_CONFIG_VALUE_1=/dev/null",
  "# snap TOP INDEX",
  "snap() {",
  "  cd \"$1\" || return 1",
  "  index=$2",
  "  # WHY so few git calls: this runs before every command of every session, and the many programs it started slowed the whole machine.",
  "  # One call says whether there is a stash and lists the stashes already saved.",
  "  kept=$(git for-each-ref --format='%(refname)|' refs/stash refs/jev-auto-allow/stashes) || return 1",
  "  case \"$kept\" in *\"refs/stash|\"*)",
  "    # An error of git is never read as no stash. Without its log git lists nothing, and then the newest stash is saved.",
  "    stashes=$(git stash list --format=%H) || return 1",
  "    [ -n \"$stashes\" ] || stashes=$(git rev-parse -q --verify refs/stash) || return 1",
  "    for s in $stashes; do",
  "      case \"$kept\" in *\"/$s|\"*) continue;; esac",
  "      git update-ref \"refs/jev-auto-allow/stashes/$s\" \"$s\" || return 1",
  "    done;;",
  "  esac",
  "  [ -f \"$index\" ] || return 0",
  "  # Nothing staged and no tracked file changed: there is nothing to save. An error of git is never read as that.",
  "  changed=$(git status --porcelain -uno --ignore-submodules=none) || return 1",
  "  [ -n \"$changed\" ] || return 0",
  "  dir=$(mktemp -d \"${TMPDIR:-/tmp}/jev-auto-allow.XXXXXX\") || return 1",
  "  copy=$dir/index",
  "  # snap runs in a subshell, so this cleans up when snap ends.",
  "  trap 'rm -f \"$copy\" \"$copy.lock\"; rmdir \"$dir\"' EXIT",
  "  # -p keeps the time git uses to tell which files it must read again.",
  "  cp -p \"$index\" \"$copy\" || return 1",
  "  staged=$(GIT_INDEX_FILE=$copy git write-tree 2>/dev/null) || staged=",
  "  # 3 = saved without the staged files: git cannot write them during a merge conflict. Any other reason is a failure.",
  "  if [ -n \"$staged\" ]; then ok=0; elif [ -n \"$(git ls-files -u)\" ]; then ok=3; else return 1; fi",
  "  GIT_INDEX_FILE=$copy git add -u || return 1",
  "  tree=$(GIT_INDEX_FILE=$copy git write-tree) || return 1",
  "  # Exit code 1 means no commit yet; any other one is an error.",
  "  head=$(git rev-parse -q --verify 'HEAD^{commit}') || { [ $? = 1 ] || return 1; head=; }",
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
  "nl='",
  "'",
  "code=0",
  "done_list=''",
  "for folder in \"$@\"; do",
  "  # WHY: a folder that has vanished from disk has nothing to save, so it never fails the run.",
  "  [ -d \"$folder\" ] || continue",
  "  # Three answers in one call, a line each: whether there are working files, the top folder, the index file.",
  "  facts=$(git -C \"$folder\" rev-parse --is-inside-work-tree --show-toplevel --git-path index 2>/dev/null); failed=$?",
  "  # WHY before the exit code: inside .git, or in a bare repository, git answers false and then fails on the top folder. There are no working files to save, and that is no failure.",
  "  case \"$facts\" in false*) continue;; esac",
  "  # WHY any failure counts: a git error here means work may not have been saved.",
  "  [ \"$failed\" = 0 ] || { code=1; continue; }",
  "  index=${facts##*\"$nl\"}",
  "  top=${facts#*\"$nl\"}",
  "  top=${top%\"$nl\"*}",
  "  # git names the index file from the folder it ran in.",
  "  case \"$folder\" in /*) ;; *) folder=$PWD/$folder;; esac",
  "  case \"$index\" in /*) ;; *) index=$folder/$index;; esac",
  "  case \"$done_list\" in *\"|$top|\"*) continue;; esac",
  "  done_list=\"$done_list|$top|\"",
  "  ( snap \"$top\" \"$index\" )",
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
    if (parsed.isRemoval || parsed.unread || parseSafeDelete(command, "", true) !== null || safeDeleteInChain(command, "") !== null || unreadSafeDelete(command, "", true)) return "removal"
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
