/**
 * DevOrch companion mod: the reaction table of a watched work item (DEV-283, design-l0 "Reaction table").
 *
 * A watched work item reaches the mod as two text-free signals: its `work-item.position` line (the current run's
 * runStatus, control, reasonCode, node and open blocker refs) and the answered-question refs of the questions reducer.
 * This module turns a change in those signals into toasts and at most one wake request, through a table of rows that is
 * data: each row names a source, a change, its conditions (names from the closed CONDITIONS map) and one action
 * (`band`, `toast`, `wake`, `ignore`). The evaluator walks the rows of a change in order; a matching `band` or `ignore`
 * row ends the walk for that change item, which is how the table dedups (DEC-3). A change with no row does nothing
 * beyond the band redraw every line already gets (AC-9), and a new reaction is a new row, not a new branch.
 *
 * Change derivation is baseline-then-diff, the same semantics as the CLI's RunEventDeriver
 * (src/DevOrchestrator.Cli/Run/Hooks/RunEventDeriver.cs:60-85), re-implemented because the two cannot share code: a null
 * state, a run switch or a supersede records the line silently (AC-6, DEC-4).
 *
 * CC-4 (AC-7): toasts are composed only from the slug (SLUG), ref-shaped keys (QUESTION_KEY), kind enums (KIND),
 * STATE_VOCAB words and fixed phrases; a part that fails its shape is omitted, never echoed. Log entries carry row ids
 * and change kinds only. A wake request names a form and a row id; the command is built later by decideWorkItemWake
 * through wakeCommand, the only command builder (AC-8).
 *
 * Pure: no host API, no I/O, no clock (the settings come in ctx). Erasable TypeScript only.
 */

import type { PlatformEventEnvelope } from './core.ts'
import { QUESTION_KEY, SLUG, questionToastText, type WakeForm } from './reducers.ts'
import { terminalWordOf } from './status-compose.ts'
import { STATE_VOCAB } from './status-vocab.ts'
import { workItemPositionOf } from './supervision.ts'

// ---- shapes and bounds ---------------------------------------------------------------------------------------------

/** A blocker ref the mod stores and compares (any ref the server writes: BQ-2, B1, SO-1-r1, PH-INVALID-r1). A ref that
 * fails it is not read at all, so it can neither toast nor be re-derived as new on every line. */
export const REF_TOKEN = /^[A-Za-z0-9._-]{1,64}$/
/** A blocker kind enum (business_question, error, escalation, ...); an item whose kind fails it is dropped. */
export const KIND = /^[A-Za-z][A-Za-z_]{0,31}$/
/** The engine's phase sign-off blocker ref, `SO-<phase>-r<round>[-<n>]` (PhaseCursor.cs:99): owned by the gate row. */
export const SIGNOFF_REF = /^SO-[0-9]+-r[0-9]+(-[0-9]+)?$/
/** The phase number of a sign-off ref, and of a phase node id (`…/phases#<n>`). */
const SIGNOFF_PHASE = /^SO-([0-9]+)-r[0-9]+(?:-[0-9]+)?$/
const NODE_PHASE = /#([0-9]+)$/
/** The WAIT reason codes that mean a person is needed at a gate, and the fixed word each toasts. */
export const GATE_REASONS: Readonly<Record<string, GateWord>> = Object.freeze({
  human_approval_required: 'approval',
  phase_signoff_required: 'sign-off',
})
/** The most open blocker refs read from one line and kept in state (F6). */
export const MAX_STORED_REFS = 64
/** The most blocker items one toast lists before `+<n> more` (F6). */
export const MAX_TOAST_ITEMS = 3

const REASON = /^[a-z][a-z_]{0,63}$/
const CONTROL = /^[A-Z]{1,16}$/
/** A node id is never shown; it only keys the gate. Printable ASCII, bounded. */
const NODE_ID = /^[\x21-\x7e]{1,200}$/

