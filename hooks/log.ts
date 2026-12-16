import type { EngineInterface } from "claude-code"

// NaN when the clock cannot be read: every age is then unknown, so no allow is reused and no hook fails.
export async function clockNow($: EngineInterface): Promise<number> {
  try {
    return await $.clock.now()
  } catch {
    return Number.NaN
  }
}

// Every $.ui.log line of the mod goes through here: the local time, then the text. The engine adds the mod name itself, so no text carries it.
// WHY the system time for an unreadable clock (NaN): the line is still written, with a time.
export function logAt($: EngineInterface, at: number, text: string): void {
  const date = new Date(Number.isFinite(at) ? at : Date.now())
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":")
  $.ui.log(`${time} ${text}`)
}

export async function logNow($: EngineInterface, text: string): Promise<void> {
  logAt($, await clockNow($), text)
}
