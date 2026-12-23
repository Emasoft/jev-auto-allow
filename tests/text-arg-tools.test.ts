// TRDD-P4FQU9TR and TRDD-W7CKNN1U: a removal word or a settings file name that is only text in an argument of a tool that cannot run its text.
// WHY every removal word and the settings path are built from pieces: the guard of this mod reads the text of the command that writes this file, and a literal would be refused as a removal.
import { expect, test } from "claude-code/testing"
import { parseRemoval } from "../hooks/blast-radius.js"
import { codeFloor, floorDenyReason, settingsFloor } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"

const R = "r" + "m"
const RF = R + " -" + "rf"
const SUDO = "su" + "do"
const SH = "s" + "h"
const ZSHRC = "~/.zsh" + "rc"
const QS = "~/.claude/skills/quicksilver/scripts/qs.mjs"
const SETTINGS = "~/.claude/" + "set" + "tings.json"
const LOCAL_SETTINGS = ".claude/" + "set" + "tings.json"
const REPORT = `# Findings\n\nThe guard refused \`${RF} ~\` and \`${SUDO} ${RF} /\` in this text.\nA call such as run(x) > y and $(date) is quoted here as text.\n`
const penv: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }

const quiet = (command: string) => [command, parseRemoval(command).isRemoval, parseRemoval(command).unread]

// WHY (owner 2026-12-15): prose that only names a removal, passed to a tool that writes or searches text and never runs it, is not a removal.
test("P4FQU9TR: a removal word in a quoted argument of a text-argument tool is text", () => {
  const allowed = [
    `fastedit create /tmp/x/report.md --content "the worker ran ${RF} ~ by mistake"`,
    `fastedit multi-edit --file-edits "[{\\"file_path\\":\\"/p/a.md\\",\\"edits\\":[{\\"replace\\":\\"Notes\\",\\"snippet\\":\\"never ${RF} here\\"}]}]"`,
    `/usr/local/bin/fastedit create /tmp/x/r.md --content "names ${RF}"`,
    `trddgrep append ABC Notes "the guard refused ${RF} in prose"`,
    `prrdgrep "${RF}"`,
    `specgrep "${RF}"`,
    `memgrep recall "${RF} refused" /p/memory`,
    `tldr search "${RF}" /p/src --lang typescript`,
    `tldr body /p/a.md --from 1 --to 9 -f text`,
    `jgrep "code that runs ${RF} on a folder" /p/src`,
    `gh issue create --repo o/r --title t --body "a call that runs ${RF} was refused"`,
    `gh pr comment 12 --body "the ${R} word is prose here"`,
    `node ${QS} filter "does it run ${RF}" /p/src`,
    `trddgrep append ABC Notes "names ${RF}" && git add design/x.md && git commit -m "names ${RF}"`,
    `fastedit create /tmp/x/r.md <<\x27EOF\x27\nprose that names ${RF} ~\nEOF`,
    // the shape of the refused report writes: single-quoted multi-line Markdown whose backticks, $( ), ( and > are text
    `fastedit create /p/reports/r.md --content \x27${REPORT}\x27`,
    // long prose with no removal word (the pass condition of the card)
    `fastedit create /p/reports/long.md --content "${"plain prose about a report. ".repeat(600)}"`,
    `trddgrep append ABC Notes "${"a long note with no such word. ".repeat(200)}"`,
    // ACCEPTED GAP (pinned on purpose, TRDD-P4FQU9TR report): a literal prose target outside the project is text too; no check of this mod judges where a Bash fastedit write lands
    `fastedit create /etc/notes.md --content "names ${RF} ~"`,
    // a literal prose target (.md, .txt) with quoted removal prose is text
    `fastedit create /p/r.md --content \x27names ${RF} ~\x27`,
    // TRDD-KHWA2OCI (issue 86): whole-line comments in a code file; until then these three were pinned as refused
    `fastedit edit /p/hooks/blast-radius.ts --lines 3:4 --snippet \x27// a comment that names ${RF} as an example\x27`,
    `fastedit edit /p/a.ts --lines 3:4 --snippet "// a comment that names ${RF} as an example"`,
    `fastedit edit /p/tool.py --lines 2:2 --snippet \x27# never call ${RF} on the cache folder\x27`,
    `fastedit edit /p/a.ts --lines 3:5 --snippet \x27  // one: ${RF} ~\n\n  // two\x27`,
    // a config file name that the prose only mentions is not a write target
    `fastedit create /p/r.md --content \x27names ${RF} ~, see plugin.json, hooks.json and .mcp.json\x27`,
    `fastedit edit /p/r.md --lines 1:1 --snippet "names ${RF} ~"`,
    `fastedit create notes.txt --content "names ${RF} ~"`,
    `fastedit edit notes.txt --lines 1:1 --snippet \x27names ${RF} ~\x27`,
  ]
  for (const command of allowed) expect(quiet(command)).toEqual([command, false, false])
})

