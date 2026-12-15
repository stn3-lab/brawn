// Bounded disk retention and orphan worktree cleanup for job state.
//
// The policy is deliberately conservative: only terminal jobs can be pruned,
// and worktrees are only removed when the owning job explicitly recorded
// `merged` / `cleaned` / `discarded`, or when no job record exists and Git
// proves the checkout has no uncommitted changes and no unmerged commits.

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import * as git_ops from "./git_ops";
import { removeWorktreeAsync, runGitAsync } from "./git_ops_async";
import { isPidAlive } from "../shared/utils";
import type { Dict, DiskUsageSummary, RetentionReport } from "./types";

export type { DiskUsageSummary, RetentionReport };

export const DEFAULT_RETENTION_MAX_JOBS = 120;
export const DEFAULT_RETENTION_MAX_DAYS = 14;
export const DEFAULT_ORPHAN_GRACE_SEC = 24 * 60 * 60;
export const RETENTION_SWEEP_INTERVAL_SEC = 60 * 60;

const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "timed_out",
  "timeout",
  "interrupted",
]);

const REMOVABLE_WORKTREE_STATUSES = new Set(["merged", "cleaned", "discarded"]);
const MAX_SCAN_ENTRIES = 20_000;
const MAX_SCAN_DEPTH = 8;

export interface RetentionPolicy {
  maxJobs: number;
  maxDays: number;
  /** Worktree age required by an automatic sweep. Manual cleanup ignores it. */
  orphanGraceSec: number;
}

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  maxJobs: DEFAULT_RETENTION_MAX_JOBS,
  maxDays: DEFAULT_RETENTION_MAX_DAYS,
  orphanGraceSec: DEFAULT_ORPHAN_GRACE_SEC,
};

export interface RetentionInput {
  jobsDir: string;
  worktreesDir: string;
  /** Optional parsed metas used only as a fallback for classification. */
  metas?: Dict[];
  nowSec: number;
  policy?: Partial<RetentionPolicy>;
  /** User-triggered cleanup ignores the grace window, never the safety audit. */
  immediate?: boolean;
}

export interface StorageInspectionInput {
  jobsDir: string;
  worktreesDir: string;
  metas?: Dict[];
  nowSec: number;
  orphanGraceSec?: number;
}

export interface JobEntry {
  /** Actual directory name under `jobs/`; the only safe deletion key. */
  dirName: string;
  /** Null when meta.json is missing or unreadable. */
  meta: Dict | null;
}

export interface OrphanWorktree {
  jobId: string;
  dir: string;
  meta: Dict | null;
  ageSec: number | null;
}

export interface OrphanInspection {
  candidates: OrphanWorktree[];
  skipped: Array<{ jobId: string; reason: string }>;
}

export function isTerminalJobStatus(value: unknown): boolean {
  return TERMINAL_JOB_STATUSES.has(String(value ?? "").trim().toLowerCase());
}

function positiveInt(value: unknown, fallback: number, maximum: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(maximum, Math.max(1, Math.trunc(parsed)));
}

/** Resolve the retention policy from settings and explicit env overrides. */
export function resolveRetentionPolicy(
  settings: { retention_max_jobs?: unknown; retention_max_days?: unknown } | null | undefined,
  env: Record<string, string | undefined> = {},
): RetentionPolicy {
  const maxJobs = positiveInt(
    env.BRAWN_RETENTION_MAX_JOBS,
    positiveInt(settings?.retention_max_jobs, DEFAULT_RETENTION_MAX_JOBS, 10_000),
    10_000,
  );
  const maxDays = positiveInt(
    env.BRAWN_RETENTION_MAX_DAYS,
    positiveInt(settings?.retention_max_days, DEFAULT_RETENTION_MAX_DAYS, 3_650),
    3_650,
  );
  return { maxJobs, maxDays, orphanGraceSec: DEFAULT_ORPHAN_GRACE_SEC };
}

function isSafeChildName(value: string): boolean {
  return Boolean(value) && !value.includes("\0") && !value.includes("/") && !value.includes("\\") && value !== "." && value !== "..";
}

