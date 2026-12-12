# GeminIron

[English](README.md) · [简体中文](README.zh-CN.md)

<p align="center">
  <img src="assets/geminiron-reveal.gif" alt="GeminIron armor suit-up reveal" width="480">
</p>

GeminIron is an Antigravity plugin that delegates code reading, editing, and test running to the local
coding agents you already have — `dsh` (DeepSeek Harness), `claude` (Claude Code), or `codex` (Codex
CLI). Antigravity stays in the product and architecture seat while execution happens locally, so you
keep control of the work without paying to re-read every file in your most expensive context.

## Why GeminIron

- **Lower token cost.** The planning model sees a bounded task summary and a diff, not the whole
  transcript. Local coding agents burn their own cheaper context on the file work.
- **Use the CLIs you already trust.** GeminIron auto-detects `dsh`, then `claude`, then `codex`, with
  no opinion about the model behind them. Ask for a specific executor when you want one.
- **Review what changed.** Every job returns an outcome and a diff, and independent review is
  strongest when the reviewer runs on a different engine than the implementer.
- **One live cockpit.** The **GeminIron** side panel keeps the task graph, Brain Orb, and
  **Context & Usage** telemetry visible while work runs.

## Architecture

GeminIron runs one local **Daemon** (`dist/daemon.mjs`) that owns jobs, worktrees, logs, settings, and
the HTTP/WebSocket API. The MCP bridge (`dist/server.mjs`) is a thin official-SDK stdio server: it discovers
the Daemon over loopback HTTP, attaches a bearer token, and forwards calls. Restarting the bridge
never disturbs running work.

The model-facing contract is exactly six flat tools:

| Tool | Purpose |
| --- | --- |
| `dispatch_task` | Start a task on `dsh`, `claude`, or `codex`; optionally supersede failed task ids. |
| `resume_task` | Continue a task with its executor session. |
| `inspect_task` | Read bounded status, diff, and log tails. |
| `list_tasks` | List tasks by conversation, project, batch, or status. |
| `merge_task` | Apply a worktree task's changes back to the repository. |
| `cancel_task` | Cancel a task, or dismiss an already-failed one with a reason; optionally remove its worktree. |

Task-addressing calls use `task_id`. The bridge has no polling tool, no app-only multiplexer, and no
MCP App HTML resources; the side panel is served by the Daemon.

## Open the cockpit

The GeminIron cockpit is a plain HTTP + WebSocket web app served by the Daemon. It
supports two hosting modes with the same UI bundle:

### Antigravity Sidecar

The published plugin ships `sidecars/cockpit/sidecar.json`. When Antigravity
mounts it, the Daemon runs in `sidecar` mode and the host injects
`/preload.js`, which exposes `window.sidecar`. The UI then uses
`window.sidecar.fetch` for REST calls, follows
`window.sidecar.onWorkspaceChange(...)`, and drives the host tab title and
aux-pane actions through the sidecar API. The URL bar never carries a token:
the page posts `/api/auth/session` first, and the HttpOnly `geminiron_session`
cookie authenticates the `WebSocket('ws://.../api/events')` stream. A sidecar
frame also appends its in-memory UI token to the socket URL.

### Standalone browser

Run the Daemon directly and open the loopback URL in any browser (VS Code
Simple Browser, Chrome, Safari, Claude Code, Codex, or Cursor):

```bash
node dist/daemon.mjs
# read port and token from the daemon metadata
cat ~/.gemini/antigravity/plugin_data/geminiron/daemon.json
# first visit upgrades the token into an HttpOnly cookie and redirects to /
open "http://127.0.0.1:<port>/?token=<token>"
```

After the first visit the cookie is enough. Standalone mode degrades host-only
actions gracefully: clipboard copy with a toast hint instead of sending a chat
message or opening an aux pane. Live updates come from the same WebSocket,
with a slow 45-second reconciliation poll while the tab is visible.

## Prerequisites

| Requirement | Details |
| --- | --- |
| Antigravity | The host app that loads the plugin. |
| Git | Required for source installs and isolated worktrees. |
| Node.js | Runtime and development/build (`npm ci`, Knip): **^20.19.0 or ≥ 22.12.0**. **≥ 22.5 recommended** for built-in `node:sqlite`; Node 20–22.4 uses the `sqlite3` CLI when installed and otherwise degrades gracefully. |
| A local coding CLI | At least one of `dsh`, `claude`, or `codex` on `PATH`, auto-detected in that order. |

If you use `nvm`, `fnm`, or `volta`, make sure the Node version manager initializes in a shell profile
that GUI apps read — Antigravity launches the plugin outside an interactive terminal. A system-wide
Node install or a version-manager shim on the GUI `PATH` avoids a "node not found" plugin load.

## Supported platforms

- **macOS** (Apple silicon and Intel)
- **Linux**, including **WSL**
- **Windows native** — first beta release

## Install

### One-Prompt Install

Paste this prompt into Antigravity (or any coding agent with shell access) and let it install
GeminIron for you.

