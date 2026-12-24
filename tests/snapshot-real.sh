#!/bin/sh
# Real-repository test of the snapshot script (TRDD-EFD0GANV). Runs the script text that hooks/snapshot.ts ships, in
# mktemp folders only, and exits non-zero when any check fails. Usage: sh tests/snapshot-real.sh
# WHY a shell test beside snapshot.test.ts: the stub kit never runs git, so only this one proves what the script does to a real repository.
here=${0%/*}
ts=$here/../hooks/snapshot.ts
[ -f "$ts" ] || {
	echo "FAIL: no $ts"
	exit 1
}
base=$(mktemp -d "${TMPDIR:-/tmp}/aa-snapshot-real.XXXXXX") || exit 1
trap 'rm -rf "$base" 2>/dev/null || { sleep 2; rm -rf "$base"; }' EXIT
# Nothing outside $base is read or written: own HOME, no global or system git configuration, own TMPDIR.
mkdir "$base/home" "$base/tmp" "$base/scratch"
export HOME="$base/home" TMPDIR="$base/tmp" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
# WHY gc.auto=0: the 20000-file commit would start a background gc that is still writing when the folder is removed.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0

fails=0
ok() { # ok <description> <command...>: the command is the assertion
	desc=$1
	shift
	if "$@" >/dev/null 2>&1; then echo "pass: $desc"; else
		echo "FAIL: $desc"
		fails=$((fails + 1))
	fi
}
eq() { [ "$1" = "$2" ]; }
gone() { ! git -C "$1" cat-file -e "$2" 2>/dev/null; } # gone <repository> <object>: the object is not there

# A script text, taken out of the TypeScript file the mod ships (an array of JSON-quoted lines joined with a newline).
extract() { # extract <constant> <file>
	node -e '
const text = require("fs").readFileSync(process.argv[1], "utf8")
const match = text.match(new RegExp("export const " + process.argv[2] + ": string = (\\[[\\s\\S]*?\\n\\])\\.join\\(\"\\\\n\"\\)"))
if (match === null) process.exit(2)
process.stdout.write(JSON.parse(match[1].replace(/,\s*\]$/, "]")).join("\n"))
' "$ts" "$1" >"$2" || {
		echo "FAIL: could not extract $1 from $ts"
		exit 1
	}
}
extract SNAPSHOT_SCRIPT "$base/snap.sh"
extract WORKTREE_SAVE_SCRIPT "$base/save.sh"
ok "the extracted script is not empty" test -s "$base/snap.sh"
snap() { sh "$base/snap.sh" "$@"; }
refs() { git -C "$1" for-each-ref "$2" | wc -l | tr -d ' '; }
# Everything the script must leave alone.
state() {
	git -C "$1" status --porcelain=v2
	git -C "$1" for-each-ref refs/heads refs/tags refs/stash
	git -C "$1" stash list
	git -C "$1" diff
	git -C "$1" diff --cached
	(cd "$1" && cksum .git/index) 2>/dev/null
}

# --- a repository with no commit, then staged and committed work ---
r=$base/repo
mkdir "$r"
git -C "$r" init -q -b main
snap "$r"
rc=$?
ok "unborn repository, nothing staged: exit 0, no ref" eq "$rc:$(refs "$r" refs/jev-auto-allow)" "0:0"
echo one >"$r/a"
git -C "$r" add a
b=$(state "$r")
snap "$r"
rc=$?
ok "unborn repository, staged file: exit 0" eq "$rc" 0
ok "unborn repository, staged file: one snapshot ref" eq "$(refs "$r" refs/jev-auto-allow/snapshots)" 1
ok "unborn repository, staged file: branch, index and files unchanged" eq "$b" "$(state "$r")"
first=$(git -C "$r" for-each-ref --format='%(refname)' refs/jev-auto-allow/snapshots)
ok "no commit before: the staged version is ^1" eq "$(git -C "$r" show "$first^1:a" 2>/dev/null)" one
git -C "$r" commit -q -m one
snap "$r"
ok "clean repository: no new ref" eq "$(refs "$r" refs/jev-auto-allow/snapshots)" 1

# --- staged and working versions differ, untracked file present ---
echo staged >"$r/a"
git -C "$r" add a
echo work >"$r/a"
echo untracked >"$r/u"
b=$(state "$r")
snap "$r"
rc=$?
ok "staged != working: exit 0, one more ref, nothing changed" eq "$rc:$(refs "$r" refs/jev-auto-allow/snapshots):$b" "0:2:$(state "$r")"
snap "$r"
ok "the same state again is not saved twice" eq "$(refs "$r" refs/jev-auto-allow/snapshots)" 2
ref=
for candidate in $(git -C "$r" for-each-ref --format='%(refname)' refs/jev-auto-allow/snapshots); do
	[ "$(git -C "$r" show "$candidate:a")" = work ] && ref=$candidate
done
ok "a snapshot holds the working version" test -n "$ref"
ok "the snapshot holds the staged version as ^2" eq "$(git -C "$r" show "$ref^2:a")" staged
ok "an untracked file is not saved" eq "$(git -C "$r" ls-tree -r --name-only "$ref" | grep -c '^u$')" 0
# The lost edit: discard it, then restore it from the ref.
git -C "$r" checkout -q -f -- a
ok "after the discard the working version is gone" eq "$(cat "$r/a")" staged
git -C "$r" restore --source "$ref" -- a
ok "restore from the ref brings the working version back" eq "$(cat "$r/a")" work
git -C "$r" restore --source "$ref^2" -- a
ok "restore from ^2 brings the staged version back" eq "$(cat "$r/a")" staged

# --- a locked index and a deleted tracked file ---
echo again >"$r/a"
touch "$r/.git/index.lock"
b=$(state "$r")
snap "$r"
rc=$?
ok "index locked: exit 0 and nothing changed" eq "$rc:$b" "0:$(state "$r")"
rm "$r/.git/index.lock"
rm "$r/a"
snap "$r"
ok "a deleted tracked file is saved as deleted" eq "$(git -C "$r" for-each-ref --format='%(refname)' refs/jev-auto-allow/snapshots | wc -l | tr -d ' ')" 4
git -C "$r" restore a

# --- a dropped stash survives the pruning of unreachable objects ---
s=$base/stash
mkdir "$s"
git -C "$s" init -q -b main
echo base >"$s/f"
git -C "$s" add f
git -C "$s" commit -q -m base
echo stashed >"$s/f"
git -C "$s" stash -q
snap "$s"
ok "a stash gets a ref under refs/jev-auto-allow/stashes" eq "$(refs "$s" refs/jev-auto-allow/stashes)" 1
hash=$(git -C "$s" rev-parse 'stash@{0}')
git -C "$s" stash drop -q
git -C "$s" reflog expire --expire=now --all
git -C "$s" gc --prune=now -q
saved=$(git -C "$s" for-each-ref --format='%(refname)' refs/jev-auto-allow/stashes)
saved=${saved##*/}
ok "the ref carries the dropped stash's hash" eq "$saved" "$hash"
git -C "$s" stash apply -q "$saved"
ok "the dropped stash is restored through the ref after reflog expire and gc" eq "$(cat "$s/f")" stashed
# --- a clean tree is cheap, and nothing that git can see as changed is taken for clean (TRDD-3SBC0EYR) ---
cl=$base/clean
mkdir "$cl" "$cl/sub"
git -C "$cl" init -q -b main
echo one >"$cl/a"
echo two >"$cl/sub/b"
git -C "$cl" add .
git -C "$cl" commit -q -m one
git -C "$cl" config status.branch true
git -C "$cl" config status.showStash true
programs() { # programs <folder>: how many git commands one run of the script starts there
	rm -f "$base/scratch/trace-count"
	GIT_TRACE=$base/scratch/trace-count sh "$base/snap.sh" "$1" || return 1
	grep -c 'built-in: git' "$base/scratch/trace-count"
}
ok "clean tree: three git commands" eq "$(programs "$cl")" 3
ok "clean tree, from a subfolder: three git commands" eq "$(programs "$cl/sub")" 3
ok "clean tree: no ref" eq "$(refs "$cl" refs/jev-auto-allow)" 0
echo changed >"$cl/sub/b"
snap "$cl/sub"
ok "a change seen from a subfolder is saved" eq "$?:$(refs "$cl" refs/jev-auto-allow/snapshots)" "0:1"
ok "a changed tree: at most ten git commands" test "$(programs "$cl")" -le 10
git -C "$cl" add sub/b
snap "$cl"
ok "a change that is only staged is saved" eq "$?:$(refs "$cl" refs/jev-auto-allow/snapshots)" "0:2"
git -C "$cl" commit -q -m two
chmod +x "$cl/a"
snap "$cl"
ok "a changed file mode is saved" eq "$?:$(refs "$cl" refs/jev-auto-allow/snapshots)" "0:3"
chmod -x "$cl/a"
echo later >"$cl/later"
git -C "$cl" add -N later
snap "$cl"
ok "a file named to git but not staged yet is saved" eq "$?:$(refs "$cl" refs/jev-auto-allow/snapshots)" "0:4"
git -C "$cl" rm -q --cached later
git -C "$cl" -c protocol.file.allow=always submodule add -q "$cl" module 2>/dev/null
git -C "$cl" commit -q -m module
git -C "$cl" config submodule.module.ignore all
git -C "$cl/module" commit -q --allow-empty -m moved
n=$(refs "$cl" refs/jev-auto-allow/snapshots)
snap "$cl"
ok "a submodule at another commit is saved, although the repository ignores submodules" eq "$?:$(refs "$cl" refs/jev-auto-allow/snapshots)" "0:$((n + 1))"
cp "$cl/.git/index" "$base/scratch/index"
echo damaged >"$cl/.git/index"
snap "$cl" 2>/dev/null
ok "an index git cannot read is a failure, never a clean tree" eq "$?" 1
cp "$base/scratch/index" "$cl/.git/index"

