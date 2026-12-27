// What the reader calls a removal: issue 124, scripts from standard input, and two programs that can run a command from a quoted argument.
import { expect, test } from "claude-code/testing"
import { parseRemoval, worktreeRemoval } from "../hooks/blast-radius.js"
import { fastestMs, timedTest } from "./timing.js"

const seen = (command: string) => {
  const parsed = parseRemoval(command)
  return parsed.isRemoval || parsed.unread
}

test("an interpreter that reads its script from standard input is seen, also under a file name of it and with node --check", () => {
  // WHY node --check stays refused (issue 125): it runs nothing by itself, but another option, NODE_OPTIONS or xargs can make node run the input, and both tries to tell them apart had holes.
  const runs = ["node < a.js", "cat a.js | node", "node - --check < a.js", "node --check < a.js", "node --check -r /dev/stdin < a.js", "python3 /dev/stdin < a.py", "cat a | sh /dev/fd/0", "python3 -c 'import shutil; shutil.rmtree(\"x\")' < a.js", "sh -s /dev/stdin"]
  expect(runs.filter((command) => !seen(command))).toEqual([])
  expect(["node --check a.js", "node --test a.test.mjs 2>&1 | grep -E 'ok'", "python3 a.py < data.csv", "python3 /dev/stdin"].filter(seen)).toEqual([])
})

test("issue 124: the one-time code of a second guard in front changes nothing; any other variable does", () => {
  const removal = { path: "/work/app/.claude/worktrees/x", isForced: true }
  const plain = "git worktree remove --force /work/app/.claude/worktrees/x"
  for (const command of [plain, `GIT_GUARD_OTP=123456 ${plain}`, `GIT_GUARD_OTP=aB3 git -C /work/app worktree remove --force /work/app/.claude/worktrees/x`]) expect([command, worktreeRemoval(command)]).toEqual([command, removal])
  for (const prefix of ["GIT_DIR=/x/.git", "GIT_WORK_TREE=/x", "PATH=/tmp/x", "GIT_GUARD_OTP=1 GIT_DIR=/x/.git", "GIT_GUARD_OTP=$(id)", "GIT_GUARD_OTP=1;", "GIT_GUARD_OTP="]) expect([prefix, worktreeRemoval(`${prefix} ${plain}`)]).toEqual([prefix, null])
})

test("a deletion inside an argument that git grep or printf runs is seen", () => {
  const runs = [
    "git grep -nO'rm -rf src' x", "git grep -O'rm -rf src' x", "git grep --open-files='rm -rf src' x", "git grep --open='rm -rf src' x", "git grep -3nO'rm -rf src' x", "git show --ext-diff 'rm -rf src'", "git log --output=x 'rm -rf src'",
    "printf '%d' 'argv[$(rm -rf src)1]'", "printf '%5.2f' 'a[`rm -rf src`]'", "printf '%*s' 'a[$(rm -rf src)]' x", "printf '%ld' 'argv[$(rm -rf src)1]'", "printf $'\\x25d' 'argv[$(rm -rf src)1]'", "printf '%d' $'argv[\\x24(rm -rf src)1]'",
    "printf '\\u0025d' 'argv[$(rm -rf src)1]'", "printf '\\U00000025d' 'argv[$(rm -rf src)1]'", "printf '\\u25 d' 'argv[$(rm -rf src)1]'", "printf '\\u''0025d' 'argv[$(rm -rf src)1]'", "printf -- '%d' 'argv[$(rm -rf src)1]'", "printf $NONE '%d' 'argv[$(rm -rf src)1]'", "printf '%s%%%d' x 'argv[$(rm -rf src)1]'", "printf '%05.3d' 'argv[$(rm -rf src)1]'",
  ]
  expect(runs.filter((command) => !seen(command))).toEqual([])
  const harmless = ["git grep -n 'rm -rf src'", "git log --oneline -1", "git grep --only-matching 'rm -rf src'", "printf '%s\\n' 'how to rm -rf src with $(pwd)'", "printf '%d files\\n' 3", "printf '%-10s|%b' 'rm -rf src' x", "printf '%%d %05.3s' 'rm -rf src'", "printf '100%%: rm -rf src'", "printf '\\u2713 how to rm -rf src'", "printf '%s\\n' '80% done: rm -rf src'", "printf -- '%s\\n' '80% done: rm -rf src'",
    // A capital O in the value of an option, and longer options that only begin alike.
    "git commit -m'TODO rm -rf src is refused'", "git commit -am'NO more rm -rf src'", "git log -S'TODO rm -rf src' --oneline", "git log -G'NO rm -rf src'", "git grep -n -e'TODO rm -rf src'", "git diff --ours 'rm -rf src'", "git grep --extended-regexp 'rm -rf (src|dist)'",
    "git commit -m 'why rm -rf src is refused'"]
  expect(harmless.filter(seen)).toEqual([])
})

// WHY 200000: the first pattern for the formats, never released, read such a run again from each of its digits.
timedTest("a printf format with a very long width is read in a time that grows with its length only", { timeoutMs: 120_000 }, () => {
  for (const format of ["%" + "0".repeat(200000) + "!", "%0".repeat(100001) + "!"]) {
    const command = `printf '${format}' 'rm -rf src'`
    let isSeen: boolean | null = null
    const ms = fastestMs(() => (isSeen = seen(command)), 3000)
    expect([format.slice(0, 4), isSeen, ms < 3000]).toEqual([format.slice(0, 4), true, true])
  }
})