// ---- types ---------------------------------------------------------------------------------------------------------

export type GateWord = 'approval' | 'sign-off'
export type ReactionSource = 'position' | 'questions'
export type ChangeKind = 'run-terminal' | 'run-cleared' | 'blocker-added' | 'gate-entered' | 'question-answered'
export type ReactionAction = 'band' | 'toast' | 'wake' | 'ignore'
export type ConditionName = 'runWatched' | 'notRunWatched' | 'itemArchived' | 'engineSignOffRef' | 'wakeOnRun' | 'wakeOnAnswer'

/** One row of the reaction table. `stands` names the server entity the row stands for, for readers only. */
export interface ReactionRow {
  readonly id: string
  readonly source: ReactionSource
  readonly change: ChangeKind
  /** Every named condition must hold for the row to match (an empty list always matches). */
  readonly when: readonly ConditionName[]
  readonly action: ReactionAction
  /** The wake form of a `wake` row. */
  readonly wakeForm?: WakeForm
  readonly stands: string
}

/** What one watch remembers between position lines (in memory only). `runId` null is a state: no current run. */
export interface ReactionState {
  runId: string | null
  terminal: boolean
  blockerRefs: readonly string[]
  gateKey: string | null
}

/** One open blocker as read from a line: a REF_TOKEN ref and its kind when it passes KIND, else null. */
export interface BlockerFact {
  ref: string
  kind: string | null
}

/** A position line, as far as the table reads it: every value shape-checked (positionInputOf). */
export interface PositionInput {
  source: 'position'
  slug: string
  workItemId: string
  archived: boolean
  runId: string | null
  terminalWord: 'done' | 'failed' | 'cancelled' | null
  control: string | null
  reasonCode: string | null
  nodeId: string | null
  openBlockers: readonly BlockerFact[]
}

/** The refs the questions reducer reports answered since its last read (already baselined by questionsAfterRead). */
export interface QuestionsInput {
  source: 'questions'
  slug: string
  answered: readonly string[]
}

export type ReactionInput = PositionInput | QuestionsInput

export interface ReactionCtx {
  /** `watch.wakeOnRun`. */
  wakeOnRun: boolean
  /** `watch.wakeOnAnswer`. */
  wakeOnAnswer: boolean
  /** Run ids (lower-case) this session watches as runs. */
  watchedRuns: ReadonlySet<string>
  /** Run ids (lower-case) a run watch already announced as finished (finishRun). */
  announcedTerminals: ReadonlySet<string>
}

/** One change a line or a read carries. */
export interface ChangeItem {
  change: ChangeKind
  /** The run the change is about (for run-cleared, the run the previous line named). */
  runId: string | null
  archived: boolean
  word?: 'done' | 'failed' | 'cancelled'
  ref?: string
  kind?: string | null
  gate?: GateWord
}

export interface WakeRequest {
  form: WakeForm
  /** The row that asked for it. */
  why: string
}

export interface ReactionLog {
  why: string
  change?: ChangeKind
}

export interface ReactionResult {
  state: ReactionState | null
  toasts: string[]
  wake: WakeRequest | null
  log: ReactionLog[]
}

// ---- the table -----------------------------------------------------------------------------------------------------

function row(r: ReactionRow): ReactionRow {
  return Object.freeze({ ...r, when: Object.freeze([...r.when]) })
}

