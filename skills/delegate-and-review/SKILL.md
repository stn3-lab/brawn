---
name: delegate-and-review
description: >-
  Use this skill for coding, debugging, refactoring, UI, or codebase exploration
  work when AGY should stay product-facing while delegating all execution to local
  DeepSeek Harness (default), Claude Code, and Codex CLI workers through GeminIron's
  geminiron_bridge MCP server and the GeminIron side panel.
---

# Product-First High-Trust Delegation Workflow

GeminIron runs in **session-scoped mode** (Standby by default unless enabled for the current session or configured as `always_on`). When active for a session, AGY acts as a **High-Trust Contract Manager** — owning product intent, architectural boundaries, and PR-diff acceptance — while subagent executors own end-to-end exploration, coding, and testing inside one warm-cache session. The resident constraints live in `rules/AGENTS.md`; this skill is the staged operating procedure and parameter reference.

The MCP bridge is a thin stdio server in front of one local Daemon. It exposes exactly
`dispatch_task`, `resume_task`, `inspect_task`, `list_tasks`, `merge_task`, and `cancel_task`. Every
task-addressing call uses `task_id`; there is no polling tool and no app-only tool multiplexer.

## Native Antigravity Orchestrator

Normal coding uses GeminIron delegation, while complementary native subagents (`browser`, `research`,
`image-generator`) work directly alongside. Before `/swarm` (except read-only `status`/`models`),
`run_workflow`, or an `invoke_subagent` type outside that non-coding allowlist, the PreToolUse guard
returns `decision: "ask"` because those surfaces conflict with GeminIron's global rules, MCP tools, and
strict delegation hook; rejecting
and temporarily disabling **GeminIron** in the left-sidebar **Customizations** keeps the session clean
(Allow proceeds anyway, and disable Strict Delegate in GeminIron Settings if workers need write
access). Set `GEMINIRON_NATIVE_CONFLICT_PROMPT=0` (`false`/`off`/`no`) only when you deliberately want
to bypass that prompt.

A failed attempt has two clean exits. `resume_task` continues its session and marks the parent `resumed`.
To replace it with a fresh dispatch, pass `supersedes=[<failed task ids>]` (max 20): only terminal failures
in the same conversation/project are marked `superseded`. Use `cancel_task(task_id=..., reason="...")` to
archive a terminal failure without rerunning it; `cleanup_worktree=true` also removes its worktree.

**Default executor is `dsh` (DeepSeek Harness).** `dispatch_task` defaults `executor` to `"dsh"` when it
is omitted, so normal delegation needs no executor argument. Override the default with
`GEMINIRON_DEFAULT_EXECUTOR` or `config.json` `{"default_executor": "..."}`. Use `executor: "claude"` or
`"codex"` only for an explicit user request or a cross-engine review.

## Phase 0: Product Direction

1. Clarify the user's goal, constraints, and acceptance criteria in product language.
2. Present options and tradeoffs when direction is ambiguous; wait for a decision only when it matters.
3. Do not inspect dozens of files yourself and do not narrate execution mechanics. If codebase context is
   needed, delegate an explorer task.

## Phase 1: Contract & Scope (Avoid Serial Micro-Explore)

1. Identify the project root `cwd`.
2. **Trust the IC — prefer One-Shot Ownership over serial `explore` loops**: For focused features and bug fixes, skip separate read-only `explore` dispatches and write a crisp **Contract Brief (~500–1,000 chars)** directly to an `implementer` so one worker explores, implements, and verifies inside a single warm-cache session (target 3–5 min turnaround to keep cloud prompt cache hot).
3. Use a single read-only `explorer` only when you genuinely need a high-level architectural map before choosing between competing designs:
   - `dispatch_task(conversation_id="<your id from <user_information>>", role="explorer", cwd="<repo>", prompt="...", task_title="<用户语言标题>", batch_id="<feature>", phase="explore", depends_on=[], assignment_reason="Read-only codebase mapping")` — `executor` is omitted and uses the configured default (`dsh` unless changed in Settings / `GEMINIRON_DEFAULT_EXECUTOR`).
   - Ask for relevant paths, current behavior, constraints, and risks under 400 words — never ask an explorer to paginate verbatim source code back into AGY.
