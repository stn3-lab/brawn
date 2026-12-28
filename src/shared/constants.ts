// Canonical Brawn identifiers, state paths, and environment resolution.
//
// These values define the on-disk layout and environment resolution the whole
// runtime shares.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  applyPrivateDirMode,
  applyPrivateFileMode,
  expandHomePath,
  safeRealpath,
} from "./utils";

export const PACKAGE_ID = "com.stn3.brawn";
export const SERVER_NAME = "brawn";
export const SERVER_VERSION = "0.2.6-beta";

const MIGRATION_MARKER_FILE = ".migrated-from-agy";
const LEGACY_MIGRATION_TRIGGERS = ["config.json", "brawn.db", "jobs", "profiles"] as const;
const LEGACY_MIGRATION_FILES = ["config.json"] as const;
const LEGACY_MIGRATION_DB_FILES = [
  "brawn.db",
  "brawn.db-wal",
  "brawn.db-shm",
] as const;
const LEGACY_MIGRATION_DIRS = ["profiles", "jobs"] as const;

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

/** Unified canonical state root (`~/.brawn`) shared by all hosts. */
export function canonicalDefaultStateDir(homeDir: string = os.homedir()): string {
  return path.resolve(homeDir, ".brawn");
}

/** Legacy Antigravity state root used before `~/.brawn` unification. */
export function legacyAntigravityStateDir(homeDir: string = os.homedir()): string {
  return path.resolve(homeDir, ".gemini", "antigravity", "plugin_data", "brawn");
}

export const DEFAULT_STATE_DIR = canonicalDefaultStateDir();

// In-process memo of completed migration checks keyed by (targetDir, legacyDir)
// so repeated openStateDb / readUnifiedSettings calls pay zero fs syscalls.
const MIGRATION_CHECKED = new Set<string>();

function normalizePathForCompare(pathname: string): string {
  const normalized = path.normalize(path.resolve(pathname));
  return process.platform === "win32" || process.platform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
}

function pathsMatch(candidate: string, target: string): boolean {
  const candidateKeys = new Set([
    normalizePathForCompare(candidate),
    normalizePathForCompare(safeRealpath(candidate)),
  ]);
  return (
    candidateKeys.has(normalizePathForCompare(target)) ||
    candidateKeys.has(normalizePathForCompare(safeRealpath(target)))
  );
}

/** True when `candidate` resolves to the legacy Antigravity default state dir. */
export function isLegacyAntigravityStateDir(
  candidate: string,
  homeDir: string = os.homedir(),
): boolean {
  const expanded = path.resolve(expandHomePath(candidate, homeDir));
  return pathsMatch(expanded, legacyAntigravityStateDir(homeDir));
}

/**
 * Resolve the persisted state directory:
 * 1. Explicit `BRAWN_STATE_DIR` override (highest priority).
 * 2. Explicit `PLUGIN_DATA` override, except Antigravity's implicit default
 *    (`~/.gemini/antigravity/plugin_data/brawn`), which redirects to `~/.brawn`
 *    so all hosts share a single Daemon and state root.
 * 3. Unified canonical default `~/.brawn`.
 */
export function resolveStateDir(
  env: Record<string, string | undefined> = process.env,
  options: { homeDir?: string } = {},
): string {
  const homeDir = options.homeDir ?? os.homedir();
  const brawnStateDir = env.BRAWN_STATE_DIR?.trim();
  if (brawnStateDir && !brawnStateDir.includes("${")) {
    return safeRealpath(path.resolve(expandHomePath(brawnStateDir, homeDir)));
  }
  const pluginData = env.PLUGIN_DATA?.trim();
  if (pluginData && !pluginData.includes("${")) {
    const resolvedPluginData = safeRealpath(
      path.resolve(expandHomePath(pluginData, homeDir)),
    );
    if (isLegacyAntigravityStateDir(pluginData, homeDir)) {
      return canonicalDefaultStateDir(homeDir);
    }
    return resolvedPluginData;
  }
  return canonicalDefaultStateDir(homeDir);
}

function copyFileFailOpen(srcPath: string, dstPath: string): boolean {
  try {
    const stat = fs.lstatSync(srcPath);
    if (!stat.isFile()) return false;
    fs.copyFileSync(srcPath, dstPath, fs.constants.COPYFILE_EXCL);
    applyPrivateFileMode(dstPath);
    return true;
  } catch {
    return false;
  }
}

