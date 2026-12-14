/**
 * Backend build metadata.
 *
 * Bundled entrypoints receive `__BRAWN_BUILD_INFO__` from esbuild at build
 * time. Unit tests and an unbundled dev run get a safe fallback that still
 * reports the plugin version (with no build id, so the panel never raises a
 * false staleness warning).
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CockpitBuildInfoWire } from "../../shared/contracts/cockpit";

declare const __BRAWN_BUILD_INFO__: CockpitBuildInfoWire | undefined;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeBuildInfo(value: unknown): CockpitBuildInfoWire | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const version = text(raw.version);
  const gitSha = text(raw.git_sha);
  const builtAt = text(raw.built_at);
  const buildId = text(raw.build_id);
  if (!version && !gitSha && !builtAt && !buildId) return null;
  return { version, git_sha: gitSha, built_at: builtAt, build_id: buildId };
}

function readManifestVersion(file: string): string {
  try {
    if (!existsSync(file)) return "";
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
    return text(manifest.version);
  } catch {
    return "";
  }
}

function fallbackVersion(): string {
  const candidates = [
    path.resolve(process.cwd(), "plugin.json"),
    fileURLToPath(new URL("../../plugin.json", import.meta.url)),
  ];
  for (const candidate of candidates) {
    const version = readManifestVersion(candidate);
    if (version) return version;
  }
  return "0.0.0";
}

export function getBackendBuildInfo(): CockpitBuildInfoWire {
  if (typeof __BRAWN_BUILD_INFO__ !== "undefined") {
    const embedded = normalizeBuildInfo(__BRAWN_BUILD_INFO__);
    if (embedded) return embedded;
  }
  return {
    version: fallbackVersion(),
    git_sha: "dev",
    built_at: "",
    build_id: "",
  };
}
