#!/usr/bin/env python3
"""moddev.py release puts the files into the release clone and commits them there. After a refused commit the next run goes on, but only over exactly that export (issue 126). Works on two throwaway repositories. Run: python3 tests/moddev-export.test.py"""

import contextlib
import io
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "dev"))
import moddev  # noqa: E402

bad = []


def check(name, got, want):
    print("{} {}".format("ok  " if got == want else "BAD ", name))
    if got != want:
        bad.append(name)
        print("     got {!r}, want {!r}".format(got, want))


def git(repo, *words):
    return subprocess.run([moddev.exe("git"), "-C", str(repo), *words], capture_output=True, text=True, check=True).stdout.strip()


def export():
    """The printed text of one export, or the text it stopped with."""
    said = io.StringIO()
    try:
        with contextlib.redirect_stdout(said):
            moddev.export_source(clone)
    except SystemExit as stop:
        return "stopped: " + str(stop)
    except subprocess.CalledProcessError as error:
        return "git refused: " + error.cmd[3]
    return said.getvalue().strip()


def release():
    """How release_once ends for the clone as it is, up to the export."""
    reached = []
    real, moddev.export_source = moddev.export_source, lambda to: reached.append(to) or sys.exit("export reached")
    try:
        moddev.release_once(type("Args", (), {"bump": None, "publish": False, "clone": str(clone)}))
    except SystemExit as stop:
        return str(stop).split("\n")[0]
    finally:
        moddev.export_source = real


with tempfile.TemporaryDirectory() as folder:
    # No hooks and no settings of this machine.
    os.environ.update({"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
    source, clone = Path(folder).resolve() / "source", Path(folder).resolve() / "clone"
    for repo in (source, clone):
        repo.mkdir()
        git(repo, "init", "-q", "-b", "main")
        git(repo, "config", "user.name", "t")
        git(repo, "config", "user.email", "t@example.invalid")
    (source / "design").mkdir()
    for name, text in (("a.txt", "one\n"), ("old.txt", "old\n"), ("design/card.md", "private\n")):
        (source / name).write_text(text)
    git(source, "add", "--", "a.txt", "old.txt", "design/card.md")
    git(source, "commit", "-q", "-m", "first")
    moddev.REPO = source
    moddev.spell_check = lambda root, names, stopped: None
    moddev.fresh_history_for_empty_remote = lambda to: None

    check("the first export is committed", export().split(" from ")[0], "exported 2 files")
    check("the private folder stays out", git(clone, "ls-files").split(), ["a.txt", "old.txt"])

    (source / "a.txt").write_text("two\n")
    (source / "new.txt").write_text("new\n")
    git(source, "rm", "-q", "old.txt")
    git(source, "add", "--", "a.txt", "new.txt")
    git(source, "commit", "-q", "-m", "second")
    hook = clone / ".git" / "hooks" / "pre-commit"
    hook.parent.mkdir(exist_ok=True)
    hook.write_text('#!/bin/sh\necho "limits $(git config janitor.precommitUbsTimeout) $UBS_MODULE_TIMEOUT"\nexit 1\n')
    hook.chmod(0o755)
    before = git(clone, "rev-parse", "HEAD")
    said = export()
    check("a refused commit stops the run", (said.startswith("stopped: the commit of the export was refused"), git(clone, "rev-parse", "HEAD")), (True, before))
    check("the hook and the scanner inside it get the longer limits", "limits 3600 3540" in said, True)
    check("the clone is known to hold that export", moddev.is_refused_export(clone), True)
    check("so the next run goes on", release(), "export reached")

    (clone / "a.txt").write_text("by hand\n")
    check("a changed file stops the next run", (moddev.is_refused_export(clone), release()), (False, "the release clone has uncommitted changes:"))
    git(clone, "add", "--", "a.txt")
    check("also when the change is staged", (moddev.is_refused_export(clone), release()), (False, "the release clone has uncommitted changes:"))
    check("and an export over it is refused and leaves the file", (export(), (clone / "a.txt").read_text()), ("git refused: rm", "by hand\n"))
    (clone / "a.txt").write_text("two\n")
    git(clone, "add", "--", "a.txt")

    (source / "a.txt").write_text("three\n")
    git(source, "commit", "-q", "-m", "third", "--", "a.txt")
    check("a newer commit of the source does not matter", moddev.is_refused_export(clone), True)
    hook.unlink()
    check("the next export replaces the refused one", export().split(" from ")[0], "exported 2 files")
    check("the clone holds the newest files and nothing else", ({n: (clone / n).read_text() for n in git(clone, "ls-files").split()}, git(clone, "status", "--porcelain")), ({"a.txt": "three\n", "new.txt": "new\n"}, ""))
    check("nothing is left to go on from", ((clone / ".git" / moddev.EXPORT_TREE).exists(), moddev.is_refused_export(clone)), (False, False))
    check("the same source again changes nothing", export().startswith("the release clone already matches"), True)
    (clone / "a.txt").write_text("by hand\n")
    check("without a refused export every change stops the run", release(), "the release clone has uncommitted changes:")

print("\n{} wrong".format(len(bad)))
sys.exit(1 if bad else 0)
