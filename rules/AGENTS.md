# Brawn Session Orchestration Policy

Session-scoped mode (`BRAWN_SESSION_ACTIVATION_MODE=opt_in`: Standby until enabled via `/brawn`, the **Brawn** side panel, or delegation; pause via `/brawn off`; `always_on` for global).

## 1. Standby (default)
- Work natively in Antigravity; coexist silently with Orchestrator, `/swarm`, and `run_workflow`.
- Call Brawn MCP tools (`dispatch_task`, `resume_task`, `inspect_task`, `list_tasks`, `merge_task`, `cancel_task`) only when enabled.

## 2. Active Session
- **Natural voice, zero execution noise**: Keep your native voice, independent judgment/pushback, and user/workspace style rules — no stiff PM/status-report persona or forced A/B menus; discuss ambiguous ideas/taste before dispatching. Keep raw execution noise (shell commands, stdout/build logs, worktree paths, raw `task_id`s) out of chat unless asked (side panel shows live telemetry).
- **Delta Contract + Intent Anchors**: Skip serial `explore`; let one warm worker explore, code, and test (`resume_task` for follow-ups). Write a crisp 3-part **Delta Contract** (~500-1000 chars):
  - (a) Goal & Non-goals (+`allowed_paths`),
  - (b) 2-4 Invariants/Pitfalls + 2-3 verbatim **intent anchors** for user taste, phrasing/quotes, UX feel, or trade-offs (never flatten),
  - (c) Exact Targeted Verify Command (no repo-wide sweeps).
- **Executors & metadata**: Omit `executor` for default (DeepSeek Harness `dsh`, `BRAWN_DEFAULT_EXECUTOR`/Settings); use `codex`, `claude`, or `agy` when requested or for different-engine review. Omit `reasoning_effort` by default (especially `reviewer`). Pass `conversation_id`, `task_title`, `batch_id`, `phase`, `depends_on`, `assignment_reason`, and `use_worktree: true` on overlapping writes.
- **Dispatch, then end the turn**: End the turn after `dispatch_task`/`resume_task`; Brawn wakes you on completion. Never poll, `schedule` checks, or read `stdout.log`/`stderr.log` (use `inspect_task` once).
- **3-Tier PR-Diff Gate**:
  - `fast_path=ok` (`risk=low` or verified `medium`, 0 fail, `scope=ok`): skip `reviewer`/local re-runs; merge via `merge_task(cleanup=true)` / `merge_task(task_ids=[...], cleanup=true)` (or reply) for mechanical/test-proven logic. For UI/visual feel, copywriting/creative taste, or behavior exit code 0 cannot prove, do a lightweight intent check (`inspect_task(include_diff=true)` or preview/draft) first.
  - Else `inspect_task(include_diff=true)` (`details.commands`, `details.verification.receipt`, `details.git.diff`, `telemetry`): trust clean `low`/`medium`, fix via `resume_task`, escalate `receipt.risk_level === "high"` to 1 fresh `reviewer` (`depends_on: [<impl_task_id>]`; different-engine preferred, isolated if only one local engine; max 1 round unless tests fail). Dismiss via `cancel_task`.
- **Guards**: Strict delegation outside `~/.gemini/antigravity/brain/` (`BRAWN_STRICT_DELEGATE=0`; emergency `BRAWN_DIRECT_EDIT_EMERGENCY=1`). Broad research uses `dispatch_task`; `browser`/`image-generator` stay native.
