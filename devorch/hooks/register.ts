import { atom, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import {
  EventDispatcher, LineSplitter, SETTLE_MS, afterHealthyChild, cliSupports, clearsPendingWake, decideWake,
  answerFailureText, parseAnswerArgs, parseEnvelope, positionOf, wakeCommand, type LadderState, type PlatformEventEnvelope,
} from './core.ts'
import {
  HEAL_MS, LOG_MAX_BYTES, NO_CLAIM, WAKE_EXPIRY_MS, afterClaimed, afterHandback, afterPoll, afterPositionLine,
  afterWakeClaimed, afterWakeExpired, afterWakeSubmitted, afterWatchExit, clearsPendingOnTurnStart, isFreeUpdateRespawn,
  isInstructionId,
  BLOCKER_ANSWER_NOTE_FEATURE, answerStdin, answerStdinArgv, canWatch, configGetArgv, dedupe, handBackWake, health, isBaseUrl, logLine, modWakes, nextSettings,
  parseConfigView, parseUnwatchArgs, parseWatchArgs, pollTimeoutMs, resolveExe, respawnDelayMs, restoreWatched, runStatus,
  SETTINGS_DEBOUNCE_MS, SETTINGS_POLL_MS, settingsHint, settingsSignature, terminalAction, tokenOf, UNRESOLVED,
  updateHint, versionArgv, waitArgv, wakePolicy, watchArgv, type ClaimState, type Settings, type WakeHealth,
  captureArg, captureChanged, transcriptPathOf,
  type WatchEntry, NO_POSITION_PROBE, stderrShapes, type PositionProbeState,
  CONTEXT_TIMEOUT_MS, DEFAULT_TOGGLES, STATUS_VIEW_KEY, applyToggle, canLookUpSlug, claimsCurrent, contextArgv,
  nextStepClock, parseStatusArgs, projectSlug, restoreToggles, runToastText, togglesText, type StepClock, type ToggleName,
  PROBE_TIMEOUT_MS, WORK_ITEM_WATCH_FEATURE, isRunId, afterWorkItemExit, canWatchWorkItems, isWorkItemKey, matchingWatches,
  onWorkItemLine, planWatch, probeArgv, probeOutcome, underCap, watchKeyOf, workItemToastText, workItemWaitArgv,
  workItemWatchArgv, latestFor, unwatchReplyText, type ProbeOutcome, type StoppedWatch,
  installRoot, parsePointer, parseUpdateState, updateFiles, updateNotice, UPDATE_NOTICE_POLL_MS,
  canUseEvents, desiredPresets, eventsArgv, forgetUnwatched, isTerminal, lostToastText, lostWatchHint, notWatchedReply,
  presetIdOf, presetsFilePath, presetsFileText, presetsSignature, recordUnwatched, restoreUnwatched,
  type PresetSource, type UnwatchReason, type UnwatchedEntry, type WatchOrigin,
  QUESTIONS_TIMEOUT_MS, WORK_ITEM_QUESTIONS_FEATURE, desiredSubscriptions, questionsArgv,
  PRESETS_REPORT_AFTER, presetsRetryDelayMs, presetsWriteToastText,
  AUTO_WATCH_TOOLS, unwatchedByUser, workItemOfToolCall, type PositionProbeOutcome,
  promptRaiseArgv, promptResolveArgv, promptWithdrawArgv, promptWithdrawSessionArgv, promptWaitArgv, controlsArgv,
} from './supervision.ts'
import {
  HealOnReady, RESTORING_TICK_MS, SUPERVISE_TICK_MS, hasTroubleLine, hubAfter, hubSpawned, hubTroubled, hubView, nextAfterExit, rearmVerdict,
  restoringReason, retiredLadder, tickVerdict,
  type HubSignal, type HubState,
} from './supervise-core.ts'
import {
  CheckLedger, PERMISSION_SETTLE_MS, PromptTracker, RAISE_PROCESS_SLACK_MS, RESOLVE_RETRY_DELAYS_MS, RESOLVE_TIMEOUT_MS,
  SESSION_PROMPT_FEATURE, SESSION_PROMPT_RESOLVE_FEATURE, WITHDRAW_TIMEOUT_MS, canonicalJson, checkFactsOf, engineRulesOf,
  envelopeInput, fromElicitation, fromNotification, fromPermissionRequest, fromPreToolUse, hashOf, managedRuleOf, newNonce,
  parsePromptsState, parseRaiseOutcome, promptGate, promptTarget, raiseMayHaveLanded, raiseRequest, raiseStdin, refusedResult, resolveShouldRetry,
  sessionIdFromTranscript, sessionIdOf, withRaise, type CheckFacts, type DetectedPrompt, type EngineRule, type PromptsState,
  type RaiseOutcome, type ResolveDecision, type Withdrawal, type WithdrawReason,
} from './prompts.ts'
import {
  CONTROLS_REFRESH_MS, CONTROLS_RETRY_MS, CONTROLS_TIMEOUT_MS, PANE_PLACE_CHECK_MS, RACE_RESOLVE_TIMEOUT_MS, answerBackOf,
  decidedPreToolUse, paneRows,
  questionTextsOf, race, raceGate, raceRaiseBoundMs, readResolve, type PaneView, type RaceDecision, type RacePort, type RacePrompt,
  type WaitHandle,
} from './race.ts'
import {
  POSITION_PROBE_TIMEOUT_MS, STALE_PROBE_MS, afterProbe, afterRearm, canRespawnFeed, classifyProbe, isConclusive, positionProbeArgv,
  nextProbeDelayMs, probeTrigger, rewatchFields, turnProbeDue, type ProbeWhy,
} from './probe.ts'
import {
  INITIAL_BAND, bandReducer, parseEventsLine, type BandState, type LossReason,
  INITIAL_QUESTIONS, QUESTIONS_DEBOUNCE_MS, decideWorkItemWake, lifecycleUnwatch, parseQuestionsRead,
  questionsAfterRead, questionsRebaseline, sessionEndUnwatches, subscriptionOf, type QuestionsState,
} from './reducers.ts'
import {
  announceTerminal, baselineOf, mergeWake, positionInputOf, reactionStep, seedSince,
  type ReactionInput, type ReactionState, type WakeRequest,
} from './reactions.ts'
import { NO_WORK_ITEM_REPLY, composeStatus, finishedToastText, timerWanted, type ComposeInput, type SlugState, type ViewToggles } from './status-compose.ts'
import { bandRow, isVsCodeSurface, statusLineText } from './band-model.ts'
import { registerBand } from './band.tsx'
import { CLAIM_TOOL, TITLE_TARGET_TOOLS, composeTitle, decideTitle, initialTitleState, keyFromPrompt, keyOfClaimResult, learn } from './title.ts'

/** The band row `hooks/band.tsx` draws above the prompt (same ref there); `redraw` writes it (AC-7). */
// Literal on purpose (it equals BAND_REF in band-model.ts): the host state scan reads only a literal reference.
const bandAtom = atom({ plugin: 'devorch', key: 'band' }, null)

/**
 * DevOrch companion mod: the thin host adapter over `$` (DEV-56, design-L0 "Adapter code paths").
 *
 * This file only performs host calls (process spawn/run, timers, `$.command.run`, the status line, tool and command
 * registration, `$.state`); every decision comes from `core.ts` or `supervision.ts`, which are node-tested. A branch
 * on data that is not a plain host call belongs in `supervision.ts` with a test.
 *
 * The host requires `$` to be spelled `$.noun.op(...)` at each call site (never stored or passed), so every function
 * that calls the host is a closure inside the `session.start` hook and the other hooks reach them through `ops`.
 * Long-lived loops (one per watched run) keep running after that hook returns, as the host's spawn example shows.
 *
 * Invariants (design-L0 Domain Integrity Constraints):
 * - only `wakeCommand(...)` reaches `$.command.run`: the plugin's step skill (`devorch:step`) with a run id, or
 *   `--work-item` and a work item id, that the mod validated (CC-4, DEV-176 AC-16);
 * - a watched work item reacts through the reaction table (`reactions.ts`, DEV-283): its run reaching Done, Failed or
 *   Cancelled, the item being cancelled, a new blocker on its run, its run waiting on a person at a gate and an answered
 *   question each toast from the slug, refs, enums and fixed phrases; an answered question wakes with
 *   `watch.wakeOnAnswer`, and the run, cancel and gate rows wake with `watch.wakeOnRun` (default on), always through
 *   `submitItemWake` and wakeCommand; the question list is read through `devorch work-item questions`, which prints refs
 *   and statuses only (AC-8);
 * - a work item the session starts on is watched with origin `auto` (`watch.autoWatch`) and unwatched when it is
 *   deleted, archived, its current run is DONE with no turn running, or the session ends (AC-7);
 * - no blocker or question text in the status line, toasts, tool results, command replies or the log (CC-4, D19);
 * - no wake inside a main-loop turn or within SETTLE_MS of its end (CC-5), none while the Stop-hook host is armed (CC-6);
 * - one long-lived `devorch events` child per base URL on rungs 1-2 when the CLI offers it (DEV-176 AC-6): each watch
 *   is a set of presets in a file the mod rewrites (the host gives a spawned child no live stdin); otherwise (an older
 *   CLI, `watch.transport` longpoll) one long-lived `devorch run watch` child per watched run; zero processes per
 *   event (AC-4);
 * - a watch that ends records why (`unwatched` in `$.state`), so a lost watch is reported, never silent (DEV-188);
 * - a work-item watch (DEV-168) runs one long-lived `devorch work-item watch` child, follows run switches through one
 *   `onRunSwitch`, never submits a command from its position path itself (TQ-3: the reaction table asks, and
 *   `evaluateItemWake` decides under the wake guards) and names only the slug in replies, toasts and the band (AC-7);
 * - the mod reaches the server only through the CLI's argv and stdout: no HTTP call, no token.
 *
 * Spike-conditional branches (design-L0): this file implements the DEFAULT branch of each row (no console flash on
 * spawn/run, main-loop `turn.complete` with `agentId` undefined, `$.command.run` queues until idle and accepts the
 * step skill, a `clock.after` scheduled in `turn.complete` runs outside the turn). The Windows spike
 * (`spike-tq27.md`) confirms or changes them; a rejected wake already degrades to `healthy: false`.
 */

const TOOL = 'mcp__devorch__companion'
const STOP_HOOK_MARKER = '.claude/hooks/interactive-loop/state/armed.json'
/** How long tool `watch` waits for the first envelope or child exit before it answers (D16). */
const FIRST_SIGNAL_MS = 5_000
/** How long a shared events child may take to exit on its own after its presets file says closed (it flushes the run
 * presets' capture first) before the mod kills it. */
const CLOSE_GRACE_MS = 10_000

type Run = {
  entry: WatchEntry
  /** The map key (`watchKeyOf`): the run id for a run watch, `wi:<key>` for a work-item watch. */
  key: string
  /** A work-item watch's current run, as far as its lines tell (null before the first line or with no run); for a run
   * watch, its run. In memory only. */
  currentRunId: string | null
  /** A work-item watch's item ExternalId once a line named it (matches `/devorch-unwatch <id>`); null otherwise. */
  workItemId: string | null
  ladder: LadderState
  latest: PlatformEventEnvelope | null
  lastToken: string | null
  pendingWake: boolean
  /** The instruction the step skill claimed and the token a wake must not fire for again (DEV-113 C1-C3). */
  claim: ClaimState
  expiry: Timer | null
  retry: Timer | null
  child: AsyncGenerator<unknown, unknown> | null
  stopped: boolean
  /** The tool told the skill `healthy: true` for this run (D16). */
  reportedHealthy: boolean
  handedBack: boolean
  firstSignal: (() => void)[]
  sawFirst: boolean
  retryWatch: boolean
  /** The work item slug from the one `run context` lookup per watch (DEV-165 AC-1, AC-16): a short string or nothing. */
  slug: SlugState
  /** The in-flight (or settled) slug lookup, so a toast can wait for the name instead of saying `the run`. */
  slugLookup: Promise<void> | null
  /** When this session first saw the run's current (nodeId, pass), for the step timer (AC-8). */
  step: StepClock | null
  /** The watch child is being restarted on purpose (a new transcript path, DEV-172): its exit is not a death. */
  respawn: boolean
  /** When the last envelope line for this run arrived (debug strip). */
  lastEventAt: number | null
  /** When the last feed line for this run arrived (a child's line or a poll's answer), stamped before dedupe so a
   * repeated token still proves the feed is alive (DEV-279). A probe's envelope never stamps it. */
  lastFeedLineAt: number | null
  /** The position probe's state (DEV-279): inert until the probe lands, so `stale` is false. */
  positionProbe: PositionProbeState
  /** The per-run silence timer that schedules the next probe; null while none is armed. */
  probeTimer: Timer | null
  /** The probe in flight for this run (a second trigger joins it), null while none runs. */
  probeInFlight: Promise<PositionProbeOutcome | null> | null
  /** When a probe last respawned this run's own watch child (rate limit, STALE_PROBE_MS). */
  probeRespawnAt: number | null
  /** When the last conclusive probe (a match or a mismatch) settled: spaces the turn-end probes (F6, AC-14). */
  lastConclusiveProbeAt: number | null
  /** evaluate() scheduled a wake submit that has not set pendingWake yet: a hand-back then stays back (one firing). */
  wakeQueued: boolean
  /** The duration of the last CLI call the mod made for this run (`run wait` or `run context`), ms (debug strip). */
  lastRttMs: number | null
  /** The watch is a set of presets on its base URL's shared `devorch events` child (DEV-176 phase 3), not a child of
   * its own. Cleared when it falls back to today's per-watch path (an older CLI, rung 3 polls, rung 4). */
  viaEvents: boolean
  /** The questions reducer's state for a work-item watch (DEV-176 phase 4): null baseline until the first read. */
  questions: QuestionsState
  /** The debounced question read, if one is scheduled. */
  questionsTimer: Timer | null
  /** A question read is in flight; `questionsAgain` asks for one more when it ends. */
  questionsReading: boolean
  questionsAgain: boolean
  /** The reaction table's state for a work-item watch (DEV-283): null until its first line, which is then recorded
   * silently (a new watch, a mod restart); kept across a resync and a respawn. In memory only. */
  reactions: ReactionState | null
  /** A reaction row asked for a wake (re-evaluated when the session is idle); `itemWakePending`: one was submitted and
   * no turn has consumed it yet. `readRunId`: the current run the last question read named (the run form of an
   * answered-question wake). */
  wakeWanted: WakeRequest | null
  itemWakePending: boolean
  readRunId: string | null
  /** When a lost preset of this watch was last re-armed on the shared child (DEV-287 AC-15); null if never. */
  rearmUsedAt: number | null
  /** The watch's preset is held out of the presets file during a re-arm (line routing still finds the watch). */
  rearmSuppressed: boolean
  /** The pending add-back of a re-arm. */
  rearmTimer: Timer | null
  /** The connection of the run's own watch child (the per-watch path); null on the shared child, whose state is the
   * child's, and before a spawn (DEV-287 phase 4). */
  feedHub: HubState | null
  /** Failed position probes in a row (DEV-287 phase 4): PROBE_FAILURES_REPORTED of them read as restoring. */
  probeFailures: number
  /** When the rung-3 polls started failing; null while they deliver (DEV-287 phase 4). */
  pollFailingSince: number | null
  /** The `watch restoring` toast was shown and its `restored` toast is still due. */
  restoringToasted: boolean
  /** When the watch entered its current rung (setLadder; DEV-287 phase 5: a rung-2 watch silent past RUNG2_SILENT_MS
   * is restoring); null before its first rung change. */
  rungSince: number | null
}

/** The fields every new watch starts with for the work-item features (questions, reactions, item wakes). */
function itemFields(): Pick<Run, 'questions' | 'questionsTimer' | 'questionsReading' | 'questionsAgain' | 'reactions' | 'wakeWanted' | 'itemWakePending' | 'readRunId'> {
  return {
    questions: INITIAL_QUESTIONS, questionsTimer: null, questionsReading: false, questionsAgain: false,
    reactions: null, wakeWanted: null, itemWakePending: false, readRunId: null,
  }
}

/** The fields every new watch starts with for the re-arm of a lost preset (DEV-287). */
function rearmFields(): Pick<Run, 'rearmUsedAt' | 'rearmSuppressed' | 'rearmTimer'> {
  return { rearmUsedAt: null, rearmSuppressed: false, rearmTimer: null }
}

/** The fields every new watch starts with for its feed's connection health (DEV-287 phase 4). */
function restoringFields(): Pick<Run, 'feedHub' | 'probeFailures' | 'pollFailingSince' | 'restoringToasted' | 'rungSince'> {
  return { feedHub: null, probeFailures: 0, pollFailingSince: null, restoringToasted: false, rungSince: null }
}

/** Who armed a watch (`manual` for anything saved before DEV-176 phase 4). */
/** DEV-295: the toolRuns key of `tool` on a loop (the main loop's agent id is null). */
function toolRunKey(agentId: string | null, tool: string): string {
  return `${agentId ?? ''}|${tool}`
}

function originOf(run: Run): WatchOrigin {
  return run.entry.origin === 'auto' ? 'auto' : 'manual'
}

/**
 * The one `devorch events` child of a base URL (DEV-176 AC-6). Its watches are presets in `file`, which the mod rewrites
 * whenever the set changes (a watch, an unwatch, a work item's run switch); the child applies each change itself, so a
 * change never respawns it. Its ladder is the watch ladder, shared by every watch it carries.
 */
type EventsChild = {
  baseUrl: string
  file: string
  ladder: LadderState
  proc: AsyncGenerator<unknown, unknown> | null
  band: BandState
  /** The child wrote a ready line of this mod's protocol at least once (a usage exit before it means fall back). */
  everReady: boolean
  /** Restarted on purpose (a new transcript path): its exit is not a death. */
  respawn: boolean
  stopped: boolean
  /** The signature of the presets last written (`presetsSignature`). */
  written: string | null
  /** Serializes the file writes, so the last set written is the last set computed. */
  writing: Promise<void>
  /** Presets writes that failed in a row (AC-10); reset by the next write that lands. */
  writeFailures: number
  /** The pending retry of a failed presets write. */
  writeRetry: Timer | null
  /** When a position probe last respawned this child (rate limit, STALE_PROBE_MS: it re-reads every preset). */
  probeRespawnAt: number | null
  /** The running spawn's heal, armed by its first ready line (DEV-287 AC-13); null while no process runs. */
  heal: HealOnReady | null
  /** The child's connection as its output shows it (DEV-287 phase 4); null before the first spawn. */
  hub: HubState | null
  /** Since when the record has had no live process (its creation, or its last process's end); null while one runs.
   * The supervisor tick retires a rung-1/2 record that stays so for PARK_MS (DEV-287 phase 5, AC-12). */
  noProcSince: number | null
}

/** A work-item watch's display name: its slug (always known: from the key, the probe or a line). */
function itemSlug(run: Run): string {
  return run.slug.kind === 'ok' ? run.slug.slug : 'the work item'
}

type Cli = { ok: boolean; reason: string; exe: string | null; version: string | null; features: string[] }

/** DEV-295 phase 7: a prompt raised in answer mode for a race: its key, where it went, and the raise to await. */
type RaceStart = { key: string; baseUrl: string; outcome: Promise<RaiseOutcome | null> }

/** The host-calling operations the session.start hook builds; the other hooks call these. */
type Ops = {
  watch: (runId: string, baseUrl: unknown, lastToken?: string | null) => Promise<Run>
  /** A work-item watch by slug or id (DEV-168); `slug` is the display name when the key is an id. */
  watchWorkItem: (key: string, slug: string | null, baseUrl: unknown, lastToken?: string | null, origin?: WatchOrigin) => Promise<Run>
  /** Auto-watch (DEV-176 AC-7): attach the work item of a run this session drives, once its slug is known. */
  autoAttach: (run: Run) => Promise<void>
  /** Auto-watch (DEV-176 AC-7, TQ-11): watch the work item a DevOrch tool call of this session opened or drove. */
  autoWatchSlug: (slug: string) => Promise<void>
  /** The one non-parking probe that tells a work item id from a run id (TQ-1). */
  probe: (id: string, baseUrl: unknown) => Promise<ProbeOutcome>
  /** Handshake once when the CLI is not known yet, so the features list is current. */
  ensureCli: () => Promise<void>
  /** Stop a watch by its map key, remembering why (`user` when the session asked). */
  unwatch: (key: string, reason?: UnwatchReason) => Promise<void>
  firstSignal: (run: Run) => Promise<void>
  evaluateAll: () => void
  /** A re-watch of a watched run (DEV-279 AC-3): probe the server before the watch reply, never a hand-back (F3). */
  rewatch: (run: Run) => Promise<{ refreshed: boolean; viewMoved: boolean }>
  /** SETTLE_MS after a main-loop turn: probe WAIT or unclaimed run watches, spaced by TURN_PROBE_MIN_MS (AC-14). */
  probeAfterTurn: () => void
  answer: (slug: string, blockerRef: string, text: string) => Promise<string>
  /** The step skill's claim handshake (C1/C4): `claimed` after a CONTINUE fetch, `handback` after apply. */
  claim: (run: Run, action: 'claimed' | 'handback', instructionId: string) => void
  /** A main-loop turn started: it consumes any pending wake (C3, G-18). */
  mainTurnStarted: () => void
  /** `/devorch-status`: set (or flip, `value` null) a view toggle, persist it per user and redraw; returns the reply. */
  setToggle: (toggle: ToggleName, value: boolean | null) => Promise<string>
  /** A main-loop turn started or ended: the idle glyph follows it (AC-5). */
  redraw: () => void
  shutdown: () => Promise<void>
  /** Restart every running watch child so it picks up the new transcript path (DEV-172). */
  respawnWatches: () => void
  /** DEV-282: gate a detected host prompt and, when it passes, raise it in the background (never awaited). DEV-295
   * phase 7: with `wantRace`, and only when raceGate passes, it asks for answer mode and hands back the raise to await
   * (RaceStart); otherwise null, and the hook waits on nothing. */
  raisePrompt: (p: DetectedPrompt, wantRace?: boolean) => RaceStart | null
  /** DEV-295 phase 7: await the raise (bounded) and, for a stored answer mode, race the pane against the web. The
   * decision to return from the hook, or null (the host's dialog decides). Never throws. */
  raceRaised: (start: RaceStart, signal: AbortSignal, prompt: RacePrompt, tool: string | null) => Promise<RaceDecision | null>
  /** DEV-282: send these withdraws in the background (detached, never awaited by a hook). */
  withdrawPrompts: (list: readonly Withdrawal[]) => void
  /** DEV-282: withdraw every prompt this Claude session raised (session end), in the background (never awaited). */
  withdrawSession: (reason: WithdrawReason) => void
  /** DEV-282: the Claude session switched within this load: withdraw what the previous one raised, in the background. */
  promptSessionChanged: (previous: string) => void
  /** DEV-295: the session stopped waiting on a permission prompt: settle detection on the session's own timer. */
  permissionWaitEnded: () => void
}

export const register: Register = (on, options) => {
  registerBand(on)
  const runs = new Map<string, Run>()
  /** The shared `devorch events` child of each base URL (DEV-176 AC-6): at most one per URL, none with no watch. */
  const children = new Map<string, EventsChild>()
  /** Watches that ended and why, newest first, kept in `$.state` with the watched set (AC-10, DEV-188). */
  let unwatchedList: UnwatchedEntry[] = []
  /** Why this session no longer uses the events child (its ready line spoke another protocol, or it exited with a usage
   * error before ready): every watch then runs today's per-watch child (AC-15). Null while events is usable. */
  let eventsOff: string | null = null
  /** Why this session no longer probes run positions (the CLI refused `run wait --seconds 0` with a usage exit), or
   * null while it does (DEV-279 AC-10). */
  let probingOff: string | null = null
  /** Runs whose companion watch is waiting on a re-watch probe: a stale flip then hands back through the reply (F3). */
  const rewatching = new Set<string>()
  /** The last write of each presets file, so a closed child's final write never lands after its successor's. */
  const fileWrites = new Map<string, Promise<void>>()
  /** Children told to close whose process has not exited yet (AC-6: a new child of their base URL waits for them). */
  const closing = new Set<EventsChild>()
  const dispatcher = new EventDispatcher(() => {})
  let ops: Ops | null = null
  let cli: Cli = { ok: false, reason: 'not started', exe: null, version: null, features: [] }
  let stopHookArmed = false
  /** This session's transcript (`classic.SessionStart` transcript_path), for `run watch --capture` (DEV-172). */
  let transcriptPath: string | null = null
  let wakeHealth: WakeHealth = { misses: 0, wakeBroken: false }
  let turnRunning = false
  /** What this session's title is composed from and what the mod last set (DEV-293, hooks/title.ts); closure only. */
  let title = initialTitleState()
  let lastTurnEnd: number | null = null
  /** A VS Code surface, positively detected (start surface, roster or attach): no band draws there, so the plain
   * text goes to `$.ui.status`; everywhere else the status line is cleared (AC-2, AC-7). */
  let vscode = false
  /** apiBase, wake mode and timing knobs: the CLI's resolved view (`devorch config get --json`), refreshed when a
   * settings file changes. The mod computes no precedence (DEV-112 K12); before the first resolve it knows nothing. */
  let settings: Settings = UNRESOLVED
  /** The per-user view toggles (`$.store` key statusView), loaded at session start. */
  let toggles: ViewToggles = DEFAULT_TOGGLES
  /** The duration of the last CLI handshake (`version --json`), ms: the debug strip's rtt before a run call is timed. */
  let handshakeRttMs: number | null = null
  /** The band's right-edge new-version notice (`updateNotice`), refreshed from the install root's files. */
  let updateNoticeText: string | null = null
  /** DEV-282: the prompts this load forwarded. The nonce is per load, so keys never repeat across reloads (AC-33). */
  const prompts = new PromptTracker(newNonce(Math.random, Date.now()))
  /** The Claude session id, from the first classic event that carries one (PreToolUse in a module does not, H7). */
  let promptSessionId: string | null = null
  /** What `$.state` devorch/prompts holds: the session and base URLs this load (or the last one) raised prompts on. */
  let promptsState: PromptsState | null = null
  /** Set once session.start withdrew what an earlier load left open; nothing is raised before (AC-33). */
  let promptsReady = false
  /** DEV-295 phase 6: the recent `tool.check` asks, so a forwarded permission carries a managedRule read from its own
   * verdict (the PermissionRequest payload has no rule source; DEC-11). */
  const checks = new CheckLedger()
  /** DEV-295 phase 6: the session is `waiting` on a permission prompt (session.state); leaving it with no `tool.run`
   * for the one open main-loop permission means the person said no (settle detection, DEC-11). */
  let waitingOnPermission = false
  /** DEV-295 phase 6: how often each tool started on each loop (tool.run, keyed by toolRunKey), so settle detection
   * never reads an allow whose input hash did not match as a deny. */
  const toolRuns = new Map<string, number>()
  /** DEV-295 phase 6: task ids a resolve was sent for, so each prompt is resolved at most once in this load (AC-20). */
  const resolvedTasks = new Set<string>()
  /** DEV-295 phase 6: set at session end, so pending resolve retries stop (they never outlive the session). */
  let resolvesStopped = false
  /** DEV-295 phase 7: the org's answer-back control per base URL (`devorch controls get --json`), with when it was read;
   * `on` null means it could not be told, which counts as off. */
  const answerBack = new Map<string, { on: boolean | null; at: number }>()
  /** DEV-295 phase 7: a race is running (one pane at a time; a second prompt meanwhile is raised inform). */
  let raceBusy = false
  /** DEV-295 phase 7: the running race by task id, aborted when the tracker closes its prompt for any other reason (a
   * native answer, the turn's end or abort, a new prompt typed) or the session ends. */
  const races = new Map<string, AbortController>()
  /** DEV-295 phase 7: what the race's pane shows while it is open (read by its `ui.render` hook). */
  let paneView: PaneView | null = null
  /** Run ids a run watch announced as finished (finishRun, its one writer), newest last, at most MAX_ANNOUNCED: a work
   * item's terminal line arriving after that watch ended is the run watch's, not a second toast (DEC-3). */
  let announcedTerminals: string[] = []
  /** Diagnostics for the status action: the last wake decision and how far the last submit got. */
  const diag: { decision?: { at: number; wake: boolean; reason?: string; why?: string }; submit?: { at: number; stage: string } } = {}

  const now = (): number => Date.now()
  const idleForMs = (): number | null => (lastTurnEnd === null ? null : now() - lastTurnEnd)

  // ---- pure views over the state (no host calls) ----------------------------------------------------------------

  /** The connection of the feed serving a watch: its base URL's shared child's, or its own child's (DEV-287 phase 4). */
  function hubOf(run: Run): HubState | null {
    if (run.viaEvents) return children.get(run.entry.baseUrl)?.hub ?? null
    return run.feedHub
  }

  /** Why the watch is restoring right now, or null while it is served (supervise-core `restoringReason`). */
  function restoringOf(run: Run): string | null {
    return restoringReason({
      rung: run.ladder.rung, hub: hubOf(run), probeFailures: probingOff === null ? run.probeFailures : 0,
      pollFailingSince: run.pollFailingSince, now: now(),
      noProcSince: run.viaEvents ? children.get(run.entry.baseUrl)?.noProcSince ?? null : null,
      rungSince: run.rungSince, lastFeedLineAt: run.lastFeedLineAt,
    })
  }

  function healthOf(run: Run | null): { healthy: boolean; reason?: string } {
    return health({
      pollMode: settings.wakeMode === 'poll', cliOk: cli.ok, cliReason: cli.reason, stopHookArmed,
      wakeBroken: wakeHealth.wakeBroken, rung: run ? run.ladder.rung : null,
      feedStale: run ? run.positionProbe.stale : false,
      restoring: run ? restoringOf(run) : null,
    })
  }

  /** The effective wake policy the skills branch on (`wake.effective`). */
  function wakeOf(run: Run | null): ReturnType<typeof wakePolicy> {
    return wakePolicy(settings.wakeMode, healthOf(run), settings.fallbackWakeupSeconds)
  }

  function statusObject(runId?: string): Record<string, unknown> {
    const asked = runId ? runs.get(runId) ?? null : null
    return {
      ...healthOf(asked),
      wake: wakeOf(asked),
      config: {
        apiBase: settings.apiBase,
        wakeMode: settings.wakeMode,
        fallbackWakeupSeconds: settings.fallbackWakeupSeconds,
        longPollSeconds: settings.longPollSeconds,
        // The two wake switches of a watched work item's reactions (DEV-283, DEC-2).
        wakeOnAnswer: settings.wakeOnAnswer,
        wakeOnRun: settings.wakeOnRun,
        // Where each value came from, as `devorch config get --show-origin` names it.
        origins: settings.resolved || settings.apiBase ? settings.origins : 'unresolved',
        root: settings.root,
        files: settings.files,
        warnings: settings.warnings,
        errors: settings.errors,
      },
      cli: { ok: cli.ok, version: cli.version, path: cli.exe },
      stopHookArmed,
      wakeBroken: wakeHealth.wakeBroken,
      turnRunning,
      idleForMs: idleForMs(),
      lastDecision: diag.decision ?? null,
      lastSubmit: diag.submit ?? null,
      // DEV-176: one events child per base URL, or why the session runs per-watch children; ended watches and why.
      // DEV-287 phase 4: each child's connection (connected, connecting or reconnecting, for how long, last resync).
      events: {
        children: [...children.values()].filter((c) => !c.stopped)
          .map((c) => ({
            baseUrl: c.baseUrl, rung: c.ladder.rung, hub: c.hub ? hubView(c.hub, now()) : null,
            // DEV-287 phase 5: how long the record has had no live process (the supervisor tick retires it at PARK_MS).
            noProcMs: c.noProcSince === null ? null : Math.max(0, now() - c.noProcSince),
          })),
        off: eventsOff,
      },
      unwatched: unwatchedList.map((u) => ({ kind: u.kind, ...(u.kind === 'run' ? { runId: u.id } : { workItem: u.slug ?? u.id }), reason: u.reason, at: u.at })),
      runs: [...runs.values()]
        .filter((r) => !runId || r.key === runId)
        .map((r) => ({
          kind: r.entry.kind,
          origin: originOf(r),
          ...(r.entry.kind === 'workItem' ? { workItem: r.entry.slug } : {}),
          ...runStatus({ runId: r.currentRunId ?? '', baseUrl: r.entry.baseUrl, pendingWake: r.pendingWake, latest: r.latest, ladder: r.ladder, claim: r.claim,
            liveness: { now: now(), lastFeedLineAt: r.lastFeedLineAt, probe: r.positionProbe } }),
          ...(r.currentRunId === null ? { runId: null } : {}),
          // DEV-287 phase 4: the serving feed's connection and why the watch is restoring (null while it is served).
          hub: ((h) => (h ? hubView(h, now()) : null))(hubOf(r)),
          restoring: restoringOf(r),
          healthy: healthOf(r).healthy,
        })),
    }
  }

  function signalFirst(run: Run): void {
    run.sawFirst = true
    for (const resolve of run.firstSignal.splice(0)) resolve()
  }

  // ---- session lifecycle (R1: registration stays out of session.start's awaited path) ---------------------------

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const cwd = e.cwd
    vscode = isVsCodeSurface(e.surface, [])
    const queue: string[] = []
    let pluginRoot = ''
    let dataDir = ''
    /** Names this session's presets files in the shared data folder (DEV-287): its session id once hookEnv answers; a
     * start-time stamp until then, so two sessions never share a file even without one. */
    let sessionTag = now().toString(36)
    let modVersion = '0.0.0-dev'
    let wakeInFlight: string | null = null
    let logLines: string[] = []
    let logBytes = 0
    let logFlush: Timer | null = null

    // ---- logging (D19: ids and timings only) ------------------------------------------------------------------

    function log(runId: string, event: string, extra: Parameters<typeof logLine>[3] = {}): void {
      const line = logLine(now(), runId, event, extra)
      logLines.push(line)
      logBytes += line.length + 1
      if (!dataDir) return
      logFlush ??= $.clock.after(1_000, () => {
        logFlush = null
        void flushLog()
      })
    }

    /** A child's stderr piece, logged by shape only (DEV-279 AC-1): one `stderr` entry per line with its preset id and
     * exception type, never its text, so the next stall names its layer. */
    function logStderr(key: string, text: string): void {
      for (const shape of stderrShapes(text)) log(key, 'stderr', { shape })
    }

    async function flushLog(): Promise<void> {
      if (!dataDir) return
      try {
        if (logBytes > LOG_MAX_BYTES) {
          await $.fs.write(`${dataDir}/companion.log.1`, logLines.join('\n') + '\n')
          logLines = []
          logBytes = 0
        }
        await $.fs.write(`${dataDir}/companion.log`, logLines.join('\n') + (logLines.length ? '\n' : ''))
      } catch {
        // the log is for measurement only; never fail a wake over it
      }
    }

    // ---- status line and the hand-back wake (D6, D7, D16) ------------------------------------------------------

    /** The 1 s clock for the step timer; at most one handle, owned by syncTimer (AC-17). */
    let tick: Timer | null = null
    /** Runs whose slug lookup has been started (one per watch; AC-13). */
    const slugAsked = new WeakSet<Run>()

    /** What the composer sees: no run, work-item or instruction id goes in, so none can come out (AC-1, AC-15). */
    function composeInput(): ComposeInput {
      // A work item whose current run this session also watches as a run shows once, as that run (auto-watch attaches
      // the work item of the run the step skill drives, DEV-176 AC-7).
      const shown = [...runs.values()].filter((r) => !(r.entry.kind === 'workItem' && r.currentRunId !== null && runs.has(r.currentRunId)))
      return {
        runs: shown.map((r) => {
          const p = r.latest ? positionOf(r.latest) : null
          return {
            latest: p,
            ladder: r.ladder,
            slug: r.slug,
            claimedCurrent: claimsCurrent(r.claim, p),
            firstSeenAt: r.step?.at ?? null,
            lastEventAt: r.lastEventAt,
            lastRttMs: r.lastRttMs ?? handshakeRttMs,
            pollIntervalMs: r.ladder.rung === 3 ? settings.longPollSeconds * 1_000 : null,
            pendingWake: r.pendingWake,
          }
        }),
        health: {
          cliOk: cli.ok,
          cliReason: cli.ok ? null : cli.reason,
          stopHookArmed,
          wakeBroken: wakeHealth.wakeBroken,
          pollMode: settings.wakeMode === 'poll',
          updateHint: cli.ok && cli.version ? updateHint(modVersion, cli.version, cli.features) : null,
          settingsHint: settingsHint(settings),
          updateNotice: updateNoticeText,
          lostHint: lostWatchHint(unwatchedList, now()),
          stale: shown.some((r) => r.positionProbe.stale),
        },
        toggles,
        mainTurnActive: turnRunning,
        now: now(),
      }
    }

    /** Render-only: composes from held state and spawns nothing (AC-13). Writes the band atom (drawn above the
     * prompt by band.tsx) and clears `$.ui.status`, except on VS Code, where the plain projection goes there (AC-7). */
    function redraw(): void {
      const input = composeInput()
      const composed = composeStatus(input)
      const row = bandRow(composed)
      void update($, bandAtom, () => row).catch(() => {})
      $.ui.status(statusLineText(composed, vscode))
      syncTimer(timerWanted(input))
    }

    /** Starts the 1 s clock while the timer is wanted and cancels it as soon as it is not (AC-17). */
    function syncTimer(wanted: boolean): void {
      if (wanted && tick === null) tick = $.clock.every(1_000, () => redraw())
      else if (!wanted && tick !== null) {
        tick.cancel()
        tick = null
      }
    }

    function checkHandBack(run: Run): void {
      if (run.entry.kind !== 'run') return // a work-item watch wakes only through evaluateItemWake (TQ-3)
      const runId = run.entry.runId
      const nowHealthy = healthOf(run).healthy
      if (nowHealthy) {
        run.handedBack = false
        return
      }
      if (modWakes(settings.wakeMode) && handBackWake({ reportedHealthy: run.reportedHealthy, nowHealthy, stopHookArmed, handedBack: run.handedBack })) {
        run.handedBack = true
        run.reportedHealthy = false
        $.clock.after(0, () => void submit(runId, 'hand-back', null))
      }
    }

    // ---- the watched set in $.state (D10) ----------------------------------------------------------------------

    async function persist(): Promise<void> {
      const value = {
        runs: [...runs.values()].map((r) => ({
          ...r.entry,
          ...(r.lastToken ? { lastToken: r.lastToken } : {}),
          ...(r.entry.kind === 'workItem' && r.workItemId ? { workItemId: r.workItemId } : {}),
        })),
        unwatched: unwatchedList,
      }
      try {
        await $.state.set({ plugin: 'devorch', key: 'watched' }, value)
      } catch {
        // session state is a convenience for hot reload; the server's position stays authoritative
      }
    }

    // ---- wakes (D2, D3, CC-5, CC-6) ----------------------------------------------------------------------------

    function evaluateAll(): void {
      for (const run of [...runs.values()]) {
        evaluate(run)
        if (run.entry.kind !== 'workItem') continue
        evaluateItemWake(run)
      }
    }

    // ---- a watched work item's reactions (DEV-283): the table decides, this applies ------------------------------

    /** The run ids this session watches as runs (their own watch toasts and wakes for them). */
    function watchedRunIds(): Set<string> {
      const ids = new Set<string>()
      for (const r of runs.values()) if (r.entry.kind === 'run' && !r.stopped) ids.add(r.entry.runId)
      return ids
    }

    /**
     * One input through the reaction table of a work-item watch: a position line (`line`) or the refs a question read
     * found answered (`answered`). It steps the watch's reaction state, shows the table's toasts, logs row ids only and
     * hands a wake request to evaluateItemWake. It runs after the band redraw and the hook dispatch, and a fault in it
     * is logged with a fixed reason, never thrown into the line path (the band and the hooks keep working).
     */
    function applyReactions(run: Run, feed: { line: PlatformEventEnvelope } | { answered: readonly string[] }): void {
      try {
        if (run.stopped || run.entry.kind !== 'workItem') return
        const input: ReactionInput | null = 'line' in feed
          ? positionInputOf(feed.line)
          : { source: 'questions', slug: itemSlug(run), answered: feed.answered }
        if (!input) return
        const env = {
          wakeOnRun: settings.wakeOnRun, wakeOnAnswer: settings.wakeOnAnswer,
          watchedRuns: watchedRunIds(), announcedTerminals: new Set(announcedTerminals),
        }
        const step = reactionStep(run, input, env)
        run.reactions = step.watch.reactions
        const r = step.result
        for (const entry of r.log) log(run.key, 'reaction', entry.change ? { why: `${entry.why} ${entry.change}` } : {})
        for (const text of r.toasts) $.ui.toast(text)
        if (r.wake) {
          run.wakeWanted = mergeWake(run.wakeWanted, r.wake)
          evaluateItemWake(run)
        }
      } catch {
        log(run.key, 'reaction-failed')
      }
    }

    // ---- answered questions: read, then the reaction table (DEV-176 phase 4, AC-1; DEV-283 AC-3) ---------------

    function canReadQuestions(): boolean {
      return cli.ok && cli.features.includes(WORK_ITEM_QUESTIONS_FEATURE)
    }

    /** Read the work item's question list after `delayMs` (a change debounces; a (re)subscribe or resync reads at once). */
    function scheduleQuestionsRead(run: Run, delayMs: number): void {
      if (run.stopped || run.entry.kind !== 'workItem' || !canReadQuestions()) return
      if (run.questionsReading) {
        run.questionsAgain = true
        return
      }
      run.questionsTimer?.cancel()
      run.questionsTimer = $.clock.after(delayMs, () => {
        run.questionsTimer = null
        void readQuestions(run)
      })
    }

    /** One `devorch work-item questions` read: the reducer turns it into answered refs (none on a baseline read). Only
     * refs, statuses and ids come back from the CLI, and only refs reach the toast (CC-4). */
    async function readQuestions(run: Run): Promise<void> {
      const exe = cli.exe
      if (!exe || run.stopped || run.entry.kind !== 'workItem') return
      run.questionsReading = true
      let read: ReturnType<typeof parseQuestionsRead> = null
      try {
        const started = now()
        const r = await $.process.run(questionsArgv(exe, run.workItemId ?? run.entry.key, run.entry.baseUrl), { timeoutMs: QUESTIONS_TIMEOUT_MS })
        run.lastRttMs = now() - started
        read = r.exitCode === 0 ? parseQuestionsRead(r.stdout) : null
        if (!read) log(run.key, 'questions-read-failed', { exitCode: r.exitCode })
      } catch {
        log(run.key, 'questions-read-failed')
      } finally {
        run.questionsReading = false
      }
      if (run.stopped) return
      if (read) {
        const r = questionsAfterRead(run.questions, read)
        run.questions = r.state
        run.readRunId = read.currentRunId
        if (r.answered.length > 0) {
          log(run.key, 'answered', { why: r.answered.join(',') })
          // The answered-toast and answered-wake rows show `<slug>: <ref> answered` and ask for the wake (AC-3).
          applyReactions(run, { answered: r.answered })
        }
      }
      if (run.questionsAgain) {
        run.questionsAgain = false
        scheduleQuestionsRead(run, QUESTIONS_DEBOUNCE_MS)
      }
    }

    /**
     * Wake the session for a work item when a reaction row asked for it (an answered question under
     * `watch.wakeOnAnswer`; a finished run, a cancel or a gate under `watch.wakeOnRun`) and the guards allow it now: a
     * turn or the settle window defers it (turn.complete re-evaluates), anything else drops it (the toast already
     * showed the change). Requests of one watch coalesce into one; the work-item form wins (DEC-3).
     */
    function evaluateItemWake(run: Run): void {
      const want = run.wakeWanted
      if (!want || run.stopped) return
      const currentRunId = want.form === 'run-if-current' ? run.readRunId : run.currentRunId
      const decision = decideWorkItemWake({
        form: want.form,
        modWakes: modWakes(settings.wakeMode),
        stopHookArmed,
        turnRunning,
        idleForMs: idleForMs(),
        wakePending: run.itemWakePending,
        workItemId: run.workItemId,
        currentRunId,
        runWatched: currentRunId !== null && runs.has(currentRunId),
      })
      diag.decision = { at: now(), wake: decision.wake, ...(decision.wake ? { why: want.why } : { reason: decision.reason }) }
      if (decision.wake) {
        run.wakeWanted = null
        run.itemWakePending = true
        const command = decision.command
        $.clock.after(0, () => void submitItemWake(run, command, want))
        $.clock.after(WAKE_EXPIRY_MS, () => {
          run.itemWakePending = false
        })
      } else if (decision.retryInMs !== undefined) {
        $.clock.after(decision.retryInMs, () => evaluateItemWake(run))
      } else if (!turnRunning) {
        run.wakeWanted = null
      }
    }

    async function submitItemWake(run: Run, command: { command: string; args: string }, want: WakeRequest): Promise<void> {
      // `diag.submit` records an item wake as it does a position wake, so `status.lastSubmit` shows it. The
      // run-if-current form is the answer wake's (its texts are unchanged, DEV-283 AC-3).
      const answer = want.form === 'run-if-current'
      const why = want.why
      const stage = answer ? 'answer' : 'item'
      diag.submit = { at: now(), stage: `${stage}: entered` }
      stopHookArmed = await $.fs.exists(`${cwd}/${STOP_HOOK_MARKER}`).catch(() => false)
      if (stopHookArmed || run.stopped || turnRunning) {
        diag.submit = { at: now(), stage: `${stage}: skipped: ${stopHookArmed ? 'stop hook armed' : run.stopped ? 'watch stopped' : 'turn running'}` }
        run.itemWakePending = false
        redraw()
        return
      }
      log(run.key, answer ? 'answer-wake-submitted' : 'item-wake-submitted', { why: `${why} ${command.args.startsWith('--') ? 'work-item' : 'run'}` })
      try {
        diag.submit = { at: now(), stage: `${stage}: command.run called` }
        await $.command.run(command)
        diag.submit = { at: now(), stage: `${stage}: command.run resolved` }
      } catch (err) {
        diag.submit = { at: now(), stage: `${stage}: command.run rejected: ${String(err).slice(0, 200)}` }
        run.itemWakePending = false
        $.ui.toast(answer
          ? 'Could not wake the session for the answer; run /devorch:step yourself'
          : `Could not wake the session for ${itemSlug(run)}; run /devorch:step yourself`)
        log(run.key, answer ? 'answer-wake-rejected' : 'item-wake-rejected')
      }
    }

    function evaluate(run: Run): void {
      // A work-item position updates the band and feeds the reaction table; its wakes go through evaluateItemWake only
      // (TQ-3, AC-14, G-22, DEV-283 AC-15).
      if (run.stopped || run.entry.kind !== 'run') return
      const runId = run.entry.runId
      const decision = decideWake({
        watchedRunId: runId,
        turnRunning,
        idleForMs: idleForMs(),
        stopHookArmed,
        wakePending: run.pendingWake,
        latest: run.latest,
        modWakes: modWakes(settings.wakeMode),
        ownClaim: run.claim.claimedInstructionId,
        submittedForToken: run.claim.submittedForToken,
      })
      diag.decision = { at: now(), wake: decision.wake, ...(decision.wake ? { why: decision.why } : { reason: decision.reason }) }
      if (decision.wake) {
        if (wakeInFlight && wakeInFlight !== runId) {
          if (!queue.includes(runId)) queue.push(runId)
          return
        }
        const why = decision.why
        run.wakeQueued = true
        $.clock.after(0, () => void submit(runId, 'wake', why))
      } else if (decision.retryInMs !== undefined) {
        $.clock.after(decision.retryInMs, () => evaluate(run))
      }
    }

    async function submit(runId: string, why: 'wake' | 'hand-back', wakeWhy: string | null): Promise<void> {
      const run = runs.get(runId)
      if (!run || run.entry.kind !== 'run') return
      // A wake already on its way fires the step skill, which reads the new wake.effective itself: a hand-back from
      // the same moment (a probe that ingested a moved position and set stale) would only fire it twice (DEV-279).
      if (why === 'hand-back' && (run.pendingWake || run.wakeQueued)) {
        // Undo checkHandBack's latch: if that wake expires or is rejected, the next checkHandBack hands back then.
        run.handedBack = false
        run.reportedHealthy = true
        diag.submit = { at: now(), stage: 'skipped: hand-back behind a wake' }
        log(runId, 'hand-back-skipped', { token: run.lastToken })
        return
      }
      diag.submit = { at: now(), stage: 'entered' }
      stopHookArmed = await $.fs.exists(`${cwd}/${STOP_HOOK_MARKER}`).catch(() => false)
      diag.submit = { at: now(), stage: 'marker-checked' }
      // From here to pendingWake no await runs, so the queued flag hands over without a gap.
      if (why === 'wake') run.wakeQueued = false
      if (stopHookArmed) {
        redraw()
        return
      }
      if (why === 'wake') {
        if (run.pendingWake || turnRunning) {
          diag.submit = { at: now(), stage: run.pendingWake ? 'skipped: pending' : 'skipped: turn running' }
          return
        }
        run.pendingWake = true
        // One submit per unchanged position (AC-6): an expiry re-evaluation of this token refuses (G-17).
        run.claim = afterWakeSubmitted(run.claim, run.latest ? tokenOf(run.latest) : run.lastToken)
        run.expiry?.cancel()
        run.expiry = $.clock.after(WAKE_EXPIRY_MS, () => onWakeExpired(run))
      }
      wakeInFlight = runId
      log(runId, why === 'wake' ? 'wake-submitted' : 'hand-back-submitted', { token: run.lastToken, ...(wakeWhy ? { why: wakeWhy } : {}) })
      try {
        // The plugin's step skill (/devorch:step); the host rejects it if the skill is not loaded.
        diag.submit = { at: now(), stage: 'command.run called' }
        await $.command.run(wakeCommand(runId))
        diag.submit = { at: now(), stage: 'command.run resolved' }
      } catch (err) {
        diag.submit = { at: now(), stage: `command.run rejected: ${String(err).slice(0, 200)}` }
        // Rejected (unknown name, busy, past a Stop): the wake mechanism is broken for this build, so the skill's
        // own ScheduleWakeup must own the wake (D6). Spike rows TQ-3/TQ-12 decide whether a different path exists.
        run.pendingWake = false
        run.expiry?.cancel()
        wakeHealth = { ...wakeHealth, wakeBroken: true }
        $.ui.toast('Could not wake the session; the step skill keeps its own wakeup')
        log(runId, 'wake-rejected')
        redraw()
        for (const r of runs.values()) checkHandBack(r)
      } finally {
        if (wakeInFlight === runId) wakeInFlight = null
        const nextRunId = queue.shift()
        const queued = nextRunId ? runs.get(nextRunId) : undefined
        if (queued) evaluate(queued)
      }
    }

    function onWakeExpired(run: Run): void {
      if (!run.pendingWake || run.stopped) return
      run.pendingWake = false
      run.expiry = null
      const r = afterWakeExpired(wakeHealth)
      wakeHealth = { misses: r.misses, wakeBroken: r.wakeBroken }
      $.ui.toast(r.toast)
      log(run.key, 'wake-expired')
      redraw()
      if (r.reevaluate) evaluate(run)
      checkHandBack(run)
    }

    // ---- the position probe (DEV-279 phase 2): decisions in probe.ts, effects here --------------------------------

    function probeEligible(run: Run): boolean {
      return probeTrigger({ kind: run.entry.kind, rung: run.ladder.rung, features: cli.features, disabled: probingOff !== null || !cli.ok, stopped: run.stopped })
    }

    /** (Re)arm the run's silence timer: STALE_PROBE_MS after the last feed line or probe, probe the server; only
     * RETRY_PROBE_MS after a failed probe or while the run's feed is reconnecting (DEV-287 phase 4), so a run is re-read
     * soon after the API returns. Only the live Run of a run watch gets one; stop() cancels it. An ineligible run (rung
     * 3 or 4 for now) just re-arms. */
    function armProbeTimer(run: Run): void {
      run.probeTimer?.cancel()
      run.probeTimer = null
      if (run.stopped || run.entry.kind !== 'run' || probingOff !== null || runs.get(run.key) !== run) return
      const delayMs = probeEligible(run)
        ? nextProbeDelayMs({ lastProbeFailed: run.probeFailures > 0, feedReconnecting: hubTroubled(hubOf(run), now()) })
        : STALE_PROBE_MS
      run.probeTimer = $.clock.after(delayMs, () => {
        run.probeTimer = null
        if (probeEligible(run)) void probeNow(run, 'silence')
        else armProbeTimer(run)
      })
    }

    /** A feed line arrived for the run at `at`: it re-arms a stale view (F1) and restarts the silence timer. */
    function feedAlive(run: Run, at: number): void {
      if (run.entry.kind !== 'run') return
      rearm(run, at, 'feed line')
      armProbeTimer(run)
    }

    /** The feed showed it is re-armed at `at` (F1, AC-11): clear a stale view marked before it. `inclusive`: a per-run
     * child spawned in the same millisecond as the stale flag counts (its respawn was requested by that probe). */
    function rearm(run: Run, at: number, signal: string, inclusive = false): void {
      const cleared = afterRearm(run.positionProbe, at, inclusive)
      if (!cleared) return
      run.positionProbe = cleared
      log(run.key, 'stale', { why: `clear: ${signal}` })
      redraw()
      checkHandBack(run)
    }

    /**
     * A re-watch of a watched run (AC-3, TQ-3): probe the server before the watch reply, at most
     * POSITION_PROBE_TIMEOUT_MS (the probe process carries that timeout; a probe already in flight is joined). A moved
     * position is ingested (and evaluated) before this resolves. Never a hand-back (F3): the caller's reply reports
     * health. `refreshed` false when the probe failed or the watch is not probed (rung 3 or 4, an older CLI).
     */
    async function rewatch(run: Run): Promise<{ refreshed: boolean; viewMoved: boolean }> {
      if (run.entry.kind !== 'run') return rewatchFields(null)
      rewatching.add(run.key)
      try {
        return rewatchFields(await probeNow(run, 'rewatch'))
      } catch {
        return rewatchFields(null)
      } finally {
        rewatching.delete(run.key)
      }
    }

    /**
     * SETTLE_MS after a main-loop turn ended (AC-14, TQ-6): probe each run watch whose view is a WAIT or that the
     * session holds no claim on, unless its last conclusive probe or feed line is under TURN_PROBE_MIN_MS old (F6). Called
     * from the turn.complete timer, never inside the hook; each probe runs in the background.
     */
    function probeAfterTurn(): void {
      const t = now()
      for (const run of [...runs.values()]) {
        if (run.entry.kind !== 'run' || run.stopped || run.probeInFlight || !probeEligible(run)) continue
        const p = run.latest ? positionOf(run.latest) : null
        const due = turnProbeDue({
          control: p?.control ?? null,
          claimed: run.claim.claimedInstructionId !== null,
          now: t,
          lastConclusiveAt: run.lastConclusiveProbeAt,
          lastFeedLineAt: run.lastFeedLineAt,
        })
        if (due) void probeNow(run, 'turn-end')
      }
    }

    /** One probe per run at a time (AC-13): a second trigger joins the one in flight. */
    function probeNow(run: Run, why: ProbeWhy): Promise<PositionProbeOutcome | null> {
      if (run.probeInFlight) return run.probeInFlight
      if (!probeEligible(run)) return Promise.resolve(null)
      const p: Promise<PositionProbeOutcome | null> = runProbe(run, why).finally(() => {
        if (run.probeInFlight === p) run.probeInFlight = null
      })
      run.probeInFlight = p
      return p
    }

    /** When a probe last respawned the feed that serves the run: its base URL's shared child, or its own child. */
    function feedRespawnAt(run: Run): number | null {
      return run.viaEvents ? (children.get(run.entry.baseUrl)?.probeRespawnAt ?? null) : run.probeRespawnAt
    }

    /** Ask the feed that serves the run to restart (the respawn flag makes its exit a planned restart, not a death), at
     * most once per STALE_PROBE_MS per child (AC-13, G-17). A shared child's respawn rewrites the presets file first, so
     * the run's preset starts from the token the probe just ingested. */
    function respawnFeed(run: Run): void {
      const t = now()
      if (run.viaEvents) {
        const child = children.get(run.entry.baseUrl)
        if (!child || child.stopped || !child.proc || !canRespawnFeed(child.probeRespawnAt, t)) return
        child.probeRespawnAt = t
        child.respawn = true
        log('events', 'respawn-requested', { why: `probe ${child.baseUrl}` })
        void child.proc.return(undefined).catch(() => {})
        return
      }
      if (!run.child || !canRespawnFeed(run.probeRespawnAt, t)) return
      run.probeRespawnAt = t
      run.respawn = true
      log(run.key, 'respawn-requested', { why: 'probe' })
      void run.child.return(undefined).catch(() => {})
    }

    /**
     * One position probe (decisions 2 and 3): a one-shot `run wait --seconds 0`, classified against the view, then
     * ingest (a mismatch: the due wake fires even under push), respawn, and the stale flag with its single hand-back.
     * The result applies only to the same live Run (F6): an unwatch or a new watch during the probe drops it.
     */
    async function runProbe(run: Run, why: ProbeWhy): Promise<PositionProbeOutcome | null> {
      const exe = cli.exe
      if (!exe || run.entry.kind !== 'run') return null
      const runId = run.entry.runId
      const startedAt = now()
      run.positionProbe = { ...run.positionProbe, inFlight: true }
      let exitCode: number | null = null
      let stdout = ''
      try {
        const r = await $.process.run(positionProbeArgv(exe, runId, run.entry.baseUrl), { timeoutMs: POSITION_PROBE_TIMEOUT_MS })
        exitCode = r.exitCode
        stdout = r.stdout
      } catch {
        exitCode = null // could not start, or the timeout killed it
      }
      const rttMs = now() - startedAt
      if (run.stopped || runs.get(run.key) !== run) return null
      run.lastRttMs = rttMs
      const c = classifyProbe({ exitCode, stdout, startedAt, lastFeedLineAt: run.lastFeedLineAt, viewToken: run.lastToken, runId })
      if (c.usage && probingOff === null) {
        probingOff = `devorch run wait exited ${exitCode} (usage)`
        log(run.key, 'probe-off', { exitCode })
      }
      const r = afterProbe(run.positionProbe, c.outcome, { now: now(), feedRespawnAt: feedRespawnAt(run) })
      run.positionProbe = r.state
      // DEV-287 phase 4: failed probes in a row are a restoring signal; any reading of the server clears it.
      run.probeFailures = c.outcome === 'failed' ? run.probeFailures + 1 : 0
      if (isConclusive(c.outcome)) run.lastConclusiveProbeAt = r.state.at
      log(run.key, 'probe', { why: `${why} ${c.outcome}`, token: c.token, rttMs, ...(exitCode !== 0 ? { exitCode } : {}) })
      if (r.ingest && c.envelope) await onEnvelope(run, c.envelope, 'probe')
      if (run.stopped || runs.get(run.key) !== run) return c.outcome
      if (r.respawn) respawnFeed(run)
      redraw()
      if (r.staleSet) {
        log(run.key, 'stale', { why: 'set' })
        // F3: a re-watch waiting on this probe reports the flip in its own reply (healthy false, wake.effective), so
        // it submits no hand-back wake; the reply marks the run as reported unhealthy.
        if (why !== 'rewatch' && !rewatching.has(run.key)) checkHandBack(run)
      }
      watchRestoring()
      armProbeTimer(run)
      return c.outcome
    }

    // ---- the feed's connection and the restoring state (DEV-287 phase 4): decisions in supervise-core.ts ------------

    /** The restoring check's next pass, armed while any watch is restoring or might start to. */
    let restoringTimer: Timer | null = null

    /** A shared child's output said `signal`: update its connection state and act on a change. */
    function childHub(child: EventsChild, signal: HubSignal): void {
      if (!child.hub) return
      const was = hubTroubled(child.hub, now())
      child.hub = hubAfter(child.hub, signal, now())
      hubChanged('events', attachedRuns(child), was, hubTroubled(child.hub, now()), child.baseUrl)
    }

    /** A run's own watch child's output said `signal`. */
    function ownHub(run: Run, signal: HubSignal): void {
      if (!run.feedHub) return
      const was = hubTroubled(run.feedHub, now())
      run.feedHub = hubAfter(run.feedHub, signal, now())
      hubChanged(run.key, [run], was, hubTroubled(run.feedHub, now()), run.entry.baseUrl)
    }

    /** A feed started or stopped reconnecting: log it, re-probe its run watches soon (the steer's 15-30 s re-probe), and
     * run the restoring check. */
    function hubChanged(key: string, served: Run[], was: boolean, is: boolean, baseUrl: string): void {
      if (was === is) {
        if (is) watchRestoring()
        return
      }
      log(key, 'hub', { why: `${is ? 'reconnecting' : 'connected'} ${baseUrl}` })
      if (is) for (const r of served) armProbeTimer(r)
      watchRestoring()
    }

    /** Whether a watch may be restoring soon: its feed is not connected, a probe failed, or its polls fail. */
    function restoringPending(run: Run): boolean {
      const h = hubOf(run)
      return (h !== null && hubView(h, now()).state !== 'connected') || run.probeFailures > 0 || run.pollFailingSince !== null ||
        run.ladder.rung === 2 || (run.viaEvents && (children.get(run.entry.baseUrl)?.noProcSince ?? null) !== null)
    }

    /**
     * The restoring check (AC-3): health is computed on every status read, and this pass adds the edges. A watch that
     * starts restoring toasts once and hands the wake back once (checkHandBack); one that is served again toasts once
     * more. The pass re-arms every RESTORING_TICK_MS while any watch is restoring or may start to.
     */
    function watchRestoring(): void {
      let pending = false
      for (const run of [...runs.values()]) {
        if (run.stopped) continue
        const why = restoringOf(run)
        if (why !== null && !run.restoringToasted) {
          run.restoringToasted = true
          log(run.key, 'restoring', { why })
          $.ui.toast(runToastText(run.slug, `watch restoring (${why}); the wake falls back`))
          redraw()
          if (!rewatching.has(run.key)) checkHandBack(run)
        } else if (why === null && run.restoringToasted) {
          run.restoringToasted = false
          log(run.key, 'restored')
          $.ui.toast(runToastText(run.slug, 'watch restored'))
          redraw()
          checkHandBack(run)
        }
        if (why !== null || restoringPending(run)) pending = true
      }
      restoringTimer?.cancel()
      restoringTimer = null
      if (pending) {
        restoringTimer = $.clock.after(RESTORING_TICK_MS, () => {
          restoringTimer = null
          watchRestoring()
        })
      }
    }

    // ---- one line from the CLI ---------------------------------------------------------------------------------

    async function onLine(run: Run, line: string): Promise<void> {
      const envelope = parseEnvelope(line)
      if (!envelope || run.stopped) return
      return onEnvelope(run, envelope, 'feed')
    }

    /** One envelope of a watch, from its own child's line or from a position line of the shared events child (the
     * same envelope bytes either way, so the band, claims and wakes behave as before). `source` says whether it came
     * from the feed or from a position probe (DEV-279): only a feed line stamps `lastFeedLineAt`, before dedupe, so a
     * repeated token still counts as the feed being alive. */
    async function onEnvelope(run: Run, envelope: PlatformEventEnvelope, source: 'feed' | 'probe'): Promise<void> {
      if (run.stopped) return
      run.lastEventAt = now()
      if (source === 'feed') {
        run.lastFeedLineAt = run.lastEventAt
        feedAlive(run, run.lastFeedLineAt)
      }
      if (run.entry.kind === 'workItem') return onWorkItemEnvelope(run, envelope)
      const d = dedupe(run.lastToken, envelope)
      if (!d.dispatch) return
      if (d.lastToken !== run.lastToken) {
        run.lastToken = d.lastToken
        void persist()
      }
      log(run.key, 'line', { token: tokenOf(envelope), rung: run.ladder.rung })
      signalFirst(run)

      let terminal: 'none' | 'seen' | 'wake' = 'none'
      const p = positionOf(envelope)
      if (p) {
        run.latest = envelope
        run.step = nextStepClock(run.step, p, now())
        // X1: the same-token memory survives only an unchanged token; a pending claim anchor adopts the own lease.
        run.claim = afterPositionLine(run.claim, envelope)
        if (run.pendingWake && clearsPendingWake(envelope)) {
          run.pendingWake = false
          run.expiry?.cancel()
          run.expiry = null
          wakeHealth = afterWakeClaimed(wakeHealth)
          log(run.key, 'wake-claimed', { token: run.lastToken })
        }
        terminal = terminalAction(envelope, turnRunning, idleForMs())
      }
      redraw()
      // F2 (AC-12): a probe's envelope starts the handlers without waiting for them, so a handler that never resolves
      // cannot hold back the wake the probe found; a feed line keeps today's order.
      if (source === 'probe') void dispatcher.dispatch(envelope).catch(() => {})
      else await dispatcher.dispatch(envelope)
      if (terminal === 'seen') return finishRun(run)
      evaluate(run)
      // A run watch child exits 0 after its terminal line and the watch ends then; the shared child keeps running, so
      // the same ending is scheduled here, after the wake evaluate() may have queued (that runs first, at 0 ms too).
      if (run.viaEvents && isTerminal(envelope)) $.clock.after(0, () => void finishRun(run))
    }

    /** The run ended: toast it and stop watching, as after a run watch child's exit 0. The run id is announced first,
     * so its work item's terminal line, whichever order it arrives in, is the run watch's and not a second toast. */
    async function finishRun(run: Run): Promise<void> {
      if (run.stopped) return
      if (run.entry.kind === 'run') announcedTerminals = announceTerminal(announcedTerminals, run.entry.runId)
      $.ui.toast(finishedToastText(await settledSlug(run), run.latest ? positionOf(run.latest) : null))
      await unwatch(run.key, 'finished')
    }

    /**
     * One line of a work-item watch (DEV-168): the pure reducer decides; this only applies it. The current run's
     * position feeds the band like a run watch's; a run going terminal is just a position (the watch keeps
     * following the item); archived ends the watch with a slug toast. After the redraw and the hook dispatch the line
     * feeds the reaction table (DEV-283), whose toasts and wake requests applyReactions applies; this path itself
     * submits nothing, claims nothing and runs no run context.
     */
    async function onWorkItemEnvelope(run: Run, envelope: PlatformEventEnvelope): Promise<void> {
      if (run.entry.kind !== 'workItem') return
      // A new or restarted watch records its first line silently, even one whose token it already holds (DEC-4).
      if (run.reactions === null) run.reactions = baselineOf(run, envelope)
      const a = onWorkItemLine({ runId: run.currentRunId, lastToken: run.lastToken }, envelope)
      if (a.kind === 'skip') return
      run.lastToken = a.token
      // The first line names the item's ExternalId: its question and lifecycle keys can be subscribed now (phase 4).
      const learnedId = run.workItemId !== a.workItemId
      run.workItemId = a.workItemId
      if (learnedId && run.viaEvents) syncPresetsOf(run)
      if (run.entry.slug !== a.slug) run.entry = { ...run.entry, slug: a.slug }
      run.slug = { kind: 'ok', slug: a.slug }
      void persist()
      log(run.key, 'line', { token: a.token, rung: run.ladder.rung })
      signalFirst(run)
      if (a.runSwitched) onRunSwitch(run)
      const runMoved = run.currentRunId !== a.runId
      run.currentRunId = a.runId
      // On the shared child the work item's current run is a run.position preset too (capture, local hooks): a new
      // current run rewrites the presets file, which unsubscribes the old run and presets the new one (G-24).
      if (runMoved && run.viaEvents) syncPresetsOf(run)
      run.latest = a.latest
      run.step = nextStepClock(run.step, a.latest ? positionOf(a.latest) : null, now())
      redraw()
      // The hook gets the same run.position envelope the band reads (none with no current run), never the
      // work-item.position line, so a work-item watch looks to it exactly like a run watch.
      if (a.latest) await dispatcher.dispatch(a.latest)
      if (a.toast) $.ui.toast(a.toast)
      applyReactions(run, { line: envelope })
      // A finished run keeps its item watched: the band shows it done, as a record of what this session worked on.
      if (a.unwatch) await unwatch(run.key, 'archived')
    }

    /** The one place a work-item watch moves to a new run (AC-1, G-16): the band row starts over on the new run (its
     * step clock and any per-run session state are dropped); the reducer's toast names the slug. */
    function onRunSwitch(run: Run): void {
      run.step = null
      run.claim = NO_CLAIM
      run.pendingWake = false
      run.expiry?.cancel()
      run.expiry = null
      log(run.key, 'run-switch')
    }

    // ---- the source ladder (D4, D5) ----------------------------------------------------------------------------

    function setLadder(run: Run, ladder: LadderState): void {
      const before = run.ladder.rung
      run.ladder = ladder
      if (ladder.rung !== before) {
        run.rungSince = now()
        log(run.key, 'rung', { rung: ladder.rung })
        if (ladder.rung >= 3) $.ui.toast(runToastText(run.slug, ladder.reason))
      }
      redraw()
      checkHandBack(run)
    }

    /** Start (or restart) a watch's source: a set of presets on its base URL's shared events child when the CLI offers
     * it (DEV-176 AC-6), else today's per-watch child (AC-15). */
    async function superviseWatch(run: Run): Promise<void> {
      if (!cli.exe) return offline(run)
      if (eventsUsable()) return attach(run)
      run.viaEvents = false
      while (!run.stopped && (run.ladder.rung === 1 || run.ladder.rung === 2)) {
        // Read per spawn: a re-handshake after exit 79 may have resolved a different executable.
        const exe = cli.exe
        if (!exe) return offline(run)
        const heal = $.clock.after(HEAL_MS, () => setLadder(run, afterHealthyChild(run.ladder)))
        let code: number | null = null
        try {
          // Agent telemetry capture (DEV-172) rides run watches only: a work-item watch has no session transcript of its own.
          // A work-item watch is seeded with no token until it has reaction state, so its baseline line always comes;
          // a respawn with state seeds its last token, so the child writes only what changed, which the table reports.
          const argv = run.entry.kind === 'run'
            ? watchArgv(exe, run.entry.runId, run.entry.baseUrl, run.lastToken, captureArg(cli.features, transcriptPath))
            : workItemWatchArgv(exe, run.entry.key, run.entry.baseUrl, seedSince(run, run.lastToken), settings.watchTransport)
          const child = $.process.spawn({ argv })
          run.child = child
          log(run.key, 'spawn', { rung: run.ladder.rung })
          // DEV-287 phase 4: a per-watch child writes no ready line, so it counts as connected from its spawn until a
          // trouble line on its stderr says otherwise.
          run.feedHub = hubAfter(hubSpawned(now(), run.feedHub), 'ready', now())
          // F1 (AC-11): a run's own child spawned after its view went stale is the feed re-armed.
          if (run.entry.kind === 'run') rearm(run, now(), 'spawn', true)
          const splitter = new LineSplitter()
          for (;;) {
            const piece = await child.next()
            if (piece.done) {
              code = piece.value.code
              break
            }
            if (piece.value.stream !== 'stdout') {
              logStderr(run.key, piece.value.text)
              if (hasTroubleLine(piece.value.text)) ownHub(run, 'trouble')
              continue
            }
            for (const line of splitter.push(piece.value.text)) {
              ownHub(run, 'line')
              await onLine(run, line)
            }
          }
          for (const line of splitter.flush()) await onLine(run, line)
        } catch {
          code = null // could not start, or killed
        } finally {
          heal.cancel()
          run.child = null
        }
        if (run.stopped) return
        if (run.respawn) {
          // Restarted on purpose for a new transcript path: not a death, so no rung change and no restart spent.
          run.respawn = false
          log(run.key, 'respawn', { rung: run.ladder.rung })
          continue
        }
        log(run.key, 'exit', { exitCode: code, rung: run.ladder.rung })
        signalFirst(run)
        const before = run.ladder
        if (run.entry.kind === 'workItem') {
          // 66: deleted or not in the active workspace; 0: archived. Both stop the watch with a slug toast (AC-14).
          const after = afterWorkItemExit(before, code, run.entry.slug, now())
          if (after.unwatch) {
            $.ui.toast(after.toast)
            await unwatch(run.key, code === 66 ? 'not-found' : 'child-exit')
            return
          }
          setLadder(run, after.ladder)
        } else {
          // Through finishRun, so the run id is announced before the toast and its work item's terminal line is not a
          // second toast or wake (as on the shared events child).
          if (code === 0) return finishRun(run)
          setLadder(run, afterWatchExit(before, code, now()))
        }
        if (isFreeUpdateRespawn(before, run.ladder, code)) {
          // DEV-167 A6: devorch was updated. Re-handshake (version, features, band), then respawn at once through the
          // launcher, which now runs the new version; --since keeps the position (run.lastToken). A run watch and a
          // work-item watch (DEV-168 AC-14) restart the same way.
          await handshake()
          if (!cli.ok) return offline(run)
          continue
        }
        if (run.ladder.rung === 2) await $.clock.sleep(respawnDelayMs(run.ladder.restarts)).catch(() => {})
      }
      if (run.stopped) return
      if (run.ladder.rung === 3) return pollLoop(run)
      return offline(run)
    }

    /** Rung 3: sequential one-shot long-polls; retries the watch child every 10 minutes (D4, D5). */
    async function pollLoop(run: Run): Promise<void> {
      const exe = cli.exe
      if (!exe) return offline(run)
      run.retryWatch = false
      run.retry?.cancel()
      run.retry = $.clock.after(HEAL_MS, () => {
        run.retryWatch = true
      })
      let failures = 0
      run.pollFailingSince = null
      while (!run.stopped && run.ladder.rung === 3) {
        let exitCode = 75
        let stdout = ''
        try {
          const argv = run.entry.kind === 'run'
            ? waitArgv(exe, run.entry.runId, run.entry.baseUrl, run.lastToken, settings.longPollSeconds)
            : workItemWaitArgv(exe, run.entry.key, run.entry.baseUrl, seedSince(run, run.lastToken), settings.longPollSeconds)
          const started = now()
          const r = await $.process.run(argv, { timeoutMs: pollTimeoutMs(settings.longPollSeconds) })
          run.lastRttMs = now() - started
          exitCode = r.exitCode
          stdout = r.stdout
        } catch {
          exitCode = 75 // could not start or timed out: treat as transport
        }
        if (run.stopped) return
        signalFirst(run)
        if (run.entry.kind === 'workItem' && exitCode === 66) {
          $.ui.toast(workItemToastText(itemSlug(run), 'not-found'))
          await unwatch(run.key, 'not-found')
          return
        }
        const outcome = afterPoll(exitCode, failures)
        if (outcome.kind === 'line') {
          failures = 0
          // DEV-287 phase 4: a poll that answered ends a failing stretch (the restoring check sees it on its next pass).
          run.pollFailingSince = null
          for (const line of new LineSplitter().push(stdout + '\n')) await onLine(run, line)
        } else if (outcome.kind === 'retry') {
          failures = outcome.failures
          if (run.pollFailingSince === null) {
            run.pollFailingSince = now()
            watchRestoring()
          }
          await $.clock.sleep(outcome.delayMs).catch(() => {})
        } else if (outcome.kind === 'offline') {
          setLadder(run, { rung: 4, restarts: run.ladder.restarts, reason: outcome.reason })
          return offline(run)
        }
        if (run.retryWatch) {
          run.retry?.cancel()
          run.retry = null
          setLadder(run, { rung: 1, restarts: 0, reason: 'retrying the watch child' })
          return superviseWatch(run)
        }
      }
    }

    // ---- the shared events child, one per base URL (DEV-176 phase 3) ---------------------------------------------

    /** The session can run watches on a shared events child: the CLI offers it, the transport is realtime, the plugin
     * data folder (where the presets file lives) is known, and no child of this session fell back (AC-15). */
    function eventsUsable(): boolean {
      return eventsOff === null && dataDir !== '' && cli.ok && canUseEvents(cli.features, settings.watchTransport, settings.eventsEnabled)
    }

    /** The watches a child carries right now. */
    function attachedRuns(child: EventsChild): Run[] {
      return [...runs.values()].filter((r) => r.viaEvents && !r.stopped && r.entry.baseUrl === child.baseUrl)
    }

    function presetSourceOf(r: Run): PresetSource {
      return r.entry.kind === 'run'
        ? { kind: 'run', runId: r.entry.runId, lastToken: r.lastToken }
        // A work-item preset is seeded with no token until the watch has reaction state, so the CLI writes the current
        // line and the baseline always arrives (DEC-4: it writes a line only when the token moved from `since`).
        : { kind: 'workItem', key: r.entry.key, currentRunId: r.currentRunId, lastToken: seedSince(r, r.lastToken), workItemId: r.workItemId, questions: canReadQuestions() }
    }

    /** Write the child's presets file when its set changed (`force`: always, before a spawn, so each preset is seeded
     * with its watch's current token). Writes are chained, so the file always ends at the last set computed. The file
     * also lists each watched work item's question and lifecycle subscriptions (DEV-176 phase 4). */
    function writePresets(child: EventsChild, force = false): Promise<void> {
      // A watch being re-armed is held out of the file (DEV-287 AC-15), so the add-back is a change the CLI applies.
      const sources = attachedRuns(child).filter((r) => !r.rearmSuppressed).map(presetSourceOf)
      const specs = desiredPresets(sources)
      const subscriptions = desiredSubscriptions(sources)
      const sig = presetsSignature(specs, subscriptions)
      if (!force && sig === child.written) return child.writing
      child.written = sig
      return writeFile(child, presetsFileText(specs, false, subscriptions), (ok) => afterPresetsWrite(child, sig, ok))
    }

    /** One write of a child's presets file, after every earlier write of that file (of this child or a closed one).
     * `done` hears whether this write landed. */
    function writeFile(child: EventsChild, text: string, done?: (ok: boolean) => void): Promise<void> {
      const before = fileWrites.get(child.file) ?? Promise.resolve()
      const write = before
        .then(() => $.fs.write(child.file, text))
        .then(() => done?.(true), () => {
          log('-', 'presets-write-failed', { why: child.baseUrl })
          done?.(false)
        })
      fileWrites.set(child.file, write)
      child.writing = write
      return write
    }

    /**
     * A presets write landed or failed (AC-10: a watch change is never dropped silently). A failure forgets the
     * signature, so the next write is not skipped as unchanged, and retries with backoff until a write lands; past
     * PRESETS_REPORT_AFTER failures the session is told once, and told again when the watches are back.
     */
    function afterPresetsWrite(child: EventsChild, sig: string, ok: boolean): void {
      if (ok) {
        if (child.writeFailures >= PRESETS_REPORT_AFTER) $.ui.toast(presetsWriteToastText(child.baseUrl, 'restored'))
        child.writeFailures = 0
        return
      }
      if (child.written === sig) child.written = null
      if (child.stopped) return
      child.writeFailures++
      if (child.writeFailures === PRESETS_REPORT_AFTER) $.ui.toast(presetsWriteToastText(child.baseUrl, 'failing'))
      child.writeRetry?.cancel()
      child.writeRetry = $.clock.after(presetsRetryDelayMs(child.writeFailures), () => {
        child.writeRetry = null
        if (!child.stopped) void writePresets(child)
      })
    }

    /** A watch's set changed on its child (a work item's run switch): rewrite the presets file. */
    function syncPresetsOf(run: Run): void {
      const child = children.get(run.entry.baseUrl)
      if (child && !child.stopped) void writePresets(child)
    }

    /** Put a watch on its base URL's child, starting the child when there is none: watching more items never starts
     * another process (AC-6, G-7). The watch shares the child's ladder. */
    function attach(run: Run): void {
      run.viaEvents = true
      const baseUrl = run.entry.baseUrl
      let child = children.get(baseUrl)
      if (child && !child.stopped) {
        if (run.ladder.rung !== child.ladder.rung) run.rungSince = now()
        run.ladder = child.ladder
        void writePresets(child)
        redraw()
        return
      }
      child = {
        baseUrl, file: presetsFilePath(dataDir, baseUrl, sessionTag), ladder: { rung: 1, restarts: 0, reason: 'watching' }, proc: null,
        band: INITIAL_BAND, everReady: false, respawn: false, stopped: false, written: null, writing: Promise.resolve(),
        writeFailures: 0, writeRetry: null, probeRespawnAt: null, heal: null, hub: null, noProcSince: now(),
      }
      children.set(baseUrl, child)
      if (run.ladder.rung !== child.ladder.rung) run.rungSince = now()
      run.ladder = child.ladder
      redraw()
      void superviseChild(child)
    }

    /** The child's ladder moved: every watch it carries shows the same rung (and toasts as a watch child did). */
    function setChildLadder(child: EventsChild, ladder: LadderState): void {
      child.ladder = ladder
      for (const r of attachedRuns(child)) setLadder(r, ladder)
    }

    /**
     * The shared child's life: the watch ladder of `superviseWatch`, once per base URL. Every (re)spawn first writes the
     * whole presets file, so a restarted child replays every watch (the registry replay) and its resync makes each
     * preset re-read. 79 re-handshakes and respawns at once; 75, a crash or a kill climbs rung 2 with backoff. A usage
     * exit before the first ready line, or a ready line of another protocol, means this CLI's events is not the one this
     * mod speaks: the session falls back to per-watch children (AC-15). Past rung 2, each watch takes today's path from
     * the rung the child reached (rung-3 one-shot polls that retry the watch, or rung 4 offline), so a watch is restored
     * or reported, never silently dropped (AC-10).
     */
    async function superviseChild(child: EventsChild): Promise<void> {
      while (!child.stopped && (child.ladder.rung === 1 || child.ladder.rung === 2)) {
        const exe = cli.exe
        if (!exe) break
        if (attachedRuns(child).length === 0) return closeChild(child)
        // A child of this base URL that is still closing reads the same presets file: let it exit first, so a watch
        // re-added inside its close grace never leaves two children on one base URL (AC-6).
        await untilClosed(child.baseUrl)
        if (child.stopped) return
        await writePresets(child, true)
        // The write is an await: a close, a fall back or an unwatch of the last watch may have stopped this record
        // meanwhile, and spawning now would leave two children on one base URL (DEV-287 AC-14).
        if (child.stopped) return
        // The heal is armed by the child's first ready line (onEventsLine), not here: a child that never connects never
        // heals the ladder, and one that is ready heals HEAL_MS later however this loop got here (DEV-287 AC-13).
        // The mod loader allows $ only as $.noun.event(...) at the call site, never $.clock as a value: wrap it.
        const healClock = { after: (ms: number, fn: () => void) => $.clock.after(ms, fn) }
        const heal = new HealOnReady(healClock, () => setChildLadder(child, afterHealthyChild(child.ladder)), HEAL_MS)
        child.heal = heal
        let code: number | null = null
        let unsupported = false
        child.band = INITIAL_BAND
        try {
          const proc = $.process.spawn({ argv: eventsArgv(exe, child.baseUrl, child.file, captureArg(cli.features, transcriptPath)) })
          child.proc = proc
          child.noProcSince = null
          log('events', 'spawn', { rung: child.ladder.rung, why: child.baseUrl })
          // DEV-287 phase 4: connecting until its ready line; its stderr back-off lines and resync lines move it.
          child.hub = hubSpawned(now(), child.hub)
          watchRestoring()
          const splitter = new LineSplitter()
          read: for (;;) {
            const piece = await proc.next()
            if (piece.done) {
              code = piece.value.code
              break
            }
            if (piece.value.stream !== 'stdout') {
              logStderr('events', piece.value.text)
              if (hasTroubleLine(piece.value.text)) childHub(child, 'trouble')
              continue
            }
            for (const line of splitter.push(piece.value.text)) {
              if ((await onEventsLine(child, line)) === 'unsupported') {
                unsupported = true
                await child.proc?.return(undefined) // ends the stream, which kills the child
                break read
              }
            }
          }
          if (!unsupported) for (const line of splitter.flush()) await onEventsLine(child, line)
        } catch {
          code = null // could not start, or killed
        } finally {
          heal.ended()
          if (child.heal === heal) child.heal = null
          child.proc = null
          child.noProcSince = now()
          closing.delete(child)
        }
        if (child.stopped) return
        if (child.respawn) {
          child.respawn = false
          log('events', 'respawn', { rung: child.ladder.rung, why: child.baseUrl })
          continue
        }
        log('events', 'exit', { exitCode: code, rung: child.ladder.rung, why: child.baseUrl })
        // The exit sequencing is supervise-core's (DEV-287): fall back, free respawn, rung-2 backoff, or leave the loop.
        const verdict = nextAfterExit({ ladder: child.ladder, code, unsupported, everReady: child.everReady, now: now() })
        if (verdict.kind === 'fallback') return fallBack(child, verdict.why)
        setChildLadder(child, verdict.ladder)
        if (verdict.kind === 'free-respawn') {
          // DEV-167 A6 on the shared child: re-handshake, then respawn onto the new version with every preset.
          await handshake()
          if (child.stopped) return
          if (!cli.ok) break
          if (!eventsUsable()) return fallBack(child, 'the updated CLI has no events')
          continue
        }
        if (verdict.kind === 'respawn' && verdict.delayMs > 0) await $.clock.sleep(verdict.delayMs).catch(() => {})
      }
      if (child.stopped) return
      // Rung 3 or 4 (or no CLI): the shared child is gone; every watch it carried continues on today's per-watch path.
      child.stopped = true
      if (children.get(child.baseUrl) === child) children.delete(child.baseUrl)
      const ladder: LadderState = cli.exe ? child.ladder : { rung: 4, restarts: child.ladder.restarts, reason: cli.reason }
      for (const run of attachedRuns(child)) {
        run.viaEvents = false
        setLadder(run, ladder)
        if (ladder.rung === 3) void pollLoop(run)
        else offline(run)
      }
    }

    /** Wait until no closing child of this base URL is alive: it exits on the closed file, or is killed after
     * CLOSE_GRACE_MS; the extra second covers that kill. */
    async function untilClosed(baseUrl: string): Promise<void> {
      const deadline = now() + CLOSE_GRACE_MS + 1_000
      while ([...closing].some((c) => c.baseUrl === baseUrl && c.proc) && now() < deadline) {
        await $.clock.sleep(100).catch(() => {})
      }
    }

    /** This session stops using events (AC-15): each watch the child carried restarts on its own per-watch child. */
    function fallBack(child: EventsChild, why: string): void {
      eventsOff = why
      child.stopped = true
      if (children.get(child.baseUrl) === child) children.delete(child.baseUrl)
      log('events', 'fallback', { why })
      for (const run of attachedRuns(child)) {
        run.viaEvents = false
        run.ladder = { rung: 1, restarts: 0, reason: 'watching' }
        void superviseWatch(run)
      }
      redraw()
    }

    /** No watch is left on the child: write the closed file, so it stops every run preset's duties (the capture
     * flushes) and exits 0 on its own; it is killed if it has not after CLOSE_GRACE_MS. */
    function closeChild(child: EventsChild): void {
      if (child.stopped && !child.proc) return
      child.stopped = true
      if (children.get(child.baseUrl) === child) children.delete(child.baseUrl)
      child.written = null
      child.writeRetry?.cancel()
      child.writeRetry = null
      if (child.proc) closing.add(child)
      void writeFile(child, presetsFileText([], true))
      const proc = child.proc
      if (proc) $.clock.after(CLOSE_GRACE_MS, () => void proc.return(undefined).catch(() => {}))
      // The file is this session's (DEV-287): once the child is gone, and no new child of this base URL took the file
      // over, remove it, after every write queued on it, so the shared data folder does not collect closed files.
      $.clock.after(CLOSE_GRACE_MS + 1_000, () => {
        if (children.has(child.baseUrl)) return
        const before = fileWrites.get(child.file) ?? Promise.resolve()
        fileWrites.set(child.file, before.then(() => $.fs.remove(child.file)).catch(() => {}))
      })
      log('events', 'close', { why: child.baseUrl })
    }

    // ---- the supervisor tick (DEV-287 phase 5, AC-12): decisions in supervise-core.ts --------------------------------

    let superviseTimer: Timer | null = null

    /** Every SUPERVISE_TICK_MS, independent of each child's supervise loop: retire a rung-1/2 record that has had no live
     * process for PARK_MS, wherever its loop is parked. */
    function superviseTick(): void {
      for (const child of [...children.values()]) {
        if (tickVerdict({ rung: child.ladder.rung, stopped: child.stopped, noProcSince: child.noProcSince, now: now() }) === 'retire') retireChild(child)
      }
    }

    /** A parked record: stop it (its loop, if it resumes, sees `stopped` and spawns nothing) and move every watch it
     * carried to rung-3 polls, which retry the watch child HEAL_MS later through a fresh record. */
    function retireChild(child: EventsChild): void {
      const served = attachedRuns(child)
      child.stopped = true
      if (children.get(child.baseUrl) === child) children.delete(child.baseUrl)
      child.heal?.ended()
      child.heal = null
      child.writeRetry?.cancel()
      child.writeRetry = null
      const ladder = retiredLadder(child.ladder)
      child.ladder = ladder
      log('events', 'retire', { rung: 3, why: child.baseUrl })
      for (const run of served) {
        run.viaEvents = false
        setLadder(run, ladder)
        void pollLoop(run)
      }
      watchRestoring()
    }

    /** One line of a shared child: the band reducer decides; this routes its action to the watch that owns the preset. */
    async function onEventsLine(child: EventsChild, line: string): Promise<'ok' | 'unsupported'> {
      const parsed = parseEventsLine(line)
      if (!parsed) return 'ok'
      const r = bandReducer(child.band, parsed)
      child.band = r.state
      const a = r.action
      if (a.kind === 'ready') {
        if (!a.supported) return 'unsupported'
        child.everReady = true
        child.heal?.ready(now())
        childHub(child, 'ready')
        return 'ok'
      }
      if (a.kind === 'resync') {
        log('events', 'resync', { why: child.baseUrl })
        // The CLI writes a resync after every (re)connect: the hub is back (DEV-287 phase 4).
        childHub(child, 'resync')
        // Every question key re-reads, silently: what changed while the child was away is a new baseline (G-26). Each
        // work-item watch keeps its reaction state, so a position that moved while the child was away is reported.
        for (const w of attachedRuns(child)) {
          if (w.entry.kind !== 'workItem' || !w.workItemId) continue
          w.questions = questionsRebaseline()
          scheduleQuestionsRead(w, 0)
        }
        return 'ok'
      }
      // DEV-176 phase 4: the question and lifecycle keys of a watched work item (`q:<id>`, `wil:<id>`).
      const keyed = parsed.type === 'subscribed' || parsed.type === 'change' ? null : a.kind === 'lost' ? subscriptionOf(a.sub) : null
      if (parsed.type === 'subscribed') {
        // F1 (AC-11): the ack for a run watch's preset is the shared child saying it is re-armed for that run; after a
        // respawn it may be the only line it writes (the preset seeds from the token the mod already holds).
        const watcher = attachedRuns(child).find((w) => w.entry.kind === 'run' && presetIdOf(w.entry) === parsed.id)
        if (watcher) rearm(watcher, now(), 'subscribed')
        const s = subscriptionOf(parsed.id)
        const owner = s ? attachedRuns(child).find((w) => w.entry.kind === 'workItem' && w.workItemId === s.workItemId) : undefined
        if (s?.feature === 'questions' && owner) {
          owner.questions = questionsRebaseline()
          scheduleQuestionsRead(owner, 0)
        }
        return 'ok'
      }
      if (parsed.type === 'change') {
        for (const sub of parsed.subs) {
          const s = subscriptionOf(sub)
          const owner = s ? attachedRuns(child).find((w) => w.entry.kind === 'workItem' && w.workItemId === s.workItemId) : undefined
          if (!s || !owner) continue
          if (s.feature === 'questions') scheduleQuestionsRead(owner, QUESTIONS_DEBOUNCE_MS)
          else if (lifecycleUnwatch({ change: parsed }) === 'deleted') {
            $.ui.toast(workItemToastText(itemSlug(owner), 'not-found'))
            await unwatch(owner.key, 'deleted')
          }
        }
        return 'ok'
      }
      if (keyed && a.kind === 'lost') {
        // A refused question or lifecycle key: the watch keeps its position (band), and the loss is reported, never
        // silent (AC-10): the toast names the slug, the feature and the reason code only.
        const owner = attachedRuns(child).find((w) => w.entry.kind === 'workItem' && w.workItemId === keyed.workItemId)
        log(owner?.key ?? 'events', 'sub-lost', { why: `${keyed.feature} ${a.reason}` })
        if (owner) $.ui.toast(`${itemSlug(owner)}: ${keyed.feature === 'questions' ? 'question' : 'lifecycle'} updates are off (${a.reason})`)
        return 'ok'
      }
      if (a.kind !== 'position' && a.kind !== 'lost') return 'ok'
      // A position line is a read that succeeded: the child is delivering again (DEV-287 phase 4).
      if (a.kind === 'position') childHub(child, 'line')
      // A preset no watch owns is a work item's current-run preset (capture and hooks only): its lines are not read.
      const owner = attachedRuns(child).find((w) => presetIdOf(w.entry) === a.sub)
      if (!owner) return 'ok'
      if (a.kind === 'position') await onEnvelope(owner, a.envelope, 'feed')
      else await lose(owner, a.reason)
      return 'ok'
    }

    /** A preset ended without the mod asking (refused, gone, or refused again after a reconnect): report it by name
     * and reason and remember why, so a later claimed/handback says so (AC-10, DEV-188). */
    async function lose(run: Run, reason: LossReason): Promise<void> {
      if (run.stopped) return
      // A refusal after an outage is not proof the target is gone: re-arm the preset once per hour before unwatching
      // (DEV-287 AC-2, AC-15). A second loss inside the hour (a genuine not-found refuses again) unwatches as before.
      const verdict = rearmVerdict({ reason, sharedChild: run.viaEvents, rearmUsedAt: run.rearmUsedAt, now: now() })
      if (verdict.kind === 'rearm') return rearmPreset(run, reason, verdict.delayMs)
      $.ui.toast(lostToastText(run.slug, reason))
      log(run.key, 'lost', { why: reason })
      await unwatch(run.key, reason)
    }

    /** Re-arm a lost preset: drop it from the presets file now and add it back `delayMs` later, so the CLI joins it
     * afresh (it diffs the file against the set it applied; a plain rewrite would change nothing). The watch keeps its
     * reaction state and token, so the re-added preset reports only what moved meanwhile. */
    function rearmPreset(run: Run, reason: LossReason, delayMs: number): void {
      run.rearmUsedAt = now()
      run.rearmSuppressed = true
      log(run.key, 'rearm', { why: reason })
      const child = children.get(run.entry.baseUrl)
      if (child && !child.stopped) void writePresets(child)
      run.rearmTimer?.cancel()
      run.rearmTimer = $.clock.after(delayMs, () => {
        run.rearmTimer = null
        run.rearmSuppressed = false
        if (run.stopped || !run.viaEvents) return
        const live = children.get(run.entry.baseUrl)
        if (live && !live.stopped) void writePresets(live)
      })
    }

    /** Rung 4: no source; `healthy: false` hands the wake to the skill. Retries the handshake every 10 minutes. */
    function offline(run: Run): void {
      if (run.stopped) return
      if (run.ladder.rung !== 4) setLadder(run, { rung: 4, restarts: run.ladder.restarts, reason: cli.reason })
      run.retry?.cancel()
      run.retry = $.clock.after(HEAL_MS, () => void retryOffline(run))
    }

    async function retryOffline(run: Run): Promise<void> {
      if (run.stopped) return
      await handshake()
      if (!cli.ok) return offline(run)
      if (run.entry.kind === 'workItem' && !canWatchWorkItems(cli.features)) return offline(run)
      // The watch started offline, so its slug lookup never ran: run it once now.
      if (run.entry.kind === 'run' && run.slug.kind === 'pending' && !slugAsked.has(run)) void lookUpSlug(run)
      setLadder(run, { rung: 1, restarts: 0, reason: 'watching' })
      void superviseWatch(run)
    }

    // ---- watch / unwatch ---------------------------------------------------------------------------------------

    /** A watch's base URL: the one it names, else the resolved apiBase (resolving first if nothing is known yet). */
    async function defaultBaseUrl(explicit?: unknown): Promise<string> {
      if (isBaseUrl(explicit)) return explicit.replace(/\/+$/, '')
      if (settings.apiBase === null) await refreshSettings()
      if (settings.apiBase === null) throw new Error(`DevOrch settings unavailable: ${settings.errors[0] ?? cli.reason}`)
      return settings.apiBase
    }

    // ---- settings: one `config get` at start and after a settings file changes (K12) ---------------------------

    let settingsSig: string | null = null
    let settingsPending: Timer | null = null
    let resolving: Promise<void> | null = null

    async function refreshSettings(): Promise<void> {
      resolving ??= (async () => {
        try {
          if (!cli.exe) await handshake()
          if (!cli.exe) {
            settings = { ...settings, errors: [cli.reason] }
            return
          }
          let stdout: string | null = null
          let failure: string | null = null
          try {
            const r = await $.process.run(configGetArgv(cli.exe, cwd, options as Record<string, unknown> | undefined), { timeoutMs: 15_000 })
            if (r.exitCode === 0) stdout = r.stdout
            else failure = `devorch config get exited ${r.exitCode}${r.exitCode === 129 || r.exitCode === 1 ? ' (update devorch: settings files need config get)' : ''}`
          } catch {
            failure = 'devorch config get could not run'
          }
          const before = settings
          settings = nextSettings(settings, failure ? { ok: false, error: failure } : parseConfigView(stdout))
          if (before.wakeMode !== settings.wakeMode) evaluateAll()
          settingsSig = await filesSignature()
        } finally {
          resolving = null
          redraw()
        }
      })()
      return resolving
    }

    async function filesSignature(): Promise<string> {
      const stats = await Promise.all(settings.files.map((f) => $.fs.stat(f).catch(() => null)))
      return settingsSignature(stats.map((s) => (s ? { mtimeMs: s.mtimeMs, size: s.size } : null)))
    }

    /** Every SETTINGS_POLL_MS: stat the settings files (no process); on a change, one debounced `config get`. */
    async function checkSettingsFiles(): Promise<void> {
      if (resolving || settingsPending || settingsSig === null) return
      const sig = await filesSignature().catch(() => settingsSig)
      if (sig === settingsSig) return
      settingsPending = $.clock.after(SETTINGS_DEBOUNCE_MS, () => {
        settingsPending = null
        void refreshSettings()
      })
    }

    async function watch(rawRunId: string, baseUrl: unknown, lastToken: string | null = null): Promise<Run> {
      const runId = rawRunId.toLowerCase()
      const existing = runs.get(runId)
      if (existing) {
        if (existing.ladder.rung === 4) void retryOffline(existing)
        // A failed slug lookup is retried once per explicit re-watch, never per tick or per envelope (AC-13).
        else if (existing.slug.kind === 'failed') void lookUpSlug(existing)
        return existing
      }
      const run: Run = {
        entry: { kind: 'run', runId, baseUrl: await defaultBaseUrl(baseUrl), addedAt: now() },
        key: runId, currentRunId: runId, workItemId: null,
        ladder: { rung: 1, restarts: 0, reason: 'watching' },
        latest: null, lastToken, pendingWake: false, claim: NO_CLAIM, expiry: null, retry: null, child: null, stopped: false,
        reportedHealthy: false, handedBack: false, firstSignal: [], sawFirst: false, retryWatch: false,
        slug: { kind: 'pending' }, slugLookup: null, step: null, lastEventAt: null, lastRttMs: null, respawn: false,
        lastFeedLineAt: null, positionProbe: NO_POSITION_PROBE, probeTimer: null, probeInFlight: null, probeRespawnAt: null, lastConclusiveProbeAt: null, wakeQueued: false,
        viaEvents: false, ...itemFields(), ...rearmFields(), ...restoringFields(),
      }
      runs.set(runId, run)
      unwatchedList = forgetUnwatched(unwatchedList, 'run', runId)
      await persist()
      log(runId, 'watch')
      redraw()
      if (!cli.ok) await handshake()
      if (cli.ok) {
        void lookUpSlug(run)
        void superviseWatch(run)
      } else offline(run)
      // A feed that never writes a line still gets probed (DEV-279): the silence timer starts with the watch.
      armProbeTimer(run)
      return run
    }

    /** The watch of a work item already watched under this key, slug or id, if any. */
    function watchedWorkItem(key: string, slug: string | null): Run | undefined {
      const want = [key, slug].filter((v): v is string => typeof v === 'string').map((v) => v.toLowerCase())
      return runs.get(`wi:${key.toLowerCase()}`) ?? [...runs.values()].find((r) => {
        const e = r.entry
        return e.kind === 'workItem' && want.some((w) => w === e.slug.toLowerCase() || w === r.workItemId || w === e.key)
      })
    }

    /**
     * A work-item watch (DEV-168): one `devorch work-item watch` child that follows whichever run is current. The slug
     * names it everywhere (AC-7); no `run context` lookup runs (the lines carry the slug). Refused offline, with no
     * spawn, when the CLI does not advertise work-item-watch (AC-6).
     */
    async function watchWorkItem(rawKey: string, slug: string | null, baseUrl: unknown, lastToken: string | null = null, origin: WatchOrigin = 'manual'): Promise<Run> {
      const key = rawKey.toLowerCase()
      const existing = watchedWorkItem(key, slug)
      if (existing) {
        if (existing.ladder.rung === 4) void retryOffline(existing)
        // An explicit (manual) watch of an auto-watched item makes it the person's: the lifecycle no longer ends it.
        if (origin === 'manual' && originOf(existing) === 'auto') {
          existing.entry = { ...existing.entry, origin: 'manual' }
          void persist()
        }
        return existing
      }
      // A GUID key is shown by the slug its probe found; it is never a display name (AC-7).
      if (slug === null && isRunId(key)) throw new Error('a work item id needs its slug (probe it first)')
      const shown = slug ?? key
      const entry = { kind: 'workItem' as const, key, slug: shown, baseUrl: await defaultBaseUrl(baseUrl), addedAt: now(), ...(origin === 'auto' ? { origin } : {}) }
      const run: Run = {
        entry, key: watchKeyOf(entry), currentRunId: null, workItemId: null,
        ladder: { rung: 1, restarts: 0, reason: 'watching' },
        latest: null, lastToken, pendingWake: false, claim: NO_CLAIM, expiry: null, retry: null, child: null, stopped: false,
        reportedHealthy: false, handedBack: false, firstSignal: [], sawFirst: false, retryWatch: false,
        slug: { kind: 'ok', slug: shown }, slugLookup: null, step: null, lastEventAt: null, lastRttMs: null, respawn: false,
        lastFeedLineAt: null, positionProbe: NO_POSITION_PROBE, probeTimer: null, probeInFlight: null, probeRespawnAt: null, lastConclusiveProbeAt: null, wakeQueued: false,
        viaEvents: false, ...itemFields(), ...rearmFields(), ...restoringFields(),
      }
      runs.set(run.key, run)
      unwatchedList = forgetUnwatched(unwatchedList, 'workItem', key)
      await persist()
      log(run.key, 'watch')
      redraw()
      if (!cli.ok) await handshake()
      if (cli.ok && canWatchWorkItems(cli.features)) void superviseWatch(run)
      else {
        if (cli.ok) setLadder(run, { rung: 4, restarts: 0, reason: `devorch CLI lacks ${WORK_ITEM_WATCH_FEATURE} (update it)` })
        offline(run)
      }
      return run
    }

    async function probe(id: string, baseUrl: unknown): Promise<ProbeOutcome> {
      const exe = cli.exe
      if (!exe) return { kind: 'error', reason: cli.reason }
      try {
        const r = await $.process.run(probeArgv(exe, id, await defaultBaseUrl(baseUrl)), { timeoutMs: PROBE_TIMEOUT_MS })
        return probeOutcome(r.exitCode, r.stdout)
      } catch (error) {
        return { kind: 'error', reason: error instanceof Error && error.message.startsWith('DevOrch settings') ? error.message : 'the id check could not run' }
      }
    }

    async function ensureCli(): Promise<void> {
      if (!cli.ok) await handshake()
    }

    /**
     * The one `devorch run context <runId>` per watched run (TQ-2, AC-1, AC-13, AC-16). Only `intent.slug` survives
     * `projectSlug`; stdout (which carries blocker and question text) is neither stored nor logged. An older CLI
     * without the `run-context` feature, a failure or a timeout leaves the slug out of the status, never an id.
     */
    function lookUpSlug(run: Run): Promise<void> {
      const lookup = lookUpSlugOnce(run)
      run.slugLookup = lookup
      return lookup
    }

    /**
     * The slug a "finished" toast names: waits for the run's lookup (bounded by CONTEXT_TIMEOUT_MS), because a run
     * that is already terminal when watched ends before `run context` answers.
     */
    async function settledSlug(run: Run): Promise<SlugState> {
      await run.slugLookup?.catch(() => undefined)
      return run.slug
    }

    async function lookUpSlugOnce(run: Run): Promise<void> {
      slugAsked.add(run)
      if (run.entry.kind !== 'run') return // a work-item watch has its slug from its key and lines
      const exe = cli.exe
      if (!exe || !cli.ok || !canLookUpSlug(cli.features)) {
        run.slug = { kind: 'failed' }
        redraw()
        return
      }
      run.slug = { kind: 'pending' }
      let slug: SlugState = { kind: 'failed' }
      try {
        const started = now()
        const r = await $.process.run(contextArgv(exe, run.entry.runId, run.entry.baseUrl), { timeoutMs: CONTEXT_TIMEOUT_MS })
        run.lastRttMs = now() - started
        slug = r.exitCode === 0 ? projectSlug(r.stdout) : { kind: 'failed' }
      } catch {
        slug = { kind: 'failed' } // could not start or timed out
      }
      run.slug = slug
      if (run.stopped) return
      log(run.key, slug.kind === 'ok' ? 'slug' : 'slug-failed')
      redraw()
    }

    async function stop(run: Run): Promise<void> {
      run.stopped = true
      run.expiry?.cancel()
      run.retry?.cancel()
      run.questionsTimer?.cancel()
      run.probeTimer?.cancel() // unwatch and shutdown both stop here (AC-13)
      run.probeTimer = null
      run.rearmTimer?.cancel()
      run.rearmTimer = null
      signalFirst(run)
      try {
        await run.child?.return(undefined) // ends the loop, which kills the child
      } catch {
        // already gone
      }
      if (!run.viaEvents) return
      // On the shared child a watch is only its presets: drop them, and close the child when it carries no watch.
      const child = children.get(run.entry.baseUrl)
      if (!child || child.stopped) return
      if (attachedRuns(child).length === 0) closeChild(child)
      else void writePresets(child)
    }

    /** Stop a watch and remember why (DEV-188: a later claimed/handback for the run names the reason). */
    async function unwatch(rawKey: string, reason: UnwatchReason = 'user'): Promise<void> {
      const key = rawKey.toLowerCase()
      const run = runs.get(key)
      if (!run) return
      await stop(run)
      runs.delete(key)
      unwatchedList = recordUnwatched(unwatchedList, run.entry.kind === 'run'
        ? { kind: 'run', id: run.entry.runId, slug: run.slug.kind === 'ok' ? run.slug.slug : null, reason, at: now() }
        : { kind: 'workItem', id: run.entry.key, slug: run.entry.slug, reason, at: now() })
      log(key, 'unwatch', { why: reason })
      await persist()
      redraw()
    }

    /** Waits for the first envelope or child exit, at most FIRST_SIGNAL_MS (D16). */
    async function firstSignal(run: Run): Promise<void> {
      if (run.sawFirst) return
      await Promise.race([
        new Promise<void>((resolve) => run.firstSignal.push(resolve)),
        $.clock.sleep(FIRST_SIGNAL_MS).catch(() => {}),
      ])
    }

    // ---- the CLI handshake (D8, D13) ---------------------------------------------------------------------------

    async function readText(path: string): Promise<string | null> {
      try {
        const text = await $.fs.read(path)
        return typeof text === 'string' ? text : null
      } catch {
        return null
      }
    }

    async function handshake(): Promise<void> {
      // AC-15 + DEV-167: DEVORCH_EXE -> userConfig.devorchExe -> the install launcher (<home>/.devorch/bin) -> PATH
      // (absolute; an npm .cmd hit maps to the exe behind it only for a pre-launcher install).
      const windows = await $.session.info().then((i) => i.platform === 'windows').catch(() => false)
      const sources = {
        env: (await $.env.get('DEVORCH_EXE')) ?? undefined,
        userConfig: options?.devorchExe,
        // Literal names only: the host lists the variables a module reads, so it refuses a computed name.
        home: (windows ? await $.env.get('USERPROFILE') : await $.env.get('HOME')) ?? undefined,
        installDir: (await $.env.get('DEVORCH_INSTALL_DIR')) ?? undefined,
        path: (await $.env.get('PATH')) ?? undefined,
        pathext: (await $.env.get('PATHEXT')) ?? undefined,
        windows,
      }
      const root = installRoot(sources)
      updatePaths = root === null ? null : updateFiles(root, windows)
      const resolved = await resolveExe(sources, (path) => $.fs.exists(path))
      if (resolved.exe === null) {
        cli = { ok: false, reason: resolved.reason, exe: null, version: null, features: [] }
        redraw()
        return
      }
      let stdout: string | null = null
      try {
        const started = now()
        // The same settings layers as config get (AC-19); a CLI that refuses them (older than the global settings
        // options) is asked plainly, so its version still reaches the floor check and the upgrade hint.
        let r = await $.process.run(versionArgv(resolved.exe, cwd, options as Record<string, unknown> | undefined), { timeoutMs: 15_000 })
        if (r.exitCode !== 0) r = await $.process.run(versionArgv(resolved.exe), { timeoutMs: 15_000 })
        handshakeRttMs = now() - started
        stdout = r.exitCode === 0 ? r.stdout : null
      } catch {
        stdout = null
      }
      const supports = cliSupports(stdout, modVersion)
      let version: string | null = null
      let features: string[] = []
      try {
        const v = stdout ? (JSON.parse(stdout) as { version?: string; features?: unknown }) : null
        version = v?.version ?? null
        features = Array.isArray(v?.features) ? v.features.filter((f): f is string => typeof f === 'string') : []
      } catch {
        version = null
      }
      cli = { ok: supports.ok, reason: supports.ok ? supports.reason : `${supports.reason} (${resolved.source}: ${resolved.exe})`, exe: resolved.exe, version, features }
      // The session's processes (the plugin's MCP server above all) keep the version they started on; a later
      // re-handshake (the watcher's exit-79 respawn) must not hide "ready · restart".
      sessionCliVersion ??= version
      await refreshUpdateNotice(false)
      redraw()
    }

    // ---- the new-version notice: two small file reads, no process, no network (the CLI's daily check fetches) ----

    let updatePaths: { state: string; current: string } | null = null
    /** The CLI version this session's first handshake saw. */
    let sessionCliVersion: string | null = null
    let updatePoll: Timer | null = null

    /** Re-reads `<root>/update-state.json` and `<root>/current` and redraws when the notice changed. */
    async function refreshUpdateNotice(draw = true): Promise<void> {
      // Not `next`: inside a hook that name is the continuation, and the host refuses a module that shadows it.
      const notice = updatePaths
        ? updateNotice({
          running: sessionCliVersion ?? cli.version,
          current: parsePointer(await readText(updatePaths.current)),
          cache: parseUpdateState(await readText(updatePaths.state)),
          channel: settings.updateChannel,
        })
        : null
      if (notice === updateNoticeText) return
      updateNoticeText = notice
      if (draw) redraw()
    }

    // ---- /devorch-answer: the answer goes on stdin, never in argv, and is never echoed (CC-4) ------------------

    async function answer(slug: string, blockerRef: string, text: string, note: string | null = null): Promise<string> {
      if (!cli.exe) await handshake()
      const exe = cli.exe
      if (!exe) return `devorch CLI unavailable: ${cli.reason}`
      if (note !== null && !cli.features.includes(BLOCKER_ANSWER_NOTE_FEATURE))
        return `Not sent: this devorch CLI can't send a note (no ${BLOCKER_ANSWER_NOTE_FEATURE}); update it, or answer without " -- <note>"`
      const input = answerStdin(text, note)
      // One watched base URL when every watched run shares it; otherwise the configured default.
      const bases = new Set([...runs.values()].map((r) => r.entry.baseUrl))
      let baseUrl: string
      try {
        baseUrl = bases.size === 1 ? ([...bases][0] as string) : await defaultBaseUrl()
      } catch (error) {
        return `Not sent: ${error instanceof Error ? error.message : 'no base URL'}`
      }
      let argv: string[]
      try {
        argv = answerStdinArgv(exe, slug, blockerRef, baseUrl, input.body)
      } catch (error) {
        return `Not sent: ${error instanceof Error ? error.message : 'invalid arguments'}`
      }
      try {
        const r = await $.process.run(argv, { stdin: input.stdin, timeoutMs: 30_000 })
        // A refusal says why (an answer outside a multiple-choice blocker's options lists them): never "answered".
        return r.exitCode === 0
          ? `answered ${blockerRef}${note === null ? '' : ' (with a note)'}`
          : `Not answered: ${answerFailureText(r.exitCode, (r as { stderr?: string }).stderr)}`
      } catch {
        return 'devorch blocker answer could not run'
      }
    }

    // ---- forwarded session prompts (DEV-282 phase 7): forward-only, never holding a hook ---------------------------
    //
    // A hook calls raisePrompt / withdrawPrompts and returns the host's own result at once; the children run on this
    // closure's `$` in the background. The prompt text reaches only the raise child's stdin; the log gets the kind,
    // the exit code and nothing else (AC-35).

    function raisePrompt(p: DetectedPrompt, wantRace: boolean = false): RaceStart | null {
      if (!promptsReady) return null
      const sessionId = promptSessionId ?? sessionIdFromTranscript(transcriptPath)
      const target = promptTarget([...runs.values()].map((r) => ({
        kind: r.entry.kind,
        key: r.entry.kind === 'run' ? r.entry.runId : (r.workItemId ?? r.entry.key),
        currentRunId: r.currentRunId,
        baseUrl: r.entry.baseUrl,
        addedAt: r.entry.addedAt,
      })))
      const gate = promptGate({ attached: target !== null, features: cli.features, settings: settings.prompts, kind: p.kind, sessionKnown: sessionId !== null })
      const exe = cli.exe
      if (!gate.forward || target === null || sessionId === null || !exe) return null
      // Keyed by the session it is raised in, so a later session switch withdraws exactly its own prompts.
      const begun = prompts.begin(p, target.baseUrl, sessionId)
      if (begun.action === 'skip') {
        log('-', 'prompt-skip', { why: `${p.kind} ${begun.why}` })
        return null
      }
      const key = begun.entry.key
      let argv: string[]
      try {
        argv = promptRaiseArgv(exe, target.baseUrl)
      } catch {
        prompts.raiseFailed(key)
        return null
      }
      // DEV-295 phase 7 (AC-22): ask for answer mode, and hand the raise back for the hook to await, only when the CLI can
      // resolve, the org's AnswerBack control is on and this is a main-loop permission, question or plan with no other
      // race running. Otherwise the raise stays in the background and the hook waits on nothing.
      const racing = wantRace && raceGate({
        features: cli.features, answerBack: answerBackFor(target.baseUrl), kind: p.kind, agentId: p.agentId, busy: raceBusy,
      })
      if (racing) raceBusy = true
      let settleOutcome: (o: RaiseOutcome | null) => void = () => {}
      const outcome = new Promise<RaiseOutcome | null>((resolve) => {
        settleOutcome = resolve
      })
      // The permission's own tool.check verdict, read now (the ledger forgets old asks); the rest of managedRule is read
      // in the background below, so the hook that called this never waits on it.
      const check = p.kind === 'permission' ? checks.take(p.toolName, p.agentId, p.inputHash) : null
      notePromptSession(sessionId, target.baseUrl)
      log('-', 'prompt-raise', { why: p.kind })
      // A raise the CLI gave up on (exit 69, or no exit) may still have been stored by the server: retry it once (the
      // raise is idempotent on session and key and answers with the stored task id), so the prompt's own withdraw
      // triggers can close it. If the retry fails too, the session-wide withdraw (session end, reload) still names
      // this session, and the informational TTL is the backstop.
      const attempt = (retry: boolean, stdin: string): void => {
        const failed = (exitCode: number | null): void => {
          if (!retry && raiseMayHaveLanded(exitCode)) {
            log('-', 'prompt-raise-retry', { why: p.kind, exitCode })
            attempt(true, stdin)
            return
          }
          prompts.raiseFailed(key)
          settleOutcome(null)
        }
        try {
          void $.process.run(argv, { stdin, timeoutMs: settings.prompts.raiseTimeoutMs + RAISE_PROCESS_SLACK_MS }).then(
            (r) => {
              // The stored answer mode rides the result; a CLI or server that prints none means inform (AC-21).
              const raised = r.exitCode === 0 ? parseRaiseOutcome(r.stdout) : null
              const taskId = raised?.taskId ?? null
              log('-', taskId ? 'prompt-raised' : 'prompt-raise-failed', { why: p.kind, exitCode: r.exitCode })
              if (raised === null) return failed(r.exitCode)
              const late = prompts.raised(key, raised.taskId, raised.answerMode)
              if (late) withdrawPrompts([late])
              settleOutcome(raised)
            },
            () => {
              log('-', 'prompt-raise-failed', { why: p.kind, exitCode: null })
              failed(null)
            },
          )
        } catch {
          prompts.raiseFailed(key)
          settleOutcome(null)
        }
      }
      // managedRule fails closed: a rules read that throws, or anything it cannot tell, sends true (DEC-11).
      const send = (managed: boolean): void =>
        attempt(false, raiseStdin(raiseRequest(p, key, sessionId, target, managed, racing ? 'answer' : 'inform')))
      void managedRuleFor(p, check).then(send, () => send(true))
      return racing ? { key, baseUrl: target.baseUrl, outcome } : null
    }

    // ---- the web-answer race (DEV-295 phase 7, R1): only for a raise stored in answer mode --------------------------

    /** The org's AnswerBack control for `baseUrl` as last read (null: not known, which counts as off); a read older
     * than CONTROLS_REFRESH_MS is renewed in the background, so a hook never waits on it. */
    function answerBackFor(baseUrl: string): boolean | null {
      const known = answerBack.get(baseUrl)
      if (!known || now() - known.at > CONTROLS_REFRESH_MS) void refreshAnswerBack(baseUrl)
      return known?.on ?? null
    }

    const controlsReading = new Set<string>()

    /** `devorch controls get --json` for `baseUrl`: the org's sessionPrompts.answerBack. Only with a CLI that can resolve
     * (no race is possible without it). A read that cannot tell counts as off and is tried again after
     * CONTROLS_RETRY_MS. */
    async function refreshAnswerBack(baseUrl: string): Promise<void> {
      const exe = cli.exe
      if (!exe || controlsReading.has(baseUrl) || !cli.features.includes(SESSION_PROMPT_RESOLVE_FEATURE)) return
      controlsReading.add(baseUrl)
      // Not named `on`: that would shadow register's `on` parameter, which the host refuses to load.
      let enabled: boolean | null = null
      let exitCode: number | null = null
      try {
        const r = await $.process.run(controlsArgv(exe, baseUrl), { timeoutMs: CONTROLS_TIMEOUT_MS })
        exitCode = r.exitCode
        enabled = r.exitCode === 0 ? answerBackOf(r.stdout) : null
      } catch {
        enabled = null
      } finally {
        controlsReading.delete(baseUrl)
      }
      answerBack.set(baseUrl, { on: enabled, at: enabled === null ? now() - CONTROLS_REFRESH_MS + CONTROLS_RETRY_MS : now() })
      const state = enabled === null ? 'unknown' : enabled ? 'answer-back' : 'inform'
      log('-', 'controls', { why: state, exitCode })
    }

    /** Withdraw one prompt by key (raising or open), in the background. */
    function withdrawKey(key: string, reason: WithdrawReason): void {
      withdrawPrompts(prompts.withdraw((e) => e.key === key, reason))
    }

    async function raceRaised(start: RaceStart, signal: AbortSignal, prompt: RacePrompt, tool: string | null): Promise<RaceDecision | null> {
      try {
        // AC-22: the hook waits on the raise at most min(raiseTimeoutMs, 3 s) plus the CLI's start. Past it there is no
        // race, and a raise that still lands in answer mode is withdrawn (no_race): nothing would wait on it.
        let timer: Timer | null = null
        const bound = raceRaiseBoundMs(settings.prompts.raiseTimeoutMs)
        const first = await Promise.race([
          start.outcome,
          new Promise<'timeout'>((resolve) => {
            timer = $.clock.after(bound, () => resolve('timeout'))
          }),
        ])
        ;(timer as Timer | null)?.cancel()
        if (first === 'timeout') {
          log('-', 'race-raise-timeout', { why: prompt.kind })
          void start.outcome.then((late) => {
            if (late?.answerMode === 'answer') withdrawKey(start.key, 'no_race')
          })
          return null
        }
        const exe = cli.exe
        if (first === null || first.answerMode !== 'answer' || !exe || signal.aborted) return null
        // The prompt may have closed while the raise ran (a native answer, an abort): then there is nothing to race.
        const entry = prompts.get(start.key)
        if (!entry || entry.phase !== 'open' || entry.taskId !== first.taskId) return null
        const taskId = first.taskId
        const ctl = new AbortController()
        const onOuter = (): void => ctl.abort()
        races.set(taskId, ctl)
        signal.addEventListener('abort', onOuter, { once: true })
        // The prompt's tool runs on its loop so far: a run after this, even one tool.run could not match, is never read
        // as a native deny (nativeAnswered).
        const runKey = entry.tool ? toolRunKey(entry.agentId, entry.tool) : null
        const runsAtRace = runKey !== null ? toolRuns.get(runKey) ?? 0 : 0
        try {
          const result = await race(prompt, racePort(exe, taskId, start.baseUrl, start.key), ctl.signal, tool)
          // A web answer or a pane click the race resolved closes the prompt here; nothing else closes it again.
          if (result.end === 'web' || result.end === 'pane') {
            prompts.settled(start.key)
            resolvedTasks.add(taskId)
          } else if (result.end === 'aborted' && signal.aborted) {
            // DEV-295 F1: the host aborted the hook, which it does when the person answers its own dialog (probe R2).
            // The prompt stays tracked: tool.run closes it as allow; with no run once the wait is over, it is a deny.
            nativeAnswered(start.key, runsAtRace)
          }
          return result.decision
        } finally {
          races.delete(taskId)
          signal.removeEventListener('abort', onOuter)
        }
      } catch {
        return null
      } finally {
        raceBusy = false
      }
    }

    /** DEV-295 F1: a native answer aborted the race for `key`. PERMISSION_SETTLE_MS later, a prompt still open (no
     * tool.run allowed it) is the terminal's deny, unless the session still waits on a permission prompt or the same
     * tool ran on the prompt's loop since the race began (`runsBefore`: an allow the hash could not match): then the
     * other closings decide. */
    function nativeAnswered(key: string, runsBefore: number): void {
      const entry = prompts.get(key)
      if (!entry || !prompts.nativeAnswered(key) || !entry.tool) return
      const runKey = toolRunKey(entry.agentId, entry.tool)
      log('-', 'prompt-native', { why: entry.kind })
      $.clock.after(PERMISSION_SETTLE_MS, () => {
        try {
          withdrawPrompts(prompts.nativeSettled(key, waitingOnPermission || (toolRuns.get(runKey) ?? 0) !== runsBefore))
        } catch {
          // the turn's end or an interrupt still closes it
        }
      })
    }

    /** Settle detection (DEC-11): the session left a permission wait. The one permission prompt still open, of any loop,
     * is the terminal's deny when no tool.run closed it PERMISSION_SETTLE_MS later, unless the session waits on a
     * permission again or the same tool ran on its loop meanwhile (an allow the hash could not match). */
    function permissionWaitEnded(): void {
      const key = prompts.solePermissionKey()
      const entry = key !== null ? prompts.get(key) : null
      if (key === null || !entry?.tool) return
      const runKey = toolRunKey(entry.agentId, entry.tool)
      const runsBefore = toolRuns.get(runKey) ?? 0
      $.clock.after(PERMISSION_SETTLE_MS, () => {
        try {
          const ranSince = (toolRuns.get(runKey) ?? 0) !== runsBefore
          withdrawPrompts(prompts.permissionSettled(key, waitingOnPermission || ranSince))
        } catch {
          // observed only
        }
      })
    }

    /** The race's port over the hook's `$` (pane, wait child, resolve) and this closure (withdraw, retries, log). */
    function racePort(exe: string, taskId: string, baseUrl: string, key: string): RacePort {
      return {
        openPane: async (view) => {
          paneView = view
          try {
            // No `focus` (DEV-295 F3): the host's own dialog keeps the keyboard, so the person can still answer it from
            // the keys while the pane is up; the pane takes a click, or the keys once the person moves to it.
            const waiting = $.ui.open({ id: 'devorch-prompt', title: view.title, closeOnEscape: true, rows: paneRows(view), wait: true })
            // A pane opened from a hook is unasked, so a narrow terminal keeps it open but undrawn: nobody could press
            // it (and a question's own dialog waits behind this hook), so it counts as not placed and is closed.
            let unplaced = false
            void $.clock.sleep(PANE_PLACE_CHECK_MS).then(async () => {
              if (paneView !== view) return
              const pane = (await $.ui.panes()).find((x) => x.id === 'devorch-prompt')
              if (pane && !pane.isPlaced) {
                unplaced = true
                await $.ui.close({ id: 'devorch-prompt', value: 'unplaced' })
              }
            }).catch(() => {})
            const opened = await waiting
            if (!opened.isPlaced || unplaced) return null
            // The person's own close (Escape) carries no value: the terminal's dialog, as "Answer in the full dialog".
            return typeof opened.value === 'string' ? opened.value : 'dialog'
          } catch {
            return null
          } finally {
            paneView = null
          }
        },
        closePane: async (value) => {
          try {
            await $.ui.close({ id: 'devorch-prompt', value })
          } catch {
            // not open, or the hook's `$` is gone: nothing to close
          }
        },
        startWait: (seconds): WaitHandle => {
          let child: ReturnType<EngineInterface['process']['spawn']> | null = null
          let killed = false
          const done = (async (): Promise<{ exitCode: number | null; stdout: string | null }> => {
            let stdout = ''
            try {
              child = $.process.spawn({ argv: promptWaitArgv(exe, taskId, baseUrl, null, seconds) })
              for (;;) {
                const piece = await child.next()
                if (piece.done) return { exitCode: killed ? null : piece.value.code, stdout }
                if (piece.value.stream === 'stdout' && stdout.length < 65_536) stdout += piece.value.text
              }
            } catch {
              return { exitCode: null, stdout: null }
            }
          })()
          return {
            done,
            kill: () => {
              killed = true
              try {
                void Promise.resolve(child?.return(undefined)).catch(() => {})
              } catch {
                // already ended
              }
            },
          }
        },
        resolve: async (decision: ResolveDecision) => {
          try {
            const r = await $.process.run(promptResolveArgv(exe, taskId, decision, baseUrl), { timeoutMs: RACE_RESOLVE_TIMEOUT_MS })
            log('-', 'race-resolve', { why: decision, exitCode: r.exitCode })
            const read = readResolve(r.exitCode, r.stdout)
            if (!resolveShouldRetry(r.exitCode)) resolvedTasks.add(taskId)
            return read
          } catch {
            log('-', 'race-resolve', { why: decision, exitCode: null })
            return { exitCode: null, disposition: null }
          }
        },
        resolveLater: (decision) => resolvePrompt({ taskId, baseUrl, reason: 'answered_locally', decision }),
        withdraw: (reason) => withdrawKey(key, reason),
        log: (event, detail) => {
          // Race events and enums only (race.ts never passes prompt text).
          const raceWhy = detail ? `${event} ${detail}` : event
          log('-', 'race', { why: raceWhy })
        },
      }
    }

    /** The payload's managed_rule for `p` (managedRuleOf): the engine's rules are read only when the verdict named a rule,
     * or for a question or plan (raised before their verdict). Never throws into a hook; unknown is true. */
    async function managedRuleFor(p: DetectedPrompt, check: CheckFacts | null): Promise<boolean> {
      const needsRules = (p.kind === 'permission' && check !== null && check.rule !== null) || p.kind === 'question' || p.kind === 'plan'
      let rules: EngineRule[] | null = null
      if (needsRules) {
        try {
          rules = engineRulesOf((await $.state.get({ plugin: 'engine', key: 'rules' })).value)
        } catch {
          rules = null
        }
      }
      return managedRuleOf(p.kind, p.toolName, check, rules)
    }

    /** Close each prompt in `list` in the background: a resolve when the terminal's decision is known and the CLI has
     * `session-prompt-resolve` (AC-20), else the withdraw with its reason, as before phase 6. */
    function withdrawPrompts(list: readonly Withdrawal[]): void {
      const canResolve = cli.features.includes(SESSION_PROMPT_RESOLVE_FEATURE)
      const plain: Withdrawal[] = []
      for (const w of list) {
        // A race on this prompt ends: closed for any other reason (a native answer, the turn's end), its pane closes
        // and its wait child is killed (DEC-11 phase 7).
        races.get(w.taskId)?.abort()
        if (w.decision && canResolve) resolvePrompt(w)
        else plain.push(w)
      }
      sendWithdraws(plain)
    }

    /** `prompt resolve <taskId> --decision allow|deny`, in the background, once per prompt, retried a bounded number of
     * times only while the platform could not be reached (resolveShouldRetry); never awaited by a hook. */
    function resolvePrompt(w: Withdrawal): void {
      const exe = cli.exe
      const decision = w.decision
      if (!exe || !decision || resolvedTasks.has(w.taskId)) return
      let argv: string[]
      try {
        argv = promptResolveArgv(exe, w.taskId, decision, w.baseUrl)
      } catch {
        return
      }
      resolvedTasks.add(w.taskId)
      const attempt = (n: number): void => {
        if (resolvesStopped) return
        log('-', 'prompt-resolve', { why: decision })
        const settle = (exitCode: number | null): void => {
          log('-', exitCode === 0 ? 'prompt-resolved' : 'prompt-resolve-failed', { why: decision, exitCode })
          const delay = RESOLVE_RETRY_DELAYS_MS[n]
          if (!resolveShouldRetry(exitCode) || delay === undefined || resolvesStopped) return
          $.clock.after(delay, () => attempt(n + 1))
        }
        try {
          void $.process.run(argv, { timeoutMs: RESOLVE_TIMEOUT_MS }).then((r) => settle(r.exitCode), () => settle(null))
        } catch {
          settle(null)
        }
      }
      attempt(0)
    }

    function sendWithdraws(list: readonly Withdrawal[]): void {
      const exe = cli.exe
      if (!exe) return
      for (const w of list) {
        let argv: string[]
        try {
          argv = promptWithdrawArgv(exe, w.taskId, w.reason, w.baseUrl)
        } catch {
          continue
        }
        log('-', 'prompt-withdraw', { why: w.reason })
        try {
          void $.process.run(argv, { timeoutMs: WITHDRAW_TIMEOUT_MS }).then(
            (r) => log('-', 'prompt-withdrawn', { why: w.reason, exitCode: r.exitCode }),
            () => log('-', 'prompt-withdraw-failed', { why: w.reason, exitCode: null }),
          )
        } catch {
          log('-', 'prompt-withdraw-failed', { why: w.reason, exitCode: null })
        }
      }
    }

    /** The Claude session switched within this load (/clear, /resume): the previous session's prompts are gone. Its
     * tracked prompts are withdrawn by task, and anything the tracker lost (a raise it gave up on) by session. Both run
     * in the background; prompts of the new session carry its own id, so the session-wide withdraw cannot catch them. */
    function promptSessionChanged(previous: string): void {
      withdrawPrompts(prompts.sessionChanged(previous))
      if (promptsState?.sessionId === previous) void withdrawSession('session_end', promptsState)
    }

    /**
     * Withdraw by session on every base URL the state names (one child each), in the background: neither session end
     * nor the startup path waits for the platform (AC-7). Resolves when the children end or time out (the startup path
     * uses that to hold new raises until a reload's withdraw has landed).
     */
    function withdrawSession(reason: WithdrawReason, state: PromptsState | null = promptsState): Promise<void> {
      return withdrawSessionChildren(reason, state).catch(() => {})
    }

    async function withdrawSessionChildren(reason: WithdrawReason, state: PromptsState | null): Promise<void> {
      const exe = cli.exe
      if (!exe || !state || !cli.features.includes(SESSION_PROMPT_FEATURE)) return
      await Promise.all(state.baseUrls.map(async (baseUrl) => {
        try {
          const r = await $.process.run(promptWithdrawSessionArgv(exe, state.sessionId, reason, baseUrl), { timeoutMs: WITHDRAW_TIMEOUT_MS })
          log('-', 'prompt-withdraw-session', { why: reason, exitCode: r.exitCode })
        } catch {
          log('-', 'prompt-withdraw-session', { why: reason, exitCode: null })
        }
      }))
    }

    /** Remember (in `$.state`) that this session raised prompts on `baseUrl`, so a reload withdraws what it left open. */
    function notePromptSession(sessionId: string, baseUrl: string): void {
      const nextState = withRaise(promptsState, sessionId, baseUrl)
      if (nextState === promptsState) return
      promptsState = nextState
      void $.state.set({ plugin: 'devorch', key: 'prompts' }, nextState).catch(() => {})
    }

    async function shutdown(): Promise<void> {
      resolvesStopped = true
      for (const ctl of races.values()) ctl.abort()
      settingsPoll?.cancel()
      updatePoll?.cancel()
      settingsPending?.cancel()
      restoringTimer?.cancel()
      restoringTimer = null
      superviseTimer?.cancel()
      superviseTimer = null
      syncTimer(false)
      // The watches the mod armed itself end with the session, recorded as such (AC-7); a manual watch is restored
      // by the next session from $.state.
      for (const key of sessionEndUnwatches([...runs.values()].map((r) => ({ key: r.key, origin: originOf(r) })))) await unwatch(key, 'session-end')
      for (const run of [...runs.values()]) await stop(run)
      await flushLog()
    }

    /**
     * Auto-watch (DEV-176 AC-7, G-8): the step skill's `watch {runId}` attaches the run's work item too, with origin
     * `auto`, once the run's slug is known (its one `run context` lookup). Off with `watch.autoWatch` false, on a CLI
     * without work-item watches, or at the watch cap. The work item then carries the question and lifecycle keys; the
     * band shows the run once (`composeInput`).
     */
    async function autoAttach(run: Run): Promise<void> {
      if (!settings.autoWatch || run.entry.kind !== 'run' || !canWatchWorkItems(cli.features)) return
      const slug = await settledSlug(run)
      if (run.stopped || slug.kind !== 'ok') return
      if (watchedWorkItem(slug.slug.toLowerCase(), slug.slug)) return
      if (!underCap([...runs.keys()], `wi:${slug.slug.toLowerCase()}`).ok) return
      try {
        await watchWorkItem(slug.slug, slug.slug, run.entry.baseUrl, null, 'auto')
        log(run.key, 'auto-watch')
      } catch {
        log(run.key, 'auto-watch-failed')
      }
    }

    /**
     * Auto-watch from a DevOrch tool call (DEV-176 AC-7, TQ-11): the session opened or drove a run of this work item
     * through the plugin's MCP server, with or without the skills. Same rules as `autoAttach`: off with
     * `watch.autoWatch` false, on a CLI without work-item watches, at the watch cap, or when the person unwatched the
     * item in this session.
     */
    async function autoWatchSlug(slug: string): Promise<void> {
      if (!settings.autoWatch || settings.apiBase === null) return
      if (watchedWorkItem(slug.toLowerCase(), slug) || unwatchedByUser(unwatchedList, slug)) return
      await ensureCli()
      if (!canWatchWorkItems(cli.features)) return
      if (!underCap([...runs.keys()], `wi:${slug.toLowerCase()}`).ok) return
      try {
        await watchWorkItem(slug, slug, undefined, null, 'auto')
        log(`wi:${slug.toLowerCase()}`, 'auto-watch-tool')
      } catch {
        log(`wi:${slug.toLowerCase()}`, 'auto-watch-failed')
      }
    }

    function claim(run: Run, action: 'claimed' | 'handback', instructionId: string): void {
      run.claim = action === 'claimed' ? afterClaimed(run.claim, instructionId, run.latest) : afterHandback(run.claim, instructionId)
      log(run.key, action, { token: run.claim.submittedForToken })
      redraw()
    }

    function mainTurnStarted(): void {
      for (const run of runs.values()) {
        // The woken step skill (or the person) is running: a work-item wake is consumed too.
        run.itemWakePending = false
        if (!clearsPendingOnTurnStart(undefined, run.pendingWake)) continue
        run.pendingWake = false
        run.expiry?.cancel()
        run.expiry = null
        wakeHealth = afterWakeClaimed(wakeHealth)
        log(run.key, 'wake-consumed', { token: run.lastToken })
      }
    }

    async function setToggle(toggle: ToggleName, value: boolean | null): Promise<string> {
      toggles = applyToggle(toggles, toggle, value)
      redraw()
      try {
        await $.store.set(STATUS_VIEW_KEY, { ...toggles })
        return togglesText(toggles)
      } catch (error) {
        // Kept for this session; the next session starts from the stored (older) value.
        return `${togglesText(toggles)} (not saved: ${error instanceof Error ? error.message : 'store write failed'})`
      }
    }

    /** A new transcript path (a /clear, a resume): restart the run watch children on rungs 1-2 so `--capture` follows
     * it. Work-item watches carry no capture and are left alone. The respawn flag makes their exit a planned restart,
     * not a death (no rung change, no restart spent). */
    function respawnWatches(): void {
      for (const run of runs.values()) {
        if (run.stopped || !run.child || run.entry.kind !== 'run') continue
        run.respawn = true
        log(run.key, 'respawn-requested', {})
        void run.child.return(undefined)
      }
      // The shared events child carries every run preset's capture: restart it once with the new --capture; its
      // respawn rewrites the presets file first, so every watch is replayed (DEV-176 phase 3).
      for (const child of children.values()) {
        if (child.stopped || !child.proc) continue
        child.respawn = true
        log('events', 'respawn-requested', { why: child.baseUrl })
        void child.proc.return(undefined)
      }
    }

    ops = {
      watch, watchWorkItem, autoAttach, autoWatchSlug, probe, ensureCli, unwatch, firstSignal, evaluateAll, answer, claim, mainTurnStarted, setToggle, redraw,
      shutdown, respawnWatches, rewatch, probeAfterTurn, raisePrompt, raceRaised, withdrawPrompts, withdrawSession, promptSessionChanged,
      permissionWaitEnded,
    }

    let settingsPoll: Timer | null = null

    void (async () => {
      try {
        const env = await $.process.hookEnv()
        pluginRoot = env.CLAUDE_PLUGIN_ROOT ?? ''
        dataDir = env.CLAUDE_PLUGIN_DATA ?? ''
        sessionTag = env.CLAUDE_CODE_SESSION_ID || sessionTag
        const manifest = pluginRoot ? await readText(`${pluginRoot}/.claude-plugin/plugin.json`) : null
        modVersion = manifest ? ((JSON.parse(manifest) as { version?: string }).version ?? modVersion) : modVersion
      } catch {
        // no data folder: the log stays in memory
      }
      try {
        toggles = restoreToggles(await $.store.get(STATUS_VIEW_KEY))
      } catch {
        toggles = DEFAULT_TOGGLES // an unreadable store: both off (AC-8, AC-9 defaults)
      }
      // Named steps, so a failure says which registration the host refused and why. It is logged to companion.log in
      // the plugin data folder and toasted only when one retry a second later fails too: a plugin installed into a
      // running session may be asked to register before the session is ready.
      const registrations: [string, () => Promise<unknown>][] = [
        ['tool companion', () => $.tool.register({
          name: 'companion',
          description:
            'The DevOrch companion mod: it watches the work items this session works on. watch {workItem, baseUrl?}: ' +
            'follow a work item (slug or id) across its runs (sdlc-drive calls it when it starts work on one); the band ' +
            'shows its current run, and keeps it, shown done, after that run finishes. Changes on it toast with the ' +
            'slug and refs only: "<slug>: BQ-n answered" (with watch.wakeOnAnswer it also wakes the session), ' +
            '"<slug>: run <glyph> Complete|Failed|Cancelled", "<slug>: <ref> (<kind>) raised" and "<slug>: waiting on ' +
            'approval|sign-off" (with watch.wakeOnRun the run and gate toasts also wake it with /devorch:step ' +
            '--work-item <id>). watch {runId, baseUrl?}: ' +
            'arm the watch for a run this session drives, which owns that run\'s wakes (answers after the first event, ' +
            'at most 5 s, with the wake field); with watch.autoWatch it also watches the run\'s work item. status ' +
            '{runId?}: the wake policy in `wake` (effective "push": the companion wakes this session, run the step once ' +
            'and schedule nothing; "poll": the skill drives /loop + ScheduleWakeup with wake.fallbackWakeupSeconds; ' +
            '"unavailable": wakeMode push but the companion is unhealthy, report and stop), plus healthy, config and ' +
            'each watch with its rung, control, lease and open blocker refs. unwatch {workItem} or {runId}: stop. ' +
            'claimed {runId, ' +
            'instructionId}: call right after get_next_instruction returns CONTINUE, so that a blocker answered on ' +
            'this session\'s own lease wakes it. handback {runId, instructionId}: call right after ' +
            'apply_instruction_result.',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['status', 'watch', 'unwatch', 'claimed', 'handback'] },
              runId: { type: 'string', description: 'SdlcRun external id (GUID).' },
              workItem: { type: 'string', description: 'A work item slug or external id (GUID), for watch and unwatch.' },
              instructionId: { type: 'string', description: 'The instruction id (GUID), for claimed and handback.' },
              baseUrl: { type: 'string', description: 'The DevOrch API base URL the run lives on, when not the default.' },
            },
            required: ['action'],
          },
        })],
        ['/devorch-watch', () => $.command.register({ name: 'devorch-watch', description: 'Watch a DevOrch work item (slug or id: follows its runs; a run id watches one run). No argument: list watches.', argumentHint: '[work item] [baseUrl]', immediate: true })],
        ['/devorch-unwatch', () => $.command.register({ name: 'devorch-unwatch', description: 'Stop watching a DevOrch work item or run.', argumentHint: '<slug|id|runId|all>', immediate: true })],
        ['/devorch-answer', () => $.command.register({ name: 'devorch-answer', description: 'Answer an open DevOrch blocker.', argumentHint: '<slug> <ref> <answer...> [-- <note...>]', immediate: true })],
        ['/devorch-status', () => $.command.register({ name: 'devorch-status', description: 'Show or set the DevOrch status view: the step timer and the debug strip.', argumentHint: '[timer|debug] [on|off]', immediate: true })],
      ]
      let pending = registrations
      for (let attempt = 1; attempt <= 2 && pending.length > 0; attempt++) {
        if (attempt > 1) await $.clock.sleep(1_000).catch(() => {})
        const failed: typeof registrations = []
        for (const [step, run] of pending) {
          try {
            await run()
            if (attempt > 1) log('-', 'register-retried-ok', { why: step })
          } catch (error) {
            const why = `${step} (attempt ${attempt}, mod ${modVersion}): ${error instanceof Error ? error.message : String(error)}`
            log('-', 'register-failed', { why })
            if (attempt === 2) $.ui.toast(`Could not register ${why}. Details: companion.log in the plugin data folder`)
            failed.push([step, run])
          }
        }
        pending = failed
      }
      if (pending.length > 0) await flushLog()
      stopHookArmed = await $.fs.exists(`${cwd}/${STOP_HOOK_MARKER}`).catch(() => false)
      // The roster may already list VS Code (an IDE session); a later attach is caught by the session.attach hook.
      const surfaces: readonly string[] = await $.session.surfaces().catch(() => [])
      vscode = isVsCodeSurface(e.surface, surfaces)
      await handshake()
      // The CLI resolves every setting (files, plugin options, env); the mod only reads the view (DEV-112 K12).
      await refreshSettings()
      for (const w of settings.warnings) $.ui.toast(w)
      // DEV-295 phase 7: learn the org's AnswerBack control early, so the first prompt can already race (background).
      if (settings.apiBase) void refreshAnswerBack(settings.apiBase)
      settingsPoll = $.clock.every(SETTINGS_POLL_MS, () => void checkSettingsFiles())
      // The channel is known now (config get); the daily check may also finish while the session runs.
      await refreshUpdateNotice()
      updatePoll = $.clock.every(UPDATE_NOTICE_POLL_MS, () => void refreshUpdateNotice())
      superviseTimer = $.clock.every(SUPERVISE_TICK_MS, superviseTick)
      // DEV-282 (AC-33, G-38): a fresh load holds no prompt, so whatever the previous load of this session left open
      // is withdrawn first; only then may this load raise (a session-wide withdraw must not catch a new prompt). The
      // withdraw runs in the background so the watch restore below never waits on the platform; raising stays off
      // (prompts stay local) until it lands or times out. `$.state` is the host's for this session (it survives a hot
      // reload, it is not machine-wide), so `left` names this Claude process's own session only.
      let left: PromptsState | null = null
      try {
        left = parsePromptsState((await $.state.get({ plugin: 'devorch', key: 'prompts' })).value)
      } catch {
        // the phase 4 informational TTL expires anything left open
      }
      if (left) {
        void withdrawSession('reload', left).then(async () => {
          if (promptsState === null) await $.state.set({ plugin: 'devorch', key: 'prompts' }, null).catch(() => {})
        }).finally(() => {
          promptsReady = true
        })
      } else {
        promptsReady = true
      }
      const held = await $.state.get({ plugin: 'devorch', key: 'watched' }).catch(() => ({ value: undefined }))
      // No --since on restore: the session lost `latest` with the reload, so it needs the current position now,
      // not the next change (a parked run would otherwise leave the restored watch with nothing to wake on).
      unwatchedList = restoreUnwatched(held.value)
      for (const entry of restoreWatched(held.value)) {
        // A work item's id is learned again from its first line (no probe needed).
        if (entry.kind === 'run') await watch(entry.runId, entry.baseUrl, null)
        else await watchWorkItem(entry.key, entry.slug, entry.baseUrl, null, entry.origin ?? 'manual')
      }
      redraw()
    })()
    return started
  })

  // A VS Code client attaching later: from now on the plain text goes to the status line (no band draws there).
  on('session.attach', async (_$, e, next) => {
    const result = await next(e)
    if (!vscode && isVsCodeSurface(e.surface, [])) {
      vscode = true
      ops?.redraw()
    }
    return result
  })

  // DEV-172 (TQ-7): record this session's transcript path for `run watch --capture`. In-process, so no command hook and
  // no process per event; it covers every source (startup, resume, clear, compact), and a changed path restarts the
  // watch children when the CLI supports capture. Never blocks the session.
  on('classic.SessionStart', async (_$, e, next) => {
    const result = await next(e)
    try {
      learnSessionId(e)
      const path = transcriptPathOf(e)
      if (path !== null && path !== transcriptPath) {
        const before = transcriptPath
        transcriptPath = path
        if (captureChanged(cli.features, before, path)) ops?.respawnWatches()
      }
    } catch {
      // a malformed event changes nothing
    }
    return result
  })

  on('session.end', async ($, e, next) => {
    try {
      // DEV-282: every forwarded prompt goes with the session (one withdraw by session; none if nothing was raised).
      // In the background: shutdown never waits on the platform (AC-7).
      learnSessionId(e)
      prompts.closeAll()
      ops?.withdrawSession('session_end')
    } catch {
      // the phase 4 informational TTL expires anything left open
    }
    await ops?.shutdown()
    return next(e)
  })

  // ---- turn tracking (CC-5; spike TQ-2 default branch: main loop = agentId undefined) ---------------------------

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      turnRunning = true
      // The woken step skill (or the person's own prompt) is running: the pending wake is consumed (C3, X5).
      ops?.mainTurnStarted()
      ops?.redraw() // the idle glyph gives way to the state glyph (AC-5)
      // DEV-282: the person typed, so a waiting notice (idle_prompt) or any other main-loop prompt is gone.
      try {
        forwardWithdrawals(prompts.mainTurnStarted())
      } catch {
        // prompt code never throws into the host's turn tracking
      }
    }
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) {
      turnRunning = false
      lastTurnEnd = now()
      ops?.redraw() // idle again unless this session still holds a claim (AC-5)
      // Re-evaluate once the settle window has passed, from a timer: never submit inside the hook (D2, TQ-13).
      // Then probe the run watches the session waits on, so a silent feed is caught at the next idle (DEV-279 AC-14).
      $.clock.after(SETTLE_MS, () => {
        ops?.evaluateAll()
        ops?.probeAfterTurn()
      })
    }
    // DEV-282 (AC-34): the loop's turn ended, so its prompts are gone (aborted, or answered and run to the end).
    try {
      forwardWithdrawals(prompts.turnEnded(e.agentId ?? null, e.isAborted === true))
    } catch {
      // prompt code never throws into the host's turn tracking
    }
    return next(e)
  })

  // ---- forwarded session prompts (DEV-282 phase 7): detect, forward inform-only, withdraw -----------------------
  //
  // Every hook here returns the host's own result (next(e)) unchanged and never waits on a devorch child (AC-36, AC-7):
  // raisePrompt and withdrawPrompts only start background children. Nothing in these hooks can throw into the host.
  //
  // DEV-295 phase 7 is the one exception, and only with AnswerBack on (AC-22): an undecided main-loop permission,
  // question or plan is raised in answer mode, the hook awaits the raise (bounded) and, when the server stored answer
  // mode, races its pane against the web (race.ts). Every path but a web answer or a pane click returns the host's own
  // result, so its dialog decides.

  /** The Claude session id from any classic event (or session.end) that carries one (H7: not PreToolUse). The latest
   * one wins: a /clear or /resume inside one load switches the session, and the previous session's prompts go. */
  function learnSessionId(e: unknown): void {
    const id = sessionIdOf(e)
    if (id === null || id === promptSessionId) return
    const previous = promptSessionId
    promptSessionId = id
    if (previous !== null) ops?.promptSessionChanged(previous)
  }

  /** A detected host prompt: note it for the notice dedupe, then let the gate decide whether to raise it. With
   * `wantRace` (an undecided permission, question or plan) the raise may come back to race (RaceStart), else null. */
  function forwardPrompt(p: DetectedPrompt | null, wantRace: boolean = false): RaceStart | null {
    if (p === null) return null
    prompts.noteDetected(p)
    return ops?.raisePrompt(p, wantRace) ?? null
  }

  function forwardWithdrawals(list: Withdrawal[]): void {
    if (list.length > 0) ops?.withdrawPrompts(list)
  }

  // Permission: only a request no lower hook or rule decided is a prompt for the person (TQ-15, H5, H6, AC-38).
  on('classic.PermissionRequest', async ($, e, next) => {
    const result = await next(e)
    let start: RaceStart | null = null
    let tool: string | null = null
    try {
      learnSessionId(e)
      const decided = typeof result === 'object' && result !== null && (result as { decision?: unknown }).decision !== undefined
      if (!decided) {
        const p = fromPermissionRequest(e)
        tool = p?.toolName ?? null
        start = forwardPrompt(p, true)
      }
    } catch {
      // the local dialog is unaffected
    }
    if (start === null || !ops) return result
    // DEV-295 phase 7: answer mode. Allow once or deny only, never a lasting rule (no updatedPermissions).
    const decision = await ops.raceRaised(start, next.signal, { kind: 'permission' }, tool)
    if (decision?.kind === 'allow') return { decision: { behavior: 'allow' } }
    if (decision?.kind === 'deny') return { decision: { behavior: 'deny', message: decision.message } }
    return result
  })

  // AskUserQuestion and plan approval: the tool's own dialog follows this hook. In a hooks module the event is the
  // tool.call envelope with no session_id (H7), so the session id comes from the other events.
  // Literal names (PRE_TOOL_USE_TOOLS), so the host sees the matcher statically; fromPreToolUse checks them again.
  on('classic.PreToolUse', { tool: ['AskUserQuestion', 'ExitPlanMode'] }, async ($, e, next) => {
    const result = await next(e)
    let start: RaceStart | null = null
    let prompt: RacePrompt | null = null
    let input: Record<string, unknown> = {}
    try {
      const p = fromPreToolUse(e)
      if (p !== null) {
        input = envelopeInput(e)
        prompt = p.kind === 'question' ? { kind: 'question', questions: questionTextsOf(input) } : { kind: 'plan' }
      }
      // DEV-295 phase 7: race only a call no lower hook decided (AC-10).
      start = forwardPrompt(p, prompt !== null && !decidedPreToolUse(result))
    } catch {
      // the local dialog is unaffected
    }
    if (start === null || prompt === null || !ops) return result
    // The shapes the probe proved (DEC-9): a question answer is allow + updatedInput.answers; a plan reject is a deny
    // carrying the note; a plan approve never comes from the web (the race returns null, the native dialog decides).
    const decision = await ops.raceRaised(start, next.signal, prompt, null)
    if (decision?.kind === 'answer') return { allow: true, updatedInput: { ...input, answers: decision.answers } }
    if (decision?.kind === 'deny') return { deny: decision.message }
    return result
  })

  on('classic.Notification', async ($, e, next) => {
    try {
      learnSessionId(e)
      forwardPrompt(fromNotification(e))
    } catch {
      // a notification is only ever observed
    }
    return next(e)
  })

  // Elicitation is observe-only (DEC-3, TQ-13): the mod could only decline it, so it forwards a notice-like prompt.
  on('classic.Elicitation', async ($, e, next) => {
    try {
      learnSessionId(e)
      forwardPrompt(fromElicitation(e))
    } catch {
      // the local dialog is unaffected
    }
    return next(e)
  })

  on('classic.ElicitationResult', async ($, e, next) => {
    try {
      learnSessionId(e)
      const agent = (e as { agent_id?: unknown }).agent_id
      forwardWithdrawals(prompts.elicitationAnswered(typeof agent === 'string' && agent ? agent : null))
    } catch {
      // observed only
    }
    return next(e)
  })

  // A tool starting to run means its prompt was answered in the terminal (allowed, or the question / plan dialog
  // answered): close it now rather than at completion, so a long tool never leaves it open (AC-34), as the terminal's
  // allow (`prompt resolve --decision allow` when the CLI has session-prompt-resolve, DEV-295 AC-20). Matched by
  // tool, input hash and agent for a permission (H8), by tool_use_id for a question or plan. Costs nothing while no
  // prompt is open.
  on('tool.run', ($, e, next) => {
    try {
      if (waitingOnPermission || prompts.hasOpen()) {
        const raw = e as unknown as { tool?: unknown; tool_use_id?: unknown; agentId?: unknown }
        const agentId = typeof raw.agentId === 'string' && raw.agentId ? raw.agentId : null
        if (typeof raw.tool === 'string') {
          // Settle detection's guard: a run of the prompt's tool on its loop (hash match or not) is never read as a deny.
          const runKey = toolRunKey(agentId, raw.tool)
          toolRuns.set(runKey, (toolRuns.get(runKey) ?? 0) + 1)
          // DEV-295 F1: once the session left the permission wait, the only open permission of this tool and loop is
          // allowed by this run even when the host's input differs from the request's (prompts.ts toolRan).
          forwardWithdrawals(prompts.toolRan(
            raw.tool, () => hashOf(canonicalJson(envelopeInput(e))), agentId,
            typeof raw.tool_use_id === 'string' && raw.tool_use_id ? raw.tool_use_id : null, !waitingOnPermission))
        }
      }
    } catch {
      // the tool runs whatever happens here
    }
    return next(e)
  })

  on('turn.abort', ($, e, next) => {
    try {
      forwardWithdrawals(prompts.everything('aborted'))
    } catch {
      // the abort proceeds
    }
    return next(e)
  })

  // Esc / Ctrl+C, or a permission denied in the terminal (which is a local answer). A denial is recorded as the
  // terminal's deny only when exactly one main-loop permission prompt is open (AC-20, G-26); otherwise every open prompt
  // is withdrawn answered_locally, as before.
  on('classic.Interrupt', async ($, e, next) => {
    try {
      learnSessionId(e)
      const denied = (e as { reason?: unknown }).reason === 'permission_denied'
      forwardWithdrawals(denied ? prompts.permissionDenied() : prompts.everything('aborted'))
    } catch {
      // observed only
    }
    return next(e)
  })

  // ---- terminal outcomes and classification facts (DEV-295 phase 6, DEC-11): observe only -----------------------
  //
  // None of these hooks changes a result or waits on a devorch child: they record what the host decided, so a forwarded
  // prompt carries a truthful managedRule and closes with the terminal's own allow or deny.

  // The verdict chain's answer for a call: an `ask` is kept (CheckLedger), so the PermissionRequest that follows finds
  // its rule, ceiling and asker (the PermissionRequest payload has no rule source).
  on('tool.check', async ($, e, next) => {
    const result = await next(e)
    try {
      const facts = checkFactsOf(result)
      const raw = e as unknown as { tool?: unknown; input?: unknown; agentId?: unknown; tool_use_id?: unknown }
      // Only a real call can raise a prompt: a `$.tool.check` query has no tool_use_id.
      if (facts !== null && facts.decision === 'ask' && typeof raw.tool === 'string' && typeof raw.tool_use_id === 'string') {
        checks.note(raw.tool, typeof raw.agentId === 'string' && raw.agentId ? raw.agentId : null, raw.input ?? null, facts)
      }
    } catch {
      // the verdict stands whatever happens here
    }
    return result
  })

  // Settle detection (DEC-11): when the session stops waiting on a permission prompt and the one permission prompt that
  // was open (of any loop) does not reach tool.run within PERMISSION_SETTLE_MS, the person said no (a native No raises no
  // PermissionDenied). An allow reaches tool.run first and closes the prompt as allow, so the timer finds nothing. The
  // timer runs on the session's `$` (ops.permissionWaitEnded), not this hook's.
  on('session.state', ($, e, next) => {
    try {
      const waiting = e.status === 'waiting' && e.waitingFor === 'permission prompt'
      const ended = waitingOnPermission && !waiting
      waitingOnPermission = waiting
      // Without the CLI's resolve feature a denial has nowhere to go: the prompt closes as before (turn end, interrupt).
      if (ended && cli.features.includes(SESSION_PROMPT_RESOLVE_FEATURE)) ops?.permissionWaitEnded()
    } catch {
      // observed only
    }
    return next(e)
  })

  // The call's final result (DEC-11 B1 (c)): a refusal of a call whose main-loop permission prompt is open, matched by
  // tool and input, means the person answered No. A native No resolves the outermost call with `isError` and no `deny`
  // member (probe R, DEV-295 F2), so either counts; a call that ran was already closed as allow by tool.run. The result
  // is passed on unchanged.
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    try {
      const raw = e as unknown as { tool?: unknown; agentId?: unknown }
      const refused = refusedResult(result)
      if (refused && typeof raw.tool === 'string' && cli.features.includes(SESSION_PROMPT_RESOLVE_FEATURE) && prompts.hasMainPermission(raw.tool)) {
        forwardWithdrawals(prompts.toolDenied(raw.tool, () => hashOf(canonicalJson(envelopeInput(e))),
          typeof raw.agentId === 'string' && raw.agentId ? raw.agentId : null))
      }
    } catch {
      // the call's result stands whatever happens here
    }
    return result
  })

  on('classic.Stop', async ($, e, next) => {
    try {
      learnSessionId(e)
      forwardWithdrawals(prompts.withdraw((p) => p.agentId === null, 'stop'))
    } catch {
      // observed only
    }
    return next(e)
  })

  // ---- the race's pane (DEV-295 phase 7) ------------------------------------------------------------------------
  //
  // The pane race.ts opens (paneView): a line or two and one button per choice, stacked so a narrow terminal never cuts
  // one off. A press closes the pane with its value, which the race's waiting open receives. Literal id, so the host
  // sees the matcher statically (it equals race.ts PANE_ID).
  on('ui.render', { component: 'Pane', requestId: 'devorch-prompt' }, async ($, e, next) => {
    const view = paneView
    if (!view) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    return Box({
      flexDirection: 'column',
      children: [
        ...view.lines.map((line, i) => Text({ key: `line${i}`, wrap: 'truncate-end', ...(i > 0 ? { dimColor: true } : {}), children: line })),
        ...view.buttons.map((b, i) => Button({
          key: b.value,
          ...(i === 0 ? { variant: 'primary' } : {}),
          onPress: () => void $.ui.close({ id: 'devorch-prompt', value: b.value }).catch(() => {}),
          children: b.label,
        })),
      ],
    })
  })

  // ---- the generic event hook for other plugins (D9, AC-3): subscribe and read only ------------------------------

  on('engine.create', async (_$, e, next) => {
    const beneath: Omit<EngineInterface, 'devorch'> = await next(e)
    return {
      ...beneath,
      devorch: {
        on: (pattern: string, handler: (envelope: PlatformEventEnvelope) => void | Promise<void>) => dispatcher.on(pattern, handler),
        latest: (runId: string) => latestFor([...runs.values()].map((r) => ({ kind: r.entry.kind, key: r.key, currentRunId: r.currentRunId, latest: r.latest })), runId),
        status: () => statusObject() as never,
      },
    }
  })

  // ---- auto-watch from the plugin's own DevOrch tools (DEV-176 AC-7, TQ-11) -------------------------------------

  // A session that opens or drives a run with these tools directly, without the skills, watches that run's work item.
  // The watch starts in the background after the tool answered, and nothing here can change or fail the call.
  on('tool.call', { tool: AUTO_WATCH_TOOLS }, async ($, e, next) => {
    const result = await next(e)
    try {
      const text = (result as { deny?: unknown; text?: unknown }).deny === undefined ? (result as { text?: unknown }).text : undefined
      const slug = workItemOfToolCall(String(e.tool), e as unknown as Record<string, unknown>, text)
      if (slug && ops) void ops.autoWatchSlug(slug).catch(() => {})
    } catch {
      // the tool's result stands whatever happens here
    }
    return result
  })

  // ---- session title from the driven work item (DEV-293, DEC-1 to DEC-5) ----------------------------------------

  // Learns the title's slug, and from a leased claim_issue its issue key, from successful main-loop results of the
  // plugin's own tools. A registration of its own, so auto-watch keeps its list and a claim never starts a watch (DEC-2).
  on('tool.call', { tool: TITLE_TARGET_TOOLS }, async (_$, e, next) => {
    const result = await next(e)
    try {
      const r = result as { deny?: unknown; isError?: unknown; text?: unknown }
      if (e.agentId === undefined && r.deny === undefined && r.isError !== true) {
        const tool = String(e.tool)
        const slug = workItemOfToolCall(tool, e as unknown as Record<string, unknown>, r.text)
        const key = tool === CLAIM_TOOL ? keyOfClaimResult(r.text) : null
        title = learn(title, { key, slug })
      }
    } catch {
      // the tool's result stands whatever happens here
    }
    return result
  })

  // Titles the session on each prompt once a key or slug is known, through the hook result's sessionTitle. It runs
  // after the client's chain, never blocks the prompt and leaves a person's own name alone (decideTitle).
  on('classic.UserPromptSubmit', async (_$, e, next) => {
    const result = await next(e)
    try {
      const input = e as unknown as { prompt?: unknown; session_title?: unknown; agent_id?: unknown }
      if (typeof input.agent_id === 'string' && input.agent_id.length > 0) return result
      title = learn(title, { key: keyFromPrompt(input.prompt) })
      const existing = (result as { sessionTitle?: unknown } | undefined)?.sessionTitle
      const decision = decideTitle(title, composeTitle(title), input.session_title, existing)
      title = decision.state
      if (decision.title !== null) return { ...result, sessionTitle: decision.title }
    } catch {
      // the prompt goes on with the client's result whatever happens here
    }
    return result
  })

  // ---- the model tool (D6, D16) ---------------------------------------------------------------------------------

  on('tool.run', { tool: TOOL }, async ($, e) => {
    const raw = e as unknown as { action?: unknown; runId?: unknown; baseUrl?: unknown; instructionId?: unknown; workItem?: unknown }
    const input = { ...raw, runId: typeof raw.runId === 'string' ? raw.runId.toLowerCase() : raw.runId }
    const reply = (value: unknown) => ({ result: JSON.stringify(value) }) as never
    if (input.action === 'status') {
      const runId = typeof input.runId === 'string' ? input.runId : undefined
      const value = statusObject(runId)
      if (value.healthy === true) for (const r of runs.values()) if (!runId || r.key === runId) r.reportedHealthy = true
      return reply(value)
    }
    if (!ops) return reply({ watching: false, healthy: false, reason: 'companion not started' })
    // DEV-168: {workItem} follows a work item for the band only (no wake); {runId} below is the step skill's path, unchanged.
    if ((input.action === 'watch' || input.action === 'unwatch') && input.runId === undefined && input.workItem !== undefined) {
      if (!isWorkItemKey(input.workItem)) return reply({ watching: false, reason: 'workItem must be a slug or a work item id' })
      const key = input.workItem.toLowerCase()
      if (input.action === 'unwatch') {
        for (const k of matchingWatches(watchList(), { kind: 'workItem', key })) await ops.unwatch(k)
        return reply({ watching: false })
      }
      await ops.ensureCli()
      if (!canWatchWorkItems(cli.features)) return reply({ watching: false, reason: `devorch CLI lacks ${WORK_ITEM_WATCH_FEATURE}; update it` })
      const allowed = underCap([...runs.keys()], `wi:${key}`)
      if (!allowed.ok) return reply({ watching: false, reason: allowed.reason })
      if (input.baseUrl !== undefined && !isBaseUrl(input.baseUrl)) return reply({ watching: false, reason: 'baseUrl must be an http(s) URL' })
      // An id is resolved by the same probe as /devorch-watch, so the band shows the slug from the start (AC-7).
      let slug: string | null = null
      if (isRunId(key)) {
        const probed = await ops.probe(key, input.baseUrl)
        if (probed.kind === 'error') return reply({ watching: false, reason: probed.reason })
        if (probed.kind === 'run') return reply({ watching: false, reason: 'not a work item in the active workspace' })
        slug = probed.slug
      }
      let run: Run
      // A skill's watch of a work item (sdlc-drive) is the session starting work on it: an auto-watch (AC-7, G-8).
      const origin: WatchOrigin = settings.autoWatch ? 'auto' : 'manual'
      try {
        run = await ops.watchWorkItem(key, slug, input.baseUrl, null, origin)
      } catch (error) {
        return reply({ watching: false, reason: error instanceof Error ? error.message : 'watch failed' })
      }
      await ops.firstSignal(run)
      // Ids, a slug, an enum and booleans only (CC-4). `wakes`: an answered question on it wakes the session (AC-1);
      // `wakesOnRun`: its run finishing, being cancelled or waiting at a gate wakes it too (DEV-283, watch.wakeOnRun).
      return reply({
        watching: runs.has(run.key), kind: 'workItem', workItem: run.entry.kind === 'workItem' ? run.entry.slug : null,
        origin: originOf(run), wakes: settings.wakeOnAnswer && modWakes(settings.wakeMode),
        wakesOnRun: settings.wakeOnRun && modWakes(settings.wakeMode),
      })
    }
    if (input.action === 'watch') {
      const runId = String(input.runId ?? '')
      const allowed = canWatch([...runs.keys()], runId)
      if (!allowed.ok) return reply({ watching: false, healthy: false, reason: allowed.reason })
      if (input.baseUrl !== undefined && !isBaseUrl(input.baseUrl)) return reply({ watching: false, healthy: false, reason: 'baseUrl must be an http(s) URL' })
      let run: Run
      const existed = runs.get(runId)?.entry.kind === 'run'
      try {
        run = await ops.watch(runId, input.baseUrl)
      } catch (error) {
        return reply({ watching: false, healthy: false, reason: error instanceof Error ? error.message : 'watch failed' })
      }
      // DEV-279 AC-3: a re-watch of a watched run probes the server (10 s bound) and ingests a moved position first, so
      // a firing corrects a stale view instead of answering from the old snapshot.
      const refresh = existed ? await ops.rewatch(run) : null
      await ops.firstSignal(run)
      // Auto-watch: the run's work item follows once its slug is known (in the background; the reply does not wait).
      void ops.autoAttach(run)
      const h = healthOf(run)
      run.reportedHealthy = h.healthy
      const row = refresh ? ((statusObject(runId).runs as Record<string, unknown>[]).find((r) => r.kind === 'run') ?? null) : null
      return reply({
        watching: runs.has(runId), ...h, wake: wakePolicy(settings.wakeMode, h, settings.fallbackWakeupSeconds),
        // Re-watch only: the run's status row after the probe, whether the probe read the server, and whether it moved.
        ...(refresh ? { run: row, refreshed: refresh.refreshed, viewMoved: refresh.viewMoved } : {}),
      })
    }
    if (input.action === 'unwatch') {
      await ops.unwatch(String(input.runId ?? ''))
      return reply({ watching: false })
    }
    if (input.action === 'claimed' || input.action === 'handback') {
      const run = typeof input.runId === 'string' ? runs.get(input.runId) : undefined
      // DEV-188: a run the mod stopped watching says why (finished, refused, lost on a reconnect, ...), never just
      // "not watched", so the step skill can re-arm the watch knowing what dropped it.
      if (!run) return reply(notWatchedReply(unwatchedList, typeof input.runId === 'string' ? input.runId : ''))
      if (!isInstructionId(input.instructionId)) return reply({ ok: false, reason: 'instructionId must be a GUID' })
      ops.claim(run, input.action, input.instructionId)
      return reply({ ok: true, claimedInstructionId: run.claim.claimedInstructionId })
    }
    return reply({ error: 'action must be status, watch, unwatch, claimed or handback' })
  })

  // ---- slash commands -------------------------------------------------------------------------------------------

  /** What `matchingWatches` reads about each watch (no host call). */
  function watchList(): Parameters<typeof matchingWatches>[0] {
    return [...runs.values()].map((r) => r.entry.kind === 'run'
      ? { key: r.key, kind: 'run' as const, runId: r.entry.runId }
      : { key: r.key, kind: 'workItem' as const, slug: r.entry.slug, workItemId: r.workItemId })
  }

  /** One `/devorch-watch` list row: a work item by its slug only (AC-7); a run as before. */
  function listRow(r: Run): string {
    const p = r.latest ? positionOf(r.latest) : null
    const tail = `rung ${r.ladder.rung} ${p?.control ?? '-'} blockers ${(p?.openBlockers ?? []).length}`
    return r.entry.kind === 'workItem' ? `${r.entry.slug} (work item) ${tail}` : `${r.entry.runId} ${r.entry.baseUrl} ${tail}`
  }

  on('command.run', { command: 'devorch-watch' }, async ($, e) => {
    const parsed = parseWatchArgs(e.args)
    if ('error' in parsed) return { text: parsed.error }
    if (parsed.list) {
      const rows = [...runs.values()].map(listRow)
      // DEV-176 AC-9: the empty answer is about work items (the idle text of the status line); runs are not the headline.
      return { text: rows.length ? rows.join('\n') : NO_WORK_ITEM_REPLY }
    }
    if (!ops) return { text: 'DevOrch companion not started' }
    await ops.ensureCli()
    let plan = planWatch(parsed.target, cli.features)
    if (plan.kind === 'refuse') return { text: plan.text }
    let slug: string | null = null
    if (plan.kind === 'probe') {
      // TQ-1: one non-parking read; a work item's id answers 0, anything else in the workspace (a run id) 66.
      const probed = await ops.probe(plan.id, parsed.baseUrl ?? undefined)
      if (probed.kind === 'error') return { text: `Not watching: ${probed.reason}` }
      if (probed.kind === 'run') plan = { kind: 'run', runId: plan.id }
      else {
        plan = { kind: 'workItem', key: probed.workItemId }
        slug = probed.slug
      }
    }
    if (plan.kind === 'run') {
      const allowed = canWatch([...runs.keys()], plan.runId)
      if (!allowed.ok) return { text: `Not watching: ${allowed.reason}` }
      try {
        const run = await ops.watch(plan.runId, parsed.baseUrl ?? undefined)
        return { text: `Watching ${run.entry.kind === 'run' ? run.entry.runId : run.key} on ${run.entry.baseUrl}` }
      } catch (error) {
        return { text: `Not watching: ${error instanceof Error ? error.message : 'watch failed'}` }
      }
    }
    if (plan.kind !== 'workItem') return { text: 'Not watching' }
    const name = slug ?? plan.key
    const allowed = underCap([...runs.keys()], `wi:${plan.key}`)
    if (!allowed.ok) return { text: `Not watching ${name}: ${allowed.reason}` }
    try {
      const run = await ops.watchWorkItem(plan.key, slug, parsed.baseUrl ?? undefined)
      return { text: workItemToastText(run.entry.kind === 'workItem' ? run.entry.slug : name, 'watching') }
    } catch (error) {
      return { text: `Not watching ${name}: ${error instanceof Error && error.message.startsWith('DevOrch settings') ? error.message : 'watch failed'}` }
    }
  })

  on('command.run', { command: 'devorch-unwatch' }, async ($, e) => {
    const parsed = parseUnwatchArgs(e.args)
    if ('error' in parsed) return { text: parsed.error }
    const keys = parsed.all ? [...runs.keys()] : matchingWatches(watchList(), parsed.target)
    const stopped = keys.map((k) => runs.get(k)).filter((r): r is Run => r !== undefined)
      .map((r): StoppedWatch => (r.entry.kind === 'workItem' ? { kind: 'workItem', slug: r.entry.slug } : { kind: 'run', runId: r.entry.runId }))
    for (const k of keys) await ops?.unwatch(k)
    if (!parsed.all && parsed.target.kind === 'workItem' && keys.length === 0) return { text: `Not watching ${parsed.target.key}` }
    return { text: unwatchReplyText(stopped) }
  })

  on('command.run', { command: 'devorch-status' }, async ($, e) => {
    const parsed = parseStatusArgs(e.args)
    if ('error' in parsed) return { text: parsed.error }
    if (!ops) return { text: 'DevOrch companion not started' }
    if (parsed.show) return { text: `${togglesText(toggles)}. /devorch-status timer|debug [on|off]` }
    return { text: await ops.setToggle(parsed.toggle, parsed.value) }
  })

  on('command.run', { command: 'devorch-answer' }, async ($, e) => {
    const parsed = parseAnswerArgs(e.args)
    if (!parsed) return { text: 'usage: /devorch-answer <slug> <ref> <answer...> [-- <note...>]' }
    if (!ops) return { text: 'DevOrch companion not started' }
    return { text: await ops.answer(parsed.slug, parsed.blockerRef, parsed.answer, parsed.note) }
  })
}