function pathInside(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  return resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`);
}

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMeta(file: string): Dict | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return isDict(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** Read every job directory and its meta, keyed by the directory entry name. */
export function readRetentionEntries(jobsDir: string): JobEntry[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(jobsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const result: JobEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeChildName(entry.name)) {
      continue;
    }
    result.push({
      dirName: entry.name,
      meta: parseMeta(path.join(jobsDir, entry.name, "meta.json")),
    });
  }
  return result;
}

/** Async variant used by non-blocking doctor storage scans. */
export async function readRetentionEntriesAsync(jobsDir: string): Promise<JobEntry[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(jobsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const result: JobEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeChildName(entry.name)) {
      continue;
    }
    let meta: Dict | null = null;
    try {
      const raw = JSON.parse(
        await fs.promises.readFile(path.join(jobsDir, entry.name, "meta.json"), "utf8"),
      );
      meta = isDict(raw) ? raw : null;
    } catch {
      meta = null;
    }
    result.push({ dirName: entry.name, meta });
  }
  return result;
}

export function readRetentionMetas(jobsDir: string): Dict[] {
  return readRetentionEntries(jobsDir)
    .map((entry) => entry.meta)
    .filter((meta): meta is Dict => meta !== null);
}

export async function readRetentionMetasAsync(jobsDir: string): Promise<Dict[]> {
  return (await readRetentionEntriesAsync(jobsDir))
    .map((entry) => entry.meta)
    .filter((meta): meta is Dict => meta !== null);
}

/** Directory size with entry/depth caps so a huge tree cannot stall a poll. */
export function directoryBytes(target: string): number {
  let total = 0;
  let scanned = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: target, depth: 0 }];
  while (stack.length > 0 && scanned < MAX_SCAN_ENTRIES) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (scanned >= MAX_SCAN_ENTRIES) break;
      scanned += 1;
      const absolute = path.join(current.dir, entry.name);
      try {
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (entry.isDirectory()) {
          if (current.depth < MAX_SCAN_DEPTH) {
            stack.push({ dir: absolute, depth: current.depth + 1 });
          }
          continue;
        }
        if (entry.isFile()) {
          total += fs.lstatSync(absolute).size;
        }
      } catch {
        // A file can disappear while we scan; ignore it.
      }
    }
  }
  return total;
}

/** Async bounded directory walk used by the environment doctor. */
export async function directoryBytesAsync(target: string): Promise<number> {
  let total = 0;
  let scanned = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: target, depth: 0 }];
  while (stack.length > 0 && scanned < MAX_SCAN_ENTRIES) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (scanned >= MAX_SCAN_ENTRIES) break;
      scanned += 1;
      const absolute = path.join(current.dir, entry.name);
      try {
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (entry.isDirectory()) {
          if (current.depth < MAX_SCAN_DEPTH) {
            stack.push({ dir: absolute, depth: current.depth + 1 });
          }
          continue;
        }
        if (entry.isFile()) {
          total += (await fs.promises.lstat(absolute)).size;
        }
      } catch {
        // A file can disappear while we scan; ignore it.
      }
    }
  }
  return total;
}

function jobTimestamp(meta: Dict): number | null {
  for (const key of ["finished_at", "created_at"]) {
    const value = Number(meta[key]);
    if (Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return null;
}

function directoryAgeSec(dir: string, nowSec: number): number | null {
  try {
    const stat = fs.statSync(dir);
    return Math.max(0, nowSec - stat.mtimeMs / 1000);
  } catch {
    return null;
  }
}

function worktreeRoot(meta: Dict): string | null {
  const worktree = isDict(meta.worktree) ? meta.worktree : null;
  const root = worktree?.worktree_root;
  return typeof root === "string" && root.trim() ? root.trim() : null;
}

function hasWorktreeRecord(meta: Dict): boolean {
  return worktreeRoot(meta) !== null;
}

function normalizedWorktreeStatus(meta: Dict): string {
  return String(meta.worktree_status ?? "").trim().toLowerCase();
}

/** Only an explicit merged/cleaned/discarded record may release its worktree. */
function isRemovableWorktreeStatus(meta: Dict): boolean {
  return REMOVABLE_WORKTREE_STATUSES.has(normalizedWorktreeStatus(meta));
}

/**
 * True for every job whose worktree is still unmerged/unknown.
 *
 * This is a hard invariant: the directory may already be gone, but the job's
 * metadata and logs stay until an explicit merge/cleanup marks it safe.
 */
export function isProtectedWorktreeJob(meta: Dict): boolean {
  if (normalizedWorktreeStatus(meta) === "isolated") {
    return true;
  }
  return hasWorktreeRecord(meta) && !isRemovableWorktreeStatus(meta);
}

/** Terminal state plus a live pid means cancellation/finalization is in flight. */
export function isJobProcessAlive(meta: Dict): boolean {
  const pid = Number(meta.pid);
  return Number.isInteger(pid) && pid > 0 && isPidAlive(pid);
}

function repoRootForWorktree(dir: string, meta: Dict | null): string | null {
  const worktree = isDict(meta?.worktree) ? meta!.worktree : null;
  const recorded = worktree?.repo_root;
  if (typeof recorded === "string" && recorded.trim()) {
    return recorded.trim();
  }
  try {
    const content = fs.readFileSync(path.join(dir, ".git"), "utf8");
    const match = /^\s*gitdir:\s*(.+)\s*$/m.exec(content);
    if (!match) {
      return null;
    }
    const gitDir = path.resolve(dir, match[1].trim());
    const marker = `${path.sep}worktrees${path.sep}`;
    const index = gitDir.lastIndexOf(marker);
    if (index <= 0) {
      return null;
    }
    // `/repo/.git/worktrees/<name>` -> `/repo` (not `/repo/.git`).
    return path.dirname(gitDir.slice(0, index));
  } catch {
    return null;
  }
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return {
      ok: (result.status ?? 1) === 0,
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
    };
  } catch (error) {
    return { ok: false, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * A missing job's worktree is only disposable when Git proves it is clean and
 * its HEAD is already contained in the repo's current branch.
 */
function auditOrphanWorktree(dir: string): { safe: boolean; reason: string } {
  const repoRoot = repoRootForWorktree(dir, null);
  if (repoRoot === null) {
    return { safe: false, reason: "repo root unknown" };
  }
  if (!fs.existsSync(path.join(repoRoot, ".git"))) {
    return { safe: false, reason: "repository missing" };
  }
  const status = runGit(dir, ["status", "--porcelain"]);
  if (!status.ok) {
    return { safe: false, reason: "git status failed" };
  }
  if (status.stdout.trim()) {
    return { safe: false, reason: "uncommitted changes" };
  }
  const head = runGit(dir, ["rev-parse", "HEAD"]);
  if (!head.ok || !head.stdout.trim()) {
    return { safe: false, reason: "worktree HEAD unreadable" };
  }
  const branch = runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const mainRef = branch.ok ? branch.stdout.trim() : "";
  const mainCommit = mainRef
    ? runGit(repoRoot, ["rev-parse", mainRef])
    : runGit(repoRoot, ["rev-parse", "HEAD"]);
  if (!mainCommit.ok || !mainCommit.stdout.trim()) {
    return { safe: false, reason: "repository HEAD unreadable" };
  }
  const ancestor = runGit(repoRoot, [
    "merge-base",
    "--is-ancestor",
    head.stdout.trim(),
    mainCommit.stdout.trim(),
  ]);
  if (!ancestor.ok) {
    return { safe: false, reason: "unmerged commits" };
  }
  return { safe: true, reason: "" };
}

function removeDirectory(dir: string): boolean {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // The fallback check below reports the truth.
  }
  try {
    return !fs.existsSync(dir);
  } catch {
    return false;
  }
}

function removeOrphanWorktree(dir: string, meta: Dict | null): boolean {
  const repoRoot = repoRootForWorktree(dir, meta);
  if (repoRoot !== null) {
    try {
      if (fs.existsSync(path.join(repoRoot, ".git"))) {
        // Never delete a branch during retention cleanup: even an "orphan"
        // checkout can still hold the only reference to unmerged work.
        git_ops.removeWorktree(repoRoot, dir, null);
      }
    } catch {
      // The recursive fallback below is authoritative after the safety audit.
    }
  }
  return fs.existsSync(dir) ? removeDirectory(dir) : true;
}

interface OrphanInspectionInput {
  worktreesDir: string;
  entries: JobEntry[];
  nowSec: number;
  orphanGraceSec?: number;
  immediate?: boolean;
}

/**
 * Classify worktree directories by the hard safety contract:
 *   - explicit merged/cleaned/discarded status, or
 *   - no job record plus a clean, fully merged Git checkout.
 * Everything else is preserved and reported as skipped.
 */
export function inspectOrphanWorktrees(input: OrphanInspectionInput): OrphanInspection {
  let names: string[];
  try {
    names = fs.readdirSync(input.worktreesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isSafeChildName(entry.name))
      .map((entry) => entry.name);
  } catch {
    return { candidates: [], skipped: [] };
  }
  const byDir = new Map(input.entries.map((entry) => [entry.dirName, entry.meta]));
  const grace = Math.max(0, Number(input.orphanGraceSec ?? DEFAULT_ORPHAN_GRACE_SEC) || 0);
  const immediate = input.immediate === true;
  const candidates: OrphanWorktree[] = [];
  const skipped: Array<{ jobId: string; reason: string }> = [];

  for (const name of names) {
    const dir = path.join(input.worktreesDir, name);
    const meta = byDir.get(name) ?? null;
    if (meta !== null && isJobProcessAlive(meta)) {
      skipped.push({ jobId: name, reason: "job process still alive" });
      continue;
    }
    if (meta !== null && !isTerminalJobStatus(meta.status)) {
      continue;
    }
    if (meta !== null) {
      if (!isRemovableWorktreeStatus(meta)) {
        skipped.push({ jobId: name, reason: "unmerged isolated worktree" });
        continue;
      }
    } else {
      const audit = auditOrphanWorktree(dir);
      if (!audit.safe) {
        skipped.push({ jobId: name, reason: audit.reason });
        continue;
      }
    }
    const stamp = meta === null ? null : jobTimestamp(meta);
    const ageSec =
      stamp === null ? directoryAgeSec(dir, input.nowSec) : Math.max(0, input.nowSec - stamp);
    if (!immediate && ageSec !== null && ageSec < grace) {
      continue;
    }
    candidates.push({ jobId: name, dir, meta, ageSec });
  }
  return { candidates, skipped };
}

/** Backwards-compatible candidate list for callers that only need removables. */
export function listOrphanWorktrees(input: OrphanInspectionInput): OrphanWorktree[] {
  return inspectOrphanWorktrees(input).candidates;
}

/** Fast, tolerant storage summary used by the doctor and retention UI. */
export function inspectStorage(input: StorageInspectionInput): DiskUsageSummary {
  const entries = readRetentionEntries(input.jobsDir);
  const jobsDirBytes = directoryBytes(input.jobsDir);
  const worktreesDirBytes = directoryBytes(input.worktreesDir);
  const terminalJobCount =
    entries.length > 0
      ? entries.filter((entry) => entry.meta !== null && isTerminalJobStatus(entry.meta.status)).length
      : (input.metas ?? []).filter((meta) => isTerminalJobStatus(meta.status)).length;
  const orphanWorktreeCount = inspectOrphanWorktrees({
    worktreesDir: input.worktreesDir,
    entries,
    nowSec: input.nowSec,
    orphanGraceSec: input.orphanGraceSec ?? DEFAULT_ORPHAN_GRACE_SEC,
  }).candidates.length;
  return {
    jobsDirBytes,
    worktreesDirBytes,
    totalBytes: jobsDirBytes + worktreesDirBytes,
    terminalJobCount,
    orphanWorktreeCount,
  };
}

/** Async, audit-free storage summary for non-blocking doctor polling. */
export async function inspectStorageAsync(input: {
  jobsDir: string;
  worktreesDir: string;
  nowSec: number;
}): Promise<DiskUsageSummary> {
  const entries = await readRetentionEntriesAsync(input.jobsDir);
  const metas = entries
    .map((entry) => entry.meta)
    .filter((meta): meta is Dict => meta !== null);
  const jobsDirBytes = await directoryBytesAsync(input.jobsDir);
  const worktreesDirBytes = await directoryBytesAsync(input.worktreesDir);
  let names: string[] = [];
  try {
    names = (await fs.promises.readdir(input.worktreesDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && isSafeChildName(entry.name))
      .map((entry) => entry.name);
  } catch {
    names = [];
  }
  const byDir = new Map(entries.map((entry) => [entry.dirName, entry.meta]));
  let orphanWorktreeCount = 0;
  for (const name of names) {
    const meta = byDir.get(name) ?? null;
    if (meta === null) {
      orphanWorktreeCount += 1;
    } else if (
      isTerminalJobStatus(meta.status) &&
      !isJobProcessAlive(meta) &&
      isRemovableWorktreeStatus(meta)
    ) {
      orphanWorktreeCount += 1;
    }
  }
  return {
    jobsDirBytes,
    worktreesDirBytes,
    totalBytes: jobsDirBytes + worktreesDirBytes,
    terminalJobCount: metas.filter((meta) => isTerminalJobStatus(meta.status)).length,
    orphanWorktreeCount,
  };
}

/**
 * Run one retention pass.
 *
 * Terminal jobs are pruned when they are older than `maxDays` OR fall outside
 * the newest `maxJobs`. Running/queued/unknown statuses, live pids, and any job
 * with an unmerged/unknown worktree are always preserved. Job deletion always
 * uses the actual directory entry name, never `meta.job_id`.
 */
export function runRetention(input: RetentionInput): RetentionReport {
  const policy: RetentionPolicy = {
    ...DEFAULT_RETENTION_POLICY,
    ...(input.policy ?? {}),
  };
  const entries = readRetentionEntries(input.jobsDir);
  const report: RetentionReport = {
    removedJobs: 0,
    removedWorktrees: 0,
    reclaimedBytes: 0,
    removedJobIds: [],
    removedWorktreeIds: [],
    skippedWorktrees: [],
    errors: [],
  };
  const inspection = inspectOrphanWorktrees({
    worktreesDir: input.worktreesDir,
    entries,
    nowSec: input.nowSec,
    orphanGraceSec: policy.orphanGraceSec,
    immediate: input.immediate === true,
  });
  for (const skipped of inspection.skipped) {
    if (!report.skippedWorktrees.includes(skipped.jobId)) {
      report.skippedWorktrees.push(skipped.jobId);
    }
  }
  for (const orphan of inspection.candidates) {
    const bytes = directoryBytes(orphan.dir);
    if (!pathInside(input.worktreesDir, orphan.dir)) {
      continue;
    }
    if (removeOrphanWorktree(orphan.dir, orphan.meta)) {
      report.removedWorktrees += 1;
      report.reclaimedBytes += bytes;
      report.removedWorktreeIds.push(orphan.jobId);
    } else {
      report.errors.push(`Could not remove orphan worktree ${orphan.jobId}`);
    }
  }

  const terminal = entries
    .filter((entry) => {
      if (entry.meta === null) return false;
      if (!isTerminalJobStatus(entry.meta.status)) return false;
      if (isJobProcessAlive(entry.meta)) return false;
      if (isProtectedWorktreeJob(entry.meta)) return false;
      return true;
    })
    .sort((left, right) => {
      const leftStamp = jobTimestamp(left.meta!) ?? 0;
      const rightStamp = jobTimestamp(right.meta!) ?? 0;
      return rightStamp - leftStamp;
    });
  const maxAgeSec = policy.maxDays * 24 * 60 * 60;
  terminal.forEach((entry, index) => {
    const meta = entry.meta!;
    const stamp = jobTimestamp(meta);
    const ageSec = stamp === null ? null : Math.max(0, input.nowSec - stamp);
    const tooOld = ageSec !== null && ageSec > maxAgeSec;
    const excess = index >= policy.maxJobs;
    if (!tooOld && !excess) {
      return;
    }
    if (!isSafeChildName(entry.dirName)) {
      return;
    }
    const dir = path.join(input.jobsDir, entry.dirName);
    if (!pathInside(input.jobsDir, dir) || !fs.existsSync(dir)) {
      return;
    }
    const bytes = directoryBytes(dir);
    if (removeDirectory(dir)) {
      report.removedJobs += 1;
      report.reclaimedBytes += bytes;
      report.removedJobIds.push(entry.dirName);
    } else {
      report.errors.push(`Could not remove job directory ${entry.dirName}`);
    }
  });

  return report;
}

async function directoryAgeSecAsync(dir: string, nowSec: number): Promise<number | null> {
  try {
    const stat = await fs.promises.stat(dir);
    return Math.max(0, nowSec - stat.mtimeMs / 1000);
  } catch {
    return null;
  }
}

async function auditOrphanWorktreeAsync(dir: string): Promise<{ safe: boolean; reason: string }> {
  const repoRoot = repoRootForWorktree(dir, null);
  if (repoRoot === null) {
    return { safe: false, reason: "repo root unknown" };
  }
  if (!fs.existsSync(path.join(repoRoot, ".git"))) {
    return { safe: false, reason: "repository missing" };
  }
  const status = await runGitAsync(dir, ["status", "--porcelain"], 10_000);
  if (status.returncode !== 0) {
    return { safe: false, reason: "git status failed" };
  }
  if (status.stdout.trim()) {
    return { safe: false, reason: "uncommitted changes" };
  }
  const head = await runGitAsync(dir, ["rev-parse", "HEAD"], 10_000);
  if (head.returncode !== 0 || !head.stdout.trim()) {
    return { safe: false, reason: "worktree HEAD unreadable" };
  }
  const branch = await runGitAsync(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], 10_000);
  const mainRef = branch.returncode === 0 ? branch.stdout.trim() : "";
  const mainCommit = mainRef
    ? await runGitAsync(repoRoot, ["rev-parse", mainRef], 10_000)
    : await runGitAsync(repoRoot, ["rev-parse", "HEAD"], 10_000);
  if (mainCommit.returncode !== 0 || !mainCommit.stdout.trim()) {
    return { safe: false, reason: "repository HEAD unreadable" };
  }
  const ancestor = await runGitAsync(
    repoRoot,
    ["merge-base", "--is-ancestor", head.stdout.trim(), mainCommit.stdout.trim()],
    10_000,
  );
  if (ancestor.returncode !== 0) {
    return { safe: false, reason: "unmerged commits" };
  }
  return { safe: true, reason: "" };
}

async function removeDirectoryAsync(dir: string): Promise<boolean> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // The fallback check below reports the truth.
  }
  try {
    return !fs.existsSync(dir);
  } catch {
    return false;
  }
}

async function removeOrphanWorktreeAsync(dir: string, meta: Dict | null): Promise<boolean> {
  const repoRoot = repoRootForWorktree(dir, meta);
  if (repoRoot !== null) {
    try {
      if (fs.existsSync(path.join(repoRoot, ".git"))) {
        // Never delete a branch during retention cleanup: even an "orphan"
        // checkout can still hold the only reference to unmerged work.
        await removeWorktreeAsync(repoRoot, dir, null);
      }
    } catch {
      // The recursive fallback below is authoritative after the safety audit.
    }
  }
  return fs.existsSync(dir) ? removeDirectoryAsync(dir) : true;
}

async function inspectOrphanWorktreesAsync(
  input: OrphanInspectionInput,
): Promise<OrphanInspection> {
  let names: string[];
  try {
    names = (await fs.promises.readdir(input.worktreesDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && isSafeChildName(entry.name))
      .map((entry) => entry.name);
  } catch {
    return { candidates: [], skipped: [] };
  }
  const byDir = new Map(input.entries.map((entry) => [entry.dirName, entry.meta]));
  const grace = Math.max(0, Number(input.orphanGraceSec ?? DEFAULT_ORPHAN_GRACE_SEC) || 0);
  const immediate = input.immediate === true;
  const candidates: OrphanWorktree[] = [];
  const skipped: Array<{ jobId: string; reason: string }> = [];

  for (const name of names) {
    const dir = path.join(input.worktreesDir, name);
    const meta = byDir.get(name) ?? null;
    if (meta !== null && isJobProcessAlive(meta)) {
      skipped.push({ jobId: name, reason: "job process still alive" });
      continue;
    }
    if (meta !== null && !isTerminalJobStatus(meta.status)) {
      continue;
    }
    if (meta !== null) {
      if (!isRemovableWorktreeStatus(meta)) {
        skipped.push({ jobId: name, reason: "unmerged isolated worktree" });
        continue;
      }
    } else {
      const audit = await auditOrphanWorktreeAsync(dir);
      if (!audit.safe) {
        skipped.push({ jobId: name, reason: audit.reason });
        continue;
      }
    }
    const stamp = meta === null ? null : jobTimestamp(meta);
    const ageSec =
      stamp === null
        ? await directoryAgeSecAsync(dir, input.nowSec)
        : Math.max(0, input.nowSec - stamp);
    if (!immediate && ageSec !== null && ageSec < grace) {
      continue;
    }
    candidates.push({ jobId: name, dir, meta, ageSec });
  }
  return { candidates, skipped };
}

/** Non-blocking variant of `runRetention` using `removeWorktreeAsync` and async Git audits. */
export async function runRetentionAsync(input: RetentionInput): Promise<RetentionReport> {
  const policy: RetentionPolicy = {
    ...DEFAULT_RETENTION_POLICY,
    ...(input.policy ?? {}),
  };
  const entries = await readRetentionEntriesAsync(input.jobsDir);
  const report: RetentionReport = {
    removedJobs: 0,
    removedWorktrees: 0,
    reclaimedBytes: 0,
    removedJobIds: [],
    removedWorktreeIds: [],
    skippedWorktrees: [],
    errors: [],
  };
  const inspection = await inspectOrphanWorktreesAsync({
    worktreesDir: input.worktreesDir,
    entries,
    nowSec: input.nowSec,
    orphanGraceSec: policy.orphanGraceSec,
    immediate: input.immediate === true,
  });
  for (const skipped of inspection.skipped) {
    if (!report.skippedWorktrees.includes(skipped.jobId)) {
      report.skippedWorktrees.push(skipped.jobId);
    }
  }
  for (const orphan of inspection.candidates) {
    const bytes = await directoryBytesAsync(orphan.dir);
    if (!pathInside(input.worktreesDir, orphan.dir)) {
      continue;
    }
    if (await removeOrphanWorktreeAsync(orphan.dir, orphan.meta)) {
      report.removedWorktrees += 1;
      report.reclaimedBytes += bytes;
      report.removedWorktreeIds.push(orphan.jobId);
    } else {
      report.errors.push(`Could not remove orphan worktree ${orphan.jobId}`);
    }
  }

  const terminal = entries
    .filter((entry) => {
      if (entry.meta === null) return false;
      if (!isTerminalJobStatus(entry.meta.status)) return false;
      if (isJobProcessAlive(entry.meta)) return false;
      if (isProtectedWorktreeJob(entry.meta)) return false;
      return true;
    })
    .sort((left, right) => {
      const leftStamp = jobTimestamp(left.meta!) ?? 0;
      const rightStamp = jobTimestamp(right.meta!) ?? 0;
      return rightStamp - leftStamp;
    });
  const maxAgeSec = policy.maxDays * 24 * 60 * 60;
  for (let index = 0; index < terminal.length; index += 1) {
    const entry = terminal[index]!;
    const meta = entry.meta!;
    const stamp = jobTimestamp(meta);
    const ageSec = stamp === null ? null : Math.max(0, input.nowSec - stamp);
    const tooOld = ageSec !== null && ageSec > maxAgeSec;
    const excess = index >= policy.maxJobs;
    if (!tooOld && !excess) {
      continue;
    }
    if (!isSafeChildName(entry.dirName)) {
      continue;
    }
    const dir = path.join(input.jobsDir, entry.dirName);
    if (!pathInside(input.jobsDir, dir) || !fs.existsSync(dir)) {
      continue;
    }
    const bytes = await directoryBytesAsync(dir);
    if (await removeDirectoryAsync(dir)) {
      report.removedJobs += 1;
      report.reclaimedBytes += bytes;
      report.removedJobIds.push(entry.dirName);
    } else {
      report.errors.push(`Could not remove job directory ${entry.dirName}`);
    }
  }

  return report;
}
