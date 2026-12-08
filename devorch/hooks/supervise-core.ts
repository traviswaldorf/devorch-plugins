import { EXIT, type LadderState, type Rung } from './core.ts'
import { HEAL_MS, KNOWN_EXITS, afterWatchExit, isFreeUpdateRespawn, respawnDelayMs } from './supervision.ts'

/**
 * The shared events child's exit sequencing (DEV-287 phase 1): pure decisions only, no `$`. register.ts's
 * `superviseChild` spawns the process, reads its lines and applies the verdict (ladder writes, the handshake, the
 * backoff sleep and the fall back); this module decides what an exit means. It is the test seam later phases add the
 * heal-on-ready and watchdog rules to, so the rules are pinned by behaviour tests instead of regexes over register.ts.
 */

/** What `superviseChild` knows when its child's stream ended (and the mod did not ask for a respawn). */
export type ChildExit = {
  /** The ladder the child ran on. */
  ladder: LadderState
  /** The exit code, or null when the child was killed or could not start. */
  code: number | null
  /** The child's ready line spoke another protocol (the mod ended it). */
  unsupported: boolean
  /** The child wrote a ready line of this mod's protocol at least once. */
  everReady: boolean
  /** Now (ms), for the free-respawn window of exit 79. */
  now: number
}

/**
 * The verdict on one exit:
 * - `fallback`: this CLI's events is not the one this mod speaks; the session falls back to per-watch children.
 * - `free-respawn`: exit 79 inside the free budget; re-handshake and respawn at once with no restart counted.
 * - `respawn`: rung 1 or 2; respawn after `delayMs` (the rung-2 backoff, 1 s, 2 s, 4 s).
 * - `leave`: rung 3 or 4; the loop ends and each watch continues on the per-watch path from that rung.
 */
export type ExitVerdict =
  | { kind: 'fallback'; why: string }
  | { kind: 'free-respawn'; ladder: LadderState }
  | { kind: 'respawn'; ladder: LadderState; delayMs: number }
  | { kind: 'leave'; ladder: LadderState }

/**
 * The shared child exited: a ready line of another protocol, or an exit outside the documented set before the first
 * ready line (a usage error), falls back. Otherwise the exit climbs the watch ladder; an exit 0 the mod did not ask for
 * (it only closes the file when no watch is left) is a death like any other, so it climbs as a transport failure.
 */
export function nextAfterExit(exit: ChildExit): ExitVerdict {
  const { ladder: before, code } = exit
  if (exit.unsupported) return { kind: 'fallback', why: 'the CLI events protocol is not 1' }
  if (code !== null && !KNOWN_EXITS.includes(code) && !exit.everReady) return { kind: 'fallback', why: `devorch events exited ${code} (usage)` }
  const ladder = afterWatchExit(before, code === 0 ? EXIT.transport : code, exit.now)
  if (isFreeUpdateRespawn(before, ladder, code)) return { kind: 'free-respawn', ladder }
  if (ladder.rung === 2) return { kind: 'respawn', ladder, delayMs: respawnDelayMs(ladder.restarts) }
  if (ladder.rung === 1) return { kind: 'respawn', ladder, delayMs: 0 }
  return { kind: 'leave', ladder }
}

// ---- heal on ready (DEV-287 phase 3, AC-13) -------------------------------------------------------------------------

/** The clock a heal arm needs: the host clock's `after` in register.ts, a fake clock in the tests. */
export type HealClock = { after: (ms: number, fn: () => void) => { cancel: () => void } }

/**
 * The shared child's heal, armed from its first ready line (the CLI writes it once its hub connected and every preset
 * joined), not from the spawn: a child that never connects, however long it runs, never heals the ladder, and one that
 * dies before `healMs` after its ready line does not heal either. One arm per spawn: `ready` arms it once (a later ready
 * line is ignored), `ended` (the child's stream ended) disarms it for good and forgets the ready time.
 */
export class HealOnReady {
  /** When the child's first ready line arrived (ms); null before it and after the child ended. */
  readyAt: number | null = null
  private timer: { cancel: () => void } | null = null
  private over = false
  private readonly clock: HealClock
  private readonly heal: () => void
  private readonly healMs: number

