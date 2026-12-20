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
