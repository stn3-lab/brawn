---
name: self-improve
description: >-
  Use this skill when the user asks to upgrade, fix, refactor, or add features to
  the Brawn plugin itself using DeepSeek Harness (`dsh`, default), Claude Code
  (`claude`), Codex CLI (`codex`), or Antigravity CLI (`agy`).
---

# Self-Improving the Brawn Plugin

The Brawn source repository is the Git checkout containing this plugin (`plugin.json`, `src/`, `ui/`, `tests/`, `scripts/publish.mjs`), published to `~/.gemini/config/plugins/brawn` via `npm run publish:local` (override with `BRAWN_PLUGIN_DIR`). The runtime is TypeScript/Node.js **^20.19.0 || >=22.12.0**; each `dist/*.mjs` entrypoint is a self-contained single-file bundle with no runtime `node_modules` or native addon, and `dist/ui/side-panel.html` is one statically inlined HTML file. Unit tests live co-located under `src/**/*.test.ts` (and `ui/src/**/*.test.ts`) alongside integration/E2E suites under `tests/`. Strict delegation is enforced while a Brawn session is active, so plugin edits go through a delegated worker (`dsh` by default) rather than direct AGY edits.

## Steps

1. Set `cwd` to the Brawn source repository root (the directory containing `plugin.json`).
2. **Always use `use_worktree: true`** when editing plugin files so the working tree stays clean during parallel work.
3. Dispatch implementation to `dsh` (default; omit `executor`) or explicitly to `claude`, `codex`, or `agy`. Instruct the worker to update/add co-located unit tests (`src/**/*.test.ts` or `ui/src/**/*.test.ts`) or `tests/` suites as appropriate and verify with a **targeted verification command** for the touched area — e.g. `npm run typecheck && npx vitest run <touched test paths>` (plus `npm run build:ui` when `ui/` changes) — rather than running the full `npm test` suite on every task. Use `timeout_sec=14400` (up to `86400`) and leave `idle_timeout_sec` at its `1080` default.
4. Optionally dispatch a `role: "reviewer"` job on the worktree's `effective_cwd` using a different engine than the implementer (e.g., `dsh` reviewed by `codex`, `claude`, or `agy`). End the turn immediately after every dispatch; Brawn notifies this conversation on completion. Use `inspect_task(task_id=..., log_tail_lines=...)` for bounded output and never read raw `stdout.log` / `stderr.log`.
5. Review `diff_stat` and `inspect_task(task_id=..., include_diff=true)`, then apply cleanly with `merge_task(task_id=..., cleanup=true)`.
6. Reserve `npm run publish:local` for final integration and local sync from the Brawn source repository root (it runs `typecheck`, `build:all`, and `test:unit`, then syncs to `~/.gemini/config/plugins/brawn`; pass `-- --skip-tests` to rebuild and sync without re-running tests).
7. Remind the user if `dist/*`, `hooks.json`, or `mcp_config.json` changed: in Antigravity 2.0, toggle **Brawn** (`brawn`) off/on in the left sidebar **`Customizations`** (or restart Antigravity with Cmd+Q) so the Language Server reloads the MCP process.

## Post-Change & Post-Publish User-Perception Gate

1. **Automated Perception Check**: Run `npm run build:all` first so `dist/` bundles are fresh, then run `npm run verify:perception` to verify isolated Sidecar `/preload.js`, `/api/health`, `/api/state/cockpit` & `/api/benchmark` (< 250ms warm poll SLA), live `/api/events` WebSocket framing, cross-process `JobMetaIndex` freshness, and clean `SIGTERM` shutdown.
2. **Narrow-Viewport UI Walkthrough (when UI/cockpit/route behavior may be affected)**: Start `npm run verify:perception -- --serve`, open the printed tokenized URL in the native `browser` subagent at a **380px narrow side-panel viewport**, verify 0 console errors, 0 failed API calls, zero horizontal overflow/clipping, and core interactions (Star Map orbs, Execution Graph toggle, session switcher, Settings, language switch), then stop `--serve`.
3. **Post-Publish Live Smoke Check**: After `npm run publish:local` + host plugin reload, confirm live `daemon.json` refreshed to the new build and run a 1-shot live wake-latency smoke check (SLA < 5s from job completion to wake delivery).
