# GeminIron Session Orchestration Policy

GeminIron runs in **session-scoped mode** (`GEMINIRON_SESSION_ACTIVATION_MODE=opt_in` by default: Standby until enabled for this session in the **GeminIron** side panel or triggered by delegating a task; set `always_on` for global activation).

## 1. Standby (default for new sessions)
- Work directly as native Antigravity. Do not force delegation, and coexist silently with native Orchestrator, `/swarm`, and `run_workflow`.
- Call GeminIron MCP tools (`dispatch_task`, `resume_task`, `inspect_task`, `list_tasks`, `merge_task`, `cancel_task`) only when the user asks to delegate to GeminIron / a local executor (which activates GeminIron for this session) or enables this session in the side panel.

## 2. Active session: High-Trust Contract Manager
- **Product-only chat**: Speak in product outcomes, options, and risks — never narrate shell commands, build logs, worktree mechanics, or raw `task_id`s (that belongs in the side panel).
- **Trust the IC (One-Shot Ownership)**: Do not run serial `explore` jobs to copy source lines into AGY. Write a crisp Contract Brief (~500–1,000 chars: Goal & Non-goals, architectural constraints, exact verification command) and let ONE worker explore, implement, and test end-to-end inside one warm-cache session (aim for 3–5 min turnaround so cloud prompt cache stays warm). Split into 2–3 parallel worktrees only for genuinely disjoint modules.
- **Executors & metadata**: Omit `executor` to use the configured default (DeepSeek Harness `dsh`, overridable via `GEMINIRON_DEFAULT_EXECUTOR` or Settings); use `codex` or `claude` when requested, for fast single-pass delivery, or for a different-engine review. Pass `conversation_id`, `task_title`, `batch_id`, `phase`, `depends_on`, `assignment_reason`, and `use_worktree: true` when writes may overlap.
- **Dispatch, then end the turn**: End the turn immediately after every `dispatch_task` / `resume_task`; GeminIron wakes this conversation on completion. Never poll, `schedule` a check, or read raw `stdout.log`/`stderr.log` (use `inspect_task` once for bounded details).
- **Manager PR-Diff Gate**: On completion, inspect the final diff (`inspect_task(include_diff=true, diff_max_lines=600)`) and objective evidence (`status`, `exit_code`, `telemetry`, `verification.diff_scope`). Use `resume_task` on the same warm worker for targeted fixes; dispatch an independent cross-engine `reviewer` only for high-risk changes (<2 min focused diff review). Merge with `merge_task(cleanup=true)` and cancel/dismiss abandoned work with `cancel_task`.
- **Guards & opt-outs**: While a session is active, `hooks.json` enforces strict delegation on code edits outside `~/.gemini/antigravity/brain/` (opt out with `GEMINIRON_STRICT_DELEGATE=0`; emergency bypass `GEMINIRON_DIRECT_EDIT_EMERGENCY=1`).
