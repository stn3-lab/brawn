<p align="center">
  <img src="assets/logo.svg" alt="Brawn" width="64">
</p>

<h1 align="center">Brawn</h1>

<p align="center">
  Think with your best model. Offload the grep, edits, and test loops to local CLIs.
</p>

<p align="center">
  <a href="https://github.com/stn3-lab/brawn/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/stn3-lab/brawn/ci.yml?branch=master&label=CI" alt="CI"></a>
  <a href="https://github.com/stn3-lab/brawn/releases"><img src="https://img.shields.io/github/v/release/stn3-lab/brawn?include_prereleases&label=Release" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/stn3-lab/brawn?label=License" alt="MIT License"></a>
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#install">Install</a> ·
  <a href="#how-a-task-runs">How it runs</a> ·
  <a href="#supported-clis">CLIs</a> ·
  <a href="#security">Security</a>
</p>

<p align="center">
  <img src=".github/assets/cockpit-hero.png" alt="Antigravity chat running alongside the Brawn side panel cockpit" width="100%">
</p>

Brawn sits inside your existing Antigravity chatbox and sends heavy coding work to the local CLIs already installed on your machine: `dsh` (DeepSeek Harness), `claude`, `codex`, or `agy`. Your main model scopes the change and reviews the final diff. Isolated workers read files, edit code, and run tests in separate Git worktrees while your main chat stays idle and responsive.

## Why this exists

Most of a coding agent's token bill goes to grunt work: grepping a repo, reading 20 files, fixing a type error, and re-running tests five times. Running that entire loop on your most expensive model burns quota fast and fills your main context window with noise.

Brawn splits the job in two:

- **Cheap or parallel workers do the loop.** Send routine edits to `dsh`, split independent modules across parallel Git worktrees, or hand a tricky refactor to `claude` or `codex`. Your main model stays out of the file-reading churn and only sees the final diff and command exit codes.
- **No separate app to babysit.** You stay in your existing chatbox. The Brawn cockpit opens as a side panel when you want to watch live workers, check token offload, or inspect changed files.
- **Useful even flagship-to-flagship.** Pointing Antigravity at `agy`, `claude`, or `codex` moves long runs off the main thread, keeps the main conversation small, and lets a second engine review risky diffs from a clean context.

## How a task runs

Every new conversation starts in silent **Standby**. Nothing changes until you opt in.

1. **Trigger in chat.** Run `/brawn <task>` or flip the footer switch in the side panel. Your main model dispatches scoped work over MCP (`dispatch_task` / `resume_task`) and ends its turn immediately, with no polling loop.
2. **Run in isolated Git worktrees.** A local daemon spawns `dsh`, `claude`, `codex`, or `agy` in separate worktrees and streams progress, tool counts, and diffs to the cockpit side panel. You can keep talking in chat or close the panel.
3. **One wake-up, bounded diff.** When the batch settles (or hits an error), a zero-token notifier wakes your conversation once with command exit codes and a scoped diff. For risky changes, ask your main model to dispatch a fresh reviewer on a different CLI before running `merge_task`.

## Supported CLIs

Brawn probes installed CLIs in order (`dsh` -> `claude` -> `codex` -> `agy`) and uses whatever login you already have configured. It never asks for or stores API keys.

| CLI | Engine | Default Priority | Good Fit | Auth |
| --- | --- | --- | --- | --- |
| `dsh` | DeepSeek Harness | 1 (default) | High-volume edits, tests, and iteration at low cost | Local `dsh` headless profile |
| `claude` | Claude Code | 2 | Tricky refactors and independent code review | Local `claude` login |
| `codex` | Codex CLI | 3 | Fast single-pass edits and cross-engine review | Local `codex` login |
| `agy` | Antigravity CLI | 4 | Background Antigravity runs while main chat stays free | Local `agy` login |

You can toggle individual CLIs or change the default executor anytime in the cockpit **Settings** drawer.

### Host support

- **Antigravity** (available now): native stdio MCP, hook guard (`PreToolUse` / `PostToolUse` / `Stop`), and the frameless side panel cockpit.
- **Standalone browser UI** (available now): served directly by the local daemon over `127.0.0.1` with HttpOnly cookie auth.
- **Codex & Claude Code** (planned next): host adapter layer is in place; shipping after the Antigravity beta settles.

## Install

Requires Antigravity, Git, Node.js (`20.19+` or `22.12+`), and at least one local CLI (`dsh`, `claude`, `codex`, or `agy`) on macOS, Linux (including WSL), or Windows.