```text
Install the GeminIron Antigravity plugin on this machine.

1. Detect the operating system.
2. Prefer the newest published release, including beta/prerelease builds, from
   https://api.github.com/repos/stn3-lab/geminiron/releases?per_page=1
   (or browse https://github.com/stn3-lab/geminiron/releases):
   - macOS/Linux: download geminiron-v*.tar.gz
   - Windows: download geminiron-v*.zip
   Also download SHA256SUMS.txt and verify the archive checksum with
   sha256sum, shasum -a 256, or Get-FileHash before extracting.
   Extract into ~/.gemini/config/plugins/geminiron
   (%USERPROFILE%\.gemini\config\plugins\geminiron on Windows).
   The archive already contains plugin.json, hooks.json, mcp_config.json,
   dist/, assets/, rules/, skills/, LICENSE, and the docs, so no build step
   is needed.
3. If no release is available, the download fails, or the checksum does not
   match, build from source instead:
   git clone https://github.com/stn3-lab/geminiron.git
   cd geminiron
   npm ci
   npm --prefix ui ci
   npm run build:all
   npm run publish:local
4. Verify that ~/.gemini/config/plugins/geminiron/dist/server.mjs exists and
   that ~/.gemini/antigravity/plugin_data/geminiron/.package-id contains
   com.stn3.geminiron.
5. Tell me to toggle GeminIron off/on in the left sidebar Customizations
   (or restart Antigravity) so the MCP server reloads.
```

Release checksums are published as `SHA256SUMS.txt` beside both archives. The `.tar.gz` is intended
for macOS and Linux; the `.zip` is intended for Windows and also extracts cleanly anywhere. The
Releases API query includes prerelease builds, which `/releases/latest` would omit.

<details>
<summary>Manual install from a terminal</summary>

**Prebuilt release — macOS / Linux**

```bash
VERSION=v0.2.0-beta
BASE="https://github.com/stn3-lab/geminiron/releases/download/${VERSION}"
ARCHIVE="geminiron-${VERSION}.tar.gz"
curl -fLO "${BASE}/${ARCHIVE}"
curl -fLO "${BASE}/SHA256SUMS.txt"
grep "  ${ARCHIVE}$" SHA256SUMS.txt | shasum -a 256 -c -   # macOS
# Linux: grep "  ${ARCHIVE}$" SHA256SUMS.txt | sha256sum -c -
rm -rf ~/.gemini/config/plugins/geminiron
mkdir -p ~/.gemini/config/plugins/geminiron
tar -xzf "${ARCHIVE}" -C ~/.gemini/config/plugins/geminiron
```

**Prebuilt release — Windows PowerShell**

```powershell
$Version = "v0.2.0-beta"
$Base = "https://github.com/stn3-lab/geminiron/releases/download/$Version"
$Archive = "geminiron-$Version.zip"
Invoke-WebRequest -Uri "$Base/$Archive" -OutFile $Archive
Invoke-WebRequest -Uri "$Base/SHA256SUMS.txt" -OutFile SHA256SUMS.txt
$Expected = (Select-String -Path SHA256SUMS.txt -Pattern "  $Archive$").Line.Split(" ")[0]
$Actual = (Get-FileHash -Algorithm SHA256 $Archive).Hash.ToLower()
if ($Actual -ne $Expected) { throw "SHA-256 mismatch" }
$Target = "$env:USERPROFILE\.gemini\config\plugins\geminiron"
Remove-Item -Recurse -Force $Target -ErrorAction SilentlyContinue
Expand-Archive -Path $Archive -DestinationPath $Target -Force
```

**From source — macOS / Linux**

```bash
git clone https://github.com/stn3-lab/geminiron.git && cd geminiron
npm ci && npm --prefix ui ci
npm run publish:local
```

**From source — Windows PowerShell**

```powershell
git clone https://github.com/stn3-lab/geminiron.git
Set-Location geminiron
npm ci
npm --prefix ui ci
npm run publish:local
```

`npm run publish:local` runs typecheck, build, and tests, then syncs the runtime payload into
`~/.gemini/config/plugins/geminiron`. Set `GEMINIRON_PLUGIN_DIR` to publish elsewhere.

</details>

## Everyday use

- **Ship a change** — "Refactor billing to the new pricing API and make the tests pass."
  Antigravity plans it, dispatches it to `dsh`, and reports the outcome and the diff.
- **Understand a codebase** — "Map where auth lives before we touch anything." A read-only explorer
  job returns the paths, constraints, and risks.
- **Get a second opinion** — "Have Claude review what Codex just wrote." The reviewer runs on a
  different engine than the implementer.

GeminIron opens in Antigravity's **GeminIron** side panel and binds it to the current workspace.
It surfaces the cockpit automatically once per conversation by default (`auto_open_panel`): in
Antigravity Sidecar mode the next turn injects a one-click
`[GeminIron](sidecar://geminiron/cockpit/)` pill after a conversation's first task dispatch; in
standalone browser mode it opens the authenticated local cockpit URL once per conversation. Disable it
in **Settings → Auto-open Cockpit** or with `GEMINIRON_AUTO_OPEN_PANEL=0` (`false`/`off`/`no`).

