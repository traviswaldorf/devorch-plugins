/**
 * DEV-295 phase 7: answer a forwarded prompt from the web while the terminal keeps the last word (R1, the pane race the
 * Claude Code 2.1.341 probe selected; decision DEC-8).
 *
 * The race runs inside a prompt hook, only after the host left the prompt undecided (`next(e)` gave no decision), the
 * raise came back with the server-stored answer mode `answer`, and the CLI reports `session-prompt-resolve` (raceGate).
 * It opens the mod's own pane (Allow once / Deny / Answer in the full dialog; for a plan Reject / Answer in the full
 * dialog, never an approve) and races it against one `devorch prompt wait` child, re-spawned while the prompt stays
 * open so the row keeps its waiter:
 *
 * - a pane click wins: the wait child is killed, `prompt resolve` records the click, and the hook returns it; if the web
 *   committed an answer first (resolve exit 3), the more restrictive of the two applies (deny beats allow, TQ-13);
 * - a web answer closes the pane and returns allow, or a deny naming the answerer and note;
 * - "Answer in the full dialog", the person's own close, a pane that cannot be placed, an aborted turn, a native answer
 *   (the caller aborts `signal`), an expired, withdrawn or resolved row, a failed child and any exception return null:
 *   the host's own dialog decides. Nothing here ever produces an automatic allow or a lasting permission rule.
 *
 * Pure apart from the RacePort the caller hands in (register.ts wires it to `$`), so every path is node-tested.
 */

import { SESSION_PROMPT_RESOLVE_FEATURE, type PromptKind, type ResolveDecision } from './prompts.ts'

// ---- when to race (AC-22) ----------------------------------------------------------------------------------------

/** The prompt kinds the web can answer (main loop only); elicitation and notice stay inform. */
export const RACE_KINDS = ['permission', 'question', 'plan'] as const
export type RaceKind = (typeof RACE_KINDS)[number]

export function isRaceKind(kind: PromptKind): kind is RaceKind {
  return (RACE_KINDS as readonly string[]).includes(kind)
}

export interface RaceGateInput {
  /** The CLI's `version --json` features. */
  features: readonly string[]
  /** The org's `sessionPrompts.answerBack` from `devorch controls --json` (null: not known yet). */
  answerBack: boolean | null
  kind: PromptKind
  /** The loop that raised the prompt: null on the main loop. */
  agentId: string | null
  /** A race is already running in this load (one pane at a time). */
  busy: boolean
}

/**
 * Whether the mod asks for answer mode and awaits the raise in the prompt hook: the CLI can resolve, the org has
 * answer-back on, and the prompt is a main-loop permission, question or plan with no other race running. Anything
 * unknown is no: the raise then runs in the background as before and no hook waits.
 */
export function raceGate(i: RaceGateInput): boolean {
  return i.features.includes(SESSION_PROMPT_RESOLVE_FEATURE) && i.answerBack === true && isRaceKind(i.kind)
    && i.agentId === null && !i.busy
}

/** The `org` key `GET /api/controls` publishes AnswerBack under ('true' / 'false'). */
export const ANSWER_BACK_CONTROL = 'sessionPrompts.answerBack'
/** How long a controls read stands before the mod reads it again (the CLI caches about as long). */
export const CONTROLS_REFRESH_MS = 5 * 60_000
/** How soon a controls read that could not tell is tried again (it counts as off meanwhile). */
export const CONTROLS_RETRY_MS = 30_000
/** The controls child's budget (it answers from the CLI's cache when it can). */
export const CONTROLS_TIMEOUT_MS = 15_000
/** A pane click's `prompt resolve` budget: one POST plus the CLI's start; past it the click stands and the resolve is
 * retried in the background. */
export const RACE_RESOLVE_TIMEOUT_MS = 5_000

/** Whether a lower `classic.PreToolUse` hook already decided the call (allow, deny, ask or a rewrite): then the mod
 * does not race it. */
export function decidedPreToolUse(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return false
  const r = result as Record<string, unknown>
  return r.allow !== undefined || r.deny !== undefined || r.ask !== undefined || r.updatedInput !== undefined || r.block !== undefined
}

