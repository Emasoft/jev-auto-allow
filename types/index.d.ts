// One entry of the I8 decision ring (decisions in PluginState): a short line per
// ask the chain decided, newest first. Session-only; never persisted.
export type DecisionEntry = { tool: string; decision: "allow" | "deny"; reason: string }

// The four settings of TRDD-VBABLM1V, as $.store and $.state hold them. This
// contract must stay self-contained (claude plugin validate refuses an import),
// so hooks/logic.ts reads the type from here and fails to compile when its
// SETTING_SPECS list other values than these.

export type JevAutoAllowSettings = {
  yesNoDefault: "yes" | "no"
  menuDefault: "first" | "cancel" | "off"
  jev: "on" | "off"
  planApproval: "first" | "second" | "off"
  planInjection: "off" | "message"
}

// The switch and the settings as they are saved in one scope, unchecked: a key is there only when it was set.
export type JevAutoAllowSaved = Partial<Record<"enabled" | keyof JevAutoAllowSettings, unknown>>

declare module 'claude-code' {
  interface PluginState {
    // settings: the four settings, copied from $.store by loadSettings.
    // WHY no loaded field: I2b refreshes every turn without a loaded gate.
    // loadError: the text of the last failed load (tryLoad in register.tsx), null
    // once a load succeeds; /jev-auto-allow status shows it.
    'jev-auto-allow': {
      // enabled: the switch as this session shows it; the saved value in $.store is the one decisions follow.
      enabled: boolean
      // lastSwitch: the last switch value read successfully, null while never read;
      // used when the switch cannot be read (lastKnownSwitch in register.tsx).
      lastSwitch: boolean | null
      // tick: the moon position of the pane sky, 0 up to the sky width minus one.
      tick: number
      settings: JevAutoAllowSettings
      // scopes: what the last load found saved for all projects and for this one (TRDD-VQ0GTN6U); settings and enabled above are what applies. The panel and status show both.
      scopes: { global: JevAutoAllowSaved; local: JevAutoAllowSaved }
      loadError: string | null
      // invalidLogged: per setting key, the JSON of the invalid saved value last
      // logged, so loadSettings logs each bad value once, not on every load.
      invalidLogged: Partial<Record<keyof JevAutoAllowSettings, string>>
      // rmDenied: F1 repeat cap (I3 clause 5). Per session, the exact Bash
      // command text denied by the dangerous-rm floor and how many times.
      // OPEN, unverified live: a real /clear, /resume or fork state reset
      // restarts the count.
      rmDenied: { command: string; times: number } | null
      // planInjectionCount: CHANGE 5 — per-session counter for plan injection (3 max).
      // Resets every session.start regardless of $.state lifetime.
      planInjectionCount: number
      // stopAsks: turn-end questions answered for the absent person: in all since the
      // last prompt a person sent, and per loop ("main" or a subagent id) in a row,
      // with the end of the last message answered.
      // trouble: the same total for the notes after a turn with trouble, counted apart; absent in a value an older load wrote.
      stopAsks: { total: number; trouble?: number; loops: Record<string, { run: number; last: string }> }
      // retry: the continue prompts after an API error (register.tsx): sent, how many in a row, and the wait under way, null when none: when it ends ($.clock.now() ms), the token of the timer that may send it, whether sending it counts, and when it first found a dialog open.
      retry: { sent: number; wait: { due: number; armId: number; counts: boolean; dialogSince?: number } | null }
      // held: the turn-end message kept back while the person is here (register.tsx, holdNudge): its text and when the hold began ($.clock.now() ms); text "" and since 0 when none.
      held: { text: string; since: number }
      // reloadedFor: the installed version of this mod the session already asked a plugin reload for (hooks/auto-reload.ts), null while none: one reload per version.
      reloadedFor: string | null
      // fallbackLogged: the repeat key of the fallback line last written to the
      // transcript (logFallbackOnce in register.tsx), null after a Jev call
      // answers allow or deny, so a fallback logs once per change, not per ask.
      fallbackLogged: string | null
      // modelLogged: the Jev model id (not the measured one) the last model id
      // line named (runJev in register.tsx), so the line is written once per id.
      modelLogged: string | null
      // decisions: the I8 decision ring, newest first, at most DECISION_RING_MAX
      // entries: one short line per ask decideAsk decided (allow or deny), from
      // the tool.check and PermissionRequest paths. Session-only ($.state), so a
      // real /clear empties it (whether it does is unverified, as for every atom).
      decisions: DecisionEntry[]
      // modeSwitch: the self-test permission mode switch (hooks/mode-switch.ts), null while none stands.
      // saved: the mode the session was in before the switch to Manual, as the engine reported it, never
      // from the model; phase: armed while the session should go back to it, restoring once the way back
      // was answered; nudges: turn ends that sent the model back to call end; told: the user was told the
      // way back is still pending. Session-only ($.state): it must never outlive the session it was read in.
      modeSwitch: { saved: "acceptEdits" | "auto" | "bypassPermissions"; phase: "armed" | "restoring"; nudges: number; told: boolean } | null
    }
  }
}
