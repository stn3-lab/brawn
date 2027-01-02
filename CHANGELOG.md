# Changelog

All notable changes to Brawn are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.9-beta] - 2027-01-02

### Added

- **Auth & Network Diagnostics**: Added passive executor auth-readiness probing
  (`src/jobs/executors/auth_readiness.ts`, `auth_expired`) for `codex`, `claude`, and `agy`
  that fails open on custom providers/gateways, explicit API-key env vars, and transient
  network errors; classified job failures as `auth_required` / `network_error` across
  `jobs_view`, wake snapshots, and the Cockpit `failureDiagnostics` view, and surfaced
  auth/network guidance in failure banners and wake notifications.
- **One-Click Login & Retry Controls**: Added the `executor-login` daemon action
  (`openExecutorLogin` with `open` / `command` modes for `dsh`, `claude`, `codex`, `agy`),
  a `retry` task action that re-dispatches the original prompt (optionally to a different
  executor), and corresponding Sign in / Retry CTAs in the Star Map Attention Banner and
  Settings executor rows.
- **`agy` Transient EOF Recovery**: Classified Antigravity CLI startup EOF errors
  (`eligibility check failed ... EOF` / `loadCodeAssist ... EOF`) as transient network
  failures without invalidating cached OAuth status, and added a bounded startup retry for
  zero-turn, zero-touched-file network/EOF failures (configurable via
  `BRAWN_STARTUP_MAX_RETRIES` / `BRAWN_STARTUP_RETRY_DELAY_MS`, default 1 retry after 2s).

### Fixed

- **`depends_on` Contract Clarification & Active Upstream Rejection**: Reworded the
  `dispatch_task` `depends_on` MCP schema to state that it records topology/review metadata
  and does not queue or block execution; dispatch now rejects tasks whose upstream
  `depends_on` tasks are still active (`ActiveDependsOnError`, after `reconcileLiveness`
  reconciliation), mapped to HTTP `409 Conflict` in daemon routes.

## [0.2.8-beta] - 2027-01-01

### Added

- **Pre-Release Live Multi-Executor Lifecycle Suite**: Added opt-in live verification suite
  (`npm run test:live:lifecycle`, guarded by `BRAWN_LIVE_EXECUTOR_TESTS=1`) verifying real `agy`,
  `dsh`, `claude`, and `codex` early `session_id` capture, graceful cancel/timeout shutdown, zero
  child-process leaks, and `agy` DB cleanliness.

### Fixed

- **Graceful Two-Phase Detached Worker Supervision**: Updated `superviseRunningJob` to send
  `SIGTERM` with a 10s grace window before `SIGKILL`, added `stderr.log` activity awareness,
  live-runner deferral buffer, `terminating_at` preservation in `runner.ts` finalization, Windows
  `taskkill /T` graceful signaling, and `agy` main-PID-first shutdown + `-PGID` orphan sweep —
  preventing abrupt `SIGKILL` crashes that left `CASCADE_RUN_STATUS_RUNNING` /
  `not_fully_idle=1` conversations in `~/.gemini/antigravity-cli/conversation_summaries.db`.
- **Early `session_id` Capture & Reconciliation**: Captured `session_id` from the first stream
  chunk (`init` / `session` / `thread.started`) with orphan and timeout reconciliation backfill
  across `agy`, `dsh`, `claude`, and `codex`.
- **`agy` Executor Isolation & Targeted Cleanup**: Isolated `agy` runs with `--no-server` and a
  dead-man `--print-timeout <timeoutSec + 15>s`, and added targeted
  `agy --no-server conversations clean --yes` cleanup on active `cancel_task` and retention
  pruning (preserving `timed_out`/`failed`/`interrupted` sessions for `resume_task` and emitting
  `agy_cleanup_skipped_active` diagnostics if locked).
- **Cross-Platform Test & Portability Hardening**: Hardened isolated Vitest `HOME`, Windows
  filesystem/release contracts, and ambient `GIT_*`/`NODE_OPTIONS` sanitization.

## [0.2.7-beta] - 2026-12-30

### Added

- **Codex Desktop & CLI Host Support**: Added first-class `CodexHostAdapter` (thread discovery,
  live context/cost/cache telemetry from `state_5.sqlite` + `rollout-*.jsonl`, Codex hook protocol,
  and `CODEX_HOST_CAPABILITIES`), multi-host singleton Daemon with `HostAdapterRegistry`,
  event-driven `wait_for_tasks` and `open_cockpit` MCP tools, native `codex-plugin/` templates
  (`brawn@brawn` with `.codex-plugin/plugin.json`, `.mcp.json`, `skills/brawn/SKILL.md`, and
  `AGENTS.codex.md`), `publish:codex` and standalone `codex-cli` installer (`install`, `upgrade`,
  `uninstall`, `status`, `doctor`, `cockpit`), and dual-host release archives
  (`brawn-codex-v<ver>.{tar.gz,zip}`) with `codex_artifacts` manifest metadata.
