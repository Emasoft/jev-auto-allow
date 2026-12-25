#!/usr/bin/env python3
"""moddev.py release --when-calm waits for a calm machine, runs again only after a run in which tests were just slow, and stops on anything else. No release runs here. Run: python3 tests/moddev-release.test.py"""

import argparse
import contextlib
import io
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


SLOW = "E     (fail) a slow one [5374.57ms]\nE       Error: timed out after 5000 ms\n"
SPEED = "E     (fail) long input, in linear time [98000.00ms]\nE       AssertionError: expect(received).toBeLessThan()\n"
WRONG = "E     (fail) a wrong answer [3.10ms]\nE       AssertionError: expect(received).toBe()\nE\nE\n"
CUT = "E     (fail) the file ran to its end [1.00ms]\nE       Error: a call was left over\nE\nE\n"
NAMES = {"long input, in linear time"}
for name, log, want in (
    ("a test over the limit is slow", SLOW, (1, [], 0)),
    ("a test over a longer limit of its own is slow", SLOW.replace("5000 ms", "120000 ms"), (1, [], 0)),
    ("a wrong answer that quotes a time-out is not", WRONG + "E       Received: \"Error: timed out after 5000 ms\"\n", (0, ["a wrong answer"], 0)),
    ("a speed test by its exact name is slow", SPEED, (1, [], 0)),
    ("a wrong answer is not", WRONG, (0, ["a wrong answer"], 0)),
    ("a wrong answer right before a slow test is not", WRONG + SLOW, (1, ["a wrong answer"], 0)),
    ("a wrong answer with a short text right before a slow test is not", "(fail) a wrong answer [3.10ms]\n  AssertionError\n" + SLOW, (1, ["a wrong answer"], 0)),
    ("a file cut short beside a slow test is slowness, and counted", "E     tests/a.test.ts:\n" + SLOW + CUT + CUT, (1, [], 2)),
    ("a file cut short in another file than the slow test is not", "E     tests/a.test.ts:\n" + SLOW + "E     tests/b.test.ts:\n" + CUT, (1, ["the file ran to its end (tests/b.test.ts)"], 0)),
    ("a test whose helper ran past the budget of the kit is slow", "E     (fail) a saved wait [80022.34ms]\nE       AssertionError: expect(received).toBe()\nE\nE       Expected: 2\nE\nE         test's clock.every hook was skipped: test: exceeded 40000ms budget\n", (1, [], 0)),
    ("the text of a passed test after a wrong answer is not read", "(fail) a wrong answer [3.10ms]\n(pass) x [1ms]\n  timed out after 5000 ms\n", (0, ["a wrong answer"], 0)),
    ("a file cut short alone is not", CUT, (0, ["the file ran to its end ()"], 0)),
    ("a log without failed tests", "[5/15] validator\n", (0, [], 0)),
):
    check(name, moddev.failed_tests(log, NAMES), want)
check("another test with a word of a speed test in its name is not slow", moddev.failed_tests(SPEED, {"linear"}), (0, ["long input, in linear time"], 0))
check("the names come from the test files", {"C1: the mention scan is linear on long text", "issue 100: many nested pairs are judged fast"} <= moddev.speed_test_names(Path(__file__).resolve().parent), True)


def wait(loads, limit=100, end=10**5, dirty=(), quiet=0, patience=0):
    changes = iter(dirty)
    now, looks = [0], iter(loads)
    last = [None]

    def load():
        last[0] = next(looks, last[0])
        return last[0] if isinstance(last[0], tuple) else (last[0], last[0], last[0])

    def sleep(seconds):
        now[0] += seconds

    # A look gives a text, takes a number of seconds, or fails.
    def look():
        found = next(changes, "")
        if isinstance(found, BaseException):
            raise found
        if isinstance(found, int):
            now[0] += found
            return ""
        return found

    try:
        return moddev.wait_for_calm(limit, end, quiet, patience, load, sleep, lambda: now[0], look), now[0]
    except SystemExit as stop:
        return str(stop), now[0]


check("a calm machine is seen after ten looks", wait([50]), (True, 270))
check("one busy look starts the count again", wait([50] * 9 + [150] + [50]), (True, 570))
check("a machine at the limit is not calm", wait([100], end=3000), (False, 3000))
check("the 5 minute load counts too", wait([(50, 111, 50)], end=3000), (False, 3000))
check("a tenth more over 5 minutes is still calm", wait([(50, 109, 50)], end=3000), (True, 270))
check("uncommitted changes are waited for, not the end of it", wait([50], dirty=[" M a", " M a"]), (True, 330))

