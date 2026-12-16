#!/usr/bin/env python3
"""Fail-closed, local-only literal scanner for Git pre-push."""

import hashlib
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
from contextlib import contextmanager

MAX_SECONDS = 120
MAX_STDIN = 256 * 1024
MAX_REFS = 512
MAX_LITERALS = 64 * 1024
MAX_LITERAL_COUNT = 256
MAX_OBJECT = 16 * 1024 * 1024
MAX_LISTING = 32 * 1024 * 1024
MAX_GIT_BYTES = 512 * 1024 * 1024
MAX_COMMITS = 10_000
MAX_ENTRIES = 250_000
MAX_TAGS = 64
RAW_MODES = {
    b"40000": b"tree",
    b"100644": b"blob",
    b"100755": b"blob",
    b"120000": b"blob",
    b"160000": b"commit",
}
LIST_MODES = {mode.zfill(6): kind for mode, kind in RAW_MODES.items()}
IDENT = rb"[^<>\x00]* <[^<>\x00]*> [0-9]+ [+-][0-9]{4}"


class Blocked(Exception):
    """Only fixed diagnostics and validated object IDs may reach stderr."""


def require(condition, reason):
    if not condition:
        raise Blocked(reason)


def exists(path):
    try:
        os.lstat(path)
    except FileNotFoundError:
        return False
    return True


def literal_file(path):
    # Check permissions on the opened file, without following a symlink or blocking on a FIFO.
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            require(stat.S_ISREG(info.st_mode), "literal file is not a regular file")
            require(info.st_uid == os.geteuid() and not info.st_mode & 0o077,
                    "literal file must be owned by the current user and private")
            raw = stream.read(MAX_LITERALS + 1)
    except OSError:
        raise Blocked("literal file is inaccessible") from None
    require(0 < len(raw) <= MAX_LITERALS, "literal file is empty or exceeds byte limit")
    if raw.endswith(b"\n"):
        raw = raw[:-1]
    values = raw.split(b"\n")
    require(len(values) <= MAX_LITERAL_COUNT, "literal count limit exceeded")
    require(all(value.strip(b" \t\r\v\f") for value in values),
            "literal file contains a blank line")
    return tuple(dict.fromkeys(values))


class Git:
    def __init__(self):
        self.env = {key: value for key, value in os.environ.items()
                    if not key.startswith("GIT_TRACE")}
        self.env.update(GIT_NO_REPLACE_OBJECTS="1", GIT_NO_LAZY_FETCH="1",
                        GIT_ALLOW_PROTOCOL="", GIT_TERMINAL_PROMPT="0",
                        GIT_OPTIONAL_LOCKS="0")
        self.remaining = MAX_GIT_BYTES
        algorithm = self.read("rev-parse", "--show-object-format=storage")
        require(algorithm in (b"sha1\n", b"sha256\n"), "unsupported Git object format")
        self.algorithm = algorithm[:-1].decode("ascii")
        self.width = {"sha1": 40, "sha256": 64}[self.algorithm]
        self.zero = b"0" * self.width

    @contextmanager
    def process(self, args, stdin=subprocess.DEVNULL):
        # WHY the full path: a bare name is searched again at each start, and the lint gate of the release refuses it.
        git = shutil.which("git")
        require(git is not None, "git is not on PATH")
        with subprocess.Popen(
            [git, "--no-pager", "-c", "core.commitGraph=false", *args],
            env=self.env, stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        ) as child:
            try:
                yield child
            finally:
                if child.poll() is None:
                    child.kill()

    def read(self, *args, limit=64 * 1024, allow_absent=False):
        with self.process(args) as child:
            cap = min(limit, self.remaining)
            data = child.stdout.read(cap + 1)
            require(len(data) <= cap, "Git output limit exceeded")
            self.remaining -= len(data)
            status = child.wait()
        require(status == 0 or (allow_absent and status == 1 and not data),
                f"Git {args[0]} failed")
        return data

    def path(self, name):
        raw = self.read("rev-parse", "--git-path", name)
        require(raw.endswith(b"\n") and len(raw) > 1 and b"\x00" not in raw,
                "invalid Git path response")
        return os.fsdecode(raw[:-1])

    def oid(self, value, *, zero=False):
        require(len(value) == self.width and re.fullmatch(rb"[0-9a-fA-F]+", value),
                "invalid object ID")
        require(zero or value != self.zero, "unexpected zero object ID")
        return value.lower()

    def preflight(self):
        require(self.read("rev-parse", "--is-shallow-repository") == b"false\n"
                and not exists(self.path("shallow")), "shallow repository")
        graft_override = self.env.get("GIT_GRAFT_FILE")
        require(not exists(self.path("info/grafts"))
                and not (graft_override and exists(graft_override)), "repository has grafts")
        config = self.read("config", "--includes", "--null", "--get-regexp",
                           r"^(extensions\.partialclone|remote\..*\.partialclonefilter)$",
                           allow_absent=True)
        promisors = self.read("config", "--includes", "--null", "--type=bool", "--get-regexp",
                              r"^remote\..*\.promisor$", allow_absent=True)
        require(not config and all(entry.endswith(b"\nfalse")
                                   for entry in promisors.split(b"\x00") if entry),
                "partial or promisor repository")
        objects = self.path("objects")
        # Alternate object stores could carry promisor packs outside this object directory.
        require(not self.env.get("GIT_ALTERNATE_OBJECT_DIRECTORIES")
                and not exists(os.path.join(objects, "info", "alternates")),
                "alternate object stores are unsupported")
        packs = os.path.join(objects, "pack")
        if exists(packs):
            with os.scandir(packs) as entries:
                for index, entry in enumerate(entries):
                    require(index < MAX_ENTRIES, "pack directory entry limit exceeded")
                    require(not entry.name.endswith(".promisor"), "promisor pack present")

    @contextmanager
    def batch(self):
        with self.process(("cat-file", "--batch"), stdin=subprocess.PIPE) as child:
            def read_object(oid):
                child.stdin.write(oid + b"\n")
                child.stdin.flush()
                cap = min(128, self.remaining)
                header = child.stdout.readline(cap + 1)
                require(len(header) <= cap, "Git object header limit exceeded")
                self.remaining -= len(header)
                fields = header[:-1].split(b" ")
                require(header.endswith(b"\n") and len(fields) == 3 and fields[0] == oid
                        and fields[1] in (b"blob", b"tree", b"commit", b"tag")
                        and re.fullmatch(rb"0|[1-9][0-9]*", fields[2]),
                        "missing or malformed Git object")
                _, kind, size_text = fields
                size = int(size_text)
                require(size <= MAX_OBJECT and size + 1 <= self.remaining,
                        "Git object size or total byte limit exceeded")
                raw = child.stdout.read(size)
                require(len(raw) == size and child.stdout.read(1) == b"\n",
                        "truncated Git object")
                self.remaining -= size + 1
                digest = hashlib.new(self.algorithm, kind + b" " + size_text + b"\x00")
                digest.update(raw)
                require(digest.hexdigest().encode("ascii") == oid, "Git object ID mismatch")
                return kind, raw

            yield read_object
            child.stdin.close()
            require(not child.stdout.read(1) and child.wait() == 0, "Git cat-file failed")


