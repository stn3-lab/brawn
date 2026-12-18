// Async Git and worktree helpers for isolated parallel local-executor runs.
//
// Return field names are part of the wire contract expected by callers and the
// dashboard. Every Git subprocess runs asynchronously via `execFile` / `spawn`
// so large repos or Windows antivirus scans never stall the event loop.

import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PRIVATE_DIR_MODE, rmWithRetryAsync, safeRealpath } from "../shared/utils";
import { warmupWorktree, type WorktreeWarmupReport } from "./worktree_warmup";

export interface GitResult {
  returncode: number;
  stdout: string;
  stderr: string;
}

export function runGit(
  cwd: string,
  args: string[],
  timeout = 30_000,
  env?: NodeJS.ProcessEnv,
): Promise<GitResult> {
  // Keep non-ASCII paths verbatim in status/diff/ls-files/numstat output.
  // Without this Git C-quotes them as octal escapes, which breaks line counts
  // and makes the cockpit unable to open the changed file.
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.quotePath=false", ...args],
      {
        cwd,
        encoding: "utf8",
        timeout,
        maxBuffer: 64 * 1024 * 1024,
        env: env ?? process.env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
            ? Number((error as unknown as { code: number }).code)
            : error
              ? 1
              : 0;
        resolve({
          returncode: code,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
        });
      },
    );
  });
}

function runGitBuffer(
  cwd: string,
  args: string[],
  input?: Buffer,
  timeout = 30_000,
): Promise<{ status: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({ status: 1, stdout: Buffer.concat(outChunks), stderr: "git command timed out" });
    }, timeout);

    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: 1, stdout: Buffer.alloc(0), stderr: err.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status: code ?? 1,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });

    if (input) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

// ---------------------------------------------------------------------------
// Pure non-I/O helpers
// ---------------------------------------------------------------------------

/** Split git output on LF, drop a trailing newline, and strip CR from CRLF lines. */
function splitLines(text: string): string[] {
  if (text === "") {
    return [];
  }
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function isGitSha(value: string): boolean {
  return /^[0-9a-f]{40,64}$/i.test(value);
}

function normalizeBaseCommit(baseCommit?: string | null): string | null {
  if (typeof baseCommit !== "string") return null;
  const trimmed = baseCommit.trim();
  return trimmed && isGitSha(trimmed) ? trimmed : null;
}

const TEST_DIR_RE = /(?:^|\/)(?:tests?|__tests__)\//i;
const TEST_FILE_RE = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[^/]+|test_[^/]+\.py|[^/]+_test\.(?:go|py))$/i;

