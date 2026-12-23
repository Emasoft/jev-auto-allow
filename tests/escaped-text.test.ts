// Issue 99: inside double quotes a backslash makes a backtick or $( plain text, so a command written there is only mentioned.
import { expect, test } from "claude-code/testing"
import { withoutMentionedCode } from "../hooks/blast-radius.js"
import { codeFloor, floor, unjudgedRisk } from "../hooks/logic.js"
import type { PathEnv } from "../hooks/logic.js"
import { nowMs, timedTest } from "./timing.js"

const env: PathEnv = { cwd: "/work/app", root: "/work/app", realRoot: "/work/app", rootResolved: true, home: "/Users/dev", roots: new Set(["Users", "tmp", "usr", "work"]) }
// WHY \x60: a backtick in this file would read as a template to the scanners.
const TICK = "\x60", ESCAPED = "\\\x60"
const COMMANDS = [["git reset --hard", "reset-hard"], ["git push --force origin main", "force-push"], ["git push --no-verify", "push-no-verify"]] as const
const both = (command: string) => [command, floor("Bash", { command }, env), codeFloor("Bash", { command }, env)]

test("issue 99: a command between escaped backticks, or in an escaped $( ), is a mention", () => {
  for (const [text] of COMMANDS) {
    const quiet = [
      `gh issue comment 1 --repo o/r --body "the rule for ${ESCAPED}${text}${ESCAPED} stops both"`,
      `git commit -m "docs: say ${ESCAPED}${text}${ESCAPED} and ${ESCAPED}x${ESCAPED}"`,
      `echo "a \\$(${text}) b"`,
      `echo "a \\\\${ESCAPED}${text}\\\\${ESCAPED} b"`,
      `I="I'm the agent"; cd /work/app && gh pr comment 1 --body "$I never ${ESCAPED}${text}${ESCAPED}" >/dev/null`,
      `trddgrep append X "Work log" "${ESCAPED}${text}${ESCAPED} is refused" 2>&1 | tail -2`,
      `fastedit create notes.md --content "never ${ESCAPED}${text}${ESCAPED}"`,
    ]
    for (const command of quiet) expect(both(command)).toEqual([command, null, null])
  }
})

test("issue 99: the same text is still refused wherever a shell runs it", () => {
  for (const [text, name] of COMMANDS) {
    const live = [
      `echo "a ${TICK}${text}${TICK} b"`,
      `echo "a $(${text}) b"`,
      // A pair of backslashes is one written backslash, so the backtick after it is live.
      `echo "a \\\\${TICK}${text}\\\\${TICK} b"`,
      `echo "${ESCAPED}x${ESCAPED} ${TICK}${text}${TICK}"`,
      `echo "$(echo ${TICK}${text}${TICK})"`,
      `echo "${ESCAPED}x${ESCAPED}"; ${text}`,
      `echo ${ESCAPED}; ${text}`,
    ]
    // A second shell reads the text once more, and there the backticks are live.
    const again = ["bash -c", "eval", "ssh host"].map((shell) => `${shell} "echo ${ESCAPED}${text}${ESCAPED}"`)
    for (const command of [...live, ...again, `echo "${ESCAPED}${text}${ESCAPED}" | sh`, `bash -c "echo \\$(${text})"`]) expect(both(command)).toEqual([command, name, name])
  }
})

// WHY: these read the text again, or keep it for something that does. The mod does not know each of them as a runner, so only the escaped form was ever refused; it must stay so.
test("issue 99: a command that is not known to treat its words as text keeps the strict reading", () => {
  for (const [text, name] of COMMANDS) {
    const said = `"${ESCAPED}${text}${ESCAPED}"`
    const strict = [
      ...["tcsh -c", "perl -e", "ruby -e", "php -r", "parallel", "tmux new", "npx -c", "env -S", "my-tool"].map((runner) => `${runner} ${said}`),
      `trap ${said} EXIT`, `echo ${said} | tcsh`, `echo ${said} > x.txt`, `{ echo ${said}; } | tcsh`, `(echo ${said}) | tcsh`, `echo ${said} && tcsh x`,
      `EDITOR=${said}; git commit`, `EDITOR=${said} git commit`, `PATH=/x; echo ${said}`, `echo() { eval "$1"; }; echo ${said}`, `git -c x=y commit -m ${said}`, `cat <<A\n${said}\nA`, `fastedit create x.sh --content ${said}`,
    ]
    for (const command of strict) expect(both(command)).toEqual([command, name, name])
  }
})

