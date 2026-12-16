"""Exercise the local pre-push chain without pushing or using real hooks."""

import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

CHAIN = Path(__file__).resolve().parents[1] / "scripts" / "pre-push-chain.py"
ARGV = ("test remote", "location; literal")
PAYLOAD = b"first\x00\xff\nsecond\r\n"
RECORD = "import json, os, sys\nprint(json.dumps([sys.argv[1:], os.getcwd(), sys.stdin.buffer.read().hex(), os.environ[\"FIXTURE_MARK\"]]), flush=True)\n"


class PrePushChainTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="chain-test-")
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.repo = self.base / "repo"
        self.repo.mkdir()
        home = self.base / "home"
        home.mkdir()
        self.env = {
            "PATH": os.environ.get("PATH", os.defpath),
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home),
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_ALLOW_PROTOCOL": "",
            "GIT_TERMINAL_PROMPT": "0",
            "LC_ALL": "C",
            "FIXTURE_MARK": "preserved",
        }
        self.chain = self.base / CHAIN.name
        shutil.copyfile(CHAIN, self.chain)
        self.scanner = self.base / "check-outgoing.py"
        self.scanner.write_text(RECORD)
        self.legacy_script = self.base / "legacy.py"
        self.legacy_script.write_text(RECORD + "sys.exit(23)\n")
        self.legacy = self.base / "legacy-hook"
        self.shim(self.legacy, sys.executable, "-I", self.legacy_script)

    def shim(self, target, *argv):
        command = " ".join(shlex.quote(str(arg)) for arg in argv)
        target.write_text(f"#!/bin/sh\nexec {command} \"$@\"\n")
        target.chmod(0o700)

    def run_command(self, command, *, check=False, **kwargs):
        return subprocess.run(
            command, check=check, cwd=self.repo, env=self.env, capture_output=True, timeout=10, **kwargs
        )

    def wrapper(self, *args, patch=None):
        if patch is None:
            entry = [str(self.chain)]
        else:
            code = (
                "import runpy, sys; "
                "main = runpy.run_path(sys.argv.pop(1))[\"main\"]; "
                f"{patch}; sys.exit(main())"
            )
            entry = ["-c", code, str(self.chain)]
        return [sys.executable, "-I", *entry, *args]

    def run_chain(self, payload=PAYLOAD, *, patch=None):
        return self.run_command(self.wrapper(str(self.legacy), *ARGV, patch=patch), input=payload)

    def record(self):
        return [list(ARGV), str(self.repo), PAYLOAD.hex(), "preserved"]

    def assert_rejected(self, result, detail):
        self.assertEqual(result.returncode, 1, result)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr, f"pre-push chain: {detail}\n".encode())

    def test_both_children_receive_exact_input_and_context(self):
        result = self.run_chain()
        self.assertEqual(result.returncode, 23, result)
        self.assertEqual(result.stderr, b"")
        self.assertEqual([json.loads(line) for line in result.stdout.splitlines()], [self.record()] * 2)

    def test_downstream_signal_maps_to_shell_status(self):
        self.legacy_script.write_text("import os, signal\nos.kill(os.getpid(), signal.SIGTERM)\n")
        result = self.run_chain()
        self.assertEqual(result.returncode, 128 + signal.SIGTERM, result)
        self.assertEqual(json.loads(result.stdout), self.record())

    def test_match_and_generic_scanner_error_stop_the_chain(self):
        for status, diagnostic in [(1, "literal match"), (2, "incomplete scan")]:
            with self.subTest(status=status):
                self.scanner.write_text(f"import sys\nprint({diagnostic!r}, file=sys.stderr)\nsys.exit({status})\n")
                result = self.run_chain()
                self.assertEqual(result.returncode, 1, result)
                self.assertEqual(result.stdout, b"")
                self.assertEqual(result.stderr, f"{diagnostic}\npre-push chain: scanner did not approve\n".encode())

    def test_scanner_timeout_stops_the_chain(self):
        self.scanner.write_text("import time\ntime.sleep(30)\n")
        result = self.run_chain(patch="main.__globals__[\"SCAN_TIMEOUT\"] = 0.2")
        self.assert_rejected(result, "scanner timed out")

    def test_input_deadline_stops_the_chain(self):
        command = self.wrapper(str(self.legacy), *ARGV, patch="main.__globals__[\"INPUT_TIMEOUT\"] = 1")
        with subprocess.Popen(
            command, cwd=self.repo, env=self.env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as child:
            try:
                child.wait(timeout=5)  # Keep stdin open so the read cannot see EOF.
            finally:
                if child.poll() is None:
                    child.kill()
            stdout, stderr = child.communicate()
        self.assert_rejected(subprocess.CompletedProcess(command, child.returncode, stdout, stderr), "input timed out")

    def test_closed_stdin_stops_the_chain(self):
        command = self.wrapper(str(self.legacy), *ARGV)
        result = self.run_command(["/bin/sh", "-c", "exec \"$@\" 0<&-", "fixture", *command])
        # Both child mocks emit output if invoked; require only the fixed diagnostic.
        self.assert_rejected(result, "could not read input")

    def test_scanner_missing_or_cannot_start(self):
        missing_python = str(self.base / "missing-python")
        self.assert_rejected(self.run_chain(patch=f"sys.executable = {missing_python!r}"), "could not start scanner")
        self.scanner.unlink()
        self.assert_rejected(self.run_chain(), "scanner script unavailable")

    def test_scanner_startup_exception_does_not_disclose_path_or_source(self):
        def assert_private_failure():
            result = self.run_chain()
            self.assertEqual((result.returncode, result.stdout, result.stderr), (
                1, b"", b"pre-push chain: scanner could not run\npre-push chain: scanner did not approve\n",
            ))

        self.scanner.write_text("FIXTURE_PRIVATE_STARTUP_MARKER = )\n")
        assert_private_failure()
        self.scanner.write_text(RECORD)
        self.scanner.chmod(0)
        if not os.access(self.scanner, os.R_OK):
            assert_private_failure()

    def test_oversized_input_and_invalid_arguments(self):
        self.assert_rejected(self.run_chain(b"a" * (256 * 1024 + 1)), "input exceeds byte limit")
        for args in [(str(self.legacy),), ("relative-hook", *ARGV)]:
            with self.subTest(args=args):
                result = self.run_command(self.wrapper(*args), input=PAYLOAD)
                self.assert_rejected(result, "expected an absolute hook path, remote and location")

    def git(self, *args, check=True):
        return self.run_command(["git", *args], check=check)

    def test_offline_git_hooks_path_and_rollback(self):
        self.git("init", "--quiet", "--template=")
        metadata = self.repo / ".git"
        installed = metadata / "chain"
        installed.mkdir()
        for source in (self.chain, self.scanner):
            shutil.copyfile(source, installed / source.name)
        staged_hooks = installed / "hooks"
        staged_hooks.mkdir()
        data = self.base / "stdin"
        data.write_bytes(PAYLOAD)
        setting = "core.hooksPath"

        def dispatch(event):
            result = self.git("hook", "run", f"--to-stdin={data}", event, "--", *ARGV, check=False)
            self.assertEqual(result.returncode, 23, result)
            # Git forwards hook output to stderr.
            self.assertEqual(result.stdout, b"")
            return [json.loads(line) for line in result.stderr.splitlines()]

        for explicit in (False, True):
            with self.subTest(explicit=explicit):
                base_hooks = self.base / "custom-hooks" if explicit else metadata / "hooks"
                base_hooks.mkdir(exist_ok=True)
                if explicit:
                    self.git("config", "--local", setting, str(base_hooks))
                for event in ("pre-push", "pre-commit"):
                    self.shim(base_hooks / event, self.legacy)
                    self.assertEqual(dispatch(event), [self.record()])
                self.shim(staged_hooks / "pre-commit", base_hooks / "pre-commit")
                self.shim(staged_hooks / "pre-push", sys.executable, "-I", installed / CHAIN.name, base_hooks / "pre-push")
                self.git("config", "--local", setting, str(staged_hooks))
                self.assertEqual(dispatch("pre-push"), [self.record()] * 2)
                self.assertEqual(dispatch("pre-commit"), [self.record()])

                if explicit:
                    self.git("config", "--local", setting, str(base_hooks))
                    self.assertEqual(self.git("config", "--local", "--get", setting).stdout, os.fsencode(base_hooks) + b"\n")
                else:
                    self.git("config", "--local", "--unset", setting)
                    result = self.git("config", "--local", "--get", setting, check=False)
                    self.assertEqual((result.returncode, result.stdout), (1, b""))
                for event in ("pre-push", "pre-commit"):
                    self.assertEqual(dispatch(event), [self.record()])


    def test_offline_real_scanner_gates_downstream(self):
        self.git("init", "--quiet", "--template=", "--initial-branch=main", "--object-format=sha1")
        self.git("config", "--local", "user.name", "Synthetic Fixture")
        self.git("config", "--local", "user.email", "fixture@example.invalid")
        metadata = self.repo / ".git"
        installed = metadata / "chain"
        installed.mkdir()
        for source in (CHAIN, CHAIN.with_name("check-outgoing.py")):
            shutil.copyfile(source, installed / source.name)
        hooks = metadata / "hooks"
        hooks.mkdir(exist_ok=True)
        self.shim(hooks / "pre-push", sys.executable, "-I", installed / CHAIN.name, self.legacy)
        data = self.base / "stdin"
        recorder = self.base / "downstream.json"
        self.legacy_script.write_text(
            "import json, sys\n"
            f"with open({str(recorder)!r}, \"w\") as output:\n"
            "    json.dump([sys.argv[1:], sys.stdin.buffer.read().hex()], output)\n"
        )
        literal = b"FIXTURE-PRIVATE-LITERAL-ab17"
        rules_name = self.git("rev-parse", "--git-path", "outgoing-private-literals").stdout.strip()
        rules = self.repo / os.fsdecode(rules_name)
        rules.touch(mode=0o600, exist_ok=False)
        rules.write_bytes(literal + b"\n")

        def object_id(*args, payload=b""):
            return self.run_command(["git", *args], input=payload, check=True).stdout.strip()

        def snapshot(contents, parent=None):
            # Write synthetic Git objects without staging files or invoking commit hooks.
            blob = object_id("hash-object", "-w", "--stdin", payload=contents)
            tree = object_id("mktree", payload=b"100644 blob " + blob + b"\tpayload.txt\n")
            parents = ["-p", parent.decode("ascii")] if parent else []
            commit = object_id("commit-tree", tree.decode("ascii"), *parents, "-m", "Fixture snapshot")
            return commit, blob

        def dispatch(new, old):
            payload = b"refs/heads/main " + new + b" refs/heads/main " + old + b"\n"
            data.write_bytes(payload)
            recorder.unlink(missing_ok=True)
            result = self.git("hook", "run", f"--to-stdin={data}", "pre-push", "--", *ARGV, check=False)
            return result, payload

        base, _ = snapshot(b"fixture base\n")
        clean, _ = snapshot(b"ordinary data\n", base)
        matching, blob = snapshot(literal + b"\n", clean)
        result, payload = dispatch(clean, base)
        self.assertEqual(result.returncode, 0, result)
        self.assertIn(b"check-outgoing: scanned 1 outgoing commit snapshots\n", result.stderr)
        self.assertEqual(json.loads(recorder.read_text()), [list(ARGV), payload.hex()])

        result, _ = dispatch(matching, clean)
        self.assertEqual(result.returncode, 1, result)
        self.assertIn(b"check-outgoing: private literal match: blob " + blob + b"\n", result.stderr)
        self.assertIn(b"pre-push chain: scanner did not approve\n", result.stderr)
        self.assertFalse(recorder.exists())

        rules.unlink()
        result, _ = dispatch(clean, base)
        self.assertEqual(result.returncode, 1, result)
        self.assertIn(b"check-outgoing: literal file is inaccessible\n", result.stderr)
        self.assertIn(b"pre-push chain: scanner did not approve\n", result.stderr)
        self.assertFalse(recorder.exists())

if __name__ == "__main__":
    unittest.main()
