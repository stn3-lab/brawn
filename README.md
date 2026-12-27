<p align="center">
  <img src="assets/logo.svg" alt="Brawn" width="88">
</p>

<h1 align="center">Brawn</h1>

<p align="center">
  <strong>Keep your favorite Brain. Plug in cheap/strong Brawn.</strong>
</p>

<p align="center">
  <a href="https://github.com/stn3-lab/brawn/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/stn3-lab/brawn/ci.yml?branch=master&label=CI" alt="CI"></a>
  <a href="https://github.com/stn3-lab/brawn/releases"><img src="https://img.shields.io/github/v/release/stn3-lab/brawn?include_prereleases&label=Release" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/stn3-lab/brawn?label=License" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.13-339933" alt="Node >=22.13">
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-0078D4" alt="Platform: macOS | Linux | Windows">
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#supported-agents">Supported Agents</a> ·
  <a href="#security--privacy">Security &amp; Privacy</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center"><img src=".github/assets/cockpit-hero.png" alt="Brawn Cockpit — Live Star Map, Execution Graph, and Inline Diffs" width="100%"></p>

Brawn lets you stay inside the coding environment you already use — **Antigravity** or **Codex Desktop (ChatGPT Desktop) & Codex CLI** — while offloading heavy file reading, editing, and test runs to local coding agents (`dsh`, `claude`, `codex`, or `agy`) through one shared, host-agnostic singleton Daemon and Cockpit. Even when both your main Brain and workers run flagship models (such as Antigravity delegating to `agy` or Codex orchestrating parallel worktrees), moving execution off-thread keeps your main conversation lean and unblocked, lets independent sub-tasks run in parallel across isolated Git worktrees, and lets you balance cost and capability by pairing affordable workers (`dsh`) for routine implementation with flagship or specialized engines (`claude`, `codex`, `agy`) for complex refactors and cross-engine review.

> [!NOTE]
> **Active Public Beta:** Brawn is iterating rapidly toward `v1.0` with **dual first-class host support for Antigravity and Codex Desktop / CLI** sharing one local Daemon and Cockpit. It is ready to try in everyday development — just use standard Git precautions before relying on it for mission-critical production workflows. Next on our roadmap is expanding host support to **Claude Code**. If you find this direction useful, consider **starring this repository** to follow new releases and multi-host updates.

## Why Brawn

| Capability | Native single-agent | External standalone orchestrator | **Brawn** |
| --- | --- | --- | --- |
| **Workflow fit** | Stays in your existing chatbox | Forces switching to a separate app | **Stays inside your existing chatbox and side panel** |
| **Context & flow** | Blocking turns; file reads bloat main context | Detached from your primary conversation | **Off-thread execution keeps your main Brain lean and unblocked — even on flagship-to-flagship (`agy`) runs** |
| **Parallel speed** | Serial one-task-at-a-time execution | Manual branch juggling or separate sessions | **Independent sub-tasks run concurrently in isolated Git worktrees** |
| **Cost & capability** | Single-vendor lock-in for planning and edits | Requires re-wiring prompts and auth | **Mix affordable workers (`dsh`) with flagship/specialized engines (`claude`, `codex`, `agy`) and cross-engine review** |
| **Runtime & footprint** | Tied to host cloud/runtime | Heavy external dependencies or cloud relays | **100% local, zero runtime `node_modules`, single-file bundles** |

## How It Works

```mermaid
flowchart LR
    Brain["Chatbox / Main Brain"] --> Bridge["Brawn MCP + Hook Guard"]
    Bridge --> Workers["Parallel Local Workers in Isolated Git Worktrees (dsh / claude / codex / agy)"]
    Workers --> Cockpit["Live Sidecar Cockpit + PR-Diff Gate & Auto-Wake"]
    Cockpit --> Brain
```

1. **Dispatch and go idle:** When Brawn is active, your main Brain delegates scoped tasks through MCP (`dispatch_task` / `resume_task`) and ends its turn immediately — no polling loops or manual waiting.
2. **Isolated local execution:** The local Daemon spawns `dsh`, `claude`, `codex`, or `agy` in isolated Git worktrees, streaming live progress and telemetry to the Sidecar cockpit.
3. **PR-Diff Gate and auto-wake:** Once a batch settles (or hits a failure), the zero-token notifier wakes your conversation once with a concise summary. Your Brain inspects bounded inline diffs and command exit codes, then merges cleanly with `merge_task`.

## Supported Agents

Brawn auto-detects installed local CLIs in priority order (`dsh` -> `claude` -> `codex` -> `agy`). Authentication is handled entirely by your own CLI — Brawn never asks for or stores API keys.

