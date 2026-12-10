/**
 * DevOrch companion mod: forwarded session prompts (DEV-282 phase 7, design-L0 section 1).
 *
 * The anti-corruption layer between the host's prompt shapes and the platform: host events (`classic.PermissionRequest`,
 * `classic.PreToolUse` for AskUserQuestion and ExitPlanMode, `classic.Notification`, `classic.Elicitation`) become
 * payload v1 here, and nothing host-shaped leaves this file. It also keys each prompt (PromptKey), dedupes notices,
 * decides the gate and keeps the per-prompt state that tells `register.ts` when to raise and when to withdraw.
 *
 * Forward-only by default (DEC-6, DEC-9): a prompt is raised with `answer_mode: 'inform'`, the hook returns the host's
 * own result without waiting on any devorch child, and the platform accepts only `dismiss` for it. DEV-295 phase 7:
 * only when race.ts's raceGate passes (AnswerBack on, the CLI can resolve, a main-loop permission, question or plan)
 * does the mod ask for `answer`, await the raise and race the web (the server still decides the stored mode).
 *
 * Text-free invariant (R8, AC-35): prompt text (tool input, question, option, plan, message) is only ever placed in
 * the raise request, which `register.ts` writes to the raise child's stdin. Nothing here builds argv, toasts, status
 * text or log lines from it.
 *
 * Pure like `core.ts` and `supervision.ts`: no host API, no Node built-ins (the host compiles this module too), so
 * `node --test` covers every decision. Erasable TypeScript only.
 */

// ---- vocabulary ----------------------------------------------------------------------------------------------

/** The `version --json` feature that says the CLI has `prompt raise`, `prompt wait` and `prompt withdraw`. */
export const SESSION_PROMPT_FEATURE = 'session-prompt'

/** The `version --json` feature that says the CLI has `prompt resolve`, `prompt wait` exiting Closed on `resolved`,
 * and `prompt raise --json` printing the stored answer mode (DEV-295 phase 5). */
export const SESSION_PROMPT_RESOLVE_FEATURE = 'session-prompt-resolve'

/** What the terminal decided on a forwarded prompt: the `--decision` of `prompt resolve`. */
export const RESOLVE_DECISIONS = ['allow', 'deny'] as const
export type ResolveDecision = (typeof RESOLVE_DECISIONS)[number]

/** The answer mode the server stored for a raised prompt: only `answer` lets the raiser answer it from the web. */
export type AnswerMode = 'answer' | 'inform'

/** Payload v1's kinds (SessionPromptPayloadV1.PromptKind). */
export const PROMPT_KINDS = ['permission', 'question', 'plan', 'elicitation', 'notice'] as const
export type PromptKind = (typeof PROMPT_KINDS)[number]

/** `prompts.kinds` when the view has no such key (the CLI default): every kind, permission included. */
export const DEFAULT_PROMPT_KINDS: readonly PromptKind[] = ['permission', 'question', 'plan', 'elicitation', 'notice']

/** `prompts.raiseTimeoutMs`: the CLI's own budget for the POST (default and range as the CLI declares them). */
export const RAISE_TIMEOUT_DEFAULT_MS = 3_000
export const RAISE_TIMEOUT_RANGE = [250, 30_000] as const
/** What the mod adds on top of the raise budget for the CLI's own start (a cold start measured up to ~1.2 s warm,
 * more on a cold disk); past it the mod stops waiting for the child's stdout (the prompt itself never waits). */
export const RAISE_PROCESS_SLACK_MS = 15_000
/** The withdraw child's budget (one POST, no long-poll). */
export const WITHDRAW_TIMEOUT_MS = 20_000
/** The resolve child's budget (one POST, no long-poll), and the delays before the second, third and fourth attempt
 * of a resolve the platform did not take: bounded, and stopped at session end. */
export const RESOLVE_TIMEOUT_MS = 20_000
export const RESOLVE_RETRY_DELAYS_MS = [2_000, 10_000, 30_000] as const
/** How long after the session stops waiting on a permission prompt a missing `tool.run` means the person said no
 * (DEC-11 settle detection: an allowed call reaches `tool.run` at once). */
export const PERMISSION_SETTLE_MS = 1_500

/** The CLI's exit code when the platform is unreachable or did not answer within `prompts.raiseTimeoutMs`. */
export const EXIT_UNAVAILABLE = 69

/**
 * Whether a failed raise may still have been stored: the CLI gave up waiting (exit 69) or the child never reported
 * (null: it timed out or could not run). The server may have completed the POST after the client gave up, so the
 * mod retries the raise once: it is idempotent on the session and key, and answers with the stored task id. Any other
 * exit (66 not found, a refusal, ...) means the platform has nothing.
 */
export function raiseMayHaveLanded(exitCode: number | null): boolean {
  return exitCode === null || exitCode === EXIT_UNAVAILABLE
}

/**
 * Whether a resolve should be sent again: the CLI could not reach the platform (exit 69) or the child never reported
 * (null). Exit 0 (resolved, or already closed), 3 (the web answered first), 64 (usage), 66 (not found), 77 (401/403)
 * and any other code are final: the platform has recorded an outcome, or never will for this call.
 */
export function resolveShouldRetry(exitCode: number | null): boolean {
  return exitCode === null || exitCode === EXIT_UNAVAILABLE
}

/** Why a forwarded prompt was withdrawn: the `--reason` the mod passes (at most 100 characters at the CLI). */
export const WITHDRAW_REASONS = [
  'answered_locally', 'turn_complete', 'aborted', 'stop', 'session_end', 'reload',
  // DEV-295 phase 7: the person chose the terminal's full dialog; the race's pane could not be placed; an answer-mode
  // row whose raise came back after the hook stopped waiting for it (nothing waits on it, so it is not left open).
  'full_dialog', 'no_pane', 'no_race',
] as const
export type WithdrawReason = (typeof WITHDRAW_REASONS)[number]

/** Tools whose prompt is the tool's own dialog, forwarded from `classic.PreToolUse` with their own kind. */
export const QUESTION_TOOL = 'AskUserQuestion'
export const PLAN_TOOL = 'ExitPlanMode'
export const PRE_TOOL_USE_TOOLS = [QUESTION_TOOL, PLAN_TOOL] as const

/** `classic.Notification` types that mean the session waits on a person; anything else (auth_success, ...) is not a
 * prompt and is never forwarded. */
export const WAITING_NOTIFICATIONS = ['permission_prompt', 'idle_prompt', 'elicitation_dialog'] as const

// ---- settings and the gate -----------------------------------------------------------------------------------

