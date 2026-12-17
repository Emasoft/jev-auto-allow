import { expect, test } from "claude-code/testing"
import { FREEZE_SLACK_MS, firedAfterFreeze } from "../hooks/logic.js"

// TRDD-ZOEYK9W5: the wall-clock deadline timer waits again only when it fired long after it was due.
test("a timer that fires on time or a little late is a deadline", () => {
  expect(firedAfterFreeze(1_000, 1_000)).toBe(false)
  expect(firedAfterFreeze(1_000 + FREEZE_SLACK_MS, 1_000)).toBe(false)
})

test("a timer that fires more than the slack after it was due follows a freeze", () => {
  expect(firedAfterFreeze(1_001 + FREEZE_SLACK_MS, 1_000)).toBe(true)
  expect(firedAfterFreeze(25 * 60_000, 0)).toBe(true)
})

test("an unreadable clock never counts as a freeze, so the timer answers as before", () => {
  expect(firedAfterFreeze(Number.NaN, 1_000)).toBe(false)
  expect(firedAfterFreeze(5_000_000, Number.NaN)).toBe(false)
})
