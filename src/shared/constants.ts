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
  isPidAlive,
  safeRealpath,
} from "./utils";

export const PACKAGE_ID = "com.stn3.brawn";
export const SERVER_NAME = "brawn";
export const SERVER_VERSION = "0.2.9-beta";

const MIGRATION_MARKER_FILE = ".migrated-from-agy";
const MIGRATION_LOCK_FILE = ".migration.lock";
const MIGRATION_LOCK_TIMEOUT_MS = 2_000;
const MIGRATION_CORRUPT_LOCK_GRACE_MS = 500;
const MIGRATION_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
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
  options: {
    homeDir?: string;
    legacyDir?: string;
    isPidAlive?: (pid: number) => boolean;
    lockTimeoutMs?: number;
  } = {},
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
  const outcome = migrateLegacyStateDirInternal(
    targetDir,
    legacyDir,
    homeDir,
    options.legacyDir !== undefined,
    options.isPidAlive ?? isPidAlive,
    options.lockTimeoutMs ?? MIGRATION_LOCK_TIMEOUT_MS,
  );
  if (outcome.memoize) {
    MIGRATION_CHECKED.add(memoKey);
  }
  return { migrated: outcome.migrated, copied: outcome.copied };
}

function readMigrationLockPid(lockPath: string): number | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const pidNum = Number((parsed as Record<string, unknown>).pid);
    return Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null;
  } catch {
    return null;
  }
}

function isFileOlderThanMs(filePath: string, graceMs: number): boolean {
  try {
    const stat = fs.statSync(filePath);
    return Date.now() - stat.mtimeMs > graceMs;
  } catch {
    return true;
  }
}

function canReclaimMigrationLock(
  lockPath: string,
  alive: (pid: number) => boolean,
): boolean {
  const owner = readMigrationLockPid(lockPath);
  if (owner !== null) {
    // Never treat a lock as stale while its recorded PID is alive, regardless
    // of how long the migration copy has been running.
    return !alive(owner);
  }
  return isFileOlderThanMs(lockPath, MIGRATION_CORRUPT_LOCK_GRACE_MS);
}

function tryReclaimMigrationLock(
  lockPath: string,
  alive: (pid: number) => boolean,
): "reclaimed" | "live_owner" | "retry" {
  const guardPath = `${lockPath}.reclaim`;
  let guardAcquired = false;
  try {
    fs.writeFileSync(guardPath, `${process.pid}\n`, {
      encoding: "utf8",
      mode: PRIVATE_FILE_MODE,
      flag: "wx",
    });
    applyPrivateFileMode(guardPath);
    guardAcquired = true;

    const currentOwner = readMigrationLockPid(lockPath);
    if (currentOwner !== null && alive(currentOwner)) {
      return "live_owner";
    }
    if (currentOwner === null && !isFileOlderThanMs(lockPath, MIGRATION_CORRUPT_LOCK_GRACE_MS)) {
      return "retry";
    }
    try {
      fs.unlinkSync(lockPath);
      return "reclaimed";
    } catch (unlinkErr) {
      return (unlinkErr as NodeJS.ErrnoException)?.code === "ENOENT" ? "reclaimed" : "retry";
    }
  } catch (guardErr) {
    if ((guardErr as NodeJS.ErrnoException)?.code !== "EEXIST") {
      return "retry";
    }
    try {
      const guardPidNum = Number(fs.readFileSync(guardPath, "utf8").trim());
      const guardPid =
        Number.isInteger(guardPidNum) && guardPidNum > 0 ? guardPidNum : null;
      if (
        (guardPid !== null && !alive(guardPid)) ||
        (guardPid === null && isFileOlderThanMs(guardPath, MIGRATION_CORRUPT_LOCK_GRACE_MS))
      ) {
        fs.unlinkSync(guardPath);
      }
    } catch {
      // Guard vanished; retry the outer loop.
    }
    return "retry";
  } finally {
    if (guardAcquired) {
      try {
        fs.unlinkSync(guardPath);
      } catch {
        // ignore
      }
    }
  }
}