# --- many stashes: one that is saved already starts no git command of its own, a new one is still saved (TRDD-3SBC0EYR) ---
ms=$base/many-stashes
mkdir "$ms"
git -C "$ms" init -q -b main
echo base >"$ms/f"
git -C "$ms" add f
git -C "$ms" commit -q -m base
add_stash() { # add_stash <text>
	echo "$1" >"$ms/f"
	git -C "$ms" stash -q
}
git_runs() { # git_runs <name>: how many git commands one run of the script starts
	GIT_TRACE=$base/scratch/$1 sh "$base/snap.sh" "$ms"
	grep -c 'built-in: git' "$base/scratch/$1"
}
add_stash 1
snap "$ms"
runs_one=$(git_runs trace-stash-one)
for n in 2 3 4 5 6; do add_stash "$n"; done
snap "$ms"
ok "six stashes: every one gets a ref" eq "$(refs "$ms" refs/jev-auto-allow/stashes)" 6
runs_six=$(git_runs trace-stash-six)
ok "control: the trace records the git commands of a run" test "$runs_one" -gt 0
ok "six saved stashes start no more git commands than one" eq "$runs_six" "$runs_one"
add_stash 7
new=$(git -C "$ms" rev-parse 'stash@{0}')
touch "$ms/.git/refs/jev-auto-allow/stashes/$new.lock"
snap "$ms" 2>/dev/null
ok "a stash that cannot be saved makes the run fail" eq "$?" 1
rm "$ms/.git/refs/jev-auto-allow/stashes/$new.lock"
snap "$ms"
ok "the same stash is saved by the next run" eq "$?:$(refs "$ms" refs/jev-auto-allow/stashes)" "0:7"
# A git that fails on one command only: the snapshot must fail, not take the answer for nothing to save.
mkdir "$base/failing"
real_git=$(command -v git)
cat >"$base/failing/git" <<'EOF'
#!/bin/sh
for word in "$@"; do [ "$word" = "$FAIL_ON" ] && exit 1; done
exec "$REAL_GIT" "$@"
EOF
chmod +x "$base/failing/git"
fails_on() { REAL_GIT=$real_git FAIL_ON=$1 PATH="$base/failing:$PATH" sh "$base/snap.sh" "$2" 2>/dev/null; }
fails_on nothing-at-all "$ms"
ok "control: the same git without a failure: exit 0" eq "$?" 0
fails_on stash "$ms"
ok "git stash list fails: the run fails" eq "$?" 1
fails_on for-each-ref "$ms"
ok "git for-each-ref fails: the run fails" eq "$?" 1
fails_on status "$ms"
ok "git status fails: the run fails" eq "$?" 1
echo pending >"$ms/f"
fails_on nothing-at-all "$ms"
ok "control: a changed tree and git without a failure: exit 0" eq "$?" 0
fails_on write-tree "$ms"
ok "git write-tree fails without a merge conflict: the run fails" eq "$?" 1
git -C "$ms" checkout -q -- f
add_stash 8
new=$(git -C "$ms" rev-parse 'stash@{0}')
rm "$ms/.git/logs/refs/stash"
snap "$ms"
ok "a stash whose log is gone is saved" eq "$?:$(git -C "$ms" for-each-ref --format='%(refname:short)' "refs/jev-auto-allow/stashes/$new" | wc -l | tr -d ' ')" "0:1"
# Control: the same steps without the script lose the stash, so the check above can fail.
c=$base/control
mkdir "$c"
git -C "$c" init -q -b main
echo base >"$c/f"
git -C "$c" add f
git -C "$c" commit -q -m base
echo stashed >"$c/f"
git -C "$c" stash -q
chash=$(git -C "$c" rev-parse 'stash@{0}')
git -C "$c" stash drop -q
git -C "$c" reflog expire --expire=now --all
git -C "$c" gc --prune=now -q
ok "control: without a ref the dropped stash is gone after gc" gone "$c" "$chash"

