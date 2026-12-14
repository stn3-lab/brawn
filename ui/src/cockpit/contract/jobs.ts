/**
 * Job-view normalization: files, diff stats, logs and resume chains.
 *
 * Accepts both the normalized `Job` shape and raw snake_case records.
 */

import { arr, bool, firstText, normalizeFailureCode, num, pct, pick, rec, stamp, str } from "./schemas";
import type { Json } from "./schemas";
import type { CockpitFailureCode, CockpitFile } from "./types";
import type { OrbState } from "../../orbs";
import type { OrbVendor } from "../../orbs";
import { normalizeOrbState } from "../../orbs";
import { t } from "../../i18n";
import { vendorFrom } from "../../orbs";

export interface JobView {
  id: string;
  parentJobId: string;
  rootJobId: string;
  attemptCount: number;
  attemptIndex: number | null;
  dependsOn: string[];
  title: string;
  batchId: string;
  executor: string;
  vendor: OrbVendor;
  modelProvider: string;
  model: string;
  status: string;
  stage: string;
  orbState: OrbState | null;
  loopHealth: string;
  idleSec: number;
  idleState: string;
  summary: string;
  activity: string;
  startedAt: number | null;
  finishedAt: number | null;
  diffStat: string;
  elapsedSec: number;
  exitCode: number | null;
  diffScope: { filesChanged: number; insertions: number; deletions: number; outside: string[] } | null;
  review: { status: string; crossReviewed: boolean; reviewer: string; summary: string } | null;
  files: CockpitFile[];
  logTail: string[];
  tokens: number;
  netNewInput: number;
  cachedTokens: number;
  inputTokens: number;
  toolCalls: number;
  turns: number;
  cost: number | null;
  cacheHit: number | null;
  effectiveCwd: string;
  projectRoot: string;
  sessionId: string;
  failureCode: CockpitFailureCode;
  failureDurationSec: number | null;
  failureTouchedFiles: boolean;
  failureDetail: string | null;
}

export const RUNNING_STATUSES = /running|active|executing|working|in_progress|in-progress|started|queued|pending|dispatching/;

/** Git status prefixes such as ` M `, `?? `, `A  ` that `git status --porcelain` emits. */
export const GIT_STATUS_PREFIX = /^[\sMADRCU?!]{1,3}\s+/;

export function normalizeFileEntry(entry: unknown): { path: string; additions: number; deletions: number; outside: boolean } | null {
  if (typeof entry === "string") {
    let path = entry.trim();
    if (!path) return null;
    path = path.replace(GIT_STATUS_PREFIX, "").trim();
    // Renames arrive as `old -> new`; the UI should reveal the final path.
    const arrow = path.includes(" -> ") ? path.split(" -> ").pop() ?? path : path;
    path = cleanStatPath(arrow.replace(/^"|"$/g, "").trim());
    return path ? { path, additions: 0, deletions: 0, outside: false } : null;
  }
  const file = rec(entry);
  const path = cleanStatPath(firstText(pick(file, "path", "file", "name")));
  if (!path) return null;
  return {
    path,
    additions: Math.max(0, num(pick(file, "additions", "added", "add", "insertions")) ?? 0),
    deletions: Math.max(0, num(pick(file, "deletions", "deleted", "del", "removed")) ?? 0),
    outside: bool(pick(file, "outside", "outside_allowed_paths")),
  };
}

export function readFiles(
  value: unknown,
  outside: readonly string[],
  stats?: ReadonlyMap<string, { additions: number; deletions: number }>,
): CockpitFile[] {
  return arr(value)
    .map((entry) => {
      const file = normalizeFileEntry(entry);
      if (!file) return null;
      file.outside = file.outside || outside.includes(file.path);
      const stat = stats?.get(file.path);
      // String entries (git status lines) carry no counts; fill from numstat.
      if (stat && file.additions === 0 && file.deletions === 0) {
        file.additions = Math.max(0, stat.additions);
        file.deletions = Math.max(0, stat.deletions);
      }
      return file;
    })
    .filter((file): file is CockpitFile => file !== null);
}

