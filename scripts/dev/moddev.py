#!/usr/bin/env python3
"""Dev, debug and release helpers for the jev-auto-allow mod. One command per recurring job.

Work on the code
  stage                        make a scratch copy of the mod and print its path
  test [FILE...]               run all tests, or the named test files, in an isolated copy
  validate [DIR]               run the release validator and the CI preflight on HEAD with the files of scratch DIR laid over it
  land DIR -m MSG              if the tests of scratch DIR pass: commit it with the hooks, port it into the installed copy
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
  release --publish --when-calm  the same, started when the machine is calm and repeated when tests were only slow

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


def git(*words, repo=None, timeout=None):
    # WHY repo=None and not repo=REPO: a default is fixed when the function is made, so a test that points REPO at a temp repository would still run the git calls of land in this one.
    return subprocess.run([exe("git"), "-C", str(repo or REPO), *words], capture_output=True, text=True, check=True, timeout=timeout).stdout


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


def commit_files(staged, names, message):
    """Commit the named files with the hooks of the repository, in a worktree of their own, then move the branch to that commit.

    The hooks scan for secrets there; the bug scan is bug_scan above.

    WHY a worktree (2026-12-24): the commit check takes minutes. While the files stood in the folder of the
    repository that long, an automatic checkpoint committed them under a message without a reason, and a commit of someone
    else made git refuse this one. Now the folder holds the old files until the checked commit exists.
    WHY nothing may stay behind: two tools commit what is left at the end of a turn, the janitor (with the hooks of the
    repository) and the autocommit plugin (without them, by its README), so a refused copy would get past the commit
    check (TRDD-3B9AVDVS, issue 78).
    """
    place = REPO / "reports_dev" / "moddev" / "land-tree"
    base = git("rev-parse", "HEAD").strip()
    # WHY the commit the copy was staged from and not base: the tests take minutes too, and a commit made meanwhile would be reverted by this copy.
    staged_from = (staged / ".moddev-base").read_text(encoding="utf-8").strip()

    def in_place(*words):
        return subprocess.run([exe("git"), "-C", str(place), *words], capture_output=True, text=True)

    def moved_code(now):
        """A refusal when a file that the tests of the mod load was committed since the copy was staged, else None."""
        other = git("diff", "--name-only", staged_from, now, "--", "hooks", "tests", "types", ".claude-plugin/plugin.json").strip()
        # WHY also for a file that this landing does not touch: the tests did not run on the two changes together.
        return subprocess.CompletedProcess([], 1, "", "these files were committed meanwhile; stage again:\n" + other) if other else None

    def drop():
        # WHY no "worktree prune": it would also drop the records of other worktrees whose folder is gone, and those are not ours.
        subprocess.run([exe("git"), "-C", str(REPO), "worktree", "remove", "--force", str(place)], capture_output=True)

    # A stop of the command (TERM) must run the clean-up below, as Ctrl-C does.
    before = signal.signal(signal.SIGTERM, lambda *_: sys.exit("stopped"))
    try:
        drop()  # one that a killed run left behind
        done = moved_code(base)
        if done:
            return done
        # -f only for the record of this very folder, when a killed run left the record and somebody removed the folder.
        git("worktree", "add", "-q", "-f", "--detach", str(place), base)
        for name in names:
            dest = place / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes((staged / name).read_bytes())
        in_place("add", "--", *names)
        print("committing {} in a worktree of its own; the check takes a while".format(", ".join(names)), flush=True)
        done = in_place("commit", "-q", "-m", message, "--", *names)
        if done.returncode:
            return done
        mine = in_place("rev-parse", "HEAD").stdout.strip()
        # Three tries: someone else can commit again in the moment between the two commands.
        for _ in range(3):
            now = git("rev-parse", "HEAD").strip()
            if now != base:
                done = moved_code(now)
                if done:
                    return done
                # The files are the ones just checked. Git runs no pre-commit hook for this step, and the tests did not run on the two commits together; moved_code has made sure that the other one holds no file that the tests load.
                in_place("checkout", "-q", "--detach", now)
                done = in_place("cherry-pick", mine)
                if done.returncode:
                    return done
            done = subprocess.run([exe("git"), "-C", str(REPO), "merge", "-q", "--ff-only", in_place("rev-parse", "HEAD").stdout.strip()], capture_output=True, text=True)
            if done.returncode == 0:
                return done
            if git("rev-parse", "HEAD").strip() == now:
                return done
        return done
    finally:
        signal.signal(signal.SIGTERM, before)
        drop()
        # WHY read from HEAD and not remembered: a stop can arrive after the branch has moved and before this command knows it.
        in_head = all(subprocess.run([exe("git"), "-C", str(REPO), "show", "HEAD:" + name], capture_output=True).stdout == (staged / name).read_bytes() for name in names)
        print("HEAD holds the files: " + git("log", "--oneline", "-1").strip() if in_head else "no commit was made; the repository is as it was, and {} still holds the files".format(staged))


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


# A hung scan ends here, and nothing is committed. WHY so long, and why the scanner is told: by itself it gives up on a language after 300 s, and on 2026-12-25 hooks/blast-radius.ts alone took 575 s at a load of 112. More time weakens nothing: a scan that did not finish still stops the landing.
BUG_SCAN_S = 1800
# The kinds of code given to the scanner, and the kinds that hold no code. Tried on 2026-12-25 with a file of each kind that holds an eval: all six were stopped. WHY every other kind stops a landing: a shell script without an ending is counted as scanned, but the same dangerous line is missed there.
SCANNED = (".ts", ".tsx", ".js", ".mjs", ".py", ".sh")
NO_CODE = (".md", ".json", ".txt", ".tsv")


def bug_scan(staged, names):
    """Stop before the commit when the bug scanner (ubs) finds something critical in the files that land.

    WHY here (2026-12-25): the commit check of the repository skips this scan in a worktree, because a scan started there can
    spoil the shared cache of the scanner; a file with seven critical findings was committed there in a trial. So the scan is
    started from the main checkout and is given the files of the copy.
    WHY the count: the scanner leaves out what its ignore file names, reports_dev for one, and a scan of nothing ends well.
    """
    unknown = [name for name in names if not name.endswith(SCANNED + NO_CODE)]
    if unknown:
        sys.exit("the bug scanner does not check this kind of file; nothing committed:\n" + "\n".join(unknown))
    files = [str(staged / name) for name in names if name.endswith(SCANNED)]
    if not files:
        return
    if any("," in name for name in files):
        sys.exit("the bug scanner takes a list with commas, and a path here holds one; nothing committed:\n" + "\n".join(files))
    # No GIT_ names of a surrounding hook, and no UBS_ settings from outside: some of them change where the scanner fetches its modules.
    env = {key: value for key, value in os.environ.items() if not key.startswith(("GIT_", "UBS_"))}
    env.update({"UBS_NO_AUTO_UPDATE": "1", "NO_COLOR": "1", "UBS_MODULE_TIMEOUT": str(BUG_SCAN_S)})
    print("scanning {} files for bugs; this takes a while".format(len(files)), flush=True)
    try:
        done = subprocess.run([exe("ubs"), "--files", ",".join(files), "--format=text"], cwd=REPO, env=env, capture_output=True, text=True, errors="replace", timeout=BUG_SCAN_S)
    except subprocess.TimeoutExpired:
        sys.exit("the bug scan did not end within {} s; nothing committed".format(BUG_SCAN_S))
    said = done.stdout + done.stderr
    seen = re.findall(r"(?m)^Files: (\d+)\s*$", said)
    if done.returncode:
        sys.exit("the bug scan found something critical or could not finish (exit {}); nothing committed:\n{}".format(done.returncode, "\n".join(line for line in said.splitlines() if line.startswith("[critical]")) or said))
    if not seen or int(seen[-1]) != len(files):
        sys.exit("the bug scanner looked at {} of {} files; nothing committed:\n{}".format(seen[-1] if seen else "an unknown number", len(files), "\n".join(files)))
    print("bug scan passed: " + ", ".join(line for line in said.splitlines() if re.match(r"(?:Files|Critical|Warning): \d+\s*$", line)))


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
    bug_scan(staged, changed)
    done = commit_files(staged, changed, args.message)
    if done.returncode:
        print(done.stdout + done.stderr)
        print("the commit was refused")
        return 1
    print(git("log", "--oneline", "-1").strip())
    print("not checked here: the release validator; run moddev.py validate before a release")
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
    own = max(subprocess.run([sys.executable, str(REPO / "tests" / name)]).returncode for name in ("moddev-denials.test.py", "moddev-release.test.py", "moddev-sync.test.py", "moddev-validate.test.py", "moddev-land.test.py"))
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


# Issue 69: the release runs the whole suite up to four times, and on an overloaded machine a test then passes the 5 second limit of the test kit. The limits stay as they are; what helps is a calm start and another run after a run that was only slow.
# WHY this value: a guess from 14 cores. A run that started at a load of 89 was published, one that started at 103 failed when the load rose to 208, and runs at 135 and more mostly failed. It is no promise: on 2026-12-20 tests passed the limit at a load of 60 to 75 too.
CALM_LOAD_PER_CORE = 7.8
# After PATIENCE_HOURS without a calm start, a quiet moment is enough: the 5 minute load within a tenth of the lowest one seen in this wait and not rising (the 1 minute load is not above it), and under this cap.
# WHY a cap at all, from three runs of 2026-12-22, none of them published: one at a load of 239 to 259 failed in the first full suite; one that started at 173 passed it and failed in the second at 217; one at 135 to 148 passed it and stopped on another gate. The only publication with a recorded load started at 89.
QUIET_LOAD_PER_CORE = 11.5
PATIENCE_HOURS = 2
CALM_CHECKS = 10
CHECK_EVERY_S = 30
CALM_RUNS = 5
CALM_HOURS = 9
# How long one look for uncommitted files may take in the wait. WHY a limit: on 2026-12-25 calls hung for about 16 minutes, cause unknown. A call that the system cannot end still holds the wait.
LOOK_S = 300
# After so many failed or slow looks in a row the wait ends. WHY: a git that stays broken or slow would else be found only at the end of the wait, hours later. With the calm counted again after each, the sixth comes 25 minutes after the first, or later.
UNSURE_LOOKS = 6
CUT_SHORT = "the file ran to its end"


def failed_tests(log, speed_tests):
    """(slow, other, cut) of a release log: the number of failed tests that were only slow, the names of the rest, and how many files ended early beside slow tests of their own."""
    slow, other, cut, slow_files, file = 0, [], [], set(), ""
    # Each piece starts at a heading of a test file or at the line of one test, and holds the error text of that test.
    for piece in re.split(r"(?m)^(?=E?[ ]*(?:tests/\S+:$|\((?:pass|fail|skip)\) ))", log):
        head, _, text = piece.partition("\n")
        heading = re.match(r"E?\s*(tests/\S+):$", head)
        found = re.match(r"E?\s*\(fail\) (.+?)(?: \[[\d.]+ms\])?$", head)
        if heading:
            file = heading[1]
        elif found is None:
            continue
        # WHY any limit: a test with a longer limit of its own runs out of it on a busy machine too (120 s, two release runs of 2026-12-23 and 2026-12-24). A test that truly hangs is tried again as well, up to CALM_RUNS times; it still fails every run, so nothing is published.
        elif re.search(r"(?m)^E?\s*Error: timed out after \d+ ms$", text) or "exceeded 40000ms budget" in text or found[1] in speed_tests:
            slow += 1
            slow_files.add(file)
        elif found[1] == CUT_SHORT:
            cut.append(file)
        else:
            other.append(found[1])
    # A file ends early, for example, by a call left over from a test that had run out of time.
    beside = [name for name in cut if name in slow_files]
    return slow, other + [CUT_SHORT + " (" + name + ")" for name in cut if name not in slow_files], len(beside)


def speed_test_names(folder):
    """The names given to timedTest(...): tests of elapsed time, which a busy machine fails too."""
    names = set()
    for path in folder.glob("*.ts"):
        names |= {name for _, name in re.findall(r"timedTest\(\s*([\"'`])(.+?)\1\s*,", path.read_text())}
    return names


def uncommitted(repo, timeout=None):
    return git("status", "--porcelain", "--untracked-files=no", repo=repo, timeout=timeout).strip()


def wait_for_calm(limit, end, quiet_limit=0, patience=0, load=None, sleep=time.sleep, clock=time.time, dirty=lambda: uncommitted(REPO, timeout=LOOK_S)):
    """True once the load was under limit (over 5 minutes: under a tenth more) for CALM_CHECKS looks in a row and nothing is uncommitted; False at the end time. Ends the program when git fails or is slow UNSURE_LOOKS times in a row.

    After patience seconds a quiet moment under quiet_limit counts as well (see QUIET_LOAD_PER_CORE)."""
    # WHY looked up here: Windows has no getloadavg, and the other commands must still load there.
    load = load or os.getloadavg
    calm = looks = unsure = 0
    lowest, began, told = float("inf"), clock(), ""
    while (now := clock()) < end:
        one, five = load()[:2]
        lowest = min(lowest, five)
        is_quiet = now - began >= patience and one <= five < quiet_limit and five <= lowest * 1.1
        calm = calm + 1 if (one < limit and five < limit * 1.1) or is_quiet else 0
        if calm >= CALM_CHECKS:
            # WHY wait and not stop: an edit in progress is committed sooner or later, and the release exports the last commit.
            # WHY a failed look is made again: one interrupted git call ended a wait of four hours just when the machine got calm (issue 118). It never counts as clean.
            asked = clock()
            try:
                why, is_unsure = "the repository has uncommitted changes" if dirty() else "", False
            except (OSError, subprocess.SubprocessError, SystemExit) as error:  # SystemExit: exe() found no git
                why, is_unsure = "git could not look for uncommitted changes ({})".format(error.stderr.strip() if isinstance(error, subprocess.CalledProcessError) and error.stderr else error), True
            # WHY the calm is counted again after a failed or a long look: it was measured before the look, and processes that hang make a machine seem calm.
            if clock() - asked > CHECK_EVERY_S:
                why, is_unsure = why or "the look for uncommitted changes took too long, counting the calm again", True
            unsure = unsure + 1 if is_unsure else 0
            if unsure >= UNSURE_LOOKS:
                sys.exit("gave up after {} failed or slow looks in a row: {}".format(unsure, why))
            if is_unsure:
                calm = 0
            if not why:
                return True
            if is_unsure or why != told or (calm - CALM_CHECKS) % 40 == 0:
                print("{} {}, waiting".format(time.strftime("%H:%M:%S"), why), flush=True)
            told = why
        if looks % 40 == 0:
            print("{} waiting for a load under {:.0f}{}, now {:.0f} and {:.0f} over 5 minutes".format(time.strftime("%H:%M:%S"), limit, " or a quiet moment under {:.0f}".format(quiet_limit) if now - began >= patience and quiet_limit else "", one, five), flush=True)
        looks += 1
        sleep(CHECK_EVERY_S)
    return False


def release_when_calm(args):
    """Exit code 0: done; 1: a check before the gates stopped it (the clone is not set up or not clean, a spelling finding, git fails or is slow again and again); 2: a failure that is not slowness, for a person or an agent to look at; 3: gave up.

    WHY another run may follow a failed push: publish.py deletes or moves a leftover version tag only when the remote says it was never pushed, and stops otherwise. It worked twice (2026-12-20, 2026-12-22), with a newer commit each time; for the same commit this is read from the code only."""
    limit = args.load_limit or CALM_LOAD_PER_CORE * (os.cpu_count() or 1)
    end = time.time() + CALM_HOURS * 3600
    for run in range(1, CALM_RUNS + 1):
        if not wait_for_calm(limit, end, QUIET_LOAD_PER_CORE * (os.cpu_count() or 1), args.patience * 3600):
            break
        print("{} run {} starts at a load of {:.0f}".format(time.strftime("%H:%M:%S"), run, os.getloadavg()[0]), flush=True)
        code, log = release_once(args)
        if code == 0:
            return 0
        text = log.read_text(errors="replace")
        slow, other, cut = failed_tests(text, speed_test_names(REPO / "tests"))
        print("{} run {} failed: {} tests were only slow, {} files ended early beside them, {} others; {}".format(time.strftime("%H:%M:%S"), run, slow, cut, len(other), log), flush=True)
        # WHY the last test too: a gate after the tests can stop a run, and running it again cannot help.
        if other or not slow or re.search(r"BLOCKED: tests fail", text, re.IGNORECASE) is None:
            print("stopping: " + ("not only slowness:\n" + "\n".join(other) if other else "no slow test explains this failure, or another gate stopped it; read " + str(log)))
            return 2
    print("gave up; nothing was published")
    return 3


def cmd_release(args):
    return release_when_calm(args) if args.when_calm else release_once(args)[0]


# How long the bug scan of the export commit may take: the longest the commit hook accepts, and a little less for the scanner inside it, so that the scanner can still say what it did not finish. WHY: with the 900 s of both, a run that had waited an hour for a calm machine was refused on 2026-12-26, when the load rose to 190. More time weakens nothing: a scan that did not finish still refuses the commit.
EXPORT_SCAN_S = 3600
# Holds the tree of an export until its commit exists; it lies in the .git folder of the release clone.
EXPORT_TREE = "moddev-export-tree"


def is_refused_export(clone):
    """True when all that is uncommitted in the release clone is the export whose commit was refused before (issue 126).

    WHY by the recorded tree: only then is it certain that the files are a copy of this repository, which the next export may replace."""
    record = clone / ".git" / EXPORT_TREE
    if not record.is_file() or git("diff", "--name-only", repo=clone).strip():
        return False
    return git("write-tree", repo=clone).strip() == record.read_text(encoding="utf-8").strip()


def export_source(clone):
    """Put the files of HEAD into the release clone and commit them there, through its commit hook."""
    paths = [".", *(":(exclude)" + name for name in NOT_EXPORTED)]
    names = [n for n in git("ls-files", "-z", "--", *paths).split("\0") if n]
    spell_check(REPO, names, "nothing exported")
    tar = subprocess.run([exe("git"), "-C", str(REPO), "archive", "--format=tar", "HEAD", "--", *paths], capture_output=True, check=True).stdout
    # -f only over a refused export: git keeps staged files without it, and those are known to be a copy.
    force = ["-f"] if is_refused_export(clone) else []
    git("rm", "-r", "-q", *force, "--ignore-unmatch", "--", ".", repo=clone)
    subprocess.run([exe("tar"), "-x", "-C", str(clone)], input=tar, check=True)
    for start in range(0, len(names), 200):
        git("add", "--", *names[start:start + 200], repo=clone)
    fresh_history_for_empty_remote(clone)
    short = git("rev-parse", "--short", "HEAD").strip()
    record = clone / ".git" / EXPORT_TREE
    if git("status", "--porcelain", "--untracked-files=no", repo=clone).strip():
        record.write_text(git("write-tree", repo=clone), encoding="utf-8")
        env = dict(os.environ, UBS_MODULE_TIMEOUT=str(EXPORT_SCAN_S - 60))
        done = subprocess.run([exe("git"), "-C", str(clone), "-c", "janitor.precommitUbsTimeout=" + str(EXPORT_SCAN_S), "commit", "-q", "-m", "chore: export source " + short], capture_output=True, text=True, env=env)
        if done.returncode:
            sys.exit("the commit of the export was refused; the next run can start from here:\n" + done.stdout + done.stderr)
        print("exported {} files from {}".format(len(names), short))
    else:
        print("the release clone already matches " + short)
    record.unlink(missing_ok=True)


def release_once(args):
    """One run of the release; its exit code and its log file."""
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
        dirty = uncommitted(repo)
        if dirty and not (repo == clone and is_refused_export(clone)):
            sys.exit("{} has uncommitted changes:\n{}".format(label, dirty))
    export_source(clone)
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
    return done.returncode, log


def validator_source():
    """The pinned address of the release validator. WHY read from publish.py: a pin of its own here would stay behind, and then this check would not be the one that blocks a release."""
    found = set(re.findall(r"git\+https://github\.com/Emasoft/claude-plugins-validation@v[\d.]+", (REPO / "scripts" / "publish.py").read_text(encoding="utf-8")))
    if len(found) != 1:
        sys.exit("publish.py names {} versions of the validator, expected one".format(len(found)))
    return found.pop()


def cmd_validate(args):
    """The two checks of a release that need no tests, on a throwaway export. WHY: land does not run them, and on 2026-12-24 a landed commit held four findings that would have stopped the release."""
    clone = Path(args.clone).resolve()
    if not (clone / ".git").is_dir():
        sys.exit("no release clone at {}; its workflows and changelog are part of what is checked; pass --clone DIR".format(clone))
    source = validator_source()
    place = Path(tempfile.mkdtemp(prefix="moddev-validate.")).resolve()
    try:
        # The clone first and the source over it, as a release does.
        for repo, words in ((clone, []), (REPO, ["--", ".", *(":(exclude)" + name for name in NOT_EXPORTED)])):
            tar = subprocess.run([exe("git"), "-C", str(repo), "archive", "--format=tar", "HEAD", *words], capture_output=True, check=True).stdout
            subprocess.run([exe("tar"), "-x", "-C", str(place)], input=tar, check=True)
        for name in ("hooks", "tests", "scripts", "README.md"):
            laid = Path(args.staged) / name if args.staged else None
            if laid and laid.is_dir():
                shutil.copytree(laid, place / name, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__"))
            elif laid and laid.is_file():
                shutil.copy2(laid, place / name)
        as_nobody = ("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=" + os.devnull, "-c", "commit.gpgsign=false")
        for words in (("init", "-q"), ("add", "."), (*as_nobody, "commit", "-q", "-m", "export")):
            git(*words, repo=place)

        def start(*words):
            return subprocess.Popen([exe("uvx"), "--from", source, "--with", "pyyaml", "cpv-remote-validate", *words], cwd=place, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

        # Both at once: each takes about a minute on a busy machine.
        runs = [("validator", start("plugin", ".", "--strict")), ("preflight", start("ci-preflight", "."))]
        folder = REPO / "reports_dev" / "moddev"
        folder.mkdir(parents=True, exist_ok=True)
        bad = 0
        for name, run in runs:
            said = run.communicate()[0]
            log = folder / "validate-{}.log".format(name)
            log.write_text(said, encoding="utf-8")
            bad |= run.returncode != 0
            print("{}: exit {}, full output: {}".format(name, run.returncode, log))
            print("\n".join("  " + line for line in said.splitlines() if re.match(r"\s*(?:SUMMARY|VERDICT|\[(?:CRITICAL|MAJOR|MINOR|NIT)\]|✗)", line)))
        return int(bad)
    finally:
        shutil.rmtree(place, ignore_errors=True)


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
    p = add("validate", cmd_validate)
    p.add_argument("staged", nargs="?")
    p.add_argument("--clone", default=str(REPO / "reports_dev" / "publish" / "jev-auto-allow"))
    p = add("release", cmd_release)
    p.add_argument("--publish", action="store_true")
    p.add_argument("--bump", choices=("patch", "minor", "major"), help="with --publish, force this version bump instead of publish.py's auto-detection")
    p.add_argument("--clone", default=str(REPO / "reports_dev" / "publish" / "jev-auto-allow"))
    p.add_argument("--when-calm", action="store_true", help="wait until the machine is calm, and run again after a run in which tests were only slow (up to {} runs in {} hours); no gate changes".format(CALM_RUNS, CALM_HOURS))
    p.add_argument("--load-limit", type=float, help="with --when-calm: the highest load to start at (default {} per core)".format(CALM_LOAD_PER_CORE))

    p.add_argument("--patience", type=float, default=PATIENCE_HOURS, help="with --when-calm: hours after which a quiet moment under {} per core is enough (default {})".format(QUIET_LOAD_PER_CORE, PATIENCE_HOURS))

    args = parser.parse_args()
    try:
        sys.exit(args.fn(args))
    except subprocess.CalledProcessError as error:
        sys.exit("{} failed:\n{}".format(" ".join(map(str, error.cmd)), error.stderr or ""))


if __name__ == "__main__":
    main()
