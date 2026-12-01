import { atom, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import {
  EventDispatcher, LineSplitter, SETTLE_MS, afterHealthyChild, cliSupports, clearsPendingWake, decideWake,
  parseAnswerArgs, parseEnvelope, positionOf, wakeCommand, type LadderState, type PlatformEventEnvelope,
} from './core.ts'
import {
  HEAL_MS, LOG_MAX_BYTES, NO_CLAIM, WAKE_EXPIRY_MS, afterClaimed, afterHandback, afterPoll, afterPositionLine,
  afterWakeClaimed, afterWakeExpired, afterWakeSubmitted, afterWatchExit, clearsPendingOnTurnStart, isFreeUpdateRespawn,
  isInstructionId,
  answerStdinArgv, canWatch, configGetArgv, dedupe, handBackWake, health, isBaseUrl, logLine, modWakes, nextSettings,
  parseConfigView, parseUnwatchArgs, parseWatchArgs, pollTimeoutMs, resolveExe, respawnDelayMs, restoreWatched, runStatus,
  SETTINGS_DEBOUNCE_MS, SETTINGS_POLL_MS, settingsHint, settingsSignature, terminalAction, tokenOf, UNRESOLVED,
  updateHint, versionArgv, waitArgv, wakePolicy, watchArgv, type ClaimState, type Settings, type WakeHealth,
  captureArg, captureChanged, transcriptPathOf,
  type WatchEntry,
  CONTEXT_TIMEOUT_MS, DEFAULT_TOGGLES, STATUS_VIEW_KEY, applyToggle, canLookUpSlug, claimsCurrent, contextArgv,
  nextStepClock, parseStatusArgs, projectSlug, restoreToggles, runToastText, togglesText, type StepClock, type ToggleName,
  PROBE_TIMEOUT_MS, WORK_ITEM_WATCH_FEATURE, isRunId, afterWorkItemExit, canWatchWorkItems, isWorkItemKey, matchingWatches,
  onWorkItemLine, planWatch, probeArgv, probeOutcome, underCap, watchKeyOf, workItemToastText, workItemWaitArgv,
  workItemWatchArgv, latestFor, unwatchReplyText, type ProbeOutcome, type StoppedWatch,
  installRoot, parsePointer, parseUpdateState, updateFiles, updateNotice, UPDATE_NOTICE_POLL_MS,
} from './supervision.ts'
import { composeStatus, finishedToastText, timerWanted, type ComposeInput, type SlugState, type ViewToggles } from './status-compose.ts'
import { bandRow, isVsCodeSurface, statusLineText } from './band-model.ts'
import { registerBand } from './band.tsx'

/** The band row `hooks/band.tsx` draws above the prompt (same ref there); `redraw` writes it (AC-7). */
// Literal on purpose (it equals BAND_REF in band-model.ts): the host state scan reads only a literal reference.
const bandAtom = atom({ plugin: 'devorch', key: 'band' }, null)

/**
 * DevOrch companion mod: the thin host adapter over `$` (DEV-56, design-L0 "Adapter code paths").
 *
 * This file only performs host calls (process spawn/run, timers, `$.command.run`, the status line, tool and command
 * registration, `$.state`); every decision comes from `core.ts` or `supervision.ts`, which are node-tested. A branch
 * on data that is not a plain host call belongs in `supervision.ts` with a test.
 *
 * The host requires `$` to be spelled `$.noun.op(...)` at each call site (never stored or passed), so every function
 * that calls the host is a closure inside the `session.start` hook and the other hooks reach them through `ops`.
 * Long-lived loops (one per watched run) keep running after that hook returns, as the host's spawn example shows.
 *
 * Invariants (design-L0 Domain Integrity Constraints):
 * - only `wakeCommand(runId)` reaches `$.command.run`: the plugin's step skill (`devorch:step`) with a run id the
 *   mod validated (CC-4);
 * - no blocker or question text in the status line, toasts, tool results, command replies or the log (CC-4, D19);
 * - no wake inside a main-loop turn or within SETTLE_MS of its end (CC-5), none while the Stop-hook host is armed (CC-6);
 * - one long-lived `devorch run watch` child per watched run on rungs 1-2, zero processes per event (AC-4);
 * - a work-item watch (DEV-168) runs one long-lived `devorch work-item watch` child, follows run switches through one
 *   `onRunSwitch`, never wakes the session (TQ-3) and names only the slug in replies, toasts and the band (AC-7);
 * - the mod reaches the server only through the CLI's argv and stdout: no HTTP call, no token.
 *
 * Spike-conditional branches (design-L0): this file implements the DEFAULT branch of each row (no console flash on
 * spawn/run, main-loop `turn.complete` with `agentId` undefined, `$.command.run` queues until idle and accepts the
 * step skill, a `clock.after` scheduled in `turn.complete` runs outside the turn). The Windows spike
 * (`spike-tq27.md`) confirms or changes them; a rejected wake already degrades to `healthy: false`.
 */

const TOOL = 'mcp__devorch__companion'
const STOP_HOOK_MARKER = '.claude/hooks/interactive-loop/state/armed.json'
/** How long tool `watch` waits for the first envelope or child exit before it answers (D16). */
const FIRST_SIGNAL_MS = 5_000

type Run = {
  entry: WatchEntry
  /** The map key (`watchKeyOf`): the run id for a run watch, `wi:<key>` for a work-item watch. */
  key: string
  /** A work-item watch's current run, as far as its lines tell (null before the first line or with no run); for a run
   * watch, its run. In memory only. */
  currentRunId: string | null
  /** A work-item watch's item ExternalId once a line named it (matches `/devorch-unwatch <id>`); null otherwise. */
  workItemId: string | null
  ladder: LadderState
  latest: PlatformEventEnvelope | null
  lastToken: string | null
  pendingWake: boolean
  /** The instruction the step skill claimed and the token a wake must not fire for again (DEV-113 C1-C3). */
  claim: ClaimState
  expiry: Timer | null
  retry: Timer | null
  child: AsyncGenerator<unknown, unknown> | null
  stopped: boolean
  /** The tool told the skill `healthy: true` for this run (D16). */
  reportedHealthy: boolean
  handedBack: boolean
  firstSignal: (() => void)[]
  sawFirst: boolean
  retryWatch: boolean
  /** The work item slug from the one `run context` lookup per watch (DEV-165 AC-1, AC-16): a short string or nothing. */
  slug: SlugState
  /** The in-flight (or settled) slug lookup, so a toast can wait for the name instead of saying `the run`. */
  slugLookup: Promise<void> | null
  /** When this session first saw the run's current (nodeId, pass), for the step timer (AC-8). */
  step: StepClock | null
  /** The watch child is being restarted on purpose (a new transcript path, DEV-172): its exit is not a death. */
  respawn: boolean
  /** When the last envelope line for this run arrived (debug strip). */
  lastEventAt: number | null
  /** The duration of the last CLI call the mod made for this run (`run wait` or `run context`), ms (debug strip). */
  lastRttMs: number | null
}

/** A work-item watch's display name: its slug (always known: from the key, the probe or a line). */
function itemSlug(run: Run): string {
  return run.slug.kind === 'ok' ? run.slug.slug : 'the work item'
}

type Cli = { ok: boolean; reason: string; exe: string | null; version: string | null; features: string[] }

/** The host-calling operations the session.start hook builds; the other hooks call these. */
type Ops = {
  watch: (runId: string, baseUrl: unknown, lastToken?: string | null) => Promise<Run>
  /** A work-item watch by slug or id (DEV-168); `slug` is the display name when the key is an id. */
  watchWorkItem: (key: string, slug: string | null, baseUrl: unknown, lastToken?: string | null) => Promise<Run>
  /** The one non-parking probe that tells a work item id from a run id (TQ-1). */
  probe: (id: string, baseUrl: unknown) => Promise<ProbeOutcome>
  /** Handshake once when the CLI is not known yet, so the features list is current. */
  ensureCli: () => Promise<void>
  /** Stop a watch by its map key. */
  unwatch: (key: string) => Promise<void>
  firstSignal: (run: Run) => Promise<void>
  evaluateAll: () => void
  answer: (slug: string, blockerRef: string, text: string) => Promise<string>
  /** The step skill's claim handshake (C1/C4): `claimed` after a CONTINUE fetch, `handback` after apply. */
  claim: (run: Run, action: 'claimed' | 'handback', instructionId: string) => void
  /** A main-loop turn started: it consumes any pending wake (C3, G-18). */
  mainTurnStarted: () => void
  /** `/devorch-status`: set (or flip, `value` null) a view toggle, persist it per user and redraw; returns the reply. */
  setToggle: (toggle: ToggleName, value: boolean | null) => Promise<string>
  /** A main-loop turn started or ended: the idle glyph follows it (AC-5). */
  redraw: () => void
  shutdown: () => Promise<void>
  /** Restart every running watch child so it picks up the new transcript path (DEV-172). */
  respawnWatches: () => void
}

export const register: Register = (on, options) => {
  registerBand(on)
  const runs = new Map<string, Run>()
  const dispatcher = new EventDispatcher(() => {})
  let ops: Ops | null = null
  let cli: Cli = { ok: false, reason: 'not started', exe: null, version: null, features: [] }
  let stopHookArmed = false
  /** This session's transcript (`classic.SessionStart` transcript_path), for `run watch --capture` (DEV-172). */
  let transcriptPath: string | null = null
  let wakeHealth: WakeHealth = { misses: 0, wakeBroken: false }
  let turnRunning = false
  let lastTurnEnd: number | null = null
  /** A VS Code surface, positively detected (start surface, roster or attach): no band draws there, so the plain
   * text goes to `$.ui.status`; everywhere else the status line is cleared (AC-2, AC-7). */
  let vscode = false
  /** apiBase, wake mode and timing knobs: the CLI's resolved view (`devorch config get --json`), refreshed when a
   * settings file changes. The mod computes no precedence (DEV-112 K12); before the first resolve it knows nothing. */
  let settings: Settings = UNRESOLVED
  /** The per-user view toggles (`$.store` key statusView), loaded at session start. */
  let toggles: ViewToggles = DEFAULT_TOGGLES
  /** The duration of the last CLI handshake (`version --json`), ms: the debug strip's rtt before a run call is timed. */
  let handshakeRttMs: number | null = null
  /** The band's right-edge new-version notice (`updateNotice`), refreshed from the install root's files. */
  let updateNoticeText: string | null = null
  /** Diagnostics for the status action: the last wake decision and how far the last submit got. */
  const diag: { decision?: { at: number; wake: boolean; reason?: string; why?: string }; submit?: { at: number; stage: string } } = {}

  const now = (): number => Date.now()
  const idleForMs = (): number | null => (lastTurnEnd === null ? null : now() - lastTurnEnd)

  // ---- pure views over the state (no host calls) ----------------------------------------------------------------

  function healthOf(run: Run | null): { healthy: boolean; reason?: string } {
    return health({
      pollMode: settings.wakeMode === 'poll', cliOk: cli.ok, cliReason: cli.reason, stopHookArmed,
      wakeBroken: wakeHealth.wakeBroken, rung: run ? run.ladder.rung : null,
    })
  }

  /** The effective wake policy the skills branch on (`wake.effective`). */
  function wakeOf(run: Run | null): ReturnType<typeof wakePolicy> {
    return wakePolicy(settings.wakeMode, healthOf(run), settings.fallbackWakeupSeconds)
  }

  function statusObject(runId?: string): Record<string, unknown> {
    const asked = runId ? runs.get(runId) ?? null : null
    return {
      ...healthOf(asked),
      wake: wakeOf(asked),
      config: {
        apiBase: settings.apiBase,
        wakeMode: settings.wakeMode,
        fallbackWakeupSeconds: settings.fallbackWakeupSeconds,
        longPollSeconds: settings.longPollSeconds,
        // Where each value came from, as `devorch config get --show-origin` names it.
        origins: settings.resolved || settings.apiBase ? settings.origins : 'unresolved',
        root: settings.root,
        files: settings.files,
        warnings: settings.warnings,
        errors: settings.errors,
      },
      cli: { ok: cli.ok, version: cli.version, path: cli.exe },
      stopHookArmed,
      wakeBroken: wakeHealth.wakeBroken,
      turnRunning,
      idleForMs: idleForMs(),
      lastDecision: diag.decision ?? null,
      lastSubmit: diag.submit ?? null,
      runs: [...runs.values()]
        .filter((r) => !runId || r.key === runId)
        .map((r) => ({
          kind: r.entry.kind,
          ...(r.entry.kind === 'workItem' ? { workItem: r.entry.slug } : {}),
          ...runStatus({ runId: r.currentRunId ?? '', baseUrl: r.entry.baseUrl, pendingWake: r.pendingWake, latest: r.latest, ladder: r.ladder, claim: r.claim }),
          ...(r.currentRunId === null ? { runId: null } : {}),
          healthy: healthOf(r).healthy,
        })),
    }
  }

  function signalFirst(run: Run): void {
    run.sawFirst = true
    for (const resolve of run.firstSignal.splice(0)) resolve()
  }

  // ---- session lifecycle (R1: registration stays out of session.start's awaited path) ---------------------------

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const cwd = e.cwd
    vscode = isVsCodeSurface(e.surface, [])
    const queue: string[] = []
    let pluginRoot = ''
    let dataDir = ''
    let modVersion = '0.0.0-dev'
    let wakeInFlight: string | null = null
    let logLines: string[] = []
    let logBytes = 0
    let logFlush: Timer | null = null

    // ---- logging (D19: ids and timings only) ------------------------------------------------------------------

    function log(runId: string, event: string, extra: Parameters<typeof logLine>[3] = {}): void {
      const line = logLine(now(), runId, event, extra)
      logLines.push(line)
      logBytes += line.length + 1
      if (!dataDir) return
      logFlush ??= $.clock.after(1_000, () => {
        logFlush = null
        void flushLog()
      })
    }

    async function flushLog(): Promise<void> {
      if (!dataDir) return
      try {
        if (logBytes > LOG_MAX_BYTES) {
          await $.fs.write(`${dataDir}/companion.log.1`, logLines.join('\n') + '\n')
          logLines = []
          logBytes = 0
        }
        await $.fs.write(`${dataDir}/companion.log`, logLines.join('\n') + (logLines.length ? '\n' : ''))
      } catch {
        // the log is for measurement only; never fail a wake over it
      }
    }

    // ---- status line and the hand-back wake (D6, D7, D16) ------------------------------------------------------

    /** The 1 s clock for the step timer; at most one handle, owned by syncTimer (AC-17). */
    let tick: Timer | null = null
    /** Runs whose slug lookup has been started (one per watch; AC-13). */
    const slugAsked = new WeakSet<Run>()

    /** What the composer sees: no run, work-item or instruction id goes in, so none can come out (AC-1, AC-15). */
    function composeInput(): ComposeInput {
      return {
        runs: [...runs.values()].map((r) => {
          const p = r.latest ? positionOf(r.latest) : null
          return {
            latest: p,
            ladder: r.ladder,
            slug: r.slug,
            claimedCurrent: claimsCurrent(r.claim, p),
            firstSeenAt: r.step?.at ?? null,
            lastEventAt: r.lastEventAt,
            lastRttMs: r.lastRttMs ?? handshakeRttMs,
            pollIntervalMs: r.ladder.rung === 3 ? settings.longPollSeconds * 1_000 : null,
            pendingWake: r.pendingWake,
          }
        }),
        health: {
          cliOk: cli.ok,
          cliReason: cli.ok ? null : cli.reason,
          stopHookArmed,
          wakeBroken: wakeHealth.wakeBroken,
          pollMode: settings.wakeMode === 'poll',
          updateHint: cli.ok && cli.version ? updateHint(modVersion, cli.version, cli.features) : null,
          settingsHint: settingsHint(settings),
          updateNotice: updateNoticeText,
        },
        toggles,
        mainTurnActive: turnRunning,
        now: now(),
      }
    }

    /** Render-only: composes from held state and spawns nothing (AC-13). Writes the band atom (drawn above the
     * prompt by band.tsx) and clears `$.ui.status`, except on VS Code, where the plain projection goes there (AC-7). */
    function redraw(): void {
      const input = composeInput()
      const composed = composeStatus(input)
      const row = bandRow(composed)
      void update($, bandAtom, () => row).catch(() => {})
      $.ui.status(statusLineText(composed, vscode))
      syncTimer(timerWanted(input))
    }

    /** Starts the 1 s clock while the timer is wanted and cancels it as soon as it is not (AC-17). */
    function syncTimer(wanted: boolean): void {
      if (wanted && tick === null) tick = $.clock.every(1_000, () => redraw())
      else if (!wanted && tick !== null) {
        tick.cancel()
        tick = null
      }
    }

    function checkHandBack(run: Run): void {
      if (run.entry.kind !== 'run') return // a work-item watch never wakes the session (TQ-3)
      const runId = run.entry.runId
      const nowHealthy = healthOf(run).healthy
      if (nowHealthy) {
        run.handedBack = false
        return
      }
      if (modWakes(settings.wakeMode) && handBackWake({ reportedHealthy: run.reportedHealthy, nowHealthy, stopHookArmed, handedBack: run.handedBack })) {
        run.handedBack = true
        run.reportedHealthy = false
        $.clock.after(0, () => void submit(runId, 'hand-back', null))
      }
    }

    // ---- the watched set in $.state (D10) ----------------------------------------------------------------------

    async function persist(): Promise<void> {
      const value = { runs: [...runs.values()].map((r) => ({ ...r.entry, ...(r.lastToken ? { lastToken: r.lastToken } : {}) })) }
      try {
        await $.state.set({ plugin: 'devorch', key: 'watched' }, value)
      } catch {
        // session state is a convenience for hot reload; the server's position stays authoritative
      }
    }

    // ---- wakes (D2, D3, CC-5, CC-6) ----------------------------------------------------------------------------

    function evaluateAll(): void {
      for (const run of runs.values()) evaluate(run)
    }

    function evaluate(run: Run): void {
      // A work-item watch updates the band and toasts only; it never wakes the session (TQ-3, AC-14, G-22).
      if (run.stopped || run.entry.kind !== 'run') return
      const runId = run.entry.runId
      const decision = decideWake({
        watchedRunId: runId,
        turnRunning,
        idleForMs: idleForMs(),
        stopHookArmed,
        wakePending: run.pendingWake,
        latest: run.latest,
        modWakes: modWakes(settings.wakeMode),
        ownClaim: run.claim.claimedInstructionId,
        submittedForToken: run.claim.submittedForToken,
      })
      diag.decision = { at: now(), wake: decision.wake, ...(decision.wake ? { why: decision.why } : { reason: decision.reason }) }
      if (decision.wake) {
        if (wakeInFlight && wakeInFlight !== runId) {
          if (!queue.includes(runId)) queue.push(runId)
          return
        }
        const why = decision.why
        $.clock.after(0, () => void submit(runId, 'wake', why))
      } else if (decision.retryInMs !== undefined) {
        $.clock.after(decision.retryInMs, () => evaluate(run))
      }
    }

    async function submit(runId: string, why: 'wake' | 'hand-back', wakeWhy: string | null): Promise<void> {
      const run = runs.get(runId)
      if (!run || run.entry.kind !== 'run') return
      diag.submit = { at: now(), stage: 'entered' }
      stopHookArmed = await $.fs.exists(`${cwd}/${STOP_HOOK_MARKER}`).catch(() => false)
      diag.submit = { at: now(), stage: 'marker-checked' }
      if (stopHookArmed) {
        redraw()
        return
      }
      if (why === 'wake') {
        if (run.pendingWake || turnRunning) {
          diag.submit = { at: now(), stage: run.pendingWake ? 'skipped: pending' : 'skipped: turn running' }
          return
        }
        run.pendingWake = true
        // One submit per unchanged position (AC-6): an expiry re-evaluation of this token refuses (G-17).
        run.claim = afterWakeSubmitted(run.claim, run.latest ? tokenOf(run.latest) : run.lastToken)
        run.expiry?.cancel()
        run.expiry = $.clock.after(WAKE_EXPIRY_MS, () => onWakeExpired(run))
      }
      wakeInFlight = runId
      log(runId, why === 'wake' ? 'wake-submitted' : 'hand-back-submitted', { token: run.lastToken, ...(wakeWhy ? { why: wakeWhy } : {}) })
      try {
        // The plugin's step skill (/devorch:step); the host rejects it if the skill is not loaded.
        diag.submit = { at: now(), stage: 'command.run called' }
        await $.command.run(wakeCommand(runId))
        diag.submit = { at: now(), stage: 'command.run resolved' }
      } catch (err) {
        diag.submit = { at: now(), stage: `command.run rejected: ${String(err).slice(0, 200)}` }
        // Rejected (unknown name, busy, past a Stop): the wake mechanism is broken for this build, so the skill's
        // own ScheduleWakeup must own the wake (D6). Spike rows TQ-3/TQ-12 decide whether a different path exists.
        run.pendingWake = false
        run.expiry?.cancel()
        wakeHealth = { ...wakeHealth, wakeBroken: true }
        $.ui.toast('Could not wake the session; the step skill keeps its own wakeup')
        log(runId, 'wake-rejected')
        redraw()
        for (const r of runs.values()) checkHandBack(r)
      } finally {
        if (wakeInFlight === runId) wakeInFlight = null
        const nextRunId = queue.shift()
        const queued = nextRunId ? runs.get(nextRunId) : undefined
        if (queued) evaluate(queued)
      }
    }

    function onWakeExpired(run: Run): void {
      if (!run.pendingWake || run.stopped) return
      run.pendingWake = false
      run.expiry = null
      const r = afterWakeExpired(wakeHealth)
      wakeHealth = { misses: r.misses, wakeBroken: r.wakeBroken }
      $.ui.toast(r.toast)
      log(run.key, 'wake-expired')
      redraw()
      if (r.reevaluate) evaluate(run)
      checkHandBack(run)
    }

    // ---- one line from the CLI ---------------------------------------------------------------------------------

    async function onLine(run: Run, line: string): Promise<void> {
      const envelope = parseEnvelope(line)
      if (!envelope || run.stopped) return
      run.lastEventAt = now()
      if (run.entry.kind === 'workItem') return onWorkItemEnvelope(run, envelope)
      const d = dedupe(run.lastToken, envelope)
      if (!d.dispatch) return
      if (d.lastToken !== run.lastToken) {
        run.lastToken = d.lastToken
        void persist()
      }
      log(run.key, 'line', { token: tokenOf(envelope), rung: run.ladder.rung })
      signalFirst(run)

      let terminal: 'none' | 'seen' | 'wake' = 'none'
      const p = positionOf(envelope)
      if (p) {
        run.latest = envelope
        run.step = nextStepClock(run.step, p, now())
        // X1: the same-token memory survives only an unchanged token; a pending claim anchor adopts the own lease.
        run.claim = afterPositionLine(run.claim, envelope)
        if (run.pendingWake && clearsPendingWake(envelope)) {
          run.pendingWake = false
          run.expiry?.cancel()
          run.expiry = null
          wakeHealth = afterWakeClaimed(wakeHealth)
          log(run.key, 'wake-claimed', { token: run.lastToken })
        }
        terminal = terminalAction(envelope, turnRunning, idleForMs())
      }
      redraw()
      await dispatcher.dispatch(envelope)
      if (terminal === 'seen') {
        $.ui.toast(finishedToastText(await settledSlug(run), run.latest ? positionOf(run.latest) : null))
        await unwatch(run.key)
        return
      }
      evaluate(run)
    }

    /**
     * One line of a work-item watch (DEV-168): the pure reducer decides; this only applies it. The current run's
     * position feeds the band like a run watch's; a run going terminal is just a position (the watch keeps
     * following the item); archived ends the watch with a slug toast. No wake, no claim, no run context.
     */
    async function onWorkItemEnvelope(run: Run, envelope: PlatformEventEnvelope): Promise<void> {
      if (run.entry.kind !== 'workItem') return
      const a = onWorkItemLine({ runId: run.currentRunId, lastToken: run.lastToken }, envelope)
      if (a.kind === 'skip') return
      run.lastToken = a.token
      run.workItemId = a.workItemId
      if (run.entry.slug !== a.slug) run.entry = { ...run.entry, slug: a.slug }
      run.slug = { kind: 'ok', slug: a.slug }
      void persist()
      log(run.key, 'line', { token: a.token, rung: run.ladder.rung })
      signalFirst(run)
      if (a.runSwitched) onRunSwitch(run)
      run.currentRunId = a.runId
      run.latest = a.latest
      run.step = nextStepClock(run.step, a.latest ? positionOf(a.latest) : null, now())
      redraw()
      // The hook gets the same run.position envelope the band reads (none with no current run), never the
      // work-item.position line, so a work-item watch looks to it exactly like a run watch.
      if (a.latest) await dispatcher.dispatch(a.latest)
      if (a.toast) $.ui.toast(a.toast)
      if (a.unwatch) await unwatch(run.key)
    }

    /** The one place a work-item watch moves to a new run (AC-1, G-16): the band row starts over on the new run (its
     * step clock and any per-run session state are dropped); the reducer's toast names the slug. */
    function onRunSwitch(run: Run): void {
      run.step = null
      run.claim = NO_CLAIM
      run.pendingWake = false
      run.expiry?.cancel()
      run.expiry = null
      log(run.key, 'run-switch')
    }

    // ---- the source ladder (D4, D5) ----------------------------------------------------------------------------

    function setLadder(run: Run, ladder: LadderState): void {
      const before = run.ladder.rung
      run.ladder = ladder
      if (ladder.rung !== before) {
        log(run.key, 'rung', { rung: ladder.rung })
        if (ladder.rung >= 3) $.ui.toast(runToastText(run.slug, ladder.reason))
      }
      redraw()
      checkHandBack(run)
    }

    async function superviseWatch(run: Run): Promise<void> {
      if (!cli.exe) return offline(run)
      while (!run.stopped && (run.ladder.rung === 1 || run.ladder.rung === 2)) {
        // Read per spawn: a re-handshake after exit 79 may have resolved a different executable.
        const exe = cli.exe
        if (!exe) return offline(run)
        const heal = $.clock.after(HEAL_MS, () => setLadder(run, afterHealthyChild(run.ladder)))
        let code: number | null = null
        try {
          // Agent telemetry capture (DEV-172) rides run watches only: a work-item watch has no session transcript of its own.
          const argv = run.entry.kind === 'run'
            ? watchArgv(exe, run.entry.runId, run.entry.baseUrl, run.lastToken, captureArg(cli.features, transcriptPath))
            : workItemWatchArgv(exe, run.entry.key, run.entry.baseUrl, run.lastToken, settings.watchTransport)
          const child = $.process.spawn({ argv })
          run.child = child
          log(run.key, 'spawn', { rung: run.ladder.rung })
          const splitter = new LineSplitter()
          for (;;) {
            const piece = await child.next()
            if (piece.done) {
              code = piece.value.code
              break
            }
            if (piece.value.stream !== 'stdout') continue
            for (const line of splitter.push(piece.value.text)) await onLine(run, line)
          }
          for (const line of splitter.flush()) await onLine(run, line)
        } catch {
          code = null // could not start, or killed
        } finally {
          heal.cancel()
          run.child = null
        }
        if (run.stopped) return
        if (run.respawn) {
          // Restarted on purpose for a new transcript path: not a death, so no rung change and no restart spent.
          run.respawn = false
          log(run.key, 'respawn', { rung: run.ladder.rung })
          continue
        }
        log(run.key, 'exit', { exitCode: code, rung: run.ladder.rung })
        signalFirst(run)
        const before = run.ladder
        if (run.entry.kind === 'workItem') {
          // 66: deleted or not in the active workspace; 0: archived. Both stop the watch with a slug toast (AC-14).
          const after = afterWorkItemExit(before, code, run.entry.slug, now())
          if (after.unwatch) {
            $.ui.toast(after.toast)
            await unwatch(run.key)
            return
          }
          setLadder(run, after.ladder)
        } else {
          if (code === 0) {
            $.ui.toast(finishedToastText(await settledSlug(run), run.latest ? positionOf(run.latest) : null))
            await unwatch(run.key)
            return
          }
          setLadder(run, afterWatchExit(before, code, now()))
        }
        if (isFreeUpdateRespawn(before, run.ladder, code)) {
          // DEV-167 A6: devorch was updated. Re-handshake (version, features, band), then respawn at once through the
          // launcher, which now runs the new version; --since keeps the position (run.lastToken). A run watch and a
          // work-item watch (DEV-168 AC-14) restart the same way.
          await handshake()
          if (!cli.ok) return offline(run)
          continue
        }
        if (run.ladder.rung === 2) await $.clock.sleep(respawnDelayMs(run.ladder.restarts)).catch(() => {})
      }
      if (run.stopped) return
      if (run.ladder.rung === 3) return pollLoop(run)
      return offline(run)
    }

    /** Rung 3: sequential one-shot long-polls; retries the watch child every 10 minutes (D4, D5). */
    async function pollLoop(run: Run): Promise<void> {
      const exe = cli.exe
      if (!exe) return offline(run)
      run.retryWatch = false
      run.retry?.cancel()
      run.retry = $.clock.after(HEAL_MS, () => {
        run.retryWatch = true
      })
      let failures = 0
      while (!run.stopped && run.ladder.rung === 3) {
        let exitCode = 75
        let stdout = ''
        try {
          const argv = run.entry.kind === 'run'
            ? waitArgv(exe, run.entry.runId, run.entry.baseUrl, run.lastToken, settings.longPollSeconds)
            : workItemWaitArgv(exe, run.entry.key, run.entry.baseUrl, run.lastToken, settings.longPollSeconds)
          const started = now()
          const r = await $.process.run(argv, { timeoutMs: pollTimeoutMs(settings.longPollSeconds) })
          run.lastRttMs = now() - started
          exitCode = r.exitCode
          stdout = r.stdout
        } catch {
          exitCode = 75 // could not start or timed out: treat as transport
        }
        if (run.stopped) return
        signalFirst(run)
        if (run.entry.kind === 'workItem' && exitCode === 66) {
          $.ui.toast(workItemToastText(itemSlug(run), 'not-found'))
          await unwatch(run.key)
          return
        }
        const outcome = afterPoll(exitCode, failures)
        if (outcome.kind === 'line') {
          failures = 0
          for (const line of new LineSplitter().push(stdout + '\n')) await onLine(run, line)
        } else if (outcome.kind === 'retry') {
          failures = outcome.failures
          await $.clock.sleep(outcome.delayMs).catch(() => {})
        } else if (outcome.kind === 'offline') {
          setLadder(run, { rung: 4, restarts: run.ladder.restarts, reason: outcome.reason })
          return offline(run)
        }
        if (run.retryWatch) {
          run.retry?.cancel()
          run.retry = null
          setLadder(run, { rung: 1, restarts: 0, reason: 'retrying the watch child' })
          return superviseWatch(run)
        }
      }
    }

    /** Rung 4: no source; `healthy: false` hands the wake to the skill. Retries the handshake every 10 minutes. */
    function offline(run: Run): void {
      if (run.stopped) return
      if (run.ladder.rung !== 4) setLadder(run, { rung: 4, restarts: run.ladder.restarts, reason: cli.reason })
      run.retry?.cancel()
      run.retry = $.clock.after(HEAL_MS, () => void retryOffline(run))
    }

    async function retryOffline(run: Run): Promise<void> {
      if (run.stopped) return
      await handshake()
      if (!cli.ok) return offline(run)
      if (run.entry.kind === 'workItem' && !canWatchWorkItems(cli.features)) return offline(run)
      // The watch started offline, so its slug lookup never ran: run it once now.
      if (run.entry.kind === 'run' && run.slug.kind === 'pending' && !slugAsked.has(run)) void lookUpSlug(run)
      setLadder(run, { rung: 1, restarts: 0, reason: 'watching' })
      void superviseWatch(run)
    }

    // ---- watch / unwatch ---------------------------------------------------------------------------------------

    /** A watch's base URL: the one it names, else the resolved apiBase (resolving first if nothing is known yet). */
    async function defaultBaseUrl(explicit?: unknown): Promise<string> {
      if (isBaseUrl(explicit)) return explicit.replace(/\/+$/, '')
      if (settings.apiBase === null) await refreshSettings()
      if (settings.apiBase === null) throw new Error(`DevOrch settings unavailable: ${settings.errors[0] ?? cli.reason}`)
      return settings.apiBase
    }

    // ---- settings: one `config get` at start and after a settings file changes (K12) ---------------------------

    let settingsSig: string | null = null
    let settingsPending: Timer | null = null
    let resolving: Promise<void> | null = null

    async function refreshSettings(): Promise<void> {
      resolving ??= (async () => {
        try {
          if (!cli.exe) await handshake()
          if (!cli.exe) {
            settings = { ...settings, errors: [cli.reason] }
            return
          }
          let stdout: string | null = null
          let failure: string | null = null
          try {
            const r = await $.process.run(configGetArgv(cli.exe, cwd, options as Record<string, unknown> | undefined), { timeoutMs: 15_000 })
            if (r.exitCode === 0) stdout = r.stdout
            else failure = `devorch config get exited ${r.exitCode}${r.exitCode === 129 || r.exitCode === 1 ? ' (update devorch: settings files need config get)' : ''}`
          } catch {
            failure = 'devorch config get could not run'
          }
          const before = settings
          settings = nextSettings(settings, failure ? { ok: false, error: failure } : parseConfigView(stdout))
          if (before.wakeMode !== settings.wakeMode) evaluateAll()
          settingsSig = await filesSignature()
        } finally {
          resolving = null
          redraw()
        }
      })()
      return resolving
    }

    async function filesSignature(): Promise<string> {
      const stats = await Promise.all(settings.files.map((f) => $.fs.stat(f).catch(() => null)))
      return settingsSignature(stats.map((s) => (s ? { mtimeMs: s.mtimeMs, size: s.size } : null)))
    }

    /** Every SETTINGS_POLL_MS: stat the settings files (no process); on a change, one debounced `config get`. */
    async function checkSettingsFiles(): Promise<void> {
      if (resolving || settingsPending || settingsSig === null) return
      const sig = await filesSignature().catch(() => settingsSig)
      if (sig === settingsSig) return
      settingsPending = $.clock.after(SETTINGS_DEBOUNCE_MS, () => {
        settingsPending = null
        void refreshSettings()
      })
    }

    async function watch(rawRunId: string, baseUrl: unknown, lastToken: string | null = null): Promise<Run> {
      const runId = rawRunId.toLowerCase()
      const existing = runs.get(runId)
      if (existing) {
        if (existing.ladder.rung === 4) void retryOffline(existing)
        // A failed slug lookup is retried once per explicit re-watch, never per tick or per envelope (AC-13).
        else if (existing.slug.kind === 'failed') void lookUpSlug(existing)
        return existing
      }
      const run: Run = {
        entry: { kind: 'run', runId, baseUrl: await defaultBaseUrl(baseUrl), addedAt: now() },
        key: runId, currentRunId: runId, workItemId: null,
        ladder: { rung: 1, restarts: 0, reason: 'watching' },
        latest: null, lastToken, pendingWake: false, claim: NO_CLAIM, expiry: null, retry: null, child: null, stopped: false,
        reportedHealthy: false, handedBack: false, firstSignal: [], sawFirst: false, retryWatch: false,
        slug: { kind: 'pending' }, slugLookup: null, step: null, lastEventAt: null, lastRttMs: null, respawn: false,
      }
      runs.set(runId, run)
      await persist()
      log(runId, 'watch')
      redraw()
      if (!cli.ok) await handshake()
      if (cli.ok) {
        void lookUpSlug(run)
        void superviseWatch(run)
      } else offline(run)
      return run
    }

    /** The watch of a work item already watched under this key, slug or id, if any. */
    function watchedWorkItem(key: string, slug: string | null): Run | undefined {
      const want = [key, slug].filter((v): v is string => typeof v === 'string').map((v) => v.toLowerCase())
      return runs.get(`wi:${key.toLowerCase()}`) ?? [...runs.values()].find((r) => {
        const e = r.entry
        return e.kind === 'workItem' && want.some((w) => w === e.slug.toLowerCase() || w === r.workItemId || w === e.key)
      })
    }

    /**
     * A work-item watch (DEV-168): one `devorch work-item watch` child that follows whichever run is current. The slug
     * names it everywhere (AC-7); no `run context` lookup runs (the lines carry the slug). Refused offline, with no
     * spawn, when the CLI does not advertise work-item-watch (AC-6).
     */
    async function watchWorkItem(rawKey: string, slug: string | null, baseUrl: unknown, lastToken: string | null = null): Promise<Run> {
      const key = rawKey.toLowerCase()
      const existing = watchedWorkItem(key, slug)
      if (existing) {
        if (existing.ladder.rung === 4) void retryOffline(existing)
        return existing
      }
      // A GUID key is shown by the slug its probe found; it is never a display name (AC-7).
      if (slug === null && isRunId(key)) throw new Error('a work item id needs its slug (probe it first)')
      const shown = slug ?? key
      const entry = { kind: 'workItem' as const, key, slug: shown, baseUrl: await defaultBaseUrl(baseUrl), addedAt: now() }
      const run: Run = {
        entry, key: watchKeyOf(entry), currentRunId: null, workItemId: null,
        ladder: { rung: 1, restarts: 0, reason: 'watching' },
        latest: null, lastToken, pendingWake: false, claim: NO_CLAIM, expiry: null, retry: null, child: null, stopped: false,
        reportedHealthy: false, handedBack: false, firstSignal: [], sawFirst: false, retryWatch: false,
        slug: { kind: 'ok', slug: shown }, slugLookup: null, step: null, lastEventAt: null, lastRttMs: null, respawn: false,
      }
      runs.set(run.key, run)
      await persist()
      log(run.key, 'watch')
      redraw()
      if (!cli.ok) await handshake()
      if (cli.ok && canWatchWorkItems(cli.features)) void superviseWatch(run)
      else {
        if (cli.ok) setLadder(run, { rung: 4, restarts: 0, reason: `devorch CLI lacks ${WORK_ITEM_WATCH_FEATURE} (update it)` })
        offline(run)
      }
      return run
    }

    async function probe(id: string, baseUrl: unknown): Promise<ProbeOutcome> {
      const exe = cli.exe
      if (!exe) return { kind: 'error', reason: cli.reason }
      try {
        const r = await $.process.run(probeArgv(exe, id, await defaultBaseUrl(baseUrl)), { timeoutMs: PROBE_TIMEOUT_MS })
        return probeOutcome(r.exitCode, r.stdout)
      } catch (error) {
        return { kind: 'error', reason: error instanceof Error && error.message.startsWith('DevOrch settings') ? error.message : 'the id check could not run' }
      }
    }

    async function ensureCli(): Promise<void> {
      if (!cli.ok) await handshake()
    }

    /**
     * The one `devorch run context <runId>` per watched run (TQ-2, AC-1, AC-13, AC-16). Only `intent.slug` survives
     * `projectSlug`; stdout (which carries blocker and question text) is neither stored nor logged. An older CLI
     * without the `run-context` feature, a failure or a timeout leaves the slug out of the status, never an id.
     */
    function lookUpSlug(run: Run): Promise<void> {
      const lookup = lookUpSlugOnce(run)
      run.slugLookup = lookup
      return lookup
    }

    /**
     * The slug a "finished" toast names: waits for the run's lookup (bounded by CONTEXT_TIMEOUT_MS), because a run
     * that is already terminal when watched ends before `run context` answers.
     */
    async function settledSlug(run: Run): Promise<SlugState> {
      await run.slugLookup?.catch(() => undefined)
      return run.slug
    }

    async function lookUpSlugOnce(run: Run): Promise<void> {
      slugAsked.add(run)
      if (run.entry.kind !== 'run') return // a work-item watch has its slug from its key and lines
      const exe = cli.exe
      if (!exe || !cli.ok || !canLookUpSlug(cli.features)) {
        run.slug = { kind: 'failed' }
        redraw()
        return
      }
      run.slug = { kind: 'pending' }
      let slug: SlugState = { kind: 'failed' }
      try {
        const started = now()
        const r = await $.process.run(contextArgv(exe, run.entry.runId, run.entry.baseUrl), { timeoutMs: CONTEXT_TIMEOUT_MS })
        run.lastRttMs = now() - started
        slug = r.exitCode === 0 ? projectSlug(r.stdout) : { kind: 'failed' }
      } catch {
        slug = { kind: 'failed' } // could not start or timed out
      }
      run.slug = slug
      if (run.stopped) return
      log(run.key, slug.kind === 'ok' ? 'slug' : 'slug-failed')
      redraw()
    }

    async function stop(run: Run): Promise<void> {
      run.stopped = true
      run.expiry?.cancel()
      run.retry?.cancel()
      signalFirst(run)
      try {
        await run.child?.return(undefined) // ends the loop, which kills the child
      } catch {
        // already gone
      }
    }

    async function unwatch(rawKey: string): Promise<void> {
      const key = rawKey.toLowerCase()
      const run = runs.get(key)
      if (!run) return
      await stop(run)
      runs.delete(key)
      log(key, 'unwatch')
      await persist()
      redraw()
    }

    /** Waits for the first envelope or child exit, at most FIRST_SIGNAL_MS (D16). */
    async function firstSignal(run: Run): Promise<void> {
      if (run.sawFirst) return
      await Promise.race([
        new Promise<void>((resolve) => run.firstSignal.push(resolve)),
        $.clock.sleep(FIRST_SIGNAL_MS).catch(() => {}),
      ])
    }

    // ---- the CLI handshake (D8, D13) ---------------------------------------------------------------------------

    async function readText(path: string): Promise<string | null> {
      try {
        const text = await $.fs.read(path)
        return typeof text === 'string' ? text : null
      } catch {
        return null
      }
    }

    async function handshake(): Promise<void> {
      // AC-15 + DEV-167: DEVORCH_EXE -> userConfig.devorchExe -> the install launcher (<home>/.devorch/bin) -> PATH
      // (absolute; an npm .cmd hit maps to the exe behind it only for a pre-launcher install).
      const windows = await $.session.info().then((i) => i.platform === 'windows').catch(() => false)
      const sources = {
        env: (await $.env.get('DEVORCH_EXE')) ?? undefined,
        userConfig: options?.devorchExe,
        // Literal names only: the host lists the variables a module reads, so it refuses a computed name.
        home: (windows ? await $.env.get('USERPROFILE') : await $.env.get('HOME')) ?? undefined,
        installDir: (await $.env.get('DEVORCH_INSTALL_DIR')) ?? undefined,
        path: (await $.env.get('PATH')) ?? undefined,
        pathext: (await $.env.get('PATHEXT')) ?? undefined,
        windows,
      }
      const root = installRoot(sources)
      updatePaths = root === null ? null : updateFiles(root, windows)
      const resolved = await resolveExe(sources, (path) => $.fs.exists(path))
      if (resolved.exe === null) {
        cli = { ok: false, reason: resolved.reason, exe: null, version: null, features: [] }
        redraw()
        return
      }
      let stdout: string | null = null
      try {
        const started = now()
        // The same settings layers as config get (AC-19); a CLI that refuses them (older than the global settings
        // options) is asked plainly, so its version still reaches the floor check and the upgrade hint.
        let r = await $.process.run(versionArgv(resolved.exe, cwd, options as Record<string, unknown> | undefined), { timeoutMs: 15_000 })
        if (r.exitCode !== 0) r = await $.process.run(versionArgv(resolved.exe), { timeoutMs: 15_000 })
        handshakeRttMs = now() - started
        stdout = r.exitCode === 0 ? r.stdout : null
      } catch {
        stdout = null
      }
      const supports = cliSupports(stdout, modVersion)
      let version: string | null = null
      let features: string[] = []
      try {
        const v = stdout ? (JSON.parse(stdout) as { version?: string; features?: unknown }) : null
        version = v?.version ?? null
        features = Array.isArray(v?.features) ? v.features.filter((f): f is string => typeof f === 'string') : []
      } catch {
        version = null
      }
      cli = { ok: supports.ok, reason: supports.ok ? supports.reason : `${supports.reason} (${resolved.source}: ${resolved.exe})`, exe: resolved.exe, version, features }
      // The session's processes (the plugin's MCP server above all) keep the version they started on; a later
      // re-handshake (the watcher's exit-79 respawn) must not hide "ready · restart".
      sessionCliVersion ??= version
      await refreshUpdateNotice(false)
      redraw()
    }

    // ---- the new-version notice: two small file reads, no process, no network (the CLI's daily check fetches) ----

    let updatePaths: { state: string; current: string } | null = null
    /** The CLI version this session's first handshake saw. */
    let sessionCliVersion: string | null = null
    let updatePoll: Timer | null = null

    /** Re-reads `<root>/update-state.json` and `<root>/current` and redraws when the notice changed. */
    async function refreshUpdateNotice(draw = true): Promise<void> {
      // Not `next`: inside a hook that name is the continuation, and the host refuses a module that shadows it.
      const notice = updatePaths
        ? updateNotice({
          running: sessionCliVersion ?? cli.version,
          current: parsePointer(await readText(updatePaths.current)),
          cache: parseUpdateState(await readText(updatePaths.state)),
          channel: settings.updateChannel,
        })
        : null
      if (notice === updateNoticeText) return
      updateNoticeText = notice
      if (draw) redraw()
    }

    // ---- /devorch-answer: the answer goes on stdin, never in argv, and is never echoed (CC-4) ------------------

    async function answer(slug: string, blockerRef: string, text: string): Promise<string> {
      if (!cli.exe) await handshake()
      const exe = cli.exe
      if (!exe) return `devorch CLI unavailable: ${cli.reason}`
      // One watched base URL when every watched run shares it; otherwise the configured default.
      const bases = new Set([...runs.values()].map((r) => r.entry.baseUrl))
      let baseUrl: string
      try {
        baseUrl = bases.size === 1 ? ([...bases][0] as string) : await defaultBaseUrl()
      } catch (error) {
        return `Not sent: ${error instanceof Error ? error.message : 'no base URL'}`
      }
      let argv: string[]
      try {
        argv = answerStdinArgv(exe, slug, blockerRef, baseUrl)
      } catch (error) {
        return `Not sent: ${error instanceof Error ? error.message : 'invalid arguments'}`
      }
      try {
        const r = await $.process.run(argv, { stdin: text, timeoutMs: 30_000 })
        return r.exitCode === 0 ? `answered ${blockerRef}` : `devorch blocker answer failed (exit ${r.exitCode})`
      } catch {
        return 'devorch blocker answer could not run'
      }
    }

    async function shutdown(): Promise<void> {
      settingsPoll?.cancel()
      updatePoll?.cancel()
      settingsPending?.cancel()
      syncTimer(false)
      for (const run of [...runs.values()]) await stop(run)
      await flushLog()
    }

    function claim(run: Run, action: 'claimed' | 'handback', instructionId: string): void {
      run.claim = action === 'claimed' ? afterClaimed(run.claim, instructionId, run.latest) : afterHandback(run.claim, instructionId)
      log(run.key, action, { token: run.claim.submittedForToken })
      redraw()
    }

    function mainTurnStarted(): void {
      for (const run of runs.values()) {
        if (!clearsPendingOnTurnStart(undefined, run.pendingWake)) continue
        run.pendingWake = false
        run.expiry?.cancel()
        run.expiry = null
        wakeHealth = afterWakeClaimed(wakeHealth)
        log(run.key, 'wake-consumed', { token: run.lastToken })
      }
    }

    async function setToggle(toggle: ToggleName, value: boolean | null): Promise<string> {
      toggles = applyToggle(toggles, toggle, value)
      redraw()
      try {
        await $.store.set(STATUS_VIEW_KEY, { ...toggles })
        return togglesText(toggles)
      } catch (error) {
        // Kept for this session; the next session starts from the stored (older) value.
        return `${togglesText(toggles)} (not saved: ${error instanceof Error ? error.message : 'store write failed'})`
      }
    }

    /** A new transcript path (a /clear, a resume): restart the run watch children on rungs 1-2 so `--capture` follows
     * it. Work-item watches carry no capture and are left alone. The respawn flag makes their exit a planned restart,
     * not a death (no rung change, no restart spent). */
    function respawnWatches(): void {
      for (const run of runs.values()) {
        if (run.stopped || !run.child || run.entry.kind !== 'run') continue
        run.respawn = true
        log(run.key, 'respawn-requested', {})
        void run.child.return(undefined)
      }
    }

    ops = { watch, watchWorkItem, probe, ensureCli, unwatch, firstSignal, evaluateAll, answer, claim, mainTurnStarted, setToggle, redraw, shutdown, respawnWatches }

    let settingsPoll: Timer | null = null

    void (async () => {
      try {
        const env = await $.process.hookEnv()
        pluginRoot = env.CLAUDE_PLUGIN_ROOT ?? ''
        dataDir = env.CLAUDE_PLUGIN_DATA ?? ''
        const manifest = pluginRoot ? await readText(`${pluginRoot}/.claude-plugin/plugin.json`) : null
        modVersion = manifest ? ((JSON.parse(manifest) as { version?: string }).version ?? modVersion) : modVersion
      } catch {
        // no data folder: the log stays in memory
      }
      try {
        toggles = restoreToggles(await $.store.get(STATUS_VIEW_KEY))
      } catch {
        toggles = DEFAULT_TOGGLES // an unreadable store: both off (AC-8, AC-9 defaults)
      }
      // Named steps, so a failure says which registration the host refused and why. It is logged to companion.log in
      // the plugin data folder and toasted only when one retry a second later fails too: a plugin installed into a
      // running session may be asked to register before the session is ready.
      const registrations: [string, () => Promise<unknown>][] = [
        ['tool companion', () => $.tool.register({
          name: 'companion',
          description:
            'The DevOrch companion mod. status {runId?}: the wake policy for the run in `wake` (effective "push": the ' +
            'companion wakes this session, run the step once and schedule nothing; "poll": the skill drives /loop + ' +
            'ScheduleWakeup with wake.fallbackWakeupSeconds; "unavailable": wakeMode push but the companion is ' +
            'unhealthy, report and stop), plus healthy, config and each watched run\'s rung, control, lease and open ' +
            'blocker refs. watch {runId, baseUrl?}: arm the watch for a run this session drives (answers after the ' +
            'first event, at most 5 s, with the same wake field). watch {workItem, baseUrl?}: follow a work item (slug ' +
            'or id) across its runs for the status band only; it never wakes the session. unwatch {runId} or ' +
            '{workItem}: stop. claimed {runId, ' +
            'instructionId}: call right after get_next_instruction returns CONTINUE, so that a blocker answered on ' +
            'this session\'s own lease wakes it. handback {runId, instructionId}: call right after ' +
            'apply_instruction_result.',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['status', 'watch', 'unwatch', 'claimed', 'handback'] },
              runId: { type: 'string', description: 'SdlcRun external id (GUID).' },
              workItem: { type: 'string', description: 'A work item slug or external id (GUID), for watch and unwatch; display only, never wakes.' },
              instructionId: { type: 'string', description: 'The instruction id (GUID), for claimed and handback.' },
              baseUrl: { type: 'string', description: 'The DevOrch API base URL the run lives on, when not the default.' },
            },
            required: ['action'],
          },
        })],
        ['/devorch-watch', () => $.command.register({ name: 'devorch-watch', description: 'Watch a DevOrch work item (slug or id: follows its runs) or one run (no argument: list watches).', argumentHint: '[slug|id|runId] [baseUrl]', immediate: true })],
        ['/devorch-unwatch', () => $.command.register({ name: 'devorch-unwatch', description: 'Stop watching a DevOrch work item or run.', argumentHint: '<slug|id|runId|all>', immediate: true })],
        ['/devorch-answer', () => $.command.register({ name: 'devorch-answer', description: 'Answer an open DevOrch blocker.', argumentHint: '<slug> <ref> <answer...>', immediate: true })],
        ['/devorch-status', () => $.command.register({ name: 'devorch-status', description: 'Show or set the DevOrch status view: the step timer and the debug strip.', argumentHint: '[timer|debug] [on|off]', immediate: true })],
      ]
      let pending = registrations
      for (let attempt = 1; attempt <= 2 && pending.length > 0; attempt++) {
        if (attempt > 1) await $.clock.sleep(1_000).catch(() => {})
        const failed: typeof registrations = []
        for (const [step, run] of pending) {
          try {
            await run()
            if (attempt > 1) log('-', 'register-retried-ok', { why: step })
          } catch (error) {
            const why = `${step} (attempt ${attempt}, mod ${modVersion}): ${error instanceof Error ? error.message : String(error)}`
            log('-', 'register-failed', { why })
            if (attempt === 2) $.ui.toast(`Could not register ${why}. Details: companion.log in the plugin data folder`)
            failed.push([step, run])
          }
        }
        pending = failed
      }
      if (pending.length > 0) await flushLog()
      stopHookArmed = await $.fs.exists(`${cwd}/${STOP_HOOK_MARKER}`).catch(() => false)
      // The roster may already list VS Code (an IDE session); a later attach is caught by the session.attach hook.
      const surfaces: readonly string[] = await $.session.surfaces().catch(() => [])
      vscode = isVsCodeSurface(e.surface, surfaces)
      await handshake()
      // The CLI resolves every setting (files, plugin options, env); the mod only reads the view (DEV-112 K12).
      await refreshSettings()
      for (const w of settings.warnings) $.ui.toast(w)
      settingsPoll = $.clock.every(SETTINGS_POLL_MS, () => void checkSettingsFiles())
      // The channel is known now (config get); the daily check may also finish while the session runs.
      await refreshUpdateNotice()
      updatePoll = $.clock.every(UPDATE_NOTICE_POLL_MS, () => void refreshUpdateNotice())
      const held = await $.state.get({ plugin: 'devorch', key: 'watched' }).catch(() => ({ value: undefined }))
      // No --since on restore: the session lost `latest` with the reload, so it needs the current position now,
      // not the next change (a parked run would otherwise leave the restored watch with nothing to wake on).
      for (const entry of restoreWatched(held.value)) {
        if (entry.kind === 'run') await watch(entry.runId, entry.baseUrl, null)
        else await watchWorkItem(entry.key, entry.slug, entry.baseUrl, null)
      }
      redraw()
    })()
    return started
  })

  // A VS Code client attaching later: from now on the plain text goes to the status line (no band draws there).
  on('session.attach', async (_$, e, next) => {
    const result = await next(e)
    if (!vscode && isVsCodeSurface(e.surface, [])) {
      vscode = true
      ops?.redraw()
    }
    return result
  })

  // DEV-172 (TQ-7): record this session's transcript path for `run watch --capture`. In-process, so no command hook and
  // no process per event; it covers every source (startup, resume, clear, compact), and a changed path restarts the
  // watch children when the CLI supports capture. Never blocks the session.
  on('classic.SessionStart', async (_$, e, next) => {
    const result = await next(e)
    try {
      const path = transcriptPathOf(e)
      if (path !== null && path !== transcriptPath) {
        const before = transcriptPath
        transcriptPath = path
        if (captureChanged(cli.features, before, path)) ops?.respawnWatches()
      }
    } catch {
      // a malformed event changes nothing
    }
    return result
  })

  on('session.end', async ($, e, next) => {
    await ops?.shutdown()
    return next(e)
  })

  // ---- turn tracking (CC-5; spike TQ-2 default branch: main loop = agentId undefined) ---------------------------

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      turnRunning = true
      // The woken step skill (or the person's own prompt) is running: the pending wake is consumed (C3, X5).
      ops?.mainTurnStarted()
      ops?.redraw() // the idle glyph gives way to the state glyph (AC-5)
    }
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) {
      turnRunning = false
      lastTurnEnd = now()
      ops?.redraw() // idle again unless this session still holds a claim (AC-5)
      // Re-evaluate once the settle window has passed, from a timer: never submit inside the hook (D2, TQ-13).
      $.clock.after(SETTLE_MS, () => ops?.evaluateAll())
    }
    return next(e)
  })

  // ---- the generic event hook for other plugins (D9, AC-3): subscribe and read only ------------------------------

  on('engine.create', async (_$, e, next) => {
    const beneath: Omit<EngineInterface, 'devorch'> = await next(e)
    return {
      ...beneath,
      devorch: {
        on: (pattern: string, handler: (envelope: PlatformEventEnvelope) => void | Promise<void>) => dispatcher.on(pattern, handler),
        latest: (runId: string) => latestFor([...runs.values()].map((r) => ({ kind: r.entry.kind, key: r.key, currentRunId: r.currentRunId, latest: r.latest })), runId),
        status: () => statusObject() as never,
      },
    }
  })

  // ---- the model tool (D6, D16) ---------------------------------------------------------------------------------

  on('tool.run', { tool: TOOL }, async ($, e) => {
    const raw = e as unknown as { action?: unknown; runId?: unknown; baseUrl?: unknown; instructionId?: unknown; workItem?: unknown }
    const input = { ...raw, runId: typeof raw.runId === 'string' ? raw.runId.toLowerCase() : raw.runId }
    const reply = (value: unknown) => ({ result: JSON.stringify(value) }) as never
    if (input.action === 'status') {
      const runId = typeof input.runId === 'string' ? input.runId : undefined
      const value = statusObject(runId)
      if (value.healthy === true) for (const r of runs.values()) if (!runId || r.key === runId) r.reportedHealthy = true
      return reply(value)
    }
    if (!ops) return reply({ watching: false, healthy: false, reason: 'companion not started' })
    // DEV-168: {workItem} follows a work item for the band only (no wake); {runId} below is the step skill's path, unchanged.
    if ((input.action === 'watch' || input.action === 'unwatch') && input.runId === undefined && input.workItem !== undefined) {
      if (!isWorkItemKey(input.workItem)) return reply({ watching: false, reason: 'workItem must be a slug or a work item id' })
      const key = input.workItem.toLowerCase()
      if (input.action === 'unwatch') {
        for (const k of matchingWatches(watchList(), { kind: 'workItem', key })) await ops.unwatch(k)
        return reply({ watching: false })
      }
      await ops.ensureCli()
      if (!canWatchWorkItems(cli.features)) return reply({ watching: false, reason: `devorch CLI lacks ${WORK_ITEM_WATCH_FEATURE}; update it` })
      const allowed = underCap([...runs.keys()], `wi:${key}`)
      if (!allowed.ok) return reply({ watching: false, reason: allowed.reason })
      if (input.baseUrl !== undefined && !isBaseUrl(input.baseUrl)) return reply({ watching: false, reason: 'baseUrl must be an http(s) URL' })
      // An id is resolved by the same probe as /devorch-watch, so the band shows the slug from the start (AC-7).
      let slug: string | null = null
      if (isRunId(key)) {
        const probed = await ops.probe(key, input.baseUrl)
        if (probed.kind === 'error') return reply({ watching: false, reason: probed.reason })
        if (probed.kind === 'run') return reply({ watching: false, reason: 'not a work item in the active workspace' })
        slug = probed.slug
      }
      let run: Run
      try {
        run = await ops.watchWorkItem(key, slug, input.baseUrl)
      } catch (error) {
        return reply({ watching: false, reason: error instanceof Error ? error.message : 'watch failed' })
      }
      await ops.firstSignal(run)
      return reply({ watching: runs.has(run.key), kind: 'workItem', workItem: run.entry.kind === 'workItem' ? run.entry.slug : null, wakes: false })
    }
    if (input.action === 'watch') {
      const runId = String(input.runId ?? '')
      const allowed = canWatch([...runs.keys()], runId)
      if (!allowed.ok) return reply({ watching: false, healthy: false, reason: allowed.reason })
      if (input.baseUrl !== undefined && !isBaseUrl(input.baseUrl)) return reply({ watching: false, healthy: false, reason: 'baseUrl must be an http(s) URL' })
      let run: Run
      try {
        run = await ops.watch(runId, input.baseUrl)
      } catch (error) {
        return reply({ watching: false, healthy: false, reason: error instanceof Error ? error.message : 'watch failed' })
      }
      await ops.firstSignal(run)
      const h = healthOf(run)
      run.reportedHealthy = h.healthy
      return reply({ watching: runs.has(runId), ...h, wake: wakePolicy(settings.wakeMode, h, settings.fallbackWakeupSeconds) })
    }
    if (input.action === 'unwatch') {
      await ops.unwatch(String(input.runId ?? ''))
      return reply({ watching: false })
    }
    if (input.action === 'claimed' || input.action === 'handback') {
      const run = typeof input.runId === 'string' ? runs.get(input.runId) : undefined
      if (!run) return reply({ ok: false, reason: 'run not watched: call watch first' })
      if (!isInstructionId(input.instructionId)) return reply({ ok: false, reason: 'instructionId must be a GUID' })
      ops.claim(run, input.action, input.instructionId)
      return reply({ ok: true, claimedInstructionId: run.claim.claimedInstructionId })
    }
    return reply({ error: 'action must be status, watch, unwatch, claimed or handback' })
  })

  // ---- slash commands -------------------------------------------------------------------------------------------

  /** What `matchingWatches` reads about each watch (no host call). */
  function watchList(): Parameters<typeof matchingWatches>[0] {
    return [...runs.values()].map((r) => r.entry.kind === 'run'
      ? { key: r.key, kind: 'run' as const, runId: r.entry.runId }
      : { key: r.key, kind: 'workItem' as const, slug: r.entry.slug, workItemId: r.workItemId })
  }

  /** One `/devorch-watch` list row: a work item by its slug only (AC-7); a run as before. */
  function listRow(r: Run): string {
    const p = r.latest ? positionOf(r.latest) : null
    const tail = `rung ${r.ladder.rung} ${p?.control ?? '-'} blockers ${(p?.openBlockers ?? []).length}`
    return r.entry.kind === 'workItem' ? `${r.entry.slug} (work item) ${tail}` : `${r.entry.runId} ${r.entry.baseUrl} ${tail}`
  }

  on('command.run', { command: 'devorch-watch' }, async ($, e) => {
    const parsed = parseWatchArgs(e.args)
    if ('error' in parsed) return { text: parsed.error }
    if (parsed.list) {
      const rows = [...runs.values()].map(listRow)
      return { text: rows.length ? rows.join('\n') : 'Not watching anything. /devorch-watch <slug|id|runId> [baseUrl]' }
    }
    if (!ops) return { text: 'DevOrch companion not started' }
    await ops.ensureCli()
    let plan = planWatch(parsed.target, cli.features)
    if (plan.kind === 'refuse') return { text: plan.text }
    let slug: string | null = null
    if (plan.kind === 'probe') {
      // TQ-1: one non-parking read; a work item's id answers 0, anything else in the workspace (a run id) 66.
      const probed = await ops.probe(plan.id, parsed.baseUrl ?? undefined)
      if (probed.kind === 'error') return { text: `Not watching: ${probed.reason}` }
      if (probed.kind === 'run') plan = { kind: 'run', runId: plan.id }
      else {
        plan = { kind: 'workItem', key: probed.workItemId }
        slug = probed.slug
      }
    }
    if (plan.kind === 'run') {
      const allowed = canWatch([...runs.keys()], plan.runId)
      if (!allowed.ok) return { text: `Not watching: ${allowed.reason}` }
      try {
        const run = await ops.watch(plan.runId, parsed.baseUrl ?? undefined)
        return { text: `Watching ${run.entry.kind === 'run' ? run.entry.runId : run.key} on ${run.entry.baseUrl}` }
      } catch (error) {
        return { text: `Not watching: ${error instanceof Error ? error.message : 'watch failed'}` }
      }
    }
    if (plan.kind !== 'workItem') return { text: 'Not watching' }
    const name = slug ?? plan.key
    const allowed = underCap([...runs.keys()], `wi:${plan.key}`)
    if (!allowed.ok) return { text: `Not watching ${name}: ${allowed.reason}` }
    try {
      const run = await ops.watchWorkItem(plan.key, slug, parsed.baseUrl ?? undefined)
      return { text: workItemToastText(run.entry.kind === 'workItem' ? run.entry.slug : name, 'watching') }
    } catch (error) {
      return { text: `Not watching ${name}: ${error instanceof Error && error.message.startsWith('DevOrch settings') ? error.message : 'watch failed'}` }
    }
  })

  on('command.run', { command: 'devorch-unwatch' }, async ($, e) => {
    const parsed = parseUnwatchArgs(e.args)
    if ('error' in parsed) return { text: parsed.error }
    const keys = parsed.all ? [...runs.keys()] : matchingWatches(watchList(), parsed.target)
    const stopped = keys.map((k) => runs.get(k)).filter((r): r is Run => r !== undefined)
      .map((r): StoppedWatch => (r.entry.kind === 'workItem' ? { kind: 'workItem', slug: r.entry.slug } : { kind: 'run', runId: r.entry.runId }))
    for (const k of keys) await ops?.unwatch(k)
    if (!parsed.all && parsed.target.kind === 'workItem' && keys.length === 0) return { text: `Not watching ${parsed.target.key}` }
    return { text: unwatchReplyText(stopped) }
  })

  on('command.run', { command: 'devorch-status' }, async ($, e) => {
    const parsed = parseStatusArgs(e.args)
    if ('error' in parsed) return { text: parsed.error }
    if (!ops) return { text: 'DevOrch companion not started' }
    if (parsed.show) return { text: `${togglesText(toggles)}. /devorch-status timer|debug [on|off]` }
    return { text: await ops.setToggle(parsed.toggle, parsed.value) }
  })

  on('command.run', { command: 'devorch-answer' }, async ($, e) => {
    const parsed = parseAnswerArgs(e.args)
    if (!parsed) return { text: 'usage: /devorch-answer <slug> <ref> <answer...>' }
    if (!ops) return { text: 'DevOrch companion not started' }
    return { text: await ops.answer(parsed.slug, parsed.blockerRef, parsed.answer) }
  })
}
