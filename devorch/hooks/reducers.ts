/**
 * DevOrch companion mod: the reducers over the shared `devorch events` child (DEV-176 phase 3).
 *
 * The CLI streams NDJSON protocol v1 (`ready`, `resync`, `subscribed`, `refused`, `unsubscribed`, `change`, `subject`,
 * `position`, `pong`, `error`); a feature of the mod is a pure reducer over those lines, like a frontend component over
 * `useEntityNotifications`. Phase 3 has one: the band reducer, which keeps today's behaviour (a position line is the
 * same envelope a `run watch` / `work-item watch` child printed, so `register.ts` redraws from it exactly as before)
 * and turns a refused preset into a typed loss (AC-10) instead of a silent drop. Phase 4 adds the questions reducer
 * (question toasts after a silent baseline), the answer-wake decision and the auto-watch lifecycle.
 *
 * Like `core.ts` and `supervision.ts`: no dependency on the Claude Code mod API, erasable TypeScript only, node-tested.
 */

import { EVENTS_PROTOCOL } from './supervision.ts'
import { SETTLE_MS, parseEnvelope, wakeCommand, type PlatformEventEnvelope } from './core.ts'

/** The longest events line the mod reads (a position line carries the server's envelope verbatim). */
export const MAX_EVENTS_LINE = 256 * 1024

/** One events line, as far as the mod's reducers read it: ids, codes and the position envelope, never text (CC-4). */
export type EventsLine =
  | { type: 'ready'; protocol: number | null }
  | { type: 'resync'; reason: string | null }
  | { type: 'subscribed'; id: string }
  | { type: 'unsubscribed'; id: string }
  | { type: 'refused'; id: string; code: string }
  | { type: 'position'; sub: string; envelope: PlatformEventEnvelope }
  /** An entity change on one or more held subscriptions: type names, an enum and an id only (the anchors are not read). */
  | { type: 'change'; subs: string[]; entityType: string; changeType: string; externalId: string | null }
  | { type: 'other' }

/** Parse one stdout line of the events child, or null when it is not a protocol line at all. */
export function parseEventsLine(line: string): EventsLine | null {
  const trimmed = line.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_EVENTS_LINE) return null
  let v: Record<string, unknown>
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    v = parsed as Record<string, unknown>
  } catch {
    return null
  }
  const text = (key: string): string | null => (typeof v[key] === 'string' ? (v[key] as string) : null)
  switch (v.type) {
    case 'ready':
      return { type: 'ready', protocol: typeof v.protocol === 'number' ? v.protocol : null }
    case 'resync':
      return { type: 'resync', reason: text('reason') }
    case 'subscribed':
    case 'unsubscribed': {
      const id = text('id')
      return id ? { type: v.type, id } : { type: 'other' }
    }
    case 'refused': {
      const id = text('id')
      return id ? { type: 'refused', id, code: text('code') ?? 'unknown' } : { type: 'other' }
    }
    case 'position': {
      const sub = text('sub')
      const envelope = sub && v.envelope && typeof v.envelope === 'object' ? parseEnvelope(JSON.stringify(v.envelope)) : null
      return sub && envelope ? { type: 'position', sub, envelope } : { type: 'other' }
    }
    case 'change': {
      const subs = Array.isArray(v.subs) ? v.subs.filter((s): s is string => typeof s === 'string') : []
      const entityType = text('entityType')
      const changeType = text('changeType')
      if (subs.length === 0 || !entityType || !changeType) return { type: 'other' }
      return { type: 'change', subs, entityType, changeType, externalId: text('externalId') }
    }
    default:
      return typeof v.type === 'string' ? { type: 'other' } : null
  }
}

/** Why a preset ended without the mod asking (AC-10): the server lost the target, the hub refused it, or the hub
 * refused it again when the child rejoined after a reconnect. */
export type LossReason = 'not-found' | 'refused' | 'rejoin-failed'

/** What the band reducer keeps: the presets the child acknowledged at least once (a later refusal of one of them is a
 * failed rejoin), and whether the child speaks this mod's protocol. */