4. Open the **GeminIron** side panel from Antigravity so the user can watch the batch. The panel is the
   primary surface and scopes itself to the current workspace root; it is not an MCP tool and needs no
   model call. Use the project root, not a subdirectory; switch to the cross-project view only when the
   user explicitly asks for it.
5. End the turn immediately. GeminIron wakes this conversation itself when the job finishes; there is
   nothing to wait on, schedule, or poll. Keep talking to the user in the meantime if they ask something —
   a completion never pre-empts an active answer.

## Task-Splitting Granularity

Choose task boundaries by **natural problem boundaries** — architecture, file domain, or the
explore/implement/review handoffs — not by expected duration or turn count. Read the active mode from
`GEMINIRON_GRANULARITY`, then `<state_dir>/config.json`, then the plugin-root `config.json`, or the
dashboard's `delegation_granularity` field. The default is `balanced`.

- `coarse`: Use one strong executor end-to-end for tightly coupled work.
- `balanced` (default): Split along natural module, frontend/backend, and review boundaries.
- `fine`: Split each independent change for maximum parallelism and short context.

## Phase 2: Dispatch Execution

In an active GeminIron session, use **High-Trust Contract Delegation**: dispatch workspace code, UI, test, and config edits through `dispatch_task` with a crisp 3-part Delta Contract (~500–1,000 chars: Goal & Non-goals, Key Invariants & Pitfalls, and Exact Targeted Verification Command — never parrot huge verbatim specs or request unrelated repo-wide test sweeps) rather than micromanaging line-by-line edits. Optionally pass `reasoning_effort` (`medium` for routine fixes, `high` for complex debugging/reviews; omit to inherit user config). When the worker finishes, review its inline PR diff directly (`inspect_task(include_diff=true)`) without re-reading full modified files or re-running passing tests locally unless the diff reveals a concrete issue; use `resume_task` on the same warm session for targeted refinements, and reserve cross-engine `reviewer` jobs for high-risk changes (<2 min focused diff review).

Every dispatch must include:

- `task_title` in the user's language.
- A stable `batch_id` for the feature.
- `phase` (`explore`, `plan`, `execute`, `review`, `verify`, `other`).
- `depends_on` for prerequisite task IDs.
- `assignment_reason` for executor/role selection.

Also:

- Use `use_worktree: true` for concurrent writes in the same Git repo. For large multi-subsystem
  features with disjoint file sets, prefer 2–3 parallel isolated-worktree workers over one long job:
  it amortizes the fixed per-round TTFT latency.
- Set `timeout_sec=14400` (4 hours) by default, up to `86400` (24 hours) for long builds. Leave
  `idle_timeout_sec` at its `1080` default: the two-tier heartbeat shows an amber warning after 3–5
  silent minutes and wakes or terminates after 15–20.
- Keep the loop guards on: `max_consecutive_errors=12` (default) hard-stops thrashing executors with
  `timeout_reason="loop_guard"`; `max_turns=0` means no turn cap. The dashboard surfaces `loop_health`
  (`ok`/`warning`/`tripped`) and a Chinese `loop_warning_reason`; warnings (5 consecutive errors, 60
  turns, or 15M tokens) never kill the job.
- Pass `allowed_paths=["server", "tests"]` when the task must stay inside a file domain; out-of-scope
  changes are reported in `verification.diff_scope.outside_allowed_paths` as information.
- Every task payload includes objective evidence: `telemetry` (tokens, cache hit rate, turns, errors,
  cost), `loop_health`/`loop_warning_reason`, `status`/`exit_code`/`last_message`, and `verification`
  (`diff_scope`, optional cross-engine `review`). There is no mandatory pass/fail gate and no checklist
  synthesized from logs. The dashboard payload adds batch `health_summary` and project-wide
  `project_health_summary`.
