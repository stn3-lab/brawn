---
name: self-improve
description: >-
  Use this skill when the user asks to upgrade, fix, refactor, or add features to
  the GeminIron plugin itself using DeepSeek Harness (default), Claude Code, and Codex.
---

# Self-Improving the GeminIron Plugin

The GeminIron source repository is the Git checkout that contains this plugin (`plugin.json`, `src/`, `ui/`, `tests/`, `scripts/publish.mjs`), and it is published to `~/.gemini/config/plugins/geminiron` via `npm run publish:local` (override with `GEMINIRON_PLUGIN_DIR`). The runtime is TypeScript/Node.js **^20.19.0 || >=22.12.0** (use Antigravity's built-in Node if `node` is not on `PATH`); development and build commands use the same floor. Each `dist/*.mjs` entrypoint is a self-contained single-file bundle that needs no `node_modules` or native addon at runtime, and `dist/ui/side-panel.html` is one statically inlined HTML file (its few frontend dependencies are bundled by esbuild at build time). Strict delegation is enforced by default, so all plugin edits — including small fixes — go to a `dsh` job rather than direct AGY edits.

## Steps

1. Set `cwd` to the GeminIron source repository root (the directory containing `plugin.json`).
2. **Always use `use_worktree: true`** when editing plugin files so the working tree stays clean during parallel work.
3. Dispatch implementation to `dsh` (default; omit `executor`) or explicitly to `claude`/`codex` with explicit instructions to update/add unit tests in `tests/` and verify via:
   `npm run typecheck && npm run build:all && npm test`. Use `timeout_sec=14400` (up to `86400`) and leave `idle_timeout_sec` at its `1080` default.
4. Optionally dispatch a `role: "reviewer"` job on the worktree's `effective_cwd` using a different engine than the implementer (for example a `dsh` implementation reviewed by `codex`). After every dispatch, end the turn: GeminIron notifies this conversation once the job reaches a terminal state, so there is no waiter or polling to run. Use `inspect_task(task_id=..., log_tail_lines=...)` for bounded output and never read raw `stdout.log` / `stderr.log`.
5. Review `diff_stat` and `inspect_task(task_id=..., include_diff=true)`, then apply cleanly with `merge_task(task_id=..., cleanup=true)`.
6. Run `npm run publish:local` from the GeminIron source repository root to run tests and sync changes to `~/.gemini/config/plugins/geminiron`. Add `-- --skip-tests` to rebuild and sync without the verification gate; the UI bundle is always rebuilt.
7. Remind the user if `dist/*`, `hooks.json`, or `mcp_config.json` changed: in Antigravity 2.0, toggle **GeminIron** (`geminiron`) off/on in the left sidebar **`Customizations`** (or restart Antigravity with Cmd+Q) so the Language Server reloads the MCP process.