  constructor(clock: HealClock, heal: () => void, healMs: number) {
    this.clock = clock
    this.heal = heal
    this.healMs = healMs
  }

  /** The child wrote a ready line of this mod's protocol at `now`. */
  ready(now: number): void {
    if (this.over || this.readyAt !== null) return
    this.readyAt = now
    this.timer = this.clock.after(this.healMs, () => {
      this.timer = null
      if (!this.over) this.heal()
    })
  }

  /** The child's stream ended (an exit, a kill or a failed start): nothing heals from this spawn any more. */
  ended(): void {
    this.over = true
    this.timer?.cancel()
    this.timer = null
    this.readyAt = null
  }
}

// ---- re-arm of a lost watch (DEV-287 phase 3, AC-2, AC-15) ----------------------------------------------------------

/** How long a lost watch's preset stays out of the presets file before it is added back. */
export const REARM_DELAY_MS = 30_000
/** One re-arm per watch per this window; a second loss inside it unwatches. */
export const REARM_WINDOW_MS = 60 * 60_000

/** Why a watch on the shared child ended: a preset loss (`refused`, `rejoin-failed`, `not-found`, the reducers'
 * LossReason), or its target itself ended (`finished`, `archived`), which is never re-armed. */
export type RearmReason = 'not-found' | 'refused' | 'rejoin-failed' | 'finished' | 'archived'

export type RearmInput = {
  reason: RearmReason
  /** The watch is a set of presets on its base URL's shared events child (the re-arm is a presets drop and add). */
  sharedChild: boolean
  /** When this watch was last re-armed (ms), null if never. */
  rearmUsedAt: number | null
  now: number
}

export type RearmVerdict = { kind: 'rearm'; delayMs: number } | { kind: 'unwatch' }

/**
 * A preset the hub refused after an outage (a join refused while the API restarts) is not proof the target is gone, so
 * a watch on the shared child is re-armed once per `REARM_WINDOW_MS`: its preset is dropped from the presets file and
 * added back `REARM_DELAY_MS` later (the CLI diffs the file against the set it applied, so a plain rewrite would change
 * nothing). A second loss inside the window (a genuine not-found refuses again), a finished or archived target, or a
 * watch on a per-watch child unwatches as before.
 */
export function rearmVerdict(input: RearmInput): RearmVerdict {
  if (!input.sharedChild) return { kind: 'unwatch' }
  if (input.reason === 'finished' || input.reason === 'archived') return { kind: 'unwatch' }
  if (input.rearmUsedAt !== null && input.now - input.rearmUsedAt < REARM_WINDOW_MS) return { kind: 'unwatch' }
  return { kind: 'rearm', delayMs: REARM_DELAY_MS }
}

// ---- feed connection state and the restoring verdict (DEV-287 phase 4, AC-3) ----------------------------------------

/**
 * A feed child's connection to the API as its output already shows it (no new line type): `connecting` from the spawn
 * until its first `ready` or `resync` line; `connected` after a `ready`, a `resync` (the CLI writes one after every
 * reconnect) or a position line; `reconnecting` from the first trouble line on stderr (the CLI's `hub unreachable` and
 * `hub connection closed` diagnostics, and the `...; retrying in Ns` back-off line a preset's read writes while the API
 * is down). `since` is when the state began; a child still connecting when trouble arrives keeps its spawn time, so one
 * that never connects ages from its spawn.
 */
export type HubConnState = 'connecting' | 'connected' | 'reconnecting'

export interface HubState {
  state: HubConnState
  since: number
  /** The last trouble line (ms), null before one. */
  lastTroubleAt: number | null
  /** The last `resync` line (ms), null before one. */
  lastResyncAt: number | null
}

/** What a feed child's output said, for `hubAfter`. */
export type HubSignal = 'ready' | 'resync' | 'line' | 'trouble'

/** A feed reconnecting (or not yet connected) longer than this is reported: its rows read `watch restoring`. */
export const HUB_DEGRADED_MS = 60_000
/** A reconnecting feed with no trouble line for this long reads as connected again: a read that failed once and then
 * succeeded writes no line (positions are written only on change), while a feed whose API stays down writes a back-off
 * line at least every `watch.retry.maxSeconds` (30 s by default) plus the request time. */
