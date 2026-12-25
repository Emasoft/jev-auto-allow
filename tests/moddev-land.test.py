#!/usr/bin/env python3
"""moddev.py land stops before copying when the staged files hold an unused name, a useless escape, an unknown word or a type error, or when a named test file does not exist, leaves the repository as it was when the commit is refused or the command is stopped, and lands a clean change. Run: python3 tests/moddev-land.test.py (needs git, oxlint, cspell and tsc)."""

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "dev"))
import moddev  # noqa: E402

bad = []
os.environ.update({"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"})
# The mod tests are not what is checked here; land only needs their result.
moddev.run_tests = lambda mod: (1, {})
# The real bug scan takes minutes; its own scenario below runs it against a stand-in.
bug_scan = moddev.bug_scan
moddev.bug_scan = lambda staged, names: None
USED = "import { a } from \"../hooks/a.js\"\nconsole.log(a)\n"
BAD_TYPE = "import { a } from \"../hooks/a.js\"\nexport const b: string = a\n"
USELESS_ESCAPE = "import { a } from \"../hooks/a.js\"\nconsole.log(a, /[\\.]/)\n"
UNKNOWN_WORD = USED + "// a zqx" + "vkw word\n"
UNUSED = "import { a } from \"../hooks/a.js\"\nconsole.log(1)\n"


def wait_for(sign, run):
    """Wait until the running command has made the file sign, or has ended without it; the checks after it tell which. The limit judges no speed: it ends a command that hangs, first with the signal on which a landing ends its own programs and cleans up."""
    until = time.monotonic() + 1200
    while not sign.exists() and run.poll() is None:
        if time.monotonic() > until:
            bad.append("a landing hung: no {} after 20 minutes".format(sign.name))
            run.terminate()
            try:
                run.wait(60)
            except subprocess.TimeoutExpired:
                run.kill()
            return
        time.sleep(0.1)


def git(repo, *words):
    return subprocess.run([moddev.exe("git"), "-C", str(repo), *words], capture_output=True, text=True, check=True).stdout


def setup(root, hook_exit):
    hooks = root / "git-hooks"
    hooks.mkdir()
    (hooks / "pre-commit").write_text("#!/bin/sh\nexit {}\n".format(hook_exit))
    (hooks / "pre-commit").chmod(0o755)
    repo = root / "src"
    for part in ("hooks", "tests", ".claude-plugin"):
        (repo / part).mkdir(parents=True)
    (repo / "hooks" / "a.ts").write_text("export const a = 1\n")
    (repo / "tests" / "a.test.ts").write_text(USED)
    (repo / ".claude-plugin" / "plugin.json").write_text("{\"name\": \"x\"}\n")
    (repo / ".cspell.json").write_text("{\"version\": \"0.2\", \"overrides\": [{\"filename\": \"hooks/own-words.ts\", \"words\": [\"zqx" + "vkw\"]}]}\n")
    (repo / "hooks" / "own-words.ts").write_text("export const c = 1 // a zqx" + "vkw word\n")
    # The two config files the type check reads; the real ones name type packages that are not here.
    (repo / ".claude-plugin" / "types").mkdir()
    (repo / ".claude-plugin" / "types" / "tsconfig.json").write_text("{\"compilerOptions\": {\"strict\": true, \"module\": \"esnext\", \"moduleResolution\": \"bundler\", \"types\": []}}\n")
    (repo / "tsconfig.json").write_text("{\"extends\": \"./.claude-plugin/types/tsconfig.json\", \"compilerOptions\": {\"lib\": [\"es2024\", \"dom\"]}}\n")
    (repo / ".gitignore").write_text("reports_dev/\n")
    git(repo, "init", "-q")
    git(repo, "config", "core.hooksPath", str(hooks))
    git(repo, "config", "commit.gpgsign", "false")
    git(repo, "add", ".")
    git(repo, "commit", "-q", "--no-verify", "-m", "init")
    moddev.REPO = repo
    staged = root / "staged"
    # As moddev.py stage does, the copy leaves out the spelling config.
    shutil.copytree(repo, staged, ignore=shutil.ignore_patterns(".git", ".gitignore", ".cspell.json"))
    (staged / ".moddev-base").write_text(git(repo, "rev-parse", "HEAD"))
    return repo, staged


