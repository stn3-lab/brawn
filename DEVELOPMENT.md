# GeminIron — Developer & Agent Specification

This is the technical companion to the product-facing [README.md](README.md). It covers the
architecture, configuration, guard rails, telemetry contract, and build/release pipeline for
GeminIron (`com.stn3.geminiron`), an Antigravity plugin that delegates workspace execution to local
coding agents.

The plugin is a TypeScript/Node.js **^20.19.0 || >=22.12.0** runtime bundled into self-contained
single-file artifacts. It has no runtime `node_modules` and no native addon: `dist/*.mjs` is produced by
esbuild with the Node built-ins as its only externals, and `dist/ui/side-panel.html` is one statically
inlined HTML file (the small frontend package `thinking-orbs` is bundled and inlined by
esbuild at build time, never loaded at runtime).

`dist/daemon.mjs` is the single-instance Daemon that owns jobs, worktrees, logs, settings, the HTTP/WebSocket
API, and the static side panel. `dist/server.mjs` is the MCP bridge: a thin official-SDK stdio server
that discovers the Daemon through `daemon.json`, sends bearer-authenticated loopback HTTP requests, and
forwards the six model-facing tools. `dist/hook-guard.mjs` enforces the PreToolUse/Stop/PreInvocation
policy and pushes bounded lifecycle events to the Daemon when it is reachable.

## The Two Operating Principles

1. **Product-only chat**: Chat is for product design, decisions, tradeoffs, and outcome-level
   progress. Internal noise such as shell commands, test counts, build logs, Git worktree mechanics,
   and raw job IDs stays out of the conversation unless the user asks for technical detail. The
   resident policy lives in [`rules/AGENTS.md`](rules/AGENTS.md); the staged SOP lives in
   [`skills/delegate-and-review/SKILL.md`](skills/delegate-and-review/SKILL.md).
