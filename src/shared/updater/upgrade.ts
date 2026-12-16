// Crash-safe self-upgrade (staging, Windows overlay, rollback) and Marketplace migration.

import * as fs from "node:fs";
import * as path from "node:path";

import { PLUGIN_ROOT } from "../constants";
import { rmWithRetry, safeRealpath } from "../utils";
import { extractTarGzToDir, extractZipToDir, parseSha256Sums, verifySha256 } from "./archive";
import {
  assertAllowedUrl,
  checkForUpdate,
  detectInstallSource,
  fetchWithAllowlist,
  readUpdateCache,
  resolveHomeDir,
} from "./github";
import { normalizeVersion } from "./semver";
import {
  ALLOWED_DOWNLOAD_HOSTS,
  DEFAULT_MARKETPLACE_CATALOG,
  MAX_ARCHIVE_BYTES,
  asNonEmptyString,
  isRecord,
  type MarketplaceMigrationOptions,
  type MarketplaceMigrationResult,
  type SelfUpgradeOptions,
  type SelfUpgradeResult,
  type UpdateCheckCache,
} from "./types";

function isSameOrParentPath(candidateParent: string, child: string): boolean {
  const normParent = safeRealpath(path.resolve(candidateParent)).replace(/\\/g, "/").replace(/\/+$/, "");
  const normChild = safeRealpath(path.resolve(child)).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32" || process.platform === "darwin") {
    const p = normParent.toLowerCase();
    const c = normChild.toLowerCase();
    return c === p || c.startsWith(`${p}/`);
  }
  return normChild === normParent || normChild.startsWith(`${normParent}/`);
}

function assertSafePluginTarget(pluginRoot: string, stateDir: string): string {
  const resolved = path.resolve(pluginRoot);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    throw new Error("Refusing to modify filesystem root");
  }
  if (isSameOrParentPath(resolved, stateDir)) {
    throw new Error("Refusing to modify a directory containing plugin_data");
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Self-upgrade & Marketplace migration
// ---------------------------------------------------------------------------

const LEGACY_UPGRADE_DIR_RE = /^\.brawn-(?:upgrade|backup)-.+$/;
const RETRYABLE_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const RENAME_FALLBACK_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EXDEV"]);
const OVERLAY_WRITE_MAX_ATTEMPTS = 5;
const OVERLAY_RETRY_DELAYS_MS = [50, 75, 100, 125, 150];

function getErrorCode(error: unknown): string | null {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function bestEffortRm(targetPath: string): void {
  try {
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  } catch {
    // Ignore cleanup errors (e.g. locked dirs on Windows).
  }
}

function bestEffortRmdirIfEmpty(dirPath: string): void {
  try {
    if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {
    // Ignore non-empty or concurrent directory cleanup failures.
  }
}

function copyDirRecursive(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    } else if (entry.isSymbolicLink()) {
      try {
        fs.symlinkSync(fs.readlinkSync(srcPath), destPath);
      } catch {
        // Best-effort symlink copy.
      }
    }
  }
}

function collectRelativeFiles(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        results.push(rel);
      }
    }
  };
  walk(rootDir, "");
  return results;
}

function orderFilesForCrashSafeOverlay(files: string[]): string[] {
  const nonManifest: string[] = [];
  const manifests: string[] = [];
  for (const rel of files) {
    if (rel.toLowerCase() === "plugin.json") {
      manifests.push(rel);
    } else {
      nonManifest.push(rel);
    }
  }
  nonManifest.sort((a, b) => a.localeCompare(b));
  manifests.sort((a, b) => a.localeCompare(b));
  return [...nonManifest, ...manifests];
}