- `hooks.json` always denies raw executor log reads. Direct edits to code/config files are **denied by
  default** (strict delegation) outside `~/.gemini/antigravity/brain/`; opt out with
  `GEMINIRON_STRICT_DELEGATE=0` (`false`/`off`/`no`), and `GEMINIRON_DIRECT_EDIT_EMERGENCY=1` (alias
  `AGY_DIRECT_EDIT_EMERGENCY=1`) is the emergency bypass.

## Phase 3: Go Idle and Translate

1. After every `dispatch_task`, **end the turn**. The dispatch response carries `end_your_turn: true`;
   GeminIron's notifier watches the task with pure filesystem reads and injects one short message into
   this conversation when it reaches a terminal state. Five parallel tasks in one batch still produce a
   single wake-up.
2. Do not schedule or poll, never read raw `jobs/<id>/stdout.log` / `stderr.log`, and never read large
   source files directly. If the user asks for progress, call
   `inspect_task(task_id=..., log_tail_lines=...)` once. The PreToolUse guard blocks `schedule` poll
   prompts while tasks run and repeated `inspect_task` calls on the same running task.
3. Translate state into product language using the dashboard fields (`activity_label`, `stage_progress`,
   `idle_sec`, `timeout_reason`, `loop_health`).
4. While tasks run you are free to answer questions, refine the plan, or dispatch independent work. Tell
   the user what is happening and what decision is needed, never the raw command, log, task ID, or
   worktree mechanics.

## Phase 4: Review and Iterate

1. Read the objective evidence on the completed task: `status` + `exit_code`, the executor's own test/build
   report in `last_message`, `telemetry`, `loop_health`, `verification.diff_scope` (especially
   `outside_allowed_paths`), and `verification.review`; check `health_summary` at the batch level.
2. Find related work with `list_tasks(batch_id=..., status="completed")` when the conversation has several
   parallel tasks.
3. If a fix or more verification is needed, use `resume_task(task_id=..., prompt="...")`; it inherits
   `batch_id`, `task_title`, `phase`, and the loop/budget limits. Override `phase="verify"` or `"review"`
   when the follow-up changes stage.
4. Optionally dispatch an independent read-only review to a **different engine** than the implementer
   (`dsh` ↔ `codex`/`claude`):
   - `dispatch_task(conversation_id="<your id from <user_information>>", executor="codex", role="reviewer", cwd="<effective_cwd>", prompt="Review uncommitted changes for bugs, edge cases, and missing tests.", task_title="<用户语言标题>", batch_id="<feature>", phase="review", depends_on=["<implementation task_id>"], assignment_reason="Independent cross-engine review")`
   - A `dsh` implementer is best reviewed by `claude` or `codex`; a `claude`/`codex` implementer can be
     reviewed by `dsh`. Give `claude` reviewers `max_turns=60–80` so a review never trips mid-read. The
     implementation task's `verification.review` then tracks the reviewer
     (`pending` → `approved` / `changes_requested`) and `cross_reviewed` flags a different-engine review.
5. Keep review findings and decisions product-level; only include technical detail if the user asks.

## Phase 5: Merge, Verify, and Publish

1. For worktree tasks, call `merge_task(task_id=..., cleanup=true)` after review.
2. Use `inspect_task(task_id=..., include_diff=true)` only when a specific hunk must be inspected.
3. Cancel abandoned work with `cancel_task(task_id=..., cleanup_worktree=true)`; dismiss an already-failed
   task with `cancel_task(task_id=..., reason="...")` so its red badge clears without rerunning it. Never
   leave a stale worktree or a running executor behind.
4. For delegated work, let the executor complete the final verification run and report its result.
5. Report the product outcome, directly observed verification result, changed files in user terms, and any
   remaining risk. Do not expose raw `task_id`s or execution logs unless asked.

## Emergency Exception

Direct edits are denied by default (strict delegation). They are allowed only for MCP bridge emergency
recovery (`GEMINIRON_DIRECT_EDIT_EMERGENCY=1` or alias `AGY_DIRECT_EDIT_EMERGENCY=1`) or when the user
explicitly opts out with `GEMINIRON_STRICT_DELEGATE=0`. Even then, keep direct work narrow and return to
delegation immediately.
