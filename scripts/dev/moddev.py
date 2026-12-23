#!/usr/bin/env python3
"""Dev, debug and release helpers for the jev-auto-allow mod. One command per recurring job.

Work on the code
  stage                        make a scratch copy of the mod and print its path
  test [FILE...]               run all tests, or the named test files, in an isolated copy
  land DIR -m MSG              if the tests of scratch DIR pass: copy it back, commit, port it into the installed copy
  cache-sync BASE [REV]        port the hooks changes BASE..REV into the installed copy, only if no new test fails

Find out why something was blocked
  rules  [-f FILE] [CMD...]    which fixed rule, if any, denies each Bash command
  judge  [-f FILE] [CMD...]    what Jev says about each command, with the mod prompt (sends the text to Jev)
  denials [N]                  the last N Bash calls the mod denied here, and whether a fixed rule still denies each
  add-case KIND COMMAND        add a command to the regression list: allow, rule-deny or judge-deny

Around a release
  blockers [--no-judge]        check that a publishing agent is not blocked (publishing-commands.tsv)
  check                        all tests plus blockers
  release [--publish]          export HEAD into the release clone and run the publish.py gates; --publish publishes

Put --dir DIR before the command to work on a scratch copy instead of this repository.
In FILE, one command per line; the two characters backslash-n mean a newline.
Needs python3, git, the claude CLI, bun or node 23.6+, and llm-ext for the Jev calls.
"""

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
CORPUS = Path(__file__).resolve().parent / "publishing-commands.tsv"
FLOOR = 0.80
NOT_EXPORTED = ("design", "reports", "CLAUDE.md")

RUNNER = """
import { codeFloor, policyJevRequest } from "./hooks/logic.ts"
const env = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }
let text = ""
for await (const chunk of process.stdin) text += chunk
const out = JSON.parse(text).map((command) => ({ command, rule: codeFloor("Bash", { command }, env), request: policyJevRequest(command, "") }))
process.stdout.write(JSON.stringify(out))
"""


def exe(name):
    found = shutil.which(name)
    if not found:
        sys.exit(name + " is not on PATH")
    return found


def git(*words, repo=None):
    # WHY repo=None and not repo=REPO: a default is fixed when the function is made, so a test that points REPO at a temp repository would still run the git calls of land in this one.
    return subprocess.run([exe("git"), "-C", str(repo or REPO), *words], capture_output=True, text=True, check=True).stdout


def check_test_names(tests, only):
    """Stop when a wanted test file is not one that the runner runs.

    WHY: a name that matched nothing was dropped without a word, so a mistyped one looked like a passed test (issue 91). A .py test is dropped too: the runner of the mod does not run it.
    """
    found = {file.name for file in tests.rglob("*") if file.name.endswith((".test.ts", ".test.tsx"))}
    missing = sorted(name for name in only if Path(name).name not in found)
    if missing:
        sys.exit("not a .test.ts or .test.tsx file of the tests folder, so nothing was run: " + ", ".join(missing))


def copy_mod(src, tests_from=None, only=()):
    check_test_names((tests_from or src) / "tests", only)
    tmp = Path(tempfile.mkdtemp(prefix="jev-moddev."))
    shutil.copytree(src / "hooks", tmp / "hooks")
    shutil.copytree(src / ".claude-plugin", tmp / ".claude-plugin")
    wanted = {Path(name).name for name in only}

    def skip(folder, names):
        return [n for n in names if n.endswith(".py") or (wanted and ".test." in n and n not in wanted)]

    shutil.copytree((tests_from or src) / "tests", tmp / "tests", ignore=skip)
    return tmp


def run_tests(mod):
    home = Path(tempfile.gettempdir()) / "jev-moddev-home"
    home.mkdir(exist_ok=True)
    env = dict(os.environ, HOME=str(home), CLAUDE_CONFIG_DIR=str(home / ".claude"), DISABLE_AUTOUPDATER="1")
    done = subprocess.run([exe("claude"), "plugin", "test", str(mod)], capture_output=True, text=True, env=env)
    out = done.stdout + done.stderr
    summary = re.search(r"^\s*(\d+) pass$", out, re.M)
    if not summary:
        sys.exit("the test runner gave no summary:\n" + out)
    failures = {}
    for block in out.split("(fail)")[1:]:
        body = block.split("(pass)")[0].strip()
        failures[re.sub(r" \[[\d.]+ms\]$", "", body.splitlines()[0])] = body
    return int(summary.group(1)), failures


