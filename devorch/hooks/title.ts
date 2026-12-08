/**
 * DevOrch companion mod: pure session-title logic (DEV-293, design-l0 phase 2, DEC-1..DEC-3, DEC-5).
 *
 * The mod titles an interactive driver session with the work item it drives, as `<KEY> <slug>`, `<slug>` or `<KEY>`,
 * through the `sessionTitle` of a UserPromptSubmit hook result. This module holds every rule: which tool results it
 * learns from, how a key binds to its slug, how the title is composed and sanitised, and when it is applied. It has no
 * dependency on the Claude Code mod API (no host object, no dynamic import, no timer, process or network call), so
 * `node --test` covers every decision; the register adapter only feeds it events and returns its answer.
 *
 * Only identifiers enter the title: a slug that passes isSlug and an issue key that passes KEY_TOKEN. No work item name,
 * blocker or question text is read.
 *
 * Erasable TypeScript only (no enums, no parameter properties) so Node runs it without a build step.
 */

import { AUTO_WATCH_TOOLS, PLUGIN_MCP_PREFIX, isRunId, isSlug } from './supervision.ts'

/** The plugin MCP tool whose leased result names the claimed issue key. */
export const CLAIM_TOOL = PLUGIN_MCP_PREFIX + 'claim_issue'

/** The tools the title learns from: the auto-watch tools (they name the slug) plus claim_issue (it names the key).
 * A separate list, so auto-watch keeps its own and a claim never starts a watch (DEC-2). */
export const TITLE_TARGET_TOOLS: readonly string[] = [...AUTO_WATCH_TOOLS, CLAIM_TOOL]

/** An issue key as a tracker provider writes it, read as an opaque bounded token (DEC-3): Jira and Linear `PROJ-123`,
 * Azure DevOps and Monday numeric ids, ClickUp alphanumeric ids. A GUID is rejected separately (isRunId). */
export const KEY_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._#-]{0,39}$/

/** The strict shape a key typed on the sdlc-drive line must have, so it is told apart from an integration id or prose. */
const TYPED_KEY = /^[A-Z][A-Z0-9]+-\d+$/

/** The longest title the mod sets. */
export const TITLE_MAX = 80

/** Per-session title memory, kept in the register closure (never an atom, a store entry or a transcript record).
 * `key` is pending while `keySlug` is null and bound once the first slug after it arrives. `lastSet` is the last title
 * the mod set or adopted; `personNamed` stops titling for the rest of the session. */
export type TitleState = {
  key: string | null
  keySlug: string | null
  slug: string | null
  lastSet: string | null
  personNamed: boolean
}

export function initialTitleState(): TitleState {
  return { key: null, keySlug: null, slug: null, lastSet: null, personNamed: false }
}

/** The issue key typed as the first argument of `/devorch:sdlc-drive` (or `/sdlc-drive`), or null. The hook's prompt
 * holds the typed slash line, not the expanded skill body (DEC-5). */
export function keyFromPrompt(prompt: unknown): string | null {
  if (typeof prompt !== 'string') return null
  const m = /^\s*\/(?:devorch:)?sdlc-drive\s+(\S+)/.exec(prompt)
  if (!m) return null
  const first = m[1] as string
  return TYPED_KEY.test(first) && !isRunId(first) ? first : null
}

/** The issue key of a leased claim_issue result, or null: the result must parse as JSON with `leased === true` and an
 * `issue_key` that matches KEY_TOKEN and is not a GUID. */