| Executor | CLI | Auto-detect Priority | Strengths | Auth |
| --- | --- | --- | --- | --- |
| **DeepSeek Harness** | `dsh` | 1 (default) | High-speed, low-cost implementation and iteration | Your local `dsh` headless profile |
| **Claude Code** | `claude` | 2 | Deep reasoning, complex refactors, and independent code review | Your local `claude` login |
| **Codex CLI** | `codex` | 3 | Fast single-pass delivery and cross-engine review | Your local `codex` login |
| **Antigravity CLI** | `agy` | 4 | Antigravity flagship models in background while your main chat stays idle | Your local `agy` login |

You can enable or disable individual local agents and change the default executor anytime in the Cockpit **Settings** drawer.

### Host Roadmap

| Host Surface | Status | Notes |
| --- | --- | --- |
| **Antigravity** | Available now | Native stdio MCP, `PreToolUse`/`PostToolUse`/`Stop` hooks, frameless Sidecar cockpit, and push auto-wake |
| **Codex Desktop / CLI** | Available now | Native Codex Desktop plugin (`brawn@brawn`) & MCP fallback, event-driven `wait_for_tasks`, real Codex context/cost telemetry, and live browser Cockpit (`open_cockpit`) — see [docs/CODEX.md](docs/CODEX.md) |
| **Claude Code** | Planned next | Expanding host-agnostic local Daemon integration |
| **Standalone Browser UI** | Supported | Served directly by the host-agnostic local Daemon with HttpOnly cookie auth |

## Install

**Prerequisites:** Antigravity or Codex Desktop (ChatGPT Desktop) / Codex CLI (`0.177+`), Git, Node.js (`22.13+`), and at least one local coding CLI (`dsh`, `claude`, `codex`, or `agy`) on macOS, Linux (including WSL), or Windows.

### Antigravity (One-Prompt Install)

Paste this into Antigravity (or any coding agent with shell access):

```text
Install the Brawn Antigravity plugin on this machine.

1. Detect the operating system and check that Node.js (22.13+) and Git are installed.
   If either is missing, install it first (e.g. winget on Windows, Homebrew on macOS, or the
   system package manager on Linux) and refresh PATH before continuing.
2. Download the newest release (including beta/prerelease) from
   https://api.github.com/repos/stn3-lab/brawn/releases?per_page=1
   (macOS/Linux: brawn-v*.tar.gz, Windows: brawn-v*.zip) plus SHA256SUMS.txt.
   Verify the SHA-256 checksum, then extract cleanly into
   ~/.gemini/config/plugins/brawn (%USERPROFILE%\.gemini\config\plugins\brawn on Windows).
3. If no release is available or download fails, build from source:
   git clone https://github.com/stn3-lab/brawn.git && cd brawn
   npm ci && npm --prefix ui ci && npm run publish:local
4. Output [Brawn](sidecar://brawn/cockpit/) so I can open the side panel directly.
   Only mention [Brawn](customization://brawn) as a fallback if the side panel does not open
   or after an in-place upgrade.
```

<details>
<summary>Manual install, upgrade, source build, and uninstall</summary>

**Install or upgrade (macOS / Linux)**

```bash
VERSION=v0.2.6-beta
BASE="https://github.com/stn3-lab/brawn/releases/download/${VERSION}"
ARCHIVE="brawn-${VERSION}.tar.gz"
curl -fLO "${BASE}/${ARCHIVE}" && curl -fLO "${BASE}/SHA256SUMS.txt"
grep "  ${ARCHIVE}$" SHA256SUMS.txt | shasum -a 256 -c -   # Linux: sha256sum -c -
rm -rf ~/.gemini/config/plugins/brawn && mkdir -p ~/.gemini/config/plugins/brawn
tar -xzf "${ARCHIVE}" -C ~/.gemini/config/plugins/brawn
```

**Install or upgrade (Windows PowerShell)**

```powershell
$Version = "v0.2.6-beta"
$Base = "https://github.com/stn3-lab/brawn/releases/download/$Version"
$Archive = "brawn-$Version.zip"
Invoke-WebRequest -Uri "$Base/$Archive" -OutFile $Archive
Invoke-WebRequest -Uri "$Base/SHA256SUMS.txt" -OutFile SHA256SUMS.txt
$Expected = (Select-String -Path SHA256SUMS.txt -Pattern "  $Archive$").Line.Split(" ")[0]
if ((Get-FileHash -Algorithm SHA256 $Archive).Hash.ToLower() -ne $Expected) { throw "SHA-256 mismatch" }
$Target = "$env:USERPROFILE\.gemini\config\plugins\brawn"
Remove-Item -Recurse -Force $Target -ErrorAction SilentlyContinue
Expand-Archive -Path $Archive -DestinationPath $Target -Force
```