function pruneEmptySubdirs(rootDir: string): void {
  const walk = (dir: string, isRoot: boolean): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    let hasRemaining = false;
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const childRemoved = walk(full, false);
        if (!childRemoved) hasRemaining = true;
      } else {
        hasRemaining = true;
      }
    }
    if (!isRoot && !hasRemaining) {
      try {
        fs.rmdirSync(dir);
        return true;
      } catch {
        return false;
      }
    }
    return !hasRemaining;
  };
  walk(rootDir, true);
}

async function writeFileWithRetry(
  destPath: string,
  content: Buffer,
  writeFileSyncFn: (filePath: string, data: Buffer) => void,
  sleepFn: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 0; attempt < OVERLAY_WRITE_MAX_ATTEMPTS; attempt += 1) {
    try {
      writeFileSyncFn(destPath, content);
      return;
    } catch (error) {
      const code = getErrorCode(error);
      const isLast = attempt >= OVERLAY_WRITE_MAX_ATTEMPTS - 1;
      if (!code || !RETRYABLE_FS_CODES.has(code) || isLast) {
        throw error;
      }
      const delayMs =
        OVERLAY_RETRY_DELAYS_MS[attempt] ??
        OVERLAY_RETRY_DELAYS_MS[OVERLAY_RETRY_DELAYS_MS.length - 1];
      await sleepFn(delayMs);
    }
  }
}

async function overlayStagedRelease(params: {
  stagedDir: string;
  safeRoot: string;
  backupDir: string;
  hadExisting: boolean;
  platform: NodeJS.Platform;
  writeFileSyncFn: (filePath: string, data: Buffer) => void;
  sleepFn: (ms: number) => Promise<void>;
}): Promise<void> {
  const {
    stagedDir,
    safeRoot,
    backupDir,
    hadExisting,
    platform,
    writeFileSyncFn,
    sleepFn,
  } = params;

  const existingFiles = hadExisting ? collectRelativeFiles(safeRoot) : [];
  if (hadExisting) {
    copyDirRecursive(safeRoot, backupDir);
  }

  const orderedStaged = orderFilesForCrashSafeOverlay(collectRelativeFiles(stagedDir));
  const normalizeKey = (rel: string): string =>
    platform === "win32" ? rel.toLowerCase() : rel;
  const existingSet = new Set(existingFiles.map(normalizeKey));
  const stagedSet = new Set(orderedStaged.map(normalizeKey));
  const writtenFiles: string[] = [];

  try {
    fs.mkdirSync(safeRoot, { recursive: true });
    for (const rel of orderedStaged) {
      const srcPath = path.join(stagedDir, rel);
      const destPath = path.join(safeRoot, rel);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      try {
        if (fs.existsSync(destPath) && fs.lstatSync(destPath).isDirectory()) {
          fs.rmSync(destPath, { recursive: true, force: true });
        }
      } catch {
        // Proceed to write attempt; retry loop will report if blocked.
      }
      const content = fs.readFileSync(srcPath);
      await writeFileWithRetry(destPath, content, writeFileSyncFn, sleepFn);
      if (platform !== "win32") {
        try {
          fs.chmodSync(destPath, fs.statSync(srcPath).mode);
        } catch {
          // Best-effort mode preservation.
        }
      }
      writtenFiles.push(rel);
    }
  } catch (overlayError) {
    // Roll back: remove newly added files not in the backup, then restore backup
    // files in crash-safe order (plugin.json last).
    for (const rel of writtenFiles) {
      if (!existingSet.has(normalizeKey(rel))) {
        bestEffortRm(path.join(safeRoot, rel));
      }
    }
    if (hadExisting && fs.existsSync(backupDir)) {
      const orderedBackup = orderFilesForCrashSafeOverlay(collectRelativeFiles(backupDir));
      for (const rel of orderedBackup) {
        const srcPath = path.join(backupDir, rel);
        const destPath = path.join(safeRoot, rel);
        try {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          const content = fs.readFileSync(srcPath);
          await writeFileWithRetry(destPath, content, writeFileSyncFn, sleepFn);
        } catch {
          // Best-effort per-file rollback so remaining files still restore.
        }
      }
    }
    pruneEmptySubdirs(safeRoot);
    throw overlayError;
  }

  // Best-effort prune obsolete files from the previous release.
  for (const oldRel of existingFiles) {
    if (!stagedSet.has(normalizeKey(oldRel))) {
      try {
        fs.rmSync(path.join(safeRoot, oldRel), { force: true });
      } catch {
        // Ignore EBUSY/EPERM on locked files/directories.
      }
    }
  }
  pruneEmptySubdirs(safeRoot);
}