export interface PromptSettings {
  /** `prompts.forward`: on by default (the CLI's default); the mod forwards nothing while it is off. */
  forward: boolean
  /** `prompts.kinds`: which kinds forward when `forward` is on. */
  kinds: readonly PromptKind[]
  /** `prompts.raiseTimeoutMs`. */
  raiseTimeoutMs: number
}

export const DEFAULT_PROMPT_SETTINGS: PromptSettings = { forward: true, kinds: DEFAULT_PROMPT_KINDS, raiseTimeoutMs: RAISE_TIMEOUT_DEFAULT_MS }

/** Before the CLI view resolves nothing is known, so forwarding stays off (fail-closed, as promptSettingsFrom). */
export const UNRESOLVED_PROMPT_SETTINGS: PromptSettings = { ...DEFAULT_PROMPT_SETTINGS, forward: false }

/** The `config get` view keys behind PromptSettings. */
export const PROMPT_VIEW_KEYS = { forward: 'prompts.forward', kinds: 'prompts.kinds', raiseTimeoutMs: 'prompts.raiseTimeoutMs' } as const

/** PromptSettings from the view's raw values (`values[key]?.value`), validated defensively and fail-closed: the
 * CLI reports the default (on) itself, so an older CLI without the keys, or a non-boolean `prompts.forward`, leaves
 * forwarding off; a missing or malformed kinds list or timeout takes the default. */
export function promptSettingsFrom(get: (key: string) => unknown): PromptSettings {
  const kindsRaw = get(PROMPT_VIEW_KEYS.kinds)
  const kinds = Array.isArray(kindsRaw)
    ? PROMPT_KINDS.filter((k) => kindsRaw.includes(k))
    : DEFAULT_PROMPT_KINDS
  const t = Number(get(PROMPT_VIEW_KEYS.raiseTimeoutMs))
  const raiseTimeoutMs = Number.isFinite(t) ? Math.min(RAISE_TIMEOUT_RANGE[1], Math.max(RAISE_TIMEOUT_RANGE[0], Math.trunc(t))) : RAISE_TIMEOUT_DEFAULT_MS
  return { forward: get(PROMPT_VIEW_KEYS.forward) === true, kinds, raiseTimeoutMs }
}

export interface GateInput {
  /** The session watches at least one run or work item (the prompt has somewhere to go). */
  attached: boolean
  /** The CLI's `version --json` features (empty when the handshake failed). */
  features: readonly string[]
  settings: PromptSettings
  kind: PromptKind
  /** The Claude session id is known (from a classic event or the transcript path). */
  sessionKnown: boolean
}

export type GateDecision = { forward: true } | { forward: false; why: 'off' | 'kind' | 'cli' | 'unattached' | 'no-session' }

/** Forward only when every condition holds (design-L0 section 1, AC-7, G-37); otherwise the hook only returns the
 * host's own result and spawns nothing. */
export function promptGate(i: GateInput): GateDecision {
  if (!i.settings.forward) return { forward: false, why: 'off' }
  if (!i.settings.kinds.includes(i.kind)) return { forward: false, why: 'kind' }
  if (!i.features.includes(SESSION_PROMPT_FEATURE)) return { forward: false, why: 'cli' }
  if (!i.attached) return { forward: false, why: 'unattached' }
  if (!i.sessionKnown) return { forward: false, why: 'no-session' }
  return { forward: true }
}

/** One watch, as far as the target choice reads it. */
export interface WatchRef {
  kind: 'run' | 'workItem'
  /** The run id of a run watch; the slug or id of a work-item watch. */
  key: string
  /** A work-item watch's current run (when a line named it); a run watch's own run. */
  currentRunId: string | null
  baseUrl: string
  addedAt: number
}

export interface PromptTarget {
  workItem: string | null
  runId: string | null
  baseUrl: string
}

/**
 * Where a prompt goes: the most recently added watch. A work-item watch names the work item and, when known, its
 * current run (the server checks the run belongs to it); a run watch names only its run (the server resolves the work
 * item). Null when nothing is watched.
 */
export function promptTarget(watches: readonly WatchRef[]): PromptTarget | null {
  let best: WatchRef | null = null
  for (const w of watches) if (best === null || w.addedAt > best.addedAt) best = w
  if (best === null) return null
  return best.kind === 'workItem'
    ? { workItem: best.key, runId: best.currentRunId, baseUrl: best.baseUrl }
    : { workItem: null, runId: best.key, baseUrl: best.baseUrl }
}

// ---- the Claude session id -----------------------------------------------------------------------------------

const SESSION_ID = /^[A-Za-z0-9._:-]{1,100}$/

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID.test(value)
}

/** A classic event's `session_id` (or `session.end`'s `sessionId`), when it has a usable one. */
export function sessionIdOf(event: unknown): string | null {
  if (typeof event !== 'object' || event === null) return null
  const e = event as { session_id?: unknown; sessionId?: unknown }
  if (isSessionId(e.session_id)) return e.session_id
  if (isSessionId(e.sessionId)) return e.sessionId
  return null
}

/** The fallback session id (Risk 1): the transcript file's base name without `.jsonl`, which is the session id. */
export function sessionIdFromTranscript(path: string | null): string | null {
  if (!path) return null
  const base = path.split(/[\\/]/).pop() ?? ''
  const id = base.toLowerCase().endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : ''
  return isSessionId(id) ? id : null
}

// ---- host shapes -> prompts ----------------------------------------------------------------------------------

/** One detected host prompt, before keying: what the raise needs plus the correlation fields withdraw matches on. */
export interface DetectedPrompt {
  kind: PromptKind
  toolName: string | null
  /** The raw tool input (permission only): the CLI turns it into the redacted input preview. */
  toolInput: unknown
  /** Payload v1 without the tool input (the CLI fills `input_preview` from `toolInput`). */
  payload: PayloadV1
  /** The canonical hash of the tool input (permission), or of the event's prompt fields (notice, elicitation).
   * Computed on first read and kept (withLazyHash): the gate runs first, so a prompt that is not forwarded never
   * canonicalises or hashes its input (a multi-megabyte tool input costs nothing with forwarding off). */
  readonly inputHash: string
  /** The loop the prompt came from (a subagent's id); null on the main loop. */
  agentId: string | null
  /** AskUserQuestion and ExitPlanMode: the call's id, shared with its `tool.run`. */
  toolUseId: string | null
  /** A `classic.Notification`'s type, for the dedupe. */
  notificationType: string | null
}

