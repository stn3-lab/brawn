// Zero-friction environment pre-warming for isolated Git worktrees.
//
// Fresh worktrees start without gitignored `.env*` files or installed
// dependency directories (`node_modules`, `.venv`, ...), causing low-cost
// subagents (`dsh`) to stall reinstalling packages or failing on missing local
// secrets. This helper safely copies gitignored env files and clones/links
// gitignored dependency directories without ever polluting `git status`.

import { execFile } from "node:child_process";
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

const DEFAULT_WARMUP_ENV_FILES = [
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

function safeWithin(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function tryRealpath(target: string): Promise<string | null> {
  try {
    return await fs.promises.realpath(target);
  } catch {
    return null;
  }
}

async function hasWorkspaceManifest(dir: string): Promise<boolean> {
  for (const manifest of WORKSPACE_MANIFEST_FILES) {
    try {
      if ((await fs.promises.lstat(path.join(dir, manifest))).isFile()) return true;
    } catch {
      // ignore missing/unreadable manifest
    }
  }
  return false;
}

function isGitIgnored(repoRoot: string, relPath: string): Promise<boolean> {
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

function resolveGitExcludePath(worktreeRoot: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["rev-parse", "--git-path", "info/exclude"],
      {
        cwd: worktreeRoot,
        encoding: "utf8",
        timeout: 5_000,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const raw = typeof stdout === "string" ? stdout.trim() : "";
        resolve(raw ? path.resolve(worktreeRoot, raw) : null);
      },
    );
  });
}

const EXCLUDE_WRITE_QUEUES = new Map<string, Promise<void>>();

/**
 * Git `.gitignore` rules with a trailing slash (e.g. `node_modules/`) ignore
 * real directories but NOT symlinks. When warmup links a gitignored directory
 * via symlink/junction and Git does not ignore the link in the worktree, add an
 * anchored pattern (`/<rel>`) to the repo's local `info/exclude` so `git status`
 * and `git ls-files --others --exclude-standard` stay clean.
 */
async function ensureWorktreeExcludeForLink(
  worktreeRoot: string,
  rel: string,
): Promise<void> {
  if (await isGitIgnored(worktreeRoot, rel)) {
    return;
  }
  const normalized = rel
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!normalized) return;

  const excludePath = await resolveGitExcludePath(worktreeRoot);
  if (!excludePath) return;

  const pattern = `/${normalized}`;
  const prev = EXCLUDE_WRITE_QUEUES.get(excludePath) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      let existing = "";
      try {
        existing = await fs.promises.readFile(excludePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw error;
        }
      }
      const existingLines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
      if (existingLines.has(pattern)) {
        return;
      }
      await fs.promises.mkdir(path.dirname(excludePath), { recursive: true });
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      await fs.promises.appendFile(excludePath, `${prefix}${pattern}\n`, "utf8");
    });
  EXCLUDE_WRITE_QUEUES.set(excludePath, next);
  try {
    await next;
  } finally {
    if (EXCLUDE_WRITE_QUEUES.get(excludePath) === next) {
      EXCLUDE_WRITE_QUEUES.delete(excludePath);
    }
  }
}

async function discoverDepDirs(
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
    const realSrc = await tryRealpath(src);
    if (!realRepoRoot || !realSrc || !safeWithin(realRepoRoot, realSrc)) continue;
    if (!(await isGitIgnored(repoRoot, rel))) continue;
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
    const realChild = await tryRealpath(childDir);
    if (!realRepoRoot || !realChild || !safeWithin(realRepoRoot, realChild)) continue;
    if (!(await hasWorkspaceManifest(childDir))) continue;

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
      const realDep = await tryRealpath(depPath);
      if (!realDep || !safeWithin(realRepoRoot, realDep)) continue;
      if (!(await isGitIgnored(repoRoot, rel))) continue;
      seen.add(rel);
      discovered.push(rel);
    }
  }

  return discovered;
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

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

async function cloneOrLinkDirectory(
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
 * Pre-warm a freshly created Git worktree with gitignored local env files and
 * dependency directories. Best-effort: never throws or fails worktree creation.
 */
export async function warmupWorktree(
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
      if (await pathExists(dest)) continue;
      if (!(await isGitIgnored(repoRoot, rel))) continue;
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.copyFile(src, dest);
      report.copied_env_files.push(rel);
    } catch (error) {
      report.warnings.push(`env ${rel}: ${(error as Error)?.message ?? String(error)}`);
    }
  }

  const realRepoRoot = await tryRealpath(repoRoot);
  let depDirs: readonly string[];
  let preVerifiedIgnored: Set<string> | null = null;
  if (options.depDirs !== undefined) {
    depDirs = options.depDirs;
  } else {
    const envDirs = parseWarmupDirsEnv(env);
    if (envDirs !== null) {
      depDirs = envDirs;
    } else {
      const discovered = await discoverDepDirs(repoRoot, realRepoRoot);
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
      const realSrc = await tryRealpath(src);
      if (!realRepoRoot || !realSrc || !safeWithin(realRepoRoot, realSrc)) continue;
      if (await pathExists(dest)) continue;
      if (!preVerifiedIgnored?.has(rel) && !(await isGitIgnored(repoRoot, rel))) continue;
      const used = await cloneOrLinkDirectory(src, dest, platform, allowSymlink);
      if (used === "symlink" || used === "junction") {
        await ensureWorktreeExcludeForLink(worktreeRoot, rel);
      }
      recordWarmedDir(report, rel, used);
    } catch (error) {
      report.warnings.push(`deps ${rel}: ${(error as Error)?.message ?? String(error)}`);
    }
  }

  report.duration_ms = Date.now() - startedAt;
  return report;
}
