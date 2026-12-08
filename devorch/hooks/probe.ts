import { RUN_POSITION, parseEnvelope, positionOf, type PlatformEventEnvelope, type Rung } from './core.ts'
import { KNOWN_EXITS, isBaseUrl, isRunId, type PositionProbeOutcome, type PositionProbeState } from './supervision.ts'

/**
 * The run view's position probe (DEV-279 phase 2): pure decisions only, no `$`. register.ts runs the one-shot process,
 * applies the result to the live Run and owns the timers.
 *
 * The mod's run view comes from a feed that writes only on change, so silence cannot tell a quiet run from a dead feed
 * (TQ-2). The probe asks the server directly through a separate `devorch run wait <runId> --seconds 0` process (DEC-2:
 * a probe that shared the suspect path could not detect its failure) and compares the answer's position token with
 * the view's. A mismatch ingests the fresh envelope (so a due wake fires even under push), asks for a respawn of the
 * feed, and on the second conclusive mismatch (or one after a respawn) marks the view stale, which makes the run
 * unhealthy. Stale clears only when the feed shows it is re-armed after staleSince, never on a probe match (F1).
 */

/** How long one probe process may take before the mod kills it and counts it as failed (DEC-3). */
export const POSITION_PROBE_TIMEOUT_MS = 10_000

/** Feed silence (no feed line, no probe) after which a run watch is probed; also the respawn rate limit per child
 * (DEC-3). A constant, not a setting. */
export const STALE_PROBE_MS = 300_000

/** The silence timer's delay after a failed probe or while the run's feed is reconnecting (DEV-287, the person's steer
 * on B1): the run is re-probed this often until a probe reads the server, instead of waiting STALE_PROBE_MS. */
export const RETRY_PROBE_MS = 20_000

/** The next silence probe's delay: RETRY_PROBE_MS after a failed probe or while the feed is reconnecting, else
 * STALE_PROBE_MS. */
export function nextProbeDelayMs(i: { lastProbeFailed: boolean; feedReconnecting: boolean }): number {
  return i.lastProbeFailed || i.feedReconnecting ? RETRY_PROBE_MS : STALE_PROBE_MS
}

/** What started a probe: the silence timer, a re-watch of a watched run (AC-3) or the end of a main-loop turn (AC-14). */
export type ProbeWhy = 'silence' | 'rewatch' | 'turn-end'

/** `devorch run wait <runId> --seconds 0 --base-url <url>`: one read that never parks and prints the run's current
 * position. Its own argv: `waitArgv` clamps seconds to at least 5 and `probeArgv` is the work-item GUID probe. No
 * `--since`, so the answer is always the current position, never a wait for the next one. */
export function positionProbeArgv(exe: string, runId: string, baseUrl: string): string[] {
  if (!isRunId(runId)) throw new Error('not a run id')
  if (!isBaseUrl(baseUrl)) throw new Error('invalid base URL')
  return [exe, 'run', 'wait', runId, '--seconds', '0', '--base-url', baseUrl]
}

/** Whether a watch is probed at all (decision 1): a run watch on rung 1 or 2 (rung 3 already polls with `run wait`,
 * rung 4 is offline), a CLI that offers `run-wait`, probing not switched off by a usage exit, the watch not stopped. */
export function probeTrigger(i: { kind: 'run' | 'workItem'; rung: Rung; features: readonly string[]; disabled: boolean; stopped: boolean }): boolean {
  return i.kind === 'run' && (i.rung === 1 || i.rung === 2) && i.features.includes('run-wait') && !i.disabled && !i.stopped
}

export interface ProbeRead {
  /** The process exit code; null when it could not start or the mod's timeout killed it. */
  exitCode: number | null
  stdout: string
  /** When the probe started (ms clock). */
  startedAt: number
  /** When the run's last feed line arrived, read after the probe returned. */
  lastFeedLineAt: number | null
  /** The token of the position the view holds (`run.lastToken`). */
  viewToken: string | null
  /** The probed run, lower-case; an answer for another run is not a reading of this one. */
  runId: string
}

export interface ProbeClassification {
  outcome: PositionProbeOutcome
  /** The server's run.position envelope (any conclusive or inconclusive reading); null when the probe failed. */
  envelope: PlatformEventEnvelope | null
  token: string | null
  /** The CLI refused the arguments (an exit outside the known codes): probing is switched off for the session. */
  usage: boolean
}

/** The probe's run.position envelope for `runId`, from its stdout (one line; the last parsable one wins). */
function probeEnvelope(stdout: string, runId: string): PlatformEventEnvelope | null {
  let found: PlatformEventEnvelope | null = null
  for (const line of stdout.split(/\r?\n/)) {
    const env = parseEnvelope(line)
    if (!env || env.type !== RUN_POSITION || !positionOf(env)) continue
    const of = (env.run?.externalId ?? env.subject.externalId ?? '').toLowerCase()
    if (of !== runId.toLowerCase()) continue
    found = env
  }
  return found
}

/**
 * Decision 2: `failed` for a non-zero exit, a timeout or output without a parsable run.position line of this run;
 * `inconclusive` when a feed line arrived at or after the probe started (it raced the probe, and tokens are opaque and
 * unordered); `match` when the probe's token equals the view's; `mismatch` otherwise.
 */
