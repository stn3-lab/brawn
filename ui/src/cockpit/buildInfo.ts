/**
 * Panel build metadata and formatting helpers.
 *
 * The UI bundle receives `__BRAWN_UI_BUILD_INFO__` at build time. The
 * backend reports its own identity on the cockpit wire; comparing the two build
 * ids lets the Settings footer warn about a stale side panel without any extra
 * RPC.
 */

import type { CockpitBuildInfo } from "./contract/types";

declare const __BRAWN_UI_BUILD_INFO__: unknown;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeBuildInfo(value: unknown): CockpitBuildInfo | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const version = text(raw.version);
  const gitSha = text(raw.git_sha ?? raw.gitSha);
  const builtAt = text(raw.built_at ?? raw.builtAt);
  const buildId = text(raw.build_id ?? raw.buildId);
  if (!version && !gitSha && !builtAt && !buildId) return null;
  return { version, gitSha, builtAt, buildId };
}

/** Read the compile-time UI metadata; tests may pass an explicit override. */
export function getUiBuildInfo(override?: unknown): CockpitBuildInfo | null {
  if (override !== undefined) return normalizeBuildInfo(override);
  if (typeof __BRAWN_UI_BUILD_INFO__ !== "undefined") {
    return normalizeBuildInfo(__BRAWN_UI_BUILD_INFO__);
  }
  return null;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Format an ISO timestamp in the local timezone as `YYYY-MM-DD HH:mm`. */
export function formatBuildTimestamp(iso: string): string {
  if (typeof iso !== "string" || !iso.trim()) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Render the compact footer line, omitting missing parts. */
export function formatBuildLine(info: CockpitBuildInfo | null): string {
  if (!info) return "";
  const parts = [info.version ? `Brawn v${info.version}` : "Brawn"];
  if (info.gitSha) parts.push(info.gitSha);
  const timestamp = formatBuildTimestamp(info.builtAt);
  if (timestamp) parts.push(timestamp);
  return parts.join(" · ");
}

/**
 * True only when both sides carry a non-empty build id and they differ.
 * Empty ids (dev fixtures, unbundled runs) must never raise a false alarm.
 */
export function isBuildMismatch(
  backend: CockpitBuildInfo | null,
  ui: CockpitBuildInfo | null,
): boolean {
  const backendId = backend?.buildId?.trim() ?? "";
  const uiId = ui?.buildId?.trim() ?? "";
  if (!backendId || !uiId || backendId === uiId) return false;
  // Separate builds from the same commit legitimately carry different build
  // timestamps. Comparing the commit avoids a false "backend updated" warning
  // while still catching a genuinely stale bundle.
  const backendVersion = backend?.version?.trim() ?? "";
  const uiVersion = ui?.version?.trim() ?? "";
  if (backendVersion && uiVersion && backendVersion !== uiVersion) return true;
  const backendSha = backend?.gitSha?.trim() ?? "";
  const uiSha = ui?.gitSha?.trim() ?? "";
  if (backendSha && uiSha && backendSha !== "dev" && uiSha !== "dev") {
    return backendSha !== uiSha;
  }
  return true;
}