/** Collapse rename notation (`old => new`, `dir/{a => b}/f`) to the new path. */
export function cleanStatPath(rawPath: string): string {
  let value = rawPath.trim().replace(/^"|"$/g, "");
  if (value.includes(" => ")) {
    value = value.replace(/\{([^{}]*) => ([^{}]*)\}/g, "$2");
    if (value.includes(" => ")) value = value.split(" => ").pop() ?? value;
  }
  return value.trim();
}

/**
 * Per-file additions/deletions from `changed_file_stats` (preferred) or parsed
 * from a `git diff --stat` body. This is what fixes the `+0 -0` chips.
 */
export function readFileStats(job: Json, diffStat: string): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  const raw = pick(job, "changed_file_stats", "changedFileStats", "file_stats", "fileStats");
  for (const entry of arr(raw)) {
    const file = rec(entry);
    const path = cleanStatPath(firstText(pick(file, "path", "file", "name")));
    if (!path) continue;
    stats.set(path, {
      additions: Math.max(0, num(pick(file, "additions", "added", "add", "insertions")) ?? 0),
      deletions: Math.max(0, num(pick(file, "deletions", "deleted", "del", "removed")) ?? 0),
    });
  }
  if (stats.size === 0 && diffStat) {
    for (const line of diffStat.split(/\r?\n/)) {
      // Example: ` src/app.ts | 12 +++++-----`
      const match = /^\s*(.+?)\s*\|\s*(\d+)\s*([+-]*)\s*$/.exec(line);
      if (!match) continue;
      const path = cleanStatPath(match[1]);
      if (!path || /^\d+\s+files?\s+changed/.test(path)) continue;
      const marks = match[3] ?? "";
      stats.set(path, {
        additions: (marks.match(/\+/g) ?? []).length,
        deletions: (marks.match(/-/g) ?? []).length,
      });
    }
  }
  return stats;
}

export const BENIGN_SUCCESS_LOG: readonly RegExp[] = [
  /codex_core::tools::router:\s*error=unsupported call:?\s*update_plan/i,
  /codex_core::tools::router:\s*error=failed to parse function arguments/i,
  /\[claude-code:unrecognized_model\]/i,
];

/** Fold known self-healed CLI stderr noise from successful jobs. */
export function filterBenignLogLines(lines: readonly string[], succeeded: boolean): string[] {
  if (!succeeded) return [...lines];
  return lines.filter((line) => !BENIGN_SUCCESS_LOG.some((pattern) => pattern.test(line)));
}

export function logLines(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((line) => str(line)).filter(Boolean).slice(-40);
  }
  const text = str(value);
  return text ? text.split(/\r?\n/).filter(Boolean).slice(-40) : [];
}