def report(passed, failures):
    print("{} pass, {} fail".format(passed, len(failures)))
    for body in failures.values():
        print("\nFAIL " + body)
    return 1 if failures else 0


def show(command):
    return command.replace("\n", "\\n")


def probe(mod, commands):
    tmp = Path(tempfile.mkdtemp(prefix="jev-moddev."))
    try:
        shutil.copytree(mod / "hooks", tmp / "hooks")
        for file in (tmp / "hooks").rglob("*.ts*"):
            file.write_text(re.sub(r"(from\s+[\x22\x27]\.{1,2}/[^\x22\x27]+)\.js([\x22\x27])", r"\1.ts\2", file.read_text()))
        (tmp / "probe.mjs").write_text(RUNNER)
        engine = shutil.which("bun") or shutil.which("node")
        if not engine:
            sys.exit("needs bun, or node 23.6 or newer")
        done = subprocess.run([engine, str(tmp / "probe.mjs")], input=json.dumps(commands), capture_output=True, text=True)
        if done.returncode:
            sys.exit(done.stderr)
        return json.loads(done.stdout)
    finally:
        shutil.rmtree(tmp)


def ask_jev(request, option="allow"):
    done = subprocess.run([exe("llm-ext"), "classify", "decide", "--json"], input=request, capture_output=True, text=True, timeout=120)
    try:
        return json.loads(done.stdout)["decision"]["probabilities"][option]
    except (ValueError, KeyError):
        sys.exit("llm-ext gave no answer:\n" + done.stdout + done.stderr)


def read_commands(args):
    commands = list(args.commands)
    if args.file:
        lines = Path(args.file).read_text().splitlines()
        commands += [line.replace("\\n", "\n") for line in lines if line.strip()]
    if not commands:
        sys.exit("give a command, or -f FILE")
    return commands


def cmd_test(args):
    mod = copy_mod(args.dir, only=args.files)
    try:
        return report(*run_tests(mod))
    finally:
        shutil.rmtree(mod)


def cmd_stage(args):
    mod = copy_mod(args.dir)
    if args.dir == REPO:
        (mod / ".moddev-base").write_text(git("rev-parse", "HEAD"), encoding="utf-8")
    print(mod)
    return 0


def changed_files(staged, only=()):
    """Test the staged copy; the names of its files that differ from the repository, or None when a test fails."""
    mod = copy_mod(staged, only=only)
    try:
        if report(*run_tests(mod)):
            print("\nnothing copied: the tests fail")
            return None
    finally:
        shutil.rmtree(mod)
    changed = []
    for folder in ("hooks", "tests"):
        for file in sorted((staged / folder).rglob("*")):
            if not file.is_file():
                continue
            name = file.relative_to(staged)
            dest = REPO / name
            if dest.is_file() and dest.read_bytes() == file.read_bytes():
                continue
            changed.append(str(name))
    return changed


