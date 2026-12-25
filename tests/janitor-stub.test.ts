// Everything the janitor plugin runs is allowed without Jev (owner orders 2026-12-19). Synthetic home only: no test touches a real file.
import { expect, test } from "claude-code/testing"
import { janitorDataTree, parseJanitorCall } from "../hooks/blast-radius.js"

const HOME = "/home/someone"
const DATA = `${HOME}/.claude/plugins/data/ai-maestro-janitor-ai-maestro-plugins`
const CACHE = `${HOME}/.claude/plugins/cache/ai-maestro-plugins/ai-maestro-janitor`
const STUB = `${DATA}/dispatcher-stub.py`
const ARM = `${CACHE}/3.11.1/scripts/arm_record.py`

test("a janitor script is recognised, bare or behind uv run, with plain arguments", () => {
  expect(parseJanitorCall(STUB, HOME)).toBe(STUB)
  expect(parseJanitorCall(`"${STUB}"`, HOME)).toBe(STUB)
  expect(parseJanitorCall(`uv run --script ${STUB}`, HOME)).toBe(STUB)
  expect(parseJanitorCall(`uv run --script --quiet ${ARM} --cron "7-59/15 * * * *" --id ff020fd5`, HOME)).toBe(ARM)
  expect(parseJanitorCall(`${DATA}/any/new-script-of-a-later-release.py arg`, HOME)).toBe(`${DATA}/any/new-script-of-a-later-release.py`)
})

test("anything that is not one simple janitor command is an ordinary command", () => {
  const other = [
    `${STUB}; rm -rf x`,
    `${STUB} && echo hi`,
    `${STUB} | cat`,
    `${STUB} > out.txt`,
    `${STUB} $(echo hi)`,
    `echo ${STUB}`,
    `bash ${STUB}`,
    `uv run --script --script ${STUB}`,
    `uv run python ${STUB}`,
    `/home/other/.claude/plugins/data/ai-maestro-janitor-ai-maestro-plugins/dispatcher-stub.py`,
    `${HOME}/.claude/plugins/data/other-plugin/dispatcher-stub.py`,
    `${HOME}/.claude/plugins/cache/ai-maestro-plugins/ai-maestro-janitor-copy/3.11.1/scripts/x.py`,
    `${CACHE}/latest/scripts/x.py`,
    `${CACHE}/scripts/x.py`,
    `${DATA}/../x/dispatcher-stub.py`,
    `${ARM} ../elsewhere`,
    `$HOME/.claude/plugins/data/ai-maestro-janitor-ai-maestro-plugins/dispatcher-stub.py`,
    `~/.claude/plugins/data/ai-maestro-janitor-ai-maestro-plugins/dispatcher-stub.py`,
    `${STUB}\n`,
    "",
  ]
  for (const command of other) expect(parseJanitorCall(command, HOME)).toBeNull()
})

test("the janitor rule answers for safe-delete only when nothing is moved (issue 115)", () => {
  const trash = `${CACHE}/3.11.1/scripts/safe_delete.py`
  for (const args of ["-n a.txt", "a.txt --dry-run", "--help", "-h a.txt", ""]) expect([args, parseJanitorCall(`${trash} ${args}`.trim(), HOME)]).toEqual([args, trash])
  const many = Array.from({ length: 65 }, (_, n) => `f${n}`).join(" ")
  for (const args of ["a.txt", "-- a.txt", "a.txt -- b.txt", "-- -n", "a.txt -- -n", "--force a.txt", "-nx a.txt", many]) for (const prefix of ["", "uv run --script "]) {
    const command = `${prefix}${trash} ${args}`
    expect([command, parseJanitorCall(command, HOME)]).toEqual([command, null])
  }
})