> Brawn is currently in public beta (`v0.2.5-beta`) and runs locally via stdio MCP and a loopback daemon, so it works on local repos (not cloud Remote Agents). Use normal Git precautions while trying it out.

### One-prompt install

Paste this into Antigravity (or any coding agent with shell access):

```text
Install the Brawn Antigravity plugin on this machine:

1. Check Node.js (20.19+ or 22.12+) and Git; install if missing
   (Homebrew on macOS, winget on Windows, system package manager on Linux).
2. Fetch the newest release (including prereleases) from:
   https://api.github.com/repos/stn3-lab/brawn/releases?per_page=1
   Download brawn-v*.tar.gz (macOS/Linux) or brawn-v*.zip (Windows)
   and SHA256SUMS.txt, verify SHA-256, and extract cleanly into:
   ~/.gemini/config/plugins/brawn
   (%USERPROFILE%\.gemini\config\plugins\brawn on Windows).
3. If download fails, build from source:
   git clone https://github.com/stn3-lab/brawn.git && cd brawn
   npm ci && npm --prefix ui ci && npm run publish:local
4. Output [Brawn](sidecar://brawn/cockpit/) to open the side panel.
   Only link [Brawn](customization://brawn) if the panel fails to open
   or after an in-place upgrade.
```

<details>
<summary>Manual install, upgrade, source build, and uninstall</summary>

**macOS / Linux**

```bash
VERSION=v0.2.5-beta
BASE="https://github.com/stn3-lab/brawn/releases/download/${VERSION}"
ARCHIVE="brawn-${VERSION}.tar.gz"
curl -fLO "${BASE}/${ARCHIVE}" && curl -fLO "${BASE}/SHA256SUMS.txt"
grep "  ${ARCHIVE}$" SHA256SUMS.txt | shasum -a 256 -c -   # Linux: sha256sum -c -
rm -rf ~/.gemini/config/plugins/brawn && mkdir -p ~/.gemini/config/plugins/brawn
tar -xzf "${ARCHIVE}" -C ~/.gemini/config/plugins/brawn
```

**Windows PowerShell**

```powershell
$Version = "v0.2.5-beta"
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

Disable Brawn in Antigravity Customizations, then remove the plugin and local data:

```bash
rm -rf ~/.gemini/config/plugins/brawn ~/.gemini/antigravity/plugin_data/brawn
```

</details>

## Everyday controls

| Action | How |
| --- | --- |
| Start a session | `/brawn Migrate job storage to SQLite and fix the tests.` or flip the footer switch in the side panel |
| Pause anytime | `/brawn off` (or toggle back to Standby) drains running workers and returns chat to native mode; approving `/swarm` or `run_workflow` also pauses Brawn automatically |
| Open the cockpit | When work is running and the side panel is closed, chat shows a single `[Brawn](sidecar://brawn/cockpit/)` link |
| Cross-engine review | Ask directly in chat, e.g. *"Have Claude review what dsh just changed."* |
| Skip MCP prompts | Under Antigravity's Auto or Request Review preset, add `mcp(brawn_brawn_bridge/*)` to the Allow list instead of switching to Turbo |

## Security

- The daemon binds strictly to `127.0.0.1` with a per-process bearer token (and HttpOnly cookie for standalone browser access). No remote servers, no telemetry, no analytics.
- Brawn delegates to your local CLIs (`dsh`, `claude`, `codex`, `agy`) and never reads, stores, or transmits API keys.
- All job logs, worktrees, and settings live under `~/.gemini/antigravity/plugin_data/brawn/` and can be removed in one command.

See [SECURITY.md](SECURITY.md) for the threat model and vulnerability reporting.

## Docs & License

- [DEVELOPMENT.md](DEVELOPMENT.md) (architecture, hooks, telemetry, build & release)
- [CONTRIBUTING.md](CONTRIBUTING.md)
- [CHANGELOG.md](CHANGELOG.md)
- [SECURITY.md](SECURITY.md)
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- [LICENSE](LICENSE) (MIT; third-party notices in `THIRD_PARTY_LICENSES.txt`)

## Trademarks

Third-party product names, logos, and trademarks shown in the cockpit (including Google / Gemini / Antigravity, Anthropic / Claude, OpenAI / Codex, and DeepSeek) belong to their respective owners and are used only to identify active local models and host integrations. Brawn is an independent open-source project and is not affiliated with, endorsed by, or sponsored by any of those companies.