# Ten looks take 270 s, and after a failed or a long look ten more are needed, 300 s later.
BROKEN = subprocess.CalledProcessError(128, ["git", "status"], stderr="fatal: Unable to read current working directory: Interrupted system call\n")
check("a failed look for changes is made again, after a new count of the calm", wait([50], dirty=[BROKEN]), (True, 270 + 300))
check("also when git does not start, takes too long or is not found", wait([50], dirty=[OSError("Interrupted system call"), subprocess.TimeoutExpired(["git", "status"], 300), SystemExit("git is not on PATH")]), (True, 270 + 3 * 300))
check("five failed looks in a row do not end the wait", wait([50], dirty=[BROKEN] * 5), (True, 270 + 5 * 300))
check("a good look between failed ones starts their count again", wait([50], dirty=[BROKEN] * 5 + [" M a"] + [BROKEN] * 5), (True, 270 + 5 * 300 + 30 + 5 * 300))
answer, at = wait([50], dirty=[BROKEN] * 9)
check("the sixth ends it and says why", (str(answer).startswith("gave up after 6 failed or slow looks") and "Interrupted system call" in str(answer), at), (True, 270 + 5 * 300))
check("after a look that hung the calm is counted again", wait([50], dirty=[900]), (True, 270 + 900 + 300))
said = io.StringIO()
with contextlib.redirect_stdout(said):
    late = wait([50], dirty=[900, 900, 900])
check("every look that hung is told, also with the same reason", (late, said.getvalue().count("took too long")), ((True, 270 + 3 * (900 + 300)), 3))
answer, at = wait([50], dirty=[900] * 9)
check("six hung looks end the wait too", (str(answer).startswith("gave up after 6 failed or slow looks"), at), (True, 270 + 5 * (900 + 300) + 900))
check("a look of some seconds is no reason for that", wait([50], dirty=[20]), (True, 290))

check("a quiet moment does not count before the patience is over", wait([150], end=3000, quiet=160, patience=3600), (False, 3000))
check("after it, ten looks at the lowest load are enough", wait([150], quiet=160, patience=3600), (True, 3600 + 270))
check("not above the cap", wait([170], end=9000, quiet=160, patience=3600), (False, 9000))
check("not while the load rises", wait([(159, 150, 150)], end=9000, quiet=160, patience=3600), (False, 9000))
check("not when it was clearly lower before", wait([120] * 9 + [150], end=9000, quiet=160, patience=3600), (False, 9000))
check("a busy look starts the count again there too", wait([150] * 5 + [300] + [150], quiet=160), (True, 6 * 30 + 270))


def run(results, calm=True):
    """The exit code of release_when_calm and how many runs it made, for a list of (exit code, log text)."""
    made = []
    with tempfile.TemporaryDirectory() as folder:
        def once(args):
            code, text = results[len(made)]
            log = Path(folder) / str(len(made))
            log.write_text(text)
            made.append(code)
            return code, log
        moddev.release_once = once
        moddev.wait_for_calm = lambda limit, end, quiet, patience: calm
        return moddev.release_when_calm(argparse.Namespace(load_limit=None, patience=2)), len(made)


GATE = "BLOCKED: tests fail\n"
check("a good run ends it", run([(0, "")]), (0, 1))
check("a slow run is repeated", run([(1, SLOW + GATE), (0, "")]), (0, 2))
for text in ("BLOCKED: tests failed (exit 1).", "BLOCKED: tests fail under the Linux fork default.", "BLOCKED: Tests failed"):
    check("a slow run is repeated after: " + text, run([(1, SLOW + text + "\n"), (0, "")]), (0, 2))
check("a wrong answer stops it", run([(1, SLOW + WRONG + GATE), (0, "")]), (2, 1))
check("a failure of another gate stops it, also after a slow test", run([(1, SLOW + "[5/15] validator found a problem\n"), (0, "")]), (2, 1))
check("a failure without failed tests stops it", run([(1, GATE), (0, "")]), (2, 1))
check("it gives up after five slow runs", run([(1, SLOW + GATE)] * 9), (3, 5))
check("it gives up when the machine never gets calm", run([(0, "")], calm=False), (3, 0))

print("\n{} wrong".format(len(bad)))
sys.exit(1 if bad else 0)
