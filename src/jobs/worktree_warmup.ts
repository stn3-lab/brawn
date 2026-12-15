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
  "ui/node_modules",
  ".venv",
  "venv",
] as const;

function isWarmupDisabled(env: Record<string, string | undefined>): boolean {
  const raw = (env.BRAWN_WORKTREE_WARMUP ?? "").trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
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
): WarmupStrategy {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });

  // macOS APFS Copy-on-Write clone: near-instant, shares disk blocks, and keeps
  // the worktree's dependency tree independently mutable.
  if (platform === "darwin") {
    try {
      execFileSync("cp", ["-c", "-R", srcDir, destDir], {
        timeout: 15_000,
        stdio: "ignore",
      });
      return "apfs_cow";
    } catch {
      try {
        fs.rmSync(destDir, { recursive: true, force: true });
      } catch {
        // ignore partial clone cleanup error
      }
    }
  }

  // Linux CoW reflink when supported by the underlying filesystem (Btrfs/XFS).
  if (platform === "linux") {
    try {
      execFileSync("cp", ["--reflink=always", "-a", srcDir, destDir], {
        timeout: 15_000,
        stdio: "ignore",
      });
      return "reflink";
    } catch {
      try {
        fs.rmSync(destDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  // Fast fallback: directory symlink on POSIX, NTFS junction on Windows.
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
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const report: WorktreeWarmupReport = {
    enabled: !isWarmupDisabled(env),
    strategy: "none",
    copied_env_files: [],
    warmed_dirs: [],
    warnings: [],
    duration_ms: 0,
  };

  if (!report.enabled) {
    report.duration_ms = Date.now() - startedAt;
    return report;
  }

  const envFiles = options.envFiles ?? DEFAULT_WARMUP_ENV_FILES;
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

  const depDirs = options.depDirs ?? DEFAULT_WARMUP_DEP_DIRS;
  for (const rel of depDirs) {
    const src = path.resolve(repoRoot, rel);
    const dest = path.resolve(worktreeRoot, rel);
    if (!safeWithin(repoRoot, src) || !safeWithin(worktreeRoot, dest)) continue;
    try {
      if (!fs.existsSync(src) || !fs.lstatSync(src).isDirectory()) continue;
      if (fs.existsSync(dest)) continue;
      if (!isGitIgnored(repoRoot, rel)) continue;
      const used = cloneOrLinkDirectory(src, dest, platform);
      if (report.strategy === "none") {
        report.strategy = used;
      }
      report.warmed_dirs.push(rel);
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
): Promise<WarmupStrategy> {
  await fs.promises.mkdir(path.dirname(destDir), { recursive: true });

  // macOS APFS Copy-on-Write clone: near-instant, shares disk blocks, and keeps
  // the worktree's dependency tree independently mutable.
  if (platform === "darwin") {
    try {
      await execFileAsync("cp", ["-c", "-R", srcDir, destDir], 15_000);
      return "apfs_cow";
    } catch {
      await fs.promises.rm(destDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Linux CoW reflink when supported by the underlying filesystem (Btrfs/XFS).
  if (platform === "linux") {
    try {
      await execFileAsync("cp", ["--reflink=always", "-a", srcDir, destDir], 15_000);
      return "reflink";
    } catch {
      await fs.promises.rm(destDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Fast fallback: directory symlink on POSIX, NTFS junction on Windows.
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
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const report: WorktreeWarmupReport = {
    enabled: !isWarmupDisabled(env),
    strategy: "none",
    copied_env_files: [],
    warmed_dirs: [],
    warnings: [],
    duration_ms: 0,
  };

  if (!report.enabled) {
    report.duration_ms = Date.now() - startedAt;
    return report;
  }

  const envFiles = options.envFiles ?? DEFAULT_WARMUP_ENV_FILES;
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

  const depDirs = options.depDirs ?? DEFAULT_WARMUP_DEP_DIRS;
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
      if (await pathExistsAsync(dest)) continue;
      if (!(await isGitIgnoredAsync(repoRoot, rel))) continue;
      const used = await cloneOrLinkDirectoryAsync(src, dest, platform);
      if (report.strategy === "none") {
        report.strategy = used;
      }
      report.warmed_dirs.push(rel);
    } catch (error) {
      report.warnings.push(`deps ${rel}: ${(error as Error)?.message ?? String(error)}`);
    }
  }

  report.duration_ms = Date.now() - startedAt;
  return report;
}
