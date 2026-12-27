// Canonical Brawn identifiers, state paths, and environment resolution.
//
// These values define the on-disk layout and environment resolution the whole
// runtime shares.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveHostKind } from "../adapters";
import { expandHomePath, safeRealpath } from "./utils";

export const PACKAGE_ID = "com.stn3.brawn";
export const SERVER_NAME = "brawn";
export const SERVER_VERSION = "0.2.6-beta";

const LEGACY_AGY_STATE_MARKERS = ["config.json", "daemon.json", "brawn.db"] as const;

/**
 * Resolve the plugin root without assuming a fixed directory depth.
 *
 * `constants.ts` sits at `src/shared/constants.ts` in the source tree and is
 * inlined into the single-file `dist/*.mjs` bundles at the plugin root. Tests
 * import it directly from `src/`, while published bundles execute from `dist/`,
 * so a fixed `..` walk is wrong in at least one layout. Walk up until either
 * `plugin.json` (Antigravity) or `.codex-plugin/plugin.json` (Codex plugin
 * cache layout) is found and fall back to the bundled layout (`dist/` -> root)
 * when no manifest is reachable.
 */
export function resolvePluginRoot(startDir?: string): string {
  const moduleDir = startDir
    ? path.resolve(startDir)
    : path.dirname(fileURLToPath(import.meta.url));
  let current = moduleDir;
  for (;;) {
    if (
      fs.existsSync(path.join(current, "plugin.json")) ||
      fs.existsSync(path.join(current, ".codex-plugin", "plugin.json"))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  // Published bundles live in `<pluginRoot>/dist/`; source files are one level
  // down in `src/<area>/`, so `dist/` detection keeps the runtime correct even
  // when the manifest read is blocked by the filesystem sandbox.
  return path.basename(moduleDir) === "dist" ? path.resolve(moduleDir, "..") : path.resolve(moduleDir, "..", "..");
}

export const PLUGIN_ROOT = resolvePluginRoot();

/** Canonical legacy state root used by Antigravity and dual-host installs. */
export function canonicalDefaultStateDir(homeDir: string = os.homedir()): string {
  return path.resolve(homeDir, ".gemini", "antigravity", "plugin_data", "brawn");
}

/** Host-agnostic default state root (`~/.brawn`) for standalone/Codex installs. */
export function canonicalBrawnStateDir(homeDir: string = os.homedir()): string {
  return path.resolve(homeDir, ".brawn");
}

export const DEFAULT_STATE_DIR = canonicalDefaultStateDir();

/**
 * Resolve the persisted state directory, honouring explicit overrides first,
 * preserving the legacy Antigravity state root for AGY and dual-host users
 * with existing AGY state on disk, and defaulting to `~/.brawn` otherwise.
 */
export function resolveStateDir(
  env: Record<string, string | undefined> = process.env,
  options: { homeDir?: string } = {},
): string {
  for (const key of ["PLUGIN_DATA", "BRAWN_STATE_DIR"]) {
    const value = env[key];
    if (value && !value.includes("${")) {
      return safeRealpath(path.resolve(expandHomePath(value)));
    }
  }
  const homeDir = options.homeDir ?? os.homedir();
  const legacyDir = canonicalDefaultStateDir(homeDir);
  if (
    resolveHostKind(env) === "agy" ||
    LEGACY_AGY_STATE_MARKERS.some((marker) => fs.existsSync(path.join(legacyDir, marker)))
  ) {
    return legacyDir;
  }
  return canonicalBrawnStateDir(homeDir);
}