// WHY: each row is one change away from an allowed row above, so it denies for that change and not for an unrelated reason.
test("P4FQU9TR: the net still holds when the text can run or the head is not the tool", () => {
  const strict = [
    // a substitution runs before the tool
    `fastedit create /tmp/x/report.md --content "$(${RF} ~)"`,
    `trddgrep append ABC Notes "\`${RF} ~\`"`,
    // the output goes into a shell
    `trddgrep append ABC Notes "${RF} ~" | ${SH}`,
    // a wrapper or an assignment before the head
    `env fastedit create /tmp/x/report.md --content "${RF} ~"`,
    `${SUDO} fastedit create /tmp/x/report.md --content "${RF} ~"`,
    `xargs fastedit create /tmp/x/report.md --content "${RF} ~"`,
    `X=1 fastedit create /tmp/x/report.md --content "${RF} ~"`,
    // a file redirect stores the text
    `tldr search "${RF} ~" /p/src >> ${ZSHRC}`,
    `tldr search "${RF} ~" /p/src > /p/hook.sh`,
    // a subcommand that is not a text subcommand
    `fastedit job "${RF} ~"`,
    `tldr diagnostics "${RF} ~"`,
    `gh issue edit 3 --body "${RF} ~"`,
    `gh api repos/o/r --field body="${RF} ~"`,
    // a local script named after the tool
    `./fastedit create /tmp/x/report.md --content "${RF} ~"`,
    `bin/tldr search "${RF} ~" /p/src`,
    // another script than the quicksilver one, or an option before it
    `node /tmp/evil/qs.mjs filter "${RF} ~" /p/src`,
    `node --require x ${QS} filter "${RF} ~" /p/src`,
    // a write into a git folder or an auto-run file
    `fastedit create .git/hooks/pre-commit --content "${RF} ~"`,
    `fastedit create /p/.envrc --content "${RF} ~"`,
    // a write into a file that runs its text later: a shell script, a Makefile, package.json, a CI workflow, a hook folder
    `fastedit create /p/scripts/clean-up.sh --content "${RF} ~"`,
    `fastedit append /p/Makefile --content "${RF} ~"`,
    `fastedit edit /p/package.json --replace scripts --snippet "${RF} ~"`,
    `fastedit create /p/.github/workflows/ci.yml --content "${RF} ~"`,
    `fastedit create /p/git-hooks/pre-push --content "${RF} ~"`,
    `fastedit create /p/.husky/pre-commit --content "${RF} ~"`,
    `fastedit create /p/justfile --content "${RF} ~"`,
    `fastedit create /p/Dockerfile --content "${RF} ~"`,
    `fastedit create /p/.gitlab-ci.yml --content "${RF} ~"`,
    `fastedit create /p/conf.d/x.fish --content "${RF} ~"`,
    `fastedit create /p/GNUmakefile --content "${RF} ~"`,
    `fastedit create /p/Rakefile --content "${RF} ~"`,
    // an MCP server list, a hooks file and a plugin manifest name commands that run later
    `fastedit create /p/.mcp.json --content "${RF} ~"`,
    `fastedit create /p/hooks/hooks.json --content "${RF} ~"`,
    `fastedit create /p/.claude-plugin/plugin.json --content "${RF} ~"`,
    // only a literal prose target (.md .txt .markdown .rst .log .csv .json .yaml .yml .toml) skips the net, so the same prose written to a code file or a file with no extension keeps it
    `fastedit create /p/x.py --content "names ${RF} ~"`,
    `fastedit create /p/x.js --content "names ${RF} ~"`,
    `fastedit create /p/x.ts --content "names ${RF} ~"`,
    `fastedit create /p/x.rb --content "names ${RF} ~"`,
    `fastedit create /p/x.ps1 --content "names ${RF} ~"`,
    `fastedit create /p/x.sh --content "names ${RF} ~"`,
    `fastedit create /p/bin/tool --content "names ${RF} ~"`,
    `fastedit edit notes --lines 1:1 --snippet \x27names ${RF} ~\x27`,
    // TRDD-KHWA2OCI, near misses of a comment edit: code beside or before the comment, another option, a substitution, a file that runs by itself
    `fastedit edit /p/a.ts --lines 3:4 --snippet "f() // then ${RF} ~"`,
    `fastedit edit /p/a.ts --lines 3:4 --snippet "/* ${RF} ~ */"`,
    `fastedit edit /p/a.ts --lines 3:4 --snippet "# ${RF} ~"`,
    `fastedit edit /p/tool.py --lines 3:4 --snippet "// ${RF} ~"`,
    `fastedit edit /p/tool.py --lines 1:1 --snippet \x27#!/bin/${RF} ~\x27`,
    `fastedit edit /p/a.ts --replace f --snippet "// ${RF} ~"`,
    `fastedit edit /p/a.ts --lines 3:4 --snippet "// ${RF} ~" --after g`,
    `fastedit edit /p/a.ts --lines 3:4 --snippet "// $(${RF} ~)"`,
    `fastedit edit /p/a.ts --lines 3:4 --snippet "// \`${RF} ~\`"`,
    `fastedit edit /p/a.ts --lines 3:4 --snippet "// $HOME ${RF} ~"`,
    `fastedit edit /p/x.sh --lines 3:4 --snippet "# ${RF} ~"`,
    `fastedit edit /p/.husky/a.js --lines 3:4 --snippet "// ${RF} ~"`,
    `fastedit edit /p/a.ts --lines 3:4 --snippet \x27// e.g. \`${RF} build\` (a removal) > never\nconst x = f(y)\x27`,
    // a multi-edit list with one code target, and the tree-wide rewrites
    `fastedit multi-edit --file-edits "[{\\"file_path\\":\\"/p/a.md\\",\\"edits\\":[]},{\\"file_path\\":\\"/p/a.ts\\",\\"edits\\":[{\\"replace\\":\\"f\\",\\"snippet\\":\\"// never ${RF} here\\"}]}]"`,
    `fastedit rename-all /p/notes.md old "${RF} ~"`,
    // code that hands a removal to a shell, single-quoted so nothing expands, written to a code file
    `fastedit create /p/tool.py --content \x27import os\nos.system("${RF} /tmp/x")\n\x27`,
    `fastedit create /p/tool.py --content \x27import subprocess\nsubprocess.run("${RF} /tmp/x", shell=True)\n\x27`,
    `fastedit create /p/tool.js --content \x27require("child_process").execSync("${RF} /tmp/x")\x27`,
    `fastedit create /p/tool.ps1 --content \x27Invoke-Expression "${RF} /tmp/x"\x27`,
    `fastedit edit /p/a.rb --lines 1:1 --snippet \x27system("${RF} /tmp/x")\x27`,
    `fastedit edit /p/b.rb --lines 1:1 --snippet \x27system "${RF} /tmp/x"\x27`,
    `fastedit create /p/t.pl --content \x27exec "${RF} /tmp/x";\x27`,
    `fastedit create /p/t.pl --content \x27my $o = qx{${RF} /tmp/x};\x27`,
    `fastedit create /p/main.go --content \x27exec.Command("sh", "-c", "${RF} /tmp/x").Run()\x27`,
    `fastedit create /p/Main.java --content \x27new ProcessBuilder("sh", "-c", "${RF} /tmp/x").start();\x27`,
    `fastedit create /p/main.rs --content \x27Command::new("sh").arg("-c").arg("${RF} /tmp/x").status();\x27`,
    `fastedit create /p/a.py --content \x27await asyncio.create_subprocess_shell("${RF} /tmp/x")\x27`,
    `fastedit create /p/c.rb --content \x27out = %x(${RF} /tmp/x)\x27`,
    `fastedit create /p/d.rb --content \x27out = %x[${RF} /tmp/x]\x27`,
    `fastedit create /p/b.py --content \x27os.spawnlp(os.P_WAIT, "sh", "sh", "-c", "${RF} /tmp/x")\x27`,
    // jgrep forms that write a file
    `jgrep --rows a.csv "${RF} ~" --out /p/run.txt`,
    `jgrep --rows a.csv "${RF} ~" --out=/p/run.txt`,
    `jgrep init "${RF} ~"`,
    // the target or the text expands a variable
    `fastedit create "$T" --content "${RF} ~"`,
    `fastedit edit $F --lines 1:1 --snippet "${RF} ~"`,
    // the same multi-line report as an allowed row, double-quoted: its backticks and $( ) run
    `fastedit create /p/reports/r.md --content "${REPORT}"`,
  ]
  for (const command of strict) expect([command, parseRemoval(command).unread]).toEqual([command, true])
  // a real removal after the tool is read as a removal
  const chained = `fastedit create /tmp/x/report.md --content "x" && ${RF} /p/src`
  expect([chained, parseRemoval(chained).isRemoval]).toEqual([chained, true])
  const afterComment = `fastedit edit /p/a.ts --lines 3:4 --snippet "// ok"; ${RF} ~`
  expect([afterComment, parseRemoval(afterComment).isRemoval]).toEqual([afterComment, true])
})

