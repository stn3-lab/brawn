// Bounded disk retention and orphan worktree cleanup for job state.
//
// The policy is deliberately conservative: only terminal jobs can be pruned,
// and worktrees are only removed when the owning job explicitly recorded
// `merged` / `cleaned` / `discarded`, or when no job record exists and Git
// proves the checkout has no uncommitted changes and no unmerged commits.

import * as fs from "node:fs";
import * as path from "node:path";

import {
  WARM_POOL_DIR_PREFIX,
  isActiveWarmWorktreeDir,
  removeWorktree,
  runGit,
} from "./git_ops";
import { isTaskResolved, resumedParentIdsOf } from "./resolution";
import { TERMINAL_JOB_STATUSES, statusText } from "./status";
import { normalizeConversationId } from "../shared/conversation_id";
import {
  deleteJobMetas,
  getKv,
  listJobRows,
  mutateKv,
} from "../shared/state_db";
import {
  isDict,
  isPidAlive,
  roundHalfEven,
} from "../shared/utils";
import {
  cleanAgyConversations,
  type AgyCleanupOptions,
  type AgyCleanupResult,
} from "./executors/agy_cleanup";
import { extractEarlySessionId } from "../telemetry/parsers/session";
import { analyzeStdout } from "../telemetry/telemetry";
import type { Dict, DiskUsageSummary, RetentionReport } from "./types";

export type { DiskUsageSummary, RetentionReport };

export const DEFAULT_RETENTION_MAX_JOBS = 120;
export const DEFAULT_RETENTION_MAX_DAYS = 14;
export const DEFAULT_ORPHAN_GRACE_SEC = 24 * 60 * 60;
export const RETENTION_SWEEP_INTERVAL_SEC = 60 * 60;
export const GLOBAL_ROLLUP_KEY = "__global__";

const RETENTION_ROLLUP_KV_KEY = "retention_rollups";
const MAX_TRACKED_PRUNED_IDS = 10_000;
const CANONICAL_EXECUTORS = ["dsh", "claude", "codex", "agy"] as const;
type CanonicalExecutor = (typeof CANONICAL_EXECUTORS)[number];

export interface PrunedExecutorTotals {
  tasks: number;
  tokens: number;
}

export interface PrunedConversationRollup {
  job_count: number;
  completed_count: number;
  failed_count: number;
  canceled_count: number;
  input_tokens: number;
  cached_input_tokens: number;
  net_new_input_tokens: number;
  output_tokens: number;
  tool_calls: number;
  cost_usd: number;
  wall_ms?: number;
  resolved_failed_count?: number;
  by_executor?: Partial<Record<CanonicalExecutor, PrunedExecutorTotals>>;
}

/** Unresolved failed/canceled counts after allocated persisted resolutions. */
export function prunedRollupStatusCounts(
  rollup: PrunedConversationRollup | null | undefined,
) {
  const failed = Math.max(0, rollup?.failed_count ?? 0);
  const canceled = Math.max(0, rollup?.canceled_count ?? 0);
  const resolved = Math.max(0, rollup?.resolved_failed_count ?? 0);
  const failedResolved = Math.min(failed, resolved);
  return {
    failed: failed - failedResolved,
    canceled: canceled - Math.min(canceled, Math.max(0, resolved - failedResolved)),
  };
}

/** Merge persisted pruned-job token totals into a live aggregate. */
export function mergeRollupTokens(
  base: {
    input_tokens: number;
    cached_input_tokens: number;
    net_new_input_tokens: number;
    output_tokens: number;
    total_tokens: number;
  },
  rollup: PrunedConversationRollup | null | undefined,
) {
  const extraInput = rollup?.input_tokens ?? 0;
  const extraOutput = rollup?.output_tokens ?? 0;
  const inputTokens = Number(base.input_tokens || 0) + extraInput;
  const cachedInputTokens = Number(base.cached_input_tokens || 0) + (rollup?.cached_input_tokens ?? 0);
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    net_new_input_tokens: Number(base.net_new_input_tokens || 0) + (rollup?.net_new_input_tokens ?? 0),
    output_tokens: Number(base.output_tokens || 0) + extraOutput,
    total_tokens: Number(base.total_tokens || 0) + extraInput + extraOutput,
    cache_hit_rate: inputTokens > 0 ? roundHalfEven(cachedInputTokens / inputTokens, 4) : null,
  };
}