def land(staged, tests=()):
    return moddev.cmd_land(argparse.Namespace(staged=str(staged), tests=list(tests), message="m", no_cache=True, cache=None))


# The same landing as a command of its own, so that it can be stopped; the two paths are filled in below.
STOPPABLE = """import argparse, sys
from pathlib import Path
sys.path.insert(0, {tools!r})
import moddev
moddev.run_tests = lambda mod: (1, {{}})\nmoddev.bug_scan = lambda staged, names: None
moddev.REPO = Path({repo!r})
sys.exit(moddev.cmd_land(argparse.Namespace(staged={staged!r}, tests=[], message="m", no_cache=True, cache=None)))
"""


with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    head = git(repo, "rev-parse", "HEAD")
    (staged / "tests" / "a.test.ts").write_text(UNUSED + "// changed\n")
    try:
        land(staged)
        bad.append("an unused import did not stop land")
    except SystemExit as stop:
        if "unused names" not in str(stop):
            bad.append("land stopped for another reason: {}".format(stop))
    if git(repo, "rev-parse", "HEAD") != head or git(repo, "status", "--porcelain") != "" or (repo / "tests" / "a.test.ts").read_text() != USED:
        bad.append("the repository changed although land stopped before copying")

with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    head = git(repo, "rev-parse", "HEAD")
    (staged / "tests" / "a.test.ts").write_text(USELESS_ESCAPE)
    try:
        land(staged)
        bad.append("a useless escape did not stop land")
    except SystemExit as stop:
        if "no-useless-escape" not in str(stop):
            bad.append("land stopped for another reason than the useless escape: {}".format(stop))
    if git(repo, "rev-parse", "HEAD") != head or git(repo, "status", "--porcelain") != "":
        bad.append("the repository changed although land stopped on a useless escape")

with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    head = git(repo, "rev-parse", "HEAD")
    (staged / "tests" / "a.test.ts").write_text(UNKNOWN_WORD)
    try:
        land(staged)
        bad.append("an unknown word did not stop land")
    except SystemExit as stop:
        if "zqx" + "vkw" not in str(stop):
            bad.append("land stopped for another reason than the unknown word: {}".format(stop))
    if git(repo, "rev-parse", "HEAD") != head or git(repo, "status", "--porcelain") != "":
        bad.append("the repository changed although land stopped on an unknown word")

with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    head = git(repo, "rev-parse", "HEAD")
    (staged / "tests" / "a.test.ts").write_text(BAD_TYPE)
    try:
        land(staged)
        bad.append("a type error did not stop land")
    except SystemExit as stop:
        if "type errors" not in str(stop):
            bad.append("land stopped for another reason than the type error: {}".format(stop))
    if git(repo, "rev-parse", "HEAD") != head or git(repo, "status", "--porcelain") != "":
        bad.append("the repository changed although land stopped on a type error")

with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 1)
    head = git(repo, "rev-parse", "HEAD")
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    (staged / "tests" / "b.test.ts").write_text(USED + "// new\n")
    if land(staged) != 1:
        bad.append("a refused commit did not return 1")
    if git(repo, "rev-parse", "HEAD") != head:
        bad.append("a refused commit moved HEAD")
    # Issue 78 (TRDD-3B9AVDVS): nothing of the refused change stays, a new file neither, and the staged copy still holds it.
    if git(repo, "status", "--porcelain") != "" or (repo / "tests" / "a.test.ts").read_text() != USED or (repo / "tests" / "b.test.ts").exists():
        bad.append("after a refused commit the repository is not as it was")
    if not (staged / "tests" / "b.test.ts").is_file():
        bad.append("after a refused commit the staged copy lost a file")
    # The hook lets it through now: the same staged copy lands in one commit, both files in it.
    (Path(tmp) / "git-hooks" / "pre-commit").write_text("#!/bin/sh\nexit 0\n")
    if land(staged) != 0:
        bad.append("after a refused commit the next land did not work")
    if git(repo, "rev-parse", "HEAD~1").strip() != head.strip() or git(repo, "status", "--porcelain") != "" or git(repo, "show", "--name-only", "--format=", "HEAD").split() != ["tests/a.test.ts", "tests/b.test.ts"]:
        bad.append("the next land did not make one clean commit of both files")