export const HUB_QUIET_MS = 90_000
/** Rung-3 one-shot polls failing longer than this are reported. */
export const POLL_FAILING_MS = 120_000
/** Failed position probes in a row after which a live run is reported (the re-probe spaces them RETRY_PROBE_MS apart),
 * so one slow answer does not stop a push-mode run. */
export const PROBE_FAILURES_REPORTED = 2
/** How often the mod re-checks for a watch entering or leaving the restoring state while one may (the toasts and the
 * hand-back follow the edges; `status` computes health on every read). */
export const RESTORING_TICK_MS = 15_000

/** A new child's state at its spawn; the last resync time carries over from the feed's previous child. */
export function hubSpawned(now: number, previous: HubState | null = null): HubState {
  return { state: 'connecting', since: now, lastTroubleAt: null, lastResyncAt: previous?.lastResyncAt ?? null }
}

/** One signal from the child's output at `now`. A position line before the child connected changes nothing. */
export function hubAfter(s: HubState, signal: HubSignal, now: number): HubState {
  if (signal === 'trouble') {
    return { ...s, state: 'reconnecting', since: s.state === 'connected' ? now : s.since, lastTroubleAt: now }
  }
  if (signal === 'line' && s.state === 'connecting') return s
  const lastResyncAt = signal === 'resync' ? now : s.lastResyncAt
  return { ...s, state: 'connected', since: s.state === 'connected' ? s.since : now, lastResyncAt }
}

/** The state as of `now`: a reconnecting feed quiet for longer than HUB_QUIET_MS reads as connected since its last
 * trouble line. */
export function hubNow(s: HubState, now: number): { state: HubConnState; since: number } {
  if (s.state === 'reconnecting' && s.lastTroubleAt !== null && now - s.lastTroubleAt > HUB_QUIET_MS) {
    return { state: 'connected', since: s.lastTroubleAt }
  }
  return { state: s.state, since: s.since }
}

/** The status view of a feed's connection: its state, how long it has been in it, and the age of its last resync. */
export function hubView(s: HubState, now: number): { state: HubConnState; forMs: number; lastResyncAgeMs: number | null } {
  const h = hubNow(s, now)
  return { state: h.state, forMs: Math.max(0, now - h.since), lastResyncAgeMs: s.lastResyncAt === null ? null : Math.max(0, now - s.lastResyncAt) }
}

/** The feed is reconnecting right now (its runs are re-probed every RETRY_PROBE_MS while it is). */
export function hubTroubled(s: HubState | null, now: number): boolean {
  return s !== null && hubNow(s, now).state === 'reconnecting'
}

/**
 * One stderr line of a feed child reports its connection failing: a hub diagnostic (the shared events child's or a
 * per-watch child's), a read's back-off (`...; retrying in Ns`), or a run watch's failed read. Other diagnostics (a
 * skipped envelope, a failed local hook, an update notice) are not trouble.
 */
export function isTroubleLine(line: string): boolean {
  const t = line.trim()
  if (t === '') return false
  return /\bhub unreachable\b/.test(t) || /\bhub connection closed\b/.test(t) || /; retrying in \d+s\b/.test(t) ||
    /^run (?:watch|wait): run events for \S+ failed\b/.test(t)
}

/** Any line of one stderr piece reports trouble. */
export function hasTroubleLine(text: string): boolean {
  return text.split(/\r?\n/).some(isTroubleLine)
}

/** An age as a restoring reason shows it: `75s` under a minute, else whole minutes (`2m`). */
export function ageText(ms: number): string {
  return ms < 60_000 ? `${Math.floor(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m`
}

/** A rung-2 watch whose feed wrote nothing for this long since it entered rung 2 (or since its last line, if later) is
 * reported: a child that connects heals the ladder HEAL_MS after its ready line, so rung 2 outliving that by 5 minutes
 * with a silent feed means no child has stayed ready (DEV-287 phase 5, the slot-0 rung-2 capture). */
export const RUNG2_SILENT_MS = HEAL_MS + 5 * 60_000

