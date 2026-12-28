# Brawn for Codex Desktop & CLI

Run Brawn directly inside **Codex Desktop (ChatGPT Desktop)** and **Codex CLI (`0.177+`)** on macOS, Linux (including WSL), and Windows — powered by the same host-agnostic local Daemon, isolated Git worktrees, cross-model reviewer pipeline, and live Cockpit UI used on Antigravity.

## Prerequisites

- **Codex Desktop (ChatGPT Desktop)** or **Codex CLI (`0.177+`)** (older Codex versions are supported via `--mode mcp`)
- **Node.js `22.13+`** and **Git**
- At least one local coding CLI configured on your machine: `dsh` (DeepSeek Harness, default), `claude` (Claude Code), `codex` (Codex CLI), or `agy` (Antigravity CLI)

## 1-Minute Quick Start

### Option A: Install from a Release Archive (Recommended)

Download `brawn-codex-v<version>.tar.gz` (macOS / Linux) or `brawn-codex-v<version>.zip` (Windows) and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/stn3-lab/brawn/releases), verify the checksum, extract, and run the bundled cross-platform installer:

```bash
# macOS / Linux
tar -xzf brawn-codex-v<version>.tar.gz -C brawn-codex
cd brawn-codex
node install.mjs install
```

```powershell
# Windows PowerShell
Expand-Archive -Path brawn-codex-v<version>.zip -DestinationPath brawn-codex -Force
Set-Location brawn-codex
node install.mjs install
```

### Option B: Install from a Source Checkout

```bash
git clone https://github.com/stn3-lab/brawn.git && cd brawn
npm ci && npm --prefix ui ci
npm run publish:codex
```

If you have already built `dist/` (`npm run build:all`), you can invoke the bundled CLI directly:

```bash
node dist/codex-cli.mjs install
```

After installing, restart or reopen **ChatGPT Desktop** (or toggle **Brawn** in **Settings -> Plugins**) so Codex loads the plugin.

### Fallback Mode & Optional Hooks

- **Older Codex versions (`--mode mcp`):** If your Codex installation does not support native local plugin marketplaces yet, install in standalone MCP + skill mode instead:

  ```bash
  node dist/codex-cli.mjs install --mode mcp
  # or from a release archive:
  node install.mjs install --mode mcp
  ```

- **Optional guard hooks (`--with-hooks`):** Brawn's core Codex workflow works **100% hook-free** (you do not need hooks enabled to dispatch worktrees, wait for tasks, review, merge, or open the Cockpit). If you want optional Brawn guard hooks merged into `<codexHome>/hooks.json`, pass `--with-hooks`:

  ```bash
  node dist/codex-cli.mjs install --with-hooks
  ```

  > [!NOTE]
  > Enabling `--with-hooks` will cause Codex to display its standard **hook trust prompt** before executing custom entries in `hooks.json`. Omit `--with-hooks` if you prefer a zero-prompt setup.

### Upgrade, Diagnostics & Clean Uninstall

All management commands work with both `node dist/codex-cli.mjs <cmd>` (source checkout / installed bundle) and `node install.mjs <cmd>` (release archive):

```bash
# Upgrade in place (preserves your existing plugin/mcp mode and hooks preference)
node dist/codex-cli.mjs upgrade
# or from source checkout (rebuilds first):
npm run publish:codex -- upgrade

# Inspect installation, Daemon, and local executor status
node dist/codex-cli.mjs status
node dist/codex-cli.mjs doctor

# Open the live browser Cockpit (use --no-open to print the URL only)
node dist/codex-cli.mjs cockpit

# Clean, idempotent uninstall (safe to run multiple times)
node dist/codex-cli.mjs uninstall
# Add --purge-state to also delete Brawn's local state directory
node dist/codex-cli.mjs uninstall --purge-state
```

Useful flags supported across commands: `--codex-home <path>` (defaults to `$CODEX_HOME` or `~/.codex`), `--state-dir <path>`, `--dry-run`, and `--json`.

> **Safe config editing:** `install`, `upgrade`, and `uninstall` perform surgical TOML updates that preserve your `config.toml` comments, formatting, `[model_providers.*]` entries, and unrelated sections. Brawn **never** reads, logs, prints, or modifies `auth.json`.

## Three Core Workflows