def put_file(dest, data):
    """Write through a new file beside it, so an interruption never leaves half a file."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".moddev-part")
    part.write_bytes(data)
    if dest.exists():
        shutil.copymode(dest, part)
    os.replace(part, dest)


def commit_files(staged, names, message):
    """Copy the named files into the repository and commit them with its hooks; without a commit the repository is left as it was.

    WHY the old bytes and not git restore (TRDD-3B9AVDVS, issue 78): land starts only when hooks/ and tests/ are clean, so
    these bytes are what HEAD holds, and the staged copy keeps the new ones: nothing can be lost, and no git command that
    the safety guard asks about is run. WHY nothing may stay behind: the auto-commit plugin commits what is left at the
    end of a turn with the hooks of the repository turned off, so a refused copy would get past the commit check.
    WHY an index of its own: the index of the repository is then untouched until the commit exists.
    """
    old = {name: (REPO / name).read_bytes() if (REPO / name).is_file() else None for name in names}
    index = Path(git("rev-parse", "--absolute-git-dir").strip()) / "moddev-land.index"
    # A stop of the command (TERM) must run the clean-up below, as Ctrl-C does.
    before = signal.signal(signal.SIGTERM, lambda *_: sys.exit("stopped"))
    done = None
    try:
        for name in names:
            put_file(REPO / name, (staged / name).read_bytes())
            print("copied " + name)
        env = dict(os.environ, GIT_INDEX_FILE=str(index))
        subprocess.run([exe("git"), "-C", str(REPO), "read-tree", "HEAD"], check=True, env=env)
        subprocess.run([exe("git"), "-C", str(REPO), "add", "--", *names], check=True, env=env)
        done = subprocess.run([exe("git"), "-C", str(REPO), "commit", "-q", "-m", message, "--", *names], capture_output=True, text=True, env=env)
    finally:
        signal.signal(signal.SIGTERM, before)
        index.unlink(missing_ok=True)
        # WHY not "HEAD moved": someone else can commit while the check of this commit runs and refuses it.
        in_head = all(subprocess.run([exe("git"), "-C", str(REPO), "show", "HEAD:" + name], capture_output=True).stdout == (staged / name).read_bytes() for name in names)
        if in_head:
            git("add", "--", *names)
            if done is None or done.returncode:
                print("HEAD already holds these files, but not through this command: " + git("log", "--oneline", "-1").strip())
        else:
            for name, data in old.items():
                dest = REPO / name
                # Only a file that still is the copy made above; one that someone changed in the meantime is theirs.
                if not dest.is_file() or dest.read_bytes() != (staged / name).read_bytes():
                    continue
                if data is None:
                    dest.unlink()
                else:
                    put_file(dest, data)
            print("no commit was made; the repository is as it was, and {} still holds the files".format(staged))
    return done


def lint_staged(staged):
    """Stop before anything is copied when the staged hooks or tests hold an unused name (TRDD-7AQX8VE9, issue 75).

    WHY: the release validator runs oxlint and refuses no-unused-vars. On 2026-12-20 that stopped a release run after
    the full suite had run for 236 s; on the files of 5736358^ this same call reports both names it stopped on.
    WHY a stop when oxlint is missing: a check that is skipped in silence looks the same as one that passed.
    """
    lint = shutil.which("oxlint")
    if not lint:
        sys.exit("oxlint is not on PATH, so the unused-name check cannot run; nothing copied")
    done = subprocess.run([lint, "-D", "no-unused-vars", "-D", "no-useless-escape", "--quiet", str(staged / "hooks"), str(staged / "tests")], capture_output=True, text=True)
    if done.returncode:
        sys.exit("unused names or useless escapes, which the release validator refuses; nothing copied:\n" + done.stdout + done.stderr)


def spell_check(root, names, stopped):
    """Stop when a file holds a word the release preflight does not know (issue 75).

    WHY: on 2026-12-22 a card id in a landed comment stopped a release at step 8, after 14 minutes of tests; this check takes seconds.
    """
    spell = shutil.which("cspell")
    if not spell:
        sys.exit("cspell is not on PATH, so the spelling check cannot run; " + stopped)
    # WHY a copy beside the files: the config allows some words in one file only, by a path that counts from the folder that holds the config.
    config = root / ".cspell.json"
    if root != REPO:
        shutil.copy2(REPO / ".cspell.json", config)
    done = subprocess.run([spell, "lint", "--no-progress", "--no-must-find-files", "--root", str(root), "--config", str(config), "--file-list", "stdin"], input="\n".join(str(root / name) for name in names), capture_output=True, text=True)
    if done.returncode:
        sys.exit("unknown words, which the release preflight refuses; add them to .cspell.json or fix them; {}:\n{}".format(stopped, done.stdout + done.stderr))


def type_check(staged):
    """Stop before anything is copied when the staged hooks or tests have a type error.

    WHY: the tests run without types. On 2026-12-22 land committed 6f33f41 with two type errors, which the release gate refuses.
    """
    tsc = shutil.which("tsc")
    if not tsc:
        sys.exit("tsc is not on PATH, so the type check cannot run; nothing copied")
    config = staged / "tsconfig.moddev.json"
    options = json.loads((REPO / "tsconfig.json").read_text(encoding="utf-8"))
    options["extends"] = str(REPO / ".claude-plugin/types/tsconfig.json")
    options["compilerOptions"]["typeRoots"] = [str(REPO / ".claude-plugin/types")]
    # types/ declares the state of the mod itself; it is not part of the staged copy.
    options["include"] = [str(staged / "hooks"), str(staged / "tests"), str(REPO / "types")]
    config.write_text(json.dumps(options), encoding="utf-8")
    done = subprocess.run([tsc, "-p", str(config), "--noEmit"], capture_output=True, text=True)
    if done.returncode:
        sys.exit("type errors; nothing copied:\n" + done.stdout + done.stderr)


def cmd_land(args):
    dirty = git("status", "--porcelain", "--", "hooks", "tests").strip()
    if dirty:
        sys.exit("hooks/ or tests/ have uncommitted changes, commit them first:\n" + dirty)
    base_file = Path(args.staged) / ".moddev-base"
    if not base_file.is_file():
        sys.exit("this folder was not made by moddev.py stage")
    check_test_names(Path(args.staged) / "tests", args.tests)
    moved = git("diff", "--name-only", base_file.read_text(encoding="utf-8").strip(), "HEAD", "--", "hooks", "tests").strip()
    if moved:
        sys.exit("these files were committed after the copy was staged; stage again, or landing would revert them:\n" + moved)
    lint_staged(Path(args.staged))
    staged = Path(args.staged).resolve()
    spell_check(staged, sorted(str(file.relative_to(staged)) for part in ("hooks", "tests") for file in (staged / part).rglob("*") if file.is_file()), "nothing copied")
    type_check(Path(args.staged))
    changed = changed_files(staged, args.tests)
    if changed is None:
        return 1
    if not changed:
        print("nothing to land")
        return 0
    done = commit_files(staged, changed, args.message)
    if done.returncode:
        print(done.stdout + done.stderr)
        print("the commit was refused")
        return 1
    print(git("log", "--oneline", "-1").strip())
    if args.no_cache or not any(name.startswith("hooks/") for name in changed):
        return 0
    return sync_cache("HEAD~1", "HEAD", args.cache)


def sync_cache(base, rev, cache_dir=None, take_source=False):
    if cache_dir:
        cache = Path(cache_dir)
    else:
        configured = subprocess.run([exe("git"), "-C", str(REPO), "config", "--get", "moddev.cache"], capture_output=True, text=True).stdout.strip()
        if not configured:
            sys.exit("pass --cache DIR, or set it once: git config moddev.cache DIR (DIR is the installed copy of the mod)")
        cache = Path(configured)
        # after a version bump the configured folder is the old copy, and patching it would report success while the loaded copy stays unpatched
        version = json.loads((REPO / ".claude-plugin" / "plugin.json").read_text())["version"]
        if cache.name != version:
            sys.exit("moddev.cache points at version {} but the mod is at {}; set it again or pass --cache DIR".format(cache.name, version))
    files = git("diff", "--name-only", "--diff-filter=M", base, rev, "--", "hooks").split()
    if not files:
        print("no hooks file was modified between {} and {}".format(base, rev))
        return 0
    merged, plain = copy_mod(cache, tests_from=REPO), copy_mod(cache, tests_from=REPO)
    conflicted = []
    try:
        for name in files:
            sides = []
            for label, side_rev in (("base", base), ("new", rev)):
                side = merged / (label + ".tmp")
                side.write_text(git("show", side_rev + ":" + name))
                sides.append(str(side))
            target = merged / name
            original = target.read_bytes()
            done = subprocess.run([exe("git"), "merge-file", str(target), *sides])
            if done.returncode:
                # the installed copy is older, so neighbouring lines differ; the tests below decide whether the result is good
                target.write_bytes(original)
                done = subprocess.run([exe("git"), "merge-file", "--theirs", str(target), *sides])
                print(name + ": conflicting lines taken from the source")
                conflicted.append(name)
            for side_name in sides:
                Path(side_name).unlink()
            if done.returncode:
                sys.exit(name + ": the merge failed, nothing installed")
        if all((merged / name).read_bytes() == (cache / name).read_bytes() for name in files):
            print("the installed copy already has this change")
            return 0
        added = [n for n in git("diff", "--name-only", "--diff-filter=A", base, rev, "--", "tests").split() if ".test.ts" in n]
        # Only the added test files must pass here, and older failures of the installed copy are not counted. Without an added test a wrong merge would go unseen. This is weak: any added test file counts, also one that never touches the conflicting lines.
        if conflicted and not added and not take_source:
            print("nothing installed: {} conflicts with the installed copy and this change adds no test that would catch a wrong merge.\nRead the change, then rerun with --take-source.".format(", ".join(conflicted)))
            return 1
        if added:
            own = copy_mod(merged, tests_from=REPO, only=added)
            try:
                if report(*run_tests(own)):
                    print("\nnothing installed: the tests added with this change fail on the installed copy")
                    return 1
            finally:
                shutil.rmtree(own)
        _, before = run_tests(plain)
        passed, after = run_tests(merged)
        new = {k: v for k, v in after.items() if k not in before}
        if new:
            report(passed, new)
            print("\nnothing installed: these tests fail only with the change")
            return 1
        tag = git("rev-parse", "--short", rev).strip()
        for name in files:
            dest = cache / name
            shutil.copy(dest, str(dest) + ".bak-" + tag)
            shutil.copy(merged / name, dest)
            print("installed " + str(dest))
        print("{} pass; {} fail with and without the change".format(passed, len(after)))
        return 0
    finally:
        shutil.rmtree(merged)
        shutil.rmtree(plain)


def cmd_cache_sync(args):
    return sync_cache(args.base, args.rev, args.cache, args.take_source)


def cmd_rules(args):
    for item in probe(args.dir, read_commands(args)):
        print("{:16} {}".format(item["rule"] or "no rule", show(item["command"])))
    return 0


def cmd_judge(args):
    for item in probe(args.dir, read_commands(args)):
        score = min(ask_jev(item["request"]) for _ in range(args.runs))
        print("{:.2f} {:5} {}".format(score, "allow" if score >= FLOOR else "deny", show(item["command"])))
    return 0


def read_denials(sessions):
    folder = Path.home() / ".claude" / "projects" / re.sub(r"[^A-Za-z0-9]", "-", str(REPO))
    files = sorted(folder.glob("*.jsonl"), key=lambda p: p.stat().st_mtime)[-sessions:]
    commands, found = {}, []
    for file in files:
        with open(file, errors="replace") as handle:
            for line in handle:
                if "tool_use" not in line and "denied" not in line:
                    continue
                try:
                    content = (json.loads(line).get("message") or {}).get("content")
                except (ValueError, AttributeError):
                    continue
                for part in content if isinstance(content, list) else []:
                    if not isinstance(part, dict):
                        continue
                    if part.get("type") == "tool_use" and part.get("name") == "Bash":
                        commands[part.get("id")] = (part.get("input") or {}).get("command", "")
                    elif part.get("type") == "tool_result" and part.get("is_error"):
                        text = part.get("content")
                        if isinstance(text, list):
                            text = " ".join(x.get("text", "") for x in text if isinstance(x, dict))
                        hit = re.match(r"(?:<error>)?Permission to use Bash denied by plugins? [^:]*jev-auto-allow[^:]*: ([^\n]*)", str(text))
                        if hit and part.get("tool_use_id") in commands:
                            found.append((hit.group(1), commands[part["tool_use_id"]]))
    return found


# Refused commands come from session transcripts and can hold a password in any shape, so none of them leaves this machine.
def cmd_denials(args):
    found = read_denials(args.sessions)[-args.count:]
    if not found:
        print("no denied Bash calls found")
        return 0
    now = probe(args.dir, [command for _, command in found])
    out = Path(tempfile.gettempdir()) / "jev-moddev-denials.txt"
    out.write_text("\n\n".join("#{} {}\n{}".format(i + 1, reason, command) for i, (reason, command) in enumerate(found)))
    for i, (reason, command) in enumerate(found):
        rule = now[i]["rule"]
        print("#{}  now: {}\n  why: {}\n  cmd: {}".format(i + 1, "denied by fixed rule " + rule if rule else "no fixed rule denies it", reason, " ".join(command.split())[:160]))
    print("\nfull commands: " + str(out))
    return 0


def cmd_add_case(args):
    with open(CORPUS, "a") as out:
        out.write(args.kind + "\t" + show(args.text) + "\n")
    print("added to " + CORPUS.name)
    return 0


def cmd_blockers(args):
    rows = []
    for line in CORPUS.read_text().splitlines():
        if line.strip() and not line.startswith("#"):
            want, _, text = line.partition("\t")
            rows.append((want, text.replace("\\n", "\n")))
    items = probe(args.dir, [command for _, command in rows])
    ask = [i for i, (want, _) in enumerate(rows) if not args.no_judge and want != "rule-deny" and not items[i]["rule"]]
    with ThreadPoolExecutor(4) as pool:
        scores = dict(zip(ask, pool.map(lambda i: ask_jev(items[i]["request"]), ask)))
    wrong = 0
    for i, (want, command) in enumerate(rows):
        rule, score = items[i]["rule"], scores.get(i)
        if rule:
            got, why = "deny", "rule " + rule
        elif score is None:
            got, why = None, "judge not asked"
        else:
            got, why = "allow" if score >= FLOOR else "deny", "jev {:.2f}".format(score)
        ok = bool(rule) if want == "rule-deny" else got is None or got == ("allow" if want == "allow" else "deny")
        wrong += not ok
        print("{} {:10} {:20} {}".format("ok  " if ok else "BAD ", want, why, show(command)))
    print("\n{} commands, {} wrong".format(len(rows), wrong))
    return 1 if wrong else 0


def cmd_check(args):
    args.files, args.no_judge = [], False
    tests = cmd_test(args)
    own = max(subprocess.run([sys.executable, str(REPO / "tests" / name)]).returncode for name in ("moddev-denials.test.py", "moddev-sync.test.py"))
    return cmd_blockers(args) or tests or own


def fresh_history_for_empty_remote(clone):
    """The first push to an empty repository uploads every commit behind HEAD, so the export must be the only one."""
    born = subprocess.run([exe("git"), "-C", str(clone), "rev-parse", "--verify", "-q", "HEAD"], capture_output=True).returncode == 0
    remote = os.environ.get("CPV_PUBLISH_REMOTE") or "origin"  # the remote publish.py pushes to
    if not born or git("ls-remote", remote, repo=clone).strip():
        return
    backup = "backup/before-release-" + time.strftime("%Y%m%d_%H%M%S")
    git("branch", backup, repo=clone)
    git("update-ref", "-d", "HEAD", repo=clone)
    print("the public repository is empty, so this export is its first commit; the earlier commits of the clone stay on branch " + backup)


# The files that carry the mod version in the source. publish.py bumps the version only in the release clone, so without this the source stays behind and the next release refuses (TRDD-YGBE7R57).
VERSION_FILES = (
    (".claude-plugin/plugin.json", r'("version":\s*")[^"]+(")'),
    ("README.md", r"(img\.shields\.io/badge/version-)[^-]+(-blue)"),
    ("pyproject.toml", r'(?m)^(version\s*=\s*")[^"]+(")'),
)


def sync_source_version(clone):
    """After a published release, write the published version into the three source files and refresh uv.lock, one commit per file."""
    version = json.loads((clone / ".claude-plugin" / "plugin.json").read_text())["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        sys.exit("the release IS published, but the release clone has an odd version {!r}; the source version was not synced (fix the three version fields by hand)".format(version))
    old = {}
    new = {}
    for name, pattern in VERSION_FILES:
        old[name] = (REPO / name).read_text()
        new[name], count = re.subn(pattern, lambda m: m.group(1) + version + m.group(2), old[name], count=1)
        if not count:
            sys.exit("the release IS published, but no version field was found in {}; the source version was not synced (fix the three version fields by hand)".format(name))
    # Each write names its file as a literal. A path computed from a loop variable has an unresolved final component, which the CPV RC-164 gate refuses (it cannot prove that no script lands in the plugin tree). These three names are data files, so the gate has nothing to refuse.
    if new[".claude-plugin/plugin.json"] != old[".claude-plugin/plugin.json"]:
        (REPO / ".claude-plugin" / "plugin.json").write_text(new[".claude-plugin/plugin.json"])
    if new["README.md"] != old["README.md"]:
        (REPO / "README.md").write_text(new["README.md"])
    if new["pyproject.toml"] != old["pyproject.toml"]:
        (REPO / "pyproject.toml").write_text(new["pyproject.toml"])
    changed = [name for name, _pattern in VERSION_FILES if new[name] != old[name]]
    # uv.lock repeats the version of pyproject.toml. uv writes it: a regex here would hit the version of the first package listed. It stayed stale after 0.3.3 and 0.3.4. --offline only stops network use: a changed dependency list can still rewrite other entries, and they land in this commit.
    lock = REPO / "uv.lock"
    if lock.is_file():
        before = lock.read_text()
        done = subprocess.run([exe("uv"), "lock", "--offline", "--directory", str(REPO)], capture_output=True, text=True)
        if done.returncode:
            print("uv lock failed, so uv.lock was not synced; run it by hand\n" + done.stderr)
        elif lock.read_text() != before:
            changed.append("uv.lock")
    for name in changed:
        git("add", "--", name, repo=REPO)
        git("commit", "-q", "-m", "chore: sync the source version to the published {} ({}, TRDD-YGBE7R57)".format(version, name), "--", name, repo=REPO)
        print("synced {} to {}".format(name, version))


def release_env():
    """The environment of the publish.py run. The jscpd gate needs the folder reports_dev/moddev-jscpd/node_modules/.bin of this project on PATH (gitignored, one jscpd install kept there), so it is added here and the release command is a plain one with no PATH= prefix. A missing folder changes nothing: the gate then fails and says so; it is never skipped. WHY inside the project: a hardcoded folder under the system temp folder fails the bandit gate (B108) and is cleared by a reboot."""
    env = dict(os.environ)
    tools = REPO / "reports_dev" / "moddev-jscpd" / "node_modules" / ".bin"
    if tools.is_dir():
        env["PATH"] = env.get("PATH", "") + os.pathsep + str(tools)  # APPENDED: an added tool folder must never shadow git, uv or node for a process that holds push credentials
    return env


def cmd_release(args):
    # Owner order 2026-12-17: publish.py runs all its gates first, then pushes straight to main (no PR, no staging branch). TRDD-C7BUJ8U2.
    if args.bump and not args.publish:
        sys.exit("--bump only applies with --publish; the gate-only run changes no version")
    clone = Path(args.clone).resolve()
    if not (clone / ".git").is_dir():
        sys.exit("no release clone at {}; clone the public repository there or pass --clone DIR".format(clone))
    # Owner order 2026-12-16: nothing is pushed without the pre-push hook. The leak-scan hook lives only in a release clone's .git, so a fresh clone has none.
    # The hook file alone is not enough: git runs it only when core.hooksPath of the clone points at it.
    if args.publish and subprocess.run([exe("git"), "-C", str(clone), "config", "--local", "core.hooksPath"], capture_output=True, text=True).stdout.strip() != str(clone / ".git" / "leak-hooks"):
        sys.exit("core.hooksPath of the release clone does not point at its .git/leak-hooks, so the leak scan would not run")
    if args.publish and not os.access(clone / ".git" / "leak-hooks" / "pre-push", os.X_OK):
        sys.exit("the release clone has no leak-scan pre-push hook; copy .git/leak-hooks from the previous release clone and set core.hooksPath to it")
    if args.publish and not (clone / ".git" / "outgoing-private-literals").is_file():
        sys.exit("the release clone has no .git/outgoing-private-literals, so the leak scan would block the push; copy it from the previous release clone")
    for label, repo in (("this repository", REPO), ("the release clone", clone)):
        dirty = git("status", "--porcelain", "--untracked-files=no", repo=repo).strip()
        if dirty:
            sys.exit("{} has uncommitted changes:\n{}".format(label, dirty))
    paths = [".", *(":(exclude)" + name for name in NOT_EXPORTED)]
    names = [n for n in git("ls-files", "-z", "--", *paths).split("\0") if n]
    spell_check(REPO, names, "nothing exported")
    tar = subprocess.run([exe("git"), "-C", str(REPO), "archive", "--format=tar", "HEAD", "--", *paths], capture_output=True, check=True).stdout
    git("rm", "-r", "-q", "--ignore-unmatch", "--", ".", repo=clone)
    subprocess.run([exe("tar"), "-x", "-C", str(clone)], input=tar, check=True)
    for start in range(0, len(names), 200):
        git("add", "--", *names[start:start + 200], repo=clone)
    fresh_history_for_empty_remote(clone)
    short = git("rev-parse", "--short", "HEAD").strip()
    if git("status", "--porcelain", "--untracked-files=no", repo=clone).strip():
        git("commit", "-q", "-m", "chore: export source " + short, repo=clone)
        print("exported {} files from {}".format(len(names), short))
    else:
        print("the release clone already matches " + short)
    folder = REPO / "reports_dev" / "moddev"
    folder.mkdir(parents=True, exist_ok=True)
    log = folder / (time.strftime("%Y%m%d_%H%M%S%z") + "-release.log")
    with open(log, "w") as out:
        if args.publish:
            bump = ["--" + args.bump] if args.bump else []
            done = subprocess.run([exe("uv"), "run", "python", "scripts/publish.py", *bump], cwd=clone, env=release_env(), stdout=out, stderr=subprocess.STDOUT)
        else:
            done = subprocess.run([exe("uv"), "run", "python", "scripts/publish.py", "--gate"], cwd=clone, env=release_env(), stdout=out, stderr=subprocess.STDOUT)
    print("{}: exit {}\nfull output: {}".format("publish.py" if args.publish else "publish.py --gate", done.returncode, log))
    if done.returncode:
        bad = [line for line in log.read_text(errors="replace").splitlines() if re.search(r"(?i)\b(fail|failed|error|refus|blocked|critical|major)", line)]
        print("\n".join(bad))
    elif args.publish:
        sync_source_version(clone)
    return done.returncode


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dir", type=Path, default=REPO, help="mod folder to work on (default: this repository)")
    sub = parser.add_subparsers(dest="command_name", required=True)

    def add(name, fn):
        p = sub.add_parser(name)
        p.set_defaults(fn=fn)
        return p

    add("stage", cmd_stage)
    add("check", cmd_check)
    add("test", cmd_test).add_argument("files", nargs="*")
    p = add("land", cmd_land)
    p.add_argument("staged")
    p.add_argument("-m", "--message", required=True)
    p.add_argument("--cache")
    p.add_argument("--no-cache", action="store_true")
    p.add_argument("--tests", nargs="+", default=(), help="run only these test files before landing")
    p = add("cache-sync", cmd_cache_sync)
    p.add_argument("base")
    p.add_argument("rev", nargs="?", default="HEAD")
    p.add_argument("--take-source", action="store_true", help="install even if conflicting lines were taken from the source and no test was added")
    p.add_argument("--cache")
    for name, fn in (("rules", cmd_rules), ("judge", cmd_judge)):
        p = add(name, fn)
        p.add_argument("commands", nargs="*")
        p.add_argument("-f", "--file")
        p.add_argument("--runs", type=int, default=1)
    p = add("denials", cmd_denials)
    p.add_argument("count", nargs="?", type=int, default=10)
    p.add_argument("--sessions", type=int, default=5)
    p = add("add-case", cmd_add_case)
    p.add_argument("kind", choices=["allow", "rule-deny", "judge-deny"])
    p.add_argument("text")
    add("blockers", cmd_blockers).add_argument("--no-judge", action="store_true")
    p = add("release", cmd_release)
    p.add_argument("--publish", action="store_true")
    p.add_argument("--bump", choices=("patch", "minor", "major"), help="with --publish, force this version bump instead of publish.py's auto-detection")
    p.add_argument("--clone", default=str(REPO / "reports_dev" / "publish" / "jev-auto-allow"))

    args = parser.parse_args()
    try:
        sys.exit(args.fn(args))
    except subprocess.CalledProcessError as error:
        sys.exit("{} failed:\n{}".format(" ".join(map(str, error.cmd)), error.stderr or ""))


if __name__ == "__main__":
    main()