export type RestoringInput = {
  rung: Rung
  /** The feed serving the run (its shared child's or its own child's); null when none has spawned. */
  hub: HubState | null
  /** Failed position probes in a row (0 when the run is not probed). */
  probeFailures: number
  /** When the run's rung-3 polls started failing; null while they deliver. */
  pollFailingSince: number | null
  now: number
  /** Since when the shared child serving the run has had no live process; null while one runs (or not on a shared child). */
  noProcSince?: number | null
  /** When the run entered its current rung; null when unknown. */
  rungSince?: number | null
  /** The run's last feed line; null before one. */
  lastFeedLineAt?: number | null
}

/**
 * Why a watch is restoring, or null while it is served (DEV-287 AC-3; the person's steer on B1: health follows the hub
 * connection, not the rung's age). Rung 1 or 2: its feed reconnecting, or not yet connected, for longer than
 * HUB_DEGRADED_MS; its shared child without a live process for longer than PARK_MS (the supervisor tick retires such a
 * record to rung 3); at rung 2, a feed silent for RUNG2_SILENT_MS since it entered the rung (a dead process prints no
 * reconnect line, and a matching probe does not prove the feed delivers, DEV-287 phase 5); or PROBE_FAILURES_REPORTED
 * failed probes in a row. Rung 3: polls failing for longer than POLL_FAILING_MS. A connected rung-1 feed is served at
 * any age; rung 4 has its own reason.
 */
export function restoringReason(i: RestoringInput): string | null {
  if (i.rung === 3) {
    const failing = i.pollFailingSince === null ? 0 : i.now - i.pollFailingSince
    return failing > POLL_FAILING_MS ? `rung 3, API unreachable ${ageText(failing)}` : null
  }
  if (i.rung !== 1 && i.rung !== 2) return null
  if (i.hub !== null) {
    const h = hubNow(i.hub, i.now)
    const forMs = i.now - h.since
    if (h.state !== 'connected' && forMs > HUB_DEGRADED_MS) {
      return `${h.state === 'reconnecting' ? 'hub reconnecting' : 'hub not connected'} ${ageText(forMs)}`
    }
  }
  if (i.noProcSince != null && i.now - i.noProcSince > PARK_MS) return `watch child down ${ageText(i.now - i.noProcSince)}`
  if (i.rung === 2 && i.rungSince != null) {
    const silentMs = i.now - Math.max(i.rungSince, i.lastFeedLineAt ?? i.rungSince)
    if (silentMs > RUNG2_SILENT_MS) return `rung 2, feed silent ${ageText(silentMs)}`
  }
  if (i.probeFailures >= PROBE_FAILURES_REPORTED) return 'position probe failing'
  return null
}

// ---- the supervisor tick (DEV-287 phase 5, AC-12) -------------------------------------------------------------------

/** How often the mod checks every shared child record, independent of its supervise loop. */
export const SUPERVISE_TICK_MS = 30_000
/** A rung-1 or rung-2 shared child record with no live process for this long is parked: the tick retires it. The
 * longest planned gap between two spawns is the rung-2 backoff (4 s), a closing child's grace (11 s) and a
 * re-handshake (two 15 s version calls), all well inside it. */
export const PARK_MS = 60_000

export type TickInput = {
  rung: Rung
  /** The record was stopped (closed, retired or fallen back): the tick leaves it alone. */
  stopped: boolean
  /** Since when the record has had no live process; null while one runs. */
  noProcSince: number | null
  now: number
}

/**
 * The tick's verdict on one shared child record: `retire` a rung-1 or rung-2 record that has had no live process for
 * PARK_MS, whatever its supervise loop is awaiting (a backoff sleep, a presets write, a handshake, a closing child), so
 * its watches move to rung-3 polls instead of sitting at `restarting` with nothing delivering. The loop, if it ever
 * resumes, sees the record stopped and spawns nothing. Anything else is `keep`.
 */
export function tickVerdict(i: TickInput): 'keep' | 'retire' {
  if (i.stopped || (i.rung !== 1 && i.rung !== 2) || i.noProcSince === null) return 'keep'
  return i.now - i.noProcSince >= PARK_MS ? 'retire' : 'keep'
}

/** The ladder a retired record's watches continue on: rung 3 one-shot polls, restarts kept. */
export function retiredLadder(before: LadderState): LadderState {
  return { rung: 3, restarts: before.restarts, reason: 'watch child parked with no process; using one-shot long-polls' }
}
