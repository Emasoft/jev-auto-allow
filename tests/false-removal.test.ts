import { expect, test } from "claude-code/testing"
import { parseRemoval } from "../hooks/blast-radius.js"

const removal = (command: string): boolean => {
  const parsed = parseRemoval(command)
  return parsed.isRemoval || parsed.unread
}

test("issue 1: arithmetic and case patterns are not removals", () => {
  const quiet = [
    'n=$((first>3?first-3:1)); echo "$n"',
    "echo $(( (a+b)*2 > 1 ))",
    'case "$h" in *foo*) echo y;; *) echo n;; esac',
    "case $h in a|*b) echo y;; esac",
  ]
  expect(quiet.filter(removal)).toEqual([])
})

test("issue 1: a removal inside those forms is still read", () => {
  const loud = [
    "echo $(( $(rm -rf x) + 1 ))",
    "echo $((rm -rf x) )",
    "case $h in *) rm -rf x;; esac",
    "case $h in a|b) find . -delete;; esac",
    "n=$((1)); rm -rf x",
  ]
  expect(loud.filter((command) => !removal(command))).toEqual([])
})
