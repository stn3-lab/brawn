// Zero-friction environment pre-warming for isolated Git worktrees.
//
// Fresh worktrees start without gitignored `.env*` files or installed
// dependency directories (`node_modules`, `.venv`, ...), causing low-cost
// subagents (`dsh`) to stall reinstalling packages or failing on missing local
// secrets. This helper safely copies gitignored env files and clones/links
// gitignored dependency directories without ever polluting `git status`.

import { execFile, execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export type WarmupStrategy = "apfs_cow" | "reflink" | "symlink" | "junction" | "none";

export interface WorktreeWarmupReport {
  enabled: boolean;
  strategy: WarmupStrategy;
  copied_env_files: string[];
  warmed_dirs: string[];
  warnings: string[];
  duration_ms: number;
}

export interface WarmupWorktreeOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** Override gitignored dependency directory candidates (repo-relative). */
  depDirs?: readonly string[];
  /** Override gitignored env file candidates (repo-relative). */
  envFiles?: readonly string[];
}

export const DEFAULT_WARMUP_ENV_FILES = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.development.local",
] as const;

export const DEFAULT_WARMUP_DEP_DIRS = [
  "node_modules",
  ".venv",
  "venv",
] as const;

const WORKSPACE_MANIFEST_FILES = ["package.json", "pyproject.toml"] as const;
const MAX_AUTO_DISCOVERED_DEP_DIRS = 12;

