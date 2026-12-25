---
name: brawn
description: >-
  Activate Brawn session-scoped orchestration for the entire conversation via
  /brawn (or pause with /brawn off), or whenever the user asks to delegate
  coding, debugging, refactoring, UI, or codebase exploration work to local
  executors — DeepSeek Harness (`dsh`, default), Claude Code (`claude`),
  Codex CLI (`codex`), or Antigravity CLI (`agy`) — through Brawn's
  brawn_bridge MCP server and the Brawn side panel while keeping AGY
  product-facing.
---

# `/brawn` — Session-Scoped Orchestration Switch

Typing `/brawn` activates **Brawn High-Trust Contract Mode for this entire conversation** (not just a single turn). Typing `/brawn off` (or `/brawn pause`) pauses orchestration and returns this conversation to native Antigravity Standby.

## How to handle the user's message

- **`/brawn <task>`** (or a natural-language delegation request): Orchestration is now active for this session. Do **not** read MCP schema JSON files first — dispatch directly via `call_mcp_tool(ServerName="brawn_brawn_bridge", ToolName="dispatch_task", Arguments={...})`:
  - Core tools: `dispatch_task({prompt, cwd, conversation_id, task_title, batch_id, phase?("explore"|"plan"|"execute"|"review"|"verify"|"other"), role?("implementer"|"explorer"|"reviewer"|"tester"), executor?("dsh"|"codex"|"claude"|"agy"), model?, reasoning_effort?("inherit"|"low"|"medium"|"high"), depends_on?, assignment_reason?, allowed_paths?, use_worktree?})` | `inspect_task({task_id, include_diff?})` | `resume_task({task_id, prompt, conversation_id?})` | `merge_task({task_id?, task_ids?, cleanup?})` | `cancel_task({task_id, cleanup_worktree?, reason?})`.
  - Write a crisp 3-part **Delta Contract** (~500–1,000 chars): **(a) Goal & Non-goals**, **(b) Key Invariants & Pitfalls** (2–4 high-signal edge cases), and **(c) Exact Targeted Verification Command** (never parrot long specs or add unrelated repo-wide test sweeps).
  - Omit `executor` to use the configured default (`dsh` unless overridden in Settings / `BRAWN_DEFAULT_EXECUTOR`); optionally pass `model` and `reasoning_effort` (omit by default — especially on `reviewer` jobs so Brawn's calibrated `low`/`medium` reviewer default applies; use `medium` for routine fixes or `high` only for exceptionally complex debugging/implementation). End the turn immediately after `dispatch_task` / `resume_task` (never poll).
  - **3-Tier Manager PR-Diff Gate**: When the wake `verify:` digest shows `fast_path=ok` (`risk=low` or verified `medium` with 0 fail and `scope=ok`), skip `inspect_task` and `read_file` — merge directly via `merge_task(cleanup=true)` / `merge_task(task_ids=[...], cleanup=true)` (if worktree) or reply concisely immediately (if no worktree). Otherwise inspect `inspect_task(task_id=..., include_diff=true)` (`details.commands` + `details.verification.receipt` + source-first `details.git.diff`): trust clean `low`/`medium` diffs directly without local test re-runs or full-file re-reads, use `resume_task` on the same warm session for targeted fixes, and when `receipt.risk_level === "high"` (failed commands, public API/security/concurrency changes, deleted tests, or out-of-scope edits), dispatch an independent fresh-context `reviewer` with `depends_on: [<impl_task_id>]` (prefer a different engine when available; still run an isolated `reviewer` if only one local engine is enabled). Cap independent review at at most 1 review round per task: fix findings via `resume_task`, verify via its `verify:` digest, then merge (no 2nd re-review round unless tests fail).
- **Bare `/brawn`** (no task attached): Reply in one crisp sentence confirming Brawn orchestration is now active for this session and ask what they would like to build.
- **`/brawn off` / `/brawn pause`**: Reply in one crisp sentence confirming Brawn orchestration is paused for this session (back to native Antigravity Standby).