def updates(git):
    raw = sys.stdin.buffer.read(MAX_STDIN + 1)
    require(len(raw) <= MAX_STDIN, "hook input byte limit exceeded")
    if not raw:
        return
    require(raw.endswith(b"\n"), "unterminated hook input row")
    rows = raw[:-1].split(b"\n")
    require(len(rows) <= MAX_REFS, "hook ref limit exceeded")
    for row in rows:
        fields = row.split(b" ")
        require(len(fields) == 4 and all(re.fullmatch(rb"[^\x00-\x20\x7f]+", field)
                                        for field in fields), "malformed hook input row")
        local, new, remote, old = fields
        new, old = git.oid(new, zero=True), git.oid(old, zero=True)
        require((local == b"(delete)") == (new == git.zero) and remote != b"(delete)"
                and (new != git.zero or old != git.zero), "invalid ref deletion")
        yield new, old


def match(literals, raw, category, oid):
    if any(value in raw for value in literals):
        object_id = oid.decode("ascii")
        raise Blocked(f"private literal match: {category} {object_id}")


def commit_tree(git, raw):
    header, separator, _ = raw.partition(b"\n\n")
    require(separator and b"\x00" not in header and header.startswith(b"tree "),
            "malformed commit header")
    rows = header.split(b"\n")
    root = git.oid(rows[0][5:])
    index = 1
    while index < len(rows) and rows[index].startswith(b"parent "):
        git.oid(rows[index][7:])
        index += 1
    require(index + 1 < len(rows) and re.fullmatch(b"author " + IDENT, rows[index])
            and re.fullmatch(b"committer " + IDENT, rows[index + 1]),
            "malformed commit identity")
    extra = False
    for row in rows[index + 2:]:
        if row.startswith(b" ") and extra:
            continue
        key, space, _ = row.partition(b" ")
        require(space and re.fullmatch(rb"[!-~]+", key)
                and key not in (b"tree", b"parent", b"author", b"committer"),
                "malformed commit header")
        extra = True
    return root


def peel(git, read_object, oid, outgoing=()):
    expected = None
    seen = set()
    while True:
        require(oid not in seen and len(seen) <= MAX_TAGS, "tag chain limit exceeded")
        kind, raw = read_object(oid)
        require(expected is None or kind == expected, "tag target type mismatch")
        if kind == b"commit":
            commit_tree(git, raw)
            return oid
        require(kind == b"tag", "ref tip does not peel to a commit")
        seen.add(oid)
        if outgoing:
            match(outgoing, raw, "tag", oid)
        header, separator, _ = raw.partition(b"\n\n")
        rows = header.split(b"\n")
        require(separator and b"\x00" not in header and 3 <= len(rows) <= 4
                and rows[0].startswith(b"object ") and rows[1].startswith(b"type ")
                and rows[2].startswith(b"tag ") and len(rows[2]) > 4
                and (len(rows) == 3 or re.fullmatch(b"tagger " + IDENT, rows[3])),
                "malformed tag header")
        oid = git.oid(rows[0][7:])
        expected = rows[1][5:]
        require(expected in (b"tag", b"commit"), "tag tip does not peel to a commit")