**Build from source**

```bash
git clone https://github.com/stn3-lab/brawn.git && cd brawn
npm ci && npm --prefix ui ci && npm run publish:local
```

**Uninstall**

Disable Brawn in Antigravity Customizations, then remove the plugin and local data directories:

```bash
rm -rf ~/.gemini/config/plugins/brawn ~/.gemini/antigravity/plugin_data/brawn
```

</details>

### Codex Desktop / CLI

Install Brawn as a native Codex Desktop plugin (with `--mode mcp` fallback for older Codex versions and optional `--with-hooks`), sharing the same local Daemon and Cockpit:

```bash
# From a source checkout
git clone https://github.com/stn3-lab/brawn.git && cd brawn
npm ci && npm --prefix ui ci && npm run publish:codex

# Or from a release archive (brawn-codex-v<ver>.tar.gz / .zip)
node install.mjs install

# Open the live browser Cockpit anytime (or ask Codex to call open_cockpit)
node dist/codex-cli.mjs cockpit
```

See [docs/CODEX.md](docs/CODEX.md) for the full Codex quick start, parallel worktree & cross-model review workflows, upgrade/uninstall commands, and the Antigravity vs. Codex host capability table.

## Everyday Use

Brawn starts in silent **Standby** in every new conversation so it never gets in the way of native workflows:

- **Activate orchestration:** Type `/brawn Refactor billing to the new pricing API and make the tests pass.` or click the **1-click Active/Standby switch** in the Cockpit footer.
- **Pause anytime:** Type `/brawn off` or toggle the footer switch back to Standby to trigger a soft drain — running workers finish cleanly without auto-interjecting while your chat returns to native mode. Brawn also pauses automatically if you approve a native `/swarm` or `run_workflow` call.
- **Presence-aware Cockpit pill:** When work is active and the current conversation's side panel is closed, Brawn surfaces a single `[Brawn](sidecar://brawn/cockpit/)` pill in the chat so you can jump straight into the live Star Map, execution graph, and inline diffs without duplicate clutter.
- **Cross-engine review:** Ask your main Brain to dispatch a different local engine to review high-risk changes — for example, *"Have Claude or Codex review what dsh just changed."*
- **Skip repeated MCP prompts:** Under Antigravity's Auto or Request Review preset, add `mcp(brawn_brawn_bridge/*)` to Antigravity's Allow list to avoid repeated confirmations without switching to Turbo.

> **Local-only runtime:** Brawn runs locally via stdio MCP and a loopback Sidecar daemon, so it works in local workspaces and is not supported on cloud Remote Agents.

## Security & Privacy

- **100% local execution:** The Daemon binds strictly to `127.0.0.1` with a per-process bearer token (and HttpOnly session cookie for standalone browser access). No external servers, no telemetry, and no analytics.
- **Zero API-key custody:** Brawn delegates to your existing local CLIs (`dsh`, `claude`, `codex`, `agy`) and never collects, stores, or transmits credentials.
- **Clean local state:** All job history, worktrees, and settings live under `~/.gemini/antigravity/plugin_data/brawn/` (automatically shared when coexisting with Antigravity) or `~/.brawn/` on standalone Codex machines (`BRAWN_STATE_DIR` override supported) and can be removed in one command.

See [SECURITY.md](SECURITY.md) for the full threat model, supported versions, and private vulnerability reporting instructions.

## Documentation & Community

- [docs/CODEX.md](docs/CODEX.md) — Codex Desktop (ChatGPT Desktop) & Codex CLI quick start, workflows, and host capability comparison
- [DEVELOPMENT.md](DEVELOPMENT.md) — Architecture, hook guard, telemetry contract, environment variables, and build/release pipeline
- [CONTRIBUTING.md](CONTRIBUTING.md) — Local setup, verification gate, and pull request guidelines
- [CHANGELOG.md](CHANGELOG.md) — Release history and unreleased changes
- [SECURITY.md](SECURITY.md) — Local-only security model and vulnerability reporting
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) — Community standards (Contributor Covenant v2.1)
- [LICENSE](LICENSE) — MIT License (bundled third-party license notices ship in `THIRD_PARTY_LICENSES.txt`)

## Trademarks

All third-party product names, logos, and trademarks displayed in the cockpit (including Google / Gemini / Antigravity, Anthropic / Claude, OpenAI / Codex, and DeepSeek) are the property of their respective owners and are used strictly for nominative identification of active local models and host integrations. Brawn is an independent open-source project and is not affiliated with, endorsed by, or sponsored by any of those companies.