/** Payload v1 as the mod builds it (snake_case wire names, SessionPromptPayloadV1). Caps and redaction are the CLI's. */
export interface PayloadV1 {
  version: 1
  kind: PromptKind
  /** What the mod asks for: `inform`, or `answer` for a prompt it will race (raiseRequest). The server decides. */
  answer_mode: AnswerMode
  tool_name?: string
  mcp_server?: string
  questions?: { header: string; question: string; multi_select: boolean; allow_other: boolean; options: { value: string; label: string; description?: string; preview?: string }[] }[]
  plan_text?: string
  message?: string
  /** The loop that raised the prompt: empty for the session's main loop, the agent id for a subagent. Set at raise
   * (raiseRequest), never at detection. */
  agent_id?: string
  /** Whether an organization-managed rule asks about this prompt: false only when the mod knows none does (managedRuleOf);
   * unknown is true. Set at raise (raiseRequest). */
  managed_rule?: boolean
}

/** Keys of a `tool.call` / `tool.run` envelope that are not the tool's input (the host reserves them). */
const ENVELOPE_KEYS = new Set(['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent'])

/** A `tool.call` / `tool.run` / module `classic.PreToolUse` envelope's tool input: the envelope minus reserved keys. */
export function envelopeInput(envelope: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (typeof envelope !== 'object' || envelope === null) return out
  for (const [k, v] of Object.entries(envelope)) if (!ENVELOPE_KEYS.has(k)) out[k] = v
  return out
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}

function agentOf(e: { agent_id?: unknown; agentId?: unknown }): string | null {
  return str(e.agent_id) ?? str(e.agentId)
}

/** `prompt` with an `inputHash` computed from `source` on first read, then kept. Never spread a DetectedPrompt before
 * the gate: a spread reads the hash. */
function withLazyHash(prompt: Omit<DetectedPrompt, 'inputHash'>, source: () => unknown): DetectedPrompt {
  let hash: string | null = null
  return Object.defineProperty(prompt, 'inputHash', {
    enumerable: true,
    get: () => (hash ??= hashOf(canonicalJson(source()))),
  }) as DetectedPrompt
}

/**
 * `classic.PermissionRequest` -> a permission prompt, or null when it is not one this mod forwards as a permission:
 * AskUserQuestion and ExitPlanMode are forwarded from `classic.PreToolUse` as a question or plan (one row per prompt).
 */
export function fromPermissionRequest(event: unknown): DetectedPrompt | null {
  if (typeof event !== 'object' || event === null) return null
  const e = event as { tool_name?: unknown; tool_input?: unknown; mcp_server?: unknown; agent_id?: unknown }
  const toolName = str(e.tool_name)
  if (toolName === null || (PRE_TOOL_USE_TOOLS as readonly string[]).includes(toolName)) return null
  const mcp = mcpServerOf(e.mcp_server, toolName)
  const payload: PayloadV1 = { version: 1, kind: 'permission', answer_mode: 'inform', tool_name: toolName, ...(mcp ? { mcp_server: mcp } : {}) }
  return withLazyHash({
    kind: 'permission', toolName, toolInput: e.tool_input ?? null, payload,
    agentId: agentOf(e), toolUseId: null, notificationType: null,
  }, () => e.tool_input ?? null)
}

/** The MCP server's name: the event's provenance when it names one, else the `mcp__<server>__<tool>` prefix. */
function mcpServerOf(provenance: unknown, toolName: string): string | null {
  if (typeof provenance === 'object' && provenance !== null) {
    const p = provenance as { name?: unknown; server?: unknown; serverName?: unknown }
    const n = str(p.name) ?? str(p.server) ?? str(p.serverName)
    if (n) return n
  }
  if (typeof provenance === 'string' && provenance.length > 0) return provenance
  const m = /^mcp__([^_].*?)__/.exec(toolName)
  return m ? m[1]! : null
}

/**
 * `classic.PreToolUse` (a hooks module gets the tool.call envelope `{tool, tool_use_id, ...input}`, no session_id)
 * for AskUserQuestion -> a question prompt and for ExitPlanMode -> a plan prompt; null for any other tool.
 */
export function fromPreToolUse(envelope: unknown): DetectedPrompt | null {
  if (typeof envelope !== 'object' || envelope === null) return null
  const e = envelope as { tool?: unknown; tool_use_id?: unknown; agentId?: unknown }
  const tool = str(e.tool)
  const input = envelopeInput(envelope)
  const base = { toolName: tool, toolInput: null, agentId: agentOf(e), toolUseId: str(e.tool_use_id), notificationType: null }
  if (tool === QUESTION_TOOL) {
    const payload: PayloadV1 = { version: 1, kind: 'question', answer_mode: 'inform', tool_name: tool, questions: questionsOf(input.questions) }
    return withLazyHash({ kind: 'question', payload, ...base }, () => input)
  }
  if (tool === PLAN_TOOL) {
    const plan = str((input as { plan?: unknown }).plan)
    const payload: PayloadV1 = { version: 1, kind: 'plan', answer_mode: 'inform', tool_name: tool, ...(plan ? { plan_text: plan } : {}) }
    return withLazyHash({ kind: 'plan', payload, ...base }, () => input)
  }
  return null
}

/** AskUserQuestion's `questions` -> payload v1 questions. An option's value is its label (the answer the tool takes);
 * AskUserQuestion always offers a free-text "Other", so allow_other is true. */
function questionsOf(raw: unknown): NonNullable<PayloadV1['questions']> {
  if (!Array.isArray(raw)) return []
  return raw.filter((q): q is Record<string, unknown> => typeof q === 'object' && q !== null).map((q) => ({
    header: typeof q.header === 'string' ? q.header : '',
    question: typeof q.question === 'string' ? q.question : '',
    multi_select: q.multiSelect === true || q.multi_select === true,
    allow_other: true,
    options: (Array.isArray(q.options) ? q.options : [])
      .filter((o): o is Record<string, unknown> => typeof o === 'object' && o !== null)
      .map((o) => {
        const label = typeof o.label === 'string' ? o.label : ''
        const description = str(o.description)
        const preview = str(o.preview) ?? str(o.markdown)
        return { value: label, label, ...(description ? { description } : {}), ...(preview ? { preview } : {}) }
      }),
  }))
}

/** `classic.Notification` -> a notice for a waiting notification type, else null. */
export function fromNotification(event: unknown): DetectedPrompt | null {
  if (typeof event !== 'object' || event === null) return null
  const e = event as { notification_type?: unknown; title?: unknown; message?: unknown; agent_id?: unknown }
  const type = str(e.notification_type)
  if (type === null || !(WAITING_NOTIFICATIONS as readonly string[]).includes(type)) return null
  const title = str(e.title)
  const body = str(e.message)
  const message = [title, body].filter((s): s is string => s !== null).join('\n\n')
  const payload: PayloadV1 = { version: 1, kind: 'notice', answer_mode: 'inform', ...(message ? { message } : {}) }
  return withLazyHash({
    kind: 'notice', toolName: null, toolInput: null, payload, agentId: agentOf(e), toolUseId: null, notificationType: type,
  }, () => ({ type, title, body }))
}

