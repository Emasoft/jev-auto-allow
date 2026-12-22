#!/usr/bin/env python3
"""moddev.py land stops before copying when the staged files hold an unused name, a useless escape, an unknown word or a type error, reports a refused commit without a traceback, and lands a clean change. Run: python3 tests/moddev-land.test.py (needs git, oxlint, cspell and tsc)."""

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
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


def land(staged):
    return moddev.cmd_land(argparse.Namespace(staged=str(staged), tests=[], message="m", no_cache=True, cache=None))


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
    if land(staged) != 1:
        bad.append("a refused commit did not return 1")
    if git(repo, "rev-parse", "HEAD") != head:
        bad.append("a refused commit moved HEAD")
    # WHY this pins the defect of issue 78 (TRDD-3B9AVDVS): a refused commit leaves the copied file staged. Change this assertion when that card is fixed.
    if git(repo, "status", "--porcelain").strip() != "M  tests/a.test.ts":
        bad.append("after a refused commit the copied file is not the only staged change")

with tempfile.TemporaryDirectory() as tmp:
    repo, staged = setup(Path(tmp), 0)
    head = git(repo, "rev-parse", "HEAD")
    (staged / "tests" / "a.test.ts").write_text(USED + "// changed\n")
    if land(staged) != 0:
        bad.append("a clean change did not land")
    # hooks/own-words.ts holds a word that the config allows in that file only, by a path that counts from the folder of the config.
    if git(repo, "rev-parse", "HEAD~1") != head or git(repo, "status", "--porcelain") != "":
        bad.append("a clean change did not make exactly one commit with a clean tree")
print("6 scenarios, 17 assertions, {} failed".format(len(bad)))
for line in bad:
    print("  " + line)
sys.exit(1 if bad else 0)
