// Git and worktree helpers for isolated parallel local-executor runs.
//
// Return field names are part of the wire contract expected by callers and the
// dashboard.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PRIVATE_DIR_MODE, rmWithRetry, safeRealpath } from "../shared/utils";
import { warmupWorktree, type WorktreeWarmupReport } from "./worktree_warmup";

export interface GitResult {
  returncode: number;
  stdout: string;
  stderr: string;
}

function runGit(
  cwd: string,
  args: string[],
  timeout = 30_000,
  env?: NodeJS.ProcessEnv,
): GitResult {
  // Keep non-ASCII paths verbatim in status/diff/ls-files/numstat output.
  // Without this Git C-quotes them as octal escapes, which breaks line counts
  // and makes the cockpit unable to open the changed file.
  const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env: env ?? process.env,
    windowsHide: true,
  });
  return {
    returncode: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** Split git output on LF, drop a trailing newline, and strip CR from CRLF lines. */
export function splitLines(text: string): string[] {
  if (text === "") {
    return [];
  }
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

export function isGitSha(value: string): boolean {
  return /^[0-9a-f]{40,64}$/i.test(value);
}

export function normalizeBaseCommit(baseCommit?: string | null): string | null {
  if (typeof baseCommit !== "string") return null;
  const trimmed = baseCommit.trim();
  return trimmed && isGitSha(trimmed) ? trimmed : null;
}

export function truncatePatchText(
  patchText: string,
  maxLines: number,
): { diff: string; diff_truncated: boolean } {
  const lines = splitLines(patchText);
  if (lines.length > maxLines) {
    return {
      diff: `${lines.slice(0, maxLines).join("\n")}\n... [truncated ${lines.length - maxLines} lines]`,
      diff_truncated: true,
    };
  }
  return { diff: patchText, diff_truncated: false };
}

/** Return the Git top-level directory for cwd, or null if not inside a repo. */
export function getRepoRoot(cwd: string): string | null {
  const res = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (res.returncode !== 0) {
    return null;
  }
  const top = res.stdout.trim();
  return top ? safeRealpath(top) : null;
}

export function isGitRepo(cwd: string): boolean {
  return getRepoRoot(cwd) !== null;
}

/** True when the repository already has at least one commit (HEAD is born). */
export function hasCommit(repoRoot: string): boolean {
  return runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]).returncode === 0;
}

