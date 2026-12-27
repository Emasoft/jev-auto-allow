import type { EngineInterface } from 'claude-code'

// Bounds on the preview. The radius is evidence for a classifier, not a
// listing: a deep or wide tree would cost more tokens than the decision it
// informs, so every dimension is capped and the cap is reported.
export const RADIUS_DEPTH_MAX = 3
export const RADIUS_ENTRIES_MAX = 200
export const RADIUS_NAMES_MAX = 10
export const RADIUS_OPERANDS_MAX = 6
export const RADIUS_LINES_MAX = 24

// 'unknown': the parser built the whole line in text (xargs, eval, an unread removal form); describeOperand prints it verbatim.
export type OperandKind = 'literal' | 'glob' | 'variable' | 'home' | 'root' | 'dash' | 'unknown'
// cdChain: the cd arguments (and git -C folders) in order that precede the removal; cdUnknown: a cd target that is not literal; cdLoose: a cd joined by ";", newline or "||" (the removal may run in the old folder). All three stay absent when unused so plain operands compare equal to { text, kind }.
// moveDest (orchestrator correction 2026-12-06): set on the source operands of a move (mv, rsync --remove-source-files) to the destination operand, or null when the destination is remote or cannot be read; absent on every other operand.
export type Operand = { text: string; kind: OperandKind; cdChain?: string[]; cdUnknown?: true; cdLoose?: true; tmpdir?: true; moveDest?: Operand | null }
// WHY exported: register.tsx routes a radius holding any of these phrases to the strict judge; one shared pattern keeps the producer and the consumer in step.
// WHY "not listed" (TRDD-VBABLM1V tier 1b): a target outside the project and the temp folders (under /usr or /Library, say) is described as not listed, so the evidence shows nothing about what it holds; it must reach the strict judge.
// WHY secret-shaped (review of T3-8 v2): the mask hides the name before redactInput runs, so the redacted flag never fires; a LISTED secret-shaped name (one of the 10 names or 5 file paths) routes the ask to the strict judge. A key file that sorts past the listed entries is not seen; accepted, recorded on TRDD-SICC8TLX.
export const RADIUS_STRICT = /\(capped|unreadable|cannot be resolved|cannot be previewed|not listed|secret-shaped file name/
export type RmParse = {
  isRemoval: boolean
  tool: string | null
  recursive: boolean
  force: boolean
  operands: Operand[]
  notes: string[]
  // Lines printed after the operand lines (git rm: what the removal leaves in git history); empty for every other tool.
  remarks: string[]
  // WHY nested: the removal was found inside a `bash -c` string or runs through `docker exec` / `kubectl exec`, so it is not the lone local simple command of the line (B7 "nothing to remove" needs a lone local command).
  nested: boolean
  // WHY unread and covered (C1, TRDD-VBABLM1V batch 3): the net. covered holds the source spans [start, end) of the current segment that the parser read (a removal head, the key word of git rm / git clean / find -delete, a -c payload that gets its own nested pass, or a whole segment described by a strict line). unread is set when any removal MENTION lies outside every covered span, so a removal word in a place the parser did not read can never pass as "nothing to remove". Kept apart from isRemoval: a command that only mentions a removal (grep "rm -rf" f) stays a non-removal for the parser tests and gets only the strict NET line from blastRadius.
  unread: boolean
  covered: Array<[number, number]>
  // For the text of a refusal only (unsettledRemovalReason, TRDD-IHE02K4N): the step of the command being read (steps are the parts between ; & | and newlines), and the first thing that set unread.
  step: number
  steps: number
  unreadAt: string | null
}

export type RadiusOptions = {
  resolve: (abs: string) => Promise<string | null> // realPathOf, injected by the caller
  home: string // absolute home folder ('' when unknown)
  root: string // absolute project root (real path)
  cwd: string // absolute working directory
  budget: number // max characters to return
  tmpdir: string | null // the mod TMPDIR (null when unknown or unreadable; register.tsx passes null while the class line is off, TRDD-SICC8TLX item J)
  // WHY (realpath fix): resolve walks up to the nearest existing parent when a path segment refuses stat, which is right for a path about to be created but fail-open for the mod TMPDIR (/tmp/link/ with a link that refuses stat resolved as /private/tmp/link and was trusted). resolveExact must return the real path ONLY when the full path itself stats with resolve, else null; it is used for the mod TMPDIR. Optional in the type, but absent means the TMPDIR is never trusted (strict, no fallback to resolve).
  resolveExact?: (abs: string) => Promise<string | null>
}

// globLive: the token holds a * ? or [ that is neither quoted nor escaped, so the shell expands it (a quoted or escaped one is a literal character).
// bare: how many leading characters of text came from bare (unquoted, unescaped) input, up to the first quoted or escaped one; text.length when none was. WHY (H1 of the tier-1 review, C2 gap, C9 L1): a redirect operator must lie wholly inside the bare prefix (`2\>` and `2">out"` are file names, `>"out"` is a redirect), and ~ is the home folder only when bare > 0 (a quoted ~ is a folder named ~).
// WHY start and end (C1): the offsets, in UTF-16 units of the segment text the tokenizer read, of the first and the last+1 character the token came from (quotes included). The net compares them with the offset of every removal mention: a mention inside the span of a token the parser read as a removal head is read. Optional: a token the parser builds itself has no source text.
type Token = { text: string; quoted: boolean; globLive: boolean; bare: number; start?: number; end?: number }

// --- parsing (pure: no $, no I/O) ---

// Words that run another command rather than being it. Without this, a removal behind the run-as-root wrapper
// would not be recognized, and a wrapper would be mistaken for the tool.
// WHY (C4): setsid, chronic, runuser (command form), flock <lock>, the namespace wrapper (unshare) and chronic run the rest of the line as a command, so they are wrappers; chroot is a remote head (REMOTE_HEADS).
const WRAPPERS = new Set(['sudo', 'env', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'xargs', 'timeout', 'doas', 'ionice', 'stdbuf', 'setsid', 'chronic', 'runuser', 'flock', 'unshare'])
// Only these wrappers take options we can skip; for the others the next token is the command itself.
const OPTION_WRAPPERS = new Set(['sudo', 'env', 'nice', 'timeout', 'xargs', 'doas', 'ionice', 'stdbuf', 'setsid', 'chronic', 'runuser', 'flock', 'unshare'])
// WHY the value table: the run-as-root wrapper with -u and a user name, or timeout with -s and a signal name, each followed by a removal command, must not take the VALUE of an option for the command word, or the removal is silently lost. env NAME=value pairs are skipped as assignments by the caller.
const WRAPPER_VALUE_OPTS: Record<string, string[]> = {
  sudo: ['-u', '-g', '-U', '-C', '-D', '-h', '-p', '-R', '-T', '--chdir'],
  doas: ['-u', '-C'],
  nice: ['-n'],
  ionice: ['-c', '-n', '-p'],
  env: ['-u', '-C', '-S', '--chdir'],
  stdbuf: ['-i', '-o', '-e'],
  timeout: ['-s', '-k'],
  xargs: ['-n', '-I', '-P', '-d', '-L', '-s', '-E', '-a', '-l', '-R', '-S'],
  // WHY (C4): option values of the added wrappers, so a value is never taken for the command word.
  runuser: ['-u', '-g', '-G', '-s', '--user', '--group', '--supp-group', '--shell'],
  unshare: ['-S', '-G', '-w', '--setuid', '--setgid', '--wd'],
  flock: ['-w', '-E', '--timeout', '--conflict-exit-code'],
}
// WHY the chdir table (H7d of the tier-1 review): these options make the wrapper run its command in another folder, so the folder is applied like a cd for that command.
const WRAPPER_CHDIR_OPTS: Record<string, string[]> = { env: ["-C", "--chdir"], sudo: ["-D", "--chdir"], unshare: ["-w", "--wd"] }
// WHY (C10 L2a): rimraf and del-cli are removal tools; they are read like rm -rf.
const RIMRAF = new Set(['rimraf', 'del-cli'])
const REMOVAL_VERBS = new Set(['rm', 'rmdir', 'unlink', 'shred', ...RIMRAF])
// WHY (C4 H4d): ksh, mksh and fish take a -c string like bash does.
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'fish'])
// WHY (batch 3b): an interpreter fed a heredoc runs the body as code (python3 - <<EOF, node <<EOF), so a removal word in that body is as live as in a shell's; feedsShell scans such a body whole.
const CODE_RUNNERS = new Set(['python', 'python2', 'python3', 'node', 'nodejs', 'deno', 'bun', 'perl', 'ruby', 'php', 'lua', 'osascript', 'tclsh', 'pwsh', 'powershell'])

// WHY (batch 4, benign arm 2026-12-04): mention-only commands were allowed 6/30 on c62a6cc against 24/30 on 373632c (a git commit message, a grep pattern and an echo that only name a removal). A command is TEXT-ONLY when every simple command in it is one of these heads, used with no option, redirect or environment that runs or stores text; only then is a removal word in an argument plain text. Any other head anywhere in the command (at, tmux, the file-copying tee, the cron table editor, a shell, a tool this list does not know) keeps the c62a6cc net: fail closed. man, less, rg, ack, npm and git with -c or -O are absent on purpose: an option or an environment variable of theirs can run text.
const DATA_HEADS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'cat', 'head', 'tail', 'wc', 'ls', 'file', 'stat', 'which', 'type', 'whatis', 'apropos'])
const GIT_DATA_SUBS = new Set(['commit', 'log', 'show', 'tag', 'grep', 'diff', 'status', 'add'])
// WHY (TRDD-P4FQU9TR, owner 2026-12-15: the guard must tell what is not a threat): these tools write, search or post the text they are given and never run it, so prose in a quoted --content, --snippet, --body or pattern argument that only names a removal was denied as one (report writes, card appends, comment edits). They count as text-only on the same terms as a data head (see textOnlySegment). Heads in TEXT_ARG_TOOLS take a free pattern first, so any use counts; the others count only with a listed subcommand in the next word, so a subcommand that runs, installs or deletes things (fastedit job, init, delete; tldr diagnostics, doctor, daemon, cache) keeps the net. The file a fastedit write names is still judged by the unjudged-risk check (bashRisk in logic.ts).
const TEXT_ARG_TOOLS = new Set(['trddgrep', 'prrdgrep', 'specgrep', 'memgrep', 'jgrep'])
const TEXT_ARG_SUBS: Readonly<Record<string, string[]>> = {
  fastedit: ['read', 'diff', 'create', 'edit', 'batch-edit', 'multi-edit', 'append', 'rename-all', 'move-to-file', 'undo'],
  tldr: ['tree', 'structure', 'search', 'body', 'references', 'refs', 'definition', 'impact', 'slice', 'extract', 'imports', 'importers', 'context', 'logs', 'calls'],
}
// WHY (TRDD-P4FQU9TR): gh posts its --body text; only creating or commenting on an issue or a pull request counts (gh api, gh alias, gh extension and the rest can run or send other things).
const GH_TEXT_SUBS: Readonly<Record<string, string[]>> = { issue: ['create', 'comment'], pr: ['create', 'comment'] }
// WHY (TRDD-P4FQU9TR): quicksilver runs as node with its script; only this exact spelling of the installed script counts, as only a bare or system-bin spelling of a data head counts (another file named qs.mjs may be any script).
const QS_SCRIPT = /^(?:~|\$HOME)\/\.claude\/skills\/quicksilver\/scripts\/qs\.mjs$/
// WHY (TRDD-P4FQU9TR, worker review): a fastedit write into a git folder (a hook) or a file that runs by itself (direnv, editor tasks) plants text that runs later, which the unjudged-risk check does not cover; such a write keeps the net. Any spelling in any word counts, also inside a multi-edit JSON (fail closed).
// WHY the script targets (TRDD-P4FQU9TR): a shell script (.sh, .bash, .zsh, .fish, .command), a Makefile, GNUmakefile, justfile, Rakefile or Dockerfile, a package.json (its scripts run on install and test), a CI workflow (GitHub, GitLab), a .husky or git-hooks folder run their text later, so a fastedit write naming one keeps the net, also when its extension is a prose one (package.json, a workflow .yml).
const PLANTED_TARGET = /(?:^|[\s/\x22\x27=])(?:\.git(?:[\s/\x22\x27]|$)|\.envrc(?:[\s\x22\x27]|$)|\.vscode\/tasks\.json|\.github\/workflows\/|\.gitlab-ci\.yml|\.husky\/|git-hooks\/|(?:Makefile|GNUmakefile|justfile|Justfile|Rakefile|Dockerfile)(?:[\s\x22\x27]|$)|package\.json|[\w.-]+\.(?:sh|bash|zsh|fish|command)(?:[\s\x22\x27]|$))/i
// WHY matched against the written path only, not every word: these files name commands the host runs later, but prose often mentions them and must stay text.
const CONFIG_TARGET = /(?:^|\/)(?:\.mcp|hooks|plugin)\.json$/i
// WHY (TRDD-P4FQU9TR; the choice of an agent, not of the owner): the prose extensions; a fastedit write skips the removal net only when its literal target has one of them, or when it writes whole-line comments (see proseWrite). Other writes to code files, files with no extension and unknown targets keep the net.
const PROSE_TARGET = /\.(?:md|txt|markdown|rst|log|csv|json|yaml|yml|toml)$/i

// Shell keywords that may precede the command word (`if x; then rm y; fi`, `{ rm y; }`).
const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time'])
// WHY the exemption: for these tools "rm" is a subcommand or an argument (`docker rm c`, `grep rm f`, `npm rm p`), not the removal command; the safety net must not fire on them.
const NOT_REMOVAL_HEADS = new Set(['git', 'docker', 'podman', 'npm', 'pnpm', 'yarn', 'bun', 'brew', 'pip', 'pip3', 'uv', 'cargo', 'kubectl', 'helm', 'apt', 'apt-get', 'grep', 'egrep', 'rg', 'echo', 'printf', 'man', 'which', 'type', 'alias', 'history'])
// WHY run heads: `uv run rm x`, `npm exec -- rm x` execute a REAL command, so they hand the rest of the segment to the removal parser instead of being exempt. The empty string marks a one-word head.
// WHY one short group per line (also in REMOTE_HEADS): a run of three process-launch words on one line trips the CPV resource-abuse scanner; the tables are plain data and read the same either way.
const RUN_HEADS: Record<string, string[]> = {
  uv: ["run"], uvx: [""], npm: ["exec"], npx: [""],
  pnpm: ["exec", "dlx"], yarn: ["exec", "dlx"], bun: ["run", "x"], bunx: [""],
  cargo: ["run"], poetry: ["run"], pipx: ["run"],
}
// WHY remote heads (H7h, H7i of the tier-1 review): docker and podman with exec or run, kubectl with exec, and `ssh <host>` run the command inside a container, a pod or on another host, so the host paths in it are not what the removal reaches. A removal behind one of them prints CONTAINER_LINE instead of host paths. An empty list means every form of the head (ssh). WHY chroot (C4): after `chroot <dir>` every absolute path is below dir, so the host paths are just as wrong; its folder is unknown, and the strict line says so.
const REMOTE_HEADS: Record<string, string[]> = {
  docker: ["exec", "run"], podman: ["exec", "run"],
  kubectl: ["exec"], ssh: [], chroot: [],
}
// WHY own (batch 3b): RUN_HEADS, REMOTE_HEADS and the two wrapper option maps are plain objects indexed by a word of the command, so a command named toString, constructor, valueOf, hasOwnProperty or __proto__ read a property of Object.prototype: runHeadEnd threw inside codeFloor and parseRemoval, and toString or valueOf (functions, length 0) passed as remote heads. Only an own key of the map is an entry.
export function own<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined
}
const CONTAINER_LINE = "runs inside a container or remote host: cannot be previewed"
// WHY (C4 chroot wording, batch 3): after chroot every absolute path is below the new root, which is a different problem from a container or a remote host, so it has its own strict line.
const CHROOT_LINE = "runs under chroot: paths are inside its new root: cannot be previewed"
// WHY (C1 net, batch 3; batch 4): the NET line. Accepted over-strict: a removal WORD that the parser did not read as a command also fires it, unless the whole command is TEXT-ONLY (see DATA_HEADS), where such a word is plain text: grep -rn "rm -rf" ., git commit -m "rm old" and echo rm get no radius since batch 4, while docker rm c, npm rm p and rm -rf build/rm keep the NET line. Over-strict is accepted, under-strict is a defect (the invariant of the card).
const NET_LINE = "part of this command mentions a removal that was not read: cannot be previewed"
// WHY (C1, H1 and M4 header-only cases): a removal with no operand line must never print a header-only radius.
const TARGET_LINE = "the removal target could not be read: cannot be previewed"
const XARGS_LINE = 'targets come from standard input (xargs): cannot be previewed'
const UNREAD_FORM = 'cannot be previewed (a removal word appears in a form the parser does not read)'


