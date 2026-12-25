#!/usr/bin/env python3
"""moddev.py validate runs both release checks on an export with the scratch files laid over it, takes their version from publish.py, and fails when one of them fails. No real validator runs here. Run: python3 tests/moddev-validate.test.py (needs git and tar)."""

import argparse
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "dev"))
import moddev  # noqa: E402

bad = []
PIN = "git+https://github.com/Emasoft/claude-plugins-validation@v1.2.3"
# Writes down what it was asked and what the export holds, and answers as told.
STAND_IN = """#!/bin/sh
for last in "$@"; do case "$last" in plugin|ci-preflight) name=$last;; esac; done
{ echo "$@"; cat hooks/a.ts README.md only-in-clone.txt; ls design 2>/dev/null; git status --porcelain; git log --format=%s; pwd; } > "$SEEN/$name"
echo "SUMMARY: made up"
[ "$name" != "$FAILS" ]
"""


def check(name, good):
    if not good:
        bad.append(name)
        print("BAD " + name)


def repository(place, files):
    for name, text in files.items():
        (place / name).parent.mkdir(parents=True, exist_ok=True)
        (place / name).write_text(text)
    for words in (["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=" + os.devnull, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]):
        subprocess.run([moddev.exe("git"), "-C", str(place), *words], check=True)
    return place


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    moddev.REPO = repository(root / "source", {"hooks/a.ts": "old hook\n", "README.md": "old readme\n", "scripts/publish.py": '"' + PIN + '"\n"' + PIN + '"\n', "design/card.md": "private card\n"})
    clone = repository(root / "clone", {"only-in-clone.txt": "from the clone\n", "hooks/a.ts": "older hook\n"})
    staged = root / "staged"
    (staged / "hooks").mkdir(parents=True)
    (staged / "hooks" / "a.ts").write_text("new hook\n")
    (root / "bin").mkdir()
    (root / "bin" / "uvx").write_text(STAND_IN)
    (root / "bin" / "uvx").chmod(0o755)
    (root / "seen").mkdir()
    os.environ.update({"PATH": str(root / "bin") + os.pathsep + os.environ["PATH"], "SEEN": str(root / "seen"), "FAILS": "none"})

    def validate(where):
        return moddev.cmd_validate(argparse.Namespace(staged=where and str(where), clone=str(clone)))

    check("two good checks give 0", validate(staged) == 0)
    for name in ("plugin", "ci-preflight"):
        seen = (root / "seen" / name).read_text()
        check(name + " ran with the version of publish.py", PIN in seen)
        check(name + " saw the scratch hook, the readme of the source and the file of the clone", "new hook\nold readme\nfrom the clone\n" in seen)
        check(name + " saw no card, on a clean commit", "card.md" not in seen and "\nexport\n" in seen)
    check("the export is gone afterwards", not Path(seen.splitlines()[-1]).exists())
    validate(None)
    check("without a scratch copy the source itself is checked", "old hook\n" in (root / "seen" / "plugin").read_text())
    for name in ("plugin", "ci-preflight"):
        os.environ["FAILS"] = name
        check("a failed " + name + " gives 1", validate(staged) == 1)
    (moddev.REPO / "scripts" / "publish.py").write_text('"' + PIN + '"\n"' + PIN + '4"\n')
    try:
        validate(staged)
        check("two versions in publish.py stop it", False)
    except SystemExit as stop:
        check("two versions in publish.py stop it, with the reason", "2 versions" in str(stop))

print("{} failed".format(len(bad)))
sys.exit(1 if bad else 0)