function isWarmupDisabled(env: Record<string, string | undefined>): boolean {
  const raw = (env.BRAWN_WORKTREE_WARMUP ?? "").trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

function isSymlinkFallbackAllowed(env: Record<string, string | undefined>): boolean {
  const raw = (env.BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

function initWarmupContext(options: WarmupWorktreeOptions): {
  startedAt: number;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  allowSymlink: boolean;
  envFiles: readonly string[];
  report: WorktreeWarmupReport;
} {
  const env = options.env ?? process.env;
  return {
    startedAt: Date.now(),
    env,
    platform: options.platform ?? process.platform,
    allowSymlink: isSymlinkFallbackAllowed(env),
    envFiles: options.envFiles ?? DEFAULT_WARMUP_ENV_FILES,
    report: {
      enabled: !isWarmupDisabled(env),
      strategy: "none",
      copied_env_files: [],
      warmed_dirs: [],
      warnings: [],
      duration_ms: 0,
    },
  };
}

function recordWarmedDir(
  report: WorktreeWarmupReport,
  rel: string,
  used: WarmupStrategy,
): void {
  if (used === "none") {
    report.warnings.push(
      `deps ${rel}: skipped non-CoW link to avoid mutating main repo dependencies ` +
        "(set BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK=1 to opt in)",
    );
    return;
  }
  if (report.strategy === "none") {
    report.strategy = used;
  }
  report.warmed_dirs.push(rel);
  if (used === "symlink" || used === "junction") {
    report.warnings.push(
      `deps ${rel}: linked via ${used}; dependency mutations inside the worktree affect the main repo`,
    );
  }
}

function cowCopyCommand(
  platform: NodeJS.Platform,
  srcDir: string,
  destDir: string,
): { strategy: "apfs_cow" | "reflink"; args: string[] } | null {
  if (platform === "darwin") {
    return { strategy: "apfs_cow", args: ["-c", "-R", srcDir, destDir] };
  }
  if (platform === "linux") {
    return { strategy: "reflink", args: ["--reflink=always", "-a", srcDir, destDir] };
  }
  return null;
}

function isSkippableChildDir(entry: fs.Dirent): boolean {
  return (
    entry.isSymbolicLink() ||
    !entry.isDirectory() ||
    entry.name.startsWith(".") ||
    entry.name === "node_modules" ||
    entry.name === "venv"
  );
}

function parseWarmupDirsEnv(env: Record<string, string | undefined>): string[] | null {
  const raw = (env.BRAWN_WORKTREE_WARMUP_DIRS ?? "").trim();
  if (!raw) return null;
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const part of raw.split(",")) {
    const normalized = part
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    dirs.push(normalized);
  }
  return dirs.length > 0 ? dirs : null;
}

function tryRealpathSync(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

async function tryRealpathAsync(target: string): Promise<string | null> {
  try {
    return await fs.promises.realpath(target);
  } catch {
    return null;
  }
}

function hasWorkspaceManifestSync(dir: string): boolean {
  for (const manifest of WORKSPACE_MANIFEST_FILES) {
    try {
      if (fs.lstatSync(path.join(dir, manifest)).isFile()) return true;
    } catch {
      // ignore missing/unreadable manifest
    }
  }
  return false;
}

async function hasWorkspaceManifestAsync(dir: string): Promise<boolean> {
  for (const manifest of WORKSPACE_MANIFEST_FILES) {
    try {
      if ((await fs.promises.lstat(path.join(dir, manifest))).isFile()) return true;
    } catch {
      // ignore missing/unreadable manifest
    }
  }
  return false;
}

function discoverDepDirsSync(repoRoot: string, realRepoRoot: string | null): string[] {
  const discovered: string[] = [];
  const seen = new Set<string>();

  for (const rel of DEFAULT_WARMUP_DEP_DIRS) {
    if (discovered.length >= MAX_AUTO_DISCOVERED_DEP_DIRS) break;
    const src = path.resolve(repoRoot, rel);
    if (!safeWithin(repoRoot, src)) continue;
    try {
      if (!fs.lstatSync(src).isDirectory()) continue;
    } catch {
      continue;
    }
    const realSrc = tryRealpathSync(src);
    if (!realRepoRoot || !realSrc || !safeWithin(realRepoRoot, realSrc)) continue;
    if (!isGitIgnored(repoRoot, rel)) continue;
    seen.add(rel);
    discovered.push(rel);
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(repoRoot, { withFileTypes: true });
  } catch {
    return discovered;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (discovered.length >= MAX_AUTO_DISCOVERED_DEP_DIRS) break;
    if (isSkippableChildDir(entry)) continue;
    const childDir = path.resolve(repoRoot, entry.name);
    if (!safeWithin(repoRoot, childDir)) continue;
    const realChild = tryRealpathSync(childDir);
    if (!realRepoRoot || !realChild || !safeWithin(realRepoRoot, realChild)) continue;
    if (!hasWorkspaceManifestSync(childDir)) continue;

    for (const depName of DEFAULT_WARMUP_DEP_DIRS) {
      if (discovered.length >= MAX_AUTO_DISCOVERED_DEP_DIRS) break;
      const rel = `${entry.name}/${depName}`;
      if (seen.has(rel)) continue;
      const depPath = path.resolve(childDir, depName);
      if (!safeWithin(repoRoot, depPath)) continue;
      try {
        if (!fs.lstatSync(depPath).isDirectory()) continue;
      } catch {
        continue;
      }
      const realDep = tryRealpathSync(depPath);
      if (!realDep || !safeWithin(realRepoRoot, realDep)) continue;
      if (!isGitIgnored(repoRoot, rel)) continue;
      seen.add(rel);
      discovered.push(rel);
    }
  }

  return discovered;
}

async function discoverDepDirsAsync(
  repoRoot: string,
  realRepoRoot: string | null,
): Promise<string[]> {
  const discovered: string[] = [];
  const seen = new Set<string>();

  for (const rel of DEFAULT_WARMUP_DEP_DIRS) {
    if (discovered.length >= MAX_AUTO_DISCOVERED_DEP_DIRS) break;
    const src = path.resolve(repoRoot, rel);
    if (!safeWithin(repoRoot, src)) continue;
    try {
      if (!(await fs.promises.lstat(src)).isDirectory()) continue;
    } catch {
      continue;
    }
    const realSrc = await tryRealpathAsync(src);
    if (!realRepoRoot || !realSrc || !safeWithin(realRepoRoot, realSrc)) continue;
    if (!(await isGitIgnoredAsync(repoRoot, rel))) continue;
    seen.add(rel);
    discovered.push(rel);
  }

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(repoRoot, { withFileTypes: true });
  } catch {
    return discovered;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (discovered.length >= MAX_AUTO_DISCOVERED_DEP_DIRS) break;
    if (isSkippableChildDir(entry)) continue;
    const childDir = path.resolve(repoRoot, entry.name);
    if (!safeWithin(repoRoot, childDir)) continue;
    const realChild = await tryRealpathAsync(childDir);
    if (!realRepoRoot || !realChild || !safeWithin(realRepoRoot, realChild)) continue;
    if (!(await hasWorkspaceManifestAsync(childDir))) continue;

    for (const depName of DEFAULT_WARMUP_DEP_DIRS) {
      if (discovered.length >= MAX_AUTO_DISCOVERED_DEP_DIRS) break;
      const rel = `${entry.name}/${depName}`;
      if (seen.has(rel)) continue;
      const depPath = path.resolve(childDir, depName);
      if (!safeWithin(repoRoot, depPath)) continue;
      try {
        if (!(await fs.promises.lstat(depPath)).isDirectory()) continue;
      } catch {
        continue;
      }
      const realDep = await tryRealpathAsync(depPath);
      if (!realDep || !safeWithin(realRepoRoot, realDep)) continue;
      if (!(await isGitIgnoredAsync(repoRoot, rel))) continue;
      seen.add(rel);
      discovered.push(rel);
    }
  }

  return discovered;
}

function isGitIgnored(repoRoot: string, relPath: string): boolean {
  try {
    const res = spawnSync("git", ["check-ignore", "-q", "--", relPath], {
      cwd: repoRoot,
      timeout: 5_000,
      windowsHide: true,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function safeWithin(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function cloneOrLinkDirectory(
  srcDir: string,
  destDir: string,
  platform: NodeJS.Platform,
  allowSymlink: boolean,
): WarmupStrategy {
  const cow = cowCopyCommand(platform, srcDir, destDir);
  if (cow !== null) {
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    try {
      execFileSync("cp", cow.args, {
        timeout: 15_000,
        stdio: "ignore",
      });
      return cow.strategy;
    } catch {
      try {
        fs.rmSync(destDir, { recursive: true, force: true });
      } catch {
        // ignore partial clone cleanup error
      }
    }
  }

  if (!allowSymlink) {
    return "none";
  }

  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  // Opt-in fallback: directory symlink on POSIX, NTFS junction on Windows.
  const linkType = platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(srcDir, destDir, linkType);
  return platform === "win32" ? "junction" : "symlink";
}

/**
 * Pre-warm a freshly created Git worktree with gitignored local env files and
 * dependency directories. Best-effort: never throws or fails worktree creation.
 */
export function warmupWorktree(
  repoRoot: string,
  worktreeRoot: string,
  options: WarmupWorktreeOptions = {},
): WorktreeWarmupReport {
  const { startedAt, env, platform, allowSymlink, envFiles, report } = initWarmupContext(options);

  if (!report.enabled) {
    report.duration_ms = Date.now() - startedAt;
    return report;
  }

  for (const rel of envFiles) {
    const src = path.resolve(repoRoot, rel);
    const dest = path.resolve(worktreeRoot, rel);
    if (!safeWithin(repoRoot, src) || !safeWithin(worktreeRoot, dest)) continue;
    try {
      if (!fs.existsSync(src) || !fs.statSync(src).isFile()) continue;
      if (fs.existsSync(dest)) continue;
      if (!isGitIgnored(repoRoot, rel)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      report.copied_env_files.push(rel);
    } catch (error) {
      report.warnings.push(`env ${rel}: ${(error as Error)?.message ?? String(error)}`);
    }
  }

  const realRepoRoot = tryRealpathSync(repoRoot);
  let depDirs: readonly string[];
  let preVerifiedIgnored: Set<string> | null = null;
  if (options.depDirs !== undefined) {
    depDirs = options.depDirs;
  } else {
    const envDirs = parseWarmupDirsEnv(env);
    if (envDirs !== null) {
      depDirs = envDirs;
    } else {
      const discovered = discoverDepDirsSync(repoRoot, realRepoRoot);
      depDirs = discovered;
      preVerifiedIgnored = new Set(discovered);
    }
  }
  for (const rel of depDirs) {
    const src = path.resolve(repoRoot, rel);
    const dest = path.resolve(worktreeRoot, rel);
    if (!safeWithin(repoRoot, src) || !safeWithin(worktreeRoot, dest)) continue;
    try {
      if (!fs.existsSync(src) || !fs.lstatSync(src).isDirectory()) continue;
      const realSrc = tryRealpathSync(src);
      if (!realRepoRoot || !realSrc || !safeWithin(realRepoRoot, realSrc)) continue;
      if (fs.existsSync(dest)) continue;
      if (!preVerifiedIgnored?.has(rel) && !isGitIgnored(repoRoot, rel)) continue;
      const used = cloneOrLinkDirectory(src, dest, platform, allowSymlink);
      recordWarmedDir(report, rel, used);
    } catch (error) {
      report.warnings.push(`deps ${rel}: ${(error as Error)?.message ?? String(error)}`);
    }
  }

  report.duration_ms = Date.now() - startedAt;
  return report;
}

function isGitIgnoredAsync(repoRoot: string, relPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["check-ignore", "-q", "--", relPath],
      {
        cwd: repoRoot,
        timeout: 5_000,
        windowsHide: true,
      },
      (error) => {
        resolve(error === null);
      },
    );
  });
}

function execFileAsync(
  file: string,
  args: string[],
  timeout: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout,
        windowsHide: true,
      },
      (error) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

async function cloneOrLinkDirectoryAsync(
  srcDir: string,
  destDir: string,
  platform: NodeJS.Platform,
  allowSymlink: boolean,
): Promise<WarmupStrategy> {
  const cow = cowCopyCommand(platform, srcDir, destDir);
  if (cow !== null) {
    await fs.promises.mkdir(path.dirname(destDir), { recursive: true });
    try {
      await execFileAsync("cp", cow.args, 15_000);
      return cow.strategy;
    } catch {
      await fs.promises.rm(destDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (!allowSymlink) {
    return "none";
  }

  await fs.promises.mkdir(path.dirname(destDir), { recursive: true });
  // Opt-in fallback: directory symlink on POSIX, NTFS junction on Windows.
  const linkType = platform === "win32" ? "junction" : "dir";
  await fs.promises.symlink(srcDir, destDir, linkType);
  return platform === "win32" ? "junction" : "symlink";
}

/**
 * Non-blocking variant of `warmupWorktree` for async Daemon routes.
 * Best-effort: never throws or fails worktree creation.
 */
export async function warmupWorktreeAsync(
  repoRoot: string,
  worktreeRoot: string,
  options: WarmupWorktreeOptions = {},
): Promise<WorktreeWarmupReport> {
  const { startedAt, env, platform, allowSymlink, envFiles, report } = initWarmupContext(options);

  if (!report.enabled) {
    report.duration_ms = Date.now() - startedAt;
    return report;
  }

  for (const rel of envFiles) {
    const src = path.resolve(repoRoot, rel);
    const dest = path.resolve(worktreeRoot, rel);
    if (!safeWithin(repoRoot, src) || !safeWithin(worktreeRoot, dest)) continue;
    try {
      let srcStat: fs.Stats;
      try {
        srcStat = await fs.promises.stat(src);
      } catch {
        continue;
      }
      if (!srcStat.isFile()) continue;
      if (await pathExistsAsync(dest)) continue;
      if (!(await isGitIgnoredAsync(repoRoot, rel))) continue;
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.copyFile(src, dest);
      report.copied_env_files.push(rel);
    } catch (error) {
      report.warnings.push(`env ${rel}: ${(error as Error)?.message ?? String(error)}`);
    }
  }

  const realRepoRoot = await tryRealpathAsync(repoRoot);
  let depDirs: readonly string[];
  let preVerifiedIgnored: Set<string> | null = null;
  if (options.depDirs !== undefined) {
    depDirs = options.depDirs;
  } else {
    const envDirs = parseWarmupDirsEnv(env);
    if (envDirs !== null) {
      depDirs = envDirs;
    } else {
      const discovered = await discoverDepDirsAsync(repoRoot, realRepoRoot);
      depDirs = discovered;
      preVerifiedIgnored = new Set(discovered);
    }
  }
  for (const rel of depDirs) {
    const src = path.resolve(repoRoot, rel);
    const dest = path.resolve(worktreeRoot, rel);
    if (!safeWithin(repoRoot, src) || !safeWithin(worktreeRoot, dest)) continue;
    try {
      let srcStat: fs.Stats;
      try {
        srcStat = await fs.promises.lstat(src);
      } catch {
        continue;
      }
      if (!srcStat.isDirectory()) continue;
      const realSrc = await tryRealpathAsync(src);
      if (!realRepoRoot || !realSrc || !safeWithin(realRepoRoot, realSrc)) continue;
      if (await pathExistsAsync(dest)) continue;
      if (!preVerifiedIgnored?.has(rel) && !(await isGitIgnoredAsync(repoRoot, rel))) continue;
      const used = await cloneOrLinkDirectoryAsync(src, dest, platform, allowSymlink);
      recordWarmedDir(report, rel, used);
    } catch (error) {
      report.warnings.push(`deps ${rel}: ${(error as Error)?.message ?? String(error)}`);
    }
  }

  report.duration_ms = Date.now() - startedAt;
  return report;
}