export function rollupExecutorTotals(
  rollup: PrunedConversationRollup | null | undefined,
) {
  return Object.fromEntries(
    CANONICAL_EXECUTORS.map((name) => {
      const extra = rollup?.by_executor?.[name];
      return [name, { tasks: extra?.tasks ?? 0, tokens: extra?.tokens ?? 0 }];
    }),
  ) as Record<CanonicalExecutor, PrunedExecutorTotals>;
}

export interface RetentionRollupStore {
  version: 1;
  conversations: Record<string, PrunedConversationRollup>;
  pruned_job_ids: string[];
}

const REMOVABLE_WORKTREE_STATUSES = new Set(["merged", "cleaned", "discarded"]);
const MAX_SCAN_ENTRIES = 20_000;
const MAX_SCAN_DEPTH = 8;

export interface RetentionPolicy {
  maxJobs: number;
  maxDays: number;
  /** Worktree age required by an automatic sweep. Manual cleanup ignores it. */
  orphanGraceSec: number;
}

const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  maxJobs: DEFAULT_RETENTION_MAX_JOBS,
  maxDays: DEFAULT_RETENTION_MAX_DAYS,
  orphanGraceSec: DEFAULT_ORPHAN_GRACE_SEC,
};

export interface RetentionInput {
  jobsDir: string;
  worktreesDir: string;
  /** Optional state root for persisting pruned rollups (defaults to dirname(jobsDir)). */
  stateDir?: string;
  /** Optional parsed metas used only as a fallback for classification. */
  metas?: Dict[];
  nowSec: number;
  policy?: Partial<RetentionPolicy>;
  /** User-triggered cleanup ignores the grace window, never the safety audit. */
  immediate?: boolean;
  /** Environment forwarded to external session cleaners (e.g. `agy`). */
  env?: Record<string, string | undefined>;
  /** Optional diagnostics logger for cleanup warnings. */
  diagnosticsLog?: { log(category: string, message: string): void } | null;
  /** Injectable `agy` conversation cleaner for unit tests. */
  cleanAgyConversations?: (
    sessionIds: Iterable<string>,
    options?: AgyCleanupOptions,
  ) => Promise<AgyCleanupResult>;
}

export interface StorageInspectionInput {
  jobsDir: string;
  worktreesDir: string;
  metas?: Dict[];
  nowSec: number;
  orphanGraceSec?: number;
  /** Skip per-worktree Git audits for fast non-blocking doctor polling. */
  auditOrphans?: boolean;
}

interface JobEntry {
  /** Actual directory name under `jobs/`; the only safe deletion key. */
  dirName: string;
  /** Null when meta.json is missing or unreadable. */
  meta: Dict | null;
}

interface OrphanWorktree {
  jobId: string;
  dir: string;
  meta: Dict | null;
  ageSec: number | null;
}

interface OrphanInspection {
  candidates: OrphanWorktree[];
  skipped: Array<{ jobId: string; reason: string }>;
}

function isTerminalJobStatus(value: unknown): boolean {
  return TERMINAL_JOB_STATUSES.has(statusText(value));
}

function positiveInt(value: unknown, fallback: number, maximum: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(maximum, Math.max(1, Math.trunc(parsed)))
    : fallback;
}

/** Resolve the retention policy from settings and explicit env overrides. */
export function resolveRetentionPolicy(
  settings: { retention_max_jobs?: unknown; retention_max_days?: unknown } | null | undefined,
  env: Record<string, string | undefined> = {},
): RetentionPolicy {
  return {
    maxJobs: positiveInt(
      env.BRAWN_RETENTION_MAX_JOBS,
      positiveInt(settings?.retention_max_jobs, DEFAULT_RETENTION_MAX_JOBS, 10_000),
      10_000,
    ),
    maxDays: positiveInt(
      env.BRAWN_RETENTION_MAX_DAYS,
      positiveInt(settings?.retention_max_days, DEFAULT_RETENTION_MAX_DAYS, 3_650),
      3_650,
    ),
    orphanGraceSec: DEFAULT_ORPHAN_GRACE_SEC,
  };
}

function isSafeChildName(value: string): boolean {
  return Boolean(value) && !/[\0/\\]/.test(value) && value !== "." && value !== "..";
}

