# Changelog

All notable changes to Brawn are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/stn3-lab/brawn/compare/v0.2.0-beta...HEAD
[0.2.0-beta]: https://github.com/stn3-lab/brawn/releases/tag/v0.2.0-beta