- **Dirty-Workspace Worktree Snapshots & Safe 3-Way Merge**: Added isolated `GIT_INDEX_FILE`
  dirty baseline snapshots (`captureDirtyWorkspaceSnapshot`) that preserve uncommitted tracked,
  staged, deleted, and bounded untracked files in cold and warm worktrees without touching the
  primary `.git/index` or `HEAD` while keeping diff/merge scope net-only; added transactional
  index-free 3-way fallback merge (`tryThreeWayMergeWorktree`) that merges concurrent
  non-overlapping edits and fails closed on true conflicts.

### Changed

- **Unified `~/.brawn` State & Hot-Upgrade Lifecycle**: Consolidated canonical runtime state to
  `~/.brawn` across Antigravity and Codex hosts with lock-serialized, lossless one-time AGY
  migration from `~/.gemini/antigravity/plugin_data/brawn`, added `build_id` Daemon metadata and
  monotonic anti-downgrade handoff, wake-safe idle Self-Drain (`drain_when_idle`), multi-host
  Cockpit UI identity/telemetry, and actionable `Node.js >= 22.13.0` (`node:sqlite`) startup
  diagnostics.
- **Natural-Voice Orchestration Policy**: Removed stiff PM-persona prompt framing, slimmed Standby
  `rules/AGENTS.md`, added verbatim user intent anchors in `Delta Contract`, and required
  lightweight intent/taste checks on UI and creative `fast_path` deliverables.

### Fixed

- **Windows `core.autocrlf` 3-Way Merge Compatibility**: Normalized non-binary text snapshots to LF
  for base comparisons and `git merge-file` inputs in `tryThreeWayMergeWorktree`, restoring the
  target checkout's dominant EOL style (`CRLF`/`LF`) on merged output while keeping binary files
  byte-exact and preserving intentional EOL-only conversions.

## [0.2.6-beta] - 2026-12-27

### Added

- Batch `merge_task({ task_ids })` with warm-pool worktree cleanup, compact 1-line `verify:` wake
  digests (`fast_path=ok`), pre-wake diff/receipt materialization, and glob `allowed_paths`
  matching (`**`, `*`, `?`).
- Event-driven wake trigger, Cockpit red-light action banner with Execution Graph jump-to-error and
  scrubbed interruption reasons, enriched black-box diagnostics, and zero-dependency
  `verify:perception` gate.
- Model-aware token pricing matching `resolved_model ?? model` with Dec-2026 official rates (Gemini
  4 Carbon/Neon/Hydrogen/Helium, DeepSeek V4.1 Flash / V4 Pro), proxy cost correction for
  non-Anthropic Claude Code runs, and `cross_model_reviewed` family linkage.

### Changed

- Consolidated all runtime state (`jobs`, `brain_state`, `pending_completions`, and rollups) into
  built-in `node:sqlite` WAL (`brawn.db`, requiring Node >=22.13.0) with self-healing and WAL
  checkpoints, unified `zod/mini` schema SSOT across daemon routes and dispatch, and purged legacy
  compatibility branches.
- Completed 100% pure Preact single-root UI migration (retiring `vnodeHtml` and slimming shared
  frontend contracts) and decoupled remaining `HostAdapter` / AGY host seams with dynamic brain
  identity.
- Compact `list_tasks` default payload, calibrated `verification.receipt` risk heuristics (avoiding
  false-positive review escalations on benign probe exits, superseded TDD failures, additive
  exports, and expanded test suites), `claude` read-only git Bash allowlist + `--max-turns 25`,
  `600s` default idle timeout, and aligned reviewer `reasoning_effort` guidance.

### Fixed

- Anchored `dsh-model-patch.yml` to profile `provider`/`model`, added 15s fatal stream-error
  fast-fail, fixed `agy` `resume_task` delta token accounting, and preserved `300s/180s` reviewer
  timeouts across MCP and HTTP.
- Guarded pre-spawn aborts and `allowed_paths` merge enforcement, verified worker PID identity,
  gated cold-start wakes on MCP readiness, fixed AGY hub routing, verified sidebar badge ownership
  before lazy cleanup, and hardened SQLite handle cleanup and Windows test portability.

## [0.2.5-beta] - 2026-12-18

### Added

- Brain Orb Standby power-icon wake (`⏻`) with smooth crossfade and restored bottom footer with an
  always-anchored centered session capsule (quiet gray Standby with green hover wake, post-boot
  in-place ignition, and Chromium disabled-blur hover suppression fix).
- `agy` command extraction (silent on pass, failure tail only on non-zero exit), deterministic
  `verification.receipt`, source-first inline diff ordering, MCP payload deduplication, and
  adversarial `reviewer` / 3-tier verification gate.