# Someone else commits while the hook runs, and then the hook refuses.
with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    (Path(tmp) / "git-hooks" / "pre-commit").write_text("#!/bin/sh\n[ -n \"$OTHER\" ] && exit 0\nunset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE\necho x > '{0}/other.txt'\nexport OTHER=1\ngit -C '{0}' add other.txt\ngit -C '{0}' commit -q -m other -- other.txt\nexit 1\n".format(repo))
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    if land(staged) != 1:
        bad.append("a refused commit beside one of someone else did not return 1")
    if git(repo, "log", "-1", "--format=%s").strip() != "other" or git(repo, "status", "--porcelain") != "" or (repo / "tests" / "a.test.ts").read_text() != USED:
        bad.append("a commit of someone else made land leave its refused copy behind")

# Someone else commits another file while the hook runs, and the hook lets the landing through.
MEANWHILE = "#!/bin/sh\n[ -n \"$OTHER\" ] && exit 0\ngit diff --cached --name-only > '{1}/checked'\nunset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE\ngit -C '{0}' status --porcelain > '{1}/seen'\nexport OTHER=1\n{2}\nexit 0\n"
with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    (Path(tmp) / "git-hooks" / "pre-commit").write_text(MEANWHILE.format(repo, tmp, "echo x > '{0}/other.txt'; git -C '{0}' add other.txt; git -C '{0}' commit -q -m other -- other.txt".format(repo)))
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    if land(staged) != 0:
        bad.append("a commit of someone else on another file stopped the landing")
    if git(repo, "log", "-2", "--format=%s").split() != ["m", "other"] or git(repo, "status", "--porcelain") != "" or (repo / "tests" / "a.test.ts").read_text() != USED + "// changed\n" or not (repo / "other.txt").is_file():
        bad.append("beside a commit of someone else the landing did not make one clean commit on top of it")
    if (Path(tmp) / "seen").read_text() != "":
        bad.append("while the hook ran, the folder of the repository held files of the landing")
    if (Path(tmp) / "checked").read_text().split() != ["tests/a.test.ts"]:
        bad.append("the hook did not see the file that lands")

# Someone else commits a hooks file meanwhile: the two changes were never tested together.
with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    (Path(tmp) / "other-version").write_text((repo / "hooks" / "own-words.ts").read_text() + "// more\n")
    (Path(tmp) / "git-hooks" / "pre-commit").write_text(MEANWHILE.format(repo, tmp, "cp '{1}/other-version' '{0}/hooks/own-words.ts'; git -C '{0}' commit -q -m other -- hooks/own-words.ts".format(repo, tmp)))
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    if land(staged) != 1:
        bad.append("a landing beside a commit under hooks/ did not return 1")
    if git(repo, "log", "-1", "--format=%s").strip() != "other" or git(repo, "status", "--porcelain") != "" or (repo / "tests" / "a.test.ts").read_text() != USED or not (repo / "hooks" / "own-words.ts").read_text().endswith("// more\n"):
        bad.append("a landing beside a commit under hooks/ changed the repository")

# Someone edits the same file meanwhile, without a commit; and a killed run has left its worktree behind.
with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    head = git(repo, "rev-parse", "HEAD")
    git(repo, "worktree", "add", "-q", "--detach", str(repo / "reports_dev" / "moddev" / "land-tree"), "HEAD")
    (Path(tmp) / "other-version").write_text(USED + "// mine\n")
    (Path(tmp) / "git-hooks" / "pre-commit").write_text(MEANWHILE.format(repo, tmp, "cp '{1}/other-version' '{0}/tests/a.test.ts'".format(repo, tmp)))
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    if land(staged) != 1:
        bad.append("a landing over an edit of someone else did not return 1")
    if git(repo, "rev-parse", "HEAD") != head or (repo / "tests" / "a.test.ts").read_text() != USED + "// mine\n":
        bad.append("a landing touched a file that someone else was editing")
    if git(repo, "worktree", "list").count("\n") != 1:
        bad.append("a landing left a worktree behind")