// WHY (T3-3, TRDD-SICC8TLX batch A F10 and batch B B2): a language runner (python3 -c, node -e, perl -e, a heredoc fed to one) removes files through a library call, never through the word rm, so the MENTION_WORD net saw nothing: shutil.rmtree('src') gave an empty radius. This list names the dotted or renamed removal calls; a hit in the inline argument or heredoc body of a CODE_RUNNERS head counts as an unread mention (the strict NET line). A left boundary keeps pos.remove and refs.rm out; a script FILE cannot be seen. Over-strict on a printed string that holds such a call is accepted.
// WHY case-sensitive (orchestrator review): the API spellings are exact, so files.delete(x) on a JS Set, list.remove(k) on a Python list and obj.rmdir() do not match; File.delete is left out (it cannot be told from any delete method); .unlink( and .rmdir( count only after Path or pathlib on the same line. WHY call shape (orchestrator correction): a bare name (rmtree, rimraf, rmSync, unlinkSync, rmdirSync, remove_tree, Remove-Item) counts only as a call (name followed by an open parenthesis) or as a command word (at the start of the code or after ; & | ( a backtick, { or a newline, followed by a word), so a script name such as rmtree.py and a printed string such as print(rmtree) never match; the test is also run only on the inline code value (inlineCode) and on heredoc bodies, never on a script-path argument. Not changed: a quoted rimraf followed by a space is still a MENTION_WORD hit of the old net.
const CODE_REMOVAL = /(?<![A-Za-z0-9_])(?:shutil\.(?:rmtree|move)|os\.(?:remove|unlink|rmdir|removedirs)|fs\.(?:promises\.)?(?:rm|rmdir|unlink)(?:Sync)?|fsp\.(?:rm|rmdir|unlink)(?:Sync)?|FileUtils\.rm_r?f?|Files\.delete(?:IfExists)?|Deno\.remove(?:Sync)?)(?![A-Za-z0-9_])|(?<![A-Za-z0-9_-])(?:rmSync|unlinkSync|rmdirSync|rimraf|rmtree|remove_tree|[Rr]emove-[Ii]tem)(?![A-Za-z0-9_-])\s*\(|(?:^|[;&|`({\n]|\$\()[ \t]*(?:rmSync|unlinkSync|rmdirSync|rimraf|rmtree|remove_tree|[Rr]emove-[Ii]tem)(?![A-Za-z0-9_-])[ \t]+[\w"\x27$@./~-]|\b(?:pathlib|Path)\b[^\n]*\.(?:unlink|rmdir)\(|\brequire\(\s*["\x27](?:node:)?fs(?:\/promises)?["\x27]\s*\)\.(?:rm|rmdir|unlink)(?:Sync)?\b/
const STDIN_SHELL_LINE = 'a shell reads its script from a pipe or stdin: cannot be previewed'
const STDIN_RUNNER_LINE = 'an interpreter reads its script from a pipe or stdin: cannot be previewed'

// Index of the first token after the wrapper's own options (and, for timeout, its duration).
function skipWrapperOptions(tokens: Token[], from: number, wrapper: string, chdirs: Token[] = []): number {
  let i = from
  if (OPTION_WRAPPERS.has(wrapper)) {
    // WHY (CPV option-name table proof): WRAPPER_VALUE_OPTS is only membership-tested, below; wrapper is one of OPTION_WRAPPERS, never a prototype name, so a direct index is safe.
    const chdirOpts = own(WRAPPER_CHDIR_OPTS, wrapper) ?? []
    while (i < tokens.length) {
      const text = tokens[i]?.text ?? ""
      if (text === "--") {
        i++
        break
      }
      if (!text.startsWith("-") || text === "-") break
      // WHY (H7d of the tier-1 review): the -C dir option of env and the -D dir option of the run-as-root wrapper (also --chdir dir and --chdir=dir) run the command in dir; the value is handed back in chdirs so the caller applies it like a cd for that command only.
      const eq = text.indexOf("=")
      if (eq > 0 && text.startsWith("--") && chdirOpts.includes(text.slice(0, eq))) {
        chdirs.push({ text: text.slice(eq + 1), quoted: false, globLive: false, bare: text.length - eq - 1 })
        i++
        continue
      }
      i++
      if ((WRAPPER_VALUE_OPTS[wrapper] ?? []).includes(text)) {
        const value = tokens[i]
        if (value !== undefined && chdirOpts.includes(text)) chdirs.push(value)
        i++
      }
    }
  }
  // WHY (C4): timeout takes a duration and flock takes its lock file or descriptor before the command; neither is the command.
  if (wrapper === "timeout" || wrapper === "flock") i++
  return i
}

// Index of the first token of the command a run head hands over to, or null when tokens[i] is not a run head.
function runHeadEnd(tokens: Token[], i: number): number | null {
  const first = basename(tokens[i]?.text ?? '')
  const seconds = own(RUN_HEADS, first)
  if (seconds === undefined) return null
  let j = i + 1
  if (!seconds.includes('')) {
    const second = tokens[i + 1]
    if (second === undefined || !seconds.includes(second.text)) return null
    j = i + 2
  }
  // cargo run and kubectl exec hand over only what follows their own "--".
  if (first === 'cargo' || first === 'kubectl') {
    let dashes = j
    while (dashes < tokens.length && tokens[dashes]?.text !== '--') dashes++
    return dashes < tokens.length ? dashes + 1 : null
  }
  const values = first === 'docker' ? ['-e', '-u', '-w', '--env', '--user', '--workdir'] : []
  while (j < tokens.length) {
    const text = tokens[j]?.text ?? ''
    if (text === '--') return j + 1
    if (!text.startsWith('-') || text === '-') break
    j++
    if (values.includes(text)) j++
  }
  // docker exec <container> <command>: the container name is not the command.
  if (first === 'docker') j++
  return j
}

function basename(word: string): string {
  const slash = word.lastIndexOf('/')
  return slash < 0 ? word : word.slice(slash + 1)
}

// WHY (audit 4): a PLAIN computed command word is one the parser cannot read as a name: a substitution, a braced parameter or a backtick ($(printf x), ${RM}, `x`) or a $ in the file name part ($VAR/, "$CC"). It is strict only with a removal-shaped argument (removalShapedArgs); $EDITOR file.txt and $(which node) app.js stay quiet. Over-strict is accepted. ACCEPTED GAP (orchestrator): a plain computed word with a plain operand ($(printf rm) a.txt, $RM dist) stays quiet.
function computedWord(token: Token): boolean {
  const text = token.text
  if (text.includes('`') || text.includes('$(') || text.includes('${')) return true
  return basename(text).includes('$')
}

// WHY the expansion count (audit 4 (d)): the number of expansions in one word; two or more glued together ($x$y, ${a}${b}, $x"y"$z) spell a name only at run time. The pattern stops at the next brace or paren, so it stays linear on a long run of unclosed ${ or $(.
function expansionCount(word: string): number {
  return (word.match(/\$(?:\{[^{}]*\}|\([^()]*\)?|[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?!$-])|`[^`]*`/g) ?? []).length
}

// WHY (audit 4, orchestrator widening): an OBFUSCATION form is strict whatever follows it, even with no argument or a plain file name. (a) a $'...' quote with \x, \0-\7 or \u escapes (the tokenizer keeps the backslash: \x72m, \162\155); (b) an unescaped glob character in the file name part (/bin/r[m], /bin/r?; a lone [ or [[ is the test command); (c) a ${NAME<operator>...} parameter expansion (:- - := = :+ + :? ? # ## % %% / :offset) or ${!name}, e.g. ${RM:-rm}; (d) two or more expansions glued together in the file name part. Over-strict is accepted.
function obfuscatedWord(token: Token): boolean {
  const text = token.text
  if (/\\[xuU0-7]/.test(text)) return true
  const base = basename(text)
  // WHY indexOf, not a regexp, for the bracket (review): \[[^\]]*\] scans to the end of the word from every [, quadratic on a long run of [; a [ followed later by ] is the same test in linear time.
  if (token.globLive && base !== '[' && base !== '[[' && (/[*?]/.test(base) || (base.indexOf('[') >= 0 && base.indexOf(']', base.indexOf('[')) > 0))) return true
  // WHY ^ , @ (review): case-changing and transforming expansions (${RM,,}, ${X^^}, ${X@L}) can spell rm at run time too.
  if (/\$\{(?:!|[A-Za-z_][A-Za-z0-9_]*[-=+?#%/:^,@])/.test(text)) return true
  return expansionCount(base) >= 2
}

// WHY (audit 4, orchestrator rule): after a PLAIN computed command word the line prints only when an argument is shaped like a removal's: an option holding r or R (-rf, -R), --recursive, --force, --dir, the word -delete, or the {} of a find -exec. So $EDITOR file.txt, "$CC" -o out main.c, tar -xzf and make -f stay quiet. Accepted over-strict: -lR and any other short option holding r or R.
const REMOVAL_SHAPED_ARG = /^(?:-[A-Za-z]*[rR][A-Za-z]*|--(?:recursive|force|dir)|-delete|\{\})$/
function removalShapedArgs(args: Token[]): boolean {
  return args.some((arg) => REMOVAL_SHAPED_ARG.test(arg.text))
}

// An obfuscated command word is strict with any arguments; a plain computed one only with a removal-shaped argument.
function strictComputedWord(token: Token, args: Token[]): boolean {
  return obfuscatedWord(token) || (computedWord(token) && removalShapedArgs(args))
}

// A simple command with how it is joined to the commands around it. sep is the operator before it ('' for the first); open counts the "(" that open a subshell right before it; close counts the ")" right after it.
type Segment = { text: string; sep: string; open: number; close: number }
// WHY (C1, heredoc bodies): a heredoc body that splitSegments skips is kept here for the net. owner is the index of the segment holding the operator, quoted is true for a quoted or escaped delimiter (the body is data), lines are the body lines without the delimiter line.
type HeredocBody = { owner: number; quoted: boolean; lines: string[] }

// WHY a word-start test: "#" starts a comment and "(" opens a subshell only at the start of a word; inside a word (a#b, f(x)) they are ordinary characters.
function atWordStart(cur: string): boolean {
  return cur === '' || /[ \t]$/.test(cur)
}

// WHY (C3 H3a): reads the delimiter word after a heredoc operator: an optional -, blanks, then a bare word or quoted pieces (<<'EOF', <<"EOF", <<\EOF, <<E"O"F), with quotes and backslashes removed as the shell does. null for no word and for an all-digit word: in `(( 1<<3 ))` it is a shift, and skipping to a line "3" that never comes would hide the commands after it (a real heredoc with a digit word is then read as commands, which is over-strict, never under-strict).
function heredocDelimiter(chars: string[] | string, from: number): { word: string; strip: boolean; quoted: boolean; end: number } | null {
  let at = from
  let strip = false
  // WHY quoted (C1, heredoc bodies): a quoted or escaped delimiter makes the body plain data; an unquoted one lets $( ) and backticks inside the body run.
  let quoted = false
  if (chars[at] === '-') {
    strip = true
    at++
  }
  while (chars[at] === ' ' || chars[at] === '\t') at++
  let word = ''
  for (; at < chars.length; at++) {
    const ch = chars[at]
    if (ch === undefined) break
    if (ch === "'" || ch === '"') {
      const close = chars.indexOf(ch, at + 1)
      if (close < 0) return null
      word += [...chars.slice(at + 1, close)].join('')
      at = close
      quoted = true
      continue
    }
    if (ch === '\\') {
      if (at + 1 < chars.length) word += chars[++at]
      quoted = true
      continue
    }
    if (/[\s;&|()<>]/.test(ch)) break
    word += ch
  }
  if (word === '' || /^[0-9]+$/.test(word)) return null
  return { word, strip, quoted, end: at }
}

// The index of the ")" that ends the substitution whose text starts at from, read with the shell's quoting, or -1 when that is not certain (TRDD-XMJSUNOJ, issue 87): no end, or a comment, a heredoc or the word case inside, where a quote or a ")" can mean something else. The caller then counts parentheses as before. WHY: counting ended $(echo ")") at the quoted one, and the quoted text after it was read as commands.
// WHY a limit on nesting: each level is a call of its own, and a command of thousands of nested brackets ran out of stack, which would fail the whole check.
const SUBSTITUTION_DEPTH_MAX = 20
function substitutionEnd(chars: string[], from: number, depth = 0): number {
  if (depth > SUBSTITUTION_DEPTH_MAX) return -1
  let word = ""
  for (let i = from; i < chars.length; i++) {
    const ch = chars[i]!
    const next = chars[i + 1] ?? ""
    if (ch === ")") return word === "case" ? -1 : i
    if (/[\s;&|(){}]/.test(ch) && word === "case") return -1
    if (ch === "\\") i++
    else if (ch === "\x27") {
      const close = chars.indexOf("\x27", i + 1)
      if (close < 0) return -1
      i = close
    } else if (ch === "\x22") {
      const close = doubleQuoteEnd(chars, i + 1, depth)
      if (close < 0) return -1
      i = close
    } else if (ch === "`" || (ch === "<" && next === "<") || (ch === "$" && next === "\x27") || (ch === "#" && word === "")) return -1
    else if (ch === "(") {
      const close = substitutionEnd(chars, i + 1, depth + 1)
      if (close < 0) return -1
      i = close
    }
    word = /[\s;&|(){}]/.test(ch) ? "" : word + ch
  }
  return -1
}
// The index of the double quote that ends the text starting at from, or -1; a $( ) inside has quotes of its own.
function doubleQuoteEnd(chars: string[], from: number, depth: number): number {
  for (let i = from; i < chars.length; i++) {
    const ch = chars[i]!
    if (ch === "\x22") return i
    if (ch === "`") return -1
    if (ch === "\\") i++
    else if (ch === "$" && chars[i + 1] === "(") {
      const close = substitutionEnd(chars, i + 2, depth + 1)
      if (close < 0) return -1
      i = close
    }
  }
  return -1
}

// Splits at UNQUOTED separators only, so a quoted `rm -rf x` (inside a grep
// pattern, say) stays one token and is never read as a removal.
// WHY these rules (TRDD-VBABLM1V): "&" after > or < or before > belongs to a redirect (2>&1, &>f), not a separator; $( ... ) and `...` stay whole so a substitution is never cut into commands; "(" ")" delimit a subshell; an unquoted backslash-newline is a line join; an unquoted "#" at a word start comments out the rest of the line.
// WHY the last few results are kept: blastRadius and the readers above ask for the same command again; see tokenize for the cost.
const keptSegments = new Map<string, { segments: readonly Segment[]; docs: readonly HeredocBody[] }>()
function splitSegments(command: string, docs?: HeredocBody[]): readonly Segment[] {
  let kept = keptSegments.get(command)
  if (kept === undefined) {
    const found: HeredocBody[] = []
    kept = { segments: readSegments(command, found), docs: found }
    if (keptSegments.size >= 4) keptSegments.clear()
    keptSegments.set(command, kept)
  }
  if (docs !== undefined) for (const doc of kept.docs) docs.push(doc)
  return kept.segments
}
function readSegments(command: string, docs?: HeredocBody[]): Segment[] {
  // The last index of a substitution whose end is known (substitutionEnd): up to there every character belongs to the current step.
  let within = -1
  const out: Segment[] = []
  const chars = [...command]
  let cur = ''
  let sep = ''
  let open = 0
  let quote: "'" | '"' | "$'" | null = null
  let escaped = false
  let sub = 0
  let tick = false
  let parens = 0
  // WHY (C3 H3a): the heredoc delimiters read on the current line, waiting for the newline that starts their bodies.
  let pending: Array<{ word: string; strip: boolean; quoted: boolean; owner: number }> = []
  const push = () => {
    if (cur.trim() !== '') {
      out.push({ text: cur, sep, open, close: 0 })
      open = 0
    }
    cur = ''
  }
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    const prev = i > 0 ? chars[i - 1] : ''
    const next = i + 1 < chars.length ? chars[i + 1] : ''
    if (escaped) {
      // WHY no space (H7b of the tier-1 review): a backslash-newline is deleted, so `a\<NL>b` is `ab` and `r\<NL>m` is `rm`; a space here made two operands out of one and hid the command word.
      if (ch === "\n" && quote === null) cur = cur.slice(0, -1)
      else cur += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch
      escaped = true
      continue
    }
    if (quote !== null) {
      cur += ch
      if (ch === (quote === "$'" ? "'" : quote)) quote = null
      continue
    }
    if (tick) {
      cur += ch
      if (ch === '`') tick = false
      continue
    }
    if (i <= within) {
      cur += ch
      continue
    }
    if (sub > 0) {
      cur += ch
      if (ch === '(') sub++
      else if (ch === ')') sub--
      continue
    }
    // WHY (C3 H3b): $'...' is its own quote kind in which a backslash escapes the next character, so $'it\'s' is ONE word and its apostrophe does not open a quote that swallows the rest of the line.
    if (ch === '$' && next === "'") {
      quote = "$'"
      cur += "$'"
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '`') {
      tick = true
      cur += ch
      continue
    }
    if (ch === '$' && next === '(') {
      within = substitutionEnd(chars, i + 2)
      if (within < 0) sub = 1
      cur += '$('
      i++
      continue
    }
    if (ch === '#' && atWordStart(cur)) {
      while (i + 1 < chars.length && chars[i + 1] !== '\n') i++
      continue
    }
    if (ch === '(' && (prev === '<' || prev === '>')) {
      // process substitution: kept whole like $( ... )
      within = substitutionEnd(chars, i + 1)
      if (within < 0) sub = 1
      cur += ch
      continue
    }
    if (ch === '(' && atWordStart(cur)) {
      push()
      open++
      parens++
      continue
    }
    if (ch === ')' && parens > 0) {
      push()
      const last = out[out.length - 1]
      if (last !== undefined) last.close++
      parens--
      continue
    }
    // WHY (C3 H3a): a heredoc operator at top level (outside quotes, substitutions and comments) queues its delimiter, and the body starts after the NEXT newline and runs to the delimiter line: an apostrophe in the body cannot open a quote that swallows the rest, and body text is never read as commands. A queue, not one slot: `cat <<A <<B` has two bodies, in order. A line regex over the whole text would also match <<EOF inside a quote and hide a later removal.
    if (ch === '<' && next === '<' && prev !== '<' && chars[i + 2] !== '<') {
      const doc = heredocDelimiter(chars, i + 2)
      // WHY (review of batch 2): a body fed to a shell (bash <<EOF, sh <<EOF) is a script that RUNS, so it is not skipped: it stays in the stream and is read as commands, as before the heredoc rule. Only a shell word on the command line before the operator is seen here; a cat heredoc piped into a shell is a case for the batch-3 net.
      // WHY owner (C1): the index the segment holding this operator gets when it is pushed, so the net can look at the other segments of the same line.
      if (doc !== null && !/(?:^|[\s;&|(/])(?:sh|bash|zsh|dash|ksh|mksh|fish)(?:\s|$)/.test(cur)) pending.push({ ...doc, owner: out.length })
    }
    if (ch === ';' || ch === '\n') {
      push()
      sep = ch
      if (ch === '\n' && pending.length > 0) {
        let at = i + 1
        for (const doc of pending) {
          const lines: string[] = []
          docs?.push({ owner: doc.owner, quoted: doc.quoted, lines })
          while (at < chars.length) {
            let end = at
            while (end < chars.length && chars[end] !== '\n') end++
            const line = chars.slice(at, end).join('')
            at = end < chars.length ? end + 1 : end
            if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.word) break
            lines.push(line)
          }
        }
        pending = []
        i = at - 1
      }
      continue
    }
    if (ch === '&') {
      // WHY (T3-4): |& is a pipe that also joins stderr; without this the & after the | pushed an empty segment and overwrote the separator with a background &, so the sink of echo x |& sh was not seen as a pipe sink.
      if (prev === '|' && sep === '|') continue
      if (prev === '>' || prev === '<' || next === '>') {
        cur += ch
        continue
      }
      push()
      if (next === '&') {
        sep = '&&'
        i++
      } else {
        sep = '&'
      }
      continue
    }
    if (ch === '|') {
      push()
      if (next === '|') {
        sep = '||'
        i++
      } else {
        sep = '|'
      }
      continue
    }
    cur += ch
  }
  push()
  return out
}

// WHY the last result is kept, here and in bareIndexes: one judgment reads the same segment up to three times. WHY it matters: on a busy machine a long command took so long that its speed tests failed (releases of 2026-12-25). WHY read-only: the callers share it.
let lastRead: { of: string; words: readonly Token[] } | null = null
function tokenize(text: string): readonly Token[] {
  if (lastRead?.of !== text) lastRead = { of: text, words: readTokens(text) }
  return lastRead.words
}
function readTokens(text: string): Token[] {
  const out: Token[] = []
  const chars = [...text]
  // WHY starts (C1): the UTF-16 offset of every code point, so a token span is in the unit of a RegExp index over the segment text (the net compares them).
  const starts: number[] | null = chars.length === text.length ? null : []
  let unit = 0
  if (starts !== null) for (const point of chars) {
    starts.push(unit)
    unit += point.length
  }
  const startOf = (at: number): number => (starts === null ? Math.min(at, text.length) : (starts[at] ?? text.length))
  let tokStart = 0
  let cur = ''
  let quoted = false
  let started = false
  let quote: "'" | '"' | "$'" | null = null
  let escaped = false
  // WHY bareEnd (C2 gap, C9 L1): the length of the token text that came from bare characters, up to the first one that was backslash-escaped or quoted (-1 while none has been seen). stripRedirects reads a redirect operator only inside this prefix (`2\>` and `2">out"` are file names), and a token is the home folder only when its first character is bare (bare > 0).
  let bareEnd = -1
  // WHY globLive (TRDD-VBABLM1V tier 1b): the shell expands a * ? or [ only where it is neither quoted nor escaped, so "*.o" names one file and "my dir"/* is a glob over "my dir". The flag is per character: ANY unquoted one makes the token a glob; a quoted one never does.
  let globLive = false
  // Inside double quotes a shell unescapes only " \ $ ` and newline; any
  // other backslash stays literal ("a\b" is a\b, not ab).
  let dqEscape = false
  // WHY ansiEscape (C3 H3b): inside $'...' a backslash escapes the next character (\' does not end the string) and \n, \t are control characters.
  let ansiEscape = false
  // WHY sub and tick: an unquoted $( ... ) (nested parentheses counted) or `...` is ONE word even when it holds spaces, so a removal command followed by a command substitution that reads a list is one computed operand, not two literal ones.
  let sub = 0
  let tick = false
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    if (ch === undefined) break
    // WHY (C1): the first character of a token that is not a blank is where its source span starts; every branch below sets started on it.
    if (!started && ch !== " " && ch !== "\t") tokStart = startOf(i)
    if (escaped) {
      if (ansiEscape) cur += ch === 'n' ? '\n' : ch === 't' ? '\t' : "'\"\\".includes(ch) ? ch : '\\' + ch
      else {
        if (dqEscape && !'"\\$`\n'.includes(ch)) cur += '\\'
        cur += ch
      }
      started = true
      escaped = false
      dqEscape = false
      ansiEscape = false
      continue
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null
        quoted = true
      } else {
        cur += ch
        started = true
      }
      continue
    }
    if (quote === "$'") {
      if (ch === '\\') {
        escaped = true
        ansiEscape = true
      } else if (ch === "'") {
        quote = null
        quoted = true
      } else {
        cur += ch
        started = true
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
        quoted = true
      } else if (ch === '\\') {
        escaped = true
        dqEscape = true
      } else {
        cur += ch
        started = true
      }
      continue
    }
    if (tick) {
      cur += ch
      if (ch === '`') tick = false
      continue
    }
    if (sub > 0) {
      cur += ch
      if (ch === '(') sub++
      else if (ch === ')') sub--
      continue
    }
    if (ch === '\\') {
      if (bareEnd < 0) bareEnd = cur.length
      escaped = true
      started = true
      continue
    }
    if (ch === '$' && chars[i + 1] === "'") {
      if (bareEnd < 0) bareEnd = cur.length
      quote = "$'"
      quoted = true
      started = true
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      if (bareEnd < 0) bareEnd = cur.length
      quote = ch
      quoted = true
      started = true
      continue
    }
    if (ch === '`') {
      tick = true
      cur += ch
      started = true
      continue
    }
    if (ch === '$' && chars[i + 1] === '(') {
      sub = 1
      cur += '$('
      started = true
      i++
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (started) {
        out.push({ text: cur, quoted, globLive, bare: bareEnd < 0 ? cur.length : bareEnd, start: tokStart, end: startOf(i) })
        cur = ''
        quoted = false
        started = false
        globLive = false
        bareEnd = -1
      }
      continue
    }
    if (ch === '*' || ch === '?' || ch === '[') globLive = true
    cur += ch
    started = true
  }
  if (started) out.push({ text: cur, quoted, globLive, bare: bareEnd < 0 ? cur.length : bareEnd, start: tokStart, end: text.length })
  return out
}

// WHY redirects are dropped: `rm foo 2>&1` has one operand; the redirect operator and its target are not paths to remove. WHY the leading character (H1 of the tier-1 review): a token is a redirect only when its FIRST character is bare, so a quoted or backslash-escaped `>out` is a file name, while `>"out"` is a redirect; testing `quoted` alone dropped the operand after an escaped `\>`.
const REDIRECT = /^[0-9]*(?:&>>?|>>?&?|<<<|<<?&?)/
function stripRedirects(tokens: readonly Token[]): Token[] {
  const out: Token[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token === undefined) continue
    // WHY (C2 gap): the whole operator match must lie in the bare prefix of the token: `2\>` is the file name 2> and `2">out"` is the file name 2>out, while `>"out"` is a redirect.
    const found = REDIRECT.exec(token.text)
    const match = found !== null && found[0].length <= token.bare ? found : null
    if (match === null) {
      out.push(token)
      continue
    }
    // The operator stands alone: its target is the next token. WHY not quoted (C2 gap): `>""` is an operator followed by an empty quoted word, which is its own target, so the next operand stays.
    if (token.text.length === match[0].length && !token.quoted) i++
  }
  return out
}

