---
name: step
argument-hint: "<runId> [--expect workflow=<key>,from=<stage>,until=<stage>] | --work-item <workItemId>"
description: Processes the next instruction of a DevOrch run by dispatching its work to a devorch:step-worker subagent, keeping the main thread as a thin orchestrator; the companion mod wakes it for the next one (push) or /loop does (poll). TRIGGERS - devorch step, next devorch step, step this run, loop devorch run. USE WHEN - driving a DevOrch SDLC run one instruction at a time with /devorch:step <runId>, woken by the companion mod or repeated with /loop /devorch:step <runId>; or woken with /devorch:step --work-item <workItemId> by a reaction on a watched work item (a question answered, its run finished or cancelled, a gate waiting on a person).
allowed-tools: mcp__plugin_devorch_api__get_next_instruction, mcp__plugin_devorch_api__apply_instruction_result, mcp__plugin_devorch_api__get_run_position, mcp__plugin_devorch_api__raise_blocker, mcp__devorch__companion, Bash(uv run scripts/worktree_manage.py *), Bash(uv run scripts/app_run.py *), Bash(devorch work-item questions *), Bash(*devorch.exe work-item questions *), Bash(*/devorch work-item questions *), Bash(devorch work-item fetch *), Bash(*devorch.exe work-item fetch *), Bash(*/devorch work-item fetch *)
---

# DevOrch Step

`/devorch:step <runId>` processes the run's next instruction and, after the worker hands back, goes
straight on to the one after. Between instructions that can't start yet (a worker running, a `WAIT`), something
must wake the session again: the companion mod (**push**, realtime) or `/loop` with `ScheduleWakeup` (**poll**, timed).
The **Wake** check below decides which, on every firing.

**The main thread only orchestrates.** Never read stage docs, source files or the context bundle here, and never
call `get_context_for_instruction`. The worker does all of that. The only output per instruction is one status line.

**Tools.** Every DevOrch verb below (`get_next_instruction`, `apply_instruction_result`, `get_run_position`,
`raise_blocker`) is a tool of the DevOrch MCP server. This plugin bundles one, so the tools read
`mcp__plugin_devorch_api__<verb>`. If that server is absent, use the same verb from whichever DevOrch MCP
server this session has (for example `mcp__devorch-local-mcp__<verb>`); never mix two servers within one run, because
they may point at different backends. A `devorch` command you run yourself from Bash takes `--actor ai`, so it is
recorded as the agent's; one you hand the user to run (such as `devorch blocker answer`) does not.

## `--work-item <workItemId>`: a reaction on a watched work item

The companion mod submits `/devorch:step --work-item <workItemId>` when something happens on a work item this session
watches and the item has no run this session steps: a question was answered, the item's run finished, failed or was
cancelled, or a gate on its run is waiting on a person (the mod already showed a toast such as `<slug>: BQ-n answered`
or `<slug>: run – Cancelled`). The wake doesn't say which; read it from the server. Handle that firing before anything
else, and skip the rest of this skill unless it names a run to step:

1. Run `<devorch> work-item questions <workItemId> --json --actor ai`, where `<devorch>` is the CLI the companion
   reports (`{action: "status"}` → `cli.path`), else `devorch` on PATH. It prints refs and statuses only, never question
   text: `{slug, workItemId, currentRunId, archived, questions: [{key, kind, status}]}`.
2. If `currentRunId` is set, call `get_run_position(currentRunId)` and read `runStatus`:
   - **`Done`, `Failed` or `Cancelled`** (or `Canceled`): print one line, `<slug>: run <word>; nothing to step`, where
     `<word>` is the band's word (`Done` → `Complete`, `Failed` → `Failed`, `Cancelled` or `Canceled` → `Cancelled`),
     and end the turn. A finished run has nothing to step: don't call `companion {action: "watch"}`, don't call
     `get_next_instruction` and don't schedule a wakeup.
   - **Any other status** (a live run, one waiting at a gate included): carry on as `/devorch:step <currentRunId>` from
     the **Wake** check below: the run can move. A run waiting on a person at a gate then makes one
     `get_next_instruction` fetch, which opens the gate task or raises the sign-off blocker, and the Launch table's
     `WAIT` row reports it.
   - If `get_run_position` fails, carry on as `/devorch:step <currentRunId>` too: the Launch table stops on `DONE` and
     `ABORT`, so a finished run is never dispatched.
