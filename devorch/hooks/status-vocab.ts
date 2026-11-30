/**
 * DevOrch companion mod: the ONE place the mod names work-item states (DEV-165 AC-4).
 *
 * Copied, not imported, from the frontend step-progress vocabulary (the mod ships as plain TS loaded by the host and
 * cannot depend on the web app):
 *   - words:  app/frontend/src/app/components/step-progress/statusWord.ts (STATUS_WORD, TODO_WORD)
 *   - glyphs: StatusPill.tsx GLYPH (constant names from glyphs.tsx; the To do square is StepProgressBadge's SQUARE)
 *   - tones:  StepProgress.tsx CURRENT_TONE (current = info/blue, refining = warn/amber, blocked = bad/red,
 *             done = good/green, upcoming = muted/grey)
 *
 * `test/status-vocab.json` pins this table (test/status-vocab.test.ts fails on any difference), and the workspace
 * script `scripts/status_vocab_check.py` compares that fixture with the frontend's literals, so a change on either
 * side cannot drift silently. Glyphs are static single-cell characters: the band redraws only on events, so an
 * animated spinner frame would freeze mid-frame.
 *
 * Erasable TypeScript only (no enums, no parameter properties) so Node runs it without a build step.
 */

import type { Rung } from './core.ts'

/** A work item state as the band shows it (the frontend's NodeState plus `todo`, kept for parity). */
export type BandState = 'active' | 'refining' | 'blocked' | 'failed' | 'done' | 'cancelled' | 'pending' | 'todo'

/** A colour intent; the renderer maps it to a colour (info blue, warn amber, bad red, good green, muted grey). */
export type Tone = 'info' | 'warn' | 'bad' | 'good' | 'muted' | 'neutral'

export interface StateVocab {
  /** The frontend glyph constant (glyphs.tsx) this state shows, or null for none. */
  glyphName: string | null
  /** The terminal character standing in for that glyph ('' for none). */
  glyph: string
  tone: Tone
  /** The badge word (statusWord.ts). */
  word: string
}

export const STATE_VOCAB: Readonly<Record<BandState, StateVocab>> = {
  active: { glyphName: 'DOT', glyph: '●', tone: 'info', word: 'In progress' },
  refining: { glyphName: 'ELLIPSIS', glyph: '…', tone: 'warn', word: 'Refining' },
  blocked: { glyphName: 'PAUSE', glyph: '‖', tone: 'bad', word: 'Paused' },
  failed: { glyphName: 'CROSS', glyph: '✕', tone: 'bad', word: 'Failed' },
  done: { glyphName: 'CHECK', glyph: '✓', tone: 'good', word: 'Complete' },
  cancelled: { glyphName: 'DASH', glyph: '–', tone: 'muted', word: 'Cancelled' },
  pending: { glyphName: null, glyph: '', tone: 'muted', word: 'Not started' },
  // Parity only: the UI shows To do for a work item with NO current run, which a watched run never is (DEC-3).
  todo: { glyphName: 'SQUARE', glyph: '□', tone: 'muted', word: 'To do' },
}

/** The glyph the left side shows while this session is idle (not working the step), in the state's tone (AC-5). */
export const IDLE_GLYPH = '◌'

/** States whose glyph never switches to idle: nothing is left to work. */
export const TERMINAL_STATES: ReadonlySet<BandState> = new Set<BandState>(['done', 'failed', 'cancelled'])

/** How each rung of the source ladder is named (replaces core.ts and supervision.ts RUNG_LABELS). */
export const RUNG_LABEL: Readonly<Record<Rung, string>> = { 1: 'live', 2: 'reconnecting', 3: 'polling', 4: 'offline' }

/** The mark beside a degraded rung on the right side ('' for none). */
export const RUNG_GLYPH: Readonly<Record<Rung, string>> = { 1: '', 2: '⟳', 3: '⟳', 4: '' }

/** The tone of a degraded rung. */
export const RUNG_TONE: Readonly<Record<Rung, Tone>> = { 1: 'muted', 2: 'warn', 3: 'warn', 4: 'bad' }

/** Worst first: the multi-run summary shows the first of these any watched run is in (AC-10). */
export const SEVERITY: readonly BandState[] = ['failed', 'blocked', 'refining', 'active', 'pending', 'todo', 'done', 'cancelled']

/** States that are being worked (the step timer shows only for these). */
export const WORKING_STATES: ReadonlySet<BandState> = new Set<BandState>(['active', 'refining', 'blocked'])