export function readJob(value: unknown): JobView | null {
  const job = rec(value);
  const id = firstText(pick(job, "id", "job_id", "task_id", "subtask_id"));
  if (!id) return null;
  const status = str(pick(job, "status", "state"), "unknown").toLowerCase();
  const verification = rec(pick(job, "verification", "verification_gate"));
  const telemetry = rec(pick(job, "telemetry", "usage"));
  const logs = rec(job.logs);
  const diffScopeRaw = rec(pick(verification, "diff_scope", "diffScope"));
  const outside = arr(pick(diffScopeRaw, "outside_allowed_paths", "outsideAllowedPaths"))
    .map((path) => str(path))
    .filter(Boolean);
  const diffScopeFiles = num(pick(diffScopeRaw, "files_changed", "filesChanged"));
  const diffScope = diffScopeFiles !== null
    ? {
        filesChanged: diffScopeFiles,
        insertions: num(pick(diffScopeRaw, "insertions", "added")) ?? 0,
        deletions: num(pick(diffScopeRaw, "deletions", "deleted")) ?? 0,
        outside,
      }
    : null;
  const reviewRaw = rec(pick(verification, "review"));
  const reviewStatus = str(pick(reviewRaw, "status"), "not_required").toLowerCase();
  const idleSec = num(pick(job, "idle_sec", "idleSec")) ?? 0;
  const activity = firstText(
    pick(job, "activity_label", "activityLabel", "activity"),
    pick(job, "status_text", "statusText"),
  );
  const review = Object.keys(reviewRaw).length > 0
      ? {
          status: reviewStatus,
          crossReviewed: bool(pick(reviewRaw, "cross_reviewed", "crossReviewed")),
          reviewer: firstText(pick(reviewRaw, "reviewer_executor", "reviewerExecutor")),
          summary: firstText(pick(reviewRaw, "summary")),
        }
      : null;
  const baseFiles = readFiles(pick(job, "changed_files", "changedFiles", "files"), outside);
  const diffStat = firstText(pick(job, "diff_stat", "diffStat"));
  const fileStats = readFileStats(job, diffStat);
  const filesWithStats = readFiles(
    pick(job, "changed_files", "changedFiles", "files"),
    outside,
    fileStats,
  );
  // `changed_file_stats` may be the only file source in slim payloads. Keep
  // those files instead of dropping every chip just because changed_files is
  // absent, which would otherwise surface as empty +0 -0 rows.
  const mergedFiles: CockpitFile[] = [...(filesWithStats.length ? filesWithStats : baseFiles)];
  for (const [path, stat] of fileStats) {
    const existing = mergedFiles.find((file) => file.path === path);
    if (existing) {
      if (existing.additions === 0 && existing.deletions === 0) {
        existing.additions = stat.additions;
        existing.deletions = stat.deletions;
      }
      continue;
    }
    mergedFiles.push({ path, additions: stat.additions, deletions: stat.deletions, outside: outside.includes(path) });
  }
  const exitCode = num(pick(job, "exit_code", "exitCode"));
  const succeeded = /(^|_)(done|completed|complete|success|succeeded)($|_)/.test(status) &&
    (exitCode === null || exitCode === 0);
  const rawLogTail = [
    ...logLines(pick(job, "stdout_tail", "stdoutTail")),
    ...logLines(logs.stdout),
    ...logLines(pick(job, "stderr_tail", "stderrTail")),
    ...logLines(logs.stderr),
  ].slice(-40);
  return {
    id,
    parentJobId: firstText(pick(job, "parent_job_id", "parentJobId", "parent_id", "parentId")),
    rootJobId: firstText(pick(job, "root_job_id", "rootJobId")),
    attemptCount: Math.max(1, num(pick(job, "attempt_count", "attemptCount")) ?? 1),
    attemptIndex: num(pick(job, "attempt_index", "attemptIndex")),
    dependsOn: arr(pick(job, "depends_on", "dependsOn", "dependencies"))
      .map((dependency) => {
        if (typeof dependency === "string") return dependency;
        return firstText(pick(rec(dependency), "job_id", "jobId", "id"));
      })
      .filter(Boolean),
    title: firstText(pick(job, "task_title", "taskTitle", "title"), t("cockpit.taskDefault")),
    batchId: firstText(pick(job, "batch_id", "batchId")),
    executor: (str(pick(job, "executor", "agent")) || "dsh").toLowerCase(),
    vendor: vendorFrom(str(pick(job, "vendor", "executor", "agent"))),
    modelProvider: firstText(pick(job, "model_provider", "modelProvider", "provider", "model_vendor")),
    model: firstText(pick(job, "resolved_model", "resolvedModel", "model", "model_name")),
    status,
    stage: str(pick(job, "stage"), ""),
    orbState: normalizeOrbState(str(pick(job, "orb_state", "orbState"))),
    loopHealth: str(pick(job, "loop_health", "loopHealth"), "ok").toLowerCase(),
    idleSec,
    idleState: str(pick(job, "idle_state", "idleState"), "").toLowerCase(),
    summary: firstText(
      pick(job, "summary", "summary_preview", "summaryPreview", "last_message", "lastMessage", "message"),
    ),
    activity:
      activity ||
      (status === "unknown" ? t("cockpit.waitingDispatch") : ""),
    startedAt: stamp(pick(job, "started_at", "startedAt", "created_at", "createdAt")),
    finishedAt: stamp(pick(job, "finished_at", "finishedAt", "ended_at", "endedAt")),
    diffStat,
    elapsedSec: Math.max(0, num(pick(job, "elapsed_sec", "elapsedSec")) ?? 0),
    exitCode,
    diffScope,
    review,
    files: mergedFiles,
    logTail: filterBenignLogLines(rawLogTail, succeeded).slice(-40),
    tokens:
      num(pick(telemetry, "total_tokens", "totalTokens")) ??
      (num(pick(telemetry, "input_tokens", "inputTokens")) ?? 0) +
        (num(pick(telemetry, "output_tokens", "outputTokens")) ?? 0),
    netNewInput: Math.max(0, num(pick(telemetry, "net_new_input_tokens", "netNewInputTokens")) ?? 0),
    cachedTokens: Math.max(0, num(pick(telemetry, "cached_input_tokens", "cachedInputTokens")) ?? 0),
    inputTokens: Math.max(0, num(pick(telemetry, "input_tokens", "inputTokens")) ?? 0),
    toolCalls: Math.max(0, num(pick(telemetry, "tool_calls", "toolCalls")) ?? 0),
    turns: num(pick(telemetry, "turns")) ?? 0,
    cost: num(pick(telemetry, "cost_usd", "costUsd")),
    cacheHit: pct(pick(telemetry, "cache_hit_rate", "cacheHitRate")),
    effectiveCwd: firstText(pick(job, "effective_cwd", "effectiveCwd", "cwd")),
    projectRoot: firstText(pick(job, "project_root", "projectRoot")),
    sessionId: firstText(pick(job, "session_id", "sessionId")),
    failureCode: normalizeFailureCode(pick(job, "failure_code", "failureCode")),
    failureDurationSec:
      num(pick(job, "failure_duration_sec", "failureDurationSec")) ??
      (num(pick(job, "elapsed_sec", "elapsedSec")) ?? null),
    failureTouchedFiles:
      pick(job, "failure_touched_files", "failureTouchedFiles") === undefined
        ? mergedFiles.length > 0
        : bool(pick(job, "failure_touched_files", "failureTouchedFiles")),
    failureDetail: firstText(pick(job, "failure_detail", "failureDetail", "failure_reason", "loop_warning_reason")) || null,
  };
}

