"""Exercise the outgoing scanner and Git pre-push dispatch without a push."""

import json
import os
import shlex
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCANNER = Path(__file__).resolve().parents[1] / "scripts" / "check-outgoing.py"
LITERAL = b"FIXTURE-PRIVATE-LITERAL-ab17"
ZERO = b"0" * 40
MAIN = b"refs/heads/main"
HOOK_ARGS = ("remote", "dummy")


def row(new, old=ZERO, *, local=MAIN, remote=MAIN):
    return b" ".join((local, new, remote, old)) + b"\n"


class CheckOutgoingTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="outgoing-test-")
        self.addCleanup(temporary.cleanup)
        self.fixture = Path(temporary.name)
        self.repo = self.fixture / "repo"
        self.repo.mkdir()
        home = self.fixture / "home"
        home.mkdir()
        self.hooks = self.fixture / "hooks"
        self.hooks.mkdir()
        # Do not inherit Git routing, config, hook templates, or network access.
        self.env = {
            "PATH": os.environ.get("PATH", os.defpath),
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home),
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_ALLOW_PROTOCOL": "",
            "GIT_TERMINAL_PROMPT": "0",
            "LC_ALL": "C",
        }
        self.git("init", "--quiet", "--template=", "--initial-branch=main", "--object-format=sha1")
        self.config("core.hooksPath", str(self.hooks))
        self.config("user.name", "Synthetic Fixture")
        self.config("user.email", "fixture@example.invalid")
        self.config("gc.auto", "0")
        self.rules = self.git_path("outgoing-private-literals")
        self.rules.touch(mode=0o600, exist_ok=False)
        self.rules.chmod(0o600)
        self.rules.write_bytes(LITERAL + b"\n")

    def run_command(self, command, stdin=b""):
        return subprocess.run(
            command, cwd=self.repo, env=self.env, input=stdin,
            capture_output=True, timeout=30, check=False,
        )

    def git(self, *args):
        result = self.run_command(("git", *args))
        self.assertEqual(result.returncode, 0, (args, result.stderr))
        return result.stdout.rstrip(b"\n")

    def config(self, key, value):
        self.git("config", "--local", key, value)

    def git_path(self, name):
        return self.repo / os.fsdecode(self.git("rev-parse", "--git-path", name))

    def file(self, name, data):
        target = self.repo / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        self.git("add", "--", name)

    def commit(self, message):
        self.git("commit", "--quiet", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def scan(self, stdin, args=HOOK_ARGS):
        return self.run_command((sys.executable, "-I", str(SCANNER), *args), stdin)

    def assert_clean(self, result, count=1):
        stderr = f"check-outgoing: scanned {count} outgoing commit snapshots\n".encode("ascii")
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", stderr))

    def assert_blocked(self, result, reason):
        self.assertEqual((result.returncode, result.stdout, result.stderr),
                         (1, b"", b"check-outgoing: " + reason + b"\n"))

    def test_clean_update(self):
        old = self.commit("base")
        self.file("data.txt", b"ordinary data\n")
        new = self.commit("add clean data")
        self.assert_clean(self.scan(row(new, old)))

    def test_two_hook_arguments_required(self):
        self.assert_blocked(self.scan(b"", ("remote",)), b"expected two Git hook arguments")

    def test_advertised_base_not_stale_tracking_tip(self):
        a = self.commit("A")
        self.file("data.txt", LITERAL)
        b = self.commit("B")
        blob = self.git("rev-parse", "HEAD:data.txt")
        tracking = "refs/remotes/remote/main"
        self.git("update-ref", tracking, b.decode("ascii"))
        self.assertEqual(self.git("rev-parse", tracking), b)
        self.file("data.txt", b"clean replacement")
        c = self.commit("C")
        # Only the advertised base changes between these two calls.
        self.assert_clean(self.scan(row(c, b)))
        self.assert_blocked(self.scan(row(c, a)), b"private literal match: blob " + blob)

    def test_new_snapshot_includes_unchanged_inherited_blob(self):
        self.file("inherited.txt", LITERAL)
        old = self.commit("base with inherited data")
        blob = self.git("rev-parse", "HEAD:inherited.txt")
        self.file("independent.txt", b"clean addition")
        new = self.commit("change a different file")
        self.assertEqual(self.git("rev-parse", "HEAD:inherited.txt"), blob)
        self.assert_blocked(self.scan(row(new, old)), b"private literal match: blob " + blob)

    def test_multiple_refs_include_new_refs_but_not_deletions(self):
        old = self.commit("base")
        clean = self.commit("clean update")
        self.git("branch", "new", clean.decode("ascii"))
        new_ref = b"refs/heads/new"
        self.file("data.txt", LITERAL)
        dirty = self.commit("dirty tip")
        self.git("branch", "dirty", dirty.decode("ascii"))
        self.git("update-ref", MAIN.decode("ascii"), clean.decode("ascii"))
        blob = self.git("rev-parse", "refs/heads/dirty:data.txt")
        deletion = row(ZERO, dirty, local=b"(delete)", remote=b"refs/heads/retired")
        self.assert_clean(self.scan(deletion), count=0)
        rows = row(clean, old) + row(clean, local=new_ref, remote=new_ref) + deletion
        self.assert_clean(self.scan(rows), count=2)
        dirty_ref = b"refs/heads/dirty"
        self.assert_blocked(self.scan(rows + row(dirty, local=dirty_ref, remote=dirty_ref)),
                            b"private literal match: blob " + blob)

    def test_annotated_tag_metadata_on_already_advertised_commit(self):
        commit = self.commit("clean target")
        ref = b"refs/tags/release"
        self.git("tag", "-a", "-m", "ordinary annotation", "release")
        old_tag = self.git("rev-parse", ref.decode("ascii"))
        self.assert_clean(self.scan(row(old_tag, local=ref, remote=ref)))
        self.git("tag", "-a", "-f", "-m", LITERAL.decode("ascii"), "release")
        new_tag = self.git("rev-parse", ref.decode("ascii"))
        self.assertEqual(self.git("rev-parse", "release^{}"), commit)
        self.assert_blocked(self.scan(row(new_tag, old_tag, local=ref, remote=ref)),
                            b"private literal match: tag " + new_tag)

    def test_literal_in_blob_path_not_contents(self):
        old = self.commit("base")
        self.file("nested path/tab\t" + LITERAL.decode("ascii") + "\nfile.txt", b"clean")
        new = self.commit("add a path with unusual characters")
        self.assert_blocked(self.scan(row(new, old)), b"private literal match: path " + new)

    def test_literal_in_binary_blob(self):
        old = self.commit("base")
        self.file("data.bin", b"\x00\xff" + LITERAL + b"\xfe\x00")
        new = self.commit("add binary data")
        blob = self.git("rev-parse", "HEAD:data.bin")
        self.assert_blocked(self.scan(row(new, old)), b"private literal match: blob " + blob)

    def test_missing_advertised_old_object(self):
        new = self.commit("clean tip")
        missing = b"1" * 40
        self.assertNotEqual(self.run_command(("git", "cat-file", "-e", missing)).returncode, 0)
        self.assert_blocked(self.scan(row(new, missing)), b"missing or malformed Git object")

    def test_missing_blob(self):
        old = self.commit("base")
        self.file("data.txt", b"clean content")
        new = self.commit("add clean file")
        blob = self.git("rev-parse", "HEAD:data.txt").decode("ascii")
        self.assert_clean(self.scan(row(new, old)))
        self.git_path(f"objects/{blob[:2]}/{blob[2:]}").unlink()
        self.assert_blocked(self.scan(row(new, old)), b"missing or malformed Git object")

    def test_malformed_hook_input(self):
        self.assert_blocked(self.scan(LITERAL + b"\n"), b"malformed hook input row")
        tip = self.commit("clean tip")
        self.assert_blocked(self.scan(row(tip)[:-1]), b"unterminated hook input row")

    def test_shallow_repository(self):
        base = self.commit("base")
        tip = self.commit("shallow boundary")
        self.git_path("shallow").write_bytes(tip + b"\n")
        self.assertEqual(self.git("rev-parse", "--is-shallow-repository"), b"true")
        self.assert_blocked(self.scan(row(tip, base)), b"shallow repository")

    def test_unavailable_rules(self):
        tip = self.commit("clean tip")
        self.rules.chmod(0o644)
        self.assert_blocked(self.scan(row(tip)),
                            b"literal file must be owned by the current user and private")
        self.rules.unlink()
        self.assert_blocked(self.scan(row(tip)), b"literal file is inaccessible")
        substitute = self.fixture / "substitute-rules"
        substitute.touch(mode=0o600)
        substitute.chmod(0o600)
        substitute.write_bytes(LITERAL + b"\n")
        self.rules.symlink_to(substitute)
        self.assert_blocked(self.scan(row(tip)), b"literal file is inaccessible")

    def test_guard_before_legacy_preserves_unrelated_hook_and_inputs(self):
        clean = self.commit("clean tip")
        self.file("data.txt", LITERAL)
        dirty = self.commit("dirty tip")
        self.git("branch", "dirty", dirty.decode("ascii"))
        self.git("update-ref", MAIN.decode("ascii"), clean.decode("ascii"))
        blob = self.git("rev-parse", "refs/heads/dirty:data.txt")
        recorder = self.fixture / "record.py"
        recorder.write_text(
            "import json, sys\nfrom pathlib import Path\n"
            "name = sys.argv[1]\n"
            "Path(name + \".args\").write_text(json.dumps(sys.argv[2:]), encoding=\"utf-8\")\n"
            "Path(name + \".stdin\").write_bytes(sys.stdin.buffer.read())\n"
            "if name == \"legacy\":\n    print(\"legacy hook ran\", file=sys.stderr)\n",
            encoding="utf-8",
        )
        record_command = shlex.join((sys.executable, "-I", str(recorder)))
        legacy = self.hooks / "pre-push"
        legacy.write_text(f"#!/bin/sh\nexec {record_command} legacy \"$@\"\n", encoding="utf-8")
        legacy.chmod(0o700)
        self.config("hook.unrelated.command", record_command + " unrelated")
        self.config("hook.unrelated.event", "pre-push")
        self.config("hook.outgoing-guard.command", shlex.join((sys.executable, "-I", str(SCANNER))))
        self.config("hook.outgoing-guard.event", "pre-push")

        stdin_file = self.fixture / "ref-rows"
        command = ("git", "hook", "run", f"--to-stdin={stdin_file}", "pre-push", "--", *HOOK_ARGS)
        clean_rows = row(clean) + row(ZERO, dirty, local=b"(delete)", remote=b"refs/heads/retired")
        dirty_ref = b"refs/heads/dirty"
        for rows, code, stderr in (
            (clean_rows, 0, b"check-outgoing: scanned 1 outgoing commit snapshots\nlegacy hook ran\n"),
            (row(dirty, clean, local=dirty_ref, remote=dirty_ref), 1,
             b"check-outgoing: private literal match: blob " + blob + b"\nlegacy hook ran\n"),
        ):
            with self.subTest(exit_code=code):
                stdin_file.write_bytes(rows)
                result = self.run_command(command)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (code, b"", stderr))
                for name in ("unrelated", "legacy"):
                    self.assertEqual((self.repo / f"{name}.stdin").read_bytes(), rows)
                    argv = json.loads((self.repo / f"{name}.args").read_text(encoding="utf-8"))
                    self.assertEqual(argv, list(HOOK_ARGS))


if __name__ == "__main__":
    unittest.main()