export interface BandState {
  acked: ReadonlySet<string>
  protocolOk: boolean | null
}

export const INITIAL_BAND: BandState = { acked: new Set<string>(), protocolOk: null }

export type BandAction =
  | { kind: 'none' }
  /** The child's ready line: `supported` false means another protocol, so the mod falls back (AC-15). */
  | { kind: 'ready'; supported: boolean }
  /** The child reconnected; its presets re-read on their own, so the band waits for their position lines. */
  | { kind: 'resync' }
  /** A preset's position moved: the band redraws from it as from a watch child's line (today's behaviour). */
  | { kind: 'position'; sub: string; envelope: PlatformEventEnvelope }
  /** A preset is gone: the mod reports it and records why, never drops it silently (AC-10, DEV-188). */
  | { kind: 'lost'; sub: string; reason: LossReason }

/**
 * The band reducer: one events line in, the new state and what `register.ts` does. Pure: the routing from a preset id
 * to a watch is the caller's (`presetIdOf`).
 */
export function bandReducer(state: BandState, line: EventsLine): { state: BandState; action: BandAction } {
  switch (line.type) {
    case 'ready': {
      const supported = line.protocol === EVENTS_PROTOCOL
      return { state: { ...state, protocolOk: supported }, action: { kind: 'ready', supported } }
    }
    case 'resync':
      return { state, action: { kind: 'resync' } }
    case 'subscribed': {
      if (state.acked.has(line.id)) return { state, action: { kind: 'none' } }
      return { state: { ...state, acked: new Set([...state.acked, line.id]) }, action: { kind: 'none' } }
    }
    case 'unsubscribed':
      return { state: { ...state, acked: without(state.acked, line.id) }, action: { kind: 'none' } }
    case 'refused': {
      const reason: LossReason = line.code === 'not-found' ? 'not-found' : state.acked.has(line.id) ? 'rejoin-failed' : 'refused'
      return { state: { ...state, acked: without(state.acked, line.id) }, action: { kind: 'lost', sub: line.id, reason } }
    }
    case 'position':
      return { state, action: { kind: 'position', sub: line.sub, envelope: line.envelope } }
    default:
      return { state, action: { kind: 'none' } }
  }
}

function without(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!set.has(id)) return set
  const next = new Set(set)
  next.delete(id)
  return next
}

// ---- questions (DEV-176 phase 4, AC-1, AC-8) ------------------------------------------------------------------------

/** One question as the text-free read (`devorch work-item questions --json`) names it: a ref and a status enum. */
export interface QuestionRef {
  key: string
  status: string
}

/** One text-free read of a work item's questions, as far as the mod reads it (CC-4: no text member is kept). */
export interface QuestionsRead {
  slug: string
  workItemId: string | null
  currentRunId: string | null
  archived: boolean
  questions: QuestionRef[]
}

/** A ref a toast may show (`BQ-2`, `TQ-7`): the only shape of key a toast names (CC-4). */
export const QUESTION_KEY = /^[A-Z]{1,4}-[0-9]{1,6}$/
const STATUS = /^[A-Z_]{1,32}$/
/** A work item slug as a toast may show it. */
export const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/
export const GUID =/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/**
 * Parse `devorch work-item questions --json` stdout, keeping only values of a ref, enum, slug or GUID shape (the CLI
 * already prints nothing else; this is the mod's own guard, so no server string can reach a toast). Null when the output
 * is not that object.
 */
