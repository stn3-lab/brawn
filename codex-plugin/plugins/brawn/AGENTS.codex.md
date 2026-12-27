# Brawn Orchestration Rules for Codex

Optional rules snippet for `~/.codex/AGENTS.md` or a project `AGENTS.md` when using the Brawn plugin (`brawn_bridge`).

- **Delegate cleanly with Delta Contracts**: When using `brawn_bridge`, write concise 3-part prompts (~500–1,000 chars): (1) Goal & Non-goals, (2) 2–4 Key Invariants & Pitfalls, and (3) Exact Targeted Verification Command. Set `allowed_paths` and `use_worktree: true` for parallel or isolated edits.
- **Wait event-driven, never poll**: After `dispatch_task` or `resume_task`, always use `wait_for_tasks(task_ids=[...], mode="all" | "any")`. Never shell-sleep or loop on `list_tasks`/`inspect_task`.
- **Use warm sessions for follow-ups**: Prefer `resume_task` on a completed worker for fixes or follow-up turns on the same module.
- **Follow the 3-Tier PR-Diff Gate**:
  - `fast_path=ok` (`risk=low` or verified `medium`, 0 failures, `scope=ok`): skip `inspect_task` and merge directly via `merge_task(cleanup=true)` / `merge_task(task_ids=[...], cleanup=true)`.
  - Otherwise call `inspect_task(include_diff=true)` once and trust clean `low`/`medium` diffs without redundant test re-runs.
  - `risk=high` (failed checks, breaking public API, security/concurrency changes, deleted tests, out-of-scope edits): dispatch at most 1 independent cross-engine `role: "reviewer"` (`depends_on: [<impl_task_id>]`, omit `reasoning_effort`), fix findings via `resume_task`, verify, then merge.
- **Live visibility**: Use `open_cockpit` whenever the user asks to monitor runs, diffs, or executor telemetry in a browser.
