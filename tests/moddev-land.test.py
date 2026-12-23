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
USED = "import { a } from \"../hooks/a.js\"\nconsole.log(a)\n"
BAD_TYPE = "import { a } from \"../hooks/a.js\"\nexport const b: string = a\n"
USELESS_ESCAPE = "import { a } from \"../hooks/a.js\"\nconsole.log(a, /[\\.]/)\n"
UNKNOWN_WORD = USED + "// a zqx" + "vkw word\n"
UNUSED = "import { a } from \"../hooks/a.js\"\nconsole.log(1)\n"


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
    git(repo, "init", "-q")
    git(repo, "config", "core.hooksPath", str(hooks))
    git(repo, "config", "commit.gpgsign", "false")
    git(repo, "add", ".")
    git(repo, "commit", "-q", "--no-verify", "-m", "init")
    moddev.REPO = repo
    staged = root / "staged"
    # As moddev.py stage does, the copy leaves out the spelling config.
    shutil.copytree(repo, staged, ignore=shutil.ignore_patterns(".git", ".cspell.json"))
    (staged / ".moddev-base").write_text(git(repo, "rev-parse", "HEAD"))
    return repo, staged


def land(staged, tests=()):
    return moddev.cmd_land(argparse.Namespace(staged=str(staged), tests=list(tests), message="m", no_cache=True, cache=None))


# The same landing as a command of its own, so that it can be stopped; the two paths are filled in below.
STOPPABLE = """import argparse, sys
from pathlib import Path
sys.path.insert(0, {tools!r})
import moddev
moddev.run_tests = lambda mod: (1, {{}})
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
    (Path(tmp) / "git-hooks" / "pre-commit").write_text("#!/bin/sh\n[ -n \"$OTHER\" ] && exit 0\nunset GIT_INDEX_FILE\necho x > '{0}/other.txt'\nexport OTHER=1\ngit -C '{0}' add other.txt\ngit -C '{0}' commit -q -m other -- other.txt\nexit 1\n".format(repo))
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    if land(staged) != 1:
        bad.append("a refused commit beside one of someone else did not return 1")
    if git(repo, "log", "-1", "--format=%s").strip() != "other" or git(repo, "status", "--porcelain") != "" or (repo / "tests" / "a.test.ts").read_text() != USED:
        bad.append("a commit of someone else made land leave its refused copy behind")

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
    for _ in range(600):
        if started.exists():
            break
        time.sleep(0.1)
    (repo / "tests" / "b.test.ts").write_text("// edited by someone\n")
    run.terminate()
    run.wait(60)
    if git(repo, "rev-parse", "HEAD") != head or (repo / "tests" / "a.test.ts").read_text() != USED:
        bad.append("a stopped land left its copy in the repository")
    if git(repo, "status", "--porcelain").split() != ["??", "tests/b.test.ts"] or (repo / "tests" / "b.test.ts").read_text() != "// edited by someone\n":
        bad.append("a stopped land touched a file that someone had edited, or left something staged")
    if (repo / ".git" / "moddev-land.index").exists() or list(repo.rglob("*.moddev-part")):
        bad.append("a stopped land left a file of its own behind")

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
print("9 scenarios, 35 assertions, {} failed".format(len(bad)))
for line in bad:
    print("  " + line)
sys.exit(1 if bad else 0)