/** `classic.Elicitation` -> an elicitation prompt: the server, its message and a summary of the requested fields. */
export function fromElicitation(event: unknown): DetectedPrompt | null {
  if (typeof event !== 'object' || event === null) return null
  const e = event as { mcp_server_name?: unknown; message?: unknown; requested_schema?: unknown; mode?: unknown; url?: unknown; agent_id?: unknown }
  const server = str(e.mcp_server_name)
  const fields = fieldSummary(e.requested_schema)
  const url = e.mode === 'url' ? str(e.url) : null
  const message = [str(e.message), url ? `Link: ${url}` : null, fields ? `Fields: ${fields}` : null].filter((s): s is string => s !== null).join('\n\n')
  const payload: PayloadV1 = { version: 1, kind: 'elicitation', answer_mode: 'inform', ...(server ? { mcp_server: server } : {}), ...(message ? { message } : {}) }
  return withLazyHash({
    kind: 'elicitation', toolName: null, toolInput: null, payload, agentId: agentOf(e), toolUseId: null, notificationType: null,
  }, () => ({ server, message: e.message ?? null, schema: e.requested_schema ?? null }))
}

/** `name (type), ...` for a JSON-schema object's properties; null when there are none. */
function fieldSummary(schema: unknown): string | null {
  if (typeof schema !== 'object' || schema === null) return null
  const props = (schema as { properties?: unknown }).properties
  if (typeof props !== 'object' || props === null) return null
  const parts = Object.entries(props as Record<string, unknown>).map(([name, p]) => {
    const type = typeof p === 'object' && p !== null ? str((p as { type?: unknown }).type) : null
    return type ? `${name} (${type})` : name
  })
  return parts.length ? parts.join(', ') : null
}

// ---- the raise request ---------------------------------------------------------------------------------------

/** The `prompt raise --stdin` request (PromptCli.BuildRaiseBody): the only place prompt text goes, on stdin. */
export interface RaiseRequest {
  workItem?: string
  runId?: string
  sessionId: string
  promptKey: string
  kind: PromptKind
  toolName?: string
  toolInput?: unknown
  payload: PayloadV1
}

/**
 * The request for `p` under `key`. The payload gains the facts the server classifier reads (AC-21): `agent_id` (empty
 * for the main loop, the subagent's id otherwise) and `managed_rule` (fail-closed: true unless the caller knows no
 * organization-managed rule asks, see managedRuleOf). It asks for `inform` unless `ask` is `answer` (a prompt the mod
 * will race); the server decides the stored mode.
 */
export function raiseRequest(
  p: DetectedPrompt, key: string, sessionId: string, target: PromptTarget, managedRule: boolean = true, ask: AnswerMode = 'inform',
): RaiseRequest {
  return {
    ...(target.workItem ? { workItem: target.workItem } : {}),
    ...(target.runId ? { runId: target.runId } : {}),
    sessionId,
    promptKey: key,
    kind: p.kind,
    ...(p.toolName ? { toolName: p.toolName } : {}),
    ...(p.kind === 'permission' ? { toolInput: p.toolInput } : {}),
    payload: { ...p.payload, answer_mode: ask === 'answer' ? 'answer' : 'inform', agent_id: p.agentId ?? '', managed_rule: managedRule !== false },
  }
}

/** The raise child's stdin. */
export function raiseStdin(request: RaiseRequest): string {
  return JSON.stringify(request)
}

/** An open prompt the raise stored: its task id and the answer mode the server chose (inform when the CLI printed none). */
export interface RaiseOutcome {
  taskId: string
  answerMode: AnswerMode
}

/** `prompt raise --json` stdout -> the open prompt it stored, or null (closed, unparsable or no id). A missing or
 * unknown `answerMode` (an older CLI or server) reads as `inform`: only an explicit `answer` is answerable. */
export function parseRaiseOutcome(stdout: string | null): RaiseOutcome | null {
  if (!stdout) return null
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    try {
      const v = JSON.parse(t) as { taskId?: unknown; status?: unknown; answerMode?: unknown }
      if (!(typeof v.taskId === 'string' && TASK_ID.test(v.taskId) && (v.status === undefined || v.status === 'open'))) return null
      return { taskId: v.taskId, answerMode: v.answerMode === 'answer' ? 'answer' : 'inform' }
    } catch {
      return null
    }
  }
  return null
}

/** `prompt raise --json` stdout -> the task id of an open prompt, or null (closed, unparsable or no id). */
export function parseRaiseResult(stdout: string | null): string | null {
  return parseRaiseOutcome(stdout)?.taskId ?? null
}

// ---- managedRule: does an organization-managed rule ask about this prompt? (AC-21, DEC-11) ------------------------

/** What `tool.check` decided for one call (the verdict chain's answer, observed by the mod): the classification facts
 * the PermissionRequest payload lacks (it carries no rule source). */
export interface CheckFacts {
  decision: string
  /** The settings rule that decided, as written (`Bash(git push:*)`); null for a mode or a tool's own check. */
  rule: string | null
  /** The organization's ceiling for the call (`ask` / `deny`); null where none is set. */
  ceiling: string | null
  /** The classic hook event that decided, or the plugin whose hook asked, or the option whose own check asked. */
  hook: string | null
  plugin: string | null
  setting: string | null
}

/** One permission rule in force, as the engine's `rules` value lists it (EngineState.rules.rules). */
export interface EngineRule {
  behavior: string
  rule: string
  source: string
}

/** Rule sources a person or the session wrote: anything else (`policy`, `flag`, an unknown source) may be managed. */
export const UNMANAGED_RULE_SOURCES: readonly string[] = ['user', 'project', 'local', 'cli', 'command', 'session', 'engine']

/** `tool.check`'s result -> CheckFacts, or null when it is not a verdict. */
export function checkFactsOf(result: unknown): CheckFacts | null {
  if (typeof result !== 'object' || result === null) return null
  const r = result as { decision?: unknown; rule?: unknown; ceiling?: unknown; hook?: unknown; plugin?: unknown; setting?: unknown }
  const decision = str(r.decision)
  if (decision === null) return null
  return { decision, rule: str(r.rule), ceiling: str(r.ceiling), hook: str(r.hook), plugin: str(r.plugin), setting: str(r.setting) }
}