export function parseQuestionsRead(stdout: string | null): QuestionsRead | null {
  const line = (stdout ?? '').split(/\r?\n/).find((l) => l.trim().length > 0)
  if (!line || line.length > MAX_EVENTS_LINE) return null
  let v: Record<string, unknown>
  try {
    const parsed = JSON.parse(line) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    v = parsed as Record<string, unknown>
  } catch {
    return null
  }
  if (typeof v.slug !== 'string' || !SLUG.test(v.slug) || !Array.isArray(v.questions)) return null
  const guid = (x: unknown): string | null => (typeof x === 'string' && GUID.test(x) ? x.toLowerCase() : null)
  const questions: QuestionRef[] = []
  for (const q of v.questions as Record<string, unknown>[]) {
    if (!q || typeof q !== 'object') continue
    if (typeof q.key !== 'string' || !QUESTION_KEY.test(q.key)) continue
    if (typeof q.status !== 'string' || !STATUS.test(q.status)) continue
    questions.push({ key: q.key, status: q.status })
  }
  return { slug: v.slug, workItemId: guid(v.workItemId), currentRunId: guid(v.currentRunId), archived: v.archived === true, questions }
}

/** The statuses that mean a question has its answer (a person resolved it). */
export const ANSWERED_STATUSES: ReadonlySet<string> = new Set(['RESOLVED'])

/** What the questions reducer keeps per watched work item: the last status of each question, or null when the next
 * read is a silent baseline (the first read after the question key is subscribed, and after every resync, F5). */
export interface QuestionsState {
  baseline: ReadonlyMap<string, string> | null
}

export const INITIAL_QUESTIONS: QuestionsState = { baseline: null }

/** The question key was (re)subscribed or the child resynced: the next read only records statuses (G-26). */
export function questionsRebaseline(): QuestionsState {
  return INITIAL_QUESTIONS
}

/**
 * One read of the question list in, the new state and the refs that were answered since the last read. A question is
 * answered when it moves into an answered status from a status the reducer had seen; a question first seen already
 * answered, or any read that is a baseline, answers nothing (no toast replays after a restart, G-26).
 */
export function questionsAfterRead(state: QuestionsState, read: QuestionsRead): { state: QuestionsState; answered: string[] } {
  const next = new Map(read.questions.map((q) => [q.key, q.status] as const))
  if (state.baseline === null) return { state: { baseline: next }, answered: [] }
  const answered: string[] = []
  for (const q of read.questions) {
    const before = state.baseline.get(q.key)
    if (before !== undefined && ANSWERED_STATUSES.has(q.status) && !ANSWERED_STATUSES.has(before)) answered.push(q.key)
  }
  return { state: { baseline: next }, answered }
}

/** The toast for answered questions: the slug and the refs only (`<slug>: BQ-2 answered`), never text (CC-4). */
export function questionToastText(slug: string, answered: readonly string[]): string {
  const refs = answered.filter((k) => QUESTION_KEY.test(k))
  const name = SLUG.test(slug) ? slug : 'the work item'
  return `${name}: ${refs.join(', ')} answered`
}

/** How long the questions reducer waits after a change before it reads (several changes of one answer read once). */
export const QUESTIONS_DEBOUNCE_MS = 750

// ---- routing a change to its watch ---------------------------------------------------------------------------------

/** Which feature a subscription id belongs to: `q:<workItemId>` the questions reducer, `wil:<workItemId>` the lifecycle. */
export function subscriptionOf(sub: string): { feature: 'questions' | 'lifecycle'; workItemId: string } | null {
  const m = /^(q|wil):([0-9a-f-]{36})$/i.exec(sub)
  if (!m || !GUID.test(m[2] as string)) return null
  return { feature: m[1] === 'q' ? 'questions' : 'lifecycle', workItemId: (m[2] as string).toLowerCase() }
}

// ---- the answer wake (DEV-176 AC-1, AC-16, DEC-2) --------------------------------------------------------------------

export interface AnswerWakeInputs {
  /** `watch.wakeOnAnswer`. */
  wakeOnAnswer: boolean
  /** False under `wakeMode: poll` (the skill owns the wake). */
  modWakes: boolean
  stopHookArmed: boolean
  turnRunning: boolean
  /** Milliseconds since the last main-loop turn ended (null: none yet). */
  idleForMs: number | null
  /** A wake for this work item is queued and no turn has consumed it yet. */
  wakePending: boolean
  workItemId: string | null
  currentRunId: string | null
  /** This session watches the current run as a run: its position-driven wake owns that run (no second wake). */
  runWatched: boolean
}