# --- a repository configured to run an fsmonitor program: the script must not run it ---
f=$base/fsm
mkdir "$f"
git -C "$f" init -q -b main
echo x >"$f/a"
git -C "$f" add a
git -C "$f" commit -q -m x
printf '#!/bin/sh\ntouch "%s/marker"\nprintf "\\0"\n' "$base/scratch" >"$base/scratch/fsm.sh"
chmod +x "$base/scratch/fsm.sh"
git -C "$f" config core.fsmonitor "$base/scratch/fsm.sh"
echo y >"$f/a"
git -C "$f" status >/dev/null 2>&1
ok "control: a plain git status in that repository runs the fsmonitor program" test -f "$base/scratch/marker"
rm -f "$base/scratch/marker"
snap "$f"
rc=$?
ok "fsmonitor repository: exit 0 and one snapshot ref" eq "$rc:$(refs "$f" refs/jev-auto-allow/snapshots)" "0:1"
ok "the fsmonitor program was not run by the script" test ! -e "$base/scratch/marker"

gone=$base/vanished
snap "$gone"
rc=$?
ok "a lone folder that has vanished from disk: exit 0" eq "$rc" 0
snap "$gone" "$r"
rc=$?
ok "a folder that has vanished from disk, named first: exit 0" eq "$rc" 0
# --- not a repository, and no leftovers ---
n=$base/plain
mkdir "$n"
snap "$n"
rc=$?
ok "a folder where git fails: exit 1" eq "$rc" 1
snap "$r" "$n"
rc=$?
ok "a repository, then a folder where git fails: exit 1" eq "$rc" 1
ok "the script leaves no temporary folder behind" eq "$(find "$base/tmp" -mindepth 1 | wc -l | tr -d ' ')" 0

