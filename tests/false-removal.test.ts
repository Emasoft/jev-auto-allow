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

test("issue 1: a comparison in arithmetic with a nested command is not a redirect", () => {
  const quiet = [
    "echo $(( $(date +%s)>3?1:0 ))",
    "n=$(($(nproc)>4?4:1))",
    "n=$((\"$first\">3?first-3:1))",
    "echo $(( `date +%s`>3?1:0 ))",
    "cat <<EOF\n$(( $(nproc)>4?4:1 ))\nEOF",
  ]
  expect(quiet.filter(removal)).toEqual([])
})

test("issue 1: what arithmetic runs is still read", () => {
  const loud = [
    "echo $(( $(git clean -fdx)>3 ))",
    "echo $(( `git clean -fdx`>3 ))",
    "echo $(( $(echo \")\"; git clean -fdx)>3 ))",
    "echo $(( $(a #)\ngit clean -fdx)>3 ))",
  ]
  expect(loud.filter((command) => !removal(command))).toEqual([])
})