/** The engine's `rules` state value -> its rules, or null when the host serves none (kept elsewhere, or too large). */
export function engineRulesOf(value: unknown): EngineRule[] | null {
  if (typeof value !== 'object' || value === null) return null
  const list = (value as { rules?: unknown }).rules
  if (!Array.isArray(list)) return null
  return list
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
    .map((r) => ({ behavior: typeof r.behavior === 'string' ? r.behavior : '', rule: typeof r.rule === 'string' ? r.rule : '', source: typeof r.source === 'string' ? r.source : '' }))
}

/** Whether a permission rule (`Bash`, `Bash(git push:*)`, `mcp__server`, `mcp__server__tool`) names `tool`. */
export function ruleNamesTool(rule: string, tool: string): boolean {
  return rule === tool || rule.startsWith(`${tool}(`) || (tool.startsWith('mcp__') && tool.startsWith(`${rule}__`))
}

function managedSource(source: string): boolean {
  return !UNMANAGED_RULE_SOURCES.includes(source)
}

/**
 * Whether an organization-managed rule asks about a prompt (the payload's `managed_rule`). Fail-closed: false only when
 * the mod knows no managed rule is involved; anything it cannot tell is true (DEC-11: unknown is never false).
 *
 * - A permission is judged from its `tool.check` verdict (`check`): an organization ceiling, a hook's or plugin's ask,
 *   or an option's own check is true (their source cannot be told); a deciding rule is true unless the engine's rules
 *   list it only from sources a person or the session wrote; no rule at all (the mode asked) is false. No verdict
 *   observed is true.
 * - A question or plan is raised before its verdict, so it is judged from the engine's rules: true when they cannot be
 *   read or a rule from a managed source names the tool (an MCP tool always, as its ceiling cannot be read here).
 * - A notice or elicitation names no tool: true (the server keeps them informational anyway).
 */
export function managedRuleOf(kind: PromptKind, tool: string | null, check: CheckFacts | null, rules: readonly EngineRule[] | null): boolean {
  if (kind === 'permission') {
    if (check === null) return true
    if (check.ceiling !== null || check.hook !== null || check.plugin !== null || check.setting !== null) return true
    if (check.rule === null) return false
    if (rules === null) return true
    const named = rules.filter((r) => r.rule === check.rule)
    return named.length === 0 || named.some((r) => managedSource(r.source))
  }
  if (kind === 'question' || kind === 'plan') {
    if (tool === null || rules === null || tool.startsWith('mcp__')) return true
    return rules.some((r) => managedSource(r.source) && ruleNamesTool(r.rule, tool))
  }
  return true
}

/** One observed `tool.check` ask, kept until a PermissionRequest for the same call reads it. */
interface CheckEntry {
  tool: string
  agentId: string | null
  input: unknown
  facts: CheckFacts
  hash: string | null
}

/**
 * The recent `tool.check` asks of this load, so a PermissionRequest (which has no tool_use_id and no rule source) finds
 * the verdict of its own call: matched by tool, loop and input hash (H8). Inputs are hashed only on lookup, so an ask
 * that is never forwarded costs a reference. Bounded: the oldest asks fall out.
 */
export class CheckLedger {
  static readonly LIMIT = 32
  private readonly entries: CheckEntry[] = []

  /** A `tool.check` answered `ask` for this call (any other verdict raises no prompt and is not kept). */
  note(tool: string, agentId: string | null, input: unknown, facts: CheckFacts): void {
    if (facts.decision !== 'ask') return
    this.entries.push({ tool, agentId, input, facts, hash: null })
    if (this.entries.length > CheckLedger.LIMIT) this.entries.shift()
  }

  /** The newest ask for this call, removed from the ledger; null when none was observed. */
  take(tool: string | null, agentId: string | null, inputHash: string): CheckFacts | null {
    if (tool === null) return null
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]!
      if (e.tool !== tool || e.agentId !== agentId) continue
      e.hash ??= hashOf(canonicalJson(e.input))
      if (e.hash !== inputHash) continue
      this.entries.splice(i, 1)
      return e.facts
    }
    return null
  }

  get size(): number {
    return this.entries.length
  }
}

const TASK_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

export function isTaskId(value: unknown): value is string {
  return typeof value === 'string' && TASK_ID.test(value)
}

// ---- PromptKey -----------------------------------------------------------------------------------------------

/** What a key is computed from (design-L0 section 1). */
export interface KeyParts {
  kind: PromptKind
  tool: string | null
  inputHash: string
  agentId: string | null
  /** A per-load random nonce: a key never matches one an earlier load raised. */
  nonce: string
  /** The main loop's turn ordinal in this load. */
  turn: number
  /** 1 for the first prompt with these parts in this turn; +1 for each later one after the earlier closed. */
  occurrence: number
  /** AskUserQuestion and ExitPlanMode: the call's id, in place of the input hash, turn and occurrence. */
  toolUseId: string | null
}

/** The PromptKey: sha256 hex (64 characters, the CLI's `[A-Za-z0-9._:-]{1,64}`) over the parts. */
export function promptKey(p: KeyParts): string {
  const parts = p.toolUseId
    ? ['pk1', p.kind, p.tool ?? '', 'use', p.toolUseId, p.agentId ?? '', p.nonce]
    : ['pk1', p.kind, p.tool ?? '', p.inputHash, p.agentId ?? '', p.nonce, String(p.turn), String(p.occurrence)]
  return sha256Hex(parts.join('\u0000'))
}

/** The identity of a prompt within a turn, before the occurrence counter: two events with the same base are the same
 * prompt while the first is still open (a duplicate event), and a new occurrence after it closed. */
export function baseKey(p: { kind: PromptKind; tool: string | null; inputHash: string; agentId: string | null; toolUseId: string | null }, turn: number): string {
  return p.toolUseId ? `${p.kind}|use|${p.toolUseId}` : `${p.kind}|${p.tool ?? ''}|${p.inputHash}|${p.agentId ?? ''}|${turn}`
}

/** A fresh per-load nonce from any random source (the caller passes `Math.random`). */
export function newNonce(random: () => number, now: number): string {
  let s = now.toString(36)
  for (let i = 0; i < 4; i++) s += Math.floor(random() * 0x100000000).toString(36)
  return s
}

/** JSON with object keys sorted at every level, so the same input hashes the same whatever the key order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`
  const keys = Object.keys(value as Record<string, unknown>).filter((k) => (value as Record<string, unknown>)[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`
}

/** A short hash of a canonical string (the first 32 hex characters of its sha256). */
export function hashOf(canonical: string): string {
  return sha256Hex(canonical).slice(0, 32)
}