3. Otherwise (no `currentRunId`) print one line, `<slug>: no run to step`, and end the turn. Only when some questions
   are `RESOLVED`, name their keys: `<slug>: <keys of RESOLVED questions> answered; no run to step`; never print an
   empty key list. Don't start a run, don't schedule a wakeup and don't read the questions' text: the person decides
   what comes next (for example `/devorch:sdlc-drive`, or `start_run`).

## Wake: check it at the start of every firing

Exactly one thing wakes this session for a run. Before anything else in a firing (a launch, a wake from the mod, a
`/loop` tick or a worker's hand-back):

1. If the companion tool `mcp__devorch__companion` exists, call it with `{action: "watch", runId}`.
   Re-watching a watched run refreshes it: the mod reads the run's position from the server first (up to about 10 s)
   and answers with `refreshed` (it read the server) and `run` (the run's status row). Add `baseUrl` only when this run lives on a different
   server from the resolved `apiBase` (`devorch config get apiBase --show-origin`), such as a worktree slot
   `http://localhost:8704`. Read **`wake.effective`** and `wake.fallbackWakeupSeconds` from the answer. Don't
   re-derive the policy from `healthy`.
2. No companion tool: treat it as `poll` with a 1800-second fallback.
3. Hold that value for the rest of the firing:

   | `wake.effective` | Who wakes the session | What this firing does about it |
   |---|---|---|
   | `push` | The companion mod: it submits `/devorch:step <runId>` within seconds of the run becoming actionable (a blocker answered, a lease freed or lapsed, the run finished), and hands the wake back once if it turns unhealthy. | **Schedule no wakeup, anywhere.** If this firing runs under `/loop`, stop the loop once (`ScheduleWakeup(stop: true)`) and say in one line that the companion owns the wake now; then carry on. |
   | `poll` | You: `ScheduleWakeup` under `/loop`. | Schedule the wakeups named below. If this firing is not under `/loop` (no `ScheduleWakeup` to call), start `/loop /devorch:step <runId>` at the point where a wakeup is due instead, and end the turn; its first firing picks up from there. |
   | `unavailable` | Nobody: `wakeMode` is `push` but the companion is unhealthy. | Finish a worker's hand-back if this firing is one (steps 6 to 8, so no work is lost), then launch nothing: print `wake.reason`, say `/devorch:step <runId>` resumes the run once the companion is fixed (or `wakeMode` is set to `auto`/`poll`), stop any `/loop` with `ScheduleWakeup(stop: true)`, and end the turn. |

"Schedule a wakeup" below always means: under `poll` only, as this table says.

## Expected config: check it on the first firing

When the launcher passed `--expect workflow=<key>,from=<stage>,until=<stage>` (any subset), check it once, on the
first firing for the run, before step 1 of Launch: call `get_run_position(runId)` and compare `workflowKey`,
`fromStage` and `untilStage` with the expected values, exactly (the API matches keys exactly, so `sdlc_fast` is not
`sdlc-fast`). On a mismatch, print the expected and actual values side by side, stop any `/loop`
(`ScheduleWakeup(stop: true)`) and end the turn without launching a worker. When the position has no `fromStage` /
`untilStage` (a server older than this check), print `effective config not verified` once and go on. Without
`--expect` this check does nothing (no extra call per firing).

## A firing has two halves

Subagents run asynchronously, so one instruction spans two turns: **launch** ends the turn, and the worker's
hand-back starts **finish**.

### Launch

1. **Don't double-dispatch.** If a worker launched in this session for this run hasn't handed back, launch nothing:
   don't fetch, don't launch a second worker and don't message the running one. This holds on a wake from the mod
   too: it wakes the session when a blocker on the instruction this session holds is answered, even while that
   instruction's worker is still running, and the worker's own hand-back then drives Finish. Under `poll`, schedule
   another fallback wakeup (`wake.fallbackWakeupSeconds`); under `push`, schedule nothing. End the turn.
2. Call `get_next_instruction(runId, driverId)` and branch on `control`. `driverId` is this session's id
   (`$CLAUDE_CODE_SESSION_ID`); use the same value on `apply_instruction_result`, because the instruction is leased
   to it. The server reads the bare id and the envelope's `lease.holder` form (`driver:<id>`) as the same holder. If
   the tool doesn't offer `driverId`, omit it on both calls:

   | `control` | Action |
   |---|---|
   | `DONE` / `ESCALATE` / `ABORT` | PushNotification with the outcome and `reason`. Under `/loop`, `ScheduleWakeup(stop: true)`. Never self-heal. |
   | `WAIT` | Print the `reason` and open blockers from `get_run_position`. Under `push`, run the **WAIT cross-check** below before ending the turn: the mod wakes the session when the run can move, so its view must match the WAIT just fetched. Under `poll`, schedule a wakeup after `retryAfterSeconds` (else `wake.fallbackWakeupSeconds`). |
   | `CONTINUE` | If the companion tool exists, call it with `{action: "claimed", runId, instructionId}` (the envelope's `instructionId`), then go to 3. The claim tells the mod this lease is the session's own, so answering a blocker raised on it wakes the session. |

   **WAIT cross-check (push only).** Before ending a turn on `WAIT`, call the companion tool with
   `{action: "status", runId}` and take the row in `runs[]` for this run:
   - **Consistent: end the turn.** The row's `position` equals the fetched envelope's `position`. A row without
     `position` (an older mod) is consistent when its `control` is `WAIT` and its `reasonCode` and `instructionId`
     equal the envelope's. A fetched `WAIT` whose `reasonCode` is `lease_busy` is also consistent with a row whose
     `control` is `CONTINUE` and `leaseHeld` is `true` (the lease another driver holds).
   - **Anything else: re-watch once.** Call `{action: "watch", runId}`. End the turn only if the reply has
     `refreshed: true` and `wake.effective` is still `push`. Otherwise follow the reply's `wake.effective`: `poll`,
     schedule the wakeup as the `WAIT` row says; `unavailable` (or `refreshed: false`), print `wake.reason` (or that
     the companion could not refresh the run), say `/devorch:step <runId>` resumes the run, and end the turn.

   Branch only on `position`, `refreshed`, `wake.effective`, `control`, `reasonCode`, `leaseHeld` and
   `instructionId`; the row's other liveness fields are diagnostics.

   The answer to a blocker can be given from here with `/devorch-answer <slug> <ref> <answer> [-- <note>]` (mod) or
   `devorch blocker answer <slug> <ref> --text ... [--note ...]` (CLI); never answer it yourself. A multiple-choice
   blocker (a phase sign-off takes `approve` or `stop`) accepts only one of its option values as the answer; any
   detail goes in the note, which the server stores and hands to the phase. Anything else is refused with the options.

   Re-fetching an instruction that was dispatched but never applied returns the same `instructionId`, so resuming
   after a crash is safe.
3. **Worktree, when `node.stage` is `implement`, `review` or `qa`.**
   - **In the DevOrch workspace** (the project root has `scripts/worktree_manage.py` and `scripts/app_run.py`): the
     worktree is named after `inputs.workItemSlug`. Check `uv run scripts/worktree_manage.py list`; if it's absent,
     run `uv run scripts/worktree_manage.py create <slug>` (or `create <slug> --start` to create and start it in one
     command). Then run `uv run scripts/app_run.py up --wait` from the worktree root (exit 4 = started but not healthy
     in time; 5 = its port is held by another checkout's process). Pass its absolute path to the worker.
   - **Anywhere else**, pass `none`: the worker works in the current checkout.

   For earlier stages, pass `none`.
4. **Land the work item's attachments**, before every launch, whatever the stage: run
   `<devorch> work-item fetch <inputs.workItemSlug> --actor ai` from Bash, where `<devorch>` is the CLI the companion
   reports (`{action: "status"}` → `cli.path`), else `devorch` on PATH. Add `--base-url <url>` when the run lives on a
   different server from the resolved `apiBase` (the same rule as the companion's `watch`). It lands every attachment
   under `<sdlc root>/<slug>/attachments/`, writes nothing when nothing changed, never overwrites a locally edited
   file, and waits up to 60 seconds for a tracker intake that is still running. Read only its last line. If it exits
   non-zero, print one status line such as `<slug>: attachment fetch failed (exit 3)` and launch anyway: a fetch never
   stops a dispatch. Don't read the landed files here; the worker's context lists their paths.
5. Launch one `devorch:step-worker` subagent (this plugin's worker agent) with this prompt, then end the turn:

   ```
   runId: <runId>
   instructionId: <instructionId>
   worktree: <absolute path | none>
   driverId: <this session's id ($CLAUDE_CODE_SESSION_ID)>
   Do this step's work and any code changes, store its outputs on the platform with put_step_output, then return
   the result JSON. Parse slot JSON locally before put_step_output; if a store call fails, report its exact text,
   and don't blame driverId for an opaque failure.
   ```

   **Model and effort.** When the envelope's `spec.model` is set, pass it as the Agent call's `model`; when its
   `spec.effort` is set, pass it as the Agent call's `effort`. Leave out each one that is absent or blank, so the
   worker keeps today's inheritance (the session's model and effort). Pass the values as the envelope gives them;
   don't map, upgrade or guess them. If the Agent tool refuses the launch because of one of these values (for
   example, a model or effort it doesn't offer), relaunch once without the refused value and print one status line
   naming it, such as `implement/phases: effort xhigh refused by the Agent tool, launched without it`. A refusal for
   any other reason is not this fallback.

   The platform is the only record of a step's outputs. A machine that also wants local copies turns on
   `sdlc.localDocs`; the devorch MCP server then adds a note to the worker's step tools, so this thread never reads or
   passes the setting. To fetch a run's or work item's data from the platform, the worker (or a person
   asking about the run) uses the retrieval map, `reference/retrieval-map.md` in this plugin
   (`${CLAUDE_PLUGIN_ROOT}/reference/retrieval-map.md`, also printed by `devorch tool map`): which MCP Read tool and
   which `devorch` command returns runs, artifacts, search, requirements, questions, blockers, decisions, history,
   traceability and sessions. This thread still reads none of it.

   Under `poll`, first schedule a fallback wakeup of `wake.fallbackWakeupSeconds` (1800 by default) in case the
   worker never hands back. Under `push`, schedule nothing: the mod wakes the session if the worker's instruction
   lease lapses without a result.

### Finish (on the worker's hand-back)

6. Parse the hand-back as one JSON object. If it doesn't parse, or step 7 rejects it, relaunch the worker once with
   the error appended. On a second failure, call `raise_blocker` with type `error` and treat the run as `WAIT`.
7. Call `apply_instruction_result(runId, instructionId, <result JSON>, driverId)`. Then, if the companion tool exists,
   call it with `{action: "handback", runId, instructionId}`, so the mod stops treating that lease as the session's.
8. Print one line and nothing else about the work, such as `qa/execute DONE (pass 1) - 12/12 passed`.
9. **Don't wait for a wakeup, with or without `/loop`: go straight back to Launch step 2 in this same turn** and fetch
   the next instruction (after the Wake check, unless it said `unavailable`). A `CONTINUE` launches the next worker
   now; a `WAIT` or terminal `control` is handled by the step 2 table. This is what keeps a push-driven run snappy:
   the mod only has to wake the session when the run was waiting on something outside it.

## Anti-patterns

- Doing a step's work in the main thread.
- Echoing the worker's result, or a summary longer than the status line.
- Scheduling a wakeup, or starting `/loop`, while `wake.effective` is `push`: two wake owners fire twice.
- Skipping `claimed` after a `CONTINUE` fetch: a blocker answered on that instruction then never wakes the session.
- Polling when `wake.effective` is `unavailable`: the user chose push only.
- Merging to `main` during a run. That's a human confirmation after `DONE`.