function copyDirFailOpen(srcDir: string, dstDir: string): boolean {
  let entries: fs.Dirent[];
  try {
    if (!fs.lstatSync(srcDir).isDirectory()) return false;
    fs.mkdirSync(dstDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    applyPrivateDirMode(dstDir);
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const entry of entries) {
    const srcEntry = path.join(srcDir, entry.name);
    const dstEntry = path.join(dstDir, entry.name);
    try {
      if (entry.isDirectory()) {
        copyDirFailOpen(srcEntry, dstEntry);
      } else if (entry.isFile()) {
        copyFileFailOpen(srcEntry, dstEntry);
      }
    } catch {
      // Fail-open per item if any file is transient or unreadable.
    }
  }
  return true;
}

/**
 * Losslessly copy persisted Brawn data (`config.json`, `brawn.db*`, `profiles/`,
 * `jobs/`) one time from the legacy Antigravity state dir into `~/.brawn`.
 * Never copies transient runtime artifacts (`daemon.json`, `daemon.lock`,
 * `worktrees/`) and leaves the legacy directory intact as a backup.
 */
export function migrateLegacyStateDirIfNeeded(
  targetStateDir: string,
  options: { homeDir?: string; legacyDir?: string } = {},
): { migrated: boolean; copied: string[] } {
  const homeDir = options.homeDir ?? os.homedir();
  const targetDir = path.resolve(expandHomePath(targetStateDir, homeDir));
  const legacyDir = options.legacyDir
    ? path.resolve(expandHomePath(options.legacyDir, homeDir))
    : legacyAntigravityStateDir(homeDir);
  const memoKey = `${normalizePathForCompare(targetDir)}\0${normalizePathForCompare(legacyDir)}\0${
    options.legacyDir !== undefined ? "explicit" : "default"
  }`;
  if (MIGRATION_CHECKED.has(memoKey)) {
    return { migrated: false, copied: [] };
  }
  MIGRATION_CHECKED.add(memoKey);
  return migrateLegacyStateDirInternal(targetDir, legacyDir, homeDir, options.legacyDir !== undefined);
}

function migrateLegacyStateDirInternal(
  targetDir: string,
  legacyDir: string,
  homeDir: string,
  explicitLegacyDir: boolean,
): { migrated: boolean; copied: string[] } {
  if (!explicitLegacyDir && !pathsMatch(targetDir, canonicalDefaultStateDir(homeDir))) {
    return { migrated: false, copied: [] };
  }
  if (pathsMatch(targetDir, legacyDir)) {
    return { migrated: false, copied: [] };
  }

  const markerPath = path.join(targetDir, MIGRATION_MARKER_FILE);
  if (fs.existsSync(markerPath)) {
    return { migrated: false, copied: [] };
  }
  // An existing config.json means the user already configured ~/.brawn; never
  // overwrite or touch it. Partial bootstrap artifacts like daemon.json or an
  // empty brawn.db must not block healing missing files.
  if (fs.existsSync(path.join(targetDir, "config.json"))) {
    return { migrated: false, copied: [] };
  }

  try {
    if (!fs.statSync(legacyDir).isDirectory()) {
      return { migrated: false, copied: [] };
    }
  } catch {
    return { migrated: false, copied: [] };
  }

  if (!LEGACY_MIGRATION_TRIGGERS.some((item) => fs.existsSync(path.join(legacyDir, item)))) {
    return { migrated: false, copied: [] };
  }

  try {
    fs.mkdirSync(targetDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    applyPrivateDirMode(targetDir);
  } catch {
    return { migrated: false, copied: [] };
  }

  const copied: string[] = [];
  for (const fileName of LEGACY_MIGRATION_FILES) {
    const srcFile = path.join(legacyDir, fileName);
    if (!fs.existsSync(srcFile)) continue;
    if (copyFileFailOpen(srcFile, path.join(targetDir, fileName))) {
      copied.push(fileName);
    }
  }
  // Never clobber a live brawn.db or copy WAL/SHM onto a different database.
  if (!fs.existsSync(path.join(targetDir, "brawn.db"))) {
    for (const fileName of LEGACY_MIGRATION_DB_FILES) {
      const srcFile = path.join(legacyDir, fileName);
      if (!fs.existsSync(srcFile)) continue;
      if (copyFileFailOpen(srcFile, path.join(targetDir, fileName))) {
        copied.push(fileName);
      }
    }
  }
  for (const dirName of LEGACY_MIGRATION_DIRS) {
    const srcSubdir = path.join(legacyDir, dirName);
    if (!fs.existsSync(srcSubdir)) continue;
    if (copyDirFailOpen(srcSubdir, path.join(targetDir, dirName))) {
      copied.push(dirName);
    }
  }

  if (copied.length === 0) {
    return { migrated: false, copied: [] };
  }

  try {
    const payload = JSON.stringify(
      {
        migrated_at: new Date().toISOString(),
        source: legacyDir,
        copied,
      },
      null,
      2,
    );
    fs.writeFileSync(markerPath, `${payload}\n`, {
      encoding: "utf8",
      mode: PRIVATE_FILE_MODE,
    });
    applyPrivateFileMode(markerPath);
  } catch {
    // Best-effort marker write; copied files still preserve user state.
  }

  return { migrated: true, copied };
}
