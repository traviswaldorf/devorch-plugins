import type { Composed, Segment } from './status-compose.ts'
import type { Tone } from './status-vocab.ts'

/**
 * The surface decision for the companion's status (DEV-165 phase 3, design-L0 "bandmod", AC-2, AC-7): pure, so node
 * can test it; `band.tsx` only draws what this module lays out, and `register.ts` only writes what it returns.
 *
 * - The band row is drawn above the prompt by the `AbovePrompt` hook in `band.tsx`, from the atom `{plugin: 'devorch',
 *   key: 'band'}`: left runs (truncated at the end), right runs pushed to the right edge by `Box space-between`, and a
 *   dim debug row when that toggle is on.
 * - `$.ui.status` carries the plain projection only on a positively detected VS Code surface, where no band draws;
 *   everywhere else it is cleared (`undefined`), which removes the host's `devorch:` label and its warning icon.
 */

/** The atom the band reads and `redraw` writes (both entry modules build the same frozen ref). */
export const BAND_REF = { plugin: 'devorch', key: 'band' } as const

/** One run of text in the band: a segment in its tone, or a separator (`tone: null`, drawn plain). */
export interface BandRun {
  text: string
  tone: Tone | null
}

/** What the band draws: no ids, no blocker text, no product label (the composer guarantees the content). */
export interface BandRow {
  left: BandRun[]
  right: BandRun[]
  debug: BandRun[] | null
}

/** Text props per tone: the host's theme keys (blue suggestion, amber warning, red error, green success, dim). */
export const TONE_TEXT: Readonly<Record<Tone, { color?: string; dimColor?: boolean }>> = {
  info: { color: 'suggestion' },
  warn: { color: 'warning' },
  bad: { color: 'error' },
  good: { color: 'success' },
  muted: { dimColor: true },
  neutral: {},
}

/** Interleaves separators between segments; a one-character lead glyph takes a single space, as `plainText` does. */
function spaced(segments: readonly Segment[], sep: string, glyphLead: boolean): BandRun[] {
  const out: BandRun[] = []
  segments.forEach((s, i) => {
    if (i > 0) out.push({ text: i === 1 && glyphLead ? ' ' : sep, tone: null })
    out.push({ text: s.text, tone: s.tone })
  })
  return out
}

/** The band layout of a composition: the same words and order as `composed.plain`, split left / right / debug. */
export function bandRow(c: Composed): BandRow | null {
  if (c.left.length === 0 && c.right.length === 0) return null
  const first = c.left[0]
  const glyphLead = first !== undefined && [...first.text].length === 1 && c.left.length > 1
  return {
    left: spaced(c.left, '  ', glyphLead),
    right: spaced(c.right, ' · ', false),
    debug: c.debug && c.debug.length > 0 ? spaced(c.debug, ' · ', false) : null,
  }
}

/** What `$.ui.status` gets: the plain text on VS Code (no band there), else `undefined` to clear the host label. */
export function statusLineText(c: Composed, vscode: boolean): string | undefined {
  return vscode ? c.plain : undefined
}

/** Positive VS Code detection, as devorch-workspace-status does: the start surface, the roster, or an attach. */
export function isVsCodeSurface(startSurface: string | null | undefined, surfaces: readonly string[]): boolean {
  return startSurface === 'vscode' || surfaces.includes('vscode')
}

/** The text of a run list, for tests and diagnostics. */
export function runsText(runs: readonly BandRun[]): string {
  return runs.map((r) => r.text).join('')
}