function acquireMigrationLock(
  lockPath: string,
  markerPath: string,
  alive: (pid: number) => boolean = isPidAlive,
  timeoutMs = MIGRATION_LOCK_TIMEOUT_MS,
): "acquired" | "marker_ready" | "timed_out" {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const payload = `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`;

  for (;;) {
    if (fs.existsSync(markerPath)) {
      return "marker_ready";
    }
    try {
      fs.writeFileSync(lockPath, payload, {
        encoding: "utf8",
        mode: PRIVATE_FILE_MODE,
        flag: "wx",
      });
      applyPrivateFileMode(lockPath);
      if (readMigrationLockPid(lockPath) === process.pid) {
        return "acquired";
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        return "timed_out";
      }
      const owner = readMigrationLockPid(lockPath);
      if (owner === process.pid) {
        return "acquired";
      }
      if (canReclaimMigrationLock(lockPath, alive)) {
        const reclaimed = tryReclaimMigrationLock(lockPath, alive);
        if (reclaimed === "reclaimed") {
          continue;
        }
      }
      if (Date.now() >= deadline) {
        return fs.existsSync(markerPath) ? "marker_ready" : "timed_out";
      }
      Atomics.wait(MIGRATION_SLEEP_BUF, 0, 0, 25);
    }
  }
}

function releaseMigrationLock(lockPath: string, pid = process.pid): void {
  if (readMigrationLockPid(lockPath) !== pid) {
    return;
  }
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {
    // Best-effort lock cleanup.
  }
}

function migrateLegacyStateDirInternal(
  targetDir: string,
  legacyDir: string,
  homeDir: string,
  explicitLegacyDir: boolean,
  alive: (pid: number) => boolean,
  lockTimeoutMs: number,
): { migrated: boolean; copied: string[]; memoize: boolean } {
  if (!explicitLegacyDir && !pathsMatch(targetDir, canonicalDefaultStateDir(homeDir))) {
    return { migrated: false, copied: [], memoize: true };
  }
  if (pathsMatch(targetDir, legacyDir)) {
    return { migrated: false, copied: [], memoize: true };
  }

  const markerPath = path.join(targetDir, MIGRATION_MARKER_FILE);
  if (fs.existsSync(markerPath)) {
    return { migrated: false, copied: [], memoize: true };
  }

  try {
    if (!fs.statSync(legacyDir).isDirectory()) {
      return { migrated: false, copied: [], memoize: true };
    }
  } catch {
    return { migrated: false, copied: [], memoize: true };
  }

  if (!LEGACY_MIGRATION_TRIGGERS.some((item) => fs.existsSync(path.join(legacyDir, item)))) {
    return { migrated: false, copied: [], memoize: true };
  }

  const lockPath = path.join(targetDir, MIGRATION_LOCK_FILE);
  const hasPendingLegacyDb = (): boolean =>
    fs.existsSync(path.join(legacyDir, "brawn.db")) &&
    !fs.existsSync(path.join(targetDir, "brawn.db"));

  // Fast-path: user already configured ~/.brawn (no active lock, no unmigrated
  // legacy brawn.db awaiting recovery). Never touch or create lock files here.
  if (
    fs.existsSync(path.join(targetDir, "config.json")) &&
    !fs.existsSync(lockPath) &&
    !hasPendingLegacyDb()
  ) {
    return { migrated: false, copied: [], memoize: true };
  }

  try {
    fs.mkdirSync(targetDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    applyPrivateDirMode(targetDir);
  } catch {
    return { migrated: false, copied: [], memoize: false };
  }

  const lockStatus = acquireMigrationLock(lockPath, markerPath, alive, lockTimeoutMs);
  if (lockStatus !== "acquired") {
    return { migrated: false, copied: [], memoize: lockStatus === "marker_ready" };
  }

  try {
    if (fs.existsSync(markerPath)) {
      return { migrated: false, copied: [], memoize: true };
    }
    if (fs.existsSync(path.join(targetDir, "config.json")) && !hasPendingLegacyDb()) {
      return { migrated: false, copied: [], memoize: true };
    }

    const copied: string[] = [];
    // Copy SQLite database files and state directories BEFORE `config.json` and
    // `.migrated-from-agy` so a concurrent boot or crash-interrupted migration
    // can never leave a copied `config.json` with a skipped legacy `brawn.db`.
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
    for (const fileName of LEGACY_MIGRATION_FILES) {
      const srcFile = path.join(legacyDir, fileName);
      if (!fs.existsSync(srcFile)) continue;
      if (copyFileFailOpen(srcFile, path.join(targetDir, fileName))) {
        copied.push(fileName);
      }
    }

    if (copied.length === 0) {
      return { migrated: false, copied: [], memoize: true };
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

    return { migrated: true, copied, memoize: true };
  } finally {
    releaseMigrationLock(lockPath);
  }
}