export type AnswerWakeDecision =
  | { wake: true; command: { command: string; args: string } }
  | { wake: false; reason: string; retryInMs?: number }

/**
 * Which of wakeCommand's two forms a work-item wake asks for (DEV-283): `work-item` always wakes with
 * `/devorch:step --work-item <workItemId>` (a terminal run, a cleared run, a gate waiting on a person: the skill reads
 * the run's position and reports or steps); `run-if-current` wakes with the run form when the item has a current run,
 * else the work-item form (an answered question, today's behaviour).
 */
export type WakeForm = 'work-item' | 'run-if-current'

/** The guard inputs of a work-item wake: the answer wake's inputs without the policy flag, which is a row condition of
 * the reaction table (reactions.ts), plus the form. */
export interface WorkItemWakeInputs extends Omit<AnswerWakeInputs, 'wakeOnAnswer'> {
  form: WakeForm
}

/**
 * Whether an answered question wakes the session, and with which of the two allow-listed commands: the run form when
 * the work item has a current run, else `--work-item <id>` (AC-16). `watch.wakeOnAnswer` off is toast only; every other
 * guard is decideWorkItemWake's, in the same order.
 */
export function decideAnswerWake(i: AnswerWakeInputs): AnswerWakeDecision {
  if (!i.wakeOnAnswer) return { wake: false, reason: 'watch.wakeOnAnswer is off: toast only' }
  const { wakeOnAnswer: _policy, ...guards } = i
  return decideWorkItemWake({ ...guards, form: 'run-if-current' })
}

/**
 * Whether a work-item wake fires now, and with which of the two allow-listed commands. Never under `wakeMode: poll`,
 * never while the Stop-hook host is armed (CC-6), never during a turn or within the settle window (CC-5, with
 * `retryInMs`), never twice before a turn consumes the first, and never for a current run this session already watches
 * as a run (that watch wakes on the position change itself). The command comes only from wakeCommand, whose GUID check
 * makes a non-GUID id "no wake" (AC-8).
 */
export function decideWorkItemWake(i: WorkItemWakeInputs): AnswerWakeDecision {
  if (!i.modWakes) return { wake: false, reason: 'wakeMode poll: the skill owns the wake' }
  if (i.stopHookArmed) return { wake: false, reason: 'Stop-hook host armed' }
  if (i.turnRunning) return { wake: false, reason: 'turn running; re-evaluate when idle' }
  if (i.idleForMs !== null && i.idleForMs < SETTLE_MS) return { wake: false, reason: 'settling', retryInMs: SETTLE_MS - i.idleForMs }
  if (i.wakePending) return { wake: false, reason: 'a wake is already queued' }
  if (i.currentRunId && i.runWatched) return { wake: false, reason: 'the run watch owns the wake' }
  try {
    const runId = i.form === 'run-if-current' ? i.currentRunId : null
    return { wake: true, command: wakeCommand({ runId, workItemId: i.workItemId }) }
  } catch {
    return { wake: false, reason: 'no valid id to wake with' }
  }
}

// ---- auto-watch lifecycle (DEV-176 AC-7, BQ-4) -----------------------------------------------------------------------

/** Why a lifecycle event ends a work-item watch, or null: only the item row being deleted (any watch). A finished
 * run does not end it, automatic or not: the item stays in the band, shown done, as the record of what this session
 * worked on. Archive arrives through the position path, and an automatic watch also ends with the session. */
export function lifecycleUnwatch(i: { change?: { changeType: string } | null }): 'deleted' | null {
  return i.change && i.change.changeType === 'Deleted' ? 'deleted' : null
}

/** The watches that end with the session: the ones the mod armed itself (`auto`); a manual watch is the person's. */
export function sessionEndUnwatches(watches: readonly { key: string; origin: 'manual' | 'auto' }[]): string[] {
  return watches.filter((w) => w.origin === 'auto').map((w) => w.key)
}