export function classifyProbe(r: ProbeRead): ProbeClassification {
  if (r.exitCode !== 0) {
    return { outcome: 'failed', envelope: null, token: null, usage: r.exitCode !== null && !KNOWN_EXITS.includes(r.exitCode) }
  }
  const envelope = probeEnvelope(r.stdout, r.runId)
  const token = envelope ? (positionOf(envelope)?.position ?? null) : null
  if (!envelope || token === null) return { outcome: 'failed', envelope: null, token: null, usage: false }
  if (r.lastFeedLineAt !== null && r.lastFeedLineAt >= r.startedAt) return { outcome: 'inconclusive', envelope, token, usage: false }
  return { outcome: token === r.viewToken ? 'match' : 'mismatch', envelope, token, usage: false }
}

export interface ProbeEffects {
  state: PositionProbeState
  /** Ingest the probe's envelope as the run's position (a mismatch: the server moved past the view). */
  ingest: boolean
  /** Ask for a respawn of the feed that serves the run (the caller applies the per-child rate limit). */
  respawn: boolean
  /** The stale flag flipped on with this probe. */
  staleSet: boolean
}

/**
 * Decision 3 after one settled probe. `feedRespawnAt`: when the feed serving the run was last respawned on a probe's
 * request (null: never). A mismatch counts, ingests and asks for a respawn; stale is set on the second consecutive
 * conclusive mismatch, or on a mismatch when the feed was respawned since the previous mismatch. A match resets the
 * count and forgets the previous mismatch, so a mismatch after a match starts a new count. Failed and inconclusive probes change neither the count nor stale. No probe outcome clears stale (F1).
 */
export function afterProbe(s: PositionProbeState, outcome: PositionProbeOutcome, ctx: { now: number; feedRespawnAt: number | null }): ProbeEffects {
  const settled = { ...s, inFlight: false, outcome, at: ctx.now }
  if (outcome === 'failed' || outcome === 'inconclusive') return { state: settled, ingest: false, respawn: false, staleSet: false }
  if (outcome === 'match') return { state: { ...settled, mismatches: 0, lastMismatchAt: null }, ingest: false, respawn: false, staleSet: false }
  const mismatches = s.mismatches + 1
  const respawnedSince = ctx.feedRespawnAt !== null && s.lastMismatchAt !== null && ctx.feedRespawnAt >= s.lastMismatchAt
  const staleSet = !s.stale && (mismatches >= 2 || respawnedSince)
  return {
    state: { ...settled, mismatches, lastMismatchAt: ctx.now, ...(staleSet ? { stale: true, staleSince: ctx.now } : {}) },
    ingest: true,
    respawn: true,
    staleSet,
  }
}

/**
 * F1: the feed showed it is re-armed at `at` (the `subscribed` ack for the run's preset on the shared events child, a
 * per-run child spawned and running, or any feed line). Clears stale only when `at` is after staleSince (a per-run
 * spawn in the same instant counts, see `spawned`), and starts the mismatch count over. Null when nothing changes.
 */
export function afterRearm(s: PositionProbeState, at: number, spawned = false): PositionProbeState | null {
  if (!s.stale || s.staleSince === null) return null
  if (spawned ? at < s.staleSince : at <= s.staleSince) return null
  return { ...s, stale: false, staleSince: null, mismatches: 0, lastMismatchAt: null }
}

/** A probe may respawn a feed child at most once per STALE_PROBE_MS (risk 3: the shared child re-reads every preset of
 * its base URL). */
export function canRespawnFeed(lastRespawnAt: number | null, now: number): boolean {
  return lastRespawnAt === null || now - lastRespawnAt >= STALE_PROBE_MS
}

/** The least gap between two turn-end probes of one run, counted from its last conclusive probe or feed line (F6). A
 * constant, like the other probe timings (DEC-3). */
export const TURN_PROBE_MIN_MS = 30_000

/**
 * The watch reply's refresh fields for a re-watch of a watched run (AC-3). `refreshed`: the probe read the server's
 * position (a match or a mismatch, or an inconclusive reading, where a feed line raced the probe and so carried the
 * current position itself); false when the probe failed, timed out or did not run (null). `viewMoved`: the probe
 * ingested a token the view did not hold (a mismatch).
 */
export function rewatchFields(outcome: PositionProbeOutcome | null): { refreshed: boolean; viewMoved: boolean } {
  return {
    refreshed: outcome === 'match' || outcome === 'mismatch' || outcome === 'inconclusive',
    viewMoved: outcome === 'mismatch',
  }
}

/** A probe outcome that read the server and compared it with the view: what spaces the turn-end probes (F6). */
export function isConclusive(outcome: PositionProbeOutcome | null): boolean {
  return outcome === 'match' || outcome === 'mismatch'
}

/**
 * Whether a run watch is probed SETTLE_MS after a main-loop turn ended (AC-14, decision 1(b), F6): its cached position
 * is a WAIT, or the session holds no claim on the run (a claimed CONTINUE is the session's own work and is not probed);
 * and neither the last conclusive probe nor the last feed line is under TURN_PROBE_MIN_MS old.
 */
export function turnProbeDue(i: {
  control: string | null
  claimed: boolean
  now: number
  lastConclusiveAt: number | null
  lastFeedLineAt: number | null
}): boolean {
  if (i.control !== 'WAIT' && i.claimed) return false
  const recent = (at: number | null) => at !== null && i.now - at < TURN_PROBE_MIN_MS
  return !recent(i.lastConclusiveAt) && !recent(i.lastFeedLineAt)
}
