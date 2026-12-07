/**
 * DevOrch companion mod: the pure status composer (DEV-165, design-L0 "compose").
 *
 * Turns what the mod already holds (per watched run: the latest run.position data, its ladder state, a cached slug,
 * this session's claim and timing; plus the CLI / Stop-hook / wake / settings health, the per-user view toggles and
 * the main-turn flag) into three segment lists: `left` (glyph, slug, `Stage › Step`, state word, optional timer),
 * `right` (health, only when degraded) and an optional `debug` row, plus a plain-text projection.
 *
 * Rules this module keeps (and its tests assert):
 *   - No GUID: the input carries no run, work-item or instruction id for display; the composer reads blockers only
 *     as a count and never reads `instructionId`, `position` or `reasonCode` (CC-4, AC-12, AC-15).
 *   - No I/O, no `$`, `now` is passed in: everything here runs under `node --test`.
 *   - Every state name, glyph and tone comes from STATE_VOCAB (status-vocab.ts).
 *
 * Erasable TypeScript only (no enums, no parameter properties) so Node runs it without a build step.
 */

import type { LadderState, Rung, RunPositionData } from './core.ts'
import {
  IDLE_GLYPH, RUNG_GLYPH, RUNG_LABEL, RUNG_TONE, SEVERITY, STATE_VOCAB, TERMINAL_STATES, WORKING_STATES,
  type BandState, type Tone,
} from './status-vocab.ts'

// ---- input / output -----------------------------------------------------------------------------------------------

/** The per-run slug lookup (one `devorch run context` per watch, phase 2). Only a short string is ever kept. */
export type SlugState = { kind: 'pending' } | { kind: 'ok'; slug: string } | { kind: 'failed' }

export interface RunInput {
  /** The latest run.position data, or null before the first envelope. */
  latest: RunPositionData | null
  ladder: LadderState
  slug: SlugState
  /** This session holds an unreturned claim on the run's current instruction (matched by the adapter; no id here). */
  claimedCurrent: boolean
  /** When the mod first saw the current (nodeId, pass), ms since epoch; null when unknown. */
  firstSeenAt: number | null
  /** When the last envelope for this run arrived, ms since epoch. */
  lastEventAt: number | null
  /** The duration of the last CLI round trip the mod made for this run, ms. */
  lastRttMs: number | null
  /** The poll interval while on rung 3, ms. */
  pollIntervalMs: number | null
  /** A wake for this run is queued and not yet claimed. */
  pendingWake: boolean
}

export interface HealthInput {
  cliOk: boolean
  /** The handshake's reason when the CLI is not ok (a short mod-built string, never server text). */
  cliReason: string | null
  stopHookArmed: boolean
  wakeBroken: boolean
  /** `wakeMode: poll` (the skill owns the wake). */
  pollMode: boolean
  updateHint: string | null
  settingsHint: string | null
  /** A newer devorch is published or already installed (`updateNotice` in supervision.ts); shown last, at the
   * band's right edge, while everything else is healthy too. Optional so older callers compose unchanged. */
  updateNotice?: string | null
  /** A watch the mod lost and did not restore (DEV-176 AC-10, `lostWatchHint` in supervision.ts): what was lost and
   * why, by slug and reason only. Optional so older callers compose unchanged. */
  lostHint?: string | null
  /** A watched run's view lags the server (DEV-279, the position probe's two-mismatch verdict): shown as `view stale`
   * in the warn tone. Optional so older callers compose unchanged. */
  stale?: boolean
}

export interface ViewToggles {
  timer: boolean
  debug: boolean
}

export interface ComposeInput {
  runs: readonly RunInput[]
  health: HealthInput
  toggles: ViewToggles
  /** A main-loop turn is running (the adapter's existing `turnRunning`). */
  mainTurnActive: boolean
  now: number
}

export interface Segment {
  text: string
  tone: Tone
}

export interface Composed {
  left: Segment[]
  right: Segment[]
  /** The debug row, or null when the debug toggle is off (or nothing is watched). */
  debug: Segment[] | null
  /** The same content without colour, for `$.ui.status` where no band draws. */
  plain: string
}