/** The reaction table, in evaluation order (design-l0 "Reaction table"). */
export const REACTION_ROWS: readonly ReactionRow[] = Object.freeze([
  row({ id: 'terminal-owned-by-run-watch', source: 'position', change: 'run-terminal', when: ['runWatched'], action: 'band', stands: 'SdlcRun status (the run watch already toasts and wakes)' }),
  row({ id: 'terminal-toast', source: 'position', change: 'run-terminal', when: [], action: 'toast', stands: 'SdlcRun status Done, Failed, Cancelled' }),
  row({ id: 'terminal-wake', source: 'position', change: 'run-terminal', when: ['wakeOnRun'], action: 'wake', wakeForm: 'work-item', stands: 'SdlcRun status' }),
  row({ id: 'cleared-owned-by-run-watch', source: 'position', change: 'run-cleared', when: ['runWatched'], action: 'band', stands: 'SdlcRun status seen by the run watch' }),
  row({ id: 'cleared-by-retire', source: 'position', change: 'run-cleared', when: ['itemArchived'], action: 'ignore', stands: 'archive (the archive toast owns it)' }),
  row({ id: 'cleared-toast', source: 'position', change: 'run-cleared', when: [], action: 'toast', stands: 'SdlcWorkItem cancelled: CurrentRunId cleared with CancelledAt set' }),
  row({ id: 'cleared-wake', source: 'position', change: 'run-cleared', when: ['wakeOnRun'], action: 'wake', wakeForm: 'work-item', stands: 'SdlcWorkItem cancelled' }),
  row({ id: 'signoff-blocker-is-gate', source: 'position', change: 'blocker-added', when: ['engineSignOffRef'], action: 'ignore', stands: 'SdlcBlockerEvent SO-n-rN[-k] (the gate row owns it)' }),
  row({ id: 'blocker-toast', source: 'position', change: 'blocker-added', when: [], action: 'toast', stands: 'SdlcBlockerEvent ref and type' }),
  row({ id: 'gate-toast', source: 'position', change: 'gate-entered', when: [], action: 'toast', stands: 'gate wait (control WAIT on a person)' }),
  row({ id: 'gate-wake', source: 'position', change: 'gate-entered', when: ['wakeOnRun', 'notRunWatched'], action: 'wake', wakeForm: 'work-item', stands: 'gate wait' }),
  row({ id: 'answered-toast', source: 'questions', change: 'question-answered', when: [], action: 'toast', stands: 'SdlcQuestion status to RESOLVED' }),
  row({ id: 'answered-wake', source: 'questions', change: 'question-answered', when: ['wakeOnAnswer'], action: 'wake', wakeForm: 'run-if-current', stands: 'SdlcQuestion status' }),
])

function runWatched(item: ChangeItem, ctx: ReactionCtx): boolean {
  return item.runId !== null && (ctx.watchedRuns.has(item.runId) || ctx.announcedTerminals.has(item.runId))
}

/** The closed condition map: each a pure predicate over a change item and ctx. */
export const CONDITIONS: Readonly<Record<ConditionName, (item: ChangeItem, ctx: ReactionCtx) => boolean>> = Object.freeze({
  runWatched,
  notRunWatched: (item: ChangeItem, ctx: ReactionCtx) => !runWatched(item, ctx),
  itemArchived: (item: ChangeItem) => item.archived,
  engineSignOffRef: (item: ChangeItem) => typeof item.ref === 'string' && SIGNOFF_REF.test(item.ref),
  wakeOnRun: (_item: ChangeItem, ctx: ReactionCtx) => ctx.wakeOnRun,
  wakeOnAnswer: (_item: ChangeItem, ctx: ReactionCtx) => ctx.wakeOnAnswer,
})

// ---- reading a line ------------------------------------------------------------------------------------------------

function shaped(value: unknown, shape: RegExp): string | null {
  return typeof value === 'string' && shape.test(value) ? value : null
}