/** True when a repo-relative path refers to a test file or test directory. */
export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^"+|"+$/g, "")
    .replace(/^(?:a|b)\//, "")
    .replace(/^\.\//, "");
  if (!normalized) return false;
  return TEST_DIR_RE.test(normalized) || TEST_FILE_RE.test(normalized);
}

function diffSectionPath(section: string): string {
  const lines = splitLines(section);
  let fallbackPath = "";
  for (const line of lines) {
    if (line.startsWith("@@ ")) break;
    if (line.startsWith("+++ ") && line !== "+++ /dev/null") {
      return line.slice(4).trim().replace(/^"+|"+$/g, "").replace(/^b\//, "");
    }
    if (line.startsWith("--- ") && line !== "--- /dev/null" && !fallbackPath) {
      fallbackPath = line.slice(4).trim().replace(/^"+|"+$/g, "").replace(/^a\//, "");
    }
  }
  if (fallbackPath) return fallbackPath;
  const header = lines[0] ?? "";
  const match = /^diff --git (?:"?a\/.+?"?) (?:"?b\/(.+?)"?)$/.exec(header);
  return match?.[1] ?? "";
}

/**
 * Reorder unified `git diff` file sections so production/source files appear
 * before test files (`*.test.*`, `*.spec.*`, `tests/**`, `__tests__/**`),
 * preserving original order within each group.
 */
export function reorderDiffSourceFirst(patchText: string): string {
  if (!patchText) return patchText;
  const starts: number[] = [];
  if (patchText.startsWith("diff --git ")) {
    starts.push(0);
  }
  let searchFrom = 0;
  while (true) {
    const idx = patchText.indexOf("\ndiff --git ", searchFrom);
    if (idx < 0) break;
    starts.push(idx + 1);
    searchFrom = idx + 12;
  }
  if (starts.length <= 1) {
    return patchText;
  }

  const preamble = starts[0] > 0 ? patchText.slice(0, starts[0]) : "";
  const sourceSections: string[] = [];
  const testSections: string[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : patchText.length;
    const section = patchText.slice(starts[i], end);
    if (isTestFilePath(diffSectionPath(section))) {
      testSections.push(section);
    } else {
      sourceSections.push(section);
    }
  }
  if (sourceSections.length === 0 || testSections.length === 0) {
    return patchText;
  }
  const ordered = [...sourceSections, ...testSections];
  const hadTrailingNewline = patchText.endsWith("\n");
  let combined = preamble;
  for (let i = 0; i < ordered.length; i += 1) {
    const part = ordered[i];
    if (i < ordered.length - 1) {
      combined += part.endsWith("\n") ? part : `${part}\n`;
    } else {
      combined += hadTrailingNewline && !part.endsWith("\n") ? `${part}\n` : part;
    }
  }
  return combined;
}

function truncatePatchText(
  patchText: string,
  maxLines: number,
): { diff: string; diff_truncated: boolean } {
  const ordered = reorderDiffSourceFirst(patchText);
  const lines = splitLines(ordered);
  if (lines.length > maxLines) {
    return {
      diff: `${lines.slice(0, maxLines).join("\n")}\n... [truncated ${lines.length - maxLines} lines]`,
      diff_truncated: true,
    };
  }
  return { diff: ordered, diff_truncated: false };
}

function relativeInside(base: string, target: string): string | null {
  const rel = path.relative(base, target);
  if (rel === "") {
    return ".";
  }
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

// ---------------------------------------------------------------------------
// Repository & worktree operations
// ---------------------------------------------------------------------------

/** Return the Git top-level directory for cwd, or null if not inside a repo. */
export async function getRepoRoot(cwd: string): Promise<string | null> {
  const res = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (res.returncode !== 0) {
    return null;
  }
  const top = res.stdout.trim();
  return top ? safeRealpath(top) : null;
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  return (await getRepoRoot(cwd)) !== null;
}

/** True when the repository already has at least one commit (HEAD is born). */
async function hasCommit(repoRoot: string): Promise<boolean> {
  return (await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"])).returncode === 0;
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
export async function createWorktree(
  cwd: string,
  worktreeRoot: string,
  branchName: string,
  env: Record<string, string | undefined> = process.env,
): Promise<CreateWorktreeResult> {
  const repoRoot = await getRepoRoot(cwd);
  if (repoRoot === null) {
    throw new Error(`Cannot create worktree: ${cwd} is not inside a Git repository.`);
  }

  const headRes = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (headRes.returncode !== 0) {
    throw new Error(
      `Cannot create a Git worktree because ${repoRoot} has no commits yet (unborn HEAD). ` +
        "Make an initial commit first, or dispatch with use_worktree: false.",
    );
  }
  const baseCommit = normalizeBaseCommit(headRes.stdout);

  const resolvedCwd = safeRealpath(cwd);
  const relSubpath = relativeInside(repoRoot, resolvedCwd) ?? ".";

  await fs.promises.mkdir(path.dirname(worktreeRoot), { recursive: true, mode: PRIVATE_DIR_MODE });
  const res = await runGit(repoRoot, [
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
      await fs.promises.chmod(worktreeRoot, PRIVATE_DIR_MODE);
    } catch {
      // Best-effort: a filesystem without POSIX modes still works.
    }
  }

  const resolvedWorktreeRoot = safeRealpath(worktreeRoot);
  let effectiveCwd =
    relSubpath === "."
      ? resolvedWorktreeRoot
      : safeRealpath(path.join(resolvedWorktreeRoot, relSubpath));
  if (!fs.existsSync(effectiveCwd)) {
    effectiveCwd = resolvedWorktreeRoot;
  }

  const [dirtyCheck, warmup] = await Promise.all([
    runGit(repoRoot, ["status", "--porcelain"]),
    warmupWorktree(repoRoot, resolvedWorktreeRoot, { env }),
  ]);
  const hasUncommittedInSource = dirtyCheck.stdout.trim().length > 0;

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

// ---------------------------------------------------------------------------
// Diff summaries & memoization
// ---------------------------------------------------------------------------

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

/** Pure in-memory cache lookup (never spawns git) for synchronous dashboard projections. */
export function getCachedDiffSummary(
  cwd: string,
  cacheTtlMs: number,
  baseCommit?: string | null,
): DiffSummary | null {
  if (cacheTtlMs <= 0) return null;
  const normalizedBase = normalizeBaseCommit(baseCommit);
  const cacheKey = normalizedBase ? `${cwd}\u0000${normalizedBase}` : cwd;
  const cached = DIFF_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < cacheTtlMs) {
    return cloneDiffSummary(cached.value);
  }
  return null;
}

/** Pure in-memory incremental diff cache lookup (never spawns git). */
export function getCachedIncrementalDiffSummary(
  cwd: string,
  baselineTree: string,
  cacheTtlMs: number,
): IncrementalDiffSummary | null {
  if (!baselineTree || cacheTtlMs <= 0) return null;
  let resolved = cwd;
  try {
    resolved = safeRealpath(cwd);
  } catch {
    // ignore
  }
  const cached =
    INCREMENTAL_CACHE.get(incrementalCacheKey(resolved, baselineTree)) ??
    INCREMENTAL_CACHE.get(incrementalCacheKey(cwd, baselineTree));
  if (cached && Date.now() - cached.at < cacheTtlMs) {
    return cloneDiffSummary(cached.value) as IncrementalDiffSummary;
  }
  return null;
}

/** Number of lines in a small text file, or null for binary/oversized files. */
async function cheapLineCount(absPath: string, maxBytes = 256 * 1024): Promise<number | null> {
  try {
    const stat = await fs.promises.stat(absPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
    const buffer = await fs.promises.readFile(absPath);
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
function parseNumstatOutput(output: string): {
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

/** Shared builder for immutable `baseline..end` tree diffs. */
function buildIncrementalDiffSummary(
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

async function resolveWorktreeBaseRef(
  worktreeRoot: string,
  baseCommit?: string | null,
): Promise<string> {
  const candidate = normalizeBaseCommit(baseCommit);
  if (candidate !== null) {
    const check = await runGit(worktreeRoot, ["cat-file", "-e", `${candidate}^{commit}`]);
    if (check.returncode === 0) {
      return candidate;
    }
  }
  return "HEAD";
}

/**
 * Collect per-file additions/deletions from `git diff --numstat`.
 * `git diff <base>` folds committed (since base), staged, and unstaged changes
 * together. Untracked text files are line-counted cheaply (bounded file size /
 * total scan budget) so brand-new files also show real `+N` counts instead of `+0`.
 */
async function collectChangedFileStats(
  repoRoot: string,
  diffBase = "HEAD",
): Promise<ChangedFileStat[]> {
  let numstat = await runGit(repoRoot, ["diff", "--numstat", diffBase]);
  if (numstat.returncode !== 0) {
    const [unstaged, staged] = await Promise.all([
      runGit(repoRoot, ["diff", "--numstat"]),
      runGit(repoRoot, ["diff", "--cached", "--numstat"]),
    ]);
    numstat = {
      returncode: 0,
      stdout: [unstaged.stdout, staged.stdout].filter(Boolean).join("\n"),
      stderr: "",
    };
  }
  const stats = new Map<string, ChangedFileStat>(
    parseNumstatOutput(numstat.stdout).stats.map((stat) => [stat.path, stat]),
  );

  const untracked = await runGit(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
  let scannedBytes = 0;
  let scannedFiles = 0;
  for (const rawPath of splitLines(untracked.stdout)) {
    if (scannedFiles >= MAX_STAT_UNTRACKED_FILES || scannedBytes >= MAX_STAT_UNTRACKED_BYTES) break;
    const entry = rawPath.trim();
    if (!entry || stats.has(entry)) continue;
    const absPath = path.isAbsolute(entry) ? entry : path.join(repoRoot, entry);
    let size = 0;
    try {
      size = (await fs.promises.stat(absPath)).size;
    } catch {
      continue;
    }
    if (size > 256 * 1024) continue;
    scannedFiles += 1;
    scannedBytes += size;
    const lines = await cheapLineCount(absPath);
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
export async function getDiffSummary(
  cwd: string,
  includeDiff = false,
  maxLines = 250,
  cacheTtlMs = 0,
  baseCommit?: string | null,
): Promise<DiffSummary> {
  const normalizedBase = normalizeBaseCommit(baseCommit);
  const cacheKey = normalizedBase ? `${cwd}\u0000${normalizedBase}` : cwd;
  if (!includeDiff && cacheTtlMs > 0) {
    const cached = DIFF_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.at < cacheTtlMs) {
      return cloneDiffSummary(cached.value);
    }
  }
  const repoRoot = await getRepoRoot(cwd);
  if (repoRoot === null) {
    return { is_git_repo: false, changed_files: [], diff_stat: "" };
  }

  const [statusRes, headBorn] = await Promise.all([
    runGit(repoRoot, ["status", "--porcelain"]),
    hasCommit(repoRoot),
  ]);
  const statusFiles = splitLines(statusRes.stdout)
    .map((line) => line.slice(3).trim())
    .filter((file) => file.length > 0);
  const diffBase = headBorn ? await resolveWorktreeBaseRef(repoRoot, normalizedBase) : "HEAD";

  let diffStat = "";
  const [statRes, changedFileStats] = await Promise.all([
    headBorn
      ? runGit(repoRoot, ["diff", diffBase, "--stat"])
      : runGit(repoRoot, ["diff", "--cached", "--stat"]),
    collectChangedFileStats(repoRoot, diffBase),
  ]);
  diffStat = statRes.stdout.trim();
  if (headBorn && !diffStat && diffBase === "HEAD") {
    diffStat = (await runGit(repoRoot, ["diff", "--stat"])).stdout.trim();
  }
  if (!diffStat && changedFileStats.length > 0) {
    diffStat = syntheticDiffStat(changedFileStats);
  }
  const changedFiles = Array.from(
    new Set([...changedFileStats.map((stat) => stat.path), ...statusFiles]),
  );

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
      ? (await runGit(repoRoot, ["diff", diffBase])).stdout
      : (await runGit(repoRoot, ["diff", "--cached"])).stdout;
    if (!patchText && diffBase === "HEAD") {
      patchText = (await runGit(repoRoot, ["diff"])).stdout;
    }
    Object.assign(result, truncatePatchText(patchText, maxLines));
  }

  return result;
}

// ---------------------------------------------------------------------------
// Incremental workspace snapshots (baseline -> current end tree)
// ---------------------------------------------------------------------------

/**
 * Snapshot the whole workspace (tracked + staged + unstaged + untracked) into a
 * Git tree object **without touching the real index or any working-tree file**.
 *
 * A throwaway `GIT_INDEX_FILE` is seeded from HEAD, then `git add -A` writes the
 * current workspace state into it. The real `.git/index` is never opened by
 * these commands, so concurrent jobs and the user's staged changes are safe.
 */
export async function captureWorkspaceTree(cwd: string): Promise<string | null> {
  const repoRoot = await getRepoRoot(cwd);
  if (repoRoot === null) {
    return null;
  }
  let tempDir: string;
  try {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "brawn-index-"));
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
    const head = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"], 30_000, env);
    if (head.returncode === 0) {
      const readTree = await runGit(repoRoot, ["read-tree", "HEAD"], 30_000, env);
      if (readTree.returncode !== 0) {
        return null;
      }
    }
    // `-A` stages modifications, deletions and untracked files into the temp
    // index only. `.gitignore` is respected, matching what the user can commit.
    const add = await runGit(repoRoot, ["add", "-A"], 120_000, env);
    if (add.returncode !== 0) {
      return null;
    }
    const writeTree = await runGit(repoRoot, ["write-tree"], 30_000, env);
    if (writeTree.returncode !== 0) {
      return null;
    }
    const tree = writeTree.stdout.trim();
    return isGitSha(tree) ? tree : null;
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {
      // Temp dirs are also reclaimed by the OS; never fail a job over this.
    });
  }
}

async function treeExists(repoRoot: string, tree: string): Promise<boolean> {
  if (!isGitSha(tree)) {
    return false;
  }
  return (await runGit(repoRoot, ["cat-file", "-e", `${tree}^{tree}`])).returncode === 0;
}

/** Build a diff summary for an explicit immutable `baseline..end` tree pair. */
async function diffTrees(
  repoRoot: string,
  baselineTree: string,
  endTree: string,
  includeDiff: boolean,
  maxLines: number,
): Promise<IncrementalDiffSummary | null> {
  const [numstat, diffStat, diffRes] = await Promise.all([
    runGit(repoRoot, ["diff", "--numstat", "-M", "--no-ext-diff", baselineTree, endTree]),
    runGit(repoRoot, ["diff", "--stat", "-M", "--no-ext-diff", baselineTree, endTree]),
    includeDiff
      ? runGit(repoRoot, ["diff", "-M", "--no-ext-diff", baselineTree, endTree])
      : Promise.resolve(null),
  ]);
  if (numstat.returncode !== 0) {
    return null;
  }
  return buildIncrementalDiffSummary(
    baselineTree,
    endTree,
    numstat.stdout,
    diffStat.stdout,
    includeDiff && diffRes !== null ? diffRes.stdout : null,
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
export async function getIncrementalDiffSummary(
  cwd: string,
  baselineTree: string,
  includeDiff = false,
  maxLines = 250,
  cacheTtlMs = 0,
): Promise<IncrementalDiffSummary | null> {
  if (!baselineTree) {
    return null;
  }
  const repoRoot = await getRepoRoot(cwd);
  if (repoRoot === null || !(await treeExists(repoRoot, baselineTree))) {
    return null;
  }
  const cacheKey = incrementalCacheKey(repoRoot, baselineTree);
  if (!includeDiff && cacheTtlMs > 0) {
    const cached = INCREMENTAL_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.at < cacheTtlMs) {
      return cloneDiffSummary(cached.value) as IncrementalDiffSummary;
    }
  }

  const endTree = await captureWorkspaceTree(repoRoot);
  if (endTree === null) {
    return null;
  }
  const result = await diffTrees(repoRoot, baselineTree, endTree, includeDiff, maxLines);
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
export async function getTreeRangeDiffSummary(
  cwd: string,
  baselineTree: string,
  endTree: string,
  includeDiff = false,
  maxLines = 250,
): Promise<IncrementalDiffSummary | null> {
  if (!baselineTree || !endTree) {
    return null;
  }
  const repoRoot = await getRepoRoot(cwd);
  if (
    repoRoot === null ||
    !(await treeExists(repoRoot, baselineTree)) ||
    !(await treeExists(repoRoot, endTree))
  ) {
    return null;
  }
  return diffTrees(repoRoot, baselineTree, endTree, includeDiff, maxLines);
}

// ---------------------------------------------------------------------------
// Worktree apply & removal
// ---------------------------------------------------------------------------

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
async function collectWorktreeDiff(
  worktreeRoot: string,
  baseCommit?: string | null,
): Promise<Buffer> {
  // Record intent-to-add for untracked files so `git diff` captures new files.
  const untracked = await runGit(worktreeRoot, ["ls-files", "--others", "--exclude-standard"]);
  const untrackedFiles = splitLines(untracked.stdout).filter((f) => f.trim() !== "");
  if (untrackedFiles.length > 0) {
    await runGit(worktreeRoot, ["add", "-N", "--", ...untrackedFiles]);
  }

  const diffBase = await resolveWorktreeBaseRef(worktreeRoot, baseCommit);
  try {
    const patchRes = await runGitBuffer(worktreeRoot, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--binary",
      diffBase,
    ]);
    return patchRes.stdout;
  } finally {
    if (untrackedFiles.length > 0) {
      await runGit(worktreeRoot, ["reset", "--", ...untrackedFiles]);
    }
  }
}

/** Generate a binary patch from worktreeRoot (incl. worker commits & untracked files) and apply it. */
export async function applyWorktreeToRepo(
  worktreeRoot: string,
  targetRepoRoot: string,
  baseCommit?: string | null,
): Promise<ApplyWorktreeResult> {
  if (!fs.existsSync(worktreeRoot)) {
    return { applied: false, error: `Worktree directory not found: ${worktreeRoot}` };
  }

  const patchBytes = await collectWorktreeDiff(worktreeRoot, baseCommit);

  if (patchBytes.toString("utf8").trim() === "") {
    return { applied: false, message: "No changes found in worktree." };
  }

  const checkRes = await runGitBuffer(targetRepoRoot, ["apply", "--check", "-"], patchBytes);
  if (checkRes.status !== 0) {
    return {
      applied: false,
      error: "Patch conflict detected during git apply --check; target repo left untouched.",
      details: checkRes.stderr.trim(),
    };
  }

  const applyRes = await runGitBuffer(targetRepoRoot, ["apply", "-"], patchBytes);
  if (applyRes.status !== 0) {
    return { applied: false, error: `git apply failed: ${applyRes.stderr.trim()}` };
  }

  invalidateDiffCache(targetRepoRoot);
  const summary = await getDiffSummary(targetRepoRoot, false);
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

const SKIP_REAL_DESCEND_DIRS = new Set([".git", "node_modules", ".venv", "venv"]);

/**
 * Remove a single symlink or Windows NTFS directory junction without ever
 * traversing into or modifying its target directory.
 */
async function detachSymlinkOrJunction(target: string): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(target);
  } catch {
    return;
  }
  if (!stat.isSymbolicLink()) return;
  try {
    await fs.promises.unlink(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return;
    if (code === "EPERM" || code === "EISDIR") {
      // On Windows, NTFS directory junctions / dir symlinks are detached via
      // non-recursive rmdir (RemoveDirectoryW), which removes only the reparse
      // point and never touches the target directory.
      await fs.promises.rmdir(target);
      return;
    }
    throw error;
  }
}

/**
 * Detach symlinks and Windows NTFS junctions inside a worktree before removal
 * so `git worktree remove --force` never fails on junctions or traverses into
 * main-repo targets (e.g. warmed `node_modules`).
 */
async function detachWorktreeSymlinks(
  worktreeRoot: string,
  maxDepth = 6,
): Promise<void> {
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(worktreeRoot);
  } catch {
    return;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return;

  const queue: Array<{ dir: string; depth: number }> = [{ dir: worktreeRoot, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current.dir, entry.name);
      if (entry.isSymbolicLink()) {
        await detachSymlinkOrJunction(fullPath).catch(() => {});
        continue;
      }
      if (entry.name === ".git") continue;

      let isDir = entry.isDirectory();
      if (process.platform === "win32" || (!isDir && !entry.isFile())) {
        // On Windows, confirm via lstat so an NTFS junction/reparse point is
        // always detached and never recursed into.
        try {
          const st = await fs.promises.lstat(fullPath);
          if (st.isSymbolicLink()) {
            await detachSymlinkOrJunction(fullPath).catch(() => {});
            continue;
          }
          isDir = st.isDirectory();
        } catch {
          continue;
        }
      }

      if (isDir && current.depth < maxDepth && !SKIP_REAL_DESCEND_DIRS.has(entry.name)) {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }
}

/**
 * Force-remove a Git worktree and its temporary local branch.
 *
 * `cleaned` is only true when every requested step actually succeeded. A
 * failed `git worktree remove` falls back to a retrying directory removal
 * (Windows antivirus/file sharing can hold a handle briefly) followed by
 * `git worktree prune`; any remaining failure is reported verbatim.
 */
export async function removeWorktree(
  repoRoot: string,
  worktreeRoot: string,
  branchName: string | null = null,
): Promise<RemoveWorktreeResult> {
  const messages: string[] = [];
  let failed = false;
  const resolvedRepoRoot = safeRealpath(repoRoot);
  const resolvedWorktreeRoot = safeRealpath(worktreeRoot);

  if (fs.existsSync(resolvedWorktreeRoot)) {
    if (resolvedWorktreeRoot !== resolvedRepoRoot) {
      await detachWorktreeSymlinks(resolvedWorktreeRoot);
    }
    const tryGitRemove = async (target: string): Promise<GitResult> => {
      const maxAttempts =
        process.platform === "win32" && fs.existsSync(path.join(resolvedWorktreeRoot, ".git"))
          ? 3
          : 1;
      let lastRes: GitResult = { returncode: 1, stdout: "", stderr: "" };
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        lastRes = await runGit(resolvedRepoRoot, ["worktree", "remove", "--force", target]);
        if (lastRes.returncode === 0) return lastRes;
        const msg = `${lastRes.stderr}\n${lastRes.stdout}`;
        if (/not a working tree/i.test(msg) || attempt + 1 >= maxAttempts) {
          return lastRes;
        }
        await new Promise((resolve) => setTimeout(resolve, 75 * (attempt + 1)));
      }
      return lastRes;
    };

    let res = await tryGitRemove(resolvedWorktreeRoot);
    if (res.returncode !== 0 && resolvedWorktreeRoot !== worktreeRoot) {
      const fallbackRes = await tryGitRemove(worktreeRoot);
      if (fallbackRes.returncode === 0) {
        res = fallbackRes;
      }
    }
    if (res.returncode === 0) {
      messages.push(`Removed worktree ${worktreeRoot}`);
    } else {
      const detail = res.stderr.trim() || res.stdout.trim() || "unknown error";
      failed = true;
      messages.push(`Worktree remove failed: ${detail}`);
      try {
        await rmWithRetryAsync(resolvedWorktreeRoot);
        if (fs.existsSync(resolvedWorktreeRoot)) {
          failed = true;
          messages.push(`Worktree directory still exists after removal: ${worktreeRoot}`);
        } else {
          const prune = await runGit(resolvedRepoRoot, ["worktree", "prune"]);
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
    const prune = await runGit(resolvedRepoRoot, ["worktree", "prune"]);
    if (prune.returncode === 0) {
      messages.push("Worktree already absent; pruned metadata.");
    } else {
      failed = true;
      messages.push(`Worktree prune failed: ${prune.stderr.trim() || "unknown error"}`);
    }
  }

  // A failed force-remove can leave user edits inside the checkout. Deleting
  // the branch then would make the only reference unrecoverable.
  if (fs.existsSync(resolvedWorktreeRoot)) {
    messages.push(`Worktree still present: ${worktreeRoot}`);
    return { cleaned: false, messages };
  }

  if (branchName) {
    const bres = await runGit(resolvedRepoRoot, ["branch", "-D", branchName]);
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
    cleaned: !failed && !fs.existsSync(resolvedWorktreeRoot),
    messages,
  };
}