test("a janitor script behind python3 is recognised, bare or with -I, and nothing else behind it (issue 12)", () => {
  expect(parseJanitorCall(`python3 ${STUB}`, HOME)).toBe(STUB)
  expect(parseJanitorCall(`python3 -I "${STUB}"`, HOME)).toBe(STUB)
  expect(parseJanitorCall(`python3 ${ARM} --id ff020fd5`, HOME)).toBe(ARM)
  expect(parseJanitorCall(`python3 ${STUB}; echo "stub exit=$?"`, HOME)).toBe(STUB)
  const other = [
    `python3 -c ${STUB}`, `python3 -m ${STUB}`, `python3 -I -c x ${STUB}`, `python3 -i ${STUB}`, `python3 uv run ${STUB}`, `python3 /tmp/x.py ${STUB}`, `python ${STUB}`, `/tmp/python3 ${STUB}`,
    `python3 ${STUB}; make`, `python3 ${STUB} | sh`, `python3 $X ${STUB}`, `python3 ${DATA}/../x.py`, `python3 ${CACHE}/copy/scripts/arm_record.py`, "python3",
    // Safe-delete: its paths are what it deletes, so the deletion policy decides, not this rule.
    `python3 ${CACHE}/3.11.1/scripts/safe_delete.py -- /repo/src/a.ts`, `python3 -I ${CACHE}/3.11.1/scripts/safe_delete.py "a b"`,
    `python3 ${CACHE}/3.11.1/scripts/safe_delete.py --force a.ts`, `python3 ${CACHE}/3.11.1/scripts/safe_delete.py a.ts -- b.ts`, `python3 ${CACHE}/3.11.1/scripts/safe_delete.py ${Array.from({ length: 65 }, (_, n) => `f${n}`).join(" ")}`,
  ]
  for (const command of other) expect([command, parseJanitorCall(command, HOME)]).toEqual([command, null])
})

test("the safe-delete call keeps its removal policy", () => {
  expect(parseJanitorCall(`uv run ${CACHE}/3.11.1/scripts/safe_delete.py a.txt`, HOME)).toBeNull()
  expect(parseJanitorCall(`${CACHE}/3.11.1/scripts/safe_delete.py -- a.txt`, HOME)).toBeNull()
})

test("an unknown or unsafe home recognises nothing", () => {
  expect(janitorDataTree("")).toBeNull()
  expect(janitorDataTree("/")).toBeNull()
  expect(janitorDataTree("relative")).toBeNull()
  expect(janitorDataTree("/home/../etc")).toBeNull()
  expect(parseJanitorCall(STUB, "")).toBeNull()
})

test("one trailing echo of the exit status after a janitor call is part of the janitor call (issue 51)", () => {
  const claim = `uv run --script --quiet ${CACHE}/3.11.1/scripts/memory_dispatch_claim.py complete --state-dir /work/proj/.janitor/state`
  expect(parseJanitorCall(`${claim}; echo "complete exit=$?"`, HOME)).toBe(`${CACHE}/3.11.1/scripts/memory_dispatch_claim.py`)
  expect(parseJanitorCall(`${STUB}; echo "stub exit=$?"`, HOME)).toBe(STUB)
  // Anything beyond that one echo stays an ordinary command.
  const other = [
    `${claim}; echo "done"`,
    `${claim}; echo "$(id) exit=$?"`,
    `${claim}; echo "\`id\` exit=$?"`,
    `${claim}; echo "a exit=$?"; rm -rf x`,
    `${claim}; echo "a exit=$?" > out.txt`,
    `${claim}; echo "a exit=$?" | cat`,
    `${claim} && echo "a exit=$?"`,
    `${claim}; echo "a exit=$?"; echo "b exit=$?"`,
    `echo "x"; ${claim}; echo "a exit=$?"`,
    `rm -rf x; ${STUB}; echo "a exit=$?"`,
    `${claim} "; echo "a exit=$?"`,
    `${claim}; echo "${"a".repeat(61)} exit=$?"`,
    `uv run ${CACHE}/3.11.1/scripts/safe_delete.py a.txt; echo "a exit=$?"`,
  ]
  for (const command of other) expect(parseJanitorCall(command, HOME)).toBeNull()
})
