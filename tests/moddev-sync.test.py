#!/usr/bin/env python3
"""moddev.py release writes the published version back into the three source files and uv.lock, one commit each, and does nothing when they already match. Run: python3 tests/moddev-sync.test.py"""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "dev"))
import moddev  # noqa: E402

bad = []
env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}
os.environ.update(env)


def make(root, version):
    (root / ".claude-plugin").mkdir(parents=True, exist_ok=True)
    (root / ".claude-plugin" / "plugin.json").write_text(json.dumps({"name": "x", "version": version}, indent=2) + "\n")
    (root / "README.md").write_text("# x\n![Version](https://img.shields.io/badge/version-{}-blue)\nfoo version-9.9.9-blue\n".format(version))
    (root / "pyproject.toml").write_text('[project]\nname = "x"\nversion = "{}"\ndependencies = []\n'.format(version))


def commits(repo):
    return int(subprocess.run([moddev.exe("git"), "-C", str(repo), "rev-list", "--count", "HEAD"], capture_output=True, text=True, check=True).stdout)


def lock(repo):
    subprocess.run([moddev.exe("uv"), "lock", "--offline", "--directory", str(repo)], check=True, capture_output=True)


with tempfile.TemporaryDirectory() as tmp:
    repo, clone = Path(tmp) / "src", Path(tmp) / "clone"
    repo.mkdir()
    make(repo, "0.3.1")
    make(clone, "0.3.3")
    lock(repo)
    for step in (["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]):
        subprocess.run([moddev.exe("git"), "-C", str(repo), *step], check=True, capture_output=True)
    moddev.REPO = repo
    before = commits(repo)
    moddev.sync_source_version(clone)
    if commits(repo) - before != 4:
        bad.append("expected 4 commits, got {}".format(commits(repo) - before))
    if json.loads((repo / ".claude-plugin" / "plugin.json").read_text())["version"] != "0.3.3":
        bad.append("plugin.json not synced")
    readme = (repo / "README.md").read_text()
    if "badge/version-0.3.3-blue" not in readme or "foo version-9.9.9-blue" not in readme:
        bad.append("README badge not synced, or another version text was changed")
    if 'version = "0.3.3"' not in (repo / "pyproject.toml").read_text():
        bad.append("pyproject.toml not synced")
    if 'version = "0.3.3"' not in (repo / "uv.lock").read_text():
        bad.append("uv.lock not synced")
    again = commits(repo)
    moddev.sync_source_version(clone)
    if commits(repo) != again:
        bad.append("second run made commits")
    make(clone, "0.4")
    try:
        moddev.sync_source_version(clone)
        bad.append("an odd version did not stop the sync")
    except SystemExit:
        pass
print("1 scenario, 7 assertions, {} failed".format(len(bad)))
for line in bad:
    print("  " + line)
sys.exit(1 if bad else 0)
