#!/usr/bin/env python3
"""Run the outgoing scanner before handing pre-push input to an existing hook."""

import os
import signal
import subprocess
import sys

# Keep the byte limit in sync with check-outgoing.py.
MAX_STDIN = 256 * 1024
INPUT_TIMEOUT = 10
SCAN_TIMEOUT = 125

# An absolute script argument would be exposed in Python startup open errors.
SCANNER_BOOTSTRAP = (
    "import runpy, sys\n"
    "sys.argv = sys.argv[1:]\n"
    "try:\n"
    "    runpy.run_path(sys.argv[0], run_name=\"__main__\")\n"
    "except Exception:\n"
    "    print(\"pre-push chain: scanner could not run\", file=sys.stderr)\n"
    "    sys.exit(1)\n"
)


def input_deadline(_signum, _frame):
    raise TimeoutError


def fail(reason):
    print("pre-push chain: " + reason, file=sys.stderr)
    return 1


def main():
    if len(sys.argv) != 4 or not os.path.isabs(sys.argv[1]):
        return fail("expected an absolute hook path, remote and location")
    hook, *args = sys.argv[1:]
    scanner = os.path.join(os.path.dirname(os.path.realpath(__file__)), "check-outgoing.py")

    if sys.stdin is None:
        return fail("could not read input")
    previous_handler = signal.signal(signal.SIGALRM, input_deadline)
    try:
        signal.alarm(INPUT_TIMEOUT)
        payload = sys.stdin.buffer.read(MAX_STDIN + 1)
    except TimeoutError:
        return fail("input timed out")
    except OSError:
        return fail("could not read input")
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous_handler)
    if len(payload) > MAX_STDIN:
        return fail("input exceeds byte limit")

    if not os.path.isfile(scanner):
        return fail("scanner script unavailable")
    try:
        scan = subprocess.run(
            [sys.executable, "-I", "-c", SCANNER_BOOTSTRAP, scanner, *args],
            input=payload,
            timeout=SCAN_TIMEOUT,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return fail("scanner timed out")
    except (OSError, ValueError):
        return fail("could not start scanner")
    if scan.returncode != 0:
        return fail("scanner did not approve")

    try:
        # Reviewed: argv[1] is the hook path fixed by whoever installs this
        # wrapper, run as an argv array with no shell. No timeout on purpose:
        # the existing hook (Git LFS) may upload for a long time.
        downstream = subprocess.run([hook, *args], input=payload, check=False)  # ubs:ignore
    except (OSError, ValueError):
        return fail("could not start existing hook")
    status = downstream.returncode
    return status if status >= 0 else 128 - status


if __name__ == "__main__":
    sys.exit(main())