/** A work-item position envelope as the table reads it, every value shape-checked, or null when it is not one. */
export function positionInputOf(envelope: PlatformEventEnvelope): PositionInput | null {
  const d = workItemPositionOf(envelope)
  if (!d) return null
  const run = d.run
  const blockers: BlockerFact[] = []
  const seen = new Set<string>()
  if (run && Array.isArray(run.openBlockers)) {
    for (const b of run.openBlockers as unknown[]) {
      if (blockers.length >= MAX_STORED_REFS) break
      if (!b || typeof b !== 'object') continue
      const ref = shaped((b as { ref?: unknown }).ref, REF_TOKEN)
      if (ref === null || seen.has(ref)) continue
      seen.add(ref)
      blockers.push({ ref, kind: shaped((b as { kind?: unknown }).kind, KIND) })
    }
  }
  const control = run && typeof run.control === 'string' ? shaped(run.control.toUpperCase(), CONTROL) : null
  return {
    source: 'position',
    slug: d.workItem.slug,
    workItemId: d.workItem.id,
    archived: d.archived,
    runId: d.runId,
    terminalWord: run ? terminalWordOf(run.runStatus) : null,
    control,
    reasonCode: run ? shaped(run.reasonCode, REASON) : null,
    nodeId: run && run.node && typeof run.node === 'object' ? shaped(run.node.nodeId, NODE_ID) : null,
    openBlockers: blockers,
  }
}

/**
 * The gate a line waits at, or null: control WAIT with a gate reason, or an open sign-off ref. A human approval is
 * keyed `runId|nodeId`. A phase sign-off is keyed `runId|sign-off#<phase>`: it shows first as a
 * phase_signoff_required WAIT at the phase node (`…phases#<n>`) and, once a driver's fetch raised its `SO-<n>-r…`
 * blocker, as a blocker_open WAIT with no node, and both lines are the same gate (one toast, one wake).
 */
function gateOf(cur: PositionInput): { key: string; word: GateWord } | null {
  if (cur.runId === null || cur.control !== 'WAIT') return null
  const byReason = cur.reasonCode !== null && Object.hasOwn(GATE_REASONS, cur.reasonCode) ? GATE_REASONS[cur.reasonCode] : undefined
  const word: GateWord | undefined = byReason ?? (cur.openBlockers.some((b) => SIGNOFF_REF.test(b.ref)) ? 'sign-off' : undefined)
  if (!word) return null
  const phase = word === 'sign-off' ? signOffPhaseOf(cur) : null
  return { key: phase !== null ? `${cur.runId}|sign-off#${phase}` : `${cur.runId}|${cur.nodeId ?? ''}`, word }
}

/** The phase a sign-off waits on: from its open `SO-<n>-r…` ref, else from the node id's `#<n>` suffix; null if neither. */
function signOffPhaseOf(cur: PositionInput): string | null {
  for (const b of cur.openBlockers) {
    const m = SIGNOFF_PHASE.exec(b.ref)
    if (m) return m[1]
  }
  return (cur.nodeId !== null ? NODE_PHASE.exec(cur.nodeId)?.[1] : undefined) ?? null
}

/** The state a line leaves behind. */
export function stateOf(cur: PositionInput): ReactionState {
  return {
    runId: cur.runId,
    terminal: cur.terminalWord !== null,
    blockerRefs: cur.openBlockers.map((b) => b.ref),
    gateKey: gateOf(cur)?.key ?? null,
  }
}

/**
 * The changes between the previous state and a line. A null state, or a different current run (a switch or a
 * supersede), is a baseline: no change. A live run that disappears without the run first going terminal is
 * `run-cleared` (a work-item cancel clears CurrentRunId in a second save, DEC-5); the same run going terminal is
 * `run-terminal`; each new open ref is `blocker-added`; a new gate key is `gate-entered`.
 */
export function deriveChanges(prev: ReactionState | null, cur: PositionInput): ChangeItem[] {
  if (prev === null) return []
  if (prev.runId !== null && cur.runId !== null && prev.runId !== cur.runId) return []
  const items: ChangeItem[] = []
  const archived = cur.archived
  if (prev.runId !== null && !prev.terminal && cur.runId === null) {
    items.push({ change: 'run-cleared', runId: prev.runId, archived })
  }
  if (prev.runId !== null && prev.runId === cur.runId && !prev.terminal && cur.terminalWord !== null) {
    items.push({ change: 'run-terminal', runId: cur.runId, archived, word: cur.terminalWord })
  }
  const before = new Set(prev.blockerRefs)
  for (const b of cur.openBlockers) {
    if (!before.has(b.ref)) items.push({ change: 'blocker-added', runId: cur.runId, archived, ref: b.ref, kind: b.kind })
  }
  const gate = gateOf(cur)
  if (gate !== null && gate.key !== prev.gateKey) items.push({ change: 'gate-entered', runId: cur.runId, archived, gate: gate.word })
  return items
}

