#!/usr/bin/env node
// Shared build-time metadata for the backend bundle and the UI single file.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const BUILD_INFO_FILENAME = ".build-info.json";
/**
 * Retained for API compatibility. Reuse is keyed by version + git SHA instead
 * of wall-clock age: sequential `build` / `build:ui` runs (or a UI-only rebuild
 * from the same commit) must keep one paired build id, or the panel would show
 * a false "backend updated" warning.
 */
export const BUILD_INFO_REUSE_WINDOW_MS = Number.POSITIVE_INFINITY;

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

export function readPluginVersion(rootDir) {
  try {
    const manifest = JSON.parse(readFileSync(path.join(rootDir, "plugin.json"), "utf8"));
    return nonEmptyString(manifest.version) || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function readGitSha(rootDir) {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return nonEmptyString(sha) || "dev";
  } catch {
    return "dev";
  }
}

export function computeBuildInfo({
  rootDir,
  env = process.env,
  now = new Date(),
  version = readPluginVersion(rootDir),
  gitSha = readGitSha(rootDir),
} = {}) {
  const builtAt = nonEmptyString(env.BRAWN_BUILT_AT) || now.toISOString();
  const builtAtMs = Date.parse(builtAt);
  const epochSeconds = Math.floor(
    (Number.isFinite(builtAtMs) ? builtAtMs : now.getTime()) / 1000,
  );
  const buildId = nonEmptyString(env.BRAWN_BUILD_ID) || `${version}+${gitSha}.${epochSeconds}`;
  return {
    version,
    git_sha: gitSha,
    built_at: builtAt,
    build_id: buildId,
  };
}

export function normalizeBuildInfo(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const version = nonEmptyString(value.version);
  const gitSha = nonEmptyString(value.git_sha);
  const builtAt = nonEmptyString(value.built_at);
  const buildId = nonEmptyString(value.build_id);
  if (!version && !gitSha && !builtAt && !buildId) return null;
  return {
    version: version || "0.0.0",
    git_sha: gitSha || "dev",
    built_at: builtAt,
    build_id: buildId,
  };
}

export function buildInfoPath(distDir) {
  return path.join(distDir, BUILD_INFO_FILENAME);
}

export function readBuildInfoHandoff(distDir) {
  const file = buildInfoPath(distDir);
  if (!existsSync(file)) return null;
  try {
    return normalizeBuildInfo(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

export function buildInfoHandoffMtimeMs(distDir) {
  try {
    return statSync(buildInfoPath(distDir)).mtimeMs;
  } catch {
    return null;
  }
}

export function writeBuildInfoHandoff(distDir, buildInfo) {
  mkdirSync(distDir, { recursive: true });
  writeFileSync(buildInfoPath(distDir), `${JSON.stringify(buildInfo, null, 2)}\n`, "utf8");
}

export function canReuseBuildInfo(
  handoff,
  { version, gitSha, env = process.env, now = new Date(), handoffMtimeMs } = {},
) {
  const info = normalizeBuildInfo(handoff);
  if (!info) return false;
  if (info.version !== version || info.git_sha !== gitSha) return false;
  // The handoff must still exist (mtime is our existence proof), but it never
  // expires: same version + same commit means the paired build identity is
  // still valid.
  if (!Number.isFinite(handoffMtimeMs)) return false;
  const override = nonEmptyString(env.BRAWN_BUILD_ID);
  if (override && override !== info.build_id) return false;
  return Boolean(info.build_id);
}

export function resolveUiBuildInfo({
  rootDir,
  distDir = path.join(rootDir, "dist"),
  env = process.env,
  now = new Date(),
}) {
  const version = readPluginVersion(rootDir);
  const gitSha = readGitSha(rootDir);
  const handoff = readBuildInfoHandoff(distDir);
  const handoffMtimeMs = buildInfoHandoffMtimeMs(distDir);
  if (canReuseBuildInfo(handoff, { version, gitSha, env, now, handoffMtimeMs })) return handoff;
  return computeBuildInfo({ rootDir, env, now, version, gitSha });
}