function pathInside(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  return resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`);
}

const nonNegInt = (value: unknown): number => {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
};

const nonNegFloat = (value: unknown): number => {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
};

const isUnsafeObjectKey = (key: string): boolean =>
  key === "__proto__" || key === "constructor" || key === "prototype";

const createEmptyConversationRollup = (): PrunedConversationRollup => ({
  job_count: 0,
  completed_count: 0,
  failed_count: 0,
  canceled_count: 0,
  input_tokens: 0,
  cached_input_tokens: 0,
  net_new_input_tokens: 0,
  output_tokens: 0,
  tool_calls: 0,
  cost_usd: 0,
});

const createEmptyRollupStore = (): RetentionRollupStore => ({
  version: 1,
  conversations: {},
  pruned_job_ids: [],
});

function sanitizeConversationRollup(raw: unknown): PrunedConversationRollup {
  if (!isDict(raw)) return createEmptyConversationRollup();
  const rollup: PrunedConversationRollup = {
    job_count: nonNegInt(raw.job_count),
    completed_count: nonNegInt(raw.completed_count),
    failed_count: nonNegInt(raw.failed_count),
    canceled_count: nonNegInt(raw.canceled_count),
    input_tokens: nonNegInt(raw.input_tokens),
    cached_input_tokens: nonNegInt(raw.cached_input_tokens),
    net_new_input_tokens: nonNegInt(raw.net_new_input_tokens),
    output_tokens: nonNegInt(raw.output_tokens),
    tool_calls: nonNegInt(raw.tool_calls),
    cost_usd: roundHalfEven(nonNegFloat(raw.cost_usd), 6),
  };
  const wallMs = nonNegInt(raw.wall_ms);
  if (wallMs > 0) rollup.wall_ms = wallMs;
  const resolvedFailed = nonNegInt(raw.resolved_failed_count);
  if (resolvedFailed > 0) rollup.resolved_failed_count = resolvedFailed;
  if (isDict(raw.by_executor)) {
    const byExecutor: Partial<Record<CanonicalExecutor, PrunedExecutorTotals>> = {};
    for (const exec of CANONICAL_EXECUTORS) {
      const entry = raw.by_executor[exec];
      if (!isDict(entry)) continue;
      const tasks = nonNegInt(entry.tasks);
      const tokens = nonNegInt(entry.tokens);
      if (tasks > 0 || tokens > 0) byExecutor[exec] = { tasks, tokens };
    }
    if (Object.keys(byExecutor).length > 0) rollup.by_executor = byExecutor;
  }
  return rollup;
}

function sanitizeRollupStore(raw: unknown): RetentionRollupStore {
  if (!isDict(raw)) return createEmptyRollupStore();
  const conversations: Record<string, PrunedConversationRollup> = {};
  if (isDict(raw.conversations)) {
    for (const [key, value] of Object.entries(raw.conversations)) {
      const trimmed = key.trim();
      if (!trimmed || isUnsafeObjectKey(trimmed)) continue;
      const sanitized = sanitizeConversationRollup(value);
      if (sanitized.job_count > 0) conversations[trimmed] = sanitized;
    }
  }
  const seenIds = new Set<string>();
  const prunedJobIds: string[] = [];
  if (Array.isArray(raw.pruned_job_ids)) {
    for (const entry of raw.pruned_job_ids) {
      const id = typeof entry === "string" ? entry.trim() : "";
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      prunedJobIds.push(id);
    }
  }
  return {
    version: 1,
    conversations,
    pruned_job_ids: prunedJobIds.slice(-MAX_TRACKED_PRUNED_IDS),
  };
}

/**
 * Read persisted pruned-job rollups from `kv_store` (`retention_rollups`).
 * Never throws: missing or corrupt state returns a clean empty store.
 */
export function readRetentionRollups(stateDir: string): RetentionRollupStore {
  try {
    return sanitizeRollupStore(getKv(stateDir, RETENTION_ROLLUP_KV_KEY));
  } catch {
    return createEmptyRollupStore();
  }
}

/**
 * Read the pruned rollup for one specific conversation, or `null` when absent.
 * Never falls back to `__global__` and never throws.
 */
export function readConversationRollup(
  stateDir: string,
  conversationId: string | null | undefined,
): PrunedConversationRollup | null {
  const normalized = normalizeConversationId(conversationId);
  if (!normalized) {
    return null;
  }
  const store = readRetentionRollups(stateDir);
  const entry = Object.prototype.hasOwnProperty.call(store.conversations, normalized)
    ? store.conversations[normalized]
    : null;
  return entry && entry.job_count > 0 ? entry : null;
}

interface JobRollupDelta {
  jobKey: string;
  conversationKey: string;
  statusBucket: "completed" | "failed" | "canceled";
  resolvedFailure: boolean;
  executor: CanonicalExecutor | null;
  inputTokens: number;
  cachedInputTokens: number;
  netNewInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  toolCalls: number;
  costUsd: number;
  wallMs: number;
}

function extractJobTelemetry(meta: Dict, dir: string): Dict {
  const explicitPath =
    typeof meta.stdout_path === "string" && meta.stdout_path.trim()
      ? meta.stdout_path.trim()
      : "";
  const stdoutPath =
    explicitPath && fs.existsSync(explicitPath)
      ? explicitPath
      : path.join(dir, "stdout.log");
  try {
    const analysis = analyzeStdout(stdoutPath, meta.executor ?? null);
    if (analysis.telemetry.has_data === true) {
      return { ...analysis.telemetry };
    }
  } catch {
    // Corrupt/unreadable stdout log must never block retention.
  }
  return isDict(meta.telemetry) ? { ...meta.telemetry } : {};
}

function buildJobRollupDelta(
  dirName: string,
  dir: string,
  meta: Dict,
  allMetas: Dict[],
  resumedParents: ReadonlySet<string>,
): JobRollupDelta {
  const conversationKey =
    normalizeConversationId(meta.origin_conversation_id) ?? GLOBAL_ROLLUP_KEY;
  const status = String(meta.status ?? "").trim().toLowerCase();
  const statusBucket: "completed" | "failed" | "canceled" =
    status === "completed"
      ? "completed"
      : status === "canceled" || status === "cancelled"
        ? "canceled"
        : "failed";
  const resolvedFailure =
    statusBucket !== "completed" && isTaskResolved(meta, allMetas, resumedParents);

  const rawExecutor = String(meta.executor ?? "").trim().toLowerCase();
  const executor: CanonicalExecutor | null =
    rawExecutor === "dsh" ||
    rawExecutor === "claude" ||
    rawExecutor === "codex" ||
    rawExecutor === "agy"
      ? rawExecutor
      : null;

  const tele = extractJobTelemetry(meta, dir);
  const inputTokens = nonNegInt(tele.input_tokens);
  const cachedInputTokens = nonNegInt(tele.cached_input_tokens);
  const netNewInputTokens =
    tele.net_new_input_tokens !== undefined && tele.net_new_input_tokens !== null
      ? nonNegInt(tele.net_new_input_tokens)
      : Math.max(0, inputTokens - cachedInputTokens);
  const outputTokens = nonNegInt(tele.output_tokens);
  const totalTokens =
    tele.total_tokens !== undefined && tele.total_tokens !== null
      ? nonNegInt(tele.total_tokens)
      : inputTokens + outputTokens;
  const toolCalls = nonNegInt(tele.tool_calls);
  const costUsd = nonNegFloat(tele.cost_usd ?? meta.cost_usd);

  const createdAt = Number(meta.created_at);
  const finishedAt = Number(meta.finished_at ?? meta.ended_at);
  const wallMs =
    Number.isFinite(createdAt) && Number.isFinite(finishedAt) && finishedAt > createdAt
      ? Math.round(roundHalfEven(finishedAt - createdAt, 1) * 1000)
      : 0;

  return {
    jobKey: dirName,
    conversationKey,
    statusBucket,
    resolvedFailure,
    executor,
    inputTokens,
    cachedInputTokens,
    netNewInputTokens,
    outputTokens,
    totalTokens,
    toolCalls,
    costUsd,
    wallMs,
  };
}

function applyDeltasToStore(
  store: RetentionRollupStore,
  deltas: ReadonlyArray<JobRollupDelta>,
): { changed: boolean } {
  const seen = new Set<string>(store.pruned_job_ids);
  let changed = false;
  for (const delta of deltas) {
    if (seen.has(delta.jobKey)) {
      continue;
    }
    seen.add(delta.jobKey);
    store.pruned_job_ids.push(delta.jobKey);
    const key = delta.conversationKey;
    const target = Object.prototype.hasOwnProperty.call(store.conversations, key)
      ? store.conversations[key]
      : (store.conversations[key] = createEmptyConversationRollup());
    target.job_count += 1;
    if (delta.statusBucket === "completed") {
      target.completed_count += 1;
    } else if (delta.statusBucket === "canceled") {
      target.canceled_count += 1;
    } else {
      target.failed_count += 1;
    }
    if (delta.resolvedFailure) {
      target.resolved_failed_count = (target.resolved_failed_count ?? 0) + 1;
    }
    target.input_tokens += delta.inputTokens;
    target.cached_input_tokens += delta.cachedInputTokens;
    target.net_new_input_tokens += delta.netNewInputTokens;
    target.output_tokens += delta.outputTokens;
    target.tool_calls += delta.toolCalls;
    target.cost_usd = roundHalfEven(target.cost_usd + delta.costUsd, 6);
    if (delta.wallMs > 0) {
      target.wall_ms = (target.wall_ms ?? 0) + delta.wallMs;
    }
    if (delta.executor !== null) {
      if (!target.by_executor) {
        target.by_executor = {};
      }
      const existingExec = target.by_executor[delta.executor] ?? { tasks: 0, tokens: 0 };
      target.by_executor[delta.executor] = {
        tasks: existingExec.tasks + 1,
        tokens: existingExec.tokens + delta.totalTokens,
      };
    }
    changed = true;
  }
  if (store.pruned_job_ids.length > MAX_TRACKED_PRUNED_IDS) {
    store.pruned_job_ids = store.pruned_job_ids.slice(
      store.pruned_job_ids.length - MAX_TRACKED_PRUNED_IDS,
    );
  }
  return { changed };
}

function persistPrunedRollups(
  stateDir: string,
  deltas: ReadonlyArray<JobRollupDelta>,
): { ok: boolean; error?: string } {
  if (deltas.length === 0) return { ok: true };
  try {
    mutateKv(stateDir, RETENTION_ROLLUP_KV_KEY, (current) => {
      const store = sanitizeRollupStore(current);
      const { changed } = applyDeltasToStore(store, deltas);
      return { value: store, changed, result: undefined };
    });
    return { ok: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Could not persist retention rollups: ${detail}` };
  }
}