export function relativeInside(base: string, target: string): string | null {
  const rel = path.relative(base, target);
  if (rel === "") {
    return ".";
  }
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

export interface CreateWorktreeResult {
  repo_root: string;
  worktree_root: string;
  effective_cwd: string;
  branch: string;
  base_commit: string | null;
  source_had_uncommitted_changes: boolean;
  warmup?: WorktreeWarmupReport;
}

/** Create an isolated Git worktree from HEAD, preserving any subdirectory offset. */
export function createWorktree(
  cwd: string,
  worktreeRoot: string,
  branchName: string,
  env: Record<string, string | undefined> = process.env,
): CreateWorktreeResult {
  const repoRoot = getRepoRoot(cwd);
  if (repoRoot === null) {
    throw new Error(`Cannot create worktree: ${cwd} is not inside a Git repository.`);
  }

  const headRes = runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (headRes.returncode !== 0) {
    throw new Error(
      `Cannot create a Git worktree because ${repoRoot} has no commits yet (unborn HEAD). ` +
        "Make an initial commit first, or dispatch with use_worktree: false.",
    );
  }
  const baseCommit = normalizeBaseCommit(headRes.stdout);

  const resolvedCwd = safeRealpath(cwd);
  const relSubpath = relativeInside(repoRoot, resolvedCwd) ?? ".";

  fs.mkdirSync(path.dirname(worktreeRoot), { recursive: true, mode: PRIVATE_DIR_MODE });
  const res = runGit(repoRoot, [
    "worktree",
    "add",
    "-b",
    branchName,
    worktreeRoot,
    baseCommit ?? "HEAD",
  ]);
  if (res.returncode !== 0) {
    throw new Error(`git worktree add failed: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(worktreeRoot, PRIVATE_DIR_MODE);
    } catch {
      // Best-effort: a filesystem without POSIX modes still works.
    }
  }

  let effectiveCwd = safeRealpath(path.join(worktreeRoot, relSubpath));
  if (!fs.existsSync(effectiveCwd)) {
    effectiveCwd = safeRealpath(worktreeRoot);
  }

  const dirtyCheck = runGit(repoRoot, ["status", "--porcelain"]);
  const hasUncommittedInSource = dirtyCheck.stdout.trim().length > 0;

  const resolvedWorktreeRoot = safeRealpath(worktreeRoot);
  const warmup = warmupWorktree(repoRoot, resolvedWorktreeRoot, { env });

  return {
    repo_root: repoRoot,
    worktree_root: resolvedWorktreeRoot,
    effective_cwd: effectiveCwd,
    branch: branchName,
    base_commit: baseCommit,
    source_had_uncommitted_changes: hasUncommittedInSource,
    warmup,
  };
}

export interface ChangedFileStat {
  path: string;
  additions: number;
  deletions: number;
}

export interface DiffSummary {
  is_git_repo: boolean;
  changed_files: string[];
  changed_files_total?: number;
  /** Per-file numstat additions/deletions for the cockpit diff chips. */
  changed_file_stats?: ChangedFileStat[];
  diff_stat: string;
  diff?: string;
  diff_truncated?: boolean;
}

interface DiffCacheEntry {
  at: number;
  value: DiffSummary;
}

// `git status`/`git diff --stat` walk the working tree, which is expensive on
// large repos. The dashboard asks for the same directories on every poll, so
// callers that can tolerate a little staleness opt in with `cacheTtlMs`.
const DIFF_CACHE = new Map<string, DiffCacheEntry>();
const DIFF_CACHE_LIMIT = 256;

/** Forget memoized diff summaries (tests, or after a worktree is rewritten). */
export function clearDiffSummaryCache(): void {
  DIFF_CACHE.clear();
  INCREMENTAL_CACHE.clear();
}

/**
 * Invalidate cached diff summaries for one cwd (or every cwd when omitted).
 *
 * A summary cached while a job was running must not survive the transition to
 * a terminal state; callers pass the job's effective and original cwds so a
 * completed job always reports fresh `changed_file_stats` / `diff_stat`.
 */
export function invalidateDiffCache(cwd?: string): void {
  if (cwd === undefined || cwd === "") {
    DIFF_CACHE.clear();
    INCREMENTAL_CACHE.clear();
    return;
  }
  DIFF_CACHE.delete(cwd);
  let resolved = cwd;
  try {
    resolved = fs.realpathSync.native(cwd).replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
    if (resolved !== cwd) {
      DIFF_CACHE.delete(resolved);
    }
  } catch {
    // Missing cwd: the exact key removal above is all we can do.
  }
  const prefixes = new Set([`${cwd}\u0000`, `${resolved}\u0000`]);
  for (const key of DIFF_CACHE.keys()) {
    if ([...prefixes].some((prefix) => key.startsWith(prefix))) {
      DIFF_CACHE.delete(key);
    }
  }
  for (const key of INCREMENTAL_CACHE.keys()) {
    if ([...prefixes].some((prefix) => key.startsWith(prefix))) {
      INCREMENTAL_CACHE.delete(key);
    }
  }
}

/** Number of lines in a small text file, or null for binary/oversized files. */
function cheapLineCount(absPath: string, maxBytes = 256 * 1024): number | null {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
    const buffer = fs.readFileSync(absPath);
    if (buffer.includes(0)) return null;
    let lines = 0;
    for (let index = 0; index < buffer.length; index += 1) {
      if (buffer[index] === 0x0a) lines += 1;
    }
    if (buffer.length > 0 && buffer[buffer.length - 1] !== 0x0a) lines += 1;
    return lines;
  } catch {
    return null;
  }
}

/** Normalize a `--numstat` path, collapsing rename notation to the new path. */
function numstatPath(rawPath: string): string {
  let value = rawPath.trim().replace(/^"|"$/g, "");
  if (value.includes(" => ")) {
    value = value.replace(/\{([^{}]*) => ([^{}]*)\}/g, "$2");
    if (value.includes(" => ")) value = value.split(" => ").pop() ?? value;
  }
  return value.trim();
}

/** Parse `git diff --numstat` output into deduplicated sorted file stats and totals. */
export function parseNumstatOutput(output: string): {
  stats: ChangedFileStat[];
  changedFiles: string[];
  insertions: number;
  deletions: number;
} {
  const stats = new Map<string, ChangedFileStat>();
  const changedFiles: string[] = [];
  let insertions = 0;
  let deletions = 0;
  for (const line of splitLines(output)) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const filePath = numstatPath(parts.slice(2).join("\t"));
    if (!filePath) continue;
    const additions = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const removed = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    insertions += additions;
    deletions += removed;
    if (!changedFiles.includes(filePath)) {
      changedFiles.push(filePath);
    }
    const existing = stats.get(filePath);
    if (existing) {
      existing.additions += additions;
      existing.deletions += removed;
    } else {
      stats.set(filePath, { path: filePath, additions, deletions: removed });
    }
  }
  return {
    stats: [...stats.values()].sort((left, right) => left.path.localeCompare(right.path)),
    changedFiles,
    insertions,
    deletions,
  };
}

/** Shared builder for immutable `baseline..end` tree diffs (sync and async). */
export function buildIncrementalDiffSummary(
  baselineTree: string,
  endTree: string,
  numstatStdout: string,
  diffStatStdout: string,
  patchText: string | null,
  maxLines: number,
): IncrementalDiffSummary {
  const parsed = parseNumstatOutput(numstatStdout);
  const result: IncrementalDiffSummary = {
    is_git_repo: true,
    baseline_tree: baselineTree,
    end_tree: endTree,
    changed_files: parsed.changedFiles.slice(0, 200),
    changed_files_total: parsed.changedFiles.length,
    changed_file_stats: parsed.stats,
    insertions: parsed.insertions,
    deletions: parsed.deletions,
    diff_stat: diffStatStdout.trim(),
  };
  if (patchText !== null) {
    Object.assign(result, truncatePatchText(patchText, maxLines));
  }
  return result;
}

const MAX_STAT_UNTRACKED_FILES = 60;
const MAX_STAT_UNTRACKED_BYTES = 2 * 1024 * 1024;

function resolveWorktreeBaseRef(worktreeRoot: string, baseCommit?: string | null): string {
  const candidate = normalizeBaseCommit(baseCommit);
  if (
    candidate !== null &&
    runGit(worktreeRoot, ["cat-file", "-e", `${candidate}^{commit}`]).returncode === 0
  ) {
    return candidate;
  }
  return "HEAD";
}

/**
 * Collect per-file additions/deletions from `git diff --numstat`.
 * `git diff <base>` folds committed (since base), staged, and unstaged changes
 * together. Untracked text files are line-counted cheaply (bounded file size /
 * total scan budget) so brand-new files also show real `+N` counts instead of `+0`.
 */
function collectChangedFileStats(repoRoot: string, diffBase = "HEAD"): ChangedFileStat[] {
  let numstat = runGit(repoRoot, ["diff", "--numstat", diffBase]);
  if (numstat.returncode !== 0) {
    const unstaged = runGit(repoRoot, ["diff", "--numstat"]);
    const staged = runGit(repoRoot, ["diff", "--cached", "--numstat"]);
    numstat = {
      returncode: 0,
      stdout: [unstaged.stdout, staged.stdout].filter(Boolean).join("\n"),
      stderr: "",
    };
  }
  const stats = new Map<string, ChangedFileStat>(
    parseNumstatOutput(numstat.stdout).stats.map((stat) => [stat.path, stat]),
  );

  const untracked = runGit(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
  let scannedBytes = 0;
  let scannedFiles = 0;
  for (const rawPath of splitLines(untracked.stdout)) {
    if (scannedFiles >= MAX_STAT_UNTRACKED_FILES || scannedBytes >= MAX_STAT_UNTRACKED_BYTES) break;
    const entry = rawPath.trim();
    if (!entry || stats.has(entry)) continue;
    const absPath = path.isAbsolute(entry) ? entry : path.join(repoRoot, entry);
    let size = 0;
    try {
      size = fs.statSync(absPath).size;
    } catch {
      continue;
    }
    if (size > 256 * 1024) continue;
    scannedFiles += 1;
    scannedBytes += size;
    const lines = cheapLineCount(absPath);
    if (lines === null) continue;
    stats.set(entry, { path: entry, additions: lines, deletions: 0 });
  }

  return [...stats.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/** Minimal diffstat text for repos whose HEAD has no commit to diff against. */
function syntheticDiffStat(stats: ChangedFileStat[]): string {
  return stats
    .map((stat) => {
      const total = stat.additions + stat.deletions;
      const additions = "+".repeat(Math.min(stat.additions, 16));
      const deletions = "-".repeat(Math.min(stat.deletions, 16));
      return ` ${stat.path} | ${total} ${additions}${deletions}`.trimEnd();
    })
    .join("\n");
}

function cloneDiffSummary(value: DiffSummary): DiffSummary {
  return {
    ...value,
    changed_files: [...value.changed_files],
    changed_file_stats: (value.changed_file_stats ?? []).map((stat) => ({ ...stat })),
  };
}

/** Collect a concise changed-files list, diffstat, and optional bounded patch. */
export function getDiffSummary(
  cwd: string,
  includeDiff = false,
  maxLines = 250,
  cacheTtlMs = 0,
  baseCommit?: string | null,
): DiffSummary {
  const normalizedBase = normalizeBaseCommit(baseCommit);
  const cacheKey = normalizedBase ? `${cwd}\u0000${normalizedBase}` : cwd;
  if (!includeDiff && cacheTtlMs > 0) {
    const cached = DIFF_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.at < cacheTtlMs) {
      return cloneDiffSummary(cached.value);
    }
  }
  const repoRoot = getRepoRoot(cwd);
  if (repoRoot === null) {
    return { is_git_repo: false, changed_files: [], diff_stat: "" };
  }

  const statusRes = runGit(repoRoot, ["status", "--short"]);
  const statusFiles = splitLines(statusRes.stdout).filter((line) => line.trim() !== "");
  const headBorn = hasCommit(repoRoot);
  const diffBase = headBorn ? resolveWorktreeBaseRef(repoRoot, normalizedBase) : "HEAD";
  let diffStat = "";
  if (headBorn) {
    diffStat = runGit(repoRoot, ["diff", diffBase, "--stat"]).stdout.trim();
    if (!diffStat && diffBase === "HEAD") {
      diffStat = runGit(repoRoot, ["diff", "--stat"]).stdout.trim();
    }
  } else {
    // Unborn HEAD: `git diff HEAD` fails, so staged content is the only
    // committed-relative view. Untracked files are added by the stats below.
    diffStat = runGit(repoRoot, ["diff", "--cached", "--stat"]).stdout.trim();
  }

  const changedFileStats = collectChangedFileStats(repoRoot, diffBase);
  if (!diffStat && changedFileStats.length > 0) {
    diffStat = syntheticDiffStat(changedFileStats);
  }
  const changedFiles =
    diffBase !== "HEAD"
      ? Array.from(
          new Set([
            ...statusFiles,
            ...changedFileStats
              .map((stat) => stat.path)
              .filter((filePath) => !statusFiles.some((line) => line.endsWith(` ${filePath}`))),
          ]),
        )
      : statusFiles;

  const result: DiffSummary = {
    is_git_repo: true,
    changed_files: changedFiles.slice(0, 80),
    changed_files_total: changedFiles.length,
    changed_file_stats: changedFileStats,
    diff_stat: diffStat,
  };

  if (!includeDiff && cacheTtlMs > 0) {
    if (DIFF_CACHE.size >= DIFF_CACHE_LIMIT) {
      const oldest = DIFF_CACHE.keys().next();
      if (!oldest.done) {
        DIFF_CACHE.delete(oldest.value);
      }
    }
    DIFF_CACHE.set(cacheKey, { at: Date.now(), value: result });
  }

  if (includeDiff) {
    let patchText = headBorn
      ? runGit(repoRoot, ["diff", diffBase]).stdout
      : runGit(repoRoot, ["diff", "--cached"]).stdout;
    if (!patchText && diffBase === "HEAD") {
      patchText = runGit(repoRoot, ["diff"]).stdout;
    }
    Object.assign(result, truncatePatchText(patchText, maxLines));
  }

  return result;
}

// ---------------------------------------------------------------------------
// Incremental workspace snapshots (baseline -> current end tree)
// ---------------------------------------------------------------------------

export interface IncrementalDiffSummary extends DiffSummary {
  is_git_repo: true;
  baseline_tree: string;
  end_tree: string;
  changed_files_total: number;
  insertions: number;
  deletions: number;
}

interface IncrementalCacheEntry {
  at: number;
  value: IncrementalDiffSummary;
}

// Keyed by `<real cwd>\0<baseline tree>` so two jobs in the same workspace can
// never share a baseline. Bounded and invalidated exactly like DIFF_CACHE.
const INCREMENTAL_CACHE = new Map<string, IncrementalCacheEntry>();

function incrementalCacheKey(cwd: string, baselineTree: string): string {
  return `${cwd}\u0000${baselineTree}`;
}

/**
 * Snapshot the whole workspace (tracked + staged + unstaged + untracked) into a
 * Git tree object **without touching the real index or any working-tree file**.
 *
 * A throwaway `GIT_INDEX_FILE` is seeded from HEAD, then `git add -A` writes the
 * current workspace state into it. The real `.git/index` is never opened by
 * these commands, so concurrent jobs and the user's staged changes are safe.
 */
export function captureWorkspaceTree(cwd: string): string | null {
  const repoRoot = getRepoRoot(cwd);
  if (repoRoot === null) {
    return null;
  }
  let tempDir: string;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-index-"));
  } catch {
    return null;
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_INDEX_FILE: path.join(tempDir, "index"),
    // Read-only snapshot: never take optional locks the user could observe.
    GIT_OPTIONAL_LOCKS: "0",
  };
  try {
    // Seed the temp index from HEAD when the repo has a commit. An unborn HEAD
    // is fine: `git add -A` then writes an all-new tree.
    const head = runGit(repoRoot, ["rev-parse", "--verify", "HEAD"], 30_000, env);
    if (head.returncode === 0) {
      const readTree = runGit(repoRoot, ["read-tree", "HEAD"], 30_000, env);
      if (readTree.returncode !== 0) {
        return null;
      }
    }
    // `-A` stages modifications, deletions and untracked files into the temp
    // index only. `.gitignore` is respected, matching what the user can commit.
    const add = runGit(repoRoot, ["add", "-A"], 120_000, env);
    if (add.returncode !== 0) {
      return null;
    }
    const writeTree = runGit(repoRoot, ["write-tree"], 30_000, env);
    if (writeTree.returncode !== 0) {
      return null;
    }
    const tree = writeTree.stdout.trim();
    return /^[0-9a-f]{40,64}$/i.test(tree) ? tree : null;
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Temp dirs are also reclaimed by the OS; never fail a job over this.
    }
  }
}

function treeExists(repoRoot: string, tree: string): boolean {
  if (!isGitSha(tree)) {
    return false;
  }
  return runGit(repoRoot, ["cat-file", "-e", `${tree}^{tree}`]).returncode === 0;
}

/** Build a diff summary for an explicit immutable `baseline..end` tree pair. */
function diffTrees(
  repoRoot: string,
  baselineTree: string,
  endTree: string,
  includeDiff: boolean,
  maxLines: number,
): IncrementalDiffSummary | null {
  const numstat = runGit(repoRoot, [
    "diff",
    "--numstat",
    "-M",
    "--no-ext-diff",
    baselineTree,
    endTree,
  ]);
  if (numstat.returncode !== 0) {
    return null;
  }
  const diffStat = runGit(repoRoot, [
    "diff",
    "--stat",
    "-M",
    "--no-ext-diff",
    baselineTree,
    endTree,
  ]).stdout;
  const patchText = includeDiff
    ? runGit(repoRoot, ["diff", "-M", "--no-ext-diff", baselineTree, endTree]).stdout
    : null;
  return buildIncrementalDiffSummary(
    baselineTree,
    endTree,
    numstat.stdout,
    diffStat,
    patchText,
    maxLines,
  );
}

/**
 * Diff the current workspace against a captured baseline tree.
 *
 * Because both sides are real tree objects, existing uncommitted WIP is part of
 * the baseline and therefore disappears from the result; only files touched
 * after the snapshot show up. Untracked files are included, renames are folded
 * to their new path (`-M`), and binary files are reported with real paths and
 * zero-line counts (numstat prints `-` for them).
 */
export function getIncrementalDiffSummary(
  cwd: string,
  baselineTree: string,
  includeDiff = false,
  maxLines = 250,
  cacheTtlMs = 0,
): IncrementalDiffSummary | null {
  if (!baselineTree) {
    return null;
  }
  const repoRoot = getRepoRoot(cwd);
  if (repoRoot === null || !treeExists(repoRoot, baselineTree)) {
    return null;
  }
  const cacheKey = incrementalCacheKey(repoRoot, baselineTree);
  if (!includeDiff && cacheTtlMs > 0) {
    const cached = INCREMENTAL_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.at < cacheTtlMs) {
      return cloneDiffSummary(cached.value) as IncrementalDiffSummary;
    }
  }

  const endTree = captureWorkspaceTree(cwd);
  if (endTree === null) {
    return null;
  }
  const result = diffTrees(repoRoot, baselineTree, endTree, includeDiff, maxLines);
  if (result === null) {
    return null;
  }

  if (!includeDiff && cacheTtlMs > 0) {
    if (INCREMENTAL_CACHE.size >= DIFF_CACHE_LIMIT) {
      const oldest = INCREMENTAL_CACHE.keys().next();
      if (!oldest.done) {
        INCREMENTAL_CACHE.delete(oldest.value);
      }
    }
    INCREMENTAL_CACHE.set(cacheKey, { at: Date.now(), value: result });
  }
  return result;
}

/**
 * Diff two frozen tree objects directly.
 *
 * Used for terminal jobs whose `final_diff_summary` already recorded both the
 * baseline and end tree: the patch must stay frozen even if the user keeps
 * editing the live workspace after the task finished.
 */
export function getTreeRangeDiffSummary(
  cwd: string,
  baselineTree: string,
  endTree: string,
  includeDiff = false,
  maxLines = 250,
): IncrementalDiffSummary | null {
  if (!baselineTree || !endTree) {
    return null;
  }
  const repoRoot = getRepoRoot(cwd);
  if (
    repoRoot === null ||
    !treeExists(repoRoot, baselineTree) ||
    !treeExists(repoRoot, endTree)
  ) {
    return null;
  }
  return diffTrees(repoRoot, baselineTree, endTree, includeDiff, maxLines);
}

export interface ApplyWorktreeResult {
  applied: boolean;
  error?: string;
  details?: string;
  message?: string;
  target_repo?: string;
  changed_files?: string[];
  diff_stat?: string;
}

/** Collect a binary patch from worktreeRoot against baseCommit ?? HEAD (incl. untracked + committed changes). */
export function collectWorktreeDiff(worktreeRoot: string, baseCommit?: string | null): Buffer {
  // Record intent-to-add for untracked files so `git diff` captures new files.
  const untracked = runGit(worktreeRoot, ["ls-files", "--others", "--exclude-standard"]);
  const untrackedFiles = splitLines(untracked.stdout).filter((f) => f.trim() !== "");
  if (untrackedFiles.length > 0) {
    runGit(worktreeRoot, ["add", "-N", "--", ...untrackedFiles]);
  }

  const diffBase = resolveWorktreeBaseRef(worktreeRoot, baseCommit);
  try {
    const patchRes = spawnSync(
      "git",
      ["-c", "core.quotePath=false", "diff", "--binary", diffBase],
      {
        cwd: worktreeRoot,
        timeout: 30_000,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
    );
    return (patchRes.stdout as Buffer | null) ?? Buffer.alloc(0);
  } finally {
    if (untrackedFiles.length > 0) {
      runGit(worktreeRoot, ["reset", "--", ...untrackedFiles]);
    }
  }
}

/** Generate a binary patch from worktreeRoot (incl. worker commits & untracked files) and apply it. */
export function applyWorktreeToRepo(
  worktreeRoot: string,
  targetRepoRoot: string,
  baseCommit?: string | null,
): ApplyWorktreeResult {
  if (!fs.existsSync(worktreeRoot)) {
    return { applied: false, error: `Worktree directory not found: ${worktreeRoot}` };
  }

  const patchBytes = collectWorktreeDiff(worktreeRoot, baseCommit);

  if (patchBytes.toString("utf8").trim() === "") {
    return { applied: false, message: "No changes found in worktree." };
  }

  const checkRes = spawnSync("git", ["apply", "--check", "-"], {
    cwd: targetRepoRoot,
    input: patchBytes,
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if ((checkRes.status ?? 1) !== 0) {
    const err = Buffer.isBuffer(checkRes.stderr)
      ? checkRes.stderr.toString("utf8").trim()
      : String(checkRes.stderr ?? "").trim();
    return {
      applied: false,
      error: "Patch conflict detected during git apply --check; target repo left untouched.",
      details: err,
    };
  }

  const applyRes = spawnSync("git", ["apply", "-"], {
    cwd: targetRepoRoot,
    input: patchBytes,
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if ((applyRes.status ?? 1) !== 0) {
    const err = Buffer.isBuffer(applyRes.stderr)
      ? applyRes.stderr.toString("utf8").trim()
      : String(applyRes.stderr ?? "").trim();
    return { applied: false, error: `git apply failed: ${err}` };
  }

  invalidateDiffCache(targetRepoRoot);
  const summary = getDiffSummary(targetRepoRoot, false);
  return {
    applied: true,
    target_repo: targetRepoRoot,
    changed_files: summary.changed_files ?? [],
    diff_stat: summary.diff_stat ?? "",
  };
}

export interface RemoveWorktreeResult {
  cleaned: boolean;
  messages: string[];
}

/**
 * Force-remove a Git worktree and its temporary local branch.
 *
 * `cleaned` is only true when every requested step actually succeeded. A
 * failed `git worktree remove` falls back to a retrying directory removal
 * (Windows antivirus/file sharing can hold a handle briefly) followed by
 * `git worktree prune`; any remaining failure is reported verbatim.
 */
export function removeWorktree(
  repoRoot: string,
  worktreeRoot: string,
  branchName: string | null = null,
): RemoveWorktreeResult {
  const messages: string[] = [];
  let failed = false;

  if (fs.existsSync(worktreeRoot)) {
    const res = runGit(repoRoot, ["worktree", "remove", "--force", worktreeRoot]);
    if (res.returncode === 0) {
      messages.push(`Removed worktree ${worktreeRoot}`);
    } else {
      const detail = (res.stderr.trim() || res.stdout.trim() || "unknown error");
      failed = true;
      messages.push(`Worktree remove failed: ${detail}`);
      try {
        rmWithRetry(worktreeRoot);
        if (fs.existsSync(worktreeRoot)) {
          failed = true;
          messages.push(`Worktree directory still exists after removal: ${worktreeRoot}`);
        } else {
          const prune = runGit(repoRoot, ["worktree", "prune"]);
          if (prune.returncode === 0) {
            messages.push("Removed worktree directory directly and pruned metadata.");
          } else {
            failed = true;
            messages.push(`Worktree prune failed: ${prune.stderr.trim() || "unknown error"}`);
          }
        }
      } catch (error) {
        failed = true;
        messages.push(
          `Worktree directory removal failed: ${(error as Error)?.message ?? String(error)}`,
        );
      }
    }
  } else {
    const prune = runGit(repoRoot, ["worktree", "prune"]);
    if (prune.returncode === 0) {
      messages.push("Worktree already absent; pruned metadata.");
    } else {
      failed = true;
      messages.push(`Worktree prune failed: ${prune.stderr.trim() || "unknown error"}`);
    }
  }

  // A failed force-remove can leave user edits inside the checkout. Deleting
  // the branch then would make the only reference unrecoverable.
  const removed = !fs.existsSync(worktreeRoot);
  if (!removed) {
    messages.push(`Worktree still present: ${worktreeRoot}`);
    return { cleaned: false, messages };
  }

  if (branchName) {
    const bres = runGit(repoRoot, ["branch", "-D", branchName]);
    if (bres.returncode === 0) {
      messages.push(`Deleted branch ${branchName}`);
    } else {
      failed = true;
      messages.push(
        `Branch delete failed for ${branchName}: ${bres.stderr.trim() || bres.stdout.trim() || "unknown error"}`,
      );
    }
  }

  return {
    cleaned: !failed && !fs.existsSync(worktreeRoot),
    messages,
  };
}