/**
 * Whether an outermost `tool.call` result is a refusal: a `deny` member (a hook's refusal), or `isError` true, which is
 * how the host resolves a call the person answered No to in its own dialog (probe R: `{ref, result, text, isError}`,
 * no `deny`; DEV-295 F2). The caller attributes it only to an open permission prompt of the same call.
 */
export function refusedResult(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return false
  const r = result as { deny?: unknown; isError?: unknown }
  return r.deny !== undefined || r.isError === true
}

// ---- per-prompt state ----------------------------------------------------------------------------------------

export type PromptPhase = 'raising' | 'open' | 'closed'

export interface PromptEntry {
  key: string
  base: string
  kind: PromptKind
  tool: string | null
  inputHash: string
  agentId: string | null
  toolUseId: string | null
  notificationType: string | null
  turn: number
  baseUrl: string
  /** The Claude session the prompt was raised in (a /clear or /resume within one load switches it). */
  sessionId: string | null
  phase: PromptPhase
  /** Set once the raise printed an open task. */
  taskId: string | null
  /** The answer mode the server stored (from the raise result; inform until then, and when the CLI printed none). */
  answerMode: AnswerMode
  /** A withdraw asked for while the raise was still running: sent as soon as the task id is known. */
  withdrawPending: WithdrawReason | null
  /** The terminal's decision that came with the pending withdraw, if it knew one (sent as a resolve). */
  decisionPending: ResolveDecision | null
  /** DEV-295 F1: the host aborted the race's hook while this prompt was open, which it does when the person answers
   * its own dialog: the prompt stays tracked until tool.run (allow) or the end of the wait (deny) tells which. */
  nativeAnswer: boolean
}

/** What register.ts does next for a prompt: raise it, or nothing (and why, for the log: never prompt text). */
export type BeginOutcome = { action: 'raise'; entry: PromptEntry } | { action: 'skip'; why: 'duplicate' | 'deduped' }

/**
 * One closing to send: by task id, with the reason. When the terminal's own decision is known (`decision`), register.ts
 * sends `prompt resolve --decision` instead, if the CLI has `session-prompt-resolve`; otherwise the withdraw with
 * `reason`, as before phase 6. The tracker closes the prompt when it hands one out, so each key closes once.
 */
export interface Withdrawal {
  taskId: string
  baseUrl: string
  reason: WithdrawReason
  decision?: ResolveDecision
}

/**
 * The forwarded prompts of this load (design-L0 section 1: PromptKey, dedupe, withdraw triggers). Plain data and
 * functions: register.ts calls it from hooks and performs the raise and withdraw children it asks for.
 */
export class PromptTracker {
  readonly nonce: string
  /** The main loop's turn ordinal (incremented on each main-loop turn.start). */
  turn = 0
  private readonly entries = new Map<string, PromptEntry>()
  /** Closed prompts per base, so the next occurrence gets a new key. */
  private readonly closedByBase = new Map<string, number>()
  /** `turn|agentId|kind` of every prompt the host raised in the current main turn (noteDetected). */
  private readonly detected = new Set<string>()

  constructor(nonce: string) {
    this.nonce = nonce
  }

  /** Every prompt not yet closed. */
  open(): PromptEntry[] {
    return [...this.entries.values()].filter((e) => e.phase !== 'closed')
  }

  /** Whether any prompt has been raised by this load and is not closed (state worth persisting). */
  hasOpen(): boolean {
    return this.open().length > 0
  }

  /**
   * A detected prompt that passed the gate: raise it under a new key, or skip it when the same prompt is already open
   * (a duplicate event or a retry maps to one platform prompt, AC-33), or when it is a Notification that only
   * announces a prompt the host already raised in this turn (permission_prompt after a permission, question or plan;
   * elicitation_dialog after an elicitation; see noteDetected).
   */
  begin(p: DetectedPrompt, baseUrl: string, sessionId: string | null = null): BeginOutcome {
    if (p.kind === 'notice' && this.announcesForwarded(p)) return { action: 'skip', why: 'deduped' }
    const base = baseKey({ kind: p.kind, tool: p.toolName, inputHash: p.inputHash, agentId: p.agentId, toolUseId: p.toolUseId }, this.turn)
    for (const e of this.entries.values()) if (e.base === base && e.phase !== 'closed') return { action: 'skip', why: 'duplicate' }
    const occurrence = (this.closedByBase.get(base) ?? 0) + 1
    const key = promptKey({ kind: p.kind, tool: p.toolName, inputHash: p.inputHash, agentId: p.agentId, nonce: this.nonce, turn: this.turn, occurrence, toolUseId: p.toolUseId })
    const entry: PromptEntry = {
      key, base, kind: p.kind, tool: p.toolName, inputHash: p.inputHash, agentId: p.agentId, toolUseId: p.toolUseId,
      notificationType: p.notificationType, turn: this.turn, baseUrl, sessionId, phase: 'raising', taskId: null, answerMode: 'inform',
      withdrawPending: null, decisionPending: null, nativeAnswer: false,
    }
    this.entries.set(key, entry)
    return { action: 'raise', entry }
  }

  /**
   * Every prompt the host raised, forwarded or not (call before the gate): a Notification that announces one of them
   * in the same turn is the same prompt, not a new one. A permission the gate kept local (permission not in
   * prompts.kinds) must not come back as a notice either.
   */
  noteDetected(p: DetectedPrompt): void {
    if (p.kind !== 'notice') this.detected.add(`${this.turn}|${p.agentId ?? ''}|${p.kind}`)
  }

  private announcesForwarded(p: DetectedPrompt): boolean {
    const announced: readonly PromptKind[] | null =
      p.notificationType === 'permission_prompt' ? ['permission', 'question', 'plan']
        : p.notificationType === 'elicitation_dialog' ? ['elicitation']
          : null
    if (announced === null) return false
    return announced.some((k) => this.detected.has(`${this.turn}|${p.agentId ?? ''}|${k}`))
  }

  /** The prompt under `key`, while it is not closed. */
  get(key: string): PromptEntry | null {
    return this.entries.get(key) ?? null
  }

  /** The raise printed an open task (and the answer mode the server stored): record it, and return the closing to
   * send now if the prompt already went away. */
  raised(key: string, taskId: string, answerMode: AnswerMode = 'inform'): Withdrawal | null {
    const e = this.entries.get(key)
    if (!e || e.phase === 'closed') return null
    e.taskId = taskId
    e.answerMode = answerMode === 'answer' ? 'answer' : 'inform'
    e.phase = 'open'
    if (e.withdrawPending === null) return null
    const reason = e.withdrawPending
    const decision = e.decisionPending
    this.close(e)
    return { taskId, baseUrl: e.baseUrl, reason, ...(decision ? { decision } : {}) }
  }