def outgoing_commits(git, read_object, refs, literals):
    commits = set()
    for new, old in refs:
        if new == git.zero:
            continue
        if new == old:
            peel(git, read_object, new)
            continue
        tip = peel(git, read_object, new, literals)
        exclude = () if old == git.zero else (b"^" + peel(git, read_object, old),)
        raw = git.read("rev-list", tip, *exclude, "--", limit=(MAX_COMMITS + 1) * (git.width + 1))
        if raw:
            require(raw.endswith(b"\n"), "unterminated rev-list output")
            commits.update(git.oid(row) for row in raw[:-1].split(b"\n"))
            require(len(commits) <= MAX_COMMITS, "outgoing commit limit exceeded")
    return commits


def records(data, separator):
    offset = 0
    while offset < len(data):
        end = data.find(separator, offset)
        require(end >= 0, "unterminated tree record")
        yield data[offset:end]
        offset = end + 1


class Snapshots:
    def __init__(self, git, read_object, literals):
        self.git = git
        self.read_object = read_object
        self.literals = literals
        self.blobs = set()
        self.trees = set()
        self.entries = 0
        self.raw_entries = 0

    def validate_tree(self, oid):
        if oid in self.trees:
            return
        kind, raw = self.read_object(oid)
        require(kind == b"tree", "incorrect tree object type")
        # ls-tree normalizes modes; check the underlying encoding before trusting its listing.
        offset, last = 0, b""
        names = set()
        width = self.git.width // 2
        while offset < len(raw):
            self.raw_entries += 1
            require(self.raw_entries <= MAX_ENTRIES, "raw tree entry limit exceeded")
            end = raw.find(b"\x00", offset)
            require(end >= 0 and end + 1 + width <= len(raw), "malformed tree entry")
            mode, space, name = raw[offset:end].partition(b" ")
            require(space and mode in RAW_MODES and name and b"/" not in name
                    and name.lower() not in (b".", b"..", b".git") and name not in names
                    and any(raw[end + 1:end + 1 + width]), "malformed tree entry")
            key = name + (b"/" if mode == b"40000" else b"\x00")
            require(key > last, "unordered tree entries")
            last = key
            names.add(name)
            offset = end + 1 + width
        self.trees.add(oid)

    def scan(self, commit):
        kind, raw = self.read_object(commit)
        require(kind == b"commit", "incorrect commit object type")
        match(self.literals, raw, "commit", commit)
        self.validate_tree(commit_tree(self.git, raw))
        listing = self.git.read("ls-tree", "-r", "-t", "-z", "--full-tree", commit,
                                limit=MAX_LISTING)
        for record in records(listing, b"\x00"):
            self.entries += 1
            require(self.entries <= MAX_ENTRIES, "snapshot entry limit exceeded")
            metadata, tab, name = record.partition(b"\t")
            fields = metadata.split(b" ")
            require(tab and name and len(fields) == 3, "malformed ls-tree record")
            mode, kind, oid = fields
            require(LIST_MODES.get(mode) == kind, "invalid ls-tree mode or type")
            oid = self.git.oid(oid)
            match(self.literals, name, "path", commit)
            if kind == b"tree":
                self.validate_tree(oid)
            elif kind == b"blob" and oid not in self.blobs:
                actual, contents = self.read_object(oid)
                require(actual == b"blob", "incorrect blob object type")
                match(self.literals, contents, "blob", oid)
                self.blobs.add(oid)
            # Gitlinks identify a submodule commit, not a local payload to read.


def timeout(_signal, _frame):
    raise Blocked("scan timed out")


def main():
    try:
        require(len(sys.argv) == 3, "expected two Git hook arguments")
        signal.signal(signal.SIGALRM, timeout)
        scanned = 0
        signal.setitimer(signal.ITIMER_REAL, MAX_SECONDS)
        try:
            git = Git()
            refs = list(updates(git))
            literals = literal_file(git.path("outgoing-private-literals"))
            git.preflight()
            if any(new != git.zero for new, _ in refs):
                with git.batch() as read_object:
                    commits = outgoing_commits(git, read_object, refs, literals)
                    snapshots = Snapshots(git, read_object, literals)
                    for commit in sorted(commits):
                        snapshots.scan(commit)
                        scanned += 1
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
        print(f"check-outgoing: scanned {scanned} outgoing commit snapshots", file=sys.stderr)
        return 0
    except Blocked as error:
        print(f"check-outgoing: {error}", file=sys.stderr)
    except (OSError, ValueError, AttributeError, MemoryError):
        print("check-outgoing: scan could not complete", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
