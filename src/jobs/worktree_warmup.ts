// Zero-friction environment pre-warming for isolated Git worktrees.
//
// Fresh worktrees start without gitignored `.env*` files or installed
// dependency directories (`node_modules`, `.venv`, ...), causing low-cost
// subagents (`dsh`) to stall reinstalling packages or failing on missing local
// secrets. This helper safely copies gitignored env files and clones/links
// gitignored dependency directories without ever polluting `git status`.

import { spawn } from "node:child_process";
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
  /** Keep background warmup subprocesses from holding a short-lived Node process open. */
  background?: boolean;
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
  background: boolean;
  report: WorktreeWarmupReport;
} {
  const env = options.env ?? process.env;
  return {
    startedAt: Date.now(),
    env,
    platform: options.platform ?? process.platform,
    allowSymlink: isSymlinkFallbackAllowed(env),
    envFiles: options.envFiles ?? DEFAULT_WARMUP_ENV_FILES,
    background: options.background === true,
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

function checkIgnoredBatch(
  repoRoot: string,
  relPaths: readonly string[],
  background = false,
): Promise<Set<string>> {
  const unique = [...new Set(relPaths)];
  if (unique.length === 0) {
    return Promise.resolve(new Set());
  }
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (ignored: Set<string>): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(ignored);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", ["check-ignore", "-z", "--stdin"], {
        cwd: repoRoot,
        stdio: ["pipe", "pipe", "ignore"],
        detached: background && process.platform !== "win32",
        windowsHide: true,
      });
    } catch {
      resolve(new Set());
      return;
    }
    if (background) {
      child.unref();
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        (stream as unknown as { unref?: () => void } | null)?.unref?.();
      }
    }
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(new Set());
    }, 5_000);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 1024 * 1024) stdout += chunk.toString("utf8");
    });
    child.on("error", () => finish(new Set()));
    child.on("close", () => {
      const ignored = new Set<string>();
      for (const entry of stdout.split("\0")) {
        if (entry) ignored.add(entry);
      }
      finish(ignored);
    });
    child.stdin?.on("error", () => {
      // A failed Git invocation is reported through error/close.
    });
    child.stdin?.end(`${unique.join("\0")}\0`, "utf8");
  });
}

function spawnCollect(
  file: string,
  args: string[],
  options: { cwd?: string; timeout: number; background?: boolean },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number, extraStderr = ""): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve({ code, stdout, stderr: stderr || extraStderr });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, {
        cwd: options.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: options.background === true && process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      resolve({ code: 1, stdout: "", stderr: (error as Error)?.message ?? String(error) });
      return;
    }
    if (options.background === true) {
      child.unref();
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        (stream as unknown as { unref?: () => void } | null)?.unref?.();
      }
    }
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(1, "command timed out");
    }, options.timeout);
    if (options.background === true) {
      timer.unref?.();
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 1024 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 256 * 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(1, error.message));
    child.on("close", (code) => finish(code ?? 1));
  });
}

async function resolveGitExcludePath(
  worktreeRoot: string,
  background = false,
): Promise<string | null> {
  const res = await spawnCollect("git", ["rev-parse", "--git-path", "info/exclude"], {
    cwd: worktreeRoot,
    timeout: 5_000,
    background,
  });
  if (res.code !== 0) {
    return null;
  }
  const raw = res.stdout.trim();
  return raw ? path.resolve(worktreeRoot, raw) : null;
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
  alreadyIgnored = false,
  background = false,
): Promise<void> {
  if (alreadyIgnored) {
    return;
  }
  const normalized = rel
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!normalized) return;

  const excludePath = await resolveGitExcludePath(worktreeRoot, background);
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