  /** The raise failed or printed no open task: forget the prompt (the local dialog is unaffected either way). */
  raiseFailed(key: string): void {
    const e = this.entries.get(key)
    if (e) this.close(e)
  }

  /** The prompts matched by `match` went away for `reason`: the withdraws to send now (prompts still raising get a
   * pending withdraw, sent when their task id arrives). */
  withdraw(match: (e: PromptEntry) => boolean, reason: WithdrawReason, decide: (e: PromptEntry) => ResolveDecision | null = () => null): Withdrawal[] {
    const out: Withdrawal[] = []
    for (const e of this.entries.values()) {
      if (e.phase === 'closed' || !match(e)) continue
      const decision = decide(e)
      if (e.phase === 'raising') {
        if (e.withdrawPending === null) {
          e.withdrawPending = reason
          e.decisionPending = decision
        }
        continue
      }
      out.push({ taskId: e.taskId!, baseUrl: e.baseUrl, reason, ...(decision ? { decision } : {}) })
      this.close(e)
    }
    return out
  }

  /**
   * A tool started running (`tool.run`): its prompt was answered locally, and allowed: a permission granted, a question
   * answered or a plan approved in the terminal (AC-20: the closing carries decision allow). A permission matches by
   * tool, input hash and agent (H8: PermissionRequest has no tool_use_id), a question or plan by tool_use_id. Notices
   * of the same loop go too (the session moved on), with no decision: they ask nothing to allow.
   */
  toolRan(tool: string, inputHash: string | (() => string), agentId: string | null, toolUseId: string | null, afterWait: boolean = false): Withdrawal[] {
    // The tool's input is hashed only when an open permission of the same tool and loop could match it.
    let hash = typeof inputHash === 'string' ? inputHash : null
    const hashOfInput = (): string => (hash ??= (inputHash as () => string)())
    const sameTool = (e: PromptEntry): boolean => e.kind === 'permission' && e.tool === tool && e.agentId === agentId
    // DEV-295 F1: a run of the same tool on the same loop whose input hash does not match (the host may normalise the
    // input between the request and the run) still closes the prompt as allow when it is the only candidate and its
    // dialog was answered: the host aborted the race's hook (nativeAnswer), or the session already left the permission
    // wait (afterWait). A run while the dialog is still up is never this prompt's allow.
    const candidates = [...this.entries.values()].filter((e) => e.phase !== 'closed' && sameTool(e))
    const only = candidates.length === 1 ? candidates[0]! : null
    const loose = only !== null && (only.nativeAnswer || afterWait) && only.inputHash !== hashOfInput() ? only.key : null
    const ran = (e: PromptEntry): boolean =>
      (sameTool(e) && (e.key === loose || e.inputHash === hashOfInput()))
      || ((e.kind === 'question' || e.kind === 'plan') && toolUseId !== null && e.toolUseId === toolUseId)
    return this.withdraw((e) => ran(e) || (e.kind === 'notice' && e.agentId === agentId), 'answered_locally',
      (e) => (e.kind === 'notice' ? null : 'allow'))
  }

  /** The main loop's permission prompts that are not closed (raising or open): the candidates a terminal deny can be
   * attributed to. */
  private mainPermissions(): PromptEntry[] {
    return [...this.entries.values()].filter((e) => e.phase !== 'closed' && e.kind === 'permission' && e.agentId === null)
  }

  /**
   * `classic.Interrupt` with reason `permission_denied`: the person refused a permission in the terminal. The deny is
   * attributed only when exactly one main-loop permission prompt is open (AC-20, G-26); every other open prompt (and
   * every prompt, when there are zero or several candidates) is withdrawn `answered_locally` as before phase 6.
   */
  permissionDenied(): Withdrawal[] {
    const candidates = this.mainPermissions()
    const denied = candidates.length === 1 ? candidates[0]!.key : null
    return this.withdraw(() => true, 'answered_locally', (e) => (e.key === denied ? 'deny' : null))
  }

  /**
   * The session stopped waiting on a permission prompt while `key` (solePermissionKey) was the only permission prompt
   * open, of any loop, and `PERMISSION_SETTLE_MS` later no `tool.run` has closed it: the person said no (DEC-11 settle
   * detection; a native No raises no PermissionDenied). `inconclusive` (the session waits on a permission again, or the
   * prompt's loop ran the same tool with an input the prompt's hash does not match) attributes nothing: tool.run, an
   * interrupt or the turn's end closes the prompt, as before.
   */
  permissionSettled(key: string, inconclusive: boolean): Withdrawal[] {
    if (inconclusive) return []
    return this.withdraw((e) => e.key === key && e.kind === 'permission', 'answered_locally', () => 'deny')
  }

  /** DEV-295 F1: the key of the one permission prompt not closed, of any loop (a subagent's included), when there is
   * exactly one; else null. Settle detection attributes the end of a permission wait to it (permissionSettled). */
  solePermissionKey(): string | null {
    const open = [...this.entries.values()].filter((e) => e.phase !== 'closed' && e.kind === 'permission')
    return open.length === 1 ? open[0]!.key : null
  }

  /**
   * DEV-295 F1: the host aborted the race's hook for `key`, which it does when the person answers its own dialog (probe
   * R2). The prompt stays open and tracked: tool.run closes it as allow (toolRan), nativeSettled as deny when the wait
   * ended with no run. False when the prompt is no longer open (it closed for another reason first).
   */
  nativeAnswered(key: string): boolean {
    const e = this.entries.get(key)
    if (!e || e.phase !== 'open') return false
    e.nativeAnswer = true
    return true
  }

  /**
   * PERMISSION_SETTLE_MS after a native answer aborted the race (nativeAnswered) the prompt is still open, so no tool.run
   * allowed it: the person said no (a native No raises no PermissionDenied, probe R). `inconclusive` (the session still
   * waits on a permission prompt, or the same tool ran on the same loop meanwhile and could not be matched) attributes
   * nothing: tool.run, settle detection, an interrupt or the turn's end closes it.
   */
  nativeSettled(key: string, inconclusive: boolean): Withdrawal[] {
    if (inconclusive) return []
    return this.withdraw((e) => e.key === key && e.nativeAnswer, 'answered_locally', () => 'deny')
  }