/**
 * Best-effort self-heal cleanup of legacy `.brawn-upgrade-*` / `.brawn-backup-*`
 * sibling directories left inside `path.dirname(pluginRoot)` by older releases
 * (e.g. `v0.2.0-beta`). Never removes `pluginRoot` itself or unrelated plugins.
 */
export function cleanupLegacyUpgradeDirs(
  pluginRoot: string = PLUGIN_ROOT,
): string[] {
  const removed: string[] = [];
  try {
    const resolvedRoot = path.resolve(pluginRoot);
    const parentDir = path.dirname(resolvedRoot);
    if (!parentDir || parentDir === resolvedRoot || !fs.existsSync(parentDir)) {
      return removed;
    }
    const selfName = path.basename(resolvedRoot);
    const entries = fs.readdirSync(parentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!LEGACY_UPGRADE_DIR_RE.test(entry.name)) continue;
      if (entry.name === selfName) continue;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const target = path.join(parentDir, entry.name);
      try {
        fs.rmSync(target, { recursive: true, force: true });
        if (!fs.existsSync(target)) {
          removed.push(entry.name);
        }
      } catch {
        // Ignore locked directories (EBUSY/EPERM/EACCES); best-effort self-heal.
      }
    }
  } catch {
    // Best-effort cleanup must never throw.
  }
  return removed;
}

/**
 * Download, SHA-256 verify, extract, validate, and safely apply a manual
 * GitHub installation of Brawn. Stages and backs up strictly inside
 * `options.stateDir` (never inside `path.dirname(pluginRoot)`) and never
 * touches `plugin_data/brawn` user data.
 */