# --- a merge conflict: nothing changes, and the snapshot is named -conflict ---
mc=$base/merge
mkdir "$mc"
git -C "$mc" init -q -b main
echo base >"$mc/a"
git -C "$mc" add a
git -C "$mc" commit -q -m base
git -C "$mc" switch -q -c other
echo other >"$mc/a"
git -C "$mc" commit -q -a -m other
git -C "$mc" switch -q main
echo main >"$mc/a"
git -C "$mc" commit -q -a -m main
git -C "$mc" merge -q other >/dev/null 2>&1
ok "merge conflict: the index holds unmerged entries" test -n "$(git -C "$mc" ls-files -u)"
b=$(state "$mc")
snap "$mc"
rc=$?
ok "merge conflict: exit 3 (the staged files are not saved) and nothing changed" eq "$rc:$b" "3:$(state "$mc")"
snap "$mc"
ok "merge conflict, already saved: still exit 3" eq "$?" 3
ok "merge conflict: one snapshot ref, named -conflict" eq "$(git -C "$mc" for-each-ref --format="%(refname)" refs/jev-auto-allow/snapshots | grep -c -- "-conflict\$")" 1

# --- the save before a forced removal of a worktree (issue 96) ---
save() { sh "$base/save.sh" "$1"; }
wm=$base/save-main
mkdir "$wm"
git -C "$wm" init -q -b main
printf 'node_modules/\n.env\n' >"$wm/.gitignore"
echo base >"$wm/a"
git -C "$wm" add .
git -C "$wm" commit -q -m base
new_wt() { # new_wt <name>: a detached worktree with a commit of its own, a changed, a new and an ignored file
	git -C "$wm" worktree add -q --detach "$base/$1"
	echo own >"$base/$1/own"
	git -C "$base/$1" add own
	git -C "$base/$1" commit -q -m "own $1"
	echo changed >"$base/$1/a"
	echo new >"$base/$1/new file"
	echo hidden >"$base/$1/.env"
}
saved_refs() { git -C "$wm" for-each-ref --format='%(refname)' refs/jev-auto-allow/worktrees; }
new_wt w1
printf 'staged\n' >"$base/w1/a"
git -C "$base/w1" add a
echo changed >"$base/w1/a"
b=$(state "$base/w1")
save "$base/w1"
ok "worktree save: exit 0" eq "$?" 0
ok "worktree save: nothing in the worktree changed" eq "$b" "$(state "$base/w1")"
one=$(saved_refs)
ok "worktree save: exactly one ref" eq "$(printf '%s\n' "$one" | grep -c .)" 1
git -C "$wm" worktree remove --force "$base/w1"
ok "worktree save: the worktree is gone" test ! -e "$base/w1"
ok "worktree save: the changed file is in the ref" eq "$(git -C "$wm" show "$one:a")" changed
ok "worktree save: the new file is in the ref" eq "$(git -C "$wm" show "$one:new file")" new
ok "worktree save: the staged version that differed is kept too" eq "$(git -C "$wm" show "$one^2:a")" staged
ok "worktree save: the commit made only there is reachable" eq "$(git -C "$wm" log -1 --format=%s "$one^1")" "own w1"
ok "worktree save: an ignored file is not saved" eq "$(git -C "$wm" ls-tree -r --name-only "$one" | grep -c '^\.env$')" 0
git -C "$wm" worktree add -q --detach "$base/back" "$one"
ok "worktree save: a worktree made from the ref has the files back" eq "$(cat "$base/back/a" "$base/back/new file" | tr '\n' ' ')" "changed new "
new_wt w2
git -C "$base/w2" init -q nested
echo inner >"$base/w2/nested/x"
git -C "$base/w2/nested" add x
git -C "$base/w2/nested" commit -q -m inner
save "$base/w2" 2>/dev/null
ok "worktree save: a nested repository makes it fail" eq "$?" 1
new_wt w3
git -C "$base/w3" -c protocol.file.allow=always submodule add -q "$wm" sub 2>/dev/null
save "$base/w3" 2>/dev/null
ok "worktree save: a submodule makes it fail" eq "$?" 1
new_wt w4
mkdir "$base/w4/deep"
save "$base/w4/deep" 2>/dev/null
ok "worktree save: a folder that is not the top of a checkout fails" eq "$?" 1
save "$base/no-such-folder" 2>/dev/null
ok "worktree save: a missing folder fails" eq "$?" 1
ok "worktree save: the failed ones left no ref" eq "$(saved_refs)" "$one"
ok "worktree save: no temporary folder is left" eq "$(find "$base/tmp" -mindepth 1 | wc -l | tr -d ' ')" 0