async function discoverDepDirCandidates(
  repoRoot: string,
  realRepoRoot: string | null,
): Promise<string[]> {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (rel: string): void => {
    if (seen.has(rel)) return;
    seen.add(rel);
    candidates.push(rel);
  };

  for (const rel of DEFAULT_WARMUP_DEP_DIRS) {
    const src = path.resolve(repoRoot, rel);
    if (!safeWithin(repoRoot, src)) continue;
    try {
      if (!(await fs.promises.lstat(src)).isDirectory()) continue;
    } catch {
      continue;
    }
    const realSrc = await tryRealpath(src);
    if (!realRepoRoot || !realSrc || !safeWithin(realRepoRoot, realSrc)) continue;
    addCandidate(rel);
  }

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(repoRoot, { withFileTypes: true });
  } catch {
    entries = [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (isSkippableChildDir(entry)) continue;
    const childDir = path.resolve(repoRoot, entry.name);
    if (!safeWithin(repoRoot, childDir)) continue;
    const realChild = await tryRealpath(childDir);
    if (!realRepoRoot || !realChild || !safeWithin(realRepoRoot, realChild)) continue;
    if (!(await hasWorkspaceManifest(childDir))) continue;

    for (const depName of DEFAULT_WARMUP_DEP_DIRS) {
      const rel = `${entry.name}/${depName}`;
      const depPath = path.resolve(childDir, depName);
      if (!safeWithin(repoRoot, depPath)) continue;
      try {
        if (!(await fs.promises.lstat(depPath)).isDirectory()) continue;
      } catch {
        continue;
      }
      const realDep = await tryRealpath(depPath);
      if (!realDep || !safeWithin(realRepoRoot, realDep)) continue;
      addCandidate(rel);
    }
  }

  return candidates;
}