// ---- state derivation (DEC-3: fact-keyed, in the backend's reasonCode precedence; first match wins) ------------

export interface DerivedState {
  state: BandState
  /** Open blockers to show as `· N open` (0: no count). */
  openCount: number
}

/** The first word of a status, lower-cased (the frontend's runState compares the same way). */
function firstWord(s: unknown): string {
  return typeof s === 'string' ? (s.trim().split(/\s+/)[0] ?? '').toLowerCase() : ''
}

/** A terminal run status's word, or null for any other or unknown value: the one source of terminal words for the band and toasts. */
export function terminalWordOf(runStatus: unknown): 'done' | 'failed' | 'cancelled' | null {
  const status = firstWord(runStatus)
  if (status === 'done') return 'done'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled' || status === 'canceled') return 'cancelled'
  return null
}

export function deriveState(p: RunPositionData | null): DerivedState {
  if (!p) return { state: 'pending', openCount: 0 } // row 9
  const status = firstWord(p.runStatus)
  const control = typeof p.control === 'string' ? p.control.toUpperCase() : ''
  const blockers = Array.isArray(p.openBlockers) ? p.openBlockers.length : 0
  if (status === 'done') return { state: 'done', openCount: 0 } // row 1
  // A cancelled run is reported with control ABORT, so the cancelled status is tested before the ABORT fallback.
  if (status === 'cancelled' || status === 'canceled') return { state: 'cancelled', openCount: 0 } // row 3
  if (status === 'failed' || control === 'ABORT') return { state: 'failed', openCount: 0 } // row 2
  if (blockers > 0 || control === 'ESCALATE') return { state: 'blocked', openCount: blockers } // row 4
  if (control === 'DONE') return { state: 'done', openCount: 0 } // row 5
  if (control === 'CONTINUE' || (control === 'WAIT' && p.leaseHeld === true)) {
    const pass = typeof p.pass === 'number' ? p.pass : 1
    return { state: pass > 1 ? 'refining' : 'active', openCount: 0 } // rows 6, 7
  }
  return { state: 'blocked', openCount: 0 } // row 8: a WAIT nobody works (budget, approval, any future code)
}

/** Idle = this session neither holds a claim on the current step nor runs a main turn; a terminal state never is. */
export function isIdle(state: BandState, claimedCurrent: boolean, mainTurnActive: boolean): boolean {
  if (TERMINAL_STATES.has(state)) return false
  return !(claimedCurrent || mainTurnActive)
}

/** The left glyph for a state: the idle glyph (in the state's tone) when idle, else the state's own glyph. */
export function leftGlyph(state: BandState, idle: boolean): Segment | null {
  const v = STATE_VOCAB[state]
  const glyph = idle ? IDLE_GLYPH : v.glyph
  return glyph ? { text: glyph, tone: v.tone } : null
}

// ---- labels ----------------------------------------------------------------------------------------------------