/** AskUserQuestion's input -> each question's text, in the order payload v1 lists them (the same object filter as
 * prompts.ts questionsOf), so a web answer's index names the same question. */
export function questionTextsOf(input: unknown): string[] {
  const raw = typeof input === 'object' && input !== null ? (input as { questions?: unknown }).questions : null
  if (!Array.isArray(raw)) return []
  return raw.filter((q): q is Record<string, unknown> => typeof q === 'object' && q !== null)
    .map((q) => (typeof q.question === 'string' ? q.question : ''))
}

/** `devorch controls get --json` stdout -> whether the org has answer-back on; null when it cannot be read. Only an
 * explicit 'true' (or true) is on. */
export function answerBackOf(stdout: string | null): boolean | null {
  if (!stdout) return null
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    try {
      const v = JSON.parse(t) as { org?: unknown }
      if (typeof v.org !== 'object' || v.org === null) return false
      const flag = (v.org as Record<string, unknown>)[ANSWER_BACK_CONTROL]
      return flag === true || flag === 'true'
    } catch {
      return null
    }
  }
  return null
}

/** The most the raise may take before the hook gives up on racing: min(raiseTimeoutMs, 3 s) plus the CLI's start. */
export const RACE_RAISE_CAP_MS = 3_000
export const RACE_RAISE_SLACK_MS = 1_500

export function raceRaiseBoundMs(raiseTimeoutMs: number): number {
  const t = Number.isFinite(raiseTimeoutMs) && raiseTimeoutMs > 0 ? raiseTimeoutMs : RACE_RAISE_CAP_MS
  return Math.min(t, RACE_RAISE_CAP_MS) + RACE_RAISE_SLACK_MS
}

// ---- the wait child's answer --------------------------------------------------------------------------------------

/** One `prompt wait` child's length (the server's waiter grace is 300 s; a child that runs out is re-spawned). */
export const WAIT_CHILD_SECONDS = 120
/** `prompt wait` exit codes (PromptCli): answered, closed (withdrawn or resolved), expired, gone, still open. */
export const WAIT_EXIT = { answered: 0, closed: 3, expired: 4, gone: 5, stillOpen: 6 } as const

export type WaitRead =
  | { status: 'answered'; disposition: string | null; result: Record<string, unknown> | null; answeredBy: string | null }
  | { status: 'open' }
  | { status: 'closed' }
  | { status: 'failed' }

/** A wait child's exit code and stdout -> what happened to the row. */
export function readWait(exitCode: number | null, stdout: string | null): WaitRead {
  if (exitCode === WAIT_EXIT.stillOpen) return { status: 'open' }
  if (exitCode === WAIT_EXIT.closed || exitCode === WAIT_EXIT.expired) return { status: 'closed' }
  if (exitCode !== WAIT_EXIT.answered) return { status: 'failed' }
  const v = lastJson(stdout)
  if (v === null || v.status !== 'answered') return { status: 'failed' }
  const result = typeof v.result === 'object' && v.result !== null && !Array.isArray(v.result) ? v.result as Record<string, unknown> : null
  return { status: 'answered', disposition: text(v.disposition), result, answeredBy: text(v.answeredBy) }
}

// ---- the decision a web answer becomes ----------------------------------------------------------------------------

export type RaceDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; message: string }
  /** AskUserQuestion: allow with updatedInput.answers, keyed by question text (TQ-2 / DEC-9). */
  | { kind: 'answer'; answers: Record<string, string> }

/** What the race knows about the prompt it answers. */
export interface RacePrompt {
  kind: RaceKind
  /** AskUserQuestion: each question's text, in order (the keys of updatedInput.answers). */
  questions?: readonly string[]
}

/** The longest note the mod copies into a deny message. */
export const NOTE_MAX = 500

/** A web note as data in a message: control characters dropped, capped, quoted. */
export function quoteNote(note: unknown): string | null {
  if (typeof note !== 'string') return null
  // eslint-disable-next-line no-control-regex
  let t = note.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  if (!t) return null
  if (t.length > NOTE_MAX) t = `${t.slice(0, NOTE_MAX - 3)}...`
  return JSON.stringify(t)
}

function who(answeredBy: string | null): string {
  const t = answeredBy?.replace(/[\u0000-\u001f\u007f]+/g, '').trim()
  return t ? t : 'The user'
}

