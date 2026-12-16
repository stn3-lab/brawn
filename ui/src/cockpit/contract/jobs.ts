/**
 * Job-view normalization: files, diff stats, logs and resume chains.
 */

import { BENIGN_SUCCESS_STDERR } from "../../../../shared/benign_stderr";
import { t } from "../../i18n";
import { normalizeOrbState, vendorFrom } from "../../orbs";
import type { OrbState, OrbVendor } from "../../orbs";
import { arr, bool, getNum, getPct, getStamp, hasKeys, mapList, nn, normalizeFailureCode, pick, rec, str, text } from "./schemas";
import type { Json } from "./schemas";
import type { CockpitFailureDiagnostics, CockpitFile } from "./types";

export interface JobView extends CockpitFailureDiagnostics {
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
  outsidePaths: string[];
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
}

export interface FoldedJobChain { root: string; attempts: JobView[]; latest: JobView; attemptCount: number }

export const RUNNING_STATUSES = /running|active|executing|working|in_progress|in-progress|started|queued|pending|dispatching/;
const GIT_STATUS_PREFIX = /^[\sMADRCU?!]{1,3}\s+/;

/** Collapse rename notation (`old => new`, `dir/{a => b}/f`) to the new path. */
function cleanStatPath(rawPath: string): string {
  let value = rawPath.trim().replace(/^"|"$/g, "");
  if (value.includes(" => ")) {
    value = value.replace(/\{([^{}]*) => ([^{}]*)\}/g, "$2");
    if (value.includes(" => ")) value = value.split(" => ").pop() ?? value;
  }
  return value.trim();
}

function normalizeFileEntry(entry: unknown): CockpitFile | null {
  if (typeof entry === "string") {
    let path = entry.trim().replace(GIT_STATUS_PREFIX, "").trim();
    if (!path) return null;
    if (path.includes(" -> ")) path = path.split(" -> ").pop() ?? path;
    path = cleanStatPath(path);
    return path ? { path, additions: 0, deletions: 0, outside: false } : null;
  }
  const file = rec(entry);
  const path = cleanStatPath(text(file, "path", "file", "name"));
  if (!path) return null;
  return {
    path,
    additions: nn(file, "additions", "added", "add", "insertions"),
    deletions: nn(file, "deletions", "deleted", "del", "removed"),
    outside: bool(pick(file, "outside", "outside_allowed_paths")),
  };
}

export function readFileStats(job: Json): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  for (const entry of arr(pick(job, "changed_file_stats", "file_stats"))) {
    const file = normalizeFileEntry(entry);
    if (file) stats.set(file.path, { additions: file.additions, deletions: file.deletions });
  }
  return stats;
}

export function readFiles(
  value: unknown,
  outside: readonly string[],
  stats?: ReadonlyMap<string, { additions: number; deletions: number }>,
): CockpitFile[] {
  return mapList(value, (entry) => {
    const file = normalizeFileEntry(entry);
    if (!file) return null;
    file.outside = file.outside || outside.includes(file.path);
    const stat = stats?.get(file.path);
    if (stat && file.additions === 0 && file.deletions === 0) {
      file.additions = stat.additions;
      file.deletions = stat.deletions;
    }
    return file;
  });
}

export const readDependsOn = (source: Json): string[] =>
  mapList(pick(source, "depends_on", "dependencies"), (dep) =>
    typeof dep === "string" ? dep || null : text(rec(dep), "job_id", "id") || null,
  );

/** Fold known self-healed CLI stderr noise from successful jobs. */
export const filterBenignLogLines = (lines: readonly string[], succeeded: boolean): string[] =>
  succeeded ? lines.filter((line) => !BENIGN_SUCCESS_STDERR.some((pattern) => pattern.test(line))) : [...lines];

export function logLines(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((line) => str(line)).filter(Boolean).slice(-40);
  const raw = str(value);
  return raw ? raw.split(/\r?\n/).filter(Boolean).slice(-40) : [];
}