2. **Default delegate-all**: Dispatch every workspace code, UI, test, and config edit —
   including small one-line fixes — through `dispatch_task` (default `dsh`), and use `resume_task` for
   follow-ups. Reading source files into AGY permanently bloats every later turn (the "compound token
   tax"); a fast/low-cost `dsh` job does the work without putting the file in AGY's high-base context.
   AGY only reads bounded summaries and diffs. `hooks.json` enforces strict delegation by default; see
   [Hook Guard](#hook-guard).

`dispatch_task` defaults `executor` to `dsh`, so it may be omitted entirely. Set
`GEMINIRON_DEFAULT_EXECUTOR=claude|codex|dsh` or `config.json` `{"default_executor": "codex"}` to
change the default. Explicit `executor: "claude"` / `"codex"` requests still work, and independent
review is strongest when the reviewer runs on a different engine (for example a `dsh` implementer
reviewed by `codex`).

Every dispatch carries `conversation_id` (AGY's own id from `<user_information>`), a human-readable
`task_title` in the user's language plus `batch_id`, `phase`, `depends_on`, and `assignment_reason`.
Open the **GeminIron** side panel from Antigravity so the user can follow live progress, scoped to the
current workspace root. The panel is a Daemon surface, not an MCP tool, and the cross-project view is
opt-in only.

## Architecture

- `src/` + `dist/`: self-contained TypeScript/Node.js (**^20.19.0 || >=22.12.0**) runtime bundled to
  `dist/server.mjs`, `dist/daemon.mjs`, and `dist/hook-guard.mjs` (Node built-ins only). `src/` is
  layered by domain — `mcp/` (thin official-SDK bridge: `daemon_client.ts`, `tools.ts`, `server.ts`),
  `daemon/` (single-instance lifecycle, HTTP/WebSocket routes, auth), `jobs/` (dispatch, executors, git),
  `telemetry/` (usage, stream parsing), `wake/` (completion notifier, attention), `guard/` (hook guard),
  `cockpit/` (dashboard aggregation, host-neutral actions), and `shared/` (constants,
  settings, utils) — with tests co-located next to the module they cover
  (`src/**/*.test.ts`, `ui/src/**/*.test.ts`). `src/daemon/` never imports `src/mcp/`.
- `shared/contracts/`: the **single source of truth for every wire DTO** exchanged between the
  backend and the panel. `monitor.ts` owns Context & Usage payloads, `trajectory.ts` owns the
  Trajectory surface, and `cockpit.ts` owns the snake_case Cockpit Bridge payload. These modules
  contain pure TypeScript declarations with zero runtime imports,
  zero `node:*`/`src/`/`ui/`/DOM dependencies, and therefore cost **0 bytes** in both bundles.
  `src/cockpit/bridge/types.ts`, `ui/src/trajectoryContract.ts`, and
  `ui/src/cockpit/contract/types.ts` re-export these shapes instead of redefining them. A contract
  test (`shared/contracts/contracts.test.ts`) enforces the boundaries: no non-test file under `src/`
  may import from `ui/`, no shared module may import `src/`, `ui/`, or `node:*`, and a live
  `buildCockpitState` payload must normalize through the panel contract without drift.
  - Async background job execution (`dispatch_task`) plus a zero-token completion notifier
    (`src/wake/notifier.ts`): AGY dispatches and goes idle, and the conversation is woken once per batch
    when the work finishes.
  - `hooks.json` + `dist/hook-guard.mjs`: a PreToolUse guard (`geminiron-agy-guard`) against raw-log
    reads, poll loops, and direct edits, plus a `Stop` hook that records AGY's own `fullyIdle` verdict
    so completion wake-ups never land mid-turn.
  - Streaming step tracking for DeepSeek Harness NDJSON, Claude `stream-json`, and Codex `--json`
    output.
  - Human-friendly activity translation: `stage`, `activity_label`, and `stage_progress`.
  - Heartbeat and liveness fields: `last_activity_at`, `idle_sec`, and `timeout_reason`.
  - Resume-chain folding: `root_job_id`, `attempt_index`, and `attempt_count`.
  - Scheduler metadata: `task_title`, `batch_id`, `phase`, `depends_on`, `assignment_reason`.
  - Project isolation: each job persists `project_root`/`project_name`; dashboard tools strictly
    filter jobs, batches, and summary to the active project (or `__all__`).
  - Native session continuation (`resume_task`) and isolated Git worktrees (`use_worktree`, branches
    under `geminiron/<task_id>`, `merge_task`).
  - On-demand bounded diff/log inspection (`inspect_task`).
  - `src/cockpit/context_monitor.ts`: cached, bounded Context & Usage aggregation across Antigravity
    transcripts and dispatched jobs.
- `dist/ui/side-panel.html`: single-file side-panel bundle served by the Daemon, built from `ui/` by
  esbuild.
- `rules/AGENTS.md`: resident product-first and delegation policy (kept deliberately small; a
  contract test caps its size).
- `skills/`: user-level skills shipped with the plugin.
  - `delegate-and-review`: Product direction -> Explore -> Dispatch (default `dsh`) -> Review ->
    Merge workflow.
- `.agents/skills/self-improve`: project-level contributor skill for safely evolving this plugin in
  isolated worktrees. It is never published to the plugin install directory.

## Task-Splitting Granularity

Split work by **natural problem boundaries** such as architecture, file domain, or the explore →
implement → review handoffs — not mechanically by expected duration or turn count. The mode resolves
from `GEMINIRON_GRANULARITY`, then `<state_dir>/config.json`, then the plugin-root `config.json`, and
defaults to `balanced`:

- `coarse`: Use one strong executor end-to-end for tightly coupled work.
- `balanced` (default): Split along natural module, frontend/backend, and review boundaries.
- `fine`: Split each independent change for maximum parallelism and short executor context.

Invalid values fall back to `balanced`. The resolved mode is exposed as `delegation_granularity` in
the dashboard payload.

## State and Data

- Default state dir: `~/.gemini/antigravity/plugin_data/geminiron` (respects `PLUGIN_DATA`, then
  `GEMINIRON_STATE_DIR`).
- The state dir carries a `.package-id` file containing `com.stn3.geminiron`; the MCP server stamps
  it on startup (`ensureStateDir`) and `scripts/publish.mjs` stamps it during publish.
- `scripts/publish.mjs` creates the canonical state directory and stamps `.package-id`; it never
  copies or mutates history from older state roots.
- Explicit state directories stay fully isolated. Context & Usage reads only
  `<state_dir>/jobs/*/meta.json`.

## Environment Variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `PLUGIN_DATA` | State directory override (highest precedence) | unset |
| `GEMINIRON_STATE_DIR` | State directory override (after `PLUGIN_DATA`) | unset |
| `GEMINIRON_DEFAULT_EXECUTOR` | Default executor when `dispatch_task` omits `executor` | `dsh` |
| `GEMINIRON_GRANULARITY` | Task-splitting mode (`coarse` / `balanced` / `fine`) | `balanced` |
| `GEMINIRON_DSH_BIN` / `DSH_BIN` | Override the `dsh` binary path | PATH discovery, then the macOS app bundle |
| `GEMINIRON_DSH_PROFILE` | Harness profile passed as `--profile` | `headless` |
| `GEMINIRON_DSH_PATCH` | Extra `.yml` overlay appended to the generated model patch | none |
| `GEMINIRON_STRICT_DELEGATE` | Hook guard: allow direct AGY code/config edits when `0` / `false` / `off` / `no` | strict (deny) |
| `GEMINIRON_NATIVE_CONFLICT_PROMPT` | Hook guard: skip the native `/swarm` / `run_workflow` / `invoke_subagent` conflict prompt when `0` / `false` / `off` / `no` | prompt enabled |
| `GEMINIRON_DIRECT_EDIT_EMERGENCY` / `AGY_DIRECT_EDIT_EMERGENCY` | Emergency bypass of the edit rule for MCP bridge recovery | unset |
| `GEMINIRON_POLL_GUARD_DISABLE` | Turn off the poll rules only | unset |
| `GEMINIRON_POLL_GUARD_STATE` | Inspect/poll dedup state file | `$TMPDIR/geminiron-agy-guard/polls.json` |
| `GEMINIRON_NOTIFIER_DISABLE` | Disable the completion notifier | unset |
| `GEMINIRON_SIDEBAR_TITLE_STATUS` | Override the sidebar status-prefix setting | setting value |
| `GEMINIRON_AUTO_OPEN_PANEL` | Override the automatic cockpit-panel toggle (`0` / `false` / `off` / `no` disables it) | setting value (`true`) |
| `GEMINIRON_NO_BROWSER_OPEN` | Never launch a real browser from the standalone Daemon | unset |

## Side Panel

The side panel has exactly one entrypoint, the **GeminIron** cockpit served by the Daemon at `/`.
It is a plain HTTP + WebSocket browser app: REST calls go to `/api/*`, live invalidations arrive on
`ws://127.0.0.1:<port>/api/events`, and the page bootstraps `/api/auth/session` before opening
the socket.

Two hosting modes share that bundle:

- **Antigravity Sidecar** — `sidecars/cockpit/sidecar.json` launches `../../dist/daemon.mjs`.
  The host injects `/preload.js`, so `window.sidecar.fetch` carries `X-Sidecar-Token`, the UI
  follows `onWorkspaceChange`, and host actions use `agent.sendMessage` / `ui.toggleAuxPane` /
  `ui.setTabTitle`.
- **Standalone browser** — open `http://127.0.0.1:<port>/?token=<token>` once; the redirect sets
  the HttpOnly `geminiron_session` cookie and later visits work without a URL token. Host-only
  actions fall back to clipboard copy plus a toast.

The development workbench (`npm run dev:ui`) serves the same `/preload.js` contract with fixture
routes, so the panel can be exercised without a live host.
It is the unified cockpit for scheduling topology and live Context & Usage telemetry: conversation
switching, message/system/MCP/skills/memory breakdown, alert cards, the full per-turn cache list, and
historical cost/usage for `5h`, `since_reset`, `today`, `7d`, and `all`. The panel talks to the Daemon's
HTTP/WebSocket API; the MCP bridge exposes no app-only tools and no HTML resources for it.

Open **GeminIron** from Antigravity to switch it to the current workspace and isolate it. A panel
without an owner is an honest **unbound** panel that waits for the user to pick a session instead of
borrowing another conversation's jobs. Use the cross-project view only on explicit request:

```json
{"project_root": "/path/to/current/project", "batch_id": "auth-refactor", "selected_job_id": "codex-101010-abcdef", "limit": 40}
```

Opening a brand-new project with zero jobs returns an empty `jobs`/`batches` list plus
`active_project`, so the UI shows a serene empty state instead of another project's history. The
dashboard payload also includes top-level `active_project`, `capabilities` (`dsh`, `claude`, `codex`,
`agentapi`), `default_executor`, and `projects` (`project_root`, `project_name`, `running`, `total`,
`updated_at`), and each job carries `project_root`/`project_name`. Older `meta.json` files without
`project_root` are backfilled from `worktree.repo_root`/`original_cwd`. The Daemon serves the single
**GeminIron** panel at `/` from the `dist/ui/side-panel.html` bundle. If that bundle is absent, it
returns a build hint instead of a blank page.

### Activity Payload

Each dashboard job includes:

- `stage`: `preparing`, `thinking`, `working`, `verifying`, `done`, or `blocked`.
- `activity_label`: concise product-friendly Chinese status text.
- `stage_progress`: `1..4` for the living-canvas progress indicator.
- `last_activity_at`: latest step timestamp, else the newest stdout/stderr mtime, else `created_at`.
- `idle_sec`: seconds since last activity while running, otherwise `0.0`.
- `timeout_reason`: `null`, `"wall_clock"`, `"idle"`, or `"loop_guard"`.
- `root_job_id`, `attempt_index`, `attempt_count`: retries are folded into one logical task node.

## Dispatch-and-Idle, Wake-on-Completion

AGY's planner loop is the expensive part: every wake-up replays the whole conversation, so the goal
is to wake it **as rarely as possible**, and only when there is something new to decide.

1. `dispatch_task` / `resume_task` returns immediately with a `job_id`.
2. AGY tells the user what it dispatched and **ends its turn**. No waiter, no `schedule`, no polling,
   and no repeated `inspect_task` loop.
3. The GeminIron MCP server runs a zero-token notifier (`src/wake/notifier.ts`, every 2s, filesystem reads
   only). When every job from a batch reaches a terminal state it injects **one** short message into
   the originating conversation via `agentapi send-message`, which resumes the conversation exactly
   like the user typing.
4. AGY reviews that message, pulls bounded detail with `inspect_task` if needed, and dispatches the
   next phase.

The origin conversation is discovered from the PreToolUse hook payload (`conversationId`), stored in
`<state>/active_conversation.json`, and stamped into each job's `meta.json` as
`origin_conversation_id`. Jobs are announced exactly once (`notified_at`), coalesced per conversation,
and skipped while the conversation is still busy so a completion never interrupts an active answer or
a user's message.

Normal completions wait for the whole batch to settle (`batch_id`) and then produce one consolidated
wake. A terminal failure in the batch breaks that barrier and wakes promptly so the Brain can intervene.
Intentional `canceled` tasks never wake. If the user chatted while the job ran, the wake is not parked in
an inbox forever: once the Brain is `IDLE`, a short quiet window (`GEMINIRON_WAKE_IDLE_DEBOUNCE_MS`,
default `5000`) with no new user turn delivers the completion with a short continuity note. A new user
turn during that window restarts it. `GEMINIRON_BATCH_SETTLE_MAX_SEC` (default `900`) bounds how
long a stale non-terminal sibling may hold a completed batch wake.

"Busy" is Antigravity's own verdict, not a guess: the `Stop` hook payload carries `fullyIdle` (true
only when all background tasks are done), and `hook-guard.mjs` stores it per conversation in
`<state>/conversation_state/<conversationId>.json`. A positive verdict is honoured for 10 minutes, a
negative one for 2 minutes; with no Stop hook recorded the notifier falls back to transcript quiet
time.

`schedule` is Antigravity's own built-in timer, not part of this plugin. When the notifier is working
it is unnecessary for task tracking; the guard still blocks it as a poller (task id / "check the tasks"
wording) while tasks are running, but leaves genuine reminders and cron reports alone. Override the
poll rules with `GEMINIRON_POLL_GUARD_DISABLE=1`; dedup state lives in
`$TMPDIR/geminiron-agy-guard/polls.json` (override with `GEMINIRON_POLL_GUARD_STATE`).

`inspect_task` is throttled only in the wasteful case: a repeat for the *same* task while that task is
still `running` is denied for 3 minutes. Reading details after completion — which is what the wake-up
message asks for — is always allowed.

A wake-up is only considered already delivered when the transcript contains a `[GeminIron]` line
naming that job. A bare job id is not enough: `dispatch_task` echoes the id back in its own result, so
id-only matching silently swallowed the real completion for every task the orchestrator had just
dispatched.

**Dispatch response.** A dispatch response carries one instruction only — `end_your_turn: true` —
because offering a wait command next to "end your turn" teaches the model to keep waiting. The side
panel polls the dashboard on its own without any model calls. The notifier is disabled with
`GEMINIRON_NOTIFIER_DISABLE=1`.

`dispatch_task` and `resume_task` default to a 4-hour wall-clock budget (`timeout_sec=14400`) and
accept up to 24 hours (`86400`). A two-tier silent heartbeat watches output: 3–5 minutes without new
output raises an amber warning on the GeminIron canvas, and 15–20 minutes without output triggers a
stall wakeup/termination (`idle_timeout_sec=1080` by default). Idle termination records
`status="timed_out"` and `timeout_reason="idle"`; wall-clock expiry records
`timeout_reason="wall_clock"`.

Worker PIDs are persisted as soon as a subprocess starts. If the MCP server restarts while a process
is gone, stale running jobs are closed out at the next notifier tick: the worker's own log decides. A
trailing `turn.completed` (Codex) or `result` event (Claude) is recorded as `completed`, a trailing
failure event as `failed`, and anything else as `interrupted`. That distinction matters — announcing a
finished job as "interrupted" makes the orchestrator redo completed work. The same log-based verdict
is used by the job manager's own liveness check, and both paths wait until `stdout.log` has been quiet
for 3 seconds, because a worker that exits cleanly is often observed a beat before its last JSONL line
is flushed and `finalize` writes the real status. The recovered summary is also written back to
`last_message.md` so the wake-up message stays useful. Mock or live jobs without a recorded PID, and
jobs still owned by the current process, are never marked interrupted.

Completions that land within 45 seconds of an earlier wake-up are held for the next tick, so staggered
finishes still cost one context replay instead of one each.

Cancelling a job also works across a restart: if this process holds no `ChildProcess` handle, the
persisted `pid` is signalled directly (process group first, then the pid), so the detached executor
cannot keep running and spending quota after cancellation.

## Objective Telemetry, Diff Scope, and Loop Guard

There is no `gate_status` and no pass/fail checklist synthesized from logs. Success is judged from
objective facts plus the reviewer's own reading:

- `status` and `exit_code` — the executor process verdict.
- `last_message` — the executor's own report, including its test/build output.
- `telemetry` — tokens, cache hit rate, turns, tool calls, errors, and cost.
- `loop_health` / `loop_warning_reason` — `ok` / `warning` / `tripped`.
- `verification.diff_scope` — `files_changed`, `insertions`, `deletions`, and
  `outside_allowed_paths` (informational, never a blocking gate).
- `verification.review` — optional cross-engine review linkage (`pending` → `approved` /
  `changes_requested`) plus `cross_reviewed`.
- `health_summary` (batch level) and `project_health_summary` (project level) — token/error rollups.

Loop guard defaults: `max_consecutive_errors=12` trips a hard circuit breaker (`loop_guard`, job
marked failed) when an executor thrashes on repeated errors; `max_turns=0` means no turn cap.
Warnings fire at 5 consecutive errors, 60 turns, or 15M tokens without killing the job. Pass
`allowed_paths=[...]` (repo-relative prefixes) for scoped work; out-of-scope changes are reported
honestly as `verification.diff_scope.outside_allowed_paths`.

## Hook Guard

`hooks.json` registers a `PreToolUse` hook (`node ./dist/hook-guard.mjs`, id `geminiron-agy-guard`)
for the read, edit, run, `schedule`, `call_mcp_tool`, `dispatch_task`, `resume_task`, `inspect_task`,
`list_tasks`, `merge_task`, `cancel_task`, `swarm`, `run_workflow`, `invoke_subagent`, `read_board`,
`swarm_wait`, and `post_board` tool sets. It returns `{"decision":"deny"}` when AGY tries to:

- read `jobs/<id>/stdout.log` or `stderr.log` directly;
- edit or write code/config files outside `~/.gemini/antigravity/brain/` — **denied by default** under
  strict delegation; opt out with `GEMINIRON_STRICT_DELEGATE=0` (or `false` / `off` / `no`) to allow
  direct edits;
- use the built-in `schedule` timer as a task poller while tasks are running (prompts naming a task id,
  `inspect_task`, `list_tasks`, or "check/watch/monitor the tasks"). Timed reminders and cron reports
  are not polling and pass through;
- re-read `inspect_task` for the *same* task while it is still `running` (3-minute cooldown). This is
  the loop that costs a full context replay each time. Details for a finished task are always allowed.

For Antigravity's native Orchestrator, `/swarm` write/control actions, `run_workflow`, and any
`invoke_subagent` type outside the non-coding allowlist return `{"decision":"ask"}`: their global rules
and worker writes can conflict with GeminIron's MCP tools and strict delegation, or nest GeminIron calls.
Read-only `/swarm` `status`/`models` and the complementary `browser`, `research`, and `image-generator`
subagents pass silently. `GEMINIRON_NATIVE_CONFLICT_PROMPT=0` (`false` / `off` / `no`) bypasses the prompt.

Board tools persist deterministic focus per exact conversation: `read_board`, `swarm_wait`, and
`post_board` allow the call and write `native_board: true` into
`<state>/conversation_state/<conversationId>.json`, so later `PreInvocation` hooks in that conversation
do not move `active_conversation.json` or `by_project` focus. The rule is a persistent flag, not a
lease or TTL. `schedule` calls carrying `IsDaemon: true` are always allowed (swarm monitors and user
daemon crons are not model polling). A workspace/project candidate must be an absolute path before it
can be recorded as `project_root`, so native enum values such as `workspace: "share" | "branch" |
"inherit"` can never become a path.

The same hook records `conversationId` into `<state>/active_conversation.json`, which is how a
dispatch learns where to deliver its completion wake-up. Only GeminIron MCP calls (`ServerName`
matching the bridge, or one of this plugin's tool names) may update that binding — otherwise a tool
call in any other open conversation would silently re-route completions to the wrong chat.

Artifact and scratch writes under `~/.gemini/antigravity/brain/` are always allowed. The guard fails
open (prints `{}`, exits 0) on malformed payloads. Strict delegation is on by default; opt out with
`GEMINIRON_STRICT_DELEGATE=0` (`false` / `off` / `no`), and `GEMINIRON_DIRECT_EDIT_EMERGENCY=1` (alias
`AGY_DIRECT_EDIT_EMERGENCY=1`) bypasses the edit rule for MCP bridge emergency recovery. Use
`inspect_task(task_id=..., log_tail_lines=...)` for a bounded log tail instead.

The same `hook-guard.mjs` is also registered for AGY's `Stop`, `PreInvocation`, and `SessionStart`
events. Stop writes no model-visible output; it persists `{fully_idle, terminationReason}` per
conversation so the notifier can tell
"turn really ended" from "no transcript writes for 8 seconds". Without that distinction a wake-up
could be injected while the orchestrator was still finishing its own turn, which forced an extra
re-plan. `Stop` handlers are a **flat** list (`[{type, command, timeout}]`), unlike `PreToolUse`'s
`matcher` + `hooks` grouping; using the grouped shape makes AGY reject the whole file (`command hook
must specify 'command'`) and silently drop the `PreToolUse` guard too, so the branding test asserts
the flat shape. `PreInvocation` and `SessionStart` are registered the same flat way.

Every lifecycle handler also fires a best-effort `POST /api/host/hook-event` to the Daemon with a hard
400ms timeout and `Authorization: Bearer <daemon token>` from `daemon.json`. If the Daemon is absent or
slow, the hook silently keeps its local file state and never blocks or fails the host turn.

### Automatic cockpit panel

`auto_open_panel` (default `true`) decides whether the cockpit surfaces itself. In **sidecar** mode
(`daemon.json` carries `mode: "sidecar"`) a `PreToolUse` for `dispatch_task` sets
`panel_pill_pending: true` in `conversation_state/<id>.json`; the very next `PreInvocation` for that
exact conversation atomically flips `panel_pill_shown: true` and returns the protojson-shaped
`{"injectSteps":[{"systemMessage":{"systemMessage":"","metadata":{"user_markdown":"[GeminIron](sidecar://geminiron/cockpit/)"}}}]}`.
The empty message text costs zero model tokens and the pill is emitted at most once per conversation;
both writes preserve `native_board` and `fully_idle`. In **standalone** mode the Daemon's first
`POST /api/tasks` dispatch per conversation launches `open` / `xdg-open` / `cmd /c start` on
`http://127.0.0.1:<port>/?token=<token>` via a detached `spawn` (no shell interpolation). Tests and
CI never launch a browser (`VITEST`, `NODE_ENV=test`, `GEMINIRON_NO_BROWSER_OPEN=1`), and
`createDaemonServer({ openBrowser })` injects a deterministic opener.

MCP arguments reach the hook double-encoded: `ToolName` and `ServerName` arrive as JSON string
literals (`"\"inspect_task\""`), so the guard unwraps them before matching.

## DeepSeek Harness (`dsh`) Configuration

`dsh` is discovered in a fixed order: `GEMINIRON_DSH_BIN`, `DSH_BIN`, `PATH`, then the macOS DeepSeek
Harness app bundle. A resolved binary must answer `dsh --version` for the `dsh` capability to report
healthy, so a stale override is never mistaken for a working executor.

When a task carries a `model` override, GeminIron writes a per-job `dsh-model-patch.yml` beside the
last-message file and passes it to the harness. A user-supplied `GEMINIRON_DSH_PATCH` is layered on
top, so global harness configuration is preserved.

## Standalone Mode

The MCP server, GeminIron dashboard, and Context & Usage monitor run without DeepSeek Harness, Claude
Code, Codex CLI, or AgentAPI. When none of `dsh`, `claude`, and `codex` is on `PATH`, the idle GeminIron
standby strip shows a calm hint (`仅上下文监控 · 未检测到 dsh / claude / codex CLI`) while the 1:1
Context card, history, and telemetry remain fully functional. Dispatching to a missing executor fails
before any job state is created and returns an installation hint; it never silently falls back to
another executor. AgentAPI is only needed for automatic completion wake-ups; manual waiting and the
dashboard still work without it.

## Cockpit Mode

The upgraded **GeminIron** surface defaults to Cockpit mode: an Orb topology (AGY brain → workers →
cross-engine review), a priority pulse with hotspot drill-down, objective diff/review evidence and
changed-file cards, plus a **Context / Token Savings** tab with the live context meter, cache TTL
countdown, and a brain-vs-local savings ledger. The unified side panel embeds the same component
without duplicating the footer row, and its cockpit payload carries the full Context & Usage contract
so the existing history, conversation switching, detailed component lists, alerts, cache list, and
saved monitor settings remain available in the single surface.

Each orb uses one visual grammar across harnesses: a static 3D silhouette identifies the harness, the
core logo identifies the model, dust-shell motion identifies the lifecycle, and colour plus clock
identify health. `dsh` uses DeepSeek's cobalt/indigo family (`#4D6BFE`) so its harness and default
DeepSeek model stay visually aligned without conflating a DeepSeek model running under another
harness. The motion presets come from the MIT-licensed `thinking-orbs` engine; the static silhouettes,
core logos, and shared executor identity live in `ui/src/orbFamily.ts` and `ui/src/executorRegistry.ts`.

The cockpit is delivered exclusively through `dist/ui/side-panel.html`.

## Dispatch Example

```json
{
  "prompt": "Implement the streaming parser and run the test suite.",
  "cwd": "/path/to/repo",
  "role": "implementer",
  "task_title": "实现流式任务解析",
  "batch_id": "geminiron-streaming",
  "phase": "execute",
  "depends_on": ["dsh-101000-abc123"],
  "assignment_reason": "Default DSH executor; the exploration already ran here",
  "timeout_sec": 14400,
  "idle_timeout_sec": 1080
}
```

`executor` is optional and defaults to `dsh`. Pass `"executor": "claude"` or `"executor": "codex"`
only when the user asks for that engine or when a cross-engine review needs a different reviewer.

Valid phases are `explore`, `plan`, `execute`, `review`, `verify`, and `other`. `resume_task` inherits
`batch_id`, `task_title`, and `phase` unless overridden; it also marks a failed/timed-out/interrupted/
canceled parent `resolution.kind="resumed"`. `dispatch_task` accepts `supersedes: [task_id, ...]` (max 20)
to mark scoped terminal failures `resolution.kind="superseded"`, and `cancel_task` accepts `reason` to mark
a terminal failure `resolution.kind="dismissed"` (or to record why a live task was canceled). The sidebar
counts only unresolved failures, so resumed/superseded/dismissed history no longer keeps a red light; a
pending completion shows the bell instead. Worktree jobs report `worktree_status` as `none`, `isolated`,
`merged`, or `cleaned`.

## Prompt Regression Protection

A static contract test (`tests/e2e/prompt_contract.test.ts`, zero cost) keeps the resident prompt
consistent with the code and the intended behavior: it caps `rules/AGENTS.md` size, asserts the core
behavioral invariants are present in `rules/AGENTS.md` and `skills/delegate-and-review/SKILL.md` and
cross-checks every tool name and key argument the prompts reference against `TOOL_DEFINITIONS`
exported from `src/mcp/tools.ts`.

## Build, Test, and Publish

The plugin ships one statically inlined side-panel HTML bundle served by the Daemon, so no frontend
toolchain is needed at runtime.

```bash
npm run typecheck                          # typecheck root + ui
npm run build:all                          # build dist/*.mjs and dist/ui/side-panel.html
npm --prefix ui run analyze                # build, then print side-panel.html byte composition
npm test                                   # build dist/*.mjs, then run the complete Vitest suite
npm run test:unit                          # run Vitest without rebuilding dist/
npm run test:watch                         # Vitest watch mode
npm run publish:local                      # typecheck, build, test, and sync to ~/.gemini/config/plugins/geminiron
npm run publish:local -- --build-ui        # accepted for compatibility; the UI bundle is always rebuilt
npm run publish:local -- --skip-tests      # rebuild and sync without the typecheck/test gate
npm run publish:local -- <target_dir>      # publish into an explicit directory
npm run package:release                    # verify, then pack .tar.gz, .zip, and SHA256SUMS.txt
```

`npm --prefix ui run analyze` runs the normal UI build with esbuild `metafile: true` and prints
`dist/ui/side-panel.html`'s exact byte breakdown: the inline `<script>`/`<style>` totals plus the top
bundled modules and totals grouped by third-party dependency (`thinking-orbs`, …), our own
`src/` directory (`src/app/`, `src/cockpit/`, …) and inline CSS.
Use it before changing the size budget.

`ui/build.mjs` enforces two different ceilings on purpose:

- **1 MiB performance budget (soft):** the build prints a warning and still succeeds, so a feature can
  land and be slimmed down afterwards.
- **10 MiB platform hard limit (error):** the maximum size the host will load for a single side-panel
  bundle; exceeding it fails the build.

`scripts/publish.mjs` uses only Node.js built-ins, so it runs identically on macOS, Linux, and Windows
with no `rsync` or shell dependency. It honours `GEMINIRON_PLUGIN_DIR` (or a positional target) to
publish elsewhere and then prepares `~/.gemini/antigravity/plugin_data/geminiron` with a clean
`.package-id`. It copies a closed whitelist of runtime files (`plugin.json`, `mcp_config.json`,
`hooks.json`, `README.md`, `README.zh-CN.md`, `CHANGELOG.md`, `DEVELOPMENT.md`, `LICENSE`, `assets/`,
`rules/`, `skills/`, `dist/`) and never the source, tests, scripts, `shared/` contracts, or
project-level `.agents/` tree. It promotes `dist/THIRD_PARTY_LICENSES.txt` to the plugin root and
omits the nested copy so the installed layout mirrors a release archive; it also heals a dirty target
by removing stale `.agents/`, `release/`, `server/`, `ui/`, `scripts/`, `tests/`, `shared/`,
`dist/ui/dashboard.html`, `dist/ui/cockpit-widget.js`, and `dist/wait-jobs.mjs` artifacts. Any
`*.test.*` file that reaches the payload is scrubbed, and the publish fails if one survives.

Before deleting anything, the publisher verifies that the target is safe to clean: it must not exist,
must be empty, or must already contain a `plugin.json` whose `name` is `geminiron` (or a
`.geminiron-managed` marker). A non-empty unrelated directory is refused with an actionable error, so
an accidental `GEMINIRON_PLUGIN_DIR=~/Documents` cannot erase user files.

`scripts/publish.sh` is a thin compatibility wrapper that execs the Node script, so existing
`./scripts/publish.sh` invocations keep working on macOS and Linux.

### Test layout

`npm test` runs `npm run build` first, then Vitest. The build guarantees the two production
bundles (`dist/server.mjs`, `dist/hook-guard.mjs`) are fresh for the
subprocess and packaging E2E suites. Use `npm run test:unit` for a
fast run without rebuilding (it requires an existing `dist/` for the E2E tests), or
`npm run test:watch` while iterating.

`vitest.config.ts` discovers `*.test.ts` directly from `src/`, `ui/src/`, `tests/`, and
`shared/`; no test bundling or intermediate `.test-dist/` directory exists. It excludes `dist/**`, `.test-dist/**`,
`node_modules/**`, and `ui/node_modules/**`, and runs in the Node environment with the `forks` pool
(so suites that mutate `process.env`, call `process.chdir()`, spawn child processes, or install
signal handlers stay isolated). Test and hook timeouts default to 30 seconds so unit-test hangs
fail fast; the packaging E2E publish tests opt into a 180-second per-test budget, which exceeds
the 120–180-second child-process timeouts they wrap. Runtime and development/build tooling
(including Knip) both require Node.js `^20.19.0 || >=22.12.0`.
Node 22.5+ is recommended for native `node:sqlite`. On Node 20–22.4 the conversation store falls
back to the `sqlite3` CLI when installed and otherwise degrades gracefully. Tests that need
`node:sqlite` skip themselves when it is unavailable, so the Node 20 CI jobs on Ubuntu and Windows
verify that path.

Tests are organised by *module*, not by development phase or version:

| Location | What lives there |
| --- | --- |
| `src/**/<module>.test.ts` | Backend unit tests, co-located with the module they cover: `src/jobs/`, `src/telemetry/`, `src/wake/`, `src/guard/`, `src/cockpit/`, `src/mcp/`, `src/shared/`. |
| `ui/src/**/<module>.test.ts` | Frontend unit tests next to their module: `ui/src/cockpit/cockpitContract.test.ts`, `topology.test.ts`, `gitGraph.test.ts`, `gitGraphMerge.test.ts`, `cockpitView.test.ts`, `ui/src/trajectoryTimeline.test.ts`, … |
| `shared/contracts/contracts.test.ts` | Wire-contract integrity: static import-boundary enforcement plus a live backend -> panel normalization round-trip. |
| `tests/e2e/` | End-to-end and cross-subsystem contracts: the real stdio MCP session, settings persistence across the host boundary, plugin packaging/publish, prompt contract, UI workbench. |
| `tests/helpers/` | Shared, non-test fixtures (`serverHarness.ts`, `fakeCli.ts`, `pluginRoot.ts`, `miniDom.ts`). |

The root of `tests/` intentionally contains only `e2e/` and `helpers/`; no `*.test.ts` may sit
directly under `tests/`. Tests live beside the module they exercise, and bug-specific cases are
grouped under `regression:` headings in those module suites.

`ui/build.mjs` refuses to ship a bundle if any `*.test.ts` module reaches the dashboard.
`ui/tsconfig.json` typechecks `ui/src/` plus the shared contract declarations (excluding tests)
under `isolatedModules`/`verbatimModuleSyntax`; `ui/tsconfig.test.json` typechecks both UI and shared
tests separately with Node globals available for the imported backend modules.

`npm run package:release` (or `scripts/package-release.sh`, a thin wrapper) runs
`npm run typecheck && npm run build:all && npm test` and then a final `npm run build:all`, so the
packed server and dashboard always share one build id. `--skip-tests` skips only `npm test` and still
runs `npm run build:all`; it never packs a stale build. The packager validates `package.json`,
`plugin.json`, and `ui/package.json` versions. A supplied `--tag <tag>` (or `GITHUB_REF_NAME`) must
equal `v<version>` before anything is written. Under `GITHUB_ACTIONS=true`, the tag is mandatory;
tagless packaging is intentionally allowed only for local dry runs. It stages only the runtime
whitelist, writes
`release/geminiron-v<version>.tar.gz` and `release/geminiron-v<version>.zip` with pure Node.js
(`node:zlib` plus built-in tar/ZIP writers), and records both SHA-256 hashes in
`release/SHA256SUMS.txt`. ZIP DOS timestamps use UTC, so `SOURCE_DATE_EPOCH` produces identical ZIP
bytes regardless of the build timezone. Both archives are re-read and verified against the staged
files: required runtime files and license notices must be present, while `.DS_Store`, `Thumbs.db`,
test files, `dist/.build-info.json`, and stale UI artifacts must be absent. The same gate refuses a
missing or empty runtime file.

Bundled runtime dependencies are listed with their full license texts in
`dist/THIRD_PARTY_LICENSES.txt`. `scripts/build.mjs` regenerates that file from `package.json`,
`ui/package.json`, and installed `node_modules`, traversing `dependencies`,
`optionalDependencies`, and `peerDependencies`, so stripping inline comments during minification does
not drop required attribution. Publishing and release packaging promote it to
`THIRD_PARTY_LICENSES.txt` at the plugin/archive root.

### CI and releases

`.github/workflows/ci.yml` runs the gate on macOS, Linux, and Windows with Node 22 (>= 22.12),
plus Node 20 (>= 20.19) compatibility jobs on Ubuntu and Windows.
`.github/workflows/release.yml` triggers on `v*` tags,
verifies across all three operating systems, builds both archives through
`scripts/package-release.mjs --tag`, smoke-tests extraction with `tar -xzf`/`unzip -t` on POSIX and
`Expand-Archive` on Windows, then publishes a GitHub Release with the archives and
`SHA256SUMS.txt`. A tag containing `-` is marked as a prerelease; only the final publishing job has
`contents: write`.

`dist/` and `release/` are build outputs and stay untracked by Git; run `npm run build:all` (or
`npm run publish:local`) to regenerate them.

Runtime, development, and build commands (including Knip) require **^20.19.0 || >=22.12.0**; **>= 22.5** is recommended for native `node:sqlite`. If `node` is not on
`PATH`, use Antigravity's built-in Node. Each
`dist/*.mjs` entrypoint is a self-contained single-file bundle that runs with no `node_modules` and no
native addon, and `dist/ui/side-panel.html` is one statically inlined HTML file whose few frontend
dependencies were baked in by esbuild at build time.

After publishing changes to `dist/*`, `hooks.json`, or `mcp_config.json`, toggle **GeminIron**
(`geminiron`) off/on in the left sidebar **`Customizations`** (or restart Antigravity with Cmd+Q) so
the Language Server reloads the MCP process.
