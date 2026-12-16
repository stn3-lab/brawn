# Security Policy

## Supported Versions

Security fixes are applied to the latest minor release line:

| Version | Supported |
| --- | --- |
| `0.2.x` | Yes |
| `< 0.2.0` | No |

## Local-Only Security Model

Brawn is designed to operate strictly on the developer's local machine:

- **Loopback-only Daemon:** The HTTP and WebSocket API binds exclusively to `127.0.0.1` on an ephemeral local port. Requests require a per-process random bearer token (injected by the Sidecar host or exchanged once for an `HttpOnly`, `SameSite=Strict` `brawn_session` cookie in standalone browser mode).
- **Zero telemetry:** Brawn makes no analytics, tracking, or phone-home network requests. Release update checks (when explicitly invoked) contact only the public GitHub Releases API for `stn3-lab/brawn`.
- **Zero API-key custody:** Brawn delegates execution to your locally installed CLIs (`dsh`, `claude`, `codex`, `agy`) and never collects, persists, or transmits API keys or OAuth tokens.
- **Isolated Git worktrees:** Parallel tasks can run in isolated Git worktrees under `~/.gemini/antigravity/plugin_data/brawn/worktrees/` so unreviewed edits do not mutate your primary working tree until explicitly merged.
- **Safe publish & upgrade boundaries:** `scripts/publish.mjs` and the self-updater refuse to clean non-empty directories that do not belong to Brawn and verify SHA-256 checksums before applying release archives.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues or discussions.

Report vulnerabilities privately through GitHub Security Advisories:

https://github.com/stn3-lab/brawn/security/advisories/new

Include as much detail as possible to help reproduce and assess the issue:

- Affected Brawn version, operating system, and Node.js version
- Component involved (Daemon HTTP/WS auth, MCP bridge, Hook Guard, Updater/Packaging, or Cockpit UI)
- Clear reproduction steps or a minimal proof of concept
- Potential impact and any suggested remediation

We will acknowledge receipt and work with you to investigate, patch, and coordinate disclosure once a fix is ready.