### Fixed

- Restored `depends_on` in hook briefs, preserved session rollups across retention pruning, and
  auto-resolved intentionally canceled active tasks so they never leave unresolved red sidebar
  alerts.
- Resolved Ubuntu and Windows CI/CD failures: worktree symlink exclude handling, Windows NTFS
  junction/symlink worktree cleanup, 8.3 short-path canonicalization, CRLF test isolation, and
  Windows `agentapi` / `SIGTERM` expectations.

## [0.2.4-beta] - 2026-12-17

### Added

- Local-only Daemon black-box diagnostics (`<stateDir>/logs/daemon.log` with 2 MiB rotation and
  automatic secret/path/URL scrubbing, per-PID abnormal-exit detection, crash capture, wake and
  capability-probe tracing), `GET /api/diagnostics`, `POST /api/actions/open-logs`, and one-click
  full diagnostic bundle copy + Open logs button in Settings Maintenance.
- `HostAdapterRegistry` seam and declarative `HostCapabilities` contract to decouple host-specific
  integrations from the core Daemon and Cockpit.
- Typed ACP bridge (`acp_bridge`) and executor foundation for cross-host agent orchestration.
- Presence-aware `[Brawn](sidecar://brawn/cockpit/)` pill that surfaces only when the current
  conversation's side panel is closed and work is active, deduplicated per human turn.
- `PostToolUse` auto-pause when the user approves native `/swarm` or `run_workflow` calls, plus
  explicit `PreToolUse` native research guard enforcement while Brawn is active.
- Async non-blocking Git worktree operations and generalized worktree environment warmup.

### Changed

- Collapsed Star Map settled overflow into a full-row trailing `+N` orb, top-anchored the settled
  strip below the stage for zero-jump expand/collapse, retained compact Execution Graph history,
  and removed cross-card selection sync.
- Retired the redundant `delegate-and-review` skill.
- Replaced external archive and hand-rolled TOML parsing with pure-JS `fflate` archive handling
  (including PAX/GNU tar support) and `smol-toml` configuration parsing.
- Migrated SidePanel, StarMap overlays, GitGraph, CockpitChrome, and Settings to live Preact and
  retired legacy inline views and prototype HTML, reducing the UI bundle size by ~38%.
- Replaced the two-step Brain Orb toggle with a 1-click Active/Standby switch in the Cockpit
  footer, removed all UI emojis, and slimmed the Settings drawer to 4 focused items.
- Extracted the Trajectory and Stats debug inspector out of the core runtime into the standalone
  `brawn-devtools` repository.
- Unified `src/jobs/` into a single async pipeline, replaced the `__unbound__` sentinel with a
  typed `PanelConversationScope`, and removed all legacy pre-rename compatibility code.

### Fixed

- Hardened CLI capability probing with a 5 s `--version` timeout, single retry after clean
  process-group termination, last-known-good retention across transient timeouts, unpoisoned
  negative caching, and accurate error diagnostics.
- Slimmed Cockpit HTTP/WebSocket payloads and resolved browser/macOS sleep/wake 6-socket
  connection-pool deadlocks.
- Enabled fast MCP server shutdown on stdio disconnect and termination signals.
- Enforced explicit sidebar red-light closure (`supersedes` / `cancel_task` guidance on failure wakes
  plus Cockpit dismissal support) while persisting and respecting manual removal of `🔴` from a
  conversation title across Daemon restarts.
- Preserved open-panel WebSocket presence when the panel tab is hidden (`visibilitychange` sync)
  and emitted the sidecar cockpit pill reliably on `/brawn <prompt>` and mid-turn job dispatch.
- Hardened `agy` local execution with single-flight login pre-flight checks, spawn staggering, and
  auth-timeout diagnostics.

## [0.2.3-beta] - 2026-12-15

### Changed

- Removed cross-profile `desktop` (`deepseek-account`) inheritance into `dsh --profile headless`,
  and added non-secret `dsh` headless readiness detection with amber setup guidance in Settings.
- Friendly native-open launch-target labels (`DeepSeek Harness`, `Terminal`, `iTerm2`) and hiding
  unusable `dsh` native-open buttons when no `tui` profile is present.

### Security

- Upgraded dev dependencies (`vitest`, `@vitest/mocker`, `tinypool`) to resolve all 6 Dependabot
  security advisories.

## [0.2.2-beta] - 2026-12-15

### Added

- DeepSeek Harness Desktop account auto-inheritance: automatically inherit non-secret
  `agent-default-model` (`provider`, `model`, `reasoningEffort`) from `desktop/cordis.patch.yml`
  when `headless` is unconfigured, with immediate resolved model display.