/** Read persisted jobs from `state_db` plus any unreferenced disk-only dirs under `jobs/`. */
async function readRetentionEntries(stateDir: string, jobsDir: string): Promise<JobEntry[]> {
  const byDir = new Map<string, JobEntry>();
  try {
    for (const row of listJobRows(stateDir)) {
      if (isSafeChildName(row.job_id)) byDir.set(row.job_id, { dirName: row.job_id, meta: row.meta });
    }
  } catch { /* degrade to disk-only scan */ }
  try {
    for (const entry of await fs.promises.readdir(jobsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && isSafeChildName(entry.name) && !byDir.has(entry.name)) {
        byDir.set(entry.name, { dirName: entry.name, meta: null });
      }
    }
  } catch { /* jobsDir absent */ }
  return [...byDir.values()];
}

/** Async bounded directory size walk with entry/depth caps. */
async function directoryBytes(target: string): Promise<number> {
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

async function directoryAgeSec(dir: string, nowSec: number): Promise<number | null> {
  try {
    const stat = await fs.promises.stat(dir);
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
function isProtectedWorktreeJob(meta: Dict): boolean {
  if (normalizedWorktreeStatus(meta) === "isolated") {
    return true;
  }
  return hasWorktreeRecord(meta) && !isRemovableWorktreeStatus(meta);
}

/** Terminal state plus a live pid means cancellation/finalization is in flight. */
function isJobProcessAlive(meta: Dict): boolean {
  const pid = Number(meta.pid);
  return Number.isInteger(pid) && pid > 0 && isPidAlive(pid);
}

function warmPoolDirPid(name: string): number | null {
  if (!name.startsWith(WARM_POOL_DIR_PREFIX)) return null;
  const rest = name.slice(WARM_POOL_DIR_PREFIX.length);
  const dash = rest.indexOf("-");
  if (dash <= 0) return null;
  const raw = rest.slice(0, dash);
  if (/^\d+$/.test(raw)) {
    const pid = Number.parseInt(raw, 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }
  if (/^[0-9a-z]+$/i.test(raw)) {
    const pid = Number.parseInt(raw, 36);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }
  return null;
}

/** Warm-pool slots tracked in memory or owned by a live PID are never orphans. */
function isProtectedWarmWorktree(name: string, dir: string): boolean {
  if (!name.startsWith(WARM_POOL_DIR_PREFIX)) return false;
  if (isActiveWarmWorktreeDir(dir)) return true;
  const pid = warmPoolDirPid(name);
  return pid !== null && isPidAlive(pid);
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

/**
 * A missing job's worktree is only disposable when Git proves it is clean and
 * its HEAD is already contained in the repo's current branch.
 *
 * Dead-PID warm-pool slots (`brawn-warm-<pid>-*`) are created detached and
 * never hold user commits, so a clean warm slot is disposable even after
 * branch history rewrites (rebases/resets).
 */
async function auditOrphanWorktree(
  dir: string,
  options?: { isDeadWarmSlot?: boolean },
): Promise<{ safe: boolean; reason: string }> {
  const repoRoot = repoRootForWorktree(dir, null);
  if (repoRoot === null) {
    return { safe: false, reason: "repo root unknown" };
  }
  if (!fs.existsSync(path.join(repoRoot, ".git"))) {
    return { safe: false, reason: "repository missing" };
  }
  const status = await runGit(dir, ["status", "--porcelain", "--untracked-files=all"], 10_000);
  if (status.returncode !== 0) {
    return { safe: false, reason: "git status failed" };
  }
  if (status.stdout.trim()) {
    return { safe: false, reason: "uncommitted changes" };
  }
  if (options?.isDeadWarmSlot === true) {
    return { safe: true, reason: "" };
  }
  const head = await runGit(dir, ["rev-parse", "HEAD"], 10_000);
  if (head.returncode !== 0 || !head.stdout.trim()) {
    return { safe: false, reason: "worktree HEAD unreadable" };
  }
  const branch = await runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], 10_000);
  const mainRef = branch.returncode === 0 ? branch.stdout.trim() : "";
  const mainCommit = mainRef
    ? await runGit(repoRoot, ["rev-parse", mainRef], 10_000)
    : await runGit(repoRoot, ["rev-parse", "HEAD"], 10_000);
  if (mainCommit.returncode !== 0 || !mainCommit.stdout.trim()) {
    return { safe: false, reason: "repository HEAD unreadable" };
  }
  const ancestor = await runGit(
    repoRoot,
    ["merge-base", "--is-ancestor", head.stdout.trim(), mainCommit.stdout.trim()],
    10_000,
  );
  if (ancestor.returncode !== 0) {
    return { safe: false, reason: "unmerged commits" };
  }
  return { safe: true, reason: "" };
}

async function removeDirectory(dir: string): Promise<boolean> {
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

async function removeOrphanWorktree(dir: string, meta: Dict | null): Promise<boolean> {
  const repoRoot = repoRootForWorktree(dir, meta);
  if (repoRoot !== null) {
    try {
      if (fs.existsSync(path.join(repoRoot, ".git"))) {
        // Never delete a branch during retention cleanup: even an "orphan"
        // checkout can still hold the only reference to unmerged work.
        await removeWorktree(repoRoot, dir, null);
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
  /** Skip per-worktree Git audits and grace checks for fast non-blocking inspection. */
  auditOrphans?: boolean;
}

function selectPrunableJobDirs(
  entries: JobEntry[],
  jobsDir: string,
  policy: RetentionPolicy,
  nowSec: number,
): Array<{ dirName: string; dir: string; meta: Dict }> {
  const terminal = entries
    .filter(
      (entry) =>
        entry.meta !== null &&
        isTerminalJobStatus(entry.meta.status) &&
        !isJobProcessAlive(entry.meta) &&
        !isProtectedWorktreeJob(entry.meta),
    )
    .sort((left, right) => (jobTimestamp(right.meta!) ?? 0) - (jobTimestamp(left.meta!) ?? 0));
  const maxAgeSec = policy.maxDays * 24 * 60 * 60;
  const prunable: Array<{ dirName: string; dir: string; meta: Dict }> = [];
  terminal.forEach((entry, index) => {
    const meta = entry.meta!;
    const stamp = jobTimestamp(meta);
    const tooOld = stamp !== null && Math.max(0, nowSec - stamp) > maxAgeSec;
    if ((!tooOld && index < policy.maxJobs) || !isSafeChildName(entry.dirName)) return;
    const dir = path.join(jobsDir, entry.dirName);
    if (pathInside(jobsDir, dir)) {
      prunable.push({ dirName: entry.dirName, dir, meta });
    }
  });
  return prunable;
}

type OrphanPrecheck =
  | { action: "skip"; reason: string }
  | { action: "ignore" }
  | { action: "audit" }
  | { action: "keep" };

function precheckOrphanMeta(meta: Dict | null): OrphanPrecheck {
  if (meta === null) return { action: "audit" };
  if (isJobProcessAlive(meta)) return { action: "skip", reason: "job process still alive" };
  if (!isTerminalJobStatus(meta.status)) return { action: "ignore" };
  if (!isRemovableWorktreeStatus(meta)) return { action: "skip", reason: "unmerged isolated worktree" };
  return { action: "keep" };
}

/**
 * Classify worktree directories by the hard safety contract:
 *   - explicit merged/cleaned/discarded status, or
 *   - no job record plus a clean, fully merged Git checkout (when auditing).
 * Active/live-PID warm-pool slots are always preserved.
 */
async function inspectOrphanWorktrees(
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
  const auditOrphans = input.auditOrphans !== false;
  const candidates: OrphanWorktree[] = [];
  const skipped: Array<{ jobId: string; reason: string }> = [];

  for (const name of names) {
    const dir = path.join(input.worktreesDir, name);
    if (isProtectedWarmWorktree(name, dir)) continue;
    const meta = byDir.get(name) ?? null;
    const precheck = precheckOrphanMeta(meta);
    if (precheck.action === "skip") {
      skipped.push({ jobId: name, reason: precheck.reason });
      continue;
    }
    if (precheck.action === "ignore") continue;
    if (precheck.action === "audit" && auditOrphans) {
      const audit = await auditOrphanWorktree(dir, {
        isDeadWarmSlot: warmPoolDirPid(name) !== null,
      });
      if (!audit.safe) {
        skipped.push({ jobId: name, reason: audit.reason });
        continue;
      }
    }
    const stamp = meta === null ? null : jobTimestamp(meta);
    const ageSec =
      stamp === null
        ? await directoryAgeSec(dir, input.nowSec)
        : Math.max(0, input.nowSec - stamp);
    if (!immediate && ageSec !== null && ageSec < grace) continue;
    candidates.push({ jobId: name, dir, meta, ageSec });
  }
  return { candidates, skipped };
}

/** Async, tolerant storage summary used by the doctor and retention UI. */
export async function inspectStorage(input: StorageInspectionInput): Promise<DiskUsageSummary> {
  const stateDir = path.dirname(input.jobsDir);
  const [entries, jobsDirBytes, worktreesDirBytes] = await Promise.all([
    readRetentionEntries(stateDir, input.jobsDir),
    directoryBytes(input.jobsDir),
    directoryBytes(input.worktreesDir),
  ]);
  const terminalJobCount =
    entries.length > 0
      ? entries.filter((entry) => entry.meta !== null && isTerminalJobStatus(entry.meta.status)).length
      : (input.metas ?? []).filter((meta) => isTerminalJobStatus(meta.status)).length;
  const orphanWorktreeCount = (
    await inspectOrphanWorktrees({
      worktreesDir: input.worktreesDir,
      entries,
      nowSec: input.nowSec,
      orphanGraceSec: input.orphanGraceSec ?? DEFAULT_ORPHAN_GRACE_SEC,
      auditOrphans: input.auditOrphans,
    })
  ).candidates.length;
  return {
    jobsDirBytes,
    worktreesDirBytes,
    totalBytes: jobsDirBytes + worktreesDirBytes,
    terminalJobCount,
    orphanWorktreeCount,
  };
}

/**
 * Run one retention pass asynchronously using `removeWorktree` and async Git audits.
 *
 * Terminal jobs are pruned when they are older than `maxDays` OR fall outside
 * the newest `maxJobs`. Running/queued/unknown statuses, live pids, and any job
 * with an unmerged/unknown worktree are always preserved. Job deletion always
 * uses the actual directory entry name, never `meta.job_id`.
 */
export async function runRetention(input: RetentionInput): Promise<RetentionReport> {
  const policy: RetentionPolicy = { ...DEFAULT_RETENTION_POLICY, ...(input.policy ?? {}) };
  const stateDir = input.stateDir ?? path.dirname(input.jobsDir);
  const entries = await readRetentionEntries(stateDir, input.jobsDir);
  const report: RetentionReport = {
    removedJobs: 0,
    removedWorktrees: 0,
    reclaimedBytes: 0,
    removedJobIds: [],
    removedWorktreeIds: [],
    skippedWorktrees: [],
    errors: [],
  };
  const inspection = await inspectOrphanWorktrees({
    worktreesDir: input.worktreesDir,
    entries,
    nowSec: input.nowSec,
    orphanGraceSec: policy.orphanGraceSec,
    immediate: input.immediate === true,
  });
  for (const item of inspection.skipped) {
    if (!report.skippedWorktrees.includes(item.jobId)) report.skippedWorktrees.push(item.jobId);
  }
  for (const orphan of inspection.candidates) {
    const bytes = await directoryBytes(orphan.dir);
    if (!pathInside(input.worktreesDir, orphan.dir)) {
      continue;
    }
    if (await removeOrphanWorktree(orphan.dir, orphan.meta)) {
      report.removedWorktrees += 1;
      report.reclaimedBytes += bytes;
      report.removedWorktreeIds.push(orphan.jobId);
    } else {
      report.errors.push(`Could not remove orphan worktree ${orphan.jobId}`);
    }
  }

  const prunable = selectPrunableJobDirs(entries, input.jobsDir, policy, input.nowSec);
  if (prunable.length > 0) {
    const allMetas = entries
      .filter((entry): entry is { dirName: string; meta: Dict } => entry.meta !== null)
      .map((entry) => entry.meta);
    const resumedParents = resumedParentIdsOf(allMetas);
    const deltas = prunable.map(({ dirName, dir, meta }) =>
      buildJobRollupDelta(dirName, dir, meta, allMetas, resumedParents),
    );
    const persisted = persistPrunedRollups(stateDir, deltas);
    if (!persisted.ok && persisted.error) {
      report.errors.push(persisted.error);
    }
    if (persisted.ok) {
      const removedDbIds: string[] = [];
      const prunedAgySessionByDir = new Map<string, string>();
      for (const { dirName, dir, meta } of prunable) {
        const exec = String(meta.executor ?? "").trim().toLowerCase();
        if (exec === "agy") {
          const recorded = typeof meta.session_id === "string" ? meta.session_id.trim() : "";
          const resolved =
            recorded || extractEarlySessionId(path.join(dir, "stdout.log"), "agy") || "";
          if (resolved) {
            prunedAgySessionByDir.set(dirName, resolved);
          }
        }
        const hasDir = fs.existsSync(dir);
        const bytes = hasDir ? await directoryBytes(dir) : 0;
        if (!hasDir || (await removeDirectory(dir))) {
          removedDbIds.push(dirName);
          report.removedJobs += 1;
          report.reclaimedBytes += bytes;
          report.removedJobIds.push(dirName);
        } else {
          report.errors.push(`Could not remove job directory ${dirName}`);
        }
      }
      if (removedDbIds.length > 0) {
        deleteJobMetas(stateDir, removedDbIds);
        const removedSet = new Set(removedDbIds);
        const retainedSessionIds = new Set<string>();
        for (const entry of entries) {
          if (removedSet.has(entry.dirName) || entry.meta === null) continue;
          const sid =
            typeof entry.meta.session_id === "string" ? entry.meta.session_id.trim() : "";
          if (sid) retainedSessionIds.add(sid);
        }
        const agySessionsToClean: string[] = [];
        const seenSessions = new Set<string>();
        for (const dirName of removedDbIds) {
          const sid = prunedAgySessionByDir.get(dirName);
          if (!sid || retainedSessionIds.has(sid) || seenSessions.has(sid)) continue;
          seenSessions.add(sid);
          agySessionsToClean.push(sid);
        }
        if (agySessionsToClean.length > 0) {
          const cleaner = input.cleanAgyConversations ?? cleanAgyConversations;
          try {
            await cleaner(agySessionsToClean, {
              env: input.env,
              stateDir,
              diagnosticsLog: input.diagnosticsLog,
              reason: "retention",
            });
          } catch {
            // Best-effort `agy` session cleanup must never fail retention.
          }
        }
      }
    }
  }

  // Reconcile disk-only orphan log dirs under `jobs/` that have no DB row.
  // Always honor `orphanGraceSec` even on `immediate: true` so an in-flight
  // dispatch that created `jobs/<id>/` before saving its DB row is never deleted.
  const orphanJobGraceSec = Math.max(0, Number(policy.orphanGraceSec) || 0);
  for (const entry of entries) {
    if (entry.meta !== null || !isSafeChildName(entry.dirName)) continue;
    if (report.skippedWorktrees.includes(entry.dirName)) continue;
    const dir = path.join(input.jobsDir, entry.dirName);
    if (!pathInside(input.jobsDir, dir)) continue;
    const ageSec = await directoryAgeSec(dir, input.nowSec);
    if (orphanJobGraceSec > 0 && (ageSec === null || ageSec < orphanJobGraceSec)) continue;
    const bytes = await directoryBytes(dir);
    if (await removeDirectory(dir)) {
      report.removedJobs += 1;
      report.reclaimedBytes += bytes;
      report.removedJobIds.push(entry.dirName);
    } else {
      report.errors.push(`Could not remove orphan job directory ${entry.dirName}`);
    }
  }

  return report;
}
