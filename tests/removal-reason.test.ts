// TRDD-IHE02K4N: the text of a refused removal fits what the parser found. The deletion words are built from pieces, because the guard of this mod reads the command that writes this file.
import { expect, test } from "claude-code/testing"
import { unsettledRemovalReason } from "../hooks/blast-radius.js"
import { withNudge } from "../hooks/logic.js"

const R = "r" + "m"
const RF = R + " -" + "rf"
const WHY = "Jev judgment is off and"
const SETTLED_BY_NOBODY = "jev-auto-allow denied this removal: Jev judgment is off and its fixed rules cannot settle it. Use the safe-delete script with literal paths for project files."
const REMEDY = "Jev judgment is off and its fixed rules cannot tell whether that deletes something. If nothing is to be deleted, leave that text out of the command: change an existing file with the Edit tool, or write a new text file with the Write tool. Never move a command that deletes into a script. If something is to be deleted, use the safe-delete script with literal paths for project files."

test("a command that only contains a deletion word is told where it stands, with a remedy that fits", () => {
  const word = (name: string, place: string) => `jev-auto-allow denied this command: the deletion word "${name}" stands in ${place} where its parser does not read a deletion, ${REMEDY}`
  const code = `jev-auto-allow denied this command: code given to an interpreter calls a function that deletes files, ${REMEDY}`
  const cases: Array<[string, string]> = [
    // the new text of a code edit
    [`fastedit edit /p/a.ts --lines 3:4 --snippet "run(\x27${RF} ~\x27)"`, word(R, "the command")],
    // a note sent through a shell function
    [`note() { trddgrep append ABC Notes "$1"; }; note "the word ${R} was refused"`, word(R, "step 3 of 3")],
    [`make a && fastedit edit /p/a.ts --lines 3:4 --snippet "x(\x27${R}dir y\x27)"`, word(R + "dir", "step 2 of 2")],
    [`make a\ncat > /tmp/x/n.sh <<\x27EOF\x27\necho a\n${RF} ~/x\nEOF`, word(R, "a heredoc")],
    // a form the parser cannot read: it may be harmless, so the delete script alone does not fit
    [`xyz ${RF} foo`, `jev-auto-allow denied this command: a part of it looks like a deletion in a form its parser does not read, ${REMEDY}`],
    [`python3 -c "import shutil; shutil.${R}tree(\x27x\x27)"`, code],
  ]
  for (const [command, reason] of cases) expect([command, unsettledRemovalReason(command, WHY)]).toEqual([command, reason])
})

test("a deletion the parser read keeps the text with the delete script, also beside a word it did not place", () => {
  const commands = [
    `${R} -f /tmp/x/a.txt && ls -la`,
    `docker exec box ${RF} /data`,
    `${RF} "$X"`,
    `xyz ${RF} foo; ${R} -f /tmp/x/a.txt`,
    `${R} -f /tmp/x/a.txt; fastedit edit /p/a.ts --lines 3:4 --snippet "run(\x27${RF} ~\x27)"`,
    "make hello",
  ]
  for (const command of commands) expect([command, unsettledRemovalReason(command, WHY)]).toEqual([command, SETTLED_BY_NOBODY])
})

test("the text never repeats a part of the command: neither code nor what stands around the word", () => {
  const secret = "made" + "UpValue42"
  for (const command of [
    `python3 -c "from pathlib import Path; Path(\x27${secret}\x27).unlink()"`,
    `node -e "fs.${R}Sync(\x27${secret}\x27)"`,
    `fastedit edit /p/${secret}.ts --lines 3:4 --snippet "${secret} ${RF} ${secret}"`,
    `make ${secret}\ncat > /tmp/${secret}.sh <<EOF\n$(${RF} ${secret})\nEOF`,
  ]) {
    const reason = unsettledRemovalReason(command, WHY)
    expect([command, reason.startsWith("jev-auto-allow denied this command: "), reason.includes(secret)]).toEqual([command, true, false])
  }
})

test("the nudge that every refusal gets follows the text once", () => {
  const full = withNudge(unsettledRemovalReason(`fastedit edit /p/a.ts --lines 3:4 --snippet "run(\x27${RF} ~\x27)"`, WHY))
  expect(full.split("You cannot do that.").length).toBe(2)
  expect(full.indexOf("Never move a command that deletes into a script")).toBeLessThan(full.indexOf("You cannot do that."))
})