/**
 * A web answer -> the hook's decision, or null when the web answered something the terminal keeps (a plan approve,
 * BQ-2), or an answer the mod cannot apply exactly (an unknown disposition, a question index it does not have).
 */
export function webDecision(prompt: RacePrompt, read: Extract<WaitRead, { status: 'answered' }>): RaceDecision | null {
  const note = quoteNote(read.result?.note)
  if (prompt.kind === 'permission') {
    if (read.disposition === 'allow') return { kind: 'allow' }
    if (read.disposition === 'deny') {
      return { kind: 'deny', message: `${who(read.answeredBy)} denied from the web${note ? `: ${note}` : '.'}` }
    }
    return null
  }
  if (prompt.kind === 'plan') {
    if (read.disposition === 'reject') {
      return { kind: 'deny', message: `${who(read.answeredBy)} rejected the plan from the web${note ? `: ${note}` : '.'}` }
    }
    return null // approve stays in the terminal (DEC-9): the native dialog decides
  }
  if (read.disposition !== 'answer') return null
  const answers = questionAnswers(prompt.questions ?? [], read.result?.answers)
  return answers === null ? null : { kind: 'answer', answers }
}

/** `result.answers` ([{index, values, other?}], one per question) -> AskUserQuestion's `answers` ({question: "A, B"}),
 * or null when any entry does not fit the prompt's questions. */
export function questionAnswers(questions: readonly string[], raw: unknown): Record<string, string> | null {
  if (!Array.isArray(raw) || questions.length === 0) return null
  const out: Record<string, string> = {}
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) return null
    const a = entry as { index?: unknown; values?: unknown; other?: unknown }
    if (typeof a.index !== 'number' || !Number.isInteger(a.index) || a.index < 0 || a.index >= questions.length) return null
    const parts: string[] = []
    if (Array.isArray(a.values)) for (const v of a.values) if (typeof v === 'string' && v.trim()) parts.push(v.trim())
    if (typeof a.other === 'string' && a.other.trim()) parts.push(a.other.trim())
    if (parts.length === 0) return null
    out[questions[a.index]!] = parts.join(', ')
  }
  return Object.keys(out).length === questions.length ? out : null
}

// ---- a pane click against a web answer that committed first (TQ-13, AC-23) ----------------------------------------

/** `prompt resolve` exit codes the race reads: recorded (or already closed), the web answered first, unreachable. */
export const RESOLVE_EXIT = { ok: 0, webFirst: 3, unavailable: 69 } as const

export interface ResolveRead {
  exitCode: number | null
  /** Exit 3: the web's disposition; exit 0: the decision of record. */
  disposition: string | null
}

/** `prompt resolve --json` stdout -> the disposition (exit 3) or the decision of record (exit 0). */
export function readResolve(exitCode: number | null, stdout: string | null): ResolveRead {
  const v = lastJson(stdout)
  const disposition = v === null ? null : text(exitCode === RESOLVE_EXIT.webFirst ? v.disposition : v.decision)
  return { exitCode, disposition }
}

/** The decision a pane click becomes once resolve answered: the more restrictive of the click and what the platform
 * recorded first (deny beats allow); `mismatch` when they differ (logged). */
export function afterClick(click: ResolveDecision, read: ResolveRead): { decision: ResolveDecision; mismatch: boolean; retry: boolean } {
  const retry = read.exitCode === null || read.exitCode === RESOLVE_EXIT.unavailable
  const recorded = read.exitCode === RESOLVE_EXIT.webFirst || read.exitCode === RESOLVE_EXIT.ok ? read.disposition : null
  const decision: ResolveDecision = click === 'deny' || recorded === 'deny' || (read.exitCode === RESOLVE_EXIT.webFirst && recorded !== 'allow')
    ? 'deny' : 'allow'
  return { decision, mismatch: recorded !== null && recorded !== click, retry }
}

// ---- the pane -----------------------------------------------------------------------------------------------------

/** The mod's one prompt pane (one race at a time). */
export const PANE_ID = 'devorch-prompt'
/** How long after opening the pane the mod checks it was drawn; one still undrawn (an unasked pane on a narrow
 * terminal) is closed and the prompt handed back to the terminal. */