export function keyOfClaimResult(resultText: unknown): string | null {
  if (typeof resultText !== 'string') return null
  let result: unknown
  try {
    result = JSON.parse(resultText)
  } catch {
    return null
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null
  const r = result as Record<string, unknown>
  if (r.leased !== true) return null
  const key = r.issue_key
  return typeof key === 'string' && KEY_TOKEN.test(key) && !isRunId(key) ? key : null
}

/**
 * Learns a key and/or a slug. A new key different from the current one is pending and clears the slug (a new issue is
 * being started). A new slug sets the slug: a pending key binds to it, and a key bound to another slug is dropped.
 * When nothing changes the same state object is returned.
 */
export function learn(state: TitleState, input: { key?: string | null; slug?: string | null }): TitleState {
  let s = state
  const key = input.key ?? null
  const slug = input.slug ?? null
  if (key !== null && key !== s.key) s = { ...s, key, keySlug: null, slug: null }
  if (slug !== null) {
    if (slug !== s.slug) {
      const keepKey = s.key !== null && (s.keySlug === null || s.keySlug === slug)
      s = { ...s, slug, key: keepKey ? s.key : null, keySlug: keepKey ? slug : null }
    } else if (s.key !== null && s.keySlug === null) {
      s = { ...s, keySlug: slug }
    }
  }
  return s
}

// C0 controls and DEL become a space (then collapsed); bidi controls (ALM, LRM, RLM, LRE..RLO, LRI..PDI) are removed.
const CONTROLS = /[\u0000-\u001f\u007f]/g
const BIDI = /[؜‎‏‪-‮⁦-⁩]/g

function clean(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const text = value.replace(BIDI, '').replace(CONTROLS, ' ').replace(/\s+/g, ' ').trim()
  return text.length > 0 ? text : null
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return text.slice(0, Math.max(0, max - 1)) + '…'
}

/** The title for the known parts: `KEY slug`, `slug` or `KEY` (an all-digit key reads `#<n>`), or null with neither.
 * Sanitised and capped at TITLE_MAX; the slug is truncated with a trailing ellipsis while the key stays whole. */
export function composeTitle(parts: { key: string | null; slug: string | null }): string | null {
  let key = clean(parts.key)
  const slug = clean(parts.slug)
  if (key !== null && /^\d+$/.test(key)) key = '#' + key
  if (key !== null) key = truncate(key, TITLE_MAX)
  if (key !== null && slug !== null) {
    const room = TITLE_MAX - key.length - 1
    return room >= 2 ? key + ' ' + truncate(slug, room) : key
  }
  if (slug !== null) return truncate(slug, TITLE_MAX)
  return key
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function containsWord(text: string, word: string): boolean {
  return text.split(/\s+/).includes(word)
}

/**
 * Whether to set the composed title on this prompt, in order (design-l0 phase 2, guard kept by DEC-5):
 * 1. nothing composed: no-op; 2. a person named the session: no-op; 3. another hook already set a title: no-op;
 * 4. the session already has the composed title: no-op, remembered as lastSet;
 * 5. the mod set a title and the session now has a different non-empty one: a person renamed it, stop for the session;
 * 6. nothing set yet (resume or reload) and the session title already names the slug as a whole word: adopt it;
 * 7. otherwise apply. An empty or absent session title (as after /clear) is never a rename: it falls through to apply.
 */
export function decideTitle(
  state: TitleState,
  composed: string | null,
  sessionTitle: unknown,
  existingResultTitle: unknown,
): { title: string | null; state: TitleState } {
  if (composed === null) return { title: null, state }
  if (state.personNamed) return { title: null, state }
  if (nonEmpty(existingResultTitle)) return { title: null, state }
  if (sessionTitle === composed) {
    return { title: null, state: state.lastSet === composed ? state : { ...state, lastSet: composed } }
  }
  if (state.lastSet !== null && nonEmpty(sessionTitle) && sessionTitle !== state.lastSet) {
    return { title: null, state: { ...state, personNamed: true } }
  }
  if (state.lastSet === null && nonEmpty(sessionTitle) && state.slug !== null && containsWord(sessionTitle, state.slug)) {
    return { title: null, state: { ...state, lastSet: sessionTitle } }
  }
  return { title: composed, state: state.lastSet === composed ? state : { ...state, lastSet: composed } }
}