  /**
   * An outermost `tool.call` came back refused (`{deny}`) for a call with an open main-loop permission prompt of the
   * same tool and input: that prompt was answered No in the terminal. An exact match by call, so no candidate count is
   * needed; a subagent's prompt is left to the turn's end.
   */
  toolDenied(tool: string, inputHash: string | (() => string), agentId: string | null): Withdrawal[] {
    if (agentId !== null) return []
    let hash = typeof inputHash === 'string' ? inputHash : null
    const hashOfInput = (): string => (hash ??= (inputHash as () => string)())
    return this.withdraw((e) => e.kind === 'permission' && e.agentId === null && e.tool === tool && e.inputHash === hashOfInput(),
      'answered_locally', () => 'deny')
  }

  /** Whether an open main-loop permission prompt of `tool` exists (so a tool.call result is worth hashing). */
  hasMainPermission(tool: string): boolean {
    return this.mainPermissions().some((e) => e.tool === tool)
  }

  /** `classic.ElicitationResult`: the person answered an elicitation in the terminal (accept, decline or cancel); it
   * fires inside the MCP call, so no tool.run marks it. Its loop's elicitations (and their notices) are gone. */
  elicitationAnswered(agentId: string | null): Withdrawal[] {
    return this.withdraw((e) => (e.kind === 'elicitation' || (e.kind === 'notice' && e.notificationType === 'elicitation_dialog')) && e.agentId === agentId, 'answered_locally')
  }

  /** A main-loop turn started: the person typed, so every main-loop prompt still open is gone; the ordinal moves on. */
  mainTurnStarted(): Withdrawal[] {
    const out = this.withdraw((e) => e.agentId === null, 'answered_locally')
    this.turn++
    this.detected.clear()
    this.closedByBase.clear() // bases carry the turn ordinal: older turns' counts can never match again
    return out
  }

  /** A loop's turn ended (`turn.complete`; aborted or not): its prompts are gone. */
  turnEnded(agentId: string | null, aborted: boolean): Withdrawal[] {
    return this.withdraw((e) => e.agentId === agentId, aborted ? 'aborted' : 'turn_complete')
  }

  /** The Claude session switched within this load (/clear, /resume): the prompts raised in `previous` are gone. */
  sessionChanged(previous: string): Withdrawal[] {
    return this.withdraw((e) => e.sessionId === previous, 'session_end')
  }

  /** The turn was aborted (`turn.abort`, `classic.Interrupt`) or stopped (`classic.Stop`): every open prompt goes. */
  everything(reason: WithdrawReason): Withdrawal[] {
    return this.withdraw(() => true, reason)
  }

  /** The race settled `key` itself (DEV-295 phase 7: a web answer, or a pane click it resolved): close it with no
   * withdrawal, so a later tool.run, interrupt or turn end never closes it a second time. */
  settled(key: string): void {
    const e = this.entries.get(key)
    if (e) this.close(e)
  }

  /** The session ends: every prompt is closed here (the caller withdraws them all by session in one call). */
  closeAll(): void {
    for (const e of this.entries.values()) {
      e.withdrawPending ??= 'session_end'
      if (e.phase === 'open') this.close(e)
    }
  }

  private close(e: PromptEntry): void {
    if (e.phase === 'closed') return
    e.phase = 'closed'
    this.closedByBase.set(e.base, (this.closedByBase.get(e.base) ?? 0) + 1)
    this.entries.delete(e.key)
    // Keep closed prompts out of memory; their base count is all a later occurrence needs.
  }
}

// ---- what survives a reload ($.state) -------------------------------------------------------------------------

/** `$.state` devorch/prompts: the session that raised prompts and where, so the next load can withdraw what this one
 * left open (G-38). Ids and a URL only. `$.state` is held by the host for its own session and survives a hot reload of
 * the plugin's code; it is not machine-wide, so another Claude process never reads it, and the withdraw it drives is
 * scoped to the recorded session id and to the caller on the server. */
export interface PromptsState {
  sessionId: string
  baseUrls: string[]
}

export function parsePromptsState(value: unknown): PromptsState | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as { sessionId?: unknown; baseUrls?: unknown }
  if (!isSessionId(v.sessionId) || !Array.isArray(v.baseUrls)) return null
  const baseUrls = v.baseUrls.filter((u): u is string => typeof u === 'string' && /^https?:\/\//.test(u))
  return baseUrls.length ? { sessionId: v.sessionId, baseUrls: [...new Set(baseUrls)] } : null
}

/** The state after a raise to `baseUrl` in `sessionId`. */
export function withRaise(state: PromptsState | null, sessionId: string, baseUrl: string): PromptsState {
  if (state && state.sessionId === sessionId) return state.baseUrls.includes(baseUrl) ? state : { sessionId, baseUrls: [...state.baseUrls, baseUrl] }
  return { sessionId, baseUrls: [baseUrl] }
}

// ---- sha256 (FIPS 180-4), pure ---------------------------------------------------------------------------------

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

function utf8(text: string): number[] {
  const out: number[] = []
  for (const ch of text) {
    let c = ch.codePointAt(0)!
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd // a lone surrogate encodes as U+FFFD, as TextEncoder does
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  return out
}

/** The sha256 of `text`'s UTF-8 bytes, as 64 lowercase hex characters. */
export function sha256Hex(text: string): string {
  const bytes = utf8(text)
  const bitLength = bytes.length * 8
  bytes.push(0x80)
  while (bytes.length % 64 !== 56) bytes.push(0)
  const hi = Math.floor(bitLength / 0x100000000)
  const lo = bitLength >>> 0
  bytes.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255, (lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255)
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  const w = new Array<number>(64)
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let i = 0; i < bytes.length; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = (bytes[i + 4 * t]! << 24) | (bytes[i + 4 * t + 1]! << 16) | (bytes[i + 4 * t + 2]! << 8) | bytes[i + 4 * t + 3]!
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15]!, 7) ^ rotr(w[t - 15]!, 18) ^ (w[t - 15]! >>> 3)
      const s1 = rotr(w[t - 2]!, 17) ^ rotr(w[t - 2]!, 19) ^ (w[t - 2]! >>> 10)
      w[t] = (w[t - 16]! + s0 + w[t - 7]! + s1) | 0
    }
    let [a, b, c, d, e, f, g, k] = h as [number, number, number, number, number, number, number, number]
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (k + S1 + ch + K[t]! + w[t]!) | 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) | 0
      k = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }
    h[0] = (h[0]! + a) | 0
    h[1] = (h[1]! + b) | 0
    h[2] = (h[2]! + c) | 0
    h[3] = (h[3]! + d) | 0
    h[4] = (h[4]! + e) | 0
    h[5] = (h[5]! + f) | 0
    h[6] = (h[6]! + g) | 0
    h[7] = (h[7]! + k) | 0
  }
  return h.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('')
}