export async function performSelfUpgrade(
  options: SelfUpgradeOptions,
): Promise<SelfUpgradeResult> {
  const pluginRoot = path.resolve(options.pluginRoot ?? PLUGIN_ROOT);
  const installSource = detectInstallSource(pluginRoot, options);
  if (installSource !== "github") {
    return {
      ok: false,
      error: `Self-upgrade is only supported for manual GitHub installs (detected: ${installSource}).`,
    };
  }

  let safeRoot: string;
  try {
    safeRoot = assertSafePluginTarget(pluginRoot, options.stateDir);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  // Self-heal any broken legacy `.brawn-upgrade-*` / `.brawn-backup-*` sibling
  // directories in `plugins/` left by older releases.
  cleanupLegacyUpgradeDirs(safeRoot);

  let cache = readUpdateCache(options.stateDir);
  const platform = options.platform ?? process.platform;
  const archiveUrlFor = (entry: UpdateCheckCache): string | null =>
    platform === "win32" ? entry.assets.zip_url : entry.assets.tar_gz_url;

  if (!archiveUrlFor(cache) || !cache.assets.sha256sums_url) {
    await checkForUpdate({ ...options, force: true });
    cache = readUpdateCache(options.stateDir);
  }

  const archiveUrl = archiveUrlFor(cache);
  const sha256Url = cache.assets.sha256sums_url;
  if (!archiveUrl || !sha256Url) {
    return {
      ok: false,
      error: "No verifiable release archive or SHA256SUMS.txt found for this platform.",
    };
  }

  let parsedArchiveUrl: URL;
  try {
    assertAllowedUrl(sha256Url, ALLOWED_DOWNLOAD_HOSTS);
    parsedArchiveUrl = assertAllowedUrl(archiveUrl, ALLOWED_DOWNLOAD_HOSTS);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let shaText: string;
  let archiveBuffer: Buffer;
  try {
    const shaRes = await fetchWithAllowlist(sha256Url, {
      allowedHosts: ALLOWED_DOWNLOAD_HOSTS,
      fetchImpl: options.fetchImpl,
      timeoutMs: 15_000,
    });
    if (!shaRes.ok) {
      return { ok: false, error: `Failed to download SHA256SUMS.txt (HTTP ${shaRes.status}).` };
    }
    shaText = await shaRes.text();

    const archiveRes = await fetchWithAllowlist(archiveUrl, {
      allowedHosts: ALLOWED_DOWNLOAD_HOSTS,
      fetchImpl: options.fetchImpl,
      timeoutMs: 60_000,
    });
    if (!archiveRes.ok) {
      return { ok: false, error: `Failed to download release archive (HTTP ${archiveRes.status}).` };
    }
    archiveBuffer = Buffer.from(await archiveRes.arrayBuffer());
    if (archiveBuffer.length === 0 || archiveBuffer.length > MAX_ARCHIVE_BYTES) {
      return { ok: false, error: "Downloaded release archive has an invalid size." };
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const expectedFilename = path.basename(parsedArchiveUrl.pathname);
  const sums = parseSha256Sums(shaText);
  const expectedDigest = sums.get(expectedFilename);
  if (!expectedDigest) {
    return {
      ok: false,
      error: `SHA256SUMS.txt does not list ${expectedFilename}.`,
    };
  }
  if (!verifySha256(archiveBuffer, expectedDigest)) {
    return {
      ok: false,
      error: `SHA-256 verification failed for ${expectedFilename}.`,
    };
  }

  // Stage and back up strictly under `options.stateDir` (NEVER inside
  // `path.dirname(safeRoot)` where Antigravity watches every directory).
  const parentDir = path.dirname(safeRoot);
  fs.mkdirSync(parentDir, { recursive: true });
  const stagingRoot = path.join(options.stateDir, ".upgrade-staging");
  const backupRoot = path.join(options.stateDir, ".upgrade-backup");
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tempDir = path.join(stagingRoot, stamp);
  const backupDir = path.join(backupRoot, stamp);

  const renameSyncFn = options.fsOps?.renameSync ?? ((a, b) => fs.renameSync(a, b));
  const writeFileSyncFn =
    options.fsOps?.writeFileSync ?? ((p, data) => fs.writeFileSync(p, data));
  const sleepFn = options.fsOps?.sleep ?? defaultSleep;

  try {
    fs.mkdirSync(tempDir, { recursive: true });
    fs.mkdirSync(backupRoot, { recursive: true });
    if (platform === "win32" || expectedFilename.toLowerCase().endsWith(".zip")) {
      extractZipToDir(archiveBuffer, tempDir);
    } else {
      extractTarGzToDir(archiveBuffer, tempDir);
    }

    const pluginJsonPath = path.join(tempDir, "plugin.json");
    if (!fs.existsSync(pluginJsonPath)) {
      throw new Error("Extracted archive is missing plugin.json.");
    }
    const manifest = JSON.parse(fs.readFileSync(pluginJsonPath, "utf8"));
    if (
      !isRecord(manifest) ||
      manifest.name !== "brawn" ||
      !asNonEmptyString(manifest.version)
    ) {
      throw new Error("Extracted plugin.json is invalid.");
    }
    const installedVersion = normalizeVersion(String(manifest.version)) ?? String(manifest.version);

    const hadExisting = fs.existsSync(safeRoot);
    let needsOverlay = platform === "win32";

    if (!needsOverlay) {
      // On POSIX, attempt an atomic rename swap using staging/backup under stateDir,
      // automatically falling back to crash-safe in-place overlay on EXDEV/EPERM/EBUSY/EACCES.
      let movedExistingToBackup = false;
      try {
        if (hadExisting) {
          renameSyncFn(safeRoot, backupDir);
          movedExistingToBackup = true;
        }
        renameSyncFn(tempDir, safeRoot);
      } catch (swapError) {
        const code = getErrorCode(swapError);
        const canFallback = code !== null && RENAME_FALLBACK_FS_CODES.has(code);
        if (movedExistingToBackup && fs.existsSync(backupDir) && !fs.existsSync(safeRoot)) {
          try {
            renameSyncFn(backupDir, safeRoot);
            movedExistingToBackup = false;
          } catch {
            // Best-effort copy rollback if moving backup back also fails.
            try {
              copyDirRecursive(backupDir, safeRoot);
            } catch {
              // Ignore secondary rollback failure; original error will be thrown.
            }
            throw swapError;
          }
        }
        if (canFallback && !movedExistingToBackup) {
          needsOverlay = true;
        } else {
          throw swapError;
        }
      }
    }

    if (needsOverlay) {
      await overlayStagedRelease({
        stagedDir: tempDir,
        safeRoot,
        backupDir,
        hadExisting,
        platform,
        writeFileSyncFn,
        sleepFn,
      });
    }

    return {
      ok: true,
      version: installedVersion,
      requires_reload: true,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    bestEffortRm(tempDir);
    bestEffortRm(backupDir);
    bestEffortRmdirIfEmpty(stagingRoot);
    bestEffortRmdirIfEmpty(backupRoot);
  }
}

/**
 * Safely prepare a manual GitHub installation for Antigravity Marketplace
 * installation by removing ONLY the manual plugin directory (never touching
 * `plugin_data/brawn`) and returning the Marketplace deep link + CLI command.
 */
export function prepareMarketplaceMigration(
  options: MarketplaceMigrationOptions,
): MarketplaceMigrationResult {
  const pluginRoot = path.resolve(options.pluginRoot ?? PLUGIN_ROOT);
  const installSource = detectInstallSource(pluginRoot, options);
  if (installSource !== "github") {
    return {
      ok: false,
      error: `Marketplace migration is only needed for manual GitHub installs (detected: ${installSource}).`,
    };
  }

  let safeRoot: string;
  try {
    safeRoot = assertSafePluginTarget(pluginRoot, options.stateDir);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const homeDir = resolveHomeDir(options);
  if (safeRealpath(safeRoot) === safeRealpath(path.resolve(homeDir))) {
    return { ok: false, error: "Refusing to remove home directory." };
  }

  if (fs.existsSync(safeRoot)) {
    const manifestPath = path.join(safeRoot, "plugin.json");
    if (!fs.existsSync(manifestPath)) {
      return {
        ok: false,
        error: "Target directory does not contain plugin.json; refusing to remove.",
      };
    }
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (!isRecord(manifest) || manifest.name !== "brawn") {
        return {
          ok: false,
          error: "Target directory is not a Brawn plugin installation; refusing to remove.",
        };
      }
    } catch {
      return {
        ok: false,
        error: "Could not validate plugin.json before migration; refusing to remove.",
      };
    }
    try {
      rmWithRetry(safeRoot);
    } catch (error) {
      return {
        ok: false,
        error: `Could not remove manual plugin directory before migration: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  const rawMarketplace = asNonEmptyString(options.marketplaceId);
  // Extract catalog slug if an ID like "antigravity-plugins-partners/plugin/brawn" was passed.
  const catalog =
    rawMarketplace && /^[A-Za-z0-9._-]+(?:\/.*)?$/.test(rawMarketplace)
      ? rawMarketplace.split("/")[0]
      : DEFAULT_MARKETPLACE_CATALOG;

  return {
    ok: true,
    deep_link: `antigravity://plugin/brawn?marketplace=${encodeURIComponent(catalog)}`,
    cli_command: `agy plugin install brawn@${catalog}`,
  };
}