export interface FoldedJobChain {
  root: string;
  attempts: JobView[];
  latest: JobView;
  attemptCount: number;
}

export function chainRootFor(job: JobView, byId: ReadonlyMap<string, JobView>): string {
  let current = job;
  const seen = new Set<string>([job.id]);
  while (current.parentJobId && !seen.has(current.parentJobId)) {
    const parent = byId.get(current.parentJobId);
    if (!parent) break;
    seen.add(parent.id);
    current = parent;
  }
  // A complete parent chain wins; root_job_id is the fallback for payloads that
  // carry only the explicit root (partial job windows).
  const explicit = current.rootJobId || job.rootJobId;
  return explicit && byId.has(explicit) ? explicit : current.id;
}

export function sortAttempts(attempts: readonly JobView[]): JobView[] {
  return [...attempts].sort((left, right) => {
    const leftIndex = left.attemptIndex ?? -1;
    const rightIndex = right.attemptIndex ?? -1;
    if (leftIndex !== rightIndex) return leftIndex - rightIndex;
    const createdDiff = (left.startedAt ?? 0) - (right.startedAt ?? 0);
    if (createdDiff !== 0) return createdDiff;
    return left.id.localeCompare(right.id);
  });
}

/**
 * Fold every job sharing a parent_job_id chain into one logical node. The
 * latest round supplies the visible status/executor/output, while all rounds
 * remain available for the detail panel.
 */
export function foldJobChains(jobs: readonly JobView[]): {
  chains: FoldedJobChain[];
  originalToRoot: Map<string, string>;
} {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const groups = new Map<string, JobView[]>();
  for (const job of jobs) {
    const root = chainRootFor(job, byId);
    const group = groups.get(root) ?? [];
    group.push(job);
    groups.set(root, group);
  }
  const chains: FoldedJobChain[] = [];
  const originalToRoot = new Map<string, string>();
  for (const [root, group] of groups) {
    const attempts = sortAttempts(group);
    const latest = attempts[attempts.length - 1] as JobView;
    const explicit = attempts.reduce((maximum, attempt) => Math.max(maximum, attempt.attemptCount), 0);
    for (const attempt of attempts) originalToRoot.set(attempt.id, root);
    chains.push({
      root,
      attempts,
      latest,
      attemptCount: Math.max(attempts.length, explicit, 1),
    });
  }
  return { chains, originalToRoot };
}