export const PANE_PLACE_CHECK_MS = 1_000
export type PaneValue = 'allow' | 'deny' | 'dialog'

export interface PaneView {
  title: string
  lines: string[]
  buttons: { value: PaneValue; label: string }[]
}

/**
 * What the pane shows: a permission offers Allow once, Deny and the full dialog (stacked, so a narrow terminal never
 * cuts the third off); a plan offers Reject and the full dialog only, never an approve (DEV-295 F4: an allow approves
 * and switches the session's mode, which only the host's own plan dialog may choose); a question only hands back to
 * the terminal's own dialog. The tool name only: the prompt's text stays in the host's dialog.
 */
export function paneView(kind: RaceKind, tool: string | null): PaneView {
  const what = kind === 'permission' ? `${tool ?? 'A tool'} wants permission` : kind === 'question' ? 'Claude asks a question' : 'Claude has a plan for approval'
  const lines = [what, 'Also on the DevOrch Questions screen: the first answer wins.']
  const title = 'DevOrch: answer here or on the web'
  const dialog = { value: 'dialog' as const, label: 'Answer in the full dialog' }
  if (kind === 'permission') {
    return { title, lines, buttons: [{ value: 'allow', label: 'Allow once' }, { value: 'deny', label: 'Deny' }, dialog] }
  }
  if (kind === 'plan') return { title, lines, buttons: [{ value: 'deny', label: 'Reject' }, dialog] }
  return { title, lines, buttons: [{ value: 'dialog', label: 'Answer in the terminal' }] }
}

/**
 * A pane press -> the decision it stands for, or null when it hands the prompt back to the host's dialog: a permission
 * takes Allow once or Deny; a plan takes Reject (deny) only, so no press can approve a plan (F4); a question takes none.
 */
export function paneDecisionOf(kind: RaceKind, value: string | null): ResolveDecision | null {
  if (kind === 'permission') return value === 'allow' || value === 'deny' ? value : null
  if (kind === 'plan') return value === 'deny' ? 'deny' : null
  return null
}

/** The deny a pane press returns to the host. */
export function paneDenyMessage(kind: RaceKind): string {
  return kind === 'plan' ? 'The user rejected the plan in the terminal.' : 'The user denied this in the terminal.'
}

/** The rows the pane asks for: its lines and one row per button. */
export function paneRows(view: PaneView): number {
  return view.lines.length + view.buttons.length
}

// ---- the race -----------------------------------------------------------------------------------------------------

export interface WaitHandle {
  /** Settles with the child's exit code (null when it could not run or was killed) and its stdout. */
  done: Promise<{ exitCode: number | null; stdout: string | null }>
  kill: () => void
}

/** What the race needs from the host; register.ts wires it to `$` and the CLI. None of it may throw into the race
 * (a throw is caught and read as "no decision"). */
export interface RacePort {
  /** Open the pane and wait for its close: the value it closed with (`allow`, `deny`, `dialog`, or the race's own
   * close; the person's own close, which carries no value, reads as `dialog`), or null (an unload, a pane that could
   * not be placed or opened). */
  openPane: (view: PaneView) => Promise<string | null>
  /** Close the pane with `value` (a no-op when it is not open). */
  closePane: (value: string) => Promise<void>
  /** Start one `prompt wait <taskId> --seconds <seconds> --json` child. */
  startWait: (seconds: number) => WaitHandle
  /** `prompt resolve <taskId> --decision <d> --json`, awaited with a short budget. */
  resolve: (decision: ResolveDecision) => Promise<ResolveRead>
  /** The same resolve again in the background, bounded (the platform was unreachable). */
  resolveLater: (decision: ResolveDecision) => void
  /** Withdraw the row (best effort, in the background). */
  withdraw: (reason: 'full_dialog' | 'no_pane') => void
  /** Ids, enums and exit codes only: never prompt text. */
  log: (event: string, why?: string) => void
}

/** Why a race ended, for the caller's bookkeeping and the log. */
export type RaceEnd = 'web' | 'pane' | 'dialog' | 'aborted' | 'closed' | 'failed' | 'error'

export interface RaceResult {
  decision: RaceDecision | null
  end: RaceEnd
}