test("issue 99: only escaped pairs of a text-only command change", () => {
  expect(withoutMentionedCode(`echo "a ${ESCAPED}x${ESCAPED} \\$(y) \\"q\\" \\\\"`)).toBe(`echo "a _x_ _(y) \\"q\\" \\\\"`)
  // A written backslash, then a live variable.
  expect(withoutMentionedCode(`echo "\\\\$HOME ${ESCAPED}x${ESCAPED}"`)).toBe(`echo "\\\\$HOME _x_"`)
  for (const same of [`echo "a ${TICK}x${TICK}"`, `echo "\\\\${TICK}x\\\\${TICK}"`, `echo "${ESCAPED}x${ESCAPED} $(y)"`, `sh -c "${ESCAPED}x${ESCAPED}"`, "echo plain"]) expect(withoutMentionedCode(same)).toBe(same)
})

// Issue 100: inside a live pair of backticks an escaped one starts a nested command, and the shell runs it.
const TWICE = "\\\\\\\x60"
const nestedForms = (text: string) => [
  `echo "${TICK}echo ${ESCAPED}${text}${ESCAPED}${TICK}"`,
  `echo ${TICK}echo ${ESCAPED}${text}${ESCAPED}${TICK}`,
  `x=${TICK}ls ${ESCAPED}${text}${ESCAPED}${TICK}`,
  `echo "${TICK}echo ${ESCAPED}date${ESCAPED} ${ESCAPED}${text}${ESCAPED}${TICK} end"`,
  `echo "${TICK}echo ${ESCAPED}echo ${TWICE}${text}${TWICE}${ESCAPED}${TICK}"`,
  `bash -c '${`echo ${TICK}echo ${ESCAPED}${text}${ESCAPED}${TICK}`}'`,
]

test("issue 100: a command in nested backticks is refused, harmless ones are not", () => {
  for (const [text, name] of COMMANDS) for (const command of nestedForms(text)) expect(both(command)).toEqual([command, name, name])
  // Single quotes keep all of it as text. WHY not echo: its escaped pairs count as a mention before this reading.
  for (const [text] of COMMANDS) {
    const command = `my-tool '${TICK}echo ${ESCAPED}${text}${ESCAPED}${TICK}'`
    expect(both(command)).toEqual([command, null, null])
  }
  for (const command of nestedForms("date")) expect([...both(command), unjudgedRisk("Bash", { command }, env)]).toEqual([command, null, null, null])
})

test("issue 100: a secret read or a startup file write in nested backticks is a risk", () => {
  for (const [text, risk] of [["cat .env", "secret-read"], ["cat ~/.ssh/id_rsa", "secret-read"], ["touch ~/.profile", "home-persist"]] as const) {
    for (const command of nestedForms(text)) expect([command, unjudgedRisk("Bash", { command }, env)]).toEqual([command, risk])
  }
})

// The outer command keeps its words: a nested pair between them must not cut it in two.
test("issue 100: a removal of the home folder with a nested pair in the middle stays refused", () => {
  for (const command of [`echo ${TICK}rm -rf ${ESCAPED}echo x${ESCAPED} ~${TICK}`, `echo "${TICK}rm -rf ${ESCAPED}echo x${ESCAPED} ~${TICK}"`]) expect(both(command)).toEqual([command, "rm-root-home", "rm-root-home"])
})

test("issue 100: a nested command reads a variable that the same command set", () => {
  for (const command of nestedForms("cat $K").slice(0, 5)) expect([command, unjudgedRisk("Bash", { command: `K=.env; ${command}` }, env)]).toEqual([command, "secret-read"])
})

timedTest("issue 100: many nested pairs are judged fast", { timeoutMs: 120_000 }, () => {
  const pair = `${TICK}a ${ESCAPED}b${ESCAPED}${TICK} `
  for (const command of [`echo "${pair.repeat(1000)}"`, `echo ${pair.repeat(1000)}`, `echo "${TICK}${`${ESCAPED}b${ESCAPED} `.repeat(2000)}${TICK}"`]) {
    const started = nowMs()
    floor("Bash", { command }, env)
    unjudgedRisk("Bash", { command }, env)
    expect(nowMs() - started).toBeLessThan(1000)
  }
})
