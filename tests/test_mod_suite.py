"""Run the mod tests (`claude plugin test`) and the snapshot test on real repositories under pytest, so the publish gate and CI run them.

scripts/publish.py is the CPV canon copy and runs only `pytest tests/`; this file is how the TypeScript tests of the
mod reach that gate. It fails, and never skips, when the claude command is missing or a mod test fails.
"""

import os
import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# WHY a copy of these parts and not the checkout: `claude plugin test` runs every *.test.ts below the folder it is
# given, ignored folders such as reports_dev/ included, so a leftover copy of a test there would run or fail here.
PARTS = ("hooks", "tests", "types")

# Only ends a hung run.
TIMEOUT_SECONDS = 1200


def summary_count(word: str, output: str) -> int | None:
    """The number on the summary line ` <n> <word>`, or None when the output has no such line."""
    found = re.search(rf"^ *(\d+) {word}$", output, re.MULTILINE)
    return int(found.group(1)) if found else None


def test_the_mod_tests_pass(tmp_path: Path) -> None:
    claude = shutil.which("claude")
    assert claude is not None, "the claude command is not on PATH: install Claude Code to run the mod tests"

    mod = tmp_path / "mod"
    (mod / ".claude-plugin").mkdir(parents=True)
    shutil.copy2(ROOT / ".claude-plugin" / "plugin.json", mod / ".claude-plugin" / "plugin.json")
    for part in PARTS:
        shutil.copytree(ROOT / part, mod / part, ignore=shutil.ignore_patterns("__pycache__"))

    # A home folder of its own: the run needs no login, and it must not read or write the settings of the developer.
    home = tmp_path / "home"
    (home / ".claude").mkdir(parents=True)
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(home),
        "CLAUDE_CONFIG_DIR": str(home / ".claude"),
        "DISABLE_AUTOUPDATER": "1",
    }
    run = subprocess.run(
        [claude, "plugin", "test", str(mod)],
        cwd=mod,
        env=env,
        capture_output=True,
        text=True,
        timeout=TIMEOUT_SECONDS,
        check=False,
    )
    output = run.stdout + run.stderr
    assert run.returncode == 0, output
    # A run that found no test must not count as a pass.
    assert (summary_count("pass", output) or 0) > 0, output
    assert summary_count("fail", output) == 0, output


def test_the_snapshot_works_on_real_repositories(tmp_path: Path) -> None:
    """The mod tests never run git, so only this one shows that the snapshot saves what it must."""
    shell = shutil.which("sh")
    assert shell is not None, "no sh on PATH"
    for program in ("git", "node"):
        assert shutil.which(program) is not None, f"no {program} on PATH"
    # WHY an environment of its own: inside a git hook the GIT_ variables name the repository that is being pushed.
    # WHY fewer files than by hand: the 20000 files only measure the time, and this runs several times in one release.
    env = {"PATH": os.environ["PATH"], "HOME": str(tmp_path), "TMPDIR": str(tmp_path), "SNAPSHOT_FILES": "1000"}
    run = subprocess.run(
        [shell, str(ROOT / "tests" / "snapshot-real.sh")],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=TIMEOUT_SECONDS,
        check=False,
    )
    output = run.stdout + run.stderr
    assert run.returncode == 0, output
    assert "all checks passed" in output, output