// ---- toast texts ---------------------------------------------------------------------------------------------------

function slugText(slug: string): string {
  return SLUG.test(slug) ? slug : 'the work item'
}

function blockerItemText(item: ChangeItem): string | null {
  if (typeof item.kind !== 'string' || !KIND.test(item.kind)) return null
  return typeof item.ref === 'string' && QUESTION_KEY.test(item.ref) ? `${item.ref} (${item.kind})` : `${item.kind} blocker`
}

/** One toast per change kind, from the slug and the items its toast rows collected; null when nothing passes its shape. */
export const TOAST_TEXT: Readonly<Record<ChangeKind, (slug: string, items: readonly ChangeItem[]) => string | null>> = Object.freeze({
  'run-terminal': (slug: string, items: readonly ChangeItem[]) => {
    const word = items[0]?.word
    if (!word) return null
    const v = STATE_VOCAB[word]
    return `${slugText(slug)}: run ${v.glyph} ${v.word}`
  },
  'run-cleared': (slug: string) => `${slugText(slug)}: run ${STATE_VOCAB.cancelled.glyph} ${STATE_VOCAB.cancelled.word}`,
  'blocker-added': (slug: string, items: readonly ChangeItem[]) => {
    const texts = items.map(blockerItemText).filter((t): t is string => t !== null)
    if (texts.length === 0) return null
    const shown = texts.slice(0, MAX_TOAST_ITEMS)
    const more = texts.length - shown.length
    return `${slugText(slug)}: ${shown.join(', ')}${more > 0 ? `, +${more} more` : ''} raised`
  },
  'gate-entered': (slug: string, items: readonly ChangeItem[]) => {
    const gate = items[0]?.gate
    return gate ? `${slugText(slug)}: waiting on ${gate}` : null
  },
  'question-answered': (slug: string, items: readonly ChangeItem[]) => {
    const refs = items.map((i) => i.ref).filter((r): r is string => typeof r === 'string' && QUESTION_KEY.test(r))
    return refs.length > 0 ? questionToastText(slug, refs) : null
  },
})

// ---- the evaluator -------------------------------------------------------------------------------------------------

/** Two wake requests of one evaluation coalesce into one: the work-item form wins over run-if-current. */
export function mergeWake(a: WakeRequest | null, b: WakeRequest | null): WakeRequest | null {
  if (a === null) return b
  if (b === null) return a
  return a.form === 'work-item' || b.form !== 'work-item' ? a : b
}

/**
 * One input in, the new state, the toasts, at most one wake request and the log. A position line with a null state only
 * records its state (the baseline). For each change item the rows of its source and change are
 * walked in order: a matching `band` or `ignore` row ends the walk, `toast` rows collect the item for its change's
 * toast, `wake` rows coalesce into one request. `rows` defaults to REACTION_ROWS (a test may pass a longer table).
 */