### Native Antigravity Orchestrator

Complementary native subagents (`browser`, `research`, `image-generator`) work directly alongside
GeminIron's normal delegation. Before `/swarm` (except read-only `status`/`models`), `run_workflow`, or an
`invoke_subagent` type outside the non-coding allowlist (`browser`, `research`, `image-generator`), the hook
guard asks first because those surfaces can conflict with GeminIron's rules, block writes, or nest GeminIron
calls; reject and temporarily disable GeminIron in the left-sidebar **Customizations**, or allow anyway. Opt
out with `GEMINIRON_NATIVE_CONFLICT_PROMPT=0` (`false`/`off`/`no`).

## Privacy and security

- **100% local execution.** The plugin talks to the coding CLIs installed on your machine. It runs
  no external server and sends no telemetry or analytics.
- **Your credentials stay with your CLIs.** GeminIron does not collect or transmit model API keys.
- **Local data only.** Runtime state, job logs, and settings live under
  `~/.gemini/antigravity/plugin_data/geminiron/` (the same path pattern on Windows under your user
  profile). Delete that directory to remove the data.
- **Explicit boundaries.** Every dispatched job carries an executor, role, and workspace mode, and
  the bundled hook guard blocks raw-log reads, polling loops, and direct edits by default.

## Upgrade and uninstall

**Upgrade cleanly.** Download and verify the newer archive as in the install steps, then replace the
plugin folder rather than extracting over it, so files removed in the new version do not linger.
Plugin settings and job history in `~/.gemini/antigravity/plugin_data/geminiron/` are preserved.

macOS / Linux:

```bash
VERSION=v0.2.0-beta
ARCHIVE="geminiron-${VERSION}.tar.gz"
rm -rf ~/.gemini/config/plugins/geminiron
mkdir -p ~/.gemini/config/plugins/geminiron
tar -xzf "${ARCHIVE}" -C ~/.gemini/config/plugins/geminiron
```

Windows PowerShell:

```powershell
$Version = "v0.2.0-beta"
$Archive = "geminiron-$Version.zip"
$Target = "$env:USERPROFILE\.gemini\config\plugins\geminiron"
Remove-Item -Recurse -Force $Target -ErrorAction SilentlyContinue
Expand-Archive -Path $Archive -DestinationPath $Target -Force
```

**Uninstall.** Toggle GeminIron off in Antigravity's Customizations, then remove both directories.

macOS / Linux:

```bash
rm -rf ~/.gemini/config/plugins/geminiron
rm -rf ~/.gemini/antigravity/plugin_data/geminiron
```

Windows PowerShell:

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\config\plugins\geminiron" -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\antigravity\plugin_data\geminiron" -ErrorAction SilentlyContinue
```

Removing `plugin_data` clears all GeminIron settings, logs, and job history.

## Benchmarks

GeminIron's promise is leverage: the same work for far fewer expensive planning tokens. The numbers
below will be filled in by a reproducible A/B benchmark; they are not estimates.

**Token leverage per task**

| Scenario | Antigravity tokens | Local executor tokens | Leverage (Antigravity ÷ executor) | Status |
| --- | --- | --- | --- | --- |
| One-line fix | *TBD* | *TBD* | *TBD* | Awaiting benchmark |
| Single-module feature | *TBD* | *TBD* | *TBD* | Awaiting benchmark |
| Multi-module refactor | *TBD* | *TBD* | *TBD* | Awaiting benchmark |
| Read-only exploration | *TBD* | *TBD* | *TBD* | Awaiting benchmark |

**Same task, with and without GeminIron**

| Task | Mode | Cost | Wall time | Quality | Status |
| --- | --- | --- | --- | --- | --- |
| Single-module feature | Antigravity does the edits | *TBD* | *TBD* | *TBD* | Awaiting benchmark |
| Single-module feature | GeminIron + `dsh` | *TBD* | *TBD* | *TBD* | Awaiting benchmark |
| Multi-module refactor | Antigravity does the edits | *TBD* | *TBD* | *TBD* | Awaiting benchmark |
| Multi-module refactor | GeminIron + `dsh` | *TBD* | *TBD* | *TBD* | Awaiting benchmark |

Quality is scored on the same acceptance checks per task (tests pass, review approved, no
out-of-scope changes), so the comparison does not reward speed at the expense of correctness.

## Going deeper

Architecture, environment variables, executor configuration, the hook guard, telemetry contracts,
and the build/release pipeline live in [DEVELOPMENT.md](DEVELOPMENT.md). Release history is in
[CHANGELOG.md](CHANGELOG.md).

GeminIron is released under the [MIT License](LICENSE). Bundled third-party license texts ship in
`THIRD_PARTY_LICENSES.txt`.