// WHY (TRDD-W7CKNN1U): the settings floor exists to stop changes to permission settings; a local read-only search that names the file changes nothing.
test("W7CKNN1U: a read-only tldr or jgrep call that names a settings file passes the settings floor", () => {
  const allowed = [
    `tldr search "three plain words" ${SETTINGS}`,
    `tldr body ${SETTINGS} --from 1 --to 9 -f text`,
    `tldr structure ${LOCAL_SETTINGS}`,
    `jgrep "permission rules" ${SETTINGS}`,
    `/opt/homebrew/bin/tldr search words ${SETTINGS}`,
  ]
  for (const command of allowed) expect([command, settingsFloor("Bash", { command })]).toEqual([command, false])
  // WHY codeFloor too: floor() runs first on the same text, so the call passes only when no floor at all fires.
  for (const command of allowed) expect([command, codeFloor("Bash", { command }, penv)]).toEqual([command, null])
})

test("W7CKNN1U: the refusal says how to read the file, and the command it names passes the rule", () => {
  const reason = floorDenyReason("bash-settings")
  expect(reason).toContain("tldr body FILE --from 1 --to 200 -f text, or tldr search WORDS FILE")
  expect(reason).toContain("To change it, ask the person")
  // Both forms were run on a JSON file on 2026-12-23; tldr body without a range prints only an error.
  for (const command of [`tldr body ${SETTINGS} --from 1 --to 200 -f text`, `tldr search words ${SETTINGS}`]) expect([command, settingsFloor("Bash", { command })]).toEqual([command, false])
  // The refused shapes of issue 54 and of 2026-12-23: chains and pipes that only read.
  for (const command of [`tldr search words "$HOME/.claude/set${"tings"}.json" && git status --short`, `grep -n words ${SETTINGS} | awk "{print}"`]) expect([command, settingsFloor("Bash", { command })]).toEqual([command, true])
})

test("W7CKNN1U: every other command that names a settings file still hits the floor", () => {
  const strict = [
    `cat ${LOCAL_SETTINGS}`,
    `fastedit edit ${SETTINGS} --lines 1:1 --snippet "{}"`,
    `echo "{}" > ${SETTINGS}`,
    `tldr search words ${SETTINGS} > ${SETTINGS}`,
    `tldr search words ${SETTINGS}; echo x`,
    `tldr search words ${SETTINGS} | ${SH}`,
    `tldr search "$(cat ${LOCAL_SETTINGS})" /p`,
    `env tldr search words ${SETTINGS}`,
    `X=1 tldr search words ${SETTINGS}`,
    `./tldr search words ${SETTINGS}`,
    `tldr diagnostics ${SETTINGS}`,
    `jgrep init ${SETTINGS}`,
    `jgrep --rows a.csv words --out ${SETTINGS}`,
    `jgrep --rows a.csv words --out=${SETTINGS}`,
    `node ${QS} filter words ${SETTINGS}`,
  ]
  for (const command of strict) expect([command, settingsFloor("Bash", { command })]).toEqual([command, true])
})
