---
name: geminiron
description: >-
  Activate GeminIron session-scoped orchestration for the entire conversation
  via the /geminiron slash command (or pause it with /geminiron off). Use when
  the user invokes /geminiron on turn 1 or mid-session to delegate coding work
  to local subagent executors while keeping AGY product-facing.
---

# `/geminiron` — Session-Scoped Orchestration Switch

Typing `/geminiron` activates **GeminIron High-Trust Contract Mode for this entire conversation** (not just a single turn). Typing `/geminiron off` (or `/geminiron pause`) pauses orchestration and returns this conversation to native Antigravity Standby.

## How to handle the user's message

- **`/geminiron <task>`**: Orchestration is now active for this session. Do **not** read MCP schema JSON files or `delegate-and-review/SKILL.md` first — dispatch directly via `call_mcp_tool(ServerName="geminiron_geminiron_bridge", ToolName="dispatch_task", Arguments={...})`:
  - Core tools: `dispatch_task({prompt, cwd, conversation_id, task_title, batch_id, phase?("explore"|"plan"|"execute"|"review"|"verify"|"other"), role?("implementer"|"explorer"|"reviewer"|"tester"), executor?("dsh"|"codex"|"claude"), reasoning_effort?("inherit"|"low"|"medium"|"high"), allowed_paths?, use_worktree?})` | `inspect_task({task_id, include_diff?})` | `resume_task({task_id, prompt, conversation_id?})` | `merge_task({task_id, cleanup?})` | `cancel_task({task_id, cleanup_worktree?, reason?})`.
  - Write a crisp 3-part **Delta Contract** (~500–1,000 chars): **(a) Goal & Non-goals**, **(b) Key Invariants & Pitfalls** (2–4 high-signal edge cases), and **(c) Exact Targeted Verification Command** (never parrot long specs or add unrelated repo-wide test sweeps).
  - Omit `executor` to use the configured default; optionally set `reasoning_effort` (`medium` for routine fixes, `high` for complex debugging/reviews). End the turn immediately after `dispatch_task` / `resume_task` (never poll).
  - On completion, inspect the inline diff and objective command results via `inspect_task(task_id=..., include_diff=true)` (`details.git.diff` + `details.commands`) without re-reading full modified files or re-running passing tests unless a concrete issue appears.
- **Bare `/geminiron`** (no task attached): Reply in one crisp sentence confirming GeminIron orchestration is now active for this session and ask what they would like to build.
- **`/geminiron off` / `/geminiron pause`**: Reply in one crisp sentence confirming GeminIron orchestration is paused for this session (back to native Antigravity Standby).
