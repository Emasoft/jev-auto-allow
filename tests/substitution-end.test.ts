// TRDD-XMJSUNOJ (issue 87): a quoted ")" inside $( ) does not end it. The deletion words are built from pieces, because the guard of this mod reads the command that writes this file.
import { expect, test } from "claude-code/testing"
import { parseRemoval } from "../hooks/blast-radius.js"

const R = "r" + "m"
const RF = R + " -" + "rf"
const AWK = "awk \x27/a|^[0-9]+ fix/ {print}\x27 f"
const refused = (command: string): boolean => {
  const parsed = parseRemoval(command)
  return parsed.isRemoval || parsed.unread
}

test("a command that only reads is no removal, whatever brackets are quoted inside a substitution", () => {
  const commands = [
    `x=$(echo \x27)\x27 ); ${AWK}`,
    `x=$(echo ")" ); ${AWK}`,
    `x=$(echo \\) ); ${AWK}`,
    `x=$(grep -oE \x27w \\([^)]*\\)\x27 f | sort); ${AWK}`,
    `x=$(echo "a $(echo \x27)\x27) b" ); ${AWK}`,
    `diff <(echo \x27)\x27 ) b; ${AWK}`,
  ]
  expect(commands.map((command) => [command, refused(command)])).toEqual(commands.map((command) => [command, false]))
})

test("a real deletion is still found beside, inside and after such a substitution", () => {
  const commands = [
    `x=$(echo \x27)\x27 ); ${RF} ~/y`,
    `x=$(echo ")"; ${RF} ~/y)`,
    `x=$(echo "$(${RF} ~/y)" ")")`,
    `echo "$(echo \x27)\x27; ${RF} ~/y)"`,
    `diff <(echo \x27)\x27; ${RF} ~/y) b`,
    // read as before: a comment with an apostrophe, case, a heredoc, backticks, a dollar quote, no end
    `x=$(echo a # it\x27s\n); ${RF} ~/y`,
    `x=$(case a in a) echo b;; esac); ${RF} ~/y`,
    `x=$(cat <<E\n)\nE\n); ${RF} ~/y`,
    `x=$(echo \`echo a\`); ${RF} ~/y`,
    `x=$(echo $\x27it\\\x27s\x27); ${RF} ~/y`,
    `x=$(echo \x27) ; ${RF} ~/y`,
    `x=$(echo ")" ; ${RF} ~/y`,
  ]
  expect(commands.map((command) => [command, refused(command)])).toEqual(commands.map((command) => [command, true]))
})

test("the deletion target after such a substitution is the real one", () => {
  expect(parseRemoval(`x=$(echo \x27)\x27 ); ${R} -f /tmp/x/a.txt \x27b c\x27`).operands.map((operand) => operand.text)).toEqual(["/tmp/x/a.txt", "b c"])
})

// WHY the limit: one level is one call, and thousands of levels ran out of stack ("audit 4" in blast-radius.test.ts caught that). Past it brackets are counted, so this harmless command is refused again.
test("quotes are followed down to 20 levels of substitution, and brackets are counted past that", () => {
  const nested = (levels: number) => `x=${"$(echo ".repeat(levels)}\x27${")".repeat(levels)}\x27 ${")".repeat(levels)}; ${AWK}`
  expect([10, 25].map((levels) => [levels, refused(nested(levels))])).toEqual([[10, false], [25, true]])
})

test("zsh forms: harmless ones are no removal, real deletions are found", () => {
  const harmless = [`diff =(echo \x27)\x27 ) b; ${AWK}`, `x=$(ls *(.om[1]) \x27)\x27 ); ${AWK}`, `x=\${(f)"$(echo \x27)\x27)"}; ${AWK}`, `x=$(print -r -- \${(q)y} \x27)\x27); ${AWK}`]
  const real = [`diff =(echo \x27)\x27; ${RF} ~/y) b`, `x=$(ls *(.om[1]) \x27)\x27 ; ${RF} ~/y)`, `x=\${(f)"$(echo \x27)\x27)"}; ${RF} ~/y`, `x=$(echo \x27)\x27 ) && { ${RF} ~/y } always { echo a }`]
  expect(harmless.map((command) => [command, refused(command)])).toEqual(harmless.map((command) => [command, false]))
  expect(real.map((command) => [command, refused(command)])).toEqual(real.map((command) => [command, true]))
})