# --- a linked worktree: its changed file is saved when the script is given the worktree folder ---
lw=$base/linked
mkdir "$lw"
git -C "$lw" init -q -b main
echo base >"$lw/a"
git -C "$lw" add a
git -C "$lw" commit -q -m base
git -C "$lw" worktree add -q -b wtbranch "$base/wt"
echo wtwork >"$base/wt/a"
snap "$base/wt"
rc=$?
ok "linked worktree: exit 0" eq "$rc" 0
lwref=
for candidate in $(git -C "$lw" for-each-ref --format="%(refname)" refs/jev-auto-allow/snapshots); do
	[ "$(git -C "$lw" show "$candidate:a")" = wtwork ] && lwref=$candidate
done
ok "linked worktree: a snapshot holds the changed file" test -n "$lwref"

# --- a nested repository: the outer root and the inner folder are both passed; the inner change is saved in the inner repository ---
nr=$base/outer
mkdir "$nr"
git -C "$nr" init -q -b main
echo outer >"$nr/a"
git -C "$nr" add a
git -C "$nr" commit -q -m outer
ni=$nr/inner
mkdir "$ni"
git -C "$ni" init -q -b main
echo inner >"$ni/x"
git -C "$ni" add x
git -C "$ni" commit -q -m inner
echo changed >"$ni/x"
snap "$nr" "$ni"
rc=$?
ok "nested repository: exit 0 and one snapshot ref in the inner repository" eq "$rc:$(refs "$ni" refs/jev-auto-allow/snapshots)" "0:1"
ok "nested repository: the inner snapshot holds the changed file" eq "$(git -C "$ni" show "$(git -C "$ni" for-each-ref --format="%(refname)" refs/jev-auto-allow/snapshots):x")" changed