# Someone else commits a hooks file while the tests run; and the record of another worktree whose folder is gone survives a landing.
with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    git(repo, "worktree", "add", "-q", "-b", "other-work", str(Path(tmp) / "elsewhere"))
    shutil.rmtree(Path(tmp) / "elsewhere")
    (staged / "hooks" / "a.ts").write_text("export const a = 2\n")
    quick = moddev.run_tests

    def slow_tests(mod):
        (repo / "hooks" / "a.ts").write_text("export const a = 3\n")
        git(repo, "commit", "-q", "-m", "other", "--", "hooks/a.ts")
        return 1, {}

    moddev.run_tests = slow_tests
    if land(staged) != 1:
        bad.append("a landing after a commit made during the tests did not return 1")
    moddev.run_tests = quick
    if git(repo, "log", "-1", "--format=%s").strip() != "other" or (repo / "hooks" / "a.ts").read_text() != "export const a = 3\n":
        bad.append("a landing reverted a commit made during the tests")
    (staged / ".moddev-base").write_text(git(repo, "rev-parse", "HEAD"))
    if land(staged) != 0 or "elsewhere" not in git(repo, "worktree", "list"):
        bad.append("a landing failed beside the record of another worktree, or dropped it")

# The command is stopped while the commit hook runs, and someone edits one of the copies meanwhile.
with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    head = git(repo, "rev-parse", "HEAD")
    started = Path(tmp) / "started"
    (Path(tmp) / "git-hooks" / "pre-commit").write_text("#!/bin/sh\ntouch '{}'\nsleep 30\n".format(started))
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    (staged / "tests" / "b.test.ts").write_text(USED + "// new\n")
    script = Path(tmp) / "stoppable.py"
    script.write_text(STOPPABLE.format(tools=str(Path(moddev.__file__).parent), repo=str(repo), staged=str(staged)))
    run = subprocess.Popen([sys.executable, str(script)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    wait_for(started, run)
    (repo / "tests" / "b.test.ts").write_text("// edited by someone\n")
    run.terminate()
    run.wait(60)
    if git(repo, "rev-parse", "HEAD") != head or (repo / "tests" / "a.test.ts").read_text() != USED:
        bad.append("a stopped land left its copy in the repository")
    if git(repo, "status", "--porcelain").split() != ["??", "tests/b.test.ts"] or (repo / "tests" / "b.test.ts").read_text() != "// edited by someone\n":
        bad.append("a stopped land touched a file that someone had edited, or left something staged")
    if (repo / "reports_dev" / "moddev" / "land-tree").exists() or git(repo, "worktree", "list").count("\n") != 1:
        bad.append("a stopped land left a file of its own behind")

# The command is stopped right after the branch has moved: it must not say that no commit was made.
with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    (Path(tmp) / "git-hooks" / "post-merge").write_text("#!/bin/sh\ntouch '{}/moved'\nsleep 30\n".format(tmp))
    (Path(tmp) / "git-hooks" / "post-merge").chmod(0o755)
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    script = Path(tmp) / "stoppable.py"
    script.write_text(STOPPABLE.format(tools=str(Path(moddev.__file__).parent), repo=str(repo), staged=str(staged)))
    run = subprocess.Popen([sys.executable, str(script)], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    wait_for(Path(tmp) / "moved", run)
    run.terminate()
    said = run.communicate(timeout=60)[0]
    if git(repo, "log", "-1", "--format=%s").strip() != "m" or "no commit was made" in said or "HEAD holds the files" not in said:
        bad.append("a landing stopped after the branch had moved said that no commit was made")

with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    head = git(repo, "rev-parse", "HEAD")
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    if land(staged) != 0:
        bad.append("a clean change did not land")
    # hooks/own-words.ts holds a word that the config allows in that file only, by a path that counts from the folder of the config.
    if git(repo, "rev-parse", "HEAD~1") != head or git(repo, "status", "--porcelain") != "":
        bad.append("a clean change did not make exactly one commit with a clean tree")
# Issue 91: a name beside a real one that no test of the mod has. A .py test exists, but the runner of the mod does not run it.
with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    head = git(repo, "rev-parse", "HEAD")
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    (staged / "tests" / "b.test.py").write_text("print(1)\n")
    ran = []
    moddev.run_tests = lambda mod: ran.append(mod) or (1, {})
    for wrong in ("tests/none.test.ts", "tests/b.test.py"):
        for name, call in (("land", lambda names: land(staged, names)), ("test", lambda names: moddev.cmd_test(argparse.Namespace(dir=staged, files=names)))):
            try:
                call(["tests/a.test.ts", wrong])
                bad.append("{} accepted {}".format(name, wrong))
            except SystemExit as stop:
                if wrong not in str(stop) or "a.test.ts" in str(stop):
                    bad.append("{} stopped for another reason than {}: {}".format(name, wrong, stop))
    if ran or git(repo, "rev-parse", "HEAD") != head or git(repo, "status", "--porcelain") != "":
        bad.append("something ran or the repository changed although a named test file does not exist")
    (staged / "tests" / "b.test.py").unlink()
    if land(staged, ["tests/a.test.ts"]) or len(ran) != 1 or git(repo, "rev-parse", "HEAD~1") != head:
        bad.append("a landing with one existing test name failed")
# The bug scan runs from the repository on the files of the copy, before anything is committed; a finding, a scan that broke off and a file it left out each stop the landing.
SCANNER = "#!/bin/sh\npwd > '{0}/scan-place'\necho \"$2\" > '{0}/scan-files'\n/usr/bin/env | grep -c '^GIT_' > '{0}/scan-git'\necho '[critical] made up'\necho \"Files: $FILES_SEEN\"\nexit $SCAN_EXIT\n"
for name, code, count in (("a finding", "1", "1"), ("a scan that broke off", "2", "1"), ("a file that the scanner left out", "0", "0"), ("a script without an ending", "0", "1"), ("a clean scan", "0", "1")):
    with tempfile.TemporaryDirectory() as tmp:
        repo, staged = setup(Path(tmp), 0)
        programs = Path(tmp) / "programs"
        programs.mkdir()
        (programs / "ubs").write_text(SCANNER.format(tmp))
        (programs / "ubs").chmod(0o755)
        usual_path, moddev.bug_scan = os.environ["PATH"], bug_scan
        os.environ.update({"PATH": str(programs) + os.pathsep + usual_path, "SCAN_EXIT": code, "FILES_SEEN": count})
        head = git(repo, "rev-parse", "HEAD")
        (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
        if name.startswith("a script"):
            (staged / "tests" / "helper").write_text("#!/bin/sh\nexit 0\n")
        try:
            said = "landed" if land(staged) == 0 else "refused"
        except SystemExit as stop:
            said = str(stop)
        os.environ["PATH"], moddev.bug_scan = usual_path, lambda staged, names: None
        moved = git(repo, "rev-parse", "HEAD") != head or git(repo, "status", "--porcelain") != ""
        if name == "a clean scan":
            if said != "landed" or not moved:
                bad.append("a clean bug scan did not let the landing through: " + said)
            if not (Path(tmp) / "scan-place").exists():
                bad.append("the bug scan did not run")
            elif (Path(tmp) / "scan-place").read_text().strip() != str(repo.resolve()) or (Path(tmp) / "scan-files").read_text().strip() != str(staged.resolve() / "tests" / "a.test.ts"):
                bad.append("the bug scan did not run from the repository on the file of the copy")
            elif (Path(tmp) / "scan-git").read_text().strip() != "0":
                bad.append("the bug scan was handed git settings")
        elif "nothing committed" not in said or moved:
            bad.append(name + " did not stop the landing: " + said)

# Someone else changes the types that the tests load: the two changes were never tested together.
with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    (repo / "types").mkdir()
    (Path(tmp) / "other-version").write_text("export type Word = string\n")
    (Path(tmp) / "git-hooks" / "pre-commit").write_text(MEANWHILE.format(repo, tmp, "cp '{1}/other-version' '{0}/types/word.ts'; git -C '{0}' add types; git -C '{0}' commit -q -m other -- types".format(repo, tmp)))
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    if land(staged) != 1 or git(repo, "log", "-1", "--format=%s").strip() != "other":
        bad.append("a landing beside a commit under types/ was not stopped")

print("{} failed".format(len(bad)))
for line in bad:
    print("  " + line)
sys.exit(1 if bad else 0)