function execFileAsync(
  file: string,
  args: string[],
  timeout: number,
  background = false,
): Promise<void> {
  return spawnCollect(file, args, { timeout, background }).then((res) => {
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `${file} exited with code ${res.code}`);
    }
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
  background = false,
): Promise<WarmupStrategy> {
  const cow = cowCopyCommand(platform, srcDir, destDir);
  if (cow !== null) {
    await fs.promises.mkdir(path.dirname(destDir), { recursive: true });
    try {
      await execFileAsync("cp", cow.args, 15_000, background);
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
  const { startedAt, env, platform, allowSymlink, envFiles, background, report } =
    initWarmupContext(options);

  if (!report.enabled) {
    report.duration_ms = Date.now() - startedAt;
    return report;
  }

  type PrepResult = { rel: string; src: string; dest: string } | { rel: string; warning: string } | null;
  const envPrep: PrepResult[] = await Promise.all(
    envFiles.map(async (rel) => {
      const src = path.resolve(repoRoot, rel);
      const dest = path.resolve(worktreeRoot, rel);
      if (!safeWithin(repoRoot, src) || !safeWithin(worktreeRoot, dest)) return null;
      try {
        let srcStat: fs.Stats;
        try {
          srcStat = await fs.promises.stat(src);
        } catch {
          return null;
        }
        if (!srcStat.isFile()) return null;
        if (await pathExists(dest)) return null;
        return { rel, src, dest };
      } catch (error) {
        return { rel, warning: (error as Error)?.message ?? String(error) };
      }
    }),
  );

  const realRepoRoot = await tryRealpath(repoRoot);
  let depDirs: readonly string[];
  let autoDiscovered = false;
  if (options.depDirs !== undefined) {
    depDirs = options.depDirs;
  } else {
    const envDirs = parseWarmupDirsEnv(env);
    if (envDirs !== null) {
      depDirs = envDirs;
    } else {
      depDirs = await discoverDepDirCandidates(repoRoot, realRepoRoot);
      autoDiscovered = true;
    }
  }
  const depPrep: PrepResult[] = await Promise.all(
    depDirs.map(async (rel) => {
      const src = path.resolve(repoRoot, rel);
      const dest = path.resolve(worktreeRoot, rel);
      if (!safeWithin(repoRoot, src) || !safeWithin(worktreeRoot, dest)) return null;
      try {
        let srcStat: fs.Stats;
        try {
          srcStat = await fs.promises.lstat(src);
        } catch {
          return null;
        }
        if (!srcStat.isDirectory()) return null;
        const realSrc = await tryRealpath(src);
        if (!realRepoRoot || !realSrc || !safeWithin(realRepoRoot, realSrc)) return null;
        if (await pathExists(dest)) return null;
        return { rel, src, dest };
      } catch (error) {
        return { rel, warning: (error as Error)?.message ?? String(error) };
      }
    }),
  );

  const envCandidates: Array<{ rel: string; src: string; dest: string }> = [];
  for (const item of envPrep) {
    if (!item) continue;
    if ("warning" in item && item.warning) {
      report.warnings.push(`env ${item.rel}: ${item.warning}`);
    } else if ("src" in item) {
      envCandidates.push(item);
    }
  }
  const depCandidates: Array<{ rel: string; src: string; dest: string }> = [];
  for (const item of depPrep) {
    if (!item) continue;
    if ("warning" in item && item.warning) {
      report.warnings.push(`deps ${item.rel}: ${item.warning}`);
    } else if ("src" in item) {
      depCandidates.push(item);
    }
  }

  const ignored = await checkIgnoredBatch(
    repoRoot,
    [
      ...envCandidates.map((item) => item.rel),
      ...depCandidates.map((item) => item.rel),
    ],
    background,
  );
  const ignoredEnv = envCandidates.filter((item) => ignored.has(item.rel));
  const ignoredDeps = depCandidates.filter((item) => ignored.has(item.rel));
  const selectedDeps = autoDiscovered
    ? ignoredDeps.slice(0, MAX_AUTO_DISCOVERED_DEP_DIRS)
    : ignoredDeps;

  const envOutcomesPromise = Promise.all(
    ignoredEnv.map(async (item) => {
      try {
        await fs.promises.mkdir(path.dirname(item.dest), { recursive: true });
        await fs.promises.copyFile(item.src, item.dest);
        return { rel: item.rel };
      } catch (error) {
        return { rel: item.rel, warning: (error as Error)?.message ?? String(error) };
      }
    }),
  );
  const depOutcomesPromise = Promise.all(
    selectedDeps.map(async (item) => {
      try {
        const used = await cloneOrLinkDirectory(
          item.src,
          item.dest,
          platform,
          allowSymlink,
          background,
        );
        return { rel: item.rel, used };
      } catch (error) {
        return { rel: item.rel, warning: (error as Error)?.message ?? String(error) };
      }
    }),
  );
  const [envOutcomes, rawDepOutcomes] = await Promise.all([
    envOutcomesPromise,
    depOutcomesPromise,
  ]);
  for (const outcome of envOutcomes) {
    if ("warning" in outcome && outcome.warning) {
      report.warnings.push(`env ${outcome.rel}: ${outcome.warning}`);
    } else {
      report.copied_env_files.push(outcome.rel);
    }
  }

  type DepOutcome = { rel: string; used: WarmupStrategy } | { rel: string; warning: string };
  const depOutcomes: DepOutcome[] = rawDepOutcomes;
  const linkedRels = depOutcomes
    .filter(
      (outcome): outcome is { rel: string; used: WarmupStrategy } =>
        "used" in outcome && (outcome.used === "symlink" || outcome.used === "junction"),
    )
    .map((outcome) => outcome.rel);
  const linkIgnored =
    linkedRels.length > 0
      ? await checkIgnoredBatch(worktreeRoot, linkedRels, background)
      : new Set<string>();
  const linkWarnings = await Promise.all(
    depOutcomes.map(async (outcome) => {
      if (!("used" in outcome) || (outcome.used !== "symlink" && outcome.used !== "junction")) {
        return null;
      }
      try {
        await ensureWorktreeExcludeForLink(
          worktreeRoot,
          outcome.rel,
          linkIgnored.has(outcome.rel),
          background,
        );
        return null;
      } catch (error) {
        return `deps ${outcome.rel}: ${(error as Error)?.message ?? String(error)}`;
      }
    }),
  );
  depOutcomes.forEach((outcome, index) => {
    if ("warning" in outcome && outcome.warning) {
      report.warnings.push(`deps ${outcome.rel}: ${outcome.warning}`);
      return;
    }
    const linkWarning = linkWarnings[index];
    if (linkWarning) {
      report.warnings.push(linkWarning);
      return;
    }
    if ("used" in outcome) {
      recordWarmedDir(report, outcome.rel, outcome.used);
    }
  });

  report.duration_ms = Date.now() - startedAt;
  return report;
}
