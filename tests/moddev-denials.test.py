#!/usr/bin/env python3
"""moddev.py denials reads refused commands from session transcripts. They can hold a password in any shape, so no option of it may send them anywhere. Run: python3 tests/moddev-denials.test.py"""

import contextlib
import io
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "dev"))
import moddev  # noqa: E402

COMMANDS = [
    "curl -u \"some one:zz-marker\" https://example.com",
    "curl -u \":zz-marker\" https://example.com",
    "mysql -pzz-marker",
    "ls",
]
sent = []
moddev.read_denials = lambda sessions: [("refused", command) for command in COMMANDS]
moddev.probe = lambda mod, commands: [{"rule": None, "request": command} for command in commands]
moddev.ask_jev = lambda *args, **kwargs: sent.append(args) or 0.0

bad = []
for words in (["denials"], ["denials", "--jev"]):
    sys.argv = ["moddev.py", *words]
    sent.clear()
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            moddev.main()
        except SystemExit:
            pass
    if sent:
        bad.append("{} sent {} commands out".format(" ".join(words), len(sent)))
print("2 runs, {} sent transcript commands out".format(len(bad)))
for line in bad:
    print("  " + line)
sys.exit(1 if bad else 0)