/** Copied verbatim from the frontend's references/handlers.ts titleCase: "scope-l1" -> "Scope L1". */
export function titleCase(key: string): string {
  return key
    .replace(/[-_]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((w) => (/^l\d+$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
}

/** `Stage › Step` (or just `Stage`), or null when the envelope names no node. */
export function positionLabel(node: RunPositionData['node']): string | null {
  if (!node || typeof node.stage !== 'string' || node.stage.length === 0) return null
  const stage = titleCase(node.stage)
  const step = typeof node.stepKey === 'string' && node.stepKey.length > 0 ? titleCase(node.stepKey) : ''
  return step ? `${stage} › ${step}` : stage
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** Copied verbatim from the frontend's step-progress/elapsed.ts formatElapsedCompact: "45s", "4m 12s", "2h 05m". */
export function formatElapsedCompact(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${pad(mins)}m`
  if (mins > 0) return `${mins}m ${pad(secs)}s`
  return `${secs}s`
}

const GUID_SHAPE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/** The slug to show, or null (pending, failed, or anything that is not a short plain slug). */
export function slugText(s: SlugState): string | null {
  if (s.kind !== 'ok' || typeof s.slug !== 'string') return null
  const slug = s.slug.trim()
  if (slug.length === 0 || slug.length > 120 || GUID_SHAPE.test(slug) || /\s/.test(slug)) return null
  return slug
}

/**
 * The toast for a watched run that ended: the name, then the outcome with the band's glyph beside the word it
 * describes (`<slug> ✓ Complete`, `✕ Failed`, `– Cancelled`). Toasts are one plain-text line: the host's
 * `$.ui.toast` takes no colour and draws a line break as a control glyph. A no-break space ties the glyph to its
 * word, so when the narrow toast box wraps, the outcome moves to the next line as one unit.
 * A position that is not terminal (the watch ended without a terminal envelope) says `finished`, with no glyph.
 */
export function finishedToastText(slug: SlugState, p: RunPositionData | null): string {
  const name = slugText(slug) ?? 'The run'
  const { state } = deriveState(p)
  if (!TERMINAL_STATES.has(state)) return `${name} finished`
  const v = STATE_VOCAB[state]
  return `${name} ${v.glyph} ${v.word}`
}

function stateWord(d: DerivedState): string {
  const word = STATE_VOCAB[d.state].word
  return d.openCount > 0 ? `${word} · ${d.openCount} open` : word
}

// ---- health (right side) -----------------------------------------------------------------------------------------

/**
 * The right-side segments, in order and each only when true: Stop-hook armed, `offline: <reason>`, the rung label
 * for rungs 2-4, view stale, wake broken, wake: poll, the update hint, the settings hint, a lost watch, then the new-version notice (the
 * rightmost, in the info tone). Empty when everything is healthy and no newer version is known.
 */
export function healthSegments(h: HealthInput, rung: Rung | null): Segment[] {
  const out: Segment[] = []
  if (h.stopHookArmed) out.push({ text: 'Stop-hook armed', tone: 'warn' })
  if (!h.cliOk) out.push({ text: `offline: ${h.cliReason ?? 'devorch CLI unavailable'}`, tone: 'bad' })
  if (rung !== null && rung > 1) {
    const mark = RUNG_GLYPH[rung]
    out.push({ text: mark ? `${mark} ${RUNG_LABEL[rung]}` : RUNG_LABEL[rung], tone: RUNG_TONE[rung] })
  }
  if (h.stale) out.push({ text: 'view stale', tone: 'warn' })
  if (h.wakeBroken) out.push({ text: 'wake broken', tone: 'bad' })
  if (h.pollMode) out.push({ text: 'wake: poll', tone: 'muted' })
  if (h.updateHint) out.push({ text: h.updateHint, tone: 'muted' })
  if (h.settingsHint) out.push({ text: h.settingsHint, tone: 'muted' })
  if (h.lostHint) out.push({ text: h.lostHint, tone: 'warn' })
  if (h.updateNotice && !h.updateHint) out.push({ text: h.updateNotice, tone: 'info' })
  return out
}

// ---- timer and debug -------------------------------------------------------------------------------------------

/** Whether the 1 s clock is needed: the timer is on and some run is in a working state with a known start. */
export function timerWanted(input: Pick<ComposeInput, 'runs' | 'toggles'>): boolean {
  if (!input.toggles.timer || input.runs.length !== 1) return false
  const r = input.runs[0] as RunInput
  return r.firstSeenAt !== null && WORKING_STATES.has(deriveState(r.latest).state)
}

function age(now: number, at: number | null): string {
  return at === null ? '-' : formatElapsedCompact(now - at)
}

function debugSegments(runs: readonly RunInput[], now: number): Segment[] {
  const rung = Math.max(...runs.map((r) => r.ladder.rung)) as Rung
  const restarts = runs.reduce((n, r) => n + r.ladder.restarts, 0)
  const events = runs.map((r) => r.lastEventAt).filter((t): t is number => t !== null)
  const rtts = runs.map((r) => r.lastRttMs).filter((t): t is number => t !== null)
  const poll = runs.map((r) => r.pollIntervalMs).find((t) => t !== null) ?? null
  const wake = runs.some((r) => r.pendingWake) ? 'pending' : runs.some((r) => r.claimedCurrent) ? 'claimed' : 'idle'
  return [
    `rung ${rung}`,
    `restarts ${restarts}`,
    `event ${age(now, events.length > 0 ? Math.max(...events) : null)}`,
    `rtt ${rtts.length > 0 ? `${Math.max(...rtts)}ms` : '-'}`,
    `poll ${poll === null ? '-' : `${Math.round(poll / 1000)}s`}`,
    `wake ${wake}`,
  ].map((text) => ({ text, tone: 'muted' as Tone }))
}

// ---- the composer ----------------------------------------------------------------------------------------------

/**
 * The idle text when nothing is watched (DEV-176 AC-9): centred on the work item, the unit the progress bar (DEV-190)
 * tracks, not on a run. Watching one run is still possible (`/devorch-watch <runId>`) but is not the headline. It never
 * shows while a watch, auto-attached or not, is held: the composer shows the watch instead.
 */
export const NO_WORK_ITEM_HINT = 'No work item tracked · /devorch-watch <work item>'

/** The `/devorch-watch` answer with nothing watched: the same work-item-centred text, plus the optional base URL. */
export const NO_WORK_ITEM_REPLY = `${NO_WORK_ITEM_HINT} [baseUrl]`

export function composeStatus(input: ComposeInput): Composed {
  const { runs, health, toggles, mainTurnActive, now } = input
  let left: Segment[]
  let right: Segment[]

  if (runs.length === 0) {
    left = [{ text: NO_WORK_ITEM_HINT, tone: 'muted' }]
    right = healthSegments(health, null)
  } else if (runs.length === 1) {
    const r = runs[0] as RunInput
    const d = deriveState(r.latest)
    left = []
    const glyph = leftGlyph(d.state, isIdle(d.state, r.claimedCurrent, mainTurnActive))
    if (glyph) left.push(glyph)
    const slug = slugText(r.slug)
    if (slug) left.push({ text: slug, tone: 'neutral' })
    const where = positionLabel(r.latest?.node ?? null)
    if (where) left.push({ text: where, tone: 'neutral' })
    left.push({ text: stateWord(d), tone: STATE_VOCAB[d.state].tone })
    if (timerWanted(input)) left.push({ text: formatElapsedCompact(now - (r.firstSeenAt as number)), tone: 'muted' })
    right = healthSegments(health, r.ladder.rung)
  } else {
    const derived = runs.map((r) => deriveState(r.latest))
    const worst = SEVERITY.find((s) => derived.some((d) => d.state === s)) ?? 'pending'
    const open = derived.reduce((n, d) => n + d.openCount, 0)
    const working = runs.some((r) => r.claimedCurrent) || mainTurnActive
    left = []
    const glyph = leftGlyph(worst, isIdle(worst, working, false))
    if (glyph) left.push(glyph)
    left.push({ text: `${runs.length} runs`, tone: 'neutral' })
    left.push({ text: stateWord({ state: worst, openCount: open }), tone: STATE_VOCAB[worst].tone })
    right = healthSegments(health, Math.max(...runs.map((r) => r.ladder.rung)) as Rung)
  }

  const debug = toggles.debug && runs.length > 0 ? debugSegments(runs, now) : null
  return { left, right, debug, plain: plainText(left, right, debug) }
}

/** `<glyph> <a>  <b>  <c>   <right · right> | <debug · debug>`: the band's content without colour. */
export function plainText(left: readonly Segment[], right: readonly Segment[], debug: readonly Segment[] | null): string {
  const [first, ...rest] = left
  let out = ''
  if (first) {
    const isGlyph = [...first.text].length === 1
    out = isGlyph && rest.length > 0 ? `${first.text} ${rest.map((s) => s.text).join('  ')}` : left.map((s) => s.text).join('  ')
  }
  if (right.length > 0) out += `   ${right.map((s) => s.text).join(' · ')}`
  if (debug && debug.length > 0) out += ` | ${debug.map((s) => s.text).join(' · ')}`
  return out
}
