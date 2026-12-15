# Brawn

[English](README.md) · [简体中文](README.zh-CN.md)

<p align="center">
  <img src="assets/logo.svg" alt="Brawn" width="112">
</p>

<p align="center">
  <strong>Keep your favorite Brain. Plug in cheap Brawn.</strong>
</p>

Brawn lets you keep using the coding environment you already love while offloading heavy file reading,
editing, and testing to affordable local coding agents — `dsh` (DeepSeek Harness), `claude` (Claude
Code), `codex` (Codex CLI), or `agy` (Antigravity CLI). Starting with Antigravity and designed to grow across host agents,
Brawn keeps your best model focused on product and architecture while breaking single-vendor compute
lock-in.

## Why Brawn

- **Stay where you already work.** No switching to a separate orchestrator app. Turn Brawn on for any
  conversation with `/brawn` or by clicking the **Brain Orb**, and pause anytime with `/brawn off` or a
  two-step click on the orb (with soft drain for in-flight workers).
- **Spend far fewer expensive tokens.** Your planning brain reviews concise outcomes and diffs
  instead of burning top-tier context on repetitive file reads and edits.
- **Mix and match local agents.** Auto-detects `dsh` (DeepSeek Harness) first, then `claude`,
  `codex`, and `agy` (Antigravity CLI), with per-agent enable/disable and default selection in
  Settings. Let a fast, low-cost worker build, and optionally ask a different engine to review.
- **Frameless live cockpit in your side panel.** Open the frameless **Brawn** Sidecar panel to track
  parallel tasks, inspect diffs, and check **Context & Usage** — while staying free to keep chatting
  as tasks run.

## Install

**What you need:** Antigravity, Git, Node.js (`20.19+` or `22.12+`), and at least one local coding
CLI (`dsh`, `claude`, `codex`, or `agy`) on macOS, Linux (including WSL), or Windows.

### One-Prompt Install

Paste this into Antigravity (or any coding agent with shell access):

```text
Install the Brawn Antigravity plugin on this machine.

1. Detect the operating system and check that Node.js (20.19+ or 22.12+) and Git are installed.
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
<summary>Manual install, upgrade, and uninstall commands</summary>

**Install or upgrade (macOS / Linux)**

```bash
VERSION=v0.2.2-beta
BASE="https://github.com/stn3-lab/brawn/releases/download/${VERSION}"
ARCHIVE="brawn-${VERSION}.tar.gz"
curl -fLO "${BASE}/${ARCHIVE}" && curl -fLO "${BASE}/SHA256SUMS.txt"
grep "  ${ARCHIVE}$" SHA256SUMS.txt | shasum -a 256 -c -   # Linux: sha256sum -c -
rm -rf ~/.gemini/config/plugins/brawn && mkdir -p ~/.gemini/config/plugins/brawn
tar -xzf "${ARCHIVE}" -C ~/.gemini/config/plugins/brawn
```

**Install or upgrade (Windows PowerShell)**

```powershell
$Version = "v0.2.2-beta"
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

## Everyday use

Brawn stays on standby in new conversations until you activate it:

- **Turn on & ship:** `/brawn Refactor billing to the new pricing API and make the tests pass.` Or
  click the sleeping **Brain Orb** in the frameless **Brawn** side panel to activate orchestration.
- **Cross-engine review:** *"Have Claude or agy review what dsh just changed."*
- **Watch progress live:** Open the frameless **Brawn** side panel (Sidecar) to follow tasks, view
  diffs, monitor **Context & Usage**, and enable/disable individual local agents (`dsh`, `claude`,
  `codex`, `agy`) in Settings.
- **Pause anytime:** Type `/brawn off` or click the **Brain Orb** twice (two-step on-orb
  confirmation) to pause orchestration with a soft drain — running subagents finish cleanly without
  auto-interjecting while you return to native Antigravity mode.
- **Skip repeated MCP prompts:** Under Antigravity's Auto or Request Review preset, add
  `mcp(brawn_brawn_bridge/*)` to Antigravity's Allow list to avoid repeated confirmations without
  switching to Turbo.

> **Local-only runtime:** Brawn runs locally via stdio MCP and a local Sidecar daemon, so it works in
> local Antigravity workspaces and is not supported on cloud Remote Agents.

## Privacy

- **100% local.** Brawn runs entirely on your machine with no external servers and no analytics.
- **Keys stay yours.** Brawn uses your existing local CLIs and never collects or transmits API keys.
- **Easy to wipe.** All local history and settings live in one folder (`~/.gemini/antigravity/plugin_data/brawn/`).

## Going deeper

Technical architecture, configuration, environment variables, and contributor docs live in
[DEVELOPMENT.md](DEVELOPMENT.md). Release notes live in [CHANGELOG.md](CHANGELOG.md).

Brawn is released under the [MIT License](LICENSE). Bundled third-party license texts ship in
`THIRD_PARTY_LICENSES.txt`.

## Trademarks

All third-party product names, logos, and trademarks displayed in the cockpit (including Google /
Gemini / Antigravity, Anthropic / Claude, OpenAI / Codex, and DeepSeek) are the property of their
respective owners and are used strictly for nominative identification of active local models and
host integrations. Brawn is an independent open-source project and is not affiliated with, endorsed
by, or sponsored by any of those companies.