# --- a .git folder, a bare repository with a linked worktree, and a nested repository whose .git file points nowhere ---
snap "$nr" "$nr/.git"
rc=$?
ok "a .git folder passed after its repository: exit 0" eq "$rc" 0
bare=$base/bare.git
git clone -q --bare "$nr" "$bare"
bwt=$base/bare-wt
git -C "$bare" worktree add -q -b bwtbranch "$bwt" main
echo bare-changed >"$bwt/a"
snap "$bare" "$bwt"
rc=$?
ok "a bare repository, then its linked worktree with a change: exit 0" eq "$rc" 0
ok "a bare repository, then its linked worktree: one snapshot ref holds the change" test "$(git -C "$bare" show "$(git -C "$bare" for-each-ref --format="%(refname)" refs/jev-auto-allow/snapshots):a" 2>/dev/null)" = bare-changed
ok "a bare repository, then its linked worktree: exactly one snapshot ref" eq "$(refs "$bare" refs/jev-auto-allow/snapshots)" 1
broken=$nr/broken
mkdir "$broken"
printf "gitdir: /nonexistent-aa\n" >"$broken/.git"
snap "$nr" "$broken"
rc=$?
ok "a folder whose .git file points nowhere: exit 1" eq "$rc" 1
# --- two folders of one repository: one snapshot, and the second folder does no git work (a dedupe that fails shows as a doubled write-tree count) ---
tw=$base/twofold
mkdir "$tw" "$tw/sub"
git -C "$tw" init -q -b main
echo one >"$tw/a"
git -C "$tw" add a
git -C "$tw" commit -q -m one
echo two >"$tw/a"
GIT_TRACE=$base/scratch/trace-one sh "$base/snap.sh" "$tw"
GIT_TRACE=$base/scratch/trace-two sh "$base/snap.sh" "$tw" "$tw/sub"
wt_one=$(grep -c write-tree "$base/scratch/trace-one")
wt_two=$(grep -c write-tree "$base/scratch/trace-two")
ok "two folders of one repository: one snapshot ref" eq "$(refs "$tw" refs/jev-auto-allow/snapshots)" 1
ok "control: the trace records the write-tree runs of one folder" test "$wt_one" -gt 0
ok "two folders of one repository: the same write-tree runs as one folder" eq "$wt_one" "$wt_two"