- README Auto-mode `mcp(brawn_brawn_bridge/*)` allowlist tip in `README.md` and `README.zh-CN.md`.

### Changed

- Crash-safe self-upgrade staging and backup now stay strictly under `plugin_data/brawn` (never
  inside `plugins/`), using an in-place file overlay (`dist/*` first, `plugin.json` last, transient
  lock retries, and rollback on failure) on Windows and on `EPERM`/`EBUSY`, plus startup self-heal
  cleanup for legacy `.brawn-upgrade-*` directories.
- Readable `dsh` failure details surfaced on `final:error`.

### Fixed

- Windows automatic completion wake delivery: unwrap `agentapi.bat` and invoke
  `language_server.exe agentapi` directly without `cmd.exe` quoting corruption (fixes
  `spawn agentapi ENOENT`).
- Windows PowerShell native-open `& ` call-operator quoting and terminal/app launch.

## [0.2.1-beta] - 2026-12-15

### Added

- Windows and cross-platform discovery for all four local agents (`dsh` DeepSeek Harness desktop
  bundle, `agy` desktop/user binaries, and `claude`/`codex`/package-manager binaries), live Windows
  Registry `PATH` refresh on Recheck and worker spawn (no restart required), and space-in-path
  `.cmd` execution hardening.
- Automatic `dsh` `resolved_model` and `model_provider` detection across macOS, Linux, and Windows
  profiles.

### Changed

- Dynamic `<9.5 KB` `inspect_task` inline diff budget with verification-first command ordering.
- Updated one-prompt install instructions in `README.md` and `README.zh-CN.md` (automatic
  Node.js/Git check, zero manual toggle on first install, and direct sidecar pill).

### Fixed

- Readable HTTP `400` pass-through for expected dispatch and resume domain errors (0 available local
  agents, disabled agent, invalid `cwd` or parameters) instead of `HTTP 500`, plus `/brawn` 0-agent
  guidance.

## [0.2.0-beta] - 2026-12-10

First public beta of the cross-platform Brawn plugin.

### Added

- MIT license and a generated `THIRD_PARTY_LICENSES.txt` covering every bundled runtime
  dependency.
- Cross-platform release packaging for macOS, Linux (including WSL), and Windows native: `.tar.gz`,
  `.zip`, and `SHA256SUMS.txt`, produced by `scripts/package-release.mjs` with no external archive
  binaries.
- GitHub Actions CI across macOS, Linux, and Windows on Node 22, plus Node 20 compatibility jobs on
  Ubuntu and Windows.
- Automated GitHub Releases for `v*` tags, with prerelease detection for tags containing `-`,
  release-tag/version validation, and native archive extraction smoke checks.
- Third-party notices now cover the complete bundled dependency graph, including peer dependencies
  such as the MCP client/core packages, and ship at the root of every published plugin and archive.
- Bilingual public documentation (`README.md` and `README.zh-CN.md`) and this changelog.
- Packaging consistency coverage for the single-source version and paired backend/UI build ids.

### Changed

- The UI app version is injected from `package.json` at build time instead of being hardcoded.
- The supported Node.js range is now `>=20.0.0`, with Node 22.5+ recommended for native `node:sqlite`.
- Publishing and release packaging share one runtime whitelist, including license and notice files.
- Prerelease install guidance uses the GitHub Releases API so beta builds excluded from
  `/releases/latest` remain reachable.
- README install, upgrade, and uninstall instructions include native PowerShell commands for Windows.
- ZIP timestamps use UTC, and `package-release --skip-tests` still rebuilds the runtime and UI.

### Fixed

- Publishing now refuses to clean a non-empty target directory that does not belong to Brawn,
  preventing accidental deletion when `BRAWN_PLUGIN_DIR` points at an unrelated folder.
- Node 20 test runs skip `node:sqlite`-dependent cases instead of crashing during module import.

[Unreleased]: https://github.com/stn3-lab/brawn/compare/v0.2.6-beta...HEAD
[0.2.6-beta]: https://github.com/stn3-lab/brawn/compare/v0.2.5-beta...v0.2.6-beta
[0.2.5-beta]: https://github.com/stn3-lab/brawn/compare/v0.2.4-beta...v0.2.5-beta
[0.2.4-beta]: https://github.com/stn3-lab/brawn/compare/v0.2.3-beta...v0.2.4-beta
[0.2.3-beta]: https://github.com/stn3-lab/brawn/compare/v0.2.2-beta...v0.2.3-beta
[0.2.2-beta]: https://github.com/stn3-lab/brawn/compare/v0.2.1-beta...v0.2.2-beta
[0.2.1-beta]: https://github.com/stn3-lab/brawn/compare/v0.2.0-beta...v0.2.1-beta
[0.2.0-beta]: https://github.com/stn3-lab/brawn/releases/tag/v0.2.0-beta
