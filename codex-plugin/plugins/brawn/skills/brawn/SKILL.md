---
name: brawn
description: >-
  High-Trust Contract Manager for Codex Desktop and CLI using the `brawn_bridge`
  MCP server. Delegate parallel git worktrees, heterogeneous cross-model
  reviews, and live Cockpit monitoring across local coding executors (`dsh`,
  `claude`, `codex`, `agy`).
---

# Brawn — High-Trust Contract Manager for Codex

Use Brawn (`brawn_bridge`) when work benefits from parallel isolated git worktrees, heterogeneous cross-model review, or delegating focused implementation/testing to local executors (`dsh`, `claude`, `codex`, `agy`).

## The 8 `brawn_bridge` Tools

1. **`dispatch_task`**: Launch an asynchronous task on a local executor (`prompt`, `cwd`, `task_title`, `role`, `executor?`, `model?`, `reasoning_effort?`, `use_worktree?`, `allowed_paths?`, `batch_id?`, `phase?`, `depends_on?`, `assignment_reason?`).
2. **`wait_for_tasks`**: Event-driven wait for one or more tasks (`task_ids`, `mode: "all" | "any"`, `timeout_sec?`). Returns compact completion summaries and verification digests without burning context.
3. **`inspect_task`**: Read bounded task details (`task_id`, `include_diff?`, `diff_max_lines?`, `include_logs?`, `log_tail_lines?`).
4. **`resume_task`**: Send a targeted follow-up to an existing task in the same warm executor session (`task_id`, `prompt`, `allowed_paths?`).
5. **`merge_task`**: Apply one (`task_id`) or multiple disjoint (`task_ids`) finished worktree tasks onto the repository cleanly (`cleanup: true` removes temporary worktrees and branches).
6. **`list_tasks`**: List tasks filtered by project, batch, or status.
7. **`cancel_task`**: Cancel a running task or dismiss a failed task (`cleanup_worktree?`, `reason?`).
8. **`open_cockpit`**: Ensure the Brawn Daemon is running and open (or return the URL for) the live Brawn Cockpit UI.

## Core Rules

- **Write a crisp 3-part Delta Contract (~500–1,000 chars)**:
  1. **Goal & Non-goals**: Exact scope and what NOT to touch.
  2. **Key Invariants & Pitfalls**: 2–4 high-signal edge cases so the worker avoids dead-ends.
  3. **Exact Targeted Verification Command**: Run only the relevant typecheck/tests — never unrelated repo-wide sweeps. Always set `allowed_paths` when scoping edits.
- **One-shot ownership & warm sessions**: Let ONE worker explore, implement, and verify end-to-end inside a single session. Use `resume_task` on the previous worker for follow-ups or review fixes to preserve prompt cache.
- **NEVER shell-sleep or loop-poll**: Never run `sleep` commands or call `list_tasks` / `inspect_task` in a polling loop. Always wait with `wait_for_tasks` — it is event-driven.
- **Executor selection**: Omit `executor` to use the configured default (`dsh` unless overridden via `BRAWN_DEFAULT_EXECUTOR` or Settings). Pick a specific engine (`dsh`, `claude`, `codex`, `agy`) when requested or for cross-model review. Omit `reasoning_effort` on `reviewer` tasks so Brawn's calibrated reviewer default applies.

## Three Signature Codex Workflows

### 1. Parallel Disjoint Worktrees
When a feature splits cleanly into independent file sets:
1. Dispatch each slice with `use_worktree: true`, a shared `batch_id`, and disjoint `allowed_paths`.
2. Call `wait_for_tasks({ task_ids: [...], mode: "all" })` once to wait for every worker.
3. Apply the 3-Tier PR-Diff Gate below, then land all verified slices in one call: `merge_task({ task_ids: [...], cleanup: true })`.

### 2. Heterogeneous Cross-Model Independent Review
When shipping risky or high-impact changes:
1. Run the implementer on one local executor (e.g. `dsh`, `codex`, or `claude`) with `use_worktree: true`.
2. Dispatch an independent fresh-context `role: "reviewer"` on a **different** local executor with `depends_on: [<impl_task_id>]` (still run an isolated `reviewer` if only one executor is installed).
3. Wait via `wait_for_tasks`, send any actionable findings back to the implementer via `resume_task`, re-verify via its digest, and merge. Cap independent review at **1 review round** unless tests fail.

### 3. Live Cockpit Monitoring
Call `open_cockpit()` whenever the user wants a live browser view of running tasks, worktree diffs, verification receipts, and executor telemetry.

## 3-Tier Manager PR-Diff Gate

Evaluate every completed task using its `verify:` digest from `wait_for_tasks`:
- **Tier 1 — Fast Path (`fast_path=ok`)**: `risk=low` or verified `medium` with `0` failed commands and `scope=ok`. Skip `inspect_task` and local file re-reads — merge directly with `merge_task({ task_id | task_ids, cleanup: true })` (or summarize immediately if no worktree).
- **Tier 2 — Bounded Inspect**: Call `inspect_task({ task_id, include_diff: true })` and inspect `details.commands`, `details.verification.receipt`, and `details.git.diff`. Trust clean `low`/`medium` diffs without redundant local test re-runs; use `resume_task` for targeted fixes.
- **Tier 3 — Independent Review (`risk=high`)**: Triggered by failed commands, breaking multi-file public API changes, security/financial/concurrency edits, deleted tests, or out-of-scope edits. Dispatch 1 fresh-context cross-engine `reviewer` (`depends_on: [<impl_task_id>]`), fix findings via `resume_task`, verify, then merge.