/**
 * Race the pane against the web for one answer-mode prompt. Resolves once: with the decision to return from the hook,
 * or null (the host's dialog decides). Never rejects.
 */
export async function race(prompt: RacePrompt, port: RacePort, signal: AbortSignal, tool: string | null = null): Promise<RaceResult> {
  try {
    return await runRace(prompt, port, signal, tool)
  } catch {
    safe(() => port.log('race-error'))
    return { decision: null, end: 'error' }
  }
}

function runRace(prompt: RacePrompt, port: RacePort, signal: AbortSignal, tool: string | null): Promise<RaceResult> {
  if (signal.aborted) return Promise.resolve({ decision: null, end: 'aborted' })
  return new Promise<RaceResult>((settle) => {
    /** racing: both sides live; deciding: a pane click is being resolved (the web side stands down); done: settled. */
    let state: 'racing' | 'deciding' | 'done' = 'racing'
    let wait: WaitHandle | null = null
    const stopWait = (): void => {
      const w = wait
      wait = null
      if (w) safe(() => w.kill())
    }
    const finish = (decision: RaceDecision | null, end: RaceEnd, closeWith: string | null): void => {
      if (state === 'done') return
      state = 'done'
      stopWait()
      signal.removeEventListener('abort', onAbort)
      if (closeWith !== null) void Promise.resolve().then(() => port.closePane(closeWith)).catch(() => {})
      safe(() => port.log('race-end', end))
      settle({ decision, end })
    }
    const onAbort = (): void => finish(null, 'aborted', 'aborted')
    signal.addEventListener('abort', onAbort, { once: true })

    // The web side: one wait child at a time, re-spawned while the row stays open.
    void (async () => {
      while (state === 'racing') {
        const w = port.startWait(WAIT_CHILD_SECONDS)
        wait = w
        let out: { exitCode: number | null; stdout: string | null }
        try {
          out = await w.done
        } catch {
          out = { exitCode: null, stdout: null }
        }
        if (state !== 'racing') return
        const read = readWait(out.exitCode, out.stdout)
        if (read.status === 'open') continue
        if (read.status === 'answered') {
          const decision = webDecision(prompt, read)
          if (decision === null) safe(() => port.log('race-web-kept', read.disposition ?? 'none'))
          return finish(decision, decision === null ? 'closed' : 'web', 'web')
        }
        return finish(null, read.status === 'closed' ? 'closed' : 'failed', 'gone')
      }
    })().catch(() => finish(null, 'error', 'gone'))

    // The terminal side: the pane.
    void (async () => {
      const value = await port.openPane(paneView(prompt.kind, tool)).catch(() => null)
      if (state !== 'racing') return
      const click = paneDecisionOf(prompt.kind, value)
      if (click !== null) {
        state = 'deciding'
        stopWait()
        let read: ResolveRead
        try {
          read = await port.resolve(click)
        } catch {
          read = { exitCode: null, disposition: null }
        }
        const after = afterClick(click, read)
        if (after.mismatch) safe(() => port.log('race-mismatch', `${click}/${read.disposition ?? 'none'}`))
        if (after.retry) safe(() => port.resolveLater(after.decision))
        // A plan press is Reject only, and afterClick never turns a deny into an allow: a plan is never approved here.
        return finish(after.decision === 'allow' && prompt.kind === 'permission' ? { kind: 'allow' } : { kind: 'deny', message: paneDenyMessage(prompt.kind) }, 'pane', null)
      }
      // "Answer in the full dialog", the person's own close or a pane that could not be placed: hand the prompt back.
      safe(() => port.withdraw(value === 'dialog' ? 'full_dialog' : 'no_pane'))
      return finish(null, 'dialog', value === null ? 'gone' : null)
    })().catch(() => finish(null, 'error', 'gone'))
  })
}

// ---- small helpers -----------------------------------------------------------------------------------------------

function safe(f: () => void): void {
  try {
    f()
  } catch {
    // the race never throws into a hook
  }
}

function text(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function lastJson(stdout: string | null): Record<string, unknown> | null {
  if (!stdout) return null
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    try {
      const v = JSON.parse(t) as unknown
      return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null
    } catch {
      return null
    }
  }
  return null
}
