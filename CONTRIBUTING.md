# Contributing to Brawn

Thank you for your interest in contributing to Brawn. For architectural details, module layout, environment variables, and release packaging internals, read [DEVELOPMENT.md](DEVELOPMENT.md).

## Prerequisites

- **Node.js:** `^20.19.0 || >=22.12.0` (`22.5+` recommended for native `node:sqlite`)
- **Git:** recent version with `git worktree` support
- **OS:** macOS, Linux (including WSL), or Windows

## Local Setup

```bash
git clone https://github.com/stn3-lab/brawn.git
cd brawn
npm ci && npm --prefix ui ci && npm run build:all
```

To iterate on the Cockpit UI without a live host:

```bash
npm run dev:ui
```

To install your local build into `~/.gemini/config/plugins/brawn` for live testing:

```bash
npm run publish:local
```

## Runtime & Packaging Policy

Brawn ships as self-contained single-file bundles (`dist/daemon.mjs`, `dist/server.mjs`, `dist/hook-guard.mjs`, and `dist/ui/side-panel.html`) with **zero runtime `node_modules`**, **no native addons**, and **no external archive binaries**.

- Keep production code pure TypeScript/JavaScript using Node.js built-ins or esbuild-bundled pure-JS packages.
- Do not introduce runtime `node_modules` lookups or OS-specific external binary requirements where a pure-JS or Node built-in solution exists.
- Keep `shared/contracts/` pure type declarations with zero runtime imports (`node:*`, `src/`, `ui/`, or DOM).
- Place unit tests next to the module they cover (`src/**/*.test.ts`, `ui/src/**/*.test.ts`); keep cross-subsystem suites under `tests/e2e/`.

## Mandatory PR Verification Gate

Before opening or updating a pull request, run the full verification gate locally:

```bash
npm run typecheck && npm run check:dead-code && npm run test:unit && npm run test:packaging
```

If you changed backend or UI runtime code, run `npm run build:all` before `npm run test:unit && npm run test:packaging` so the compiled bundles tested by E2E and packaging suites are up to date.

## Commit & Pull Request Style

- Use concise [Conventional Commits](https://www.conventionalcommits.org/) (for example `feat(daemon): ...`, `fix(ui): ...`, `refactor(jobs): ...`, `docs: ...`, `test: ...`).
- Keep pull requests focused on one logical change. Avoid unrelated refactors or formatting churn.
- Fill out `.github/PULL_REQUEST_TEMPLATE.md` and link any related issue.
- Update `CHANGELOG.md` under `## [Unreleased]` for user-visible changes.

## Code of Conduct

All contributors and participants are expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