Once installed, Codex has access to Brawn's 8 `brawn_bridge` MCP tools (`dispatch_task`, `wait_for_tasks`, `inspect_task`, `resume_task`, `merge_task`, `list_tasks`, `cancel_task`, and `open_cockpit`) plus the bundled `brawn` skill.

### 1. Parallel Isolated Worktrees + Batch Merge

Split independent modules across parallel workers without branch juggling or polluting your main Codex context:

1. Ask Codex to dispatch each independent slice via `dispatch_task` with `use_worktree: true`, a shared `batch_id`, and disjoint `allowed_paths`.
2. Codex calls `wait_for_tasks({ task_ids: [...], mode: "all" })` — an event-driven MCP wait with progress heartbeats (no shell `sleep` or polling loops).
3. Codex evaluates each task's `verify:` digest (fast-pathing clean `low`/verified `medium` slices, or calling `inspect_task({ include_diff: true })` when needed), then lands every verified slice in a single call:

   ```json
   merge_task({ "task_ids": ["task-a", "task-b", "task-c"], "cleanup": true })
   ```

### 2. Heterogeneous Cross-Model Independent Review

Pair a fast or affordable implementer with an independent fresh-context reviewer from a different model family:

1. Dispatch the implementer on one local executor (`dsh`, `claude`, `agy`, or `codex`) with `use_worktree: true`.
2. Dispatch an independent `role: "reviewer"` on a **different** local executor with `depends_on: [<impl_task_id>]` (omit `reasoning_effort` so Brawn's calibrated reviewer default applies).
3. Wait via `wait_for_tasks`, send actionable findings back to the original warm worker session with `resume_task` (preserving prompt cache), verify its updated digest, and merge.

### 3. Live Browser Cockpit

Call `open_cockpit` inside Codex chat — or run `node dist/codex-cli.mjs cockpit` from your terminal — to open Brawn's authenticated loopback Cockpit in your browser:

- **Real Codex telemetry:** Live context window usage, cache hit rate, active model badge, and estimated cost parsed directly from Codex's local session store (`state_5.sqlite` + `sessions/**/rollout-*.jsonl`).
- **Execution visibility:** Real-time Star Map, Execution Graph topology, verification receipts, and inline diffs for every running or settled worker.

## Honest Host Capability Matrix (Antigravity vs. Codex Desktop)

Brawn uses a single host-agnostic Daemon and `HostAdapterRegistry`, and surfaces exact host capabilities transparently without faking unsupported host APIs:

| Capability | Antigravity | Codex Desktop / CLI |
| --- | --- | --- |
| **Parallel worktrees & batch merge** | Full | Full |
| **Cross-model independent review** | Full | Full |
| **Completion sync** | Native AGY LS push wake (`supportsNativeWake: true`) | Event-driven `wait_for_tasks` MCP tool with progress heartbeats (`supportsNativeWake: false`) |
| **Context & cost telemetry** | Full (`transcript.jsonl`) | Full (`state_5.sqlite` + `sessions/**/rollout-*.jsonl`) |
| **Cockpit UI** | Embedded Sidecar + Browser | Browser Cockpit (`open_cockpit` / `cockpit` CLI) |
| **Sidebar thread badge mutation** | Full | Unsupported by host (`supportsSidebarTitle: false`) |
| **State directory & Daemon sharing** | `~/.brawn` (automatic lossless migration from legacy `~/.gemini/antigravity/plugin_data/brawn`) | `~/.brawn` (same unified state directory, single global Daemon, unified Cockpit; `BRAWN_STATE_DIR` override supported) |

## Dual-Host Coexistence

If you use both **Antigravity** and **Codex Desktop / CLI** on the same machine:

- From a source checkout, install either or both hosts symmetrically with `npm run publish:agy` (Antigravity) and `npm run publish:codex` (Codex Desktop / CLI).
- Both hosts use the single unified state directory `~/.brawn` and connect to the **same singleton local Daemon** on `127.0.0.1`, regardless of install order.
- Existing Antigravity installs are automatically and losslessly migrated one time from `~/.gemini/antigravity/plugin_data/brawn` into `~/.brawn` (keeping the legacy folder intact as a backup).
- Your jobs, worktrees, settings, and Cockpit views stay unified across both hosts, while wake routing automatically adapts per host (`supportsNativeWake`). You can override the state root anytime with `BRAWN_STATE_DIR` or `--state-dir`.