# --- a nested repository under the inner repository, passed as a folder of its own: it still gets its own snapshot ---
deep=$ni/deep
mkdir "$deep"
git -C "$deep" init -q -b main
echo deep >"$deep/d"
git -C "$deep" add d
git -C "$deep" commit -q -m deep
echo deepchanged >"$deep/d"
snap "$ni" "$deep"
rc=$?
ok "nested repository under the inner repository: exit 0 and one snapshot ref of its own" eq "$rc:$(refs "$deep" refs/jev-auto-allow/snapshots)" "0:1"

snap "$ni/deep"
rc=$?
ok "a nested repository passed alone as a subfolder path of the inner repository: exit 0 and one snapshot ref of its own" eq "$rc:$(refs "$deep" refs/jev-auto-allow/snapshots)" "0:1"

# --- repository hooks: the script must not run them; a plain git command in the same repository does run them ---
hk=$base/hooks
mkdir "$hk"
git -C "$hk" init -q -b main
echo h >"$hk/a"
git -C "$hk" add a
git -C "$hk" commit -q -m h
printf "#!/bin/sh\ntouch \"\$HOME/index-marker\"\n" >"$hk/.git/hooks/post-index-change"
printf "#!/bin/sh\ntouch \"\$HOME/ref-marker\"\n" >"$hk/.git/hooks/reference-transaction"
chmod +x "$hk/.git/hooks/post-index-change" "$hk/.git/hooks/reference-transaction"
echo h2 >"$hk/a"
git -C "$hk" add a
git -C "$hk" update-ref refs/test/control HEAD
ok "control: a plain git command runs post-index-change" test -f "$base/home/index-marker"
ok "control: a plain git command runs reference-transaction" test -f "$base/home/ref-marker"
rm -f "$base/home/index-marker" "$base/home/ref-marker"
snap "$hk"
rc=$?
ok "hooks repository: exit 0 and one snapshot ref" eq "$rc:$(refs "$hk" refs/jev-auto-allow/snapshots)" "0:1"
ok "the script does not run post-index-change" test ! -e "$base/home/index-marker"
ok "the script does not run reference-transaction" test ! -e "$base/home/ref-marker"

# --- timing on many small tracked files with one changed (SNAPSHOT_FILES, 20000 when not set) ---
files=${SNAPSHOT_FILES:-20000}
p=$base/big
mkdir "$p"
git -C "$p" init -q -b main
i=0
while [ "$i" -lt "$files" ]; do
	echo "file $i" >"$p/f$i"
	i=$((i + 1))
done
git -C "$p" add -A >/dev/null
git -C "$p" commit -q -m big
echo changed >"$p/f777"
t0=$(node -e 'console.log(Date.now())')
snap "$p"
rc=$?
t1=$(node -e 'console.log(Date.now())')
ok "$files files, one changed: exit 0 and one snapshot ref" eq "$rc:$(refs "$p" refs/jev-auto-allow/snapshots)" "0:1"
echo "timing: $files tracked files, one changed: $(node -e 'console.log(((process.argv[2] - process.argv[1]) / 1000).toFixed(2))' "$t0" "$t1") s"
t0=$(node -e 'console.log(Date.now())')
snap "$p"
t1=$(node -e 'console.log(Date.now())')
echo "timing: the same state again (already saved): $(node -e 'console.log(((process.argv[2] - process.argv[1]) / 1000).toFixed(2))' "$t0" "$t1") s"

if [ "$fails" -ne 0 ]; then
	echo "$fails check(s) failed"
	exit 1
fi
echo "all checks passed"