export function evaluateReactions(
  state: ReactionState | null,
  input: ReactionInput,
  ctx: ReactionCtx,
  rows: readonly ReactionRow[] = REACTION_ROWS,
): ReactionResult {
  let next: ReactionState | null = state
  let items: ChangeItem[]
  if (input.source === 'position') {
    next = stateOf(input)
    if (state === null) return { state: next, toasts: [], wake: null, log: [] }
    items = deriveChanges(state, input)
  } else {
    items = input.answered.filter((r) => QUESTION_KEY.test(r)).map((ref) => ({ change: 'question-answered' as const, runId: null, archived: false, ref }))
  }

  const toastItems = new Map<ChangeKind, ChangeItem[]>()
  let wake: WakeRequest | null = null
  const log: ReactionLog[] = []
  for (const item of items) {
    for (const r of rows) {
      if (r.source !== input.source || r.change !== item.change) continue
      if (!r.when.every((c) => Object.hasOwn(CONDITIONS, c) && CONDITIONS[c](item, ctx))) continue
      log.push({ why: r.id, change: item.change })
      if (r.action === 'band' || r.action === 'ignore') break
      if (r.action === 'toast') {
        const list = toastItems.get(item.change) ?? []
        if (!list.includes(item)) list.push(item)
        toastItems.set(item.change, list)
      } else if (r.action === 'wake' && r.wakeForm) {
        wake = mergeWake(wake, { form: r.wakeForm, why: r.id })
      }
    }
  }

  const toasts: string[] = []
  for (const [change, list] of toastItems) {
    const text = TOAST_TEXT[change](input.slug, list)
    if (text !== null) toasts.push(text)
  }
  return { state: next, toasts, wake, log }
}

// ---- one watch's wiring (DEV-283 phase 3) --------------------------------------------------------------------------
//
// register.ts holds, per work-item watch, the reaction state, and per session the run ids a run watch announced as
// finished. These helpers are the decisions it makes about them, so the wiring is tested without a host: which token a
// watch seeds its source with, how a line before the repeated-token skip becomes the baseline, and how one input steps
// the state.

/** What a work-item watch keeps for the table: its state (null until the first line, which is then a baseline). In
 * memory only. */
export interface WatchReactions {
  reactions: ReactionState | null
}

/** The session's settings and run-watch sets the table reads. */
export type ReactionEnv = ReactionCtx

/** The most run ids `announcedTerminals` keeps (the oldest dropped first). */
export const MAX_ANNOUNCED = 32

/**
 * The token a work-item watch seeds its preset, its own child or its long-poll with: none while it has no reaction
 * state, so the CLI writes the current line and a baseline always arrives (DEC-4: the CLI writes a line only when the
 * token moved from `since`); its last token otherwise, so a reconnect writes only what changed.
 */
export function seedSince(w: WatchReactions, lastToken: string | null): string | null {
  return w.reactions === null ? null : lastToken
}

/**
 * The state a watch with no reaction state takes from a line, before the line path's repeated-token skip (a line whose
 * token the watch already holds still records the baseline). A watch that has state, or a line that is not a work-item
 * position, keeps what it has.
 */
export function baselineOf(w: WatchReactions, envelope: PlatformEventEnvelope): ReactionState | null {
  if (w.reactions !== null) return w.reactions
  const input = positionInputOf(envelope)
  return input ? stateOf(input) : null
}

/**
 * One input through the table for one watch: a position line steps the state; answered refs step none (their baseline
 * is the questions reducer's). A resync or a (re)spawn of the watch's source keeps the state and seeds the source with
 * the last token, so the source writes a line only for what changed while it was away, and that line is reported like
 * any live line (AC-14): it is news nobody has seen, never a replay of what the baseline already holds (AC-6).
 */
export function reactionStep(w: WatchReactions, input: ReactionInput, env: ReactionEnv):
  { watch: WatchReactions; result: ReactionResult } {
  const result = evaluateReactions(w.reactions, input, env)
  return { watch: input.source === 'questions' ? w : { reactions: result.state }, result }
}

/** The session's announced run ids after a run watch announced `runId` finished: lower-case, no repeats, at most
 * MAX_ANNOUNCED (the oldest dropped). Written only by finishRun, read only by the runWatched condition. */
export function announceTerminal(announced: readonly string[], runId: string): string[] {
  const id = runId.toLowerCase()
  return [...announced.filter((r) => r !== id), id].slice(-MAX_ANNOUNCED)
}