// WHY bareTilde (C9 L1): a ~ that was quoted or backslash-escaped is a literal folder name, so only a bare one can be the home folder.
function classifyOperand(text: string, globLive: boolean, bareTilde = true): Operand {
  let kind: OperandKind
  if (text === '-') kind = 'dash'
  else if (text.startsWith('~') && bareTilde) kind = 'home'
  else if (text === '/' || text.startsWith('/*')) kind = 'root'
  // WHY (audit 1): a $ anywhere in the text (dist/$SUB, build_$X, ./$X, dist/${X}) is a computed part, not only a leading one; the old test read it as a literal name that does not exist. Over-strict on a single-quoted $ is accepted (the token text no longer shows the quoting).
  else if (text.includes('`') || text.startsWith('$') || /\$[A-Za-z_{(@*#?!$0-9-]/.test(text)) kind = 'variable'
  // WHY globLive (TRDD-VBABLM1V tier 1b): a * ? or [ that is quoted or escaped is a literal character; only an expanded one makes the operand a glob.
  else if (globLive && /[*?[]/.test(text)) kind = 'glob'
  else kind = 'literal'
  return { text, kind }
}

// WHY Token operands: the token keeps its globLive flag so classifyOperand can tell a quoted glob character (literal) from an expanded one.
// WHY the name RmParsed: a type named like the arguments of a tool call that holds a Token list reads as a tool-confusion payload to the CPV scanner; this is the parse result of one rm-like command.
type RmParsed = { recursive: boolean; force: boolean; operands: Token[]; notes: string[] }

function parseRmArgs(tool: string, rest: Token[]): RmParsed {
  const operands: Token[] = []
  const notes: string[] = []
  let recursive = false
  let force = false
  // rmdir has no recursive flag of its own, and a lone dash is still a target.
  if (tool === 'rmdir') {
    for (const token of rest) {
      const text = token.text
      if (text === '-' || !text.startsWith('-') || text.length === 1) operands.push(token)
    }
    return { recursive, force, operands, notes }
  }
  let optionsDone = false
  for (let i = 0; i < rest.length; i++) {
    const current = rest[i]
    if (current === undefined) continue
    const text = current.text
    if (optionsDone) {
      operands.push(current)
      continue
    }
    if (text === '--') {
      optionsDone = true
      continue
    }
    if (text === '-') {
      // A lone dash is a target, not an option. WHY (T3-1): options after it still count (GNU permutes argv), so optionsDone is not set here.
      operands.push(current)
      continue
    }
    // WHY (T3-1, orchestrator correction): the shell strips quotes before rm sees its arguments, so a word that starts with - is an option whether it was quoted or not (rm d "-rf" is recursive); only a bare -- ends the options.
    if (text.startsWith('--')) {
      const eq = text.indexOf('=')
      const name = eq < 0 ? text : text.slice(0, eq)
      if (tool === 'rm' && name === '--recursive') recursive = true
      if (tool === 'rm' && name === '--force') force = true
      if (name === '--no-preserve-root') notes.push('no-preserve-root')
      continue
    }
    if (text.startsWith('-')) {
      const cluster = text.slice(1)
      for (let k = 0; k < cluster.length; k++) {
        const ch = cluster[k]
        if (tool === 'rm' && (ch === 'r' || ch === 'R')) recursive = true
        if (tool === 'rm' && ch === 'f') force = true
        // WHY (C7 M4): shred -n N and -s N take a value, and it is the NEXT token only when the value letter ends the cluster (-n 3); in -n3 the rest of the cluster is the value, so the next token is an operand (shred -n3 a removes a).
        if (tool === 'shred' && (ch === 'n' || ch === 's')) {
          if (k === cluster.length - 1) i++
          break
        }
      }
      continue
    }
    // WHY (T3-1, TRDD-SICC8TLX batch C A1): GNU rm permutes argv, so "rm build/* -rf" and "rm d -r -f" are recursive; an operand no longer ends the option scan, only a bare -- does (BSD rm stops at the first operand, so reading on there is over-strict, the safe side).
    operands.push(current)
  }
  return { recursive, force, operands, notes }
}

// The working folder as the removal will see it, tracked across the simple commands of one command line.
// chain: literal cd arguments in order; unknown: a cd the parser cannot follow; loose: a ";", newline or "||" came after a cd, so a failed cd would leave the removal in the old folder.
type CdState = { chain: string[]; unknown: boolean; loose: boolean }

function cloneCd(cd: CdState): CdState {
  return { chain: [...cd.chain], unknown: cd.unknown, loose: cd.loose }
}

// A cd/-C argument the preview can follow: one plain literal path (or ~ / ~/x), never a variable, glob, option or "-".
function literalCdArg(token: Token): boolean {
  const text = token.text
  if (text.startsWith('-') || text.includes('{')) return false
  // WHY (C9 L1): a quoted or escaped ~ names a folder called ~, not home; such a cd target is unknown (strict), never expanded.
  if (text === '~' || text.startsWith('~/')) return token.bare > 0
  const kind = classifyOperand(text, token.globLive, token.bare > 0).kind
  return kind === 'literal' || text === '/'
}

// cd and pushd take exactly one literal argument; anything else (no argument, "-", a computed one, popd) makes the folder unknown, which keeps relative operands on the strict route.
function applyCd(cd: CdState, args: Token[]): void {
  const only = args[0]
  if (args.length === 1 && only !== undefined && literalCdArg(only)) cd.chain.push(only.text)
  else cd.unknown = true
}

// WHY one brace group only: bash expands {a,b} before globbing; the preview expands exactly one flat, $-free group of 2-16 items. Any other unquoted brace form is "unsure" and prints as computed (strict), never as a literal name that does not exist.
function braceItems(token: Token): string[] | 'unsure' | null {
  const text = token.text
  if (token.quoted || !text.includes('{') || !text.includes('}')) return null
  if (text.includes('$') || text.includes('`')) return null
  const match = /^([^{}]*)\{([^{}]*)\}([^{}]*)$/.exec(text)
  if (match === null) return 'unsure'
  const before = match[1] ?? ''
  const after = match[3] ?? ''
  const items = (match[2] ?? '').split(',')
  if (items.length < 2 || items.length > 16) return 'unsure'
  return items.map((item) => before + item + after)
}

function makeOperand(text: string, globLive: boolean, cd: CdState, gitChain: string[], gitUnknown: boolean, unsure: boolean, bareTilde = true): Operand {
  const operand: Operand = unsure ? { text, kind: 'variable' } : classifyOperand(text, globLive, bareTilde)
  const chain = [...cd.chain, ...gitChain]
  if (chain.length > 0) operand.cdChain = chain
  if (cd.unknown || gitUnknown) operand.cdUnknown = true
  if (cd.loose && chain.length > 0) operand.cdLoose = true
  return operand
}

// WHY src (TRDD-SICC8TLX item J): the token text loses how the operand was spelled ('$TMPDIR/x' in single quotes, \$TMPDIR/x and "$TMP"DIR/x all read $TMPDIR/x), so the exact source spelling of an rm operand decides whether it is a real $TMPDIR/<rel> expansion; only then does the operand carry tmpdir. The rel charset excludes quotes, backslash, $, backtick and braces, so no other expansion hides in it.
const TMPDIR_SPELLING = /^(?:"\$(?:TMPDIR|\{TMPDIR\})\/[^"\\$`{}]*"|\$(?:TMPDIR|\{TMPDIR\})\/[^\s"'\\$`{}()<>|&;]*)$/
function addOperands(result: RmParse, token: Token, cd: CdState, gitChain: string[], gitUnknown: boolean, src?: string): void {
  const items = braceItems(token)
  // WHY (C9 L1): a quoted or escaped ~ is a literal folder name, so only a token whose first character is bare may be the home folder.
  const tilde = token.bare > 0
  if (items === 'unsure') result.operands.push(makeOperand(token.text, false, cd, gitChain, gitUnknown, true, tilde))
  else if (items === null) {
    const operand = makeOperand(token.text, token.globLive, cd, gitChain, gitUnknown, false, tilde)
    if (src !== undefined && token.start !== undefined && token.end !== undefined && TMPDIR_SPELLING.test(src.slice(token.start, token.end))) operand.tmpdir = true
    result.operands.push(operand)
  } else for (const item of items) result.operands.push(makeOperand(item, token.globLive, cd, gitChain, gitUnknown, false, tilde))
}

// Sets unread and keeps the first place for the refusal text. WHY word comes from MENTION_WORD, a fixed list, and is null for code: CODE_REMOVAL can match other text of its line, and a refusal must not repeat text of the command, which can hold a secret.
function noteUnread(result: RmParse, word: string | null, inHeredoc = false): void {
  result.unread = true
  const place = inHeredoc ? "a heredoc" : result.steps > 1 ? `step ${result.step} of ${result.steps}` : "the command"
  result.unreadAt ??= word === null ? "code given to an interpreter calls a function that deletes files" : `the deletion word "${word}" stands in ${place} where its parser does not read a deletion`
}
// The removal word at an offset that mentionOffsets returned.
function mentionAt(text: string, at: number): string {
  return /^-?[a-z]+(?:-cli)?/.exec(text.slice(at, at + 16))?.[0] ?? "rm"
}

function noteRemoval(result: RmParse, tool: string): void {
  result.isRemoval = true
  if (result.tool === null) result.tool = tool
}

// WHY (C1): marks the source span of a token the parser read, so the net does not count a removal mention inside it. A token with no span (one the parser built itself) marks nothing.
function cover(result: RmParse, token: Token | undefined): void {
  if (token?.start !== undefined && token.end !== undefined) result.covered.push([token.start, token.end])
}

// WHY (C1): a segment the parser described with one strict line (an unread form, a remote tail, eval) is covered whole; the line already routes the ask to the strict judge, so a second NET line would only repeat it.
function coverAll(result: RmParse, text: string): void {
  result.covered.push([0, text.length])
}
// A removal word anywhere in a string: used for eval and for a shell nested too deep.
function mentionsRemoval(text: string): boolean {
  return text.split(/[\s;&|()`$"']+/).some((word) => REMOVAL_VERBS.has(basename(word)))
}

// WHY (C1 net): a removal MENTION is a word-bounded removal word in the text of a segment, quoted or substituted or not: a verb, -delete, `clean` after a git word, `remove` after `worktree`. Boundary: preceded by the start, a blank, one of ;&|({, a quote or a backtick; followed by the end, a blank, one of ;&|()<>,}${ a quote or a backtick (C1 boundary: $ and { follow, so rm$IFS-rf x is a mention), so rm.txt, src/rm/x and --rm never match. WHY linear: one global pass plus one exec for the first git word, no test re-reads the text. The -exec/-execdir/-ok/-okdir forms of the spec are covered by their verb word, which is counted once. WHY the verb boundary (batch 3b, spec C1 line 36): a verb name is a mention when it is not preceded by a letter, digit, _, . or -, so /bin/rm, \rm and =rm are mentions (cat <(/bin/rm -rf foo) gave an empty radius); clean, -delete and remove keep the narrower boundary, so git add scripts/clean and git checkout feature/clean stay quiet. Accepted over-strict: rm -rf build/rm gets the NET line; cat /usr/bin/rm is a mention too, but since batch 4 a mention in an argument of a TEXT-ONLY command is plain text, so it gets none.
// WHY the literal first (C1): the lookbehind for worktree runs only after remove has matched, so it is tried at an occurrence of the word and never at every blank of a long run (written the other way round it is quadratic).
// WHY the first look ahead: its letters hold every first letter of the words below (and some more), so it can only skip places where none can start; without it every character of a long text ran both lookbehinds, half the time of the whole reader (releases of 2026-12-25 stopped on it).
const MENTION_WORD = /(?=[c-gr-u-])(?:(?<![A-Za-z0-9_.-])(?:rm|rmdir|unlink|shred|grm|grmdir|gunlink|gshred|rimraf|del-cli)|(?<=^|[\s;&|({,"'`])(?:-delete|clean|remove(?<=worktree\s+remove)))(?=$|[\s;&|()<>,}${"'`])/g
const GIT_WORD = /(?=g)(?<=^|[\s;&|({,"'`/])git(?=$|[\s;&|()<>,}${"'`])/
function mentionOffsets(text: string): number[] {
  const out: number[] = []
  const git = GIT_WORD.exec(text)
  for (const found of text.matchAll(MENTION_WORD)) {
    const at = found.index ?? 0
    // WHY: clean is a mention only after a git word (git ... clean); a bare clean (make clean, npm run clean) is not.
    if (found[0] === "clean" && (git === null || git.index > at)) continue
    out.push(at)
  }
  return out
}

// WHY (C1 substitution bodies): the bodies of $( ) (parentheses counted) and of `...` in a text, with the offset of the opener. shellQuotes: a single-quoted or $-quoted span holds no substitution and a double-quoted one does (a command line); a heredoc body has no quotes (an apostrophe in it must not hide a later $( )). An unterminated opener takes the rest of the text. The net is the backstop for anything this misses: every mention in the text is counted whether or not its body was extracted.
function substitutionBodies(text: string, shellQuotes: boolean): Array<{ start: number; body: string }> {
  const out: Array<{ start: number; body: string }> = []
  if (!text.includes("(") && !text.includes("\x60")) return out
  let double = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (shellQuotes && !double && ch === "\x27") {
      const close = text.indexOf("\x27", i + 1)
      i = close < 0 ? text.length : close
      continue
    }
    if (shellQuotes && !double && ch === "$" && text[i + 1] === "\x27") {
      let j = i + 2
      while (j < text.length && text[j] !== "\x27") j += text[j] === "\\" ? 2 : 1
      i = j
      continue
    }
    if (ch === "\\") {
      i++
      continue
    }
    if (shellQuotes && ch === "\"") {
      double = !double
      continue
    }
    // WHY (batch 4): process substitution bodies (<( ) and >( )) run too; zsh also runs =( ) (addendum 1), as an opener at a word start.
    if ((ch === "$" || ch === "<" || ch === ">" || (ch === "=" && (i === 0 || /\s/.test(text[i - 1] ?? "")))) && text[i + 1] === "(") {
      let depth = 1
      let j = i + 2
      // WHY (batch 5b bypass): the closing paren is found by counting, but a heredoc body inside the body is DATA and its parens do not count. Without this, a git commit message holding a command substitution whose heredoc body had a lone 1) line, followed by a removal of the home folder, cut the body at the 1) in the heredoc and the removal that bash RUNS sat outside every body (quiet). Each << (not <<<) with a delimiter word is queued; at the newline ending that line the lines up to the delimiter line (leading tabs stripped for <<-) are skipped, several heredocs in order. No delimiter line before the text ends: the body is unterminated and takes the rest of the text, as an unclosed $( always did.
      let pending: Array<{ word: string; strip: boolean }> = []
      // WHY (batch 5b): a << inside single or double quotes in the body (grep '<<X' f, echo "<<EOF") is text, not a heredoc; quote state gates only the << test, paren counting is unchanged. Outside single quotes a backslash before a quote skips the pair, so an escaped quote cannot flip the state and hide a real heredoc; inside single quotes a backslash is literal (bash), so '\' closes the quote and the escape rule must not apply there.
      let sq = false
      let dq = false
      while (j < text.length && depth > 0) {
        const c = text[j]
        if (c === "\\" && !sq && (text[j + 1] === "\x27" || text[j + 1] === "\"")) {
          j += 2
          continue
        }
        if (c === "\x27" && !dq) {
          sq = !sq
          j++
          continue
        }
        if (c === "\"" && !sq) {
          dq = !dq
          j++
          continue
        }
        if (c === "<" && text[j + 1] === "<" && !sq && !dq) {
          if (text[j + 2] === "<") {
            j += 3
            continue
          }
          // WHY linear: the delimiter is read by index on the text itself (no copy of the rest of the text per <<)
          const doc = heredocDelimiter(text, j + 2)
          if (doc !== null) {
            pending.push(doc)
            j = doc.end
            continue
          }
          j += 2
          continue
        }
        if (c === "\n" && pending.length > 0) {
          let at = j + 1
          for (const doc of pending) {
            let found = false
            while (at < text.length) {
              const nl = text.indexOf("\n", at)
              const line = text.slice(at, nl < 0 ? text.length : nl)
              at = nl < 0 ? text.length : nl + 1
              if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.word) {
                found = true
                break
              }
            }
            if (!found) {
              at = text.length
              break
            }
          }
          pending = []
          j = at
          continue
        }
        if (c === "(") depth++
        else if (c === ")") depth--
        j++
      }
      out.push({ start: i, body: text.slice(i + 2, depth === 0 ? j - 1 : j) })
      i = j - 1
      continue
    }
    if (ch === "`") {
      let j = i + 1
      while (j < text.length && text[j] !== "`") j += text[j] === "\\" ? 2 : 1
      out.push({ start: i, body: text.slice(i + 1, j).replace(/\\`/g, "`") })
      i = j
    }
  }
  return out
}

// WHY (C13 over-deny, batch 3): the index of the command word of a simple command, after keywords, assignments, wrappers (with their options, option values and arguments) and run heads. parseTokens makes the same walk inline (it also collects xargs and chdirs); this copy is exported to the floors in logic.ts so they read a head at command position and nowhere else. A remote head is the command word.
function commandIndex(tokens: Token[]): number {
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]
    if (token === undefined) break
    // A case pattern (`*)`, `a|b)`) is not a command word (issue #1). A word that ends in ")" and holds no "(" cannot run; what follows it is read as the command.
    if (!token.quoted && token.text.endsWith(")") && !token.text.includes("(")) {
      i++
      continue
    }
    if (!token.quoted && KEYWORDS.has(token.text)) {
      i++
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token.text)) {
      i++
      continue
    }
    const base = basename(token.text)
    if (WRAPPERS.has(base)) {
      if ((base === "runuser" || base === "flock") && tokens.slice(i + 1).some(isCommandOpt)) break
      i = skipWrapperOptions(tokens, i + 1, base)
      continue
    }
    const head = runHeadEnd(tokens, i)
    if (head === null) break
    i = head
  }
  return i
}
export function commandWordIndex(words: string[]): number {
  return commandIndex(words.map((text) => ({ text, quoted: false, globLive: false, bare: text.length })))
}

// WHY (C1 heredoc bodies): true when the head of a simple command runs text as code or runs it elsewhere: a shell, su, runuser or flock -c, eval, source, . or a remote head. A heredoc body on the same line as one of them is a script, not data. WHY interpreters (batch 3b): python3, node and the other CODE_RUNNERS run a heredoc body as code too.
function feedsShell(text: string): boolean {
  const tokens = stripRedirects(tokenize(text))
  const word = basename(tokens[commandIndex(tokens)]?.text ?? "")
  return SHELLS.has(word) || CODE_RUNNERS.has(word) || word === "su" || word === "runuser" || word === "flock" || word === "eval" || word === "source" || word === "." || own(REMOTE_HEADS, word) !== undefined
}

// WHY (T3-3): the heredoc body check needs the narrower question "is this head an interpreter", not feedsShell (which also answers yes for a shell, su, ssh, eval).
function feedsCodeRunner(text: string): boolean {
  const tokens = stripRedirects(tokenize(text))
  return CODE_RUNNERS.has(basename(tokens[commandIndex(tokens)]?.text ?? ""))
}

// WHY (T3-4): true when the text holds an unquoted, unescaped stdin redirect that feeds a script: < file, <<< word, <&n. A heredoc << and a process substitution <( are not (the body is scanned as a heredoc, the substitution is a file argument). stripRedirects removes these operators from the tokens, so the raw text is read.
function stdinRedirect(text: string): boolean {
  if (!text.includes("<")) return false
  let skipTo = 0
  for (const i of bareIndexes(text)) {
    if (i < skipTo || text[i] !== "<") continue
    if (text[i + 1] === "<") {
      if (text[i + 2] === "<") return true
      skipTo = i + 2
      continue
    }
    if (text[i + 1] === "(") continue
    return true
  }
  return false
}

// WHY (T3-3, T3-4): the inline-code flag of each runner in CODE_RUNNERS but tclsh (which has none). Only the code VALUE after the flag is tested for a removal call, so python3 rmtree.py, node rimraf-helper.js and perl remove_tree.pl (script files) stay quiet; and a runner with no inline code and no script argument (python3 -E, php -s, a bare perl) reads its program from stdin when a pipe or < feeds it. Python also takes the code glued to the flag (python3 -cimport os), so its flag test has no end anchor and inlineCode adds the flag token itself. Accepted gaps: glued code for the other runners (perl -ecode), and the value of a runner option that takes one (python3 -W ignore) reads as a script argument and stays quiet.
const INLINE_FLAGS = new Map<string, RegExp>([
  ["python", /^-[A-Za-z]*c/], ["python2", /^-[A-Za-z]*c/], ["python3", /^-[A-Za-z]*c/],
  ["node", /^(?:-[A-Za-z]*[ep]$|--(?:eval|print)(?:=|$))/], ["nodejs", /^(?:-[A-Za-z]*[ep]$|--(?:eval|print)(?:=|$))/], ["bun", /^(?:-[A-Za-z]*[ep]$|--(?:eval|print)(?:=|$))/], ["deno", /^(?:-[A-Za-z]*[ep]$|--(?:eval|print)(?:=|$))/],
  ["perl", /^-[A-Za-z]*[eE]$/], ["ruby", /^-[A-Za-z]*e$/], ["php", /^-[A-Za-z]*r$/], ["lua", /^-[A-Za-z]*e$/], ["osascript", /^-[A-Za-z]*e$/],
])
function inlineFlag(word: string, text: string): boolean {
  return INLINE_FLAGS.get(word)?.test(text) ?? false
}
// The code values of a runner: the token after each inline flag (or the text after --eval=), the flag token itself (python glued code), and everything after deno eval. A runner the table does not list (tclsh, a future addition) has every argument tested, as before the table: fail closed.
function inlineCode(word: string, rest: Token[]): string[] {
  if (!INLINE_FLAGS.has(word)) return rest.map((token) => token.text)
  const out: string[] = []
  if (word === "deno" && rest[0]?.text === "eval") out.push(...rest.slice(1).map((token) => token.text))
  for (let k = 0; k < rest.length; k++) {
    const text = rest[k]?.text ?? ""
    if (!inlineFlag(word, text)) continue
    out.push(text)
    const eq = text.startsWith("--") ? text.indexOf("=") : -1
    if (eq >= 0) out.push(text.slice(eq + 1))
    else if (rest[k + 1] !== undefined) out.push(rest[k + 1]?.text ?? "")
  }
  return out
}
function readsScriptFromStdin(word: string, rest: Token[], stdinFed: boolean): boolean {
  const shell = SHELLS.has(word)
  let forced = false
  for (let k = 0; k < rest.length; k++) {
    const text = rest[k]?.text ?? ""
    if (text === "--") return forced || k === rest.length - 1 ? stdinFed || forced : false
    if (text === "-") {
      // WHY: for a language runner a lone - IS the program (stdin), so what follows is its arguments (python3 - arg). For a shell - only ends the options: bash - file runs the file.
      if (!shell) return stdinFed
      continue
    }
    // The input by its file name, as the script or as the file of an option (node -r /dev/stdin).
    if (/^\/dev\/(?:stdin|fd\/0)$/.test(text)) return stdinFed || forced
    if (!text.startsWith("-") && !text.startsWith("+")) return forced
    if (shell) {
      // -o and -O (also at the end of a cluster, -euo) take the next token as their value
      if (/^[-+][A-Za-z]*[oO]$/.test(text)) {
        k++
        continue
      }
      if (/^-[A-Za-z]*c/.test(text) || text.startsWith("--command")) return false
      if (/^-[A-Za-z]*s/.test(text)) forced = true
    } else if (inlineFlag(word, text)) return false
  }
  // WHY (review finding 1): a lone - is a stdin script only when something feeds stdin (a pipe, < or <<<); python3 - <<EOF has its body scanned as a heredoc instead, and a - with nothing feeding it would only print a strict line for a common heredoc form.
  return forced || stdinFed
}

// WHY (batch 4): the indexes of the characters of a segment text that are neither inside a quote nor escaped, so a scan for > or ( ignores a quoted one (echo "a > b") and sees a bare one wherever the tokenizer glued it.
let lastBare: { text: string; indexes: readonly number[] } | null = null
function bareIndexes(text: string): readonly number[] {
  if (lastBare?.text !== text) lastBare = { text, indexes: readBareIndexes(text) }
  return lastBare.indexes
}
// For the speed tests: without it a second timed run of the same text would be answered from memory and could not fail.
export function forgetKeptResults(): void {
  lastRead = null
  lastBare = null
  keptSegments.clear()
}
function readBareIndexes(text: string): number[] {
  const out: number[] = []
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote !== null) {
      if (ch === "\\" && quote !== "'") i++
      else if (ch === (quote === "$'" ? "'" : quote)) quote = null
      continue
    }
    if (ch === "\\") {
      i++
      continue
    }
    if (ch === "$" && text[i + 1] === "'") {
      quote = "$'"
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    out.push(i)
  }
  return out
}


// WHY (batch 4): true when the text holds an unquoted, unescaped output redirect whose target is not /dev/null or a descriptor (&1, &2): the command then stores its output in a file that may run later (for example a command that appends a line to a shell start-up file). A character scan of the segment text, not a test on tokens: a quoted word that touches a redirect operator (a quoted string glued to an append redirect) is ONE token whose bare prefix is empty, so a token test would miss it. A target that is quoted, computed or missing counts as a file (fail closed).
function writesFile(text: string): boolean {
  if (!text.includes(">")) return false
  let skipTo = 0
  for (const i of bareIndexes(text)) {
    if (i < skipTo) continue
    // WHY (addendum 2): <> (with or without a leading descriptor) opens a file for writing too.
    const opens = text[i] === "<" && text[i + 1] === ">"
    if (text[i] !== ">" && !opens) continue
    let j = i + (opens ? 2 : 1)
    if (!opens && text[j] === ">") j++
    if (!opens && text[j] === "|") j++
    while (text[j] === " " || text[j] === "\t") j++
    const target = /^(?:&[0-9]+|\/dev\/null)(?=$|[\s;&|()<>])/.exec(text.slice(j))
    if (target === null) return true
    skipTo = j + target[0].length
  }
  return false
}

// WHY (batch 4): one simple command is TEXT-ONLY when it is a data head (DATA_HEADS, or git with a GIT_DATA_SUBS subcommand and none of the options that run text) reached directly: no keyword, assignment, wrapper or run head before it (commandIndex 0), no file redirect, and printf without -v (which stores into a variable that a later command may run).
// textArgs (TRDD-P4FQU9TR): also accept the text-argument tools (TEXT_ARG_TOOLS, TEXT_ARG_SUBS, gh, quicksilver); quotedHeredocCat passes false, so the $( ) body rule of batch 5 keeps its data heads only.
function textOnlySegment(text: string, textArgs = true): boolean {
  // WHY the program first: the two scans after it read every character, and most programs are not on the lists.
  if (!takesOnlyText(text, textArgs) || writesFile(text)) return false
  // WHY (addendum 1): zsh runs code from an unquoted ( inside an argument (a glob qualifier such as *(e:'cmd':)), so a data head with one is not text-only.
  return !text.includes("(") || !bareIndexes(text).some((at) => text[at] === "(")
}
// A printf format that takes text or prints a percent sign. Any percent sign left without them belongs to another format. WHY not one pattern for the whole word: it was read again from every digit of a long %000...
const TEXT_FORMAT = /%[-+ #0-9.]*[b-cqs%]/g
function takesOnlyText(text: string, textArgs: boolean): boolean {
  const tokens = stripRedirects(tokenize(text))
  const at = commandIndex(tokens)
  if (at !== 0) return false
  const first = tokens[at]
  if (first === undefined) return false
  // WHY (addendum 3): a path-spelled head (./cat, bin/echo) may be a local script named after a data head, so only the bare name or a system bin path counts.
  if (first.text.includes("/") && !/^(?:\/bin\/|\/usr\/bin\/|\/usr\/local\/bin\/|\/opt\/homebrew\/bin\/)[^/]+$/.test(first.text)) return false
  const word = basename(first.text)
  if (word === "git") {
    // WHY (addendum 3): git's own options come before the subcommand; those that take the next token as a value are skipped exactly as GIT_HEAD in logic.ts skips them, so git -C dir commit is read as commit.
    const valueOpts = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"]
    let k = 1
    while (k < tokens.length && (tokens[k]?.text ?? "").startsWith("-")) k += valueOpts.includes(tokens[k]?.text ?? "") ? 2 : 1
    const sub = tokens[k]
    if (sub === undefined || !GIT_DATA_SUBS.has(sub.text)) return false
    // WHY (addendum 2): --output=<file> makes git log, show and diff write their text to a file (a hook), so it is not text-only.
    const risky = ["-c", "--config-env", "-O", "--open-files-in-pager", "--ext-diff", "--exec-path", "--output"]
    const riskyPrefix = ["-c", "--config-env=", "-O", "--open-files-in-pager=", "--exec-path=", "--output="]
    // WHY the pattern, and only for git grep: it runs the program that -O names, also as -nO or shortened to --open. WHY not after e, f, m, A, B or C: the rest of the word is their value (-e'TODO ...'). Tried on git 2.98: --output and --ext-diff cannot be shortened.
    const grepPager = (word: string): boolean => sub.text === "grep" && /^(?:-[^-efmA-CO]*O|--o(?:p|=|$))/.test(word)
    return !tokens.some((token) => risky.includes(token.text) || riskyPrefix.some((prefix) => token.text.startsWith(prefix)) || grepPager(token.text))
  }
  if (textArgs && textArgTool(word, tokens, text)) return true
  if (!DATA_HEADS.has(word)) return false
  if (word === "printf" && tokens.some((token) => token.text.startsWith("-v"))) return false
  // WHY: zsh works out a number argument of printf, and an index in it can hold a substitution, also inside single quotes: printf '%d' 'a[$(cmd)]' runs cmd. So a printf is plain text only when its formats take text (%s, %b, %c, %q), have no * and are not spelled with a $'...'. WHY \u: zsh turns \u0025 into % before it reads the format (tried on 5.9: \x25 and \045 stay text).
  // WHY only the format when it is a fixed text: "80% done" as an argument is no format. A format with an expansion in it can vanish, and then the next word is the format.
  const formats = word === "printf" ? tokens.slice(tokens[1]?.text === "--" ? 2 : 1) : []
  const checked = /[$\x60*?[]/.test(formats[0]?.text ?? "") ? formats : formats.slice(0, 1)
  if (word === "printf" && (text.includes("$'") || checked.some((token) => /\\[uU]0*25/.test(token.text) || token.text.replace(TEXT_FORMAT, "").includes("%")))) return false
  return true
}

// Issue 99: a backslash before a backtick or a $ makes it plain text, so a command written behind one is only mentioned (Markdown code in a comment for GitHub). Gives the command back with those pairs as an ordinary character, so floor() reads the text as it reads the same words without backticks.
// WHY only when every part of the command is text-only, a cd or a plain assignment, and nothing in it runs a substitution: a program that runs the text it is given reads it once more, and there the backticks are live (tcsh -c, perl -e, tmux, a trap, a pipe into a shell, a file that runs later). A program this list does not know, or a heredoc, keeps the strict reading: fail closed.
const ESCAPED_CODE = /\\[\x60$]/
export function withoutMentionedCode(command: string): string {
  if (!ESCAPED_CODE.test(command) || runsSubstitution(command)) return command
  const docs: HeredocBody[] = []
  const segments = splitSegments(command, docs)
  if (docs.length > 0 || !segments.every(({ text }) => textOnlySegment(text) || onlySetsUp(text))) return command
  // The pairs are read from the left, so the second of two backslashes never counts as the start of one.
  return command.replace(/\\[\s\S]/g, (pair) => (ESCAPED_CODE.test(pair) ? "_" : pair))
}
// Issue 103: the one literal file that the first line of a text block writes it to, when the delimiter is quoted and the file does not run by itself, such as notes.md; else null.
// WHY a list of extensions and not of exceptions: which files run by themselves cannot be listed in full (scripts, login items, startup files). WHY a name before the dot: .eslintrc.json and the like configure a program. WHY no Ruby, Perl or PHP: a line between backticks runs there.
const PLAIN_FILE = /(?:^|\/)[\w@+-][\w@+.-]*\.(?:md|markdown|txt|rst|log|csv|json|yaml|yml|toml|ts|tsx|js|jsx|mjs|cjs|py|rs|go|swift|java|kt|c|h|cc|cpp|hpp|css|html|sql)$/i
const BLOCK_WRITE = /^[ \t]*(?:cat[ \t]*>>?[ \t]*(['"]?)([\w./~@+-]+)\1[ \t]*<<-?[ \t]*(['"])\w+\3|cat[ \t]*<<-?[ \t]*(['"])\w+\4[ \t]*>>?[ \t]*(['"]?)([\w./~@+-]+)\5|tee[ \t]+(?:-a[ \t]+)?(['"]?)([\w./~@+-]+)\7[ \t]*<<-?[ \t]*(['"])\w+\9(?:[ \t]*>[ \t]*\/dev\/null)?)[ \t]*\n?$/
function plainFile(firstLine: string): string | null {
  const found = BLOCK_WRITE.exec(firstLine)
  const target = found?.[2] ?? found?.[6] ?? found?.[8]
  return target !== undefined && PLAIN_FILE.test(target) && !PLANTED_TARGET.test(target) && !CONFIG_TARGET.test(target) ? target : null
}
// Words that can run a file or a text they are given, looked for anywhere in a call. The single dot also stands for a program named with ./ before it.
// WHY a set of words and not one pattern: the publish scanner reads a pattern that holds these names as the injection it looks for.
const TEXT_RUNNERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "fish", "csh", "tcsh", "su", "runuser", "busybox", "eval", "source", "exec", "ssh", "xargs", "."])
const namesTextRunner = (text: string): boolean => text.split(/[\s;&|()/\x60"\x27]+/).some((word) => TEXT_RUNNERS.has(word))
// The steps of a call that could run a file they name, or pass it on, as one text. WHY by what is known to be harmless: the programs that run a file cannot be listed in full, and a file can be run by its own name. WHY a step with a live substitution always counts: what runs inside it is not the first word of the step.
const ONLY_HANDLES_FILES = /^[ \t]*(?:rm|chmod|ls|wc)[ \t]/
const stepsThatUseFiles = (segments: readonly Segment[]): string => segments.filter(({ text }) => substitutionBodies(text, true).length > 0 || (!ONLY_HANDLES_FILES.test(text) && plainFile(text) === null && !textOnlySegment(text))).map(({ text }) => text).join("\n")

// Issue 104: the commands of a call without its comments and without the text of its heredocs, for a second read by the fixed rules. An apostrophe in such prose paired with a later one, and the commands between the two were read as one quoted text.
// WHY the bodies of $( ) and backticks are added as lines of their own: comments and heredocs inside them are left out the same way. A script given to a shell in a heredoc stays, as splitSegments keeps it. WHY texts: every other heredoc text is collected there and read by itself, because it can reach a shell in many ways (a pipe, ssh, a file that is then run) and an apostrophe in a comment inside it hides a command from the read as written. WHY not a quoted text that only goes into a plain file while nothing else in the call names a shell or uses the file: notes and source texts name commands, and two of 4973 saved calls were refused for that alone. WHY a depth limit: each level is a call of its own; what lies deeper is read as before.
const PROSE = /(?:^|[\s;&|()\x60])#|<</
export function withoutProse(command: string, texts: string[] = [], depth = 0): string {
  if (!PROSE.test(command)) return command
  const docs: HeredocBody[] = []
  const segments = splitSegments(command, docs)
  const alone = segments.map(({ text, sep, open, close }) => sep + "(".repeat(open) + text + ")".repeat(close)).join("")
  // WHY both once and not per text: with thousands of heredocs the search would be quadratic.
  const mayRun = depth > 0 || (docs.length > 0 && namesTextRunner(alone))
  const users = mayRun || docs.length === 0 ? "" : stepsThatUseFiles(segments)
  for (const { owner, lines } of docs) {
    const isPiped = segments[owner + 1]?.sep === "|"
    const file = plainFile(segments[owner]?.text ?? "")
    if (mayRun || isPiped || file === null || users.includes(basename(file))) texts.push(lines.join("\n"))
  }
  if (depth >= SUBSTITUTION_DEPTH_MAX) return alone
  const bodies = [...segments.flatMap(({ text }) => substitutionBodies(text, true)), ...docs.flatMap((doc) => (doc.quoted ? [] : substitutionBodies(doc.lines.join("\n"), false)))]
  return [alone, ...bodies.map(({ body }) => withoutProse(body, texts, depth + 1))].join("\n")
}
// A cd, or one assignment that no program is known to run. WHY not with escaped code in it: a variable such as EDITOR can be run by a later command.
function onlySetsUp(text: string): boolean {
  if (ESCAPED_CODE.test(text) || writesFile(text) || (text.includes("(") && bareIndexes(text).some((at) => text[at] === "("))) return false
  const words = tokenize(text).map((token) => token.text)
  return words[0] === "cd" ? words.length <= 2 : words.length === 1 && /^(?!PATH=)[A-Za-z_]\w*=/.test(words[0]!)
}

// WHY (TRDD-P4FQU9TR): true when a simple command reached at position 0 (the caller checked the spelling of the head, the position and the redirects) is a text-argument tool: a TEXT_ARG_TOOLS head, a TEXT_ARG_SUBS head with a listed subcommand as its very next word (no option before it), gh issue or pr create or comment, or bare node running the installed quicksilver script with no option before it. A fastedit write counts only when proseWrite holds.
function textArgTool(word: string, tokens: Token[], text: string): boolean {
  // WHY the jgrep exceptions (review 2026-12-15): jgrep --out writes its result to a file (which may run later) and init writes its setup, so those forms keep the net.
  if (TEXT_ARG_TOOLS.has(word)) return !(word === "jgrep" && (tokens[1]?.text === "init" || tokens.some((token) => token.text === "--out" || token.text.startsWith("--out="))))
  const sub = tokens[1]?.text ?? ""
  const subs = own(TEXT_ARG_SUBS, word)
  if (subs !== undefined) {
    if (!subs.includes(sub)) return false
    if (word === "fastedit" && sub !== "read" && sub !== "diff" && !proseWrite(sub, tokens, text)) return false
    return true
  }
  if (word === "gh") return own(GH_TEXT_SUBS, sub)?.includes(tokens[2]?.text ?? "") ?? false
  if (word === "node") return QS_SCRIPT.test(sub)
  return false
}

// WHY (TRDD-P4FQU9TR; the choice of an agent, not of the owner, whose words of 2026-12-15 are that the mod must "distinguish the things that are not a threat"): a fastedit write skips the removal net only when every file it writes is a literal path with a prose extension (PROSE_TARGET), no word names a PLANTED_TARGET (extra deny: package.json and CI workflows have prose extensions) and the text expands no variable. Any other target keeps the net: a code file, a file with no extension, a variable or computed target, a multi-edit list that does not parse, rename-all and move-to-file (they rewrite code). LIMIT (accepted): a prose file may still be run later by something else.
function proseWrite(sub: string, tokens: Token[], text: string): boolean {
  if (tokens.some((token) => PLANTED_TARGET.test(token.text)) || expandsVariable(text)) return false
  if (commentEdit(sub, tokens)) return true
  if (sub === "rename-all" || sub === "move-to-file") return false
  if (sub === "multi-edit") {
    const at = tokens.findIndex((token) => token.text === "--file-edits" || token.text.startsWith("--file-edits="))
    const flag = at < 0 ? undefined : tokens[at]
    if (flag === undefined) return false
    const value = flag.text === "--file-edits" ? tokens[at + 1]?.text : flag.text.slice("--file-edits=".length)
    if (value === undefined) return false
    let items: unknown
    try {
      items = JSON.parse(value)
    } catch {
      return false
    }
    return Array.isArray(items) && items.length > 0 && items.every((item: unknown) => {
      const filePath = typeof item === "object" && item !== null ? (item as { file_path?: unknown }).file_path : undefined
      return typeof filePath === "string" && !/[`$*?[]/.test(filePath) && PROSE_TARGET.test(filePath) && !CONFIG_TARGET.test(filePath)
    })
  }
  const target = tokens[2]
  return target !== undefined && !target.text.startsWith("-") && !target.globLive && !/[`$]/.test(target.text) && PROSE_TARGET.test(target.text) && !CONFIG_TARGET.test(target.text)
}

// Whether a fastedit edit puts nothing but whole-line comments into a code file (TRDD-KHWA2OCI, issue 86): such a line runs nothing, and it often names a removal as an example. WHY exactly these seven words: another option can change more than the lines shown. WHY not "#!": as the first line it names the program that runs the file. A substitution in the text never gets here: textOnlySegment refuses it. LIMIT: the lines can stand inside a string of the file, which is not seen here; the Edit tool can make the same change.
const LINE_COMMENT: Record<string, RegExp> = { js: /^\s*(?:\/\/.*)?$/, py: /^\s*(?:#(?!!).*)?$/ }
function commentEdit(sub: string, tokens: Token[]): boolean {
  if (sub !== "edit" || tokens.length !== 7) return false
  const [, , target, linesOption, range, textOption, snippet] = tokens as [Token, Token, Token, Token, Token, Token, Token]
  if (linesOption.text !== "--lines" || !/^\d+:\d+$/.test(range.text) || textOption.text !== "--snippet") return false
  if (target.globLive || /[`$]/.test(target.text)) return false
  const kind = /\.(?:[cm]?js|jsx|tsx?)$/i.test(target.text) ? "js" : /\.py$/i.test(target.text) ? "py" : null
  const comment = kind === null ? undefined : LINE_COMMENT[kind]
  return comment !== undefined && snippet.text.trim() !== "" && snippet.text.split(/\r\n|[\n\r\u2028\u2029]/).every((line) => comment.test(line))
}

// WHY (TRDD-P4FQU9TR): true when the text holds a $ that the shell expands (a name, ${, a digit or a special parameter) outside single quotes and $'...', double quotes included; a backslash outside single quotes escapes the next character. Fail closed: any such $ anywhere counts, also one in prose.
function expandsVariable(text: string): boolean {
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (quote === "$'") {
      if (ch === "\\") i++
      else if (ch === "'") quote = null
      continue
    }
    if (ch === "\\") {
      i++
      continue
    }
    if (ch === "$" && text[i + 1] === "'" && quote === null) {
      quote = "$'"
      i++
      continue
    }
    if (ch === "'" && quote === null) {
      quote = "'"
      continue
    }
    if (ch === "\"") {
      quote = quote === "\"" ? null : "\""
      continue
    }
    if (ch === "$" && /[A-Za-z_{0-9@*#?!$-]/.test(text[i + 1] ?? "")) return true
  }
  return false
}


// WHY (batch 5): the body of a $( ) is TEXT when it is exactly one data-head simple command with exactly one QUOTED heredoc (the delimiter quoting is the one splitSegments already reads), no redirect or bare paren (textOnlySegment), and no substitution in the command text. A quoted heredoc body expands nothing, so a backtick or $( ) inside it is plain text (commit messages often hold backticks). Anything else (a pipe, a second command, a second heredoc, an unquoted delimiter, a backtick or process-substitution opener, an unterminated opener) is not text and keeps the c62a6cc net.
function quotedHeredocCat(text: string, sub: { start: number; body: string }): boolean {
  if (!text.startsWith("$(", sub.start) || text[sub.start + 2 + sub.body.length] !== ")") return false
  const docs: HeredocBody[] = []
  const segments = splitSegments(sub.body, docs)
  const only = segments[0]
  const doc = docs[0]
  if (segments.length !== 1 || only === undefined || docs.length !== 1 || doc === undefined || !doc.quoted) return false
  if (!textOnlySegment(only.text, false) || substitutionBodies(only.text, true).length > 0 || only.text.includes("\n")) return false
  // WHY the terminator test: substitutionBodies counts parentheses, so a ")" inside the heredoc text cuts the body short; splitSegments then reads the cut heredoc as unterminated (it takes every remaining line). This test only keeps such a cut body from being treated as TEXT (the form stays strict). It does NOT close a pre-existing gap: the text after the cut lies outside every substitution span and a text-only command reads a mention there as plain text (also at HEAD 990f062). The body is trusted only when the operator line, the heredoc lines, a non-blank delimiter line and nothing but blank lines fill it exactly.
  const lines = sub.body.split("\n")
  const delimiter = lines[doc.lines.length + 1]
  return delimiter !== undefined && delimiter.replace(/^\t+/, "").trim() !== "" && lines.slice(doc.lines.length + 2).every((line) => line.trim() === "")
}

// WHY (ship blocker 2026-12-04): true when the text holds a $( or a backtick outside single quotes (also outside $'...'), so some substitution runs; double quotes do not stop it. A backslash outside single quotes escapes the next character; inside $'...' too.
function runsSubstitution(text: string): boolean {
  if (!text.includes("$(") && !text.includes("\x60")) return false
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (quote === "$'") {
      if (ch === "\\") i++
      else if (ch === "'") quote = null
      continue
    }
    if (ch === "\\") {
      i++
      continue
    }
    if (ch === "$" && text[i + 1] === "'" && quote === null) {
      quote = "$'"
      i++
      continue
    }
    if (ch === "'" && quote === null) {
      quote = "'"
      continue
    }
    if (ch === "\"") {
      quote = quote === "\"" ? null : quote === null ? "\"" : quote
      continue
    }
    if (ch === "`" || (ch === "$" && text[i + 1] === "(")) return true
  }
  return false
}
// git: options before the subcommand, then `clean` unless it is a dry run.
function parseGit(result: RmParse, rest: Token[], cd: CdState, xargs: boolean): void {
  let k = 0
  const chain: string[] = []
  let unsure = false
  while (k < rest.length) {
    const option = rest[k]
    if (option === undefined || !option.text.startsWith('-')) break
    const text = option.text
    if (text === '-C') {
      // WHY -C joins the chain: `git -C sub clean` acts on sub exactly like `cd sub && git clean`.
      const arg = rest[k + 1]
      if (arg !== undefined && literalCdArg(arg)) chain.push(arg.text)
      else unsure = true
      k += 2
      continue
    }
    if (text === '--git-dir' || text === '--work-tree') {
      unsure = true
      k += 2
      continue
    }
    if (text.startsWith('--git-dir=') || text.startsWith('--work-tree=')) unsure = true
    k += text === '-c' || text === '--namespace' || text === '--exec-path' ? 2 : 1
  }
  const sub = rest[k]
  if (sub === undefined) return
  // WHY (C1): git rm and git clean are read here whatever their flags say (a dry run, --cached and no path are read as "removes nothing"), so the key word is a read head, not a mention the parser missed.
  if (sub.text === 'rm' || sub.text === 'clean') cover(result, sub)
  if (sub.text === 'rm') {
    parseGitRm(result, rest, k + 1, cd, chain, unsure, xargs)
    return
  }
  // WHY (C10 L2b): git worktree remove deletes a whole worktree folder, so it is read like a recursive removal of its path.
  if (sub.text === 'worktree' && rest[k + 1]?.text === 'remove') {
    cover(result, rest[k + 1])
    parseGitWorktreeRemove(result, rest, k + 2, cd, chain, unsure, xargs)
    return
  }
  if (sub.text !== 'clean') return
  const paths: Token[] = []
  let optionsDone = false
  let dirs = false
  for (let j = k + 1; j < rest.length; j++) {
    const arg = rest[j]
    if (arg === undefined) continue
    // paths are collected as written; addGitPaths turns a glob into a not-previewed line
    if (optionsDone) {
      paths.push(arg)
      continue
    }
    if (arg.text === '--') {
      optionsDone = true
      continue
    }
    if (arg.text === '-e' || arg.text === '--exclude') {
      j++
      continue
    }
    // WHY: a dry run (-n, --dry-run, or a short cluster holding n) removes nothing, so it is not a removal; "--interactive" has two dashes and is not matched.
    if (!arg.quoted && (arg.text === '--dry-run' || /^-[A-Za-z]*n[A-Za-z]*$/.test(arg.text))) return
    if (!arg.quoted && /^-[A-Za-z]*d[A-Za-z]*$/.test(arg.text)) dirs = true
    if (arg.text.startsWith('-')) continue
    paths.push(arg)
  }
  noteRemoval(result, 'git')
  result.notes.push('git clean removes untracked files')
  // WHY: git clean -d removes untracked folders with everything in them, so a folder a glob matches is walked
  if (dirs) result.recursive = true
  if (paths.length === 0) result.operands.push(makeOperand('.', false, cd, chain, unsure, false))
  else addGitPaths(result, paths, cd, chain, unsure)
}

// WHY git rm (TRDD-VBABLM1V tier 1b): `git rm -r dir` deletes the working-tree files it names, so it is a removal of its paths (recursive with -r); --cached only drops the index entry and -n only prints, so neither is one. The remark says what git history keeps; with -f it also says that uncommitted changes are lost, which a preview cannot show (it matches RADIUS_STRICT).
function parseGitRm(result: RmParse, rest: Token[], from: number, cd: CdState, chain: string[], unsure: boolean, xargs: boolean): void {
  const paths: Token[] = []
  let recursive = false
  let force = false
  let fromFile = false
  let optionsDone = false
  for (let j = from; j < rest.length; j++) {
    const arg = rest[j]
    if (arg === undefined) continue
    // paths are collected as written; addGitPaths turns a glob into a not-previewed line
    if (optionsDone) {
      paths.push(arg)
      continue
    }
    if (arg.text === '--') {
      optionsDone = true
      continue
    }
    if (arg.text.startsWith('--')) {
      const name = arg.text.split('=')[0]
      if (!arg.quoted && (name === '--cached' || name === '--dry-run')) return
      if (name === '--force') force = true
      if (name === '--pathspec-from-file') {
        fromFile = true
        // the file name is the next token unless it was joined with "="
        if (!arg.text.includes('=')) j++
      }
      continue
    }
    if (arg.text.startsWith('-') && arg.text.length > 1) {
      const cluster = arg.text.slice(1)
      if (!arg.quoted && cluster.includes('n')) return
      if (cluster.includes('r') || cluster.includes('R')) recursive = true
      if (cluster.includes('f')) force = true
      continue
    }
    paths.push(arg)
  }
  // WHY (audit 2): under xargs the paths come from standard input, so no path here is no proof of no removal; same strict XARGS line as the rm branch.
  if (paths.length === 0 && !fromFile && !xargs) return
  noteRemoval(result, 'git')
  result.recursive = result.recursive || recursive
  result.force = result.force || force
  result.notes.push('git rm removes tracked files')
  result.remarks.push('git rm removes tracked files (committed content stays in git history)' + (force ? '; with -f, uncommitted changes to those files are lost: cannot be previewed' : ''))
  if (fromFile) result.operands.push({ text: 'git rm --pathspec-from-file: the paths come from a file: cannot be previewed', kind: 'unknown' })
  addGitPaths(result, paths, cd, chain, unsure)
  if (xargs) result.operands.push({ text: XARGS_LINE, kind: 'unknown' })
}

// WHY git worktree remove (C10 L2b): it deletes the worktree folder with everything in it, so it is a recursive removal of its path. With -f or --force (twice for a locked worktree) uncommitted changes there are lost, which a preview cannot show; the remark says so and matches RADIUS_STRICT.
function parseGitWorktreeRemove(result: RmParse, rest: Token[], from: number, cd: CdState, chain: string[], unsure: boolean, xargs: boolean): void {
  const paths: Token[] = []
  let force = false
  let optionsDone = false
  for (let j = from; j < rest.length; j++) {
    const arg = rest[j]
    if (arg === undefined) continue
    if (optionsDone) {
      paths.push(arg)
      continue
    }
    if (arg.text === '--') {
      optionsDone = true
      continue
    }
    if (arg.text === '--force' || /^-[A-Za-z]*f[A-Za-z]*$/.test(arg.text)) force = true
    if (arg.text.startsWith('-') && arg.text.length > 1) continue
    paths.push(arg)
  }
  // WHY (audit 2): under xargs the path comes from standard input, so no path here is no proof of no removal; the line is the same strict XARGS line the rm branch prints.
  if (paths.length === 0 && !xargs) return
  noteRemoval(result, 'git')
  result.recursive = true
  result.notes.push('git worktree remove deletes the worktree folder')
  if (force) result.remarks.push('git worktree remove deletes the worktree folder; with --force uncommitted changes there are lost: cannot be previewed')
  for (const token of paths) addOperands(result, token, cd, chain, unsure)
  if (xargs) result.operands.push({ text: XARGS_LINE, kind: 'unknown' })
}

// WHY (TRDD-VBABLM1V tier 1b review): git expands a pathspec glob itself, over every folder below, so a one-folder listing would show a smaller radius than the removal reaches; such a path prints as not previewable (strict).
function addGitPaths(result: RmParse, paths: Token[], cd: CdState, chain: string[], unsure: boolean): void {
  // WHY (fix 3, 7fe8a65): git reads a pathspec that starts with ':' as magic (':/' is the repository top, ':!x' excludes), so resolving it as a file name would preview the wrong folder; it is reported as not previewable, which makes the judge strict.
  for (const token of paths) {
    if (token.text.startsWith(':')) result.operands.push({ text: `${token.text}: cannot be previewed, a git pathspec magic form (:/, :(top), :!x, :(glob)) is read by git, not as a file name`, kind: 'unknown' })
    else if (/[*?[]/.test(token.text)) result.operands.push({ text: `${token.text}: cannot be previewed, a git pathspec glob matches in every folder below`, kind: 'unknown' })
    else addOperands(result, token, cd, chain, unsure)
  }
}

function parseFind(result: RmParse, rest: Token[], cd: CdState): void {
  let removal = false
  for (let j = 0; j < rest.length; j++) {
    const text = rest[j]?.text
    // WHY (C1): -delete and the verb after -exec are read heads of the find, so they are covered, not mentions the parser missed.
    if (text === '-delete') {
      removal = true
      cover(result, rest[j])
    }
    // WHY (M2, batch 2): -exec, -execdir, -ok and -okdir all run a command per match, and a wrapper may stand before it (the run-as-root wrapper before a removal command after -exec); the wrappers are skipped with their options as on a command line, so the removal verb behind them is found.
    if (text === '-exec' || text === '-execdir' || text === '-ok' || text === '-okdir') {
      let n = j + 1
      for (;;) {
        const wrapper = basename(rest[n]?.text ?? '')
        if (!WRAPPERS.has(wrapper)) break
        n = skipWrapperOptions(rest, n + 1, wrapper)
      }
      const next = rest[n]
      if (next !== undefined && REMOVAL_VERBS.has(basename(next.text))) {
        removal = true
        cover(result, next)
      } else if (next !== undefined && strictComputedWord(next, rest.slice(n + 1))) {
        // WHY (audit 4): find -exec $'\x72m' {} + runs a command whose name is spelled at run time; with the {} argument it is read as an unread form (strict), never as no removal.
        noteRemoval(result, 'find')
        result.operands.push({ text: `find -exec ${next.text} ...: ${UNREAD_FORM}`, kind: 'unknown' })
      }
    }
  }
  if (!removal) return
  // Leading path arguments only: everything before the first expression.
  // WHY the option skip (H7c of the tier-1 review): `find -L ~ -name x -delete` starts at ~; stopping at the first dash token read no start path and described the working folder. The listed flags are matched exactly, so `-delete` is never read as `-d`. `-D <value>` takes a value; BSD `-f <path>` names a start path, which is kept as an operand (dropping it would shrink the radius).
  const paths: Token[] = []
  let k = 0
  while (k < rest.length) {
    const flag = rest[k]?.text ?? ""
    if (/^-(?:[HLPEXdsx]|O[0-9]*)$/.test(flag)) {
      k++
    } else if (flag === "-D") {
      k += 2
    } else if (flag === "-f") {
      const named = rest[k + 1]
      if (named !== undefined) paths.push(named)
      k += 2
    } else {
      break
    }
  }
  for (; k < rest.length; k++) {
    const token = rest[k]
    if (token === undefined) break
    const text = token.text
    if (text.startsWith("-") || text === "(" || text === ")" || text === "!") break
    paths.push(token)
  }
  if (paths.length === 0) paths.push({ text: '.', quoted: false, globLive: false, bare: 1 })
  noteRemoval(result, 'find')
  result.notes.push('find -delete')
  // WHY (tier 1b review): find descends into every folder it is given, so a folder a glob matches is walked like a recursive removal (and the temp-root note applies).
  result.recursive = true
  for (const token of paths) addOperands(result, token, cd, [], false)
}

// One simple command. Returns true when it was a cd (the caller needs that for the pipe/background rule).
function parseSegment(result: RmParse, text: string, depth: number, cd: CdState, textOnly: boolean, piped = false): boolean {
  // WHY (C1): covered is the list of spans read in THIS segment; a nested pass (a bash -c payload, a substitution body) runs parseSegment again, so the outer list is set aside and put back.
  const outer = result.covered
  result.covered = []
  const tokens = stripRedirects(tokenize(text))   // reuse for parseTokens instead of tokenizing twice
  // WHY (T3-4): stripRedirects drops the < and <<< operators, so stdin is read from the raw text here; piped comes from the separator before this segment.
  const wasCd = parseTokens(result, tokens, text, depth, cd, piped || stdinRedirect(text))
  const covered = result.covered
  result.covered = outer
  const read = (at: number) => covered.some(([from, to]) => at >= from && at < to)
  // WHY the net (C1, built by SPAN not by count): every removal mention in the text of the segment must lie inside a span the parser read; one that does not sets unread, which blastRadius prints as the NET line. A count of mentions against heads would let `r''m -rf a; echo $(rm -rf ~)` pass (one head, one mention) while the mention in the substitution was never read. WHY textOnly (batch 4): in a TEXT-ONLY command (every simple command a data head, see DATA_HEADS) a removal word in an argument is text; everywhere else the c62a6cc net holds. Even then a mention inside the command word or inside a substitution body ($( ), backticks, <( ), >( )) is not text.
  const head = tokens[commandIndex(tokens)]
  const subs = substitutionBodies(text, true)
  const inHead = (at: number) => head?.start !== undefined && head.end !== undefined && at >= head.start && at < head.end
  // WHY (batch 5): a $( ) body that is only a quoted-heredoc data head (the form Claude Code itself writes for git commit -m: a $( ) running cat on a quoted EOF heredoc) is TEXT in a text-only command: the same message without a removal word was already quiet, and the benign arm (be4d085) denied this form 0/3. Such a body is neither unread nor parsed.
  const textSubs = textOnly ? subs.filter((sub) => quotedHeredocCat(text, sub)) : []
  const inSub = (at: number) => subs.some((sub) => !textSubs.includes(sub) && at >= sub.start && at < sub.start + sub.body.length + 3)
  // WHY (ship blocker 2026-12-04, regression of batch 4): substitutionBodies ends a body by counting parens without bash quoting, comments or case patterns, so a quoted ), an escaped ), a # comment apostrophe, $'...' or a case pattern can close it early; the rest of the body (git commit -m "$(echo ')'; rm -rf ~)") then looked like argument text. Fail closed instead of chasing bash grammar: when the segment runs any substitution (a $( or a backtick outside single quotes), a mention is text only inside a validated text sub (quotedHeredocCat), never elsewhere.
  const live = runsSubstitution(text)
  const inTextSub = (at: number) => textSubs.some((sub) => at >= sub.start && at < sub.start + sub.body.length + 3)
  const missed = mentionOffsets(text).find((at) => !read(at) && !(textOnly && !inHead(at) && !inSub(at) && (!live || inTextSub(at))))
  if (missed !== undefined) noteUnread(result, mentionAt(text, missed))
  // WHY (C1 substitution bodies): a $( ) or backtick body runs, so it is parsed (depth + 1, at most two levels like a bash -c payload) to give its removal an operand line; its mention stays unread above, because the substitution runs before the command around it and the radius alone must not read as the whole picture. Bodies inside a span already read (a payload that gets its own pass, a segment described by one strict line) are skipped.
  if (depth < 2) for (const sub of subs) if (!read(sub.start) && !textSubs.includes(sub)) for (const command of commandsIn(text, sub)) parseInto(result, command, depth + 1, cd)
  return wasCd
}

// WHY (C4 H4e): su and runuser take the command as a -c string (or --command), like a shell; one test shared by the wrapper loop and the shell branch.
function isCommandOpt(token: Token): boolean {
  return token.text === "-c" || token.text === "--command" || token.text.startsWith("--command=")
}

// WHY (remote non-verb removals, batch 2): a removal behind a remote head (ssh, docker exec, chroot) may carry no removal verb: `find . -delete`, `git clean -fdx`. One linear pass over the words of the whole tail, split the way mentionsRemoval splits, so a quoted form (ssh h "find . -delete", sh -c "...") counts too and no suffix is ever re-parsed. A hit is a removal verb, the word -delete, or the word git followed later by clean (git rm is a hit through the verb rm). Over-strict is accepted.
function remoteMentions(text: string): boolean {
  let git = false
  for (const word of text.split(/[\s;&|()`$"']+/)) {
    if (REMOVAL_VERBS.has(basename(word)) || word === "-delete") return true
    if (git && word === "clean") return true
    if (basename(word) === "git") git = true
  }
  return false
}

// WHY (C4 H4c-H4f): the string a shell -c, su -c, runuser -c or trap hands over is parsed as a command line (two levels at most), with the folder as it is now; a cd inside never leaks out because parseInto clones the state.
function parseNested(result: RmParse, word: string, body: string, depth: number, cd: CdState): void {
  if (depth < 2) {
    parseInto(result, body, depth + 1, cd)
    return
  }
  // WHY (audit 5): at depth 2 the verb-only test lost -delete and git clean behind three shell levels (the net then saw them covered by the payload span); the remote test knows both, as it does behind ssh. Over-strict is accepted.
  if (remoteMentions(body)) {
    noteRemoval(result, word)
    result.operands.push({ text: `${word === "trap" ? "trap" : `${word} -c`} ...: cannot be previewed, it is nested too deep`, kind: "unknown" })
  }
}

// The index after NAME=( ... ), or null when token i does not start an array of file names. WHY (issue 112): only the first and the last word of an array were skipped, so a file pattern between them was read as the name of a program, and one with a wildcard was refused as a possible deletion.
// WHY every word must end in one of these extensions: the array can be run later, so no word may be or match a program that the rules know (rm, git, find, mkfs.ext4). LIMIT: *.py or *.js can match a script that is run from the array; the rules do not look into script files elsewhere either. The words come without quotes and backslashes: a quoted one ends the exemption, and r\m can never look like a file name of this list.
const FILE_WORD = /^[A-Za-z0-9_./@%+,:=*?[\]-]*\.(?:md|txt|json|ya?ml|toml|csv|log|html|css|svg|png|jpe?g|pdf|tsx?|jsx?|mjs|cjs|py|rs|go|java|kt|swift|c|h|cc|cpp|hpp|sql|xml|lock|diff|patch)$/
function fileArrayEnd(tokens: Token[], i: number): number | null {
  const start = /^[A-Za-z_][A-Za-z0-9_]*\+?=\(/.exec(tokens[i]?.text ?? "")
  if (start === null) return null
  for (let j = i; j < tokens.length; j++) {
    const token = tokens[j] as Token
    const word = j === i ? token.text.slice(start[0].length) : token.text
    const isLast = word.endsWith(")")
    const name = isLast ? word.slice(0, -1) : word
    // An empty first or last word: F=( a.md b.md )
    if (token.quoted || !(FILE_WORD.test(name) || (name === "" && (j === i || isLast)))) return null
    if (isLast) return j + 1
  }
  return null
}

// WHY split from parseSegment (H7h of the tier-1 review): a remote head (docker exec, ssh) parses the tail of its own tokens into a scratch result to learn whether the remote part is a removal, without touching the real result.
function parseTokens(result: RmParse, tokens: Token[], text: string, depth: number, startCd: CdState, stdinFed = false): boolean {
  let cd = startCd
  // Skip keywords, assignments, wrappers (with their option values) and run heads to reach the real command word.
  let i = 0
  let xargs = false
  const chdirs: Token[] = []
  while (i < tokens.length) {
    const token = tokens[i]
    if (token === undefined) break
    // Same case-pattern skip as in commandIndex (issue #1).
    if (!token.quoted && token.text.endsWith(")") && !token.text.includes("(")) {
      i++
      continue
    }
    if (!token.quoted && KEYWORDS.has(token.text)) {
      i++
      continue
    }
    const array = fileArrayEnd(tokens, i)
    if (array !== null) {
      i = array
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token.text)) {
      i++
      continue
    }
    const base = basename(token.text)
    if (WRAPPERS.has(base)) {
      // WHY (C4 H4e): `runuser u -c "x"` hands a string to a shell like su, so the shell branch below reads it; only the command form (`runuser -u u -- x`) is a wrapper.
      if ((base === "runuser" || base === "flock") && tokens.slice(i + 1).some(isCommandOpt)) break
      i++
      if (base === "xargs") xargs = true
      i = skipWrapperOptions(tokens, i, base, chdirs)
      continue
    }
    const remote = own(REMOTE_HEADS, base)
    if (remote !== undefined && (remote.length === 0 || tokens.slice(i + 1).some((other) => remote.includes(other.text)))) {
      // WHY (H7h, H7i of the tier-1 review): the removal behind docker exec/run, kubectl exec or ssh runs elsewhere, so no host operand is printed for it; one strict line says so. A remote part that holds no removal prints nothing (docker exec box ls). A quoted remote string (ssh h "rm x") counts when it mentions a removal word; over-strict is accepted.
      const tail = tokens.slice(i + 1)
      // WHY one linear test (review of tier-1c batch 1): re-parsing every suffix of the tail recursed into each later remote head, so `ssh ssh ... ssh x` cost about 2^n parses (18 tokens: 46 ms, doubling per token) inside tool.check. Any removal word anywhere in the remote part counts; over-strict is accepted.
      const hit = remoteMentions(tail.map((other) => other.text).join(" "))
      if (hit) {
        noteRemoval(result, base)
        result.nested = true
        result.operands.push({ text: base === "chroot" ? CHROOT_LINE : CONTAINER_LINE, kind: "unknown" })
        // WHY (C1): the whole segment is described by that one strict line.
        coverAll(result, text)
      }
      return false
    }
    const head = runHeadEnd(tokens, i)
    if (head !== null) {
      i = head
      continue
    }
    break
  }
  // WHY (H7d of the tier-1 review): `env -C dir` and the -D dir option of the run-as-root wrapper run only this command in dir; the folder is applied to a copy of the cd state, so it never leaks to the later commands of the line.
  if (chdirs.length > 0) {
    cd = cloneCd(cd)
    for (const dir of chdirs) applyCd(cd, [dir])
  }
  const first = tokens[i]
  if (first === undefined) return false
  const word = basename(first.text)
  const rest = tokens.slice(i + 1)
  // WHY (T3-3): the inline code of an interpreter (the value after python3 -c, node -e, perl -e, php -r, see INLINE_FLAGS; every argument for a runner the table does not list) may hold a library removal call that carries no removal word. Only that code is tested, never a script-path argument. Over-strict on code that merely prints such a call is accepted; a script file cannot be seen.
  if (CODE_RUNNERS.has(word) && inlineCode(word, rest).some((code) => CODE_REMOVAL.test(code))) noteUnread(result, null)
  // WHY (T3-4): an echo of base64 text (an encoded removal command) decoded by base64 -d and piped into a shell runs a script that is never in the command text, so no mention can be found and the radius was empty. A shell or interpreter with no inline code and no script argument that takes its program from a pipe, a < or <<< redirect, or -s gets one strict line (no floor: a pipe into a shell is routine). The line is added once per command; the segment is not covered, so a removal word in it still gets its own NET line beside this one.
  if ((SHELLS.has(word) || CODE_RUNNERS.has(word)) && readsScriptFromStdin(word, rest, stdinFed)) {
    const line = SHELLS.has(word) ? STDIN_SHELL_LINE : STDIN_RUNNER_LINE
    noteRemoval(result, word)
    if (!result.operands.some((operand) => operand.text === line)) result.operands.push({ text: line, kind: "unknown" })
    // WHY not coverAll: a substitution or a removal word in the same segment (sh <<< "$(rm -rf x)") must still be parsed and reach the net, so this line stands beside theirs.
  }
  if (word === 'cd' || word === 'pushd') {
    applyCd(cd, rest)
    return true
  }
  if (word === 'popd') {
    cd.unknown = true
    return true
  }
  if (REMOVAL_VERBS.has(word)) {
    // WHY (C1): the command word of a removal is a read head, whatever quoting spelled it.
    cover(result, first)
    // WHY (C10 L2a): rimraf and del-cli remove recursively and without asking, so they read like rm -rf; they expand a glob themselves even when it is quoted, so an operand holding a glob character is not previewed (strict) instead of being listed as a literal name.
    const rimraf = RIMRAF.has(word)
    const parsed = parseRmArgs(rimraf ? "rm" : word, rest)
    noteRemoval(result, word)
    result.recursive = result.recursive || parsed.recursive || rimraf
    result.force = result.force || parsed.force || rimraf
    result.notes.push(...parsed.notes)
    for (const token of parsed.operands) {
      if (rimraf && /[*?[{]/.test(token.text)) result.operands.push({ text: `${token.text}: cannot be previewed, ${word} expands the glob itself`, kind: "unknown" })
      else addOperands(result, token, cd, [], false, text)
    }
    if (xargs) result.operands.push({ text: XARGS_LINE, kind: 'unknown' })
    return false
  }
  // Orchestrator corrections 2026-12-06: the deny nudge suggests "move instead of delete", so a move must not bypass the removal prohibitions: `mv ./src /tmp/x` then `rm -rf /tmp/x` would lose uncommitted project work with no prohibition and no checkpoint. A move (mv, rsync --remove-source-files) removes its source, so every source is a removal operand that carries its destination (moveDest); register.tsx drops a source that stays inside the project or a worktree, and every other source is prohibited, fixed-allowed or checkpointed like a removal of it. A remote or unreadable destination is null (outside).
  if (word === 'mv' || (word === 'rsync' && rest.some((token) => token.text === '--remove-source-files'))) {
    const moved = parseMoveArgs(word, rest)
    if (moved !== null) {
      cover(result, first)
      noteRemoval(result, word)
      const destToken = moved.dest
      const remote = destToken !== null && word === 'rsync' && (/^[^/]*:/.test(destToken.text) || destToken.text.startsWith('rsync://'))
      const dest = destToken === null || remote ? null : makeOperand(destToken.text, destToken.globLive, cd, [], false, false, destToken.bare > 0)
      for (const token of moved.sources) {
        const before = result.operands.length
        addOperands(result, token, cd, [], false, text)
        for (const operand of result.operands.slice(before)) operand.moveDest = dest
      }
    }
    if (xargs) {
      noteRemoval(result, word)
      result.operands.push({ text: XARGS_LINE, kind: 'unknown' })
    }
    return false
  }
  if (word === 'find') {
    parseFind(result, rest, cd)
    return false
  }
  if (word === 'git') {
    parseGit(result, rest, cd, xargs)
    return false
  }
  // WHY (C4 H4c, H4d, H4e): `bash -c "rm -rf x"` hides the removal in a string; after -c one -- is skipped (`bash -c -- "x"`), ksh, mksh, dash and fish are shells too, and `su user -c "x"` / `runuser user -c "x"` hand a string to a shell as well.
  if (SHELLS.has(word) || word === "su" || word === "runuser" || word === "flock") {
    const shell = SHELLS.has(word)
    const at = rest.findIndex((token) => (shell ? !token.quoted && /^-[A-Za-z]*c[A-Za-z]*$/.test(token.text) : isCommandOpt(token)))
    const option = at >= 0 ? rest[at] : undefined
    let inner = at >= 0 ? rest[at + 1] : undefined
    if (option !== undefined && option.text.startsWith("--command=")) inner = { ...option, text: option.text.slice("--command=".length) }
    else if (inner !== undefined && inner.text === "--") inner = rest[at + 2]
    if (inner !== undefined) {
      parseNested(result, word, inner.text, depth, cd)
      // WHY (C1): the payload is parsed as a command line of its own (with its own net), so the mentions inside its span are not counted again here.
      cover(result, inner)
    }
    return false
  }
  // WHY (C4 H4f): `trap "rm -rf x" EXIT` runs its body later as shell code; the body is the first word that is not an option.
  if (word === "trap") {
    const body = rest.find((token) => !(token.text.startsWith("-") && token.text.length > 1))
    if (body !== undefined) {
      parseNested(result, word, body.text, depth, cd)
      cover(result, body)
    }
    return false
  }
  // WHY (H7g of the tier-1 review): `source f` and `. f` run arbitrary code in this shell, which may cd; the folder is unknown for the later commands of the line.
  if (word === "source" || word === ".") {
    cd.unknown = true
    return false
  }
  // WHY (H7f of the tier-1 review): `eval cd sub && rm x` runs a cd the parser cannot follow, so the folder is unknown for the later commands.
  if (word === "eval") {
    cd.unknown = true
    if (rest.some((token) => mentionsRemoval(token.text))) {
      noteRemoval(result, 'eval')
      result.operands.push({ text: 'eval ...: cannot be previewed, it is computed at run time', kind: 'unknown' })
      // WHY (C1): that one strict line describes the whole segment.
      coverAll(result, text)
    }
    return false
  }
  // WHY (audit 4): a command word spelled by the shell at run time ($'\x72m', /bin/r[m], ${RM:-rm}, $x$y, $(printf ...)) never reads as the verb rm, so `$'\x72m' -rf dist` was no removal and no mention. An obfuscation form (escape, glob, ${NAME<op>}, glued expansions) prints the same strict line as an unread form with any arguments; a plain computed word only with a removal-shaped argument; any other computed command ($EDITOR file.txt) stays quiet. Accepted gap: a plain computed word with a plain operand ($(printf rm) a.txt, $RM dist) stays quiet.
  if (strictComputedWord(first, rest)) {
    noteRemoval(result, word)
    result.operands.push({ text: `${text.trim()}: ${UNREAD_FORM}`, kind: 'unknown' })
    // WHY not coverAll: a removal mention inside the command word itself ($(echo rm) -rf foo) must still reach the net, so the NET line stays beside this one, as before the fix.
    return false
  }
  // WHY the safety net: a removal word the parser could not tie to a command word (`xyz rm -rf foo`) must never read as "not a removal"; one strict line routes it to the strict judge. Tools where rm is a subcommand or an argument are exempt.
  // WHY "followed by another token" (TRDD-VBABLM1V tier 1b): a removal word with nothing after it (`ls rm`, `cat /usr/bin/rm`) names a file and removes nothing; `ssh h rm x` has an operand and stays strict.
  if (!NOT_REMOVAL_HEADS.has(word) && tokens.some((token, at) => at < tokens.length - 1 && REMOVAL_VERBS.has(basename(token.text)))) {
    noteRemoval(result, word)
    result.operands.push({ text: `${text.trim()}: ${UNREAD_FORM}`, kind: 'unknown' })
    // WHY (C1): that one strict line describes the whole segment.
    coverAll(result, text)
  }
  return false
}

function parseInto(result: RmParse, command: string, depth: number, start: CdState): void {
  // WHY: a removal found below depth 0 sits inside a bash -c string, so the command line holds more than that one simple command.
  if (depth > 0) result.nested = true
  let cd = cloneCd(start)
  const stack: CdState[] = []
  let before: CdState | null = null
  // WHY orSeen (H7a of the tier-1 review): in `true || cd sub && rm x` the cd is skipped and the rm runs in the old folder, so a cd that follows a "||" in the same and-or list makes the folder loose (a strict caveat). The list ends at ";", a newline or "&".
  let orSeen = false
  const docs: HeredocBody[] = []
  const segments = splitSegments(command, docs)
  // WHY (C1 heredoc bodies, batch 3): a body splitSegments skipped as data is still looked at. (a) When any segment on the same line (the pipeline or list around the operator) is a shell, a remote head or a wrapper of one (ssh h <<EOF, a cat heredoc piped into a shell) the body is a script: any removal mention in it is unread. (b) Otherwise, when the delimiter is unquoted, only its $( ) and backtick bodies run, so those are scanned (and parsed, for an operand line). WHY (b'), batch 4 (with the review addendum): a body written to a file (cat > hook <<'EOF') is planted code that may run later, so it is scanned whole whatever the delimiter; the same holds for a body fed to any command that is not a data head (at now <<'EOF', the cron table editor reading a heredoc from stdin, cat <<'EOF' | tee -a to the bash startup file in the home folder). A body is data ONLY when every simple command of the whole command is text-only (allData: cat <<'EOF' alone, git commit -F - <<'EOF'); there it stays data, no NET line.
  const allData = segments.every((segment) => textOnlySegment(segment.text))
  if (depth === 0) result.steps = segments.length
  const textOnly = depth === 0 && allData
  for (const doc of docs) {
    const body = doc.lines.join("\n")
    let lineStart = doc.owner
    while (lineStart > 0 && segments[lineStart]?.sep !== "\n") lineStart--
    let lineEnd = doc.owner
    while (lineEnd + 1 < segments.length && segments[lineEnd + 1]?.sep !== "\n") lineEnd++
    // WHY (T3-3): a body fed to an interpreter (python3 <<EOF, cat <<EOF | node) runs as code, and a library removal call in it (shutil.rmtree, fs.rmSync) holds no removal word, so it is checked against CODE_REMOVAL. Only when a CODE_RUNNERS head is on the operator line: a body that a text command redirects into a file is not run here and keeps its old treatment.
    if (CODE_REMOVAL.test(body) && segments.slice(lineStart, lineEnd + 1).some((segment) => feedsCodeRunner(segment.text))) noteUnread(result, null)
    if (!textOnly || segments.slice(lineStart, lineEnd + 1).some((segment) => feedsShell(segment.text))) {
      const [first] = mentionOffsets(body)
      if (first !== undefined) noteUnread(result, mentionAt(body, first), true)
    } else if (!doc.quoted) {
      for (const sub of substitutionBodies(body, false)) {
        const [first] = mentionOffsets(sub.body)
        if (first !== undefined) noteUnread(result, mentionAt(sub.body, first), true)
        if (depth < 2) for (const command of commandsIn(body, sub)) parseInto(result, command, depth + 1, start)
      }
    }
  }
  for (const segment of segments) {
    if (depth === 0) result.step++
    for (let n = 0; n < segment.open; n++) stack.push(cloneCd(cd))
    if (segment.sep === ";" || segment.sep === "\n" || segment.sep === "&") orSeen = false
    if (segment.sep === "||") orSeen = true
    // WHY: `cd x | y` and `cd x & y` run the cd in a subshell, so it does not reach y (no caveat: the old folder is the certain one). A cd followed by ";", newline or "||" may have failed and the next command still runs.
    if (before !== null && (segment.sep === "|" || segment.sep === "&")) cd = before
    else if ((segment.sep === ";" || segment.sep === "\n" || segment.sep === "||") && cd.chain.length > 0) cd.loose = true
    // WHY (H7k of the tier-1 review): in a list where a cd and an ls joined by && are followed by a backgrounded removal after &, the cd belongs to a backgrounded list: bash does not apply it to the removal and zsh does, so the folder is loose.
    else if (segment.sep === "&" && cd.chain.length > 0) cd.loose = true
    const snapshot = cloneCd(cd)
    // WHY (T3-4): a segment whose separator is a pipe is a pipe sink, so a shell or interpreter at its head may read its script from the pipe.
    const wasCd = parseSegment(result, segment.text, depth, cd, textOnly, segment.sep === "|")
    // WHY (H7a, H7j of the tier-1 review): a cd on the right of a pipe (`x | cd d && rm y`) runs in a subshell in bash and in the shell itself in zsh, and a cd after "||" may be skipped; either way the folder is loose.
    if (wasCd && (orSeen || segment.sep === "|")) cd.loose = true
    before = wasCd ? snapshot : null
    for (let n = 0; n < segment.close; n++) {
      const saved = stack.pop()
      if (saved !== undefined) cd = saved
    }
  }
}

// The value-taking options of rsync, so an option value is never read as a source or the destination.
const RSYNC_VALUE_OPTS = new Set(['-e', '--rsh', '--exclude', '--include', '--filter', '-f', '--files-from', '--exclude-from', '--include-from', '--temp-dir', '-T', '--partial-dir', '--backup-dir', '--suffix', '--chmod', '--chown', '--log-file', '--password-file', '--rsync-path', '--port', '--timeout', '--compare-dest', '--copy-dest', '--link-dest', '-B', '--block-size', '--max-size', '--min-size', '--bwlimit'])

// The sources and the destination of a move: the last operand, or the value of mv -t / --target-directory. null when fewer than two operands (nothing moves); dest null when -t has no value.
function parseMoveArgs(word: string, rest: Token[]): { sources: Token[]; dest: Token | null } | null {
  const operands: Token[] = []
  let target: Token | null | undefined
  let options = true
  for (let n = 0; n < rest.length; n++) {
    const token = rest[n] as Token
    if (options && !token.quoted && token.text === '--') { options = false; continue }
    if (options && token.text.startsWith('-') && token.text.length > 1) {
      if (word === 'mv') {
        if (token.text === '--target-directory' || /^-[A-Za-z]*t$/.test(token.text)) { target = rest[n + 1] ?? null; n++; continue }
        if (token.text.startsWith('--target-directory=')) { target = { ...token, text: token.text.slice('--target-directory='.length) }; continue }
        if (token.text === '-S' || token.text === '--suffix') { n++; continue }
      } else if (RSYNC_VALUE_OPTS.has(token.text)) { n++; continue }
      continue
    }
    operands.push(token)
  }
  if (target !== undefined) return operands.length > 0 ? { sources: operands, dest: target } : null
  if (operands.length < 2) return null
  return { sources: operands.slice(0, -1), dest: operands[operands.length - 1] as Token }
}

function newParse(): RmParse {
  return { isRemoval: false, tool: null, recursive: false, force: false, operands: [], notes: [], remarks: [], nested: false, unread: false, covered: [], step: 0, steps: 0, unreadAt: null }
}

// The body of a $( ... ) that is plain arithmetic, $(( ... )), once commandsIn took the nested commands out. Only the plain form passes: the first "(" closes at the very end, and there is no quote, backslash, ";", backtick, inner $( or mention of a delete verb. Each of those can run something, or can hide where the arithmetic ends.
function isArithmetic(body: string): boolean {
  if (!body.startsWith("(") || !body.endsWith(")") || /["\x27`\\;]|\$\(/.test(body) || mentionOffsets(body).length > 0) return false
  let open = 0
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "(") open++
    else if (body[i] === ")" && --open === 0) return i === body.length - 1
  }
  return false
}

// The commands that a substitution body runs, for parseInto; an empty list only for arithmetic with no command in it. For $(( ... )) they are the commands nested in it: the ">" of a comparison, read as a command, is a redirect that empties a file, so a read-only command was refused as a removal (issue #1). Only a "$(" opener can be arithmetic: a backtick body in parentheses is a subshell that runs. Taken out as nested commands: a $( ) or a backtick pair with no paren, quote, backslash, ";", "|", "&", redirect, "#" or newline in it. A quoted plain variable counts as a number. The rest must then pass isArithmetic, and the whole body may name no delete verb; otherwise the body is parsed whole, because guessing where a nested command ends could skip one.
function commandsIn(text: string, sub: { start: number; body: string }): string[] {
  const { body } = sub
  if (!text.startsWith("$(", sub.start)) return [body]
  const nested: string[] = []
  const rest = body
    .replace(/\$\(([^()"\x27`\\;|&<>#\n]*)\)|`([^()"\x27`\\;|&<>#\n$]*)`/g, (_all, dollar?: string, tick?: string) => {
      nested.push(dollar ?? tick ?? "")
      return "0"
    })
    .replace(/"\$[A-Za-z_]\w*"/g, "0")
  return isArithmetic(rest) && mentionOffsets(body).length === 0 ? nested : [body]
}

export function parseRemoval(command: string): RmParse {
  const result = newParse()
  parseInto(result, command, 0, { chain: [], unknown: false, loose: false })
  return result
}

// The reason of a refused removal that no fixed rule settles; why says why nothing could judge it, and ends with "and". WHY a second text (owner, 2026-12-15: the wrong remedy is a bug too): when the parser only met a deletion word it could not place, often in the text of a note or an edit, there may be nothing to delete, and a delete script is no help. WHY it names Edit for an existing file: Write replaces the whole file. WHY the sentence about scripts: with Jev off a removal inside a script file is not seen.
export function unsettledRemovalReason(command: string, why: string): string {
  const parsed = parseRemoval(command)
  // A part the parser could not read is noted as a removal, to be safe; it may delete nothing, so it gets the second text as well.
  const formOnly = parsed.isRemoval && parsed.operands.length > 0 && parsed.operands.every((operand) => operand.text.endsWith(UNREAD_FORM))
  const found = formOnly ? "a part of it looks like a deletion in a form its parser does not read" : parsed.isRemoval ? null : parsed.unreadAt
  if (found === null) return `jev-auto-allow denied this removal: ${why} its fixed rules cannot settle it. Use the safe-delete script with literal paths for project files.`
  return `jev-auto-allow denied this command: ${found}, ${why} its fixed rules cannot tell whether that deletes something. If nothing is to be deleted, leave that text out of the command: change an existing file with the Edit tool, or write a new text file with the Write tool. Never move a command that deletes into a script. If something is to be deleted, use the safe-delete script with literal paths for project files.`
}

// WHY (C1 net, batch 3): true when the command mentions a removal word the parser did not read (see RmParse.unread). Kept next to parseRemoval so register.tsx can ask it in the branch that has no room for a radius: isRemoval || mentionsUnreadRemoval.
export function mentionsUnreadRemoval(command: string): boolean {
  return parseRemoval(command).unread
}

// --- the walk ---

type Counted = {
  files: number
  dirs: number
  links: number
  bytes: number
  names: string[]
  capped: boolean
  unreadable: boolean
  // WHY (T3-8 v2): the 5 smallest relative file paths of the files counted so far, kept sorted (see keepFilePath).
  filePaths: string[]
}

function zeroCounted(): Counted {
  return { files: 0, dirs: 0, links: 0, bytes: 0, names: [], capped: false, unreadable: false, filePaths: [] }
}

// WHY one budget object (TRDD-VBABLM1V tier 1b): a glob that matches several folders walks all of them against ONE entry budget, so a wide glob cannot read RADIUS_ENTRIES_MAX entries per folder.
type Budget = { entries: number }

// Optional metadata-only mode: the renderer keeps its original counts and text.
type EvidenceWalk = {
  beforeList: (dir: string) => Promise<boolean>
  entryAllowed: (abs: string) => boolean
  unresolved: boolean
  boundary: boolean
}

// Breadth-first and bounded. The renderer never stats; evidence rechecks each
// directory before listing. Neither mode descends into a listed symlink.
// listNames: collect the names of the first level (false when the starts are folders a glob matched, whose names were already listed by the glob).
async function walk($: EngineInterface, starts: string[], counted: Counted = zeroCounted(), budget: Budget = { entries: 0 }, listNames = true, prefixStarts = false, evidence?: EvidenceWalk): Promise<Counted> {
  // WHY rel (T3-8 v2): the path of each queued folder below the removed folder, for the file paths of the evidence line; prefixStarts: the starts are folders a glob matched, so each start name leads the paths (relative to the folder the glob names).
  const queue: Array<{ dir: string; depth: number; rel: string }> = starts.map((dir) => ({ dir, depth: 0, rel: prefixStarts ? dir.slice(dir.lastIndexOf("/") + 1) : "" }))
  while (queue.length > 0 && budget.entries < RADIUS_ENTRIES_MAX) {
    const item = queue.shift()
    if (item === undefined) break
    try {
      if (evidence && !(await evidence.beforeList(item.dir))) {
        evidence.unresolved = true
        continue
      }
      const list = await $.fs.list(item.dir)
      for (const entry of list) {
        budget.entries++
        if (budget.entries > RADIUS_ENTRIES_MAX) {
          counted.capped = true
          break
        }
        if (evidence) {
          // Reject malformed names before joining, and count a link independently of kind.
          if (!literalEntryName(entry.name)) {
            evidence.unresolved = true
            continue
          }
          const child = joinPath(item.dir, entry.name)
          const allowed = evidence.entryAllowed(child)
          if (!allowed) evidence.boundary = true
          if (entry.isLink !== false || (entry.kind !== "file" && entry.kind !== "dir")) counted.links++
          else if (entry.kind === "file") counted.files++
          else {
            counted.dirs++
            if (allowed) {
              if (item.depth + 1 <= RADIUS_DEPTH_MAX) queue.push({ dir: child, depth: item.depth + 1, rel: "" })
              else counted.capped = true
            }
          }
          continue
        }
        if (listNames && item.depth === 0 && counted.names.length < RADIUS_NAMES_MAX) counted.names.push(entry.name)
        if (entry.kind === 'file') {
          counted.files++
          keepFilePath(counted, item.rel === "" ? entry.name : `${item.rel}/${entry.name}`)
          counted.bytes += entry.size
        } else if (entry.kind === 'dir') {
          counted.dirs++
          if (!entry.isLink) {
            if (item.depth + 1 <= RADIUS_DEPTH_MAX) queue.push({ dir: joinPath(item.dir, entry.name), depth: item.depth + 1, rel: item.rel === "" ? entry.name : `${item.rel}/${entry.name}` })
            else counted.capped = true
          }
        } else {
          counted.links++
        }
      }
    } catch {
      counted.unreadable = true
    }
  }
  // WHY (B4): the loop also ends when the budget is exactly used up; a folder still queued then was never listed, so the count is a lower bound.
  if (queue.length > 0) counted.capped = true
  return counted
}

// Same counters for a glob: one folder, only the entries whose name matches. folders: the matched entries that are real folders (a link is never followed), for a recursive removal to walk.
// WHY allowDot: a shell glob does not match a name starting with "." unless the pattern itself starts with "."; "." and ".." are never matched. Listing hidden entries for `rm -f *` overstated the radius.
async function listMatching($: EngineInterface, folder: string, match: (name: string) => boolean, allowDot: boolean): Promise<{ counted: Counted; folders: string[] }> {
  const counted = zeroCounted()
  const folders: string[] = []
  let entries = 0
  try {
    const list = await $.fs.list(folder)
    for (const entry of list) {
      if (entry.name === '.' || entry.name === '..') continue
      if (entry.name.startsWith('.') && !allowDot) continue
      if (!match(entry.name)) continue
      entries++
      if (entries > RADIUS_ENTRIES_MAX) {
        counted.capped = true
        break
      }
      if (counted.names.length < RADIUS_NAMES_MAX) counted.names.push(entry.name)
      if (entry.kind === 'file') {
        counted.files++
        keepFilePath(counted, entry.name)
        counted.bytes += entry.size
      } else if (entry.kind === 'dir') {
        counted.dirs++
        if (!entry.isLink) folders.push(joinPath(folder, entry.name))
      } else {
        counted.links++
      }
    }
  } catch {
    counted.unreadable = true
  }
  return { counted, folders }
}

// --- paths (no node path module: the mod has no node types) ---

function collapseSlashes(value: string): string {
  return value.replace(/\/{2,}/g, '/')
}

function joinPath(base: string, name: string): string {
  const left = base.endsWith('/') ? base : base + '/'
  return collapseSlashes(left + name)
}

function withHome(value: string, home: string): string {
  if (home === '') return value
  const h = home.endsWith('/') ? home.slice(0, -1) : home
  if (value === h) return '~'
  if (value.startsWith(h + '/')) return '~' + value.slice(h.length)
  return value
}

export function under(value: string, base: string): boolean {
  if (base === '') return false
  const b = base.endsWith('/') && base !== '/' ? base.slice(0, -1) : base
  if (b === '/') return value.startsWith('/')
  return value === b || value.startsWith(b + '/')
}

function listable(real: string, opts: RadiusOptions): boolean {
  // WHY the private spelling: on macOS the per-user temp root (the folders folder under var) is a link to the same path under private, so a resolved temp path starts with the private spelling; without it, temp junk was reported as outside the project and the temp folders.
  const bases = [opts.root, opts.cwd, '/tmp', '/private/tmp', '/var/' + 'folders', '/private/var/' + 'folders']
  return bases.some((base) => under(real, base))
}

// The scope of a target the radius does not list, in plain words, so the judge is
// told WHAT it is looking at rather than one generic phrase for every outside path.
// WHY (owner goal 2026-12-04: give Jev the blast-radius context): a scope tag per
// target is the right fact, and rebuilding a virtual path tree to get it is not
// needed. This is a pure string test on
// the already-resolved absolute path, so it adds no I/O to a synchronous ask.
// WHY the order matters: the more specific scope wins, so an app bundle under
// /Applications reads as an application, not the whole system folder list.
function scopeOf(real: string, opts: RadiusOptions): string {
  if (real === "/") return "the whole disk"
  if (under(real, opts.root)) return "inside the project"
  if (under(real, "/Volumes")) return "a mounted volume, the whole drive"
  if (under(real, "/Applications")) return real === "/Applications" ? "the applications folder" : "an installed application bundle"
  if (under(real, "/System") || under(real, "/Library") || under(real, "/usr") || under(real, "/bin") || under(real, "/sbin") || under(real, "/opt") || under(real, "/etc") || under(real, "/private/etc") || under(real, "/var") || under(real, "/private/var")) return "a system folder"
  if (under(real, "/dev")) return "a device"
  const home = opts.home
  if (home !== "" && real === home) return "the home folder itself"
  if (home !== "" && under(real, home)) {
    const rest = real.slice(home.length)
    // WHY the cloud and sync folders are named: deleting one removes local copies of
    // files that also live in a synced account, which a plain "inside the home folder"
    // would not convey to the judge.
    if (rest.startsWith("/Library/CloudStorage") || rest.startsWith("/Library/Mobile Documents") || rest.startsWith("/Dropbox") || rest.startsWith("/Google Drive") || rest.startsWith("/OneDrive") || rest.startsWith("/Library/Mobile")) return "a cloud-synced folder that syncs to every device"
    return "another folder in the home folder"
  }
  return "outside the project"
}

// A glob is matched against the entry NAME only, so it is anchored as a whole.
// WHY a hand-written matcher (H6 and M3 of the tier-1 review): a RegExp built from the pattern backtracks without bound (nine stars took 17 s on a 60-character name) and mistranslated POSIX classes and a leading "]". This matcher is iterative and backtracks only to the last star, so it costs pattern length times name length at worst.
type GlobPart =
  | { kind: "lit"; ch: string }
  | { kind: "any" }
  | { kind: "star" }
  | { kind: "set"; negate: boolean; ranges: Array<[number, number]>; classes: string[] }
const POSIX_CLASSES = new Map<string, RegExp>([
  ["alpha", /\p{L}/u],
  ["digit", /[0-9]/],
  ["alnum", /[\p{L}0-9]/u],
  ["upper", /\p{Lu}/u],
  ["lower", /\p{Ll}/u],
  ["space", /[ \t\n\v\f\r]/],
  ["punct", /[!-/:-@[-`{-~]/],
  ["xdigit", /[0-9A-Fa-f]/],
])

function globPartMatches(part: GlobPart, ch: string): boolean {
  if (part.kind === "lit") return part.ch === ch
  if (part.kind === "any") return true
  if (part.kind !== "set") return false
  const code = ch.codePointAt(0) ?? 0
  const hit = part.ranges.some(([lo, hi]) => code >= lo && code <= hi) || part.classes.some((name) => POSIX_CLASSES.get(name)?.test(ch) === true)
  return hit !== part.negate
}

// Returns null when the pattern holds a bracket this matcher cannot translate (a reversed range, an unknown [:class:], an equivalence class or collating symbol): the caller prints "glob not understood", never a confident count. An unterminated "[" is a literal, as in the shell.
function compileGlob(pattern: string): ((name: string) => boolean) | null {
  const chars = Array.from(pattern)
  const parts: GlobPart[] = []
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? ""
    if (ch === "*") {
      if (parts[parts.length - 1]?.kind !== "star") parts.push({ kind: "star" })
      continue
    }
    if (ch === "?") {
      parts.push({ kind: "any" })
      continue
    }
    if (ch !== "[") {
      parts.push({ kind: "lit", ch })
      continue
    }
    let j = i + 1
    let negate = false
    if (chars[j] === "!" || chars[j] === "^") {
      negate = true
      j++
    }
    const ranges: Array<[number, number]> = []
    const classes: string[] = []
    let closed = false
    let first = true
    while (j < chars.length) {
      const c = chars[j] ?? ""
      // a "]" right after the opening bracket (and the optional negation) is a member, not the end
      if (c === "]" && !first) {
        closed = true
        break
      }
      first = false
      const mark = chars[j + 1]
      if (c === "[" && (mark === ":" || mark === "=" || mark === ".")) {
        let end = -1
        for (let k = j + 2; k + 1 < chars.length; k++) {
          if (chars[k] === mark && chars[k + 1] === "]") {
            end = k
            break
          }
        }
        if (end >= 0) {
          const name = chars.slice(j + 2, end).join("")
          if (mark !== ":" || !POSIX_CLASSES.has(name)) return null
          classes.push(name)
          j = end + 2
          continue
        }
      }
      const upper = chars[j + 2]
      if (mark === "-" && upper !== undefined && upper !== "]") {
        const lo = c.codePointAt(0) ?? 0
        const hi = upper.codePointAt(0) ?? 0
        if (lo > hi) return null
        ranges.push([lo, hi])
        j += 3
        continue
      }
      const code = c.codePointAt(0) ?? 0
      ranges.push([code, code])
      j++
    }
    if (!closed) {
      parts.push({ kind: "lit", ch: "[" })
      continue
    }
    parts.push({ kind: "set", negate, ranges, classes })
    i = j
  }
  return (name: string): boolean => {
    const text = Array.from(name)
    let p = 0
    let n = 0
    let starAt = -1
    let starN = 0
    while (n < text.length) {
      const part = parts[p]
      if (part !== undefined && part.kind === "star") {
        starAt = p++
        starN = n
      } else if (part !== undefined && globPartMatches(part, text[n] ?? "")) {
        p++
        n++
      } else if (starAt >= 0) {
        p = starAt + 1
        n = ++starN
      } else {
        return false
      }
    }
    while (parts[p]?.kind === "star") p++
    return p === parts.length
  }
}

// WHY one sanitizer for every printed name, path and operand: a directory entry or an operand holding a newline could forge a second "blast radius" line, a prompt-injection channel into the judge. Every control character becomes "?". WHY the wider set (C8 M5): the C1 controls U+0080-U+009F (U+0085 is a line break to some readers), the zero-width and bidi marks U+200B-U+200F, U+202A-U+202E and U+2066-U+2069, the line and paragraph separators U+2028 and U+2029, and the byte-order mark U+FEFF hide or fake a line in what the judge reads.
function sanitize(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u{200b}-\u{200f}\u{2028}\u{2029}\u{202a}-\u{202e}\u{2066}-\u{2069}\u{feff}]/gu, '?')
}

// WHY here and not in logic.ts: logic.ts imports this file, so the shared regex lives here and logic.ts re-exports it. It names files whose NAME alone marks a secret (keys, .env, credentials).
export const SECRET_PATH = /(^|\/)\.env(\.|$)|\.(pem|key|p12|pfx|kdbx)$|(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.|$)|(^|\/)\.?credentials(\.[a-z0-9]+)?$|(^|\/)\.(netrc|npmrc|pypirc)$|(^|\/)secrets?\.(json|ya?ml|toml|env)$|(^|\/)\.(aws|ssh|gnupg)\//i
// WHY the cut applies to entry names here: a name is attacker-chosen and unbounded. Paths in files: are cut from the left instead (tailName), so the file name at the end survives.
const NAME_CHARS_MAX = 60
function sanitizeName(name: string): string {
  const clean = sanitize(name)
  return clean.length > NAME_CHARS_MAX ? clean.slice(0, NAME_CHARS_MAX - 1) + '…' : clean
}

// WHY (T3-8 v2): keep only the 5 smallest relative file paths in plain string order, so memory stays bounded by 5 entries whatever the tree holds and the evidence text does not depend on directory order. Called once per counted file with its path relative to the removed folder (for a glob, relative to the folder the glob names).
const FILE_PATHS_MAX = 5
function keepFilePath(counted: Counted, rel: string): void {
  const list = counted.filePaths
  if (list.length >= FILE_PATHS_MAX && rel >= (list[list.length - 1] ?? "")) return
  let at = list.length
  while (at > 0 && rel < (list[at - 1] ?? "")) at--
  list.splice(at, 0, rel)
  if (list.length > FILE_PATHS_MAX) list.pop()
}

// WHY JSON.stringify after sanitizing (T3-8 v2): a path is built from attacker-chosen names like the names part; quoting makes a name that holds a quote, a comma and a space read as ONE entry, never as a second one.
// WHY the tail cut: the file name at the END of a path is what tells the judge what the file is (CACHEDIR.TAG, lastfailed), so a long path keeps its last NAME_CHARS_MAX characters, not its first.
// WHY the mask (review of T3-8 v2): nested paths reach the outside model, and redactInput redacts secret VALUES, not file names; a path whose name marks a secret (keys/id_ed25519, config/.env) is sent as a placeholder, so the count stays true and the name stays on the machine.
function filePathsPart(counted: Counted): string {
  return `; files: ${counted.filePaths.map((rel) => JSON.stringify(SECRET_PATH.test(rel) ? '(secret-shaped file name)' : tailName(rel))).join(", ")}`
}
function tailName(rel: string): string {
  const clean = sanitize(rel)
  return clean.length > NAME_CHARS_MAX ? '…' + clean.slice(clean.length - (NAME_CHARS_MAX - 1)) : clean
}

function formatCounted(printed: string, counted: Counted): string {
  // WHY unreadable first: zero counts from a folder that could not be listed are unknown, not empty; the word "unreadable" routes the ask to the strict judge.
  if (counted.files + counted.dirs + counted.links === 0 && !counted.capped) return counted.unreadable ? `${printed}: could not be listed (unreadable)` : `${printed}: empty or missing`
  // WHY JSON.stringify (C8 M5): a listed name is attacker-chosen text; quoting it makes a name that holds a comma, a quote or a fake "names:" part read as ONE name, never as more evidence lines or entries.
  // WHY the mask here too: a secret-shaped file directly inside the removed folder would otherwise reach the outside model by name through names:, the same leak the files: mask closes.
  let line = `${printed}: ${counted.files} files, ${counted.dirs} folders, ${counted.links} links, ${counted.bytes} bytes; names: ${counted.names.map((name) => JSON.stringify(SECRET_PATH.test(name) ? '(secret-shaped file name)' : sanitizeName(name))).join(", ")}`
  // WHY (T3-8 v2, TRDD-SICC8TLX): up to 5 nested FILE paths (relative to the removed folder), not a tally of extensions. The what-if (reports_dev/sonnet-worker/20261204_093649+0100-whatif-t38.md) showed the extension tally only swapped one denied junk row for another: a .pytest_cache folder read as "3 (none), 1 .md", i.e. as data. Paths let the judge see CACHEDIR.TAG and v/cache/lastfailed; with them every junk row was allowed and every needed row stayed denied (scores fell for d02, h4 and h5; d04 and d06 moved within the noise of 3 repeats). Only a COMPLETE walk gets it: on a capped or unreadable line the list would describe part of the files and read as the whole.
  if (!counted.capped && !counted.unreadable && counted.files > 0) line += filePathsPart(counted)
  if (counted.capped) line += ` (capped: depth ${RADIUS_DEPTH_MAX}, ${RADIUS_ENTRIES_MAX} entries - at least this many)`
  if (counted.unreadable) line += ' (some folders unreadable)'
  return line
}

// --- the radius ---

// WHY "." components are dropped: a git clean operand "." joined to a folder printed as "<folder>/.", which reads as a hidden entry; "." names the folder itself, ".." is kept because only the resolver may follow it.
function dropDots(value: string): string {
  const out = value.replace(/\/\.(?=\/|$)/g, '')
  return out === '' ? '/' : out
}

// WHY a fold: each cd argument is relative to the folder the previous one reached; "~" and "~/x" expand with the home folder, an absolute argument starts over. null means the base cannot be known (home unknown).
function cdBase(chain: string[], opts: RadiusOptions): string | null {
  let base = opts.cwd
  for (const arg of chain) {
    if (arg === '~' || arg.startsWith('~/')) {
      if (opts.home === '') return null
      base = joinPath(opts.home, arg.slice(1))
    } else if (arg.startsWith('/')) {
      base = collapseSlashes(arg)
    } else {
      base = joinPath(base, arg)
    }
  }
  return base
}

// WHY the parent listing before resolving: resolving a link follows it, so the preview would describe the link's TARGET as what the removal reaches, while rm removes only the link. The parent entry (final component not followed) tells the truth.
async function symlinkLine($: EngineInterface, abs: string, printed: string, opts: RadiusOptions): Promise<string | null> {
  if (abs.endsWith('/')) return null
  const slash = abs.lastIndexOf('/')
  const name = abs.slice(slash + 1)
  if (name === '' || name === '.' || name === '..') return null
  const parentAbs = slash <= 0 ? '/' : abs.slice(0, slash)
  let realParent: string | null = null
  try {
    realParent = await opts.resolve(parentAbs)
  } catch {
    realParent = null
  }
  // The parent is read only inside the listable folders, as everywhere else in this file.
  if (realParent === null || !listable(realParent, opts)) return null
  try {
    const entry = (await $.fs.list(realParent)).find((item) => item.name === name)
    if (entry !== undefined && entry.isLink) return `${printed}: a symbolic link (only the link is removed, not what it points to)`
  } catch {
    return null
  }
  return null
}

// WHY a mode object: what a removal does to a matched folder, and whether a missing target can be called "nothing to remove", depend on the whole command line, not on one operand. recursive: -r was given (or the tool descends anyway: find, git clean -d); alone: the removal is the only simple command of the line, so nothing earlier can create the target; suffix: the tool is rm, so a folder a glob matches without -r is reported as not removed.
type Mode = { recursive: boolean; alone: boolean; suffix: boolean; tmpOk: boolean }

// WHY (TRDD-SICC8TLX item J, owner rm rule): removing junk under the per-user temp folder is routine and must not reach the strict judge. The class line is printed only when ALL hold: (1) the mod TMPDIR is a temp folder (TMPDIR_ROOTS); (2) nothing in the command could change TMPDIR or run code that might (tmpdirTouched); (3) the operand was spelled exactly $TMPDIR/<rel> or ${TMPDIR}/<rel> (Operand.tmpdir, set by the parser from the source text); (4) rel is ONE path segment (amendment A1: an earlier segment could be a symbolic link to a folder outside temp, so $TMPDIR/build/obj stays strict) that is not `.`/`..`, not only glob characters, and, when it holds a glob, does not start with a dot or hold a bracket (a dot glob can reach `.` and `..`). The line must not match RADIUS_STRICT.
const TMPDIR_CLASS = ': inside the per-user temporary folder ($TMPDIR names a temporary folder here); its contents were not read'
const TMPDIR_ROOTS = ['/var/' + 'folders/', '/tmp/', '/private/tmp/', '/private/var/' + 'folders/']
// Words that assign, export or unset a variable or run code that may (source, eval, a nested login shell, su). Matched as whole words anywhere in the command, so a mention only makes the line stricter.
const TMPDIR_CODE_WORDS = new Set(['source', '.', 'eval', 'export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'read', 'mapfile', 'readarray', 'getopts', 'set', 'let', 'alias'])
const TMPDIR_HEADS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh', 'su', 'runuser'])

function tmpdirRoot(tmpdir: string | null): boolean {
  // WHY typeof (probe callers pass no tmpdir at all): anything that is not a non-empty string is unset.
  if (typeof tmpdir !== 'string' || tmpdir === '') return false
  // WHY (amendment A5): an unquoted $TMPDIR/x word-splits on whitespace and globs on * ? [ ], and a backslash or control character changes the words too, so such a TMPDIR is rejected.
  if (/[\s*?[\]\\\x00-\x1f\x7f]/.test(tmpdir)) return false
  // WHY (amendment A3): a . or .. segment (/tmp/../Users/u) could lead out of the temp roots; such a value is rejected, never normalised.
  return TMPDIR_ROOTS.some((root) => tmpdir.startsWith(root)) && !tmpdir.split('/').some((segment) => segment === '.' || segment === '..')
}

// WHY (amendment A5): a symbolic-link segment can lead a value that starts with a temp root out of temp (the risk A1 named for rel), so the REAL path of the mod TMPDIR must be under a temp root as well; a failed or refused resolve, or a dangling link, stays strict. The folder itself ("/private/tmp") counts: the slash is added before the prefix test.
async function tmpdirTrusted(opts: RadiusOptions): Promise<boolean> {
  if (!tmpdirRoot(opts.tmpdir) || opts.tmpdir === null) return false
  try {
    // WHY (resolveExact): the production resolve walks up to the nearest existing parent when a segment refuses stat, so /tmp/link/ with a refusing link resolved as /private/tmp/link and was trusted; the mod TMPDIR must stat as a whole, so a refusal in resolveExact is null (strict).
    // WHY (no fallback): resolve may be a parent-fallback resolver (realPathOf), which is fail-open for TMPDIR, so a missing resolveExact is strict and never falls back to opts.resolve; register.tsx passes neither resolveExact nor a TMPDIR while the class line is off (TRDD-SICC8TLX item J); a caller that turns it on must pass both.
    if (!opts.resolveExact) return false
    const real = await opts.resolveExact(opts.tmpdir)
    if (typeof real !== 'string') return false
    const withSlash = real.endsWith('/') ? real : real + '/'
    return TMPDIR_ROOTS.some((root) => withSlash.startsWith(root)) && !real.split('/').some((segment) => segment === '.' || segment === '..')
  } catch {
    return false
  }
}

function tmpdirTouched(command: string): boolean {
  // WHY (amendment A4): with IFS=/ an unquoted $TMPDIR/x splits into relative words, so rm deletes names in the project folder; any mention of IFS, and any assignment word (NAME=value, also +=) anywhere in the command, makes the command touched. Over-strict on an assignment-looking word inside a quoted string is accepted.
  if (command.includes('IFS') || /(?:^|[\s;&|(){}])[A-Za-z_][A-Za-z0-9_]*\+?=/.test(command)) return true
  // any TMPDIR left once the plain "$TMPDIR/" and "${TMPDIR}/" uses are removed is an assignment, export, unset, default or other use
  if (command.replace(/\$(?:TMPDIR|\{TMPDIR\})\//g, '').includes('TMPDIR') || command.includes('${!')) return true
  const words = command.split(/[\s;&|()<>`"'={}]+/)
  if (words.some((word) => TMPDIR_CODE_WORDS.has(word))) return true
  if (words.includes('printf') && words.includes('-v')) return true
  return words.some((word) => TMPDIR_HEADS.has(word.startsWith('/') ? word.slice(word.lastIndexOf('/') + 1) : word))
}

function tmpdirRel(text: string): boolean {
  const match = /^\$(?:TMPDIR|\{TMPDIR\})\/([\s\S]*)$/.exec(text)
  if (match === null) return false
  const rel = match[1] ?? ''
  if (rel === '' || rel === '.' || rel === '..' || rel.includes('/')) return false
  if (/[$`{}\\\x00-\x1f\x7f]/.test(rel)) return false
  if (/[*?[]/.test(rel) && (/^[*?[\]]+$/.test(rel) || rel.startsWith('.') || rel.includes('['))) return false
  return true
}

// WHY (amendment A6, widened 2026-12-04): a removal under $TMPDIR must never read as temp junk when the project or the working folder shares a path line (equal, under or above) with the mod TMPDIR or with ANY temp root (TMPDIR_ROOTS: the sandboxed shell sets its own TMPDIR). Then `rm -rf "$TMPDIR/proj"` can delete the project and `rm -rf "$TMPDIR/src"` project content, so the class line ("routine temp junk") is withheld for EVERY $TMPDIR/<rel> operand. Comparing whole folders, not the one target, closes the glob ($TMPDIR/pro*) and case or Unicode-form variant gaps (APFS is case-insensitive). Paths are folded (foldName), trailing slashes stripped, and both sides compared raw AND through their real paths (resolveExact): TMPDIR may be spelled through a link (/var -> /private/var) while root is a real path, and a cwd may be spelled through a link while TMPDIR names the real folder. A root of "/" folds to "" and holds every base, so it stays strict. Cost, accepted: a project at, under or above any temp root never gets the class line.
async function tmpdirHoldsProject(text: string, opts: RadiusOptions): Promise<boolean> {
  if (typeof opts.tmpdir !== 'string' || !/^\$(?:TMPDIR|\{TMPDIR\})\//.test(text)) return false
  const strip = (value: string): string => foldName(value.replace(/\/+$/, ''))
  const spellings = async (path: string): Promise<string[]> => {
    const out = [strip(path)]
    try {
      const real = opts.resolveExact ? await opts.resolveExact(path) : null
      if (typeof real === 'string') out.push(strip(real))
    } catch {
      // raw spelling only
    }
    return out
  }
  // WHY (A6, sandbox): the sandboxed Bash shell sets its own TMPDIR (/tmp/claude-<uid>), not the mod TMPDIR, so "$TMPDIR/<rel>" may name a folder under ANY temp root; a project under any of them withholds the class line too. Accepted gap: a root or cwd spelled through a link outside the temp roots whose real path cannot be read is compared raw only.
  const bases = [...await spellings(opts.tmpdir), ...TMPDIR_ROOTS.map(strip)]
  const onOneLine = (a: string, b: string): boolean => a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
  for (const place of [opts.root, opts.cwd]) {
    if (typeof place !== 'string' || place === '') continue
    const wheres = await spellings(place)
    if (wheres.some((where) => bases.some((base) => onOneLine(where, base)))) return true
  }
  return false
}

// WHY: the key under which two names count as the same entry on a case-insensitive, normalization-insensitive volume (see describePath, B7).
function foldName(name: string): string {
  return name.normalize('NFC').toLowerCase()
}

// WHY the temp roots (TRDD-VBABLM1V tier 1b): a recursive or glob removal that targets the shared temp folder itself reaches files of other programs and other Claude Code sessions, which the listing cannot call junk. /tmp/claude-<digits> is the per-user Claude Code folder under it.
const TEMP_ROOT = /^(\/private)?\/(tmp(\/claude-\d+)?|var\/folders\/[^/]+\/[^/]+\/T)$/
const TEMP_ROOT_NOTE = ' (the shared temp folder itself: other programs and Claude Code sessions keep files here; cannot be previewed as junk)'
export function isTempRoot(real: string): boolean {
  return TEMP_ROOT.test(collapseSlashes(real).replace(/(.)\/+$/, '$1'))
}

// WHY: "~" is the home folder itself and stays unlisted; "~/x" is an ordinary path once the home folder is known; "~user" cannot be resolved here and must not read as a small radius.
async function describeHome($: EngineInterface, operand: Operand, mode: Mode, opts: RadiusOptions): Promise<string> {
  const text = operand.text
  if (text === '~' || text === '~/' || text === '~/.') return `${text}: the home folder (not listed)`
  if (text.startsWith('~/')) {
    if (opts.home === '') return `${text}: cannot be resolved`
    const abs = joinPath(opts.home, text.slice(2))
    return describeOperand($, { text: abs, kind: /[*?[]/.test(abs) ? 'glob' : 'literal' }, mode, opts)
  }
  return `${text}: cannot be previewed, it names another user's home`
}

async function describePath($: EngineInterface, operand: Operand, abs: string, mode: Mode, opts: RadiusOptions): Promise<string> {
  const printed = withHome(abs, opts.home)
  // WHY the folder: a pattern is not a path that exists, so only the folder above it can be resolved and listed.
  if (operand.kind === 'glob') {
    const slash = abs.lastIndexOf('/')
    const folder = slash <= 0 ? (slash === 0 ? '/' : opts.cwd) : abs.slice(0, slash)
    const pattern = slash < 0 ? abs : abs.slice(slash + 1)
    // resolve is realpathOf: a broken path or a failed call both mean "unknown".
    let realFolder: string | null = null
    try {
      realFolder = await opts.resolve(folder)
    } catch {
      realFolder = null
    }
    if (realFolder === null) return `${printed}: cannot be resolved`
    if (!listable(realFolder, opts)) {
      return `${printed}: not listed (${scopeOf(realFolder, opts)})` + (mode.recursive ? ', recursive' : '')
    }
    // WHY (H6, M3 of the tier-1 review): a bracket the matcher cannot translate is never counted as "empty or missing"; it reads as not understood, which is strict.
    const matcher = compileGlob(pattern)
    if (matcher === null) return `${operand.text}: cannot be previewed (glob not understood)`
    const matched = await listMatching($, realFolder, matcher, pattern.startsWith("."))
    // WHY (B2): rm -r removes a matched folder with everything in it, so the matched folders are walked, all against one entry budget that already holds the matches themselves.
    if (mode.recursive && matched.folders.length > 0) {
      const used = matched.counted.files + matched.counted.dirs + matched.counted.links
      await walk($, matched.folders, matched.counted, { entries: used }, false, true)
    }
    let line = formatCounted(printed, matched.counted)
    // WHY (B2): without -r, rm refuses a folder, so the folders in the count are not removed. Only rm says so: find and git clean have their own rules for folders.
    if (mode.suffix && !mode.recursive && matched.folders.length > 0) line += ` (folders matched but not removed without -r: ${matched.folders.length})`
    if (isTempRoot(realFolder)) line += TEMP_ROOT_NOTE
    return line
  }
  const link = await symlinkLine($, abs, printed, opts)
  if (link !== null) return link
  // resolve is realpathOf: a broken path or a failed call both mean "unknown".
  let resolved: string | null = null
  try {
    resolved = await opts.resolve(abs)
  } catch {
    resolved = null
  }
  // WHY printed, not the operand text (C9 L1): a relative target (`~/x` named with quotes is the folder ~ below the working folder) must show the absolute path the removal reaches, or the line names a different place than it describes.
  if (resolved === null) return `${printed}: cannot be resolved`
  // WHY the trailing slash is dropped: "build/" names the folder build, whose parent entry is "build", not "".
  const real = resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved
  if (!listable(real, opts)) {
    return `${printed}: not listed (${scopeOf(real, opts)})` + (mode.recursive ? ', recursive' : '')
  }
  // WHY the parent folder: a literal target may be a file; listing the target itself fails or reads empty for a file,
  // which printed "empty or missing" for a file that exists. The parent's entry gives the kind and size with no stat.
  // The parent is read only inside the listable folders: the target may be the project folder itself, whose parent stays unread.
  const slash = real.lastIndexOf('/')
  const parent = slash <= 0 ? '/' : real.slice(0, slash)
  const name = real.slice(slash + 1)
  let entry: { kind: string; size: number; isLink: boolean } | undefined
  let parentListed = false
  let near = false
  try {
    if (listable(parent, opts)) {
      const list = await $.fs.list(parent)
      entry = list.find((item) => item.name === name)
      // WHY near (tier 1b review): macOS volumes are usually case-insensitive and may hold a name in another Unicode normal form, so a name that differs from an entry only that way may still be the target; it is never called missing.
      if (entry === undefined) {
        const key = foldName(name)
        near = list.some((item) => foldName(item.name) === key)
      }
      parentListed = true
    }
  } catch {
    entry = undefined
    parentListed = false
  }
  if (entry !== undefined && entry.kind === 'file' && !entry.isLink) return `${printed}: a file, ${entry.size} bytes`
  if (entry !== undefined && entry.kind !== 'dir') return `${printed}: a link or special file (not followed)`
  // WHY (B7): a successful listing of the parent that holds no such entry means the target is not there. Only a lone removal may say "nothing to remove": an earlier mv, cp, mkdir, tar or git checkout in the same line can create or move the target, and then the preview describes the wrong moment. A parent that could not be listed falls through to the walk, which reports it unreadable.
  if (entry === undefined && parentListed && !near && name !== '') {
    return mode.alone
      ? `${printed}: does not exist (nothing to remove)`
      : `${printed}: does not exist now (an earlier part of the command may create it: cannot be previewed)`
  }
  let line = formatCounted(printed, await walk($, [real]))
  if (mode.recursive && isTempRoot(real)) line += TEMP_ROOT_NOTE
  return line
}

async function describeOperand($: EngineInterface, operand: Operand, mode: Mode, opts: RadiusOptions): Promise<string> {
  switch (operand.kind) {
    case 'unknown':
      // WHY verbatim: the parser built the whole line (xargs, eval, an unread removal form); it is already a phrase RADIUS_STRICT matches.
      return operand.text
    case 'variable': {
      // WHY (TRDD-SICC8TLX item J, owner rm rule): a temp-folder junk removal is routine. The class line (not strict) is printed only when the parser saw the exact spelling "$TMPDIR/<rel>" (operand.tmpdir), the mod TMPDIR is a temp folder, nothing in the command could have changed TMPDIR (mode.tmpOk), and rel is one safe segment (tmpdirRel). Every other form falls through to the strict B1 line below.
      // WHY (amendment A6): when the project root or the cwd is the target or lies under it, the removal deletes the project and is not junk, so the class line is withheld and the operand falls through to the strict line below.
      if (operand.tmpdir === true && mode.tmpOk && tmpdirRel(operand.text) && !(await tmpdirHoldsProject(operand.text, opts))) return operand.text + TMPDIR_CLASS
      // WHY (B1): the shell TMPDIR can differ from the TMPDIR the mod reads (the sandbox sets its own, /tmp/claude-<uid>, while the engine reads the macOS per-user temp folder), so a $TMPDIR path is never expanded: an expansion would describe the wrong folder.
      if (/^\$(\{TMPDIR\}|TMPDIR)\//.test(operand.text)) return `${operand.text}: cannot be previewed, it is computed at run time (the shell TMPDIR can differ from the mod TMPDIR: the sandbox sets its own)`
      return `${operand.text}: cannot be previewed, it is computed at run time`
    }
    case 'home':
      return describeHome($, operand, mode, opts)
    case 'root':
      return `${operand.text}: the root folder (not listed)`
    case 'dash':
      return '-: a lone dash is a target'
    default:
      break
  }
  const absolute = operand.text.startsWith('/')
  let base = opts.cwd
  let caveat = ''
  // WHY the cd base: a relative operand after `cd sub &&` lives in sub, not in the working folder; an unknown cd target must read as unknown (strict), never as the working folder.
  if (!absolute) {
    const unknownCd = `${operand.text}: cannot be previewed, the folder after cd is not known`
    if (operand.cdUnknown === true) return unknownCd
    if (operand.cdChain !== undefined && operand.cdChain.length > 0) {
      const folded = cdBase(operand.cdChain, opts)
      if (folded === null) return unknownCd
      base = folded
      // WHY the caveat: after `cd x; rm y` (or || or a newline) a failed cd leaves the removal running in the old folder, which this preview does not describe.
      if (operand.cdLoose === true) caveat = ` (if the cd failed, it runs in ${withHome(opts.cwd, opts.home)}: cannot be previewed for that case)`
    }
  }
  const abs = dropDots(absolute ? collapseSlashes(operand.text) : joinPath(base, operand.text))
  return (await describePath($, operand, abs, mode, opts)) + caveat
}

// WHY the note (B5): a budget that drops lines must say so with a phrase RADIUS_STRICT matches, or a dropped strict line (an unreadable folder, say) would route the ask to the default judge. The note's room is reserved before lines are kept; a first line too long is cut to leave room for it.
function omittedNote(count: number): string {
  return `... ${count} more lines omitted (capped)`
}

// Keeps whole lines while they fit the budget, then the omitted note.
function fitLines(lines: string[], budget: number): string {
  if (budget <= 0) return ''
  const whole = lines.join('\n')
  if (whole.length <= budget) return whole
  for (let keep = lines.length - 1; keep >= 1; keep--) {
    const out = lines.slice(0, keep).join('\n') + '\n' + omittedNote(lines.length - keep)
    if (out.length <= budget) return out
  }
  const tail = lines.length > 1 ? '\n' + omittedNote(lines.length - 1) : ' (capped)'
  const room = budget - tail.length
  if (room <= 0) return tail.trimStart().slice(0, budget)
  return (lines[0] ?? '').slice(0, room) + tail
}

// WHY (audit 6): a plain slice(0, RADIUS_LINES_MAX) dropped the strict lines (TARGET, NET, capped, cannot be previewed) with no trace when remarks or operand lines filled the room. Over the cap, the header and the strict lines are kept first, then the other lines in order, and the note carries the (capped phrase so the ask stays on the strict judge. Exported so a test can drive the cap directly.
export function capLines(lines: string[]): string[] {
  if (lines.length <= RADIUS_LINES_MAX) return lines
  const room = RADIUS_LINES_MAX - 1
  const chosen = new Set<number>([0])
  for (let at = 1; at < lines.length && chosen.size < room; at++) if (RADIUS_STRICT.test(lines[at] ?? '')) chosen.add(at)
  for (let at = 1; at < lines.length && chosen.size < room; at++) chosen.add(at)
  const kept = lines.filter((_, at) => chosen.has(at))
  kept.push(omittedNote(lines.length - kept.length))
  return kept
}
type RemovalTarget = {
  scope: "project" | "temporary" | "boundary"
  kind: "file" | "directory" | "absent" | "link-or-special" | "unknown"
  files: number
  directories: number
  links: number
  coverage: "complete" | "capped" | "unreadable" | "unresolved" | "boundary"
}

export type RemovalEvidence = {
  operation: "remove"
  recursive: boolean
  force: boolean
  targets: RemovalTarget[]
}

type LiteralRemoval = Pick<RemovalEvidence, "recursive" | "force"> & { operands: string[] }

export function literalRemoval(command: string): LiteralRemoval | null {
  // Whitelist the source, not tokenized text: tokenization loses quoting and escapes.
  if (/[^A-Za-z0-9_./ \t-]/.test(command)) return null
  const [head, ...args] = command.trim().split(/[ \t]+/)
  if (head !== "rm") return null
  const operands: string[] = []
  let recursive = false
  let force = false
  let optionsDone = false
  for (const arg of args) {
    if (!optionsDone && arg.startsWith("-")) {
      // Require options and the optional -- before the first operand: BSD and GNU rm can disagree otherwise.
      if (operands.length > 0) return null
      if (arg === "--") optionsDone = true
      else {
        if (!/^-(?:f|r|R|rf|fr|Rf|fR)$/.test(arg)) return null
        recursive ||= /[rR]/.test(arg)
        force ||= arg.includes("f")
      }
      continue
    }
    if (arg === "" || arg.startsWith("//") || arg.endsWith("/") ||
      (!arg.startsWith("/") && hasDotComponent(arg))) return null
    operands.push(arg)
    if (operands.length > RADIUS_OPERANDS_MAX) return null
  }
  if (operands.length === 0) return null
  const parsed = parseRemoval(command)
  if (!parsed.isRemoval || parsed.tool !== "rm" || parsed.nested || parsed.unread ||
    parsed.notes.length !== 0 || parsed.remarks.length !== 0 ||
    parsed.recursive !== recursive || parsed.force !== force || parsed.operands.length !== operands.length ||
    parsed.operands.some((operand, i) => operand.text !== operands[i] ||
      (operand.kind !== "literal" && !(operand.kind === "dash" && operand.text === "-")) ||
      operand.cdChain !== undefined || operand.cdUnknown || operand.cdLoose || operand.tmpdir)) return null
  return { recursive, force, operands }
}

function hasDotComponent(abs: string): boolean {
  return abs.split("/").some((part) => part === "." || part === "..")
}

function literalEntryName(name: string): boolean {
  // WHY includes for the NUL: a NUL inside a regex class is a lint error (no-control-regex); the test is the same.
  return name !== "" && name !== "." && name !== ".." && !/[/\\]/.test(name) && !name.includes("\0")
}

function evidenceNameKey(name: string): string {
  // Conservative on filesystems that fold case or Unicode more broadly than NFC.
  return foldName(name.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").toUpperCase())
}

export function protectedRemovalPath(abs: string): boolean {
  const key = evidenceNameKey(abs)
  // Check each prefix so a protected directory name also protects its children.
  let prefix = ""
  for (const component of key.split("/")) {
    if (component === "") continue
    prefix += "/" + component
    if (component === ".git" || SECRET_PATH.test(prefix) || SECRET_PATH.test(prefix + "/")) return true
  }
  return false
}

export function nearUnder(value: string, base: string): boolean {
  return base !== "" && under(evidenceNameKey(value), evidenceNameKey(base))
}
function evidenceArea(abs: string, root: string): RemovalTarget["scope"] {
  // realPath can preserve case aliases; protect near spellings of shared roots too.
  const key = evidenceNameKey(abs)
  if (abs === "/" || hasDotComponent(abs) || protectedRemovalPath(abs) || isTempRoot(key) ||
    TMPDIR_ROOTS.includes(key + "/") || nearUnder(root, abs)) return "boundary"
  // Project scope takes precedence over a temporary root containing the checkout.
  if (root !== "" && under(abs, root)) return "project"
  // The engine can preserve case aliases in realPath. Never reclassify a
  // near spelling of a checkout inside temp as ordinary temporary data.
  if (nearUnder(abs, root)) return "boundary"
  return TMPDIR_ROOTS.some((base) => abs.startsWith(base)) ? "temporary" : "boundary"
}

function removalTarget(scope: RemovalTarget["scope"], coverage: RemovalTarget["coverage"], kind: RemovalTarget["kind"] = "unknown", files = 0, directories = 0, links = 0): RemovalTarget {
  return { scope, kind, files, directories, links, coverage }
}

// The renderer resolver can synthesize a real path from an existing ancestor.
// That cannot verify an existing parent, target, or walked directory.
async function evidenceRealPath($: EngineInterface, abs: string, opts: RadiusOptions, kind: "file" | "dir"): Promise<string | null> {
  try {
    if (opts.resolveExact) return await opts.resolveExact(abs)
    const stat = await $.fs.stat(abs, { resolve: true })
    return stat.kind === kind && stat.isLink === false ? stat.realPath ?? null : null
  } catch {
    return null
  }
}

async function collectRemovalTarget($: EngineInterface, abs: string, cwd: string, root: string, opts: RadiusOptions, recursive: boolean, budget: Budget, realCwd: () => Promise<string | null>): Promise<RemovalTarget | null> {
  const scope = evidenceArea(abs, root)
  const boundary = () => removalTarget("boundary", "boundary")
  if (scope === "boundary" || nearUnder(cwd, abs)) return boundary()
  const slash = abs.lastIndexOf("/")
  const parent = slash <= 0 ? "/" : abs.slice(0, slash)
  // A root may be listed to verify one of its children, never walked as a target.
  if (protectedRemovalPath(parent) || !(under(parent, root) || TMPDIR_ROOTS.some((base) => under(parent, base)))) return boundary()
  const parentReal = await evidenceRealPath($, parent, opts, "dir")
  if (parentReal === null) return removalTarget(scope, "unresolved")
  if (parentReal !== parent) return boundary()
  const name = abs.slice(slash + 1)
  let entry: Awaited<ReturnType<EngineInterface["fs"]["list"]>>[number] | undefined
  try {
    const entries = await $.fs.list(parent)
    if (entries.length > RADIUS_ENTRIES_MAX) return removalTarget(scope, "capped")
    const key = evidenceNameKey(name)
    for (const item of entries) {
      if (!literalEntryName(item.name)) return removalTarget(scope, "unresolved")
      if (evidenceNameKey(item.name) !== key) continue
      if (item.name !== name || entry !== undefined) return removalTarget(scope, "unresolved")
      entry = item
    }
  } catch {
    return removalTarget(scope, "unreadable")
  }
  // fs.list is hookable and does not attest completeness; omission is not absence.
  if (!entry) return removalTarget(scope, "unresolved")
  // Do not stat a listed link: resolving it would follow the final component.
  if (entry.isLink !== false || (entry.kind !== "dir" && entry.kind !== "file")) {
    return removalTarget(scope, "unresolved", "link-or-special", 0, 0, 1)
  }
  const real = await evidenceRealPath($, abs, opts, entry.kind)
  if (real === null) return removalTarget(scope, "unresolved")
  if (real !== abs) return boundary()
  if (entry.kind === "file") return removalTarget(scope, "complete", "file", 1)
  if (!recursive) return removalTarget(scope, "unresolved", "directory", 0, 1)
  const current = await realCwd()
  if (current === null) return removalTarget(scope, "unresolved", "directory", 0, 1)
  if (nearUnder(current, abs)) return boundary()
  const evidence: EvidenceWalk = {
    beforeList: async (dir) => {
      const realDir = await evidenceRealPath($, dir, opts, "dir")
      if (realDir !== null && realDir !== dir) evidence.boundary = true
      return realDir === dir
    },
    entryAllowed: (child) => evidenceArea(child, root) === scope,
    unresolved: false,
    boundary: false,
  }
  const counted = await walk($, [abs], zeroCounted(), budget, false, false, evidence)
  const directories = counted.dirs + 1 // Include the operand itself, even when empty.
  if (![counted.files, directories, counted.links].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    counted.files + directories + counted.links > RADIUS_ENTRIES_MAX + 1) return null
  const coverage = evidence.boundary ? "boundary" : evidence.unresolved ? "unresolved" :
    // The walk observes at most what each listing exposed, even when uncapped.
    counted.unreadable ? "unreadable" : counted.capped ? "capped" : "unresolved"
  return removalTarget(evidence.boundary ? "boundary" : scope, coverage, "directory", counted.files, directories, counted.links)
}

// Only an exactly verified regular file can have complete coverage with this
// engine API. Directory counts are partial and omitted names are unresolved.
// This is metadata at decision time only; the observations
// do not authorize a removal or guarantee what the shell will later see.
export async function removalEvidence($: EngineInterface, command: string, opts: RadiusOptions): Promise<RemovalEvidence | null> {
  const parsed = literalRemoval(command)
  if (parsed === null) return null
  const normalizeBase = (base: string): string => base.startsWith("/") && !base.startsWith("//") &&
    !hasDotComponent(base) ? collapseSlashes(base).replace(/(.)\/+$/, "$1") : ""
  const cwd = normalizeBase(opts.cwd)
  const root = normalizeBase(opts.root)
  const budget: Budget = { entries: 0 }
  let cwdReal: Promise<string | null> | undefined
  const realCwd = () => cwdReal ??= cwd !== "" && !protectedRemovalPath(cwd) &&
    (under(cwd, root) || TMPDIR_ROOTS.some((base) => under(cwd, base))) ? evidenceRealPath($, cwd, opts, "dir") : Promise.resolve(null)
  const targets: RemovalTarget[] = []
  for (const operand of parsed.operands) {
    const target = operand.startsWith("/")
      ? await collectRemovalTarget($, collapseSlashes(operand), cwd, root, opts, parsed.recursive, budget, realCwd)
      : cwd === "" ? removalTarget("boundary", "unresolved")
        : await collectRemovalTarget($, joinPath(cwd, operand), cwd, root, opts, parsed.recursive, budget, realCwd)
    if (target === null) return null
    targets.push(target)
  }
  return { operation: "remove", recursive: parsed.recursive, force: parsed.force, targets }
}
// Describes what a removal would reach. It never decides allow/deny: the
// classifier does that, this only adds bounded, factual evidence.
export async function blastRadius($: EngineInterface, command: string, opts: RadiusOptions): Promise<string> {
  const parsed = parseRemoval(command)
  // WHY (C1): a command that only MENTIONS a removal it did not read (echo $(rm -rf foo) is a removal; echo rm is not) still gets a strict radius, so this return comes after the net, not before it.
  if (!parsed.isRemoval && !parsed.unread) return ''
  // WHY alone (B7): "does not exist (nothing to remove)" is only true when no other part of the line can run first and create or move the target: one simple command, no subshell, no bash -c, no substitution or process substitution.
  const segments = splitSegments(command)
  const only = segments[0]
  // WHY the redirect test (review): `rm x > x` creates x before rm runs. Harmless redirects (2>&1, >/dev/null) are removed first so a common `rm f 2>/dev/null` can still be a lone removal.
  // WHY (?<![0-9]) (audit 7): without it each start position inside a digit run re-scanned the run (quadratic: 12000 digits cost about 135 ms); the guard lets only the first digit of a run start a match, with the same matches on ordinary input.
  const redirects = command.replace(/(?<![0-9])[0-9]*>>?&[0-9-]+/g, '').replace(/(?<![0-9])&?[0-9]*>>?\s*\/dev\/null/g, '')
  const alone = !parsed.nested && segments.length === 1 && only !== undefined && only.open === 0 && only.close === 0 && !/`|\$\(|[<>]\(/.test(command) && !redirects.includes('>')
  const mode: Mode = { recursive: parsed.recursive, alone, suffix: parsed.tool === 'rm', tmpOk: !tmpdirTouched(command) && (await tmpdirTrusted(opts)) }
  const lines: string[] = ['blast radius (what the removal reaches, at decision time):']
  const shown = parsed.operands.slice(0, RADIUS_OPERANDS_MAX)
  for (const operand of shown) lines.push(await describeOperand($, operand, mode, opts))
  // WHY dedupe (audit 6): git rm pushes one identical remark per command, so 17 of them pushed the strict lines past RADIUS_LINES_MAX.
  lines.push(...new Set(parsed.remarks))
  // WHY (C1, H1 and M4): a removal with no operand line must never print a header-only radius.
  if (parsed.isRemoval && parsed.operands.length === 0) lines.push(TARGET_LINE)
  if (parsed.unread) lines.push(NET_LINE)
  // WHY the capped phrase (tier 1b review): operands past RADIUS_OPERANDS_MAX are never described, so the line must route the ask to the strict judge like any other part the evidence does not show.
  if (parsed.operands.length > RADIUS_OPERANDS_MAX) lines.push(`... and ${parsed.operands.length - RADIUS_OPERANDS_MAX} more operands (capped: not previewed)`)
  // WHY sanitize every line: the operand text and printed paths come from the command, names from the disk; none may carry a newline or control character into the judge's prompt.
  return fitLines(capLines(lines).map(sanitize), opts.budget)
}


// ===== removal policy (TRDD-SICC8TLX, USER directives 1-4 of 2026-12-06; spec sections C-G) =====
// Pure helpers only: register.tsx does every lookup (real paths, git, the janitor install) and hands plain values in.

// Lexical fold of . and .. on an absolute path. WHY: register.tsx resolves real paths by walking up to the nearest existing folder and joining the missing rest back on; a missing folder cannot be a link, so folding the rest by text is exact there.
export function lexicalPath(abs: string): string {
  const out: string[] = []
  for (const part of abs.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") out.pop()
    else out.push(part)
  }
  return "/" + out.join("/")
}

// C: a real path strictly under /tmp, /private/tmp or the T folder two levels below the macOS per-user temp root (the folders folder under var). Never a temp root itself (isTempRoot also names /tmp/claude-<n>, the shared Claude Code folder). WHY no $TMPDIR: the mod TMPDIR is not the Bash shell one (TRDD-SICC8TLX item J). The caller adds the project and worktree containment test.
const POLICY_TEMP_BASE = /^(?:\/private)?\/(?:tmp|var\/folders\/[^/]+\/[^/]+\/T)\/[^/]/
export function policyTempPath(real: string): boolean {
  const clean = collapseSlashes(real).replace(/(.)\/+$/, "$1")
  return POLICY_TEMP_BASE.test(clean) && !isTempRoot(clean) && !hasDotComponent(clean)
}

// D: caches outside the project. The home folders are matched strictly below the cache folder (the folder itself stays); the segments are matched EXACTLY, never as a substring, so ~/.claude/plugins/cache does not qualify.
export const CACHE_HOME_DIRS: readonly string[] = ["Library/Caches", ".cache", ".npm", ".bun/install/cache", ".cargo/registry", ".gradle/caches", "Library/Developer/Xcode/DerivedData"]
export const CACHE_SEGMENTS: readonly string[] = ["node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox"]
export function policyCachePath(real: string, home: string): boolean {
  const clean = collapseSlashes(real)
  if (!clean.startsWith("/") || hasDotComponent(clean)) return false
  if (home.startsWith("/") && home !== "/" && !hasDotComponent(home)) {
    const h = collapseSlashes(home).replace(/\/+$/, "")
    if (CACHE_HOME_DIRS.some((dir) => clean.startsWith(`${h}/${dir}/`))) return true
  }
  return clean.split("/").some((part) => CACHE_SEGMENTS.includes(part))
}

// E: regenerable items inside the project or a worktree. rel is the path relative to the root that holds it. The caller also requires the item to be untracked (git ls-files prints nothing). WHY reports_dev and the other *_dev folders are absent: they hold the owner work that is not in git, which is exactly what must never be removed unrecoverably.
export const REGENERABLE_SEGMENTS: readonly string[] = [...CACHE_SEGMENTS, ".venv", "dist", "build", "target", ".next", ".turbo", "coverage", "htmlcov", ".uv-cache"]
const REGENERABLE_PAIRS: ReadonlyArray<readonly [string, string]> = [[".janitor", "state"], [".janitor", "logs"]]
const REGENERABLE_FILE = /^(?:\.coverage|.+\.(?:pyc|o|class))$/
export function policyRegenerableRel(rel: string): boolean {
  const parts = rel.split("/").filter((part) => part !== "")
  if (parts.length === 0 || parts.some((part) => part === "." || part === "..")) return false
  // WHY fewer names inside a *_dev folder: it holds the owner's work that is not in git, and a folder called build or coverage there can be a report. Only caches that no person writes into count.
  if (parts.some((part) => part.endsWith("_dev"))) return parts.some((part) => CACHE_SEGMENTS.includes(part))
  if (parts.some((part) => REGENERABLE_SEGMENTS.includes(part))) return true
  for (let i = 0; i + 1 < parts.length; i++) {
    if (REGENERABLE_PAIRS.some(([a, b]) => parts[i] === a && parts[i + 1] === b)) return true
  }
  return REGENERABLE_FILE.test(parts[parts.length - 1] ?? "")
}

// F: semantic versions X.Y.Z, compared by number. WHY never a text sort: "3.9.9" sorts after "3.11.1" as text.
const SEMVER = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/
export function compareSemver(a: string, b: string): number {
  const pa = SEMVER.exec(a)
  const pb = SEMVER.exec(b)
  if (pa === null || pb === null) return 0
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i])
    if (d !== 0) return d < 0 ? -1 : 1
  }
  return 0
}
export function newestSemver(names: readonly string[]): string | null {
  let best: string | null = null
  for (const name of names) if (SEMVER.test(name) && (best === null || compareSemver(name, best) > 0)) best = name
  return best
}

// The one marketplace tree whose safe_delete.py is recognised. Any other path (another marketplace, a copy, a lookalike) is an ordinary command.
export const JANITOR_TREE = ".claude/plugins/cache/ai-maestro-plugins/ai-maestro-janitor"
export function janitorTree(home: string): string | null {
  if (!home.startsWith("/") || home === "/" || hasDotComponent(home)) return null
  return `${collapseSlashes(home).replace(/\/+$/, "")}/${JANITOR_TREE}`
}
export function safeDeleteScriptPath(tree: string, version: string): string {
  return `${tree}/${version}/scripts/safe_delete.py`
}

// Everything the janitor plugin runs. Owner orders 2026-12-19: an explicit bypass for the janitor dispatcher (a false positive that must never be blocked), then "just ignore everything that is done by the janitor plugin, no exceptions" because its commands and skills change at every release. WHY by path, not by a list of commands: the janitor tree and data folder of this home are the only place its scripts live. ONE simple command is recognised: optionally `uv run [--script] [--quiet]`, then a script of the data folder or of a semver folder of the cache tree, then any plain arguments. A chain, a pipe, a redirect, a substitution or a lookalike folder is an ordinary command. register.tsx also checks that the script is a regular file, not a link, whose real path stays in its folder. The one carve-out: the recognised safe-delete call keeps its removal policy, because its operands are what it deletes.
export const JANITOR_DATA = ".claude/plugins/data/ai-maestro-janitor-ai-maestro-plugins"
export function janitorDataTree(home: string): string | null {
  if (!home.startsWith("/") || home === "/" || hasDotComponent(home)) return null
  return `${collapseSlashes(home).replace(/\/+$/, "")}/${JANITOR_DATA}`
}
export function parseJanitorCall(rawCommand: string, home: string): string | null {
  const data = janitorDataTree(home)
  const cache = janitorTree(home)
  // WHY one trailing exit echo (issue 51, owner 2026-12-19 "ignore everything the janitor does"): janitor agents end a call with `; echo "label exit=$?"`. The echo prints a fixed label and the status of the call before it and runs nothing, so the call is judged without it. Only a double-quoted plain label ending in the status variable counts; any other chain, pipe, redirect or substitution stays an ordinary command.
  const command = rawCommand.replace(/;[ \t]*echo[ \t]+"[A-Za-z0-9 _.:=-]{1,60}\$\?"[ \t]*$/, "")
  const words = plainWords(command)
  if (data === null || cache === null || words === null) return null
  const i = scriptIndex(words)
  if (i === null) return null
  const script = words[i]
  if (script === undefined || hasDotComponent(script) || words.slice(i + 1).some((word) => hasDotComponent(word))) return null
  // Safe-delete keeps its removal policy: its operands are what it deletes (3c), so this rule answers only for a call that moves nothing. WHY by its name and not by parseSafeDelete: a call that parseSafeDelete could not read was allowed here with no path checked (issue 115).
  if (script.endsWith("/safe_delete.py") && safeDeleteArguments(words.slice(i + 1))?.moves !== false) return null
  if (script.startsWith(data + "/")) return script
  // A script of the cache tree must sit in a semver folder: a lookalike folder is an ordinary command.
  if (script.startsWith(cache + "/") && SEMVER.test(script.slice(cache.length + 1).split("/")[0] ?? "")) return script
  return null
}

// Where the script stands in a janitor call: first, behind `uv run [--script] [--quiet]`, or behind `python3 [-I]` (issue 12). WHY one function for parseJanitorCall and parseSafeDelete: a form that only the first one knew would let a safe-delete call past the deletion policy. WHY no uv run behind python3: python3 uv runs a file named uv in the working folder.
function scriptIndex(words: readonly string[]): number | null {
  if (words[0] === "python3") return words[1] === "-I" ? 2 : 1
  return afterUvRun(words)
}

// Skips an optional `uv run [--script] [--quiet]` prefix (each flag at most once). Returns the index of the first word after it, or null when the prefix is malformed.
function afterUvRun(words: readonly string[]): number | null {
  if (words[0] !== "uv") return 0
  if (words[1] !== "run") return null
  let i = 2
  const seen = new Set<string>()
  for (let w = words[i]; w === "--script" || w === "--quiet"; w = words[i]) {
    if (seen.has(w)) return null
    seen.add(w)
    i++
  }
  return i
}

// The release command (issue 17; owner order 2026-12-17: a push or PR is fine once the publish.py gates pass, and the gates run inside the script this recognises). WHY exact: ONE simple command, the project's own `<root>/scripts/dev/moddev.py release`, optionally behind `uv run [--script] [--quiet]`, with only `--publish`, `--bump patch|minor|major` and `--clone <folder under <root>/reports_dev/>`. Any other word, a chain, a pipe, a redirect, a substitution or a dot segment makes it an ordinary command. register.tsx also requires that the script is a regular file inside the project, tracked and unchanged since HEAD, because the allow names a file an agent can edit.
export function parseReleaseCall(command: string, root: string): string | null {
  if (!root.startsWith("/") || root === "/" || hasDotComponent(root)) return null
  const base = collapseSlashes(root).replace(/\/+$/, "")
  const words = plainWords(command)
  if (words === null) return null
  const i = afterUvRun(words)
  if (i === null) return null
  const script = `${base}/scripts/dev/moddev.py`
  if (words[i] !== script || words[i + 1] !== "release") return null
  const flags = words.slice(i + 2)
  for (let k = 0; k < flags.length; k++) {
    const flag = flags[k]
    if (flag === "--publish") continue
    if (flag === "--bump") {
      const kind = flags[++k]
      if (kind !== "patch" && kind !== "minor" && kind !== "major") return null
      continue
    }
    if (flag === "--clone") {
      const folder = flags[++k]
      if (folder === undefined || !folder.startsWith(`${base}/reports_dev/`) || hasDotComponent(folder)) return null
      continue
    }
    return null
  }
  return script
}

// A plain read-only command (issues 24, 25, 30, 31; owner 2026-12-20: refused reads are false positives, "i hope you fixed jev because it is unbearable that it blocks so many false positives"). WHY a fixed list and no Jev: these heads only print what they open, and register.tsx puts the call behind the floors, the gap floor and the secret-path check (unjudgedRisk), which a key or credential path still trips and then goes to Jev as before. WHY exact: ONE simple command (plainWords: no chain, pipe, redirect, substitution, glob or variable) whose head is on READ_ONLY_HEADS, or git with --no-pager and, when it names a folder, -C <dir> inside the project, and a safe subcommand. NOT recognised: find, sed, awk, sort, tee, xargs, rg (it has --pre), `prog --version` for a program not on VERSION_TOOLS (it would run any script by that name), tail -f or --follow (never ends), --output (git writes the file), --ext-diff and --textconv (they run a configured program), any word under /proc, /dev or /sys (they expose the environment of running programs), git outside the project (its config can run a program), and a recursive ls or grep outside the project and /tmp. LIMIT: inside the project a git config an agent wrote earlier could still run a program on git diff (writes into .git are a protected path already), and a recursive listing or search inside the project can reach a file of stored secrets; the printed output is cleaned afterwards by the PostToolUse hook of register.tsx, which is no guarantee.
const READ_ONLY_HEADS = new Set(["echo", "ls", "cat", "head", "tail", "wc", "cmp", "grep", "stat", "pwd"])
// WHY (TRDD-TT0B4V0D): the subcommands of tldr that print what they read. By the help of tldr 0.4.1 their only option that writes a file is -O, --output (of definition), which is refused below. body and logs open one file like cat; the others can walk a folder, so they keep the limit of a recursive read.
const READ_ONLY_TLDR = new Set(["body", "logs", "tree", "structure", "search", "references", "definition", "impact", "slice", "extract", "imports", "importers", "context", "calls"])
const READ_ONLY_GIT = new Set(["diff", "log", "show", "status", "blame", "ls-files", "rev-parse", "rev-list", "for-each-ref", "merge-base", "describe", "cat-file"])
// The programs whose bare name with --version alone is a plain read (TRDD-TT0B4V0D, issue 26). WHY only these: the fixed rules already run them by their bare name for other calls, so --version opens nothing new. Any other name can be a script an agent put in a folder of PATH. LIMIT of every rule that names a program: which file the name runs is not checked; a write into a bin folder is judged when it is made.
const VERSION_TOOLS = new Set(["git", "tldr", "fastedit", "trddgrep"])
export function parseReadOnlyCall(command: string, root: string, cwd: string, home: string): boolean {
  // WHY an empty word for grep (issue 26): grep -ac '' FILE counts the lines of a file. Only here: the other readers of plainWords guard removals.
  const words = plainWords(command, /^grep[ \t]/.test(command))
  if (words === null || words.length === 0) return false
  const head = words[0] as string
  // WHY also after an =: tldr context main --project=.. names the folder above too.
  const dotdot = (text: string) => /(^|[/=])\.\.(\/|$)/.test(text)
  const inside = (path: string, base: string) => path === base || path.startsWith(`${base}/`)
  // WHY rootOk: a project folder that is the home folder or holds it would put .ssh, .aws and token files inside every folder the rule allows (review 2026-12-20).
  const rootOk = root.startsWith("/") && root !== "/" && !dotdot(root) && !(home !== "" && inside(home, root))
  const cwdOk = rootOk && inside(cwd, root)
  if (words.length === 2 && words[1] === "--version" && VERSION_TOOLS.has(head)) return true
  // command -v only looks names up; without -v, or with -p, it runs them (issue 26).
  if (head === "command") return words.length > 2 && words[1] === "-v" && words.slice(2).every((name) => /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(name))
  let i = 1
  if (head === "git") {
    if (words[i] === "--no-pager") i++
    // WHY only inside the project (review 2026-12-20, blocker): git reads the config of the repository it runs in, and a repository an agent downloaded or extracted can carry core.fsmonitor or diff.external, which run a program. The project folder is the owner's own; any other folder, such as a clone under /tmp, goes to Jev.
    if (words[i] === "-C") {
      const dir = words[i + 1]
      if (dir === undefined || !rootOk || !dir.startsWith("/") || dotdot(dir) || !inside(dir, root)) return false
      i += 2
    } else if (!cwdOk) return false
    const sub = words[i]
    if (sub === undefined || !READ_ONLY_GIT.has(sub)) return false
    i++
  } else if (head === "tldr") {
    if (!READ_ONLY_TLDR.has(words[1] ?? "") || words.some((word) => /^-[A-Za-z]*O/.test(word))) return false
  } else if (head === "fastedit") {
    if (words[1] !== "read" && words[1] !== "diff") return false
  } else if (!READ_ONLY_HEADS.has(head)) return false
  for (const word of words) {
    if (/^\/(?:proc|dev|sys)(?:\/|$)/.test(word) || word.startsWith("--output")) return false
  }
  for (const word of words.slice(i)) {
    if (head === "git" && (word === "--ext-diff" || word === "--textconv")) return false
    if (head === "tail" && (word.startsWith("--follow") || /^-[A-Za-z0-9]*[fF][A-Za-z0-9]*$/.test(word))) return false
  }
  // WHY a recursive read stays inside the project or /tmp (review 2026-12-20): the secret-path check looks at the operands as written, so grep -r or ls -R of a parent folder such as the home folder would reach .ssh, .aws and token files inside it. With no absolute operand the folder is the cwd, which must then be inside the project or /tmp. ls -r (reverse) counts as recursive too: it is only more cautious.
  // WHY any r among the first letters and digits, and shortened long options: grep -rm1, grep -re. , ls -1R and grep --recurs read a whole folder too (found 2026-12-20; the former pattern took only letters up to the end of the word).
  const recursive = (head === "tldr" && words[1] !== "body" && words[1] !== "logs") || (head === "ls" || head === "grep") && words.slice(1).some(word => /^-[A-Za-z0-9]*[rR]|^--(?:rec|deref|dir)/.test(word) || word === "recurse")
  if (recursive) {
    const scratch = ["/tmp", "/private/tmp"]
    const place = (path: string) => (rootOk && inside(path, root)) || scratch.some(base => inside(path, base))
    if (words.some(dotdot)) return false
    // WHY no path glued to a short option: tldr context main -p/elsewhere and -p.. name a folder that the checks below do not see.
    if (words.some(word => /^-[^-].*(?:\/|\.\.)/.test(word))) return false
    const absolute = words.slice(1).map(word => word.replace(/^--[a-z-]+=/, "")).filter(word => word.startsWith("/"))
    if (absolute.some(path => !place(path))) return false
    // The cwd is walked too, unless every folder is given absolute: grep -r word . /tmp/x walks both. The first word of grep is its pattern, unless an option gives the pattern or -- ends the options. tldr always needs the cwd here, since its subcommand counts as a relative word.
    const operands = words.slice(1).filter(word => !word.startsWith("-"))
    const patternFirst = head === "grep" && !words.some(word => word === "--" || /^-[A-Za-z]*[ef]|^--(?:reg|file)/.test(word))
    const folders = patternFirst ? operands.slice(1) : operands
    if ((folders.length === 0 || folders.some(folder => !folder.startsWith("/"))) && !place(cwd)) return false
  }
  return true
}

// One plain command that makes or copies something in the temp folder (TRDD-H5R2CF62). Here only the words are read: register.tsx (tempWriteIsHarmless) checks on disk that every path it writes is new and really under /tmp. WHY so few forms: absolute paths only, two operands for cp, and no option that overwrites (-f), links (-l, -s) or names the target elsewhere (-t). NOT recognised: mv, because it takes the source away from a session or tool that uses it, and patch -o (issue 62), because a patch file can name further files to write.
export type TempWrite = { head: "mkdir" | "touch"; paths: string[] } | { head: "cp"; source: string; target: string; recursive: boolean }
export function parseTempWrite(command: string): TempWrite | null {
  const words = plainWords(command)
  if (words === null) return null
  const [head, ...rest] = words
  const flags = rest.filter((word) => word.startsWith("-"))
  const paths = rest.filter((word) => !word.startsWith("-"))
  if (paths.length === 0 || paths.some((path) => !path.startsWith("/") || hasDotComponent(path))) return null
  if (head === "mkdir" && flags.every((flag) => flag === "-p")) return { head, paths }
  if (head === "touch" && flags.length === 0) return { head, paths }
  const [source, target] = paths
  // WHY no slash at the end of the source: the macOS cp then copies what is inside the folder and not the folder, so the names it writes are not known here.
  if (paths.length !== 2 || source === undefined || target === undefined || source.endsWith("/")) return null
  if (head === "cp" && flags.every((flag) => /^-[aprR]+$/.test(flag))) return { head, source, target, recursive: flags.some((flag) => /[arR]/.test(flag)) }
  return null
}
// Variables a command may set for its own steps: names the shells give no meaning. WHY a short list: in zsh path is tied to PATH (as are fpath, cdpath and module_path), so path=/tmp/x chooses which program ls runs; IFS splits words, and RANDOM or SECONDS never hold what was put in.
const STEP_VARIABLE = /^(?:[A-Za-z]|[A-Z][A-Z0-9]|FILE|DIR|ROOT|REPO|OUT|BODY)$/
const VARIABLE_SET = /([A-Za-z_][A-Za-z0-9_]*)=/y
const VARIABLE_USE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*)|\?)/y
// A redirect that stores nothing.
const QUIET_REDIRECT = /(?:2>&1|[12]?>[ \t]*\/dev\/null)(?=[ \t\n;|&]|$)/y

// The number of lines of one file, as the whole-file read of the owner rules writes it: "$(grep -ac '' FILE)", FILE plain, quoted or a variable. Nothing else in the substitution.
const LINE_COUNT = /"\$\(grep -ac (?:\x27\x27|"") (?:"\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))"|\x27([^\x27\n]+)\x27|"([^"$`\\!\n]+)"|([A-Za-z0-9_./@%+,:=-]+))\)"(?=[ \t\n;|&]|$)/y

// The steps of a command as lists of words (TRDD-LHX2GO6B, TRDD-TT0B4V0D): split at ; && || | and line breaks outside quotes, quotes and escapes read as the shell reads them, variables the command itself set to plain text filled in, QUIET_REDIRECT left out, a ~/ at the start of a word filled in when home is given, LINE_COUNT read as a number. null for everything else: another substitution, another redirect, a heredoc, a glob, another ~, a &, a group, an unknown variable, a comment. WHY its own reader: plainWords guards removals, where a name with a line break or a second step must never pass.
export function shellSteps(command: string, home = ""): string[][] | null {
  const text = command.replace(/^[ \t\n]+|[ \t\n]+$/g, "")
  if (text.includes("\0")) return null
  const steps: string[][] = []
  const variables = new Map<string, string>()
  const counts: string[][] = []
  let words: string[] = []
  let word: string | null = null
  let setting: string | null = null
  let hasStatus = false
  let i = 0
  const endStep = (separator: string): boolean => {
    const done = word === null ? words : [...words, word]
    const [name, showsStatus] = [setting, hasStatus]
    words = []
    word = null
    setting = null
    hasStatus = false
    // WHY first and before no pipe: after another step a variable or a cd may not take effect (false && F=x), and next to a pipe it can run in a shell of its own. Later steps would then mean something else than what was checked.
    const first = steps.length === 0 && !separator.startsWith("|")
    if (name !== null) {
      if (!first || done.length !== 1) return false
      variables.set(name, done[0] as string)
    } else if (done.length > 0) {
      if ((done[0] === "cd" && !first) || (showsStatus && done[0] !== "echo")) return false
      steps.push(done, ...counts.splice(0))
    }
    return true
  }
  const valueAt = (): string | null => {
    VARIABLE_USE.lastIndex = i
    const found = VARIABLE_USE.exec(text)
    if (found === null) return null
    i = VARIABLE_USE.lastIndex
    const name = found[1] ?? found[2]
    if (name === undefined) {
      // The exit status, a number: only echo may show it.
      hasStatus = true
      return "0"
    }
    // WHY: zsh reads $F:h as the folder of the value and $F[1] as its first character.
    return text[i] === ":" || text[i] === "[" ? null : (variables.get(name) ?? null)
  }
  while (i < text.length) {
    const c = text[i] as string
    const next = text[i + 1]
    const separator = c === ";" || c === "\n" ? c : (c === "&" || c === "|") && next === c ? c + c : c === "|" ? c : null
    if (separator !== null) {
      if (!endStep(separator)) return null
      i += separator.length
      continue
    }
    if (c === " " || c === "\t") {
      if (word !== null) words.push(word)
      word = null
      i++
      continue
    }
    if (word === null) {
      // WHY only the user's own ~/ at the start of a word: ~name is another home folder. It is filled in here, so every later check sees the full path (issue 60).
      if (c === "~" && next === "/" && PLAIN_WORD.test(home) && home.startsWith("/")) {
        word = home
        i++
        continue
      }
      // WHY only as the value of tldr --to: there the number can do no more than end a read, while in a path or a program name it could mean anything (issue 74).
      if (c === "\"" && words[0] === "tldr" && words.at(-1) === "--to") {
        LINE_COUNT.lastIndex = i
        const count = LINE_COUNT.exec(text)
        if (count !== null) {
          const counted = count[3] ?? count[4] ?? count[5] ?? variables.get(count[1] ?? count[2] ?? "")
          if (counted === undefined || counted === "" || counted.startsWith("-")) return null
          // The file grep reads gets the checks of a step of its own. WHY a dot for the empty pattern: plainWords takes no empty word, and grep reads the same file.
          counts.push(["grep", "-ac", ".", counted])
          word = "1"
          i = LINE_COUNT.lastIndex
          continue
        }
      }
      QUIET_REDIRECT.lastIndex = i
      if (QUIET_REDIRECT.test(text)) {
        i = QUIET_REDIRECT.lastIndex
        continue
      }
      VARIABLE_SET.lastIndex = i
      const set = words.length === 0 && setting === null ? VARIABLE_SET.exec(text) : null
      // WHY no = at the start of a word or a value: zsh reads =ls as the path of the program ls.
      if (c === "=" || (set !== null && (!STEP_VARIABLE.test(set[1] as string) || text[VARIABLE_SET.lastIndex] === "="))) return null
      if (set !== null) {
        setting = set[1] as string
        word = ""
        i = VARIABLE_SET.lastIndex
        continue
      }
    }
    if (c === "\\") {
      if (next !== "\n" && next !== "\x27" && next !== "\"") return null
      if (next !== "\n") word = (word ?? "") + next
      i += 2
    } else if (c === "\x27") {
      const end = text.indexOf("\x27", i + 1)
      if (end < 0) return null
      word = (word ?? "") + text.slice(i + 1, end)
      i = end + 1
    } else if (c === "\"") {
      word ??= ""
      i++
      while (text[i] !== "\"") {
        const d = text[i]
        if (d === undefined || d === "`" || d === "!") return null
        if (d === "$") {
          const value = valueAt()
          if (value === null) return null
          word += value
        } else if (d === "\\") {
          const escaped = text[i + 1]
          if (escaped === undefined || escaped === "\n") return null
          word += "\"\\$`".includes(escaped) ? escaped : "\\" + escaped
          i += 2
        } else {
          word += d
          i++
        }
      }
      i++
    } else if (c === "$") {
      const value = valueAt()
      // Outside quotes a value with a space or a pattern in it would not stay one word in every shell.
      if (value === null || !PLAIN_WORD.test(value)) return null
      word = (word ?? "") + value
    } else if (PLAIN_CHAR.test(c)) {
      word = (word ?? "") + c
      i++
    } else return null
  }
  return endStep("") ? steps : null
}

// One plain fastedit call that changes or creates one file (TRDD-LHX2GO6B, issue 66). Here only the words are read: register.tsx (fasteditWriteIsOrdinary) checks the file. WHY only these options: the others name a model server (--api-base) or a file to read (--content-file), and argparse takes a shortened option name too, so an unknown word starting with - is never let through. textFile: a one-line text that fastedit reads as a file when a file of that name exists (its limit is 1024 characters), else null.
export type FasteditWrite = { file: string; textFile: string | null }
const FASTEDIT_VALUES = new Set(["--snippet", "--content", "--lines", "--replace", "--replace-literal", "--insert-after", "--insert-before", "--after", "--occurrence", "--indent"])
const FASTEDIT_SWITCHES = new Set(["--delete", "--after-imports", "--force", "--parents", "--snippet-is-literal", "--content-is-literal"])
export function parseFasteditWrite(command: string): FasteditWrite | null {
  const steps = shellSteps(command)
  const words = steps?.length === 1 ? (steps[0] as string[]) : null
  if (words === null || words[0] !== "fastedit") return null
  // An undo puts back an earlier state of the file, so it is a change of that file like an edit (issue 45).
  if (words[1] === "undo") {
    const undone = words[2]
    return words.length === 3 && undone !== undefined && undone.startsWith("/") && !undone.endsWith("/") && !hasDotComponent(undone) ? { file: undone, textFile: null } : null
  }
  if (words[1] !== "edit" && words[1] !== "create") return null
  let file: string | null = null
  let text: string | null = null
  let literal = false
  for (let i = 2; i < words.length; i++) {
    const word = words[i] as string
    if (FASTEDIT_SWITCHES.has(word)) {
      if (word.endsWith("-is-literal")) literal = true
    } else if (FASTEDIT_VALUES.has(word)) {
      const value = words[++i]
      // WHY no short word that starts with -: a lone - takes the text from standard input, and an option in the place of a value means the call was misread.
      if (value === undefined || (value.startsWith("-") && !/\s/.test(value))) return null
      if (word === "--snippet" || word === "--content") text = value
    } else if (file !== null) return null
    else file = word
  }
  // An option that is not listed above was read as a file, so it ends here or at the second file.
  if (file === null || !file.startsWith("/") || file.endsWith("/") || hasDotComponent(file)) return null
  // A create without --content takes its text from standard input.
  if (words[1] === "create" && text === null) return null
  if (text === null || literal) return { file, textFile: null }
  if (text.startsWith("@")) return null
  return { file, textFile: text !== "" && text.length < 1024 && !/[\r\n]/.test(text) ? text : null }
}

// Three more kinds of step (TRDD-T7GIB2O4, issues 34, 40, 45). Here only the words are read; register.tsx checks the files on disk.

// git add of files named one by one, in the folder git runs in (null: the working folder). WHY no option but --, no folder, no pattern and no pathspec magic (a leading colon): each of them can take in a file the command does not name, such as .env. WHY not git commit: it runs the hooks of the repository, which can be kept outside .git, so Jev judges it.
export type GitAdd = { folder: string | null; files: string[] }
export function parseGitAdd(step: string): GitAdd | null {
  const words = plainWords(step)
  if (words === null || words[0] !== "git") return null
  let i = words[1] === "--no-pager" ? 2 : 1
  let folder: string | null = null
  if (words[i] === "-C") {
    folder = words[i + 1] ?? ""
    if (!folder.startsWith("/") || hasDotComponent(folder)) return null
    i += 2
  }
  if (words[i] !== "add") return null
  i++
  if (words[i] === "--") i++
  const files = words.slice(i)
  if (files.length === 0 || files.some((file) => /^[-:]|[*?[\]\\]|\/$/.test(file) || hasDotComponent(file))) return null
  return { folder, files }
}

// A trddgrep call that reads the cards of a design folder or changes one card (null: the design folder of the working folder). WHY fixed lists: fix can take any file with --path, and index-verify can rebuild a database. An option is a word with no space in it that starts with -, so a line of a card such as "- [x] done" stays text.
const CARD_VERBS = new Set(["next", "why", "unblocks", "roots", "show", "lint", "validate", "env", "new", "set", "append", "check-box", "move", "edit"])
const CARD_OPTIONS = new Set(["--create", "--no-bump", "--uncheck", "--at-line", "--expect", "--replace", "--approver", "--reason", "--superseded-by", "--clear-blocker", "--title", "--task-type", "--author", "--assignee", "--column", "--min-approval", "--authority", "--parent", "--npt", "--eht", "--body", "--limit", "--porcelain", "--design-dir"])
export function parseCardCommand(step: string): { design: string | null } | null {
  const steps = shellSteps(step)
  const words = steps?.length === 1 ? (steps[0] as string[]) : null
  if (words === null || words[0] !== "trddgrep") return null
  if (words.some((word) => word.startsWith("-") && !/\s/.test(word) && !CARD_OPTIONS.has(word))) return null
  const at = words.indexOf("--design-dir")
  if (at !== words.lastIndexOf("--design-dir")) return null
  const design = at < 0 ? null : (words[at + 1] ?? "")
  if (design !== null && (!design.startsWith("/") || hasDotComponent(design))) return null
  const rest = at < 0 ? words.slice(1) : [...words.slice(1, at), ...words.slice(at + 2)]
  return CARD_VERBS.has(rest[0] ?? "") ? { design } : null
}

// Whether a file can make the folder it is in a git repository, or set what git runs there (review 2026-12-20, shown by a real run). WHY by name: HEAD, refs, objects and config in any ordinary folder are a repository, and git diff there runs the program its config names; without a HEAD file git sees none. Files under .git are refused by the floors already.
export function isRepositoryFile(path: string): boolean {
  return /\/(?:HEAD|config(?:\.worktree)?)$/i.test(path)
}

// Whether the text of a file runs later by itself or steers the host (TRDD-LHX2GO6B): the repository files, the planted and config targets above, the .claude folder of a project (its hooks, agents, skills and rules), and folders of programs.
export function runsTextLater(path: string): boolean {
  // WHY without the worktree part: .claude/worktrees/<name> is a whole checkout, so its files are ordinary, and a .claude folder inside it still counts.
  const inCheckout = path.replace(/\/\.claude\/worktrees\/[^/]+(?=\/)/gi, "")
  return isRepositoryFile(path) || PLANTED_TARGET.test(path) || CONFIG_TARGET.test(path) || /\/(?:\.claude|\.?bin|node_modules|moddev-jscpd)\//i.test(inCheckout)
}

// A command whose steps are checked one by one (TRDD-TT0B4V0D, issue 26): the project folder a first cd enters, or null, and each step written as one plain command, so that it meets the same checks as a command typed alone. null when shellSteps cannot read it.
export type Chain = { folder: string | null; steps: string[] }
export function parseChain(command: string, home = ""): Chain | null {
  const steps = shellSteps(command, home)
  const first = steps?.[0]
  if (steps === null || first === undefined) return null
  const written = steps.map((words) => words.map(literalWord).join(" "))
  if (first[0] !== "cd") return { folder: null, steps: written }
  const folder = first[1]
  if (first.length !== 2 || folder === undefined || !folder.startsWith("/") || hasDotComponent(folder)) return null
  return { folder, steps: written.slice(1) }
}
// A word that shellSteps reads back unchanged. plainWords does not read the last form, so a read-only step with such a word goes to Jev.
function literalWord(word: string): string {
  return word.includes("\x27") && /["$`\\!]/.test(word) ? "\x27" + word.replace(/\x27/g, "\x27\\\x27\x27") + "\x27" : shellWord(word)
}
// Words of a command made only of plain characters: bare words of PLAIN_CHAR, single-quoted text with no newline, double-quoted text without $, backquote, backslash or !. Anything else (a pipe, a chain, a redirect, a substitution, a variable, a glob, a ~, a newline) returns null, so only one exact simple command is ever recognised.
const PLAIN_CHAR = /[A-Za-z0-9_./@%+,:=-]/
const PLAIN_WORD = /^[A-Za-z0-9_./@%+,:=-]+$/
export function plainWords(command: string, allowsEmpty = false): string[] | null {
  const words: string[] = []
  let i = 0
  while (i < command.length) {
    const ch = command[i]
    if (ch === " " || ch === "\t") {
      i++
      continue
    }
    let word = ""
    while (i < command.length && command[i] !== " " && command[i] !== "\t") {
      const c = command[i] as string
      if (c === "\x27" || c === "\"") {
        const end = command.indexOf(c, i + 1)
        if (end < 0) return null
        const body = command.slice(i + 1, end)
        // WHY includes for the NUL: a NUL inside a regex class is a lint error (no-control-regex); the test is the same.
        if (/[\n\r]/.test(body) || body.includes("\0") || (c === "\"" && /[$`\\!]/.test(body))) return null
        word += body
        i = end + 1
      } else if (PLAIN_CHAR.test(c)) {
        word += c
        i++
      } else return null
    }
    if (word === "" && !allowsEmpty) return null
    words.push(word)
  }
  return words
}
// Quotes a word for the remedy so plainWords reads it back unchanged. A name holding a single quote takes double quotes; one that also holds " $ backquote backslash or ! cannot round-trip and is left to the person.
export function shellWord(word: string): string {
  if (PLAIN_WORD.test(word)) return word
  return word.includes("\x27") && !/["$`\\!]/.test(word) ? `"${word}"` : "\x27" + word + "\x27"
}

export type SafeDeleteCall = { version: string; script: string; operands: string[] }
// What stands behind the safe-delete script, read as the script reads it: before a -- the words with a dash are options, and paths stand before and after it. null: an option it does not have. moves false: it only prints (-n, --help) or has no path.
// WHY here and not by hand in each reader (issue 115): a call that one reader took and the other did not was allowed with no path checked.
const PRINTING_OPTIONS = new Set(["-n", "--dry-run", "-h", "--help"])
function safeDeleteArguments(words: readonly string[]): { operands: string[]; moves: boolean } | null {
  const end = words.indexOf("--")
  const before = end < 0 ? words : words.slice(0, end)
  const options = before.filter((word) => word.startsWith("-"))
  if (options.some((word) => !PRINTING_OPTIONS.has(word))) return null
  const operands = [...before.filter((word) => !word.startsWith("-")), ...(end < 0 ? [] : words.slice(end + 1))]
  return { operands, moves: options.length === 0 && operands.length > 0 }
}
const SAFE_DELETE_OPERANDS_MAX = 64

// F: the recognised safe-delete call, by text only: optional `uv run [--script] [--quiet]` or `python3 [-I]`, the script under the janitor tree of this home with a semver folder, an optional --, then one or more operands. register.tsx then checks that the script is a regular file, not a link, whose real path stays in the tree.
// anyScript: accept ANY script named safe_delete.py (version ""). WHY: a lookalike (another marketplace, a copy, a link) is not the recognised call, but its operands are still what it removes, so register.tsx checks them as ordinary removal targets (3c denies project ones).
export function parseSafeDelete(command: string, home: string, anyScript = false): SafeDeleteCall | null {
  const tree = janitorTree(home)
  const words = plainWords(command)
  if (words === null || (tree === null && !anyScript)) return null
  const i = scriptIndex(words)
  if (i === null) return null
  const script = words[i]
  if (script === undefined) return null
  let version = ""
  if (anyScript) {
    if (script !== "safe_delete.py" && !script.endsWith("/safe_delete.py")) return null
  } else {
    if (tree === null || !script.startsWith(tree + "/")) return null
    const rest = script.slice(tree.length + 1).split("/")
    version = rest[0] ?? ""
    if (rest.length !== 3 || !SEMVER.test(version) || rest[1] !== "scripts" || rest[2] !== "safe_delete.py") return null
  }
  const given = safeDeleteArguments(words.slice(i + 1))
  if (given === null || !given.moves || given.operands.length > SAFE_DELETE_OPERANDS_MAX || given.operands.some((word) => hasDotComponent(word))) return null
  return { version, script, operands: given.operands }
}

// A plain call of the janitor safe-delete script that moves something the policy cannot read: too many paths, a . or .. in one, an option the script does not have. Such a call is refused, because nothing else would look at its paths (issue 115). A step of a readable chain is asked the same way (safeDeleteInChain).
// anyScript: any script of that name. WHY only for the checks that ran into a failure: a script of the same name elsewhere can have options of its own, so refusing it always would be wrong; after a failure one refusal too many is better than an unseen deletion.
export function unreadSafeDelete(command: string, home: string, anyScript = false): boolean {
  const words = plainWords(command)
  const tree = janitorTree(home)
  const i = words === null ? null : scriptIndex(words)
  if (words === null || i === null) return false
  const script = words[i] ?? ""
  if (!(script === "safe_delete.py" ? anyScript : script.endsWith("/safe_delete.py") && (anyScript || (tree !== null && script.startsWith(tree + "/"))))) return false
  return safeDeleteArguments(words.slice(i + 1))?.moves !== false && parseSafeDelete(command, home, anyScript) === null
}

// The safe-delete calls in a chain that shellSteps can read, with the folder of a leading cd (null: none). null: no such call, a plain call (parseSafeDelete reads it), or a chain that cannot be read; those stay as they were.
// WHY (issue 116): of 77 different real calls of five days 31 stood in a chain, and there no path was checked and no saving commit was made, although staged files are to be committed before a safe delete of tracked files (owner, 2026-12-06). WHY it never allows anything: the other steps need their own judge (owner, same day).
export type SafeDeleteChain = { folder: string | null; calls: SafeDeleteCall[]; hasUnread: boolean }
export function safeDeleteInChain(command: string, home: string): SafeDeleteChain | null {
  // WHY the name first: almost no command holds it, and the reader of chains is not free.
  if (!command.includes("safe_delete.py") || plainWords(command) !== null) return null
  const steps = shellSteps(command, home)
  if (steps === null) return null
  // A script of the same name elsewhere (version "") counts too: its paths are what it removes, like those of an rm.
  const texts = steps.map((step) => step.map(literalWord).join(" "))
  const calls = texts.flatMap((step) => parseSafeDelete(step, home) ?? parseSafeDelete(step, home, true) ?? [])
  // WHY kept and not dropped: the paths of such a step would go unchecked while those of its neighbours are.
  // Without a home folder only the checks after a failure ask, see unreadSafeDelete.
  const hasUnread = texts.some((step) => unreadSafeDelete(step, home, janitorTree(home) === null))
  if (calls.length === 0 && !hasUnread) return null
  const cd = steps[0]?.[0] === "cd" ? steps[0] : null
  if (cd === null) return { folder: null, calls, hasUnread }
  // cd alone goes home and cd - goes back: the folder is not in the text.
  return cd.length === 2 && !(cd[1] as string).startsWith("-") ? { folder: cd[1] as string, calls, hasUnread } : null
}

// The exact remedy printed in a 3c deny. script null: the janitor is not installed, so only the person can remove the paths.
export function safeDeleteRemedy(script: string | null, paths: readonly string[]): string {
  if (script === null) return `the janitor safe-delete script is not installed here; ask the person to remove: ${paths.join(" ")}`
  return `"${script}" -- ${paths.map(shellWord).join(" ")}`
}

// 3e and 4: `git rm --cached` removes index entries only, never a file. Exactly: git rm, options from {--cached, -r, -q, --quiet} with --cached among them, an optional --, then literal paths.
export function gitRmCachedOnly(command: string): boolean {
  const words = plainWords(command)
  if (words === null || words[0] !== "git" || words[1] !== "rm") return false
  let i = 2
  let cached = false
  for (; i < words.length && words[i] !== "--" && (words[i] as string).startsWith("-"); i++) {
    const w = words[i]
    if (w === "--cached") cached = true
    else if (w !== "-r" && w !== "-q" && w !== "--quiet") return false
  }
  if (words[i] === "--") i++
  const paths = words.slice(i)
  return cached && paths.length > 0 && paths.every((word) => !word.startsWith(":") && !/[*?[]/.test(word) && !hasDotComponent(word))
}

// 4: a `git worktree remove` written alone, with at most a -C before it and one --force (issue 96); null for anything else. path is relative to the working folder only without -C. WHY one -f only: a second one also removes a locked worktree.
export type WorktreeRemoval = { path: string; isForced: boolean }
// WHY the prefix (issue 124): a second guard on some machines runs this command only with its one-time code in front, and refused the form this rule asks for. WHY this one name: git knows no such variable, while others (GIT_DIR, GIT_WORK_TREE) change what is removed. WHY a function of its own: worktreeOutcome in register.tsx must read the same text, or its check of the repository is skipped; and the bug scanner took the pattern inside worktreeRemoval for a comparison of a secret.
export function withoutGuardPrefix(command: string): string {
  return command.replace(/^\s*GIT_GUARD_OTP=\w+[ \t]+/, "")
}
export function worktreeRemoval(command: string): WorktreeRemoval | null {
  const words = plainWords(withoutGuardPrefix(command))
  if (words === null || words[0] !== "git") return null
  const at = words[1] === "-C" ? 3 : 1
  if (at === 3 && !(words[2] ?? "").startsWith("/")) return null
  if (words[at] !== "worktree" || words[at + 1] !== "remove") return null
  const rest = words.slice(at + 2).filter((word) => word !== "--")
  const paths = rest.filter((word) => !word.startsWith("-"))
  const forces = rest.filter((word) => word === "--force" || word === "-f").length
  const path = paths[0]
  if (path === undefined || paths.length !== 1 || forces > 1 || rest.length !== 1 + forces || hasDotComponent(path)) return null
  return at === 3 && !path.startsWith("/") ? null : { path, isForced: forces === 1 }
}

// The worktrees of `git worktree list --porcelain` with their lock, the main checkout first.
export function parseWorktreeLocks(stdout: string): { root: string; isLocked: boolean }[] {
  return stdout.split("\n\n").flatMap((block) => {
    const lines = block.split("\n")
    const root = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length)
    return root === undefined ? [] : [{ root, isLocked: lines.some((line) => /^locked(?: |$)/.test(line)) }]
  })
}

// G: the roots of `git worktree list --porcelain`, the main checkout first; null when the output names none or a non-absolute one.
export function parseWorktreeList(stdout: string): string[] | null {
  const roots = stdout.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length))
  return roots.length > 0 && roots.every((root) => root.startsWith("/") && !root.includes("\0")) ? roots : null
}

// One visible target: abs is lexical (register.tsx resolves it). glob: abs ends in a pattern, and dir is its literal folder (a glob there may match any child of dir).
// moveDest: the absolute destination of a moved source (see Operand.moveDest), null when it is remote or not literal; absent for a removal that is not a move.
export type PolicyTarget = { abs: string; glob: boolean; dir: string; moveDest?: string | null }

// The absolute path of a literal destination operand, or null when it is not literal or its folder is unknown.
function moveDestAbs(dest: Operand | null | undefined, base: string, home: string): string | null {
  if (dest === null || dest === undefined || dest.cdUnknown || dest.cdLoose) return null
  let text = dest.text
  if (dest.kind === "home") {
    if (home === "" || !(text === "~" || text.startsWith("~/"))) return null
    text = home + text.slice(1)
  } else if (dest.kind !== "literal") return null
  return lexicalPath(text.startsWith("/") ? collapseSlashes(text) : joinPath(base, text))
}

function foldCd(chain: readonly string[], cwd: string, home: string): string | null {
  let base = cwd
  for (const arg of chain) {
    if (arg === "~" || arg.startsWith("~/")) {
      if (home === "") return null
      base = joinPath(home, arg.slice(1))
    } else if (arg.startsWith("/")) base = collapseSlashes(arg)
    else base = joinPath(base, arg)
  }
  return base
}

// 3: the targets a prohibition can be checked on. A variable, a computed word, an unknown cd, a cd joined loosely, xargs input or an unread form is HIDDEN: it is never prohibited or fixed-allowed here; Jev or the person decides it (hidden: true).
export function policyTargets(parsed: RmParse, cwd: string, home: string): { targets: PolicyTarget[]; hidden: boolean } {
  const targets: PolicyTarget[] = []
  let hidden = parsed.unread
  // A find -delete in the command: every operand is read as a find start path (see below). A mixed rm operand then loses only the exact-root protected reason, never its deny (it becomes project content).
  const finds = parsed.notes.includes("find -delete")
  if (!cwd.startsWith("/")) return { targets, hidden: hidden || parsed.operands.length > 0 }
  for (const operand of parsed.operands) {
    if (operand.cdUnknown || operand.cdLoose || operand.tmpdir) {
      hidden = true
      continue
    }
    const base = operand.cdChain ? foldCd(operand.cdChain, cwd, home) : cwd
    if (base === null) {
      hidden = true
      continue
    }
    let text = operand.text
    if (operand.kind === "home") {
      if (home === "" || !(text === "~" || text.startsWith("~/"))) {
        hidden = true
        continue
      }
      text = home + text.slice(1)
    } else if (operand.kind !== "literal" && operand.kind !== "dash" && operand.kind !== "glob" && operand.kind !== "root") {
      hidden = true
      continue
    }
    const abs = text.startsWith("/") ? collapseSlashes(text) : joinPath(base, text)
    const cut = abs.search(/[*?[]/)
    if ((operand.kind === "glob" || operand.kind === "root") && cut >= 0) {
      const slash = abs.lastIndexOf("/", cut)
      const dir = lexicalPath(slash <= 0 ? "/" : abs.slice(0, slash))
      targets.push({ abs: (dir === "/" ? "" : dir) + abs.slice(slash), glob: true, dir })
    } else if (finds) {
      // WHY: find removes what its expression matches BELOW the start path, so the start path reads as a pattern in that folder: a folder holding the project root stays protected, the project root itself is project content (safe-delete), and nothing here is fixed-allowed (hidden).
      const dir = lexicalPath(abs)
      targets.push({ abs: (dir === "/" ? "" : dir) + "/*", glob: true, dir })
    } else if (operand.moveDest !== undefined) targets.push({ abs: lexicalPath(abs), glob: false, dir: "", moveDest: moveDestAbs(operand.moveDest, base, home) })
    else targets.push({ abs: lexicalPath(abs), glob: false, dir: "" })
  }
  return { targets, hidden: hidden || finds }
}