export function readJob(value: unknown): JobView | null {
  const job = rec(value);
  const id = text(job, "id", "job_id", "task_id", "subtask_id");
  if (!id) return null;
  const status = str(pick(job, "status", "state"), "unknown").toLowerCase();
  const verification = rec(pick(job, "verification", "verification_gate"));
  const telemetry = rec(pick(job, "telemetry", "usage"));
  const logs = rec(job.logs);
  const outside = arr(pick(rec(pick(verification, "diff_scope")), "outside_allowed_paths"))
    .map((p) => str(p))
    .filter(Boolean);
  const reviewRaw = rec(pick(verification, "review"));
  const review = hasKeys(reviewRaw)
    ? {
        status: str(pick(reviewRaw, "status"), "not_required").toLowerCase(),
        crossReviewed: bool(pick(reviewRaw, "cross_reviewed")),
        reviewer: text(reviewRaw, "reviewer_executor"),
        summary: text(reviewRaw, "summary"),
      }
    : null;
  const fileStats = readFileStats(job);
  const files = readFiles(pick(job, "changed_files", "files"), outside, fileStats);
  const seenPaths = new Set(files.map((file) => file.path));
  for (const [path, stat] of fileStats) {
    if (!seenPaths.has(path)) {
      files.push({ path, additions: stat.additions, deletions: stat.deletions, outside: outside.includes(path) });
    }
  }
  const exitCode = getNum(job, "exit_code");
  const succeeded = /(^|_)(done|completed|complete|success|succeeded)($|_)/.test(status) && (exitCode === null || exitCode === 0);
  const rawLogTail = [
    ...logLines(pick(job, "stdout_tail")),
    ...logLines(logs.stdout),
    ...logLines(pick(job, "stderr_tail")),
    ...logLines(logs.stderr),
  ].slice(-40);
  const touchedRaw = pick(job, "failure_touched_files");
  return {
    id,
    parentJobId: text(job, "parent_job_id", "parent_id"),
    rootJobId: text(job, "root_job_id"),
    attemptCount: Math.max(1, getNum(job, "attempt_count") ?? 1),
    attemptIndex: getNum(job, "attempt_index"),
    dependsOn: readDependsOn(job),
    title: text(job, "task_title", "title") || t("cockpit.taskDefault"),
    batchId: text(job, "batch_id"),
    executor: (text(job, "executor", "agent") || "dsh").toLowerCase(),
    vendor: vendorFrom(text(job, "vendor", "executor", "agent")),
    modelProvider: text(job, "model_provider", "provider", "model_vendor"),
    model: text(job, "resolved_model", "model", "model_name"),
    status,
    stage: str(pick(job, "stage")),
    orbState: normalizeOrbState(str(pick(job, "orb_state"))),
    loopHealth: str(pick(job, "loop_health"), "ok").toLowerCase(),
    idleSec: getNum(job, "idle_sec") ?? 0,
    idleState: str(pick(job, "idle_state")).toLowerCase(),
    summary: text(job, "summary", "summary_preview", "last_message", "message"),
    activity: text(job, "activity_label", "activity", "status_text") || (status === "unknown" ? t("cockpit.waitingDispatch") : ""),
    startedAt: getStamp(job, "started_at", "created_at"),
    finishedAt: getStamp(job, "finished_at", "ended_at"),
    diffStat: text(job, "diff_stat"),
    elapsedSec: nn(job, "elapsed_sec"),
    outsidePaths: outside,
    review,
    files,
    logTail: filterBenignLogLines(rawLogTail, succeeded).slice(-40),
    tokens: getNum(telemetry, "total_tokens") ?? (getNum(telemetry, "input_tokens") ?? 0) + (getNum(telemetry, "output_tokens") ?? 0),
    netNewInput: nn(telemetry, "net_new_input_tokens"),
    cachedTokens: nn(telemetry, "cached_input_tokens"),
    inputTokens: nn(telemetry, "input_tokens"),
    toolCalls: nn(telemetry, "tool_calls"),
    turns: getNum(telemetry, "turns") ?? 0,
    cost: getNum(telemetry, "cost_usd"),
    cacheHit: getPct(telemetry, "cache_hit_rate"),
    effectiveCwd: text(job, "effective_cwd", "cwd"),
    projectRoot: text(job, "project_root"),
    sessionId: text(job, "session_id"),
    failure_code: normalizeFailureCode(pick(job, "failure_code")),
    failure_duration_sec: getNum(job, "failure_duration_sec", "elapsed_sec"),
    failure_touched_files: touchedRaw === undefined ? files.length > 0 : bool(touchedRaw),
    failure_detail: text(job, "failure_detail", "failure_reason", "loop_warning_reason") || null,
  };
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
  const explicit = current.rootJobId || job.rootJobId;
  return explicit && byId.has(explicit) ? explicit : current.id;
}

/** Fold every job sharing a parent_job_id chain into one logical node. */
export function foldJobChains(jobs: readonly JobView[]): { chains: FoldedJobChain[]; originalToRoot: Map<string, string> } {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const groups = new Map<string, JobView[]>();
  for (const job of jobs) {
    const root = chainRootFor(job, byId);
    const group = groups.get(root);
    if (group) group.push(job);
    else groups.set(root, [job]);
  }
  const chains: FoldedJobChain[] = [];
  const originalToRoot = new Map<string, string>();
  for (const [root, group] of groups) {
    const attempts = [...group].sort(
      (a, b) => (a.attemptIndex ?? -1) - (b.attemptIndex ?? -1) || (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id),
    );
    const latest = attempts[attempts.length - 1] as JobView;
    const explicit = attempts.reduce((max, item) => Math.max(max, item.attemptCount), 0);
    for (const attempt of attempts) originalToRoot.set(attempt.id, root);
    chains.push({ root, attempts, latest, attemptCount: Math.max(attempts.length, explicit, 1) });
  }
  return { chains, originalToRoot };
}
