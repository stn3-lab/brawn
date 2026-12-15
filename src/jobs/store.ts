// Job state store: task directories, atomic `meta.json` IO, index scanning,
// field backfill, and the diff-evidence resolution used by the dashboard and
// task details.
//
// All functions take the owning `JobManagerHost` explicitly. That keeps the
// read/write cache and liveness reconciliation owned by one object while the
// storage logic itself stays testable and free of import cycles.

import * as fs from "node:fs";
import * as path from "node:path";

import * as git_ops from "./git_ops";
import * as git_ops_async from "./git_ops_async";
import * as telemetry from "../telemetry/telemetry";
import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  applyPrivateDirMode,
  applyPrivateFileMode,
  fileStatSig,
} from "../shared/utils";
import {
  ALL_PROJECTS_NAME,
  ALL_PROJECTS_ROOT,
  type Dict,
  type JobManagerHost,
  type MetaCacheEntry,
} from "./types";
import { isDict, parseTimestamp, resolveProjectIdentity } from "./helpers";

// ---------------------------------------------------------------------------
// Atomic meta.json IO
// ---------------------------------------------------------------------------

export function metaPath(host: JobManagerHost, jobId: string): string {
  return path.join(host.jobsDir, jobId, "meta.json");
}

/**
 * Parse a meta.json without re-parsing unchanged files.
 *
 * The dashboard re-reads every job on each poll; meta.json is only written
 * by this process or the executor's own writer, both of which replace the
 * file atomically, so (size, mtime) is a safe freshness key.
 */
export function readMetaFile(host: JobManagerHost, source: string): Dict | null {
  const signature = fileStatSig(source);
  if (!signature) {
    host.metaCache.delete(source);
    return null;
  }
  const cached = host.metaCache.get(source);
  if (cached && cached.size === signature.size && cached.mtimeNs === signature.mtimeNs) {
    // Shallow copy: callers enrich metas (project identity, liveness) in
    // place, and those edits must not leak into the next reader.
    return { ...cached.value };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(source, "utf8"));
  } catch {
    host.metaCache.delete(source);
    return null;
  }
  if (!isDict(raw)) {
    host.metaCache.delete(source);
    return null;
  }
  const entry: MetaCacheEntry = {
    size: signature.size,
    mtimeNs: signature.mtimeNs,
    value: raw,
  };
  host.metaCache.set(source, entry);
  return { ...raw };
}

/** Return meta paths from this manager's state dir, newest names last. */
export function metaSources(host: JobManagerHost): string[] {
  const sources: string[] = [];
  try {
    for (const name of fs.readdirSync(host.jobsDir).sort()) {
      const candidate = path.join(host.jobsDir, name, "meta.json");
      if (fs.existsSync(candidate)) {
        sources.push(candidate);
      }
    }
  } catch {
    // ignore
  }
  return sources;
}

export function saveMeta(host: JobManagerHost, meta: Dict): void {
  if (host.readOnly) {
    throw new Error("JobManager is in read-only mode.");
  }
  const withIdentity = ensureProjectIdentity(meta);
  const jobDir = path.join(host.jobsDir, String(withIdentity.job_id));
  fs.mkdirSync(jobDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  applyPrivateDirMode(jobDir);
  const tmp = path.join(jobDir, "meta.json.tmp");
  fs.writeFileSync(tmp, JSON.stringify(withIdentity, null, 2), {
    encoding: "utf8",
    mode: PRIVATE_FILE_MODE,
  });
  applyPrivateFileMode(tmp);
  const target = path.join(jobDir, "meta.json");
  fs.renameSync(tmp, target);
  applyPrivateFileMode(target);
  host.metaCache.delete(path.join(jobDir, "meta.json"));
}

export function loadMeta(host: JobManagerHost, jobId: string): Dict {
  const target = metaPath(host, jobId);
  if (!fs.existsSync(target)) {
    throw new Error(`Unknown job_id: ${jobId}`);
  }
  const meta = readMetaFile(host, target);
  if (meta === null) {
    throw new Error(`Invalid meta for job_id: ${jobId}`);
  }
  return ensureProjectIdentity(meta);
}

/**
 * Fill in missing `project_root` / `project_name` from cwd/worktree metadata.
 * Mutates and returns the same object.
 */
export function ensureProjectIdentity(meta: Dict): Dict {
  if (!isDict(meta)) {
    return meta;
  }
  const root = meta.project_root;
  const name = meta.project_name;
  if (typeof root === "string" && root.trim()) {
    if (typeof name !== "string" || !name.trim()) {
      meta.project_name = path.basename(root) || root;
    }
    return meta;
  }

  const cwdValue = meta.original_cwd || meta.effective_cwd || "";
  const worktree = isDict(meta.worktree) ? meta.worktree : {};
  const fallbackWorktree: Dict = { ...worktree };
  for (const key of ["repo_root", "repository_root", "original_cwd"]) {
    if (meta[key]) {
      if (fallbackWorktree[key] === undefined) {
        fallbackWorktree[key] = meta[key];
      }
    }
  }
  const [projectRoot, projectName] = resolveProjectIdentity(cwdValue, fallbackWorktree);
  meta.project_root = projectRoot;
  meta.project_name = projectName;
  return meta;
}

// ---------------------------------------------------------------------------
// Index scan
// ---------------------------------------------------------------------------

export function loadAllMetas(host: JobManagerHost): Dict[] {
  const metas: Dict[] = [];
  const seen = new Set<string>();
  for (const source of metaSources(host)) {
    const raw = readMetaFile(host, source);
    if (raw === null) {
      continue;
    }
    if (!raw.job_id) {
      continue;
    }
    const jobId = String(raw.job_id);
    if (seen.has(jobId)) {
      continue;
    }
    seen.add(jobId);
    const hadIdentity = typeof raw.project_root === "string" && Boolean(raw.project_root);
    const meta = ensureProjectIdentity(raw);
    if (!hadIdentity && !host.readOnly) {
      try {
        host._save_meta(meta);
      } catch {
        // ignore
      }
    }
    metas.push(host.reconcileLiveness(meta));
  }
  metas.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
  return metas;
}

/** Compute retry-chain root/attempt metadata for a set of jobs. */
export function jobChainInfo(metas: Dict[]): Record<string, Dict> {
  const byId = new Map<string, Dict>();
  for (const meta of metas) {
    if (meta.job_id) {
      byId.set(meta.job_id, meta);
    }
  }
  const roots: Record<string, string> = {};
  const depths: Record<string, number> = {};
  for (const jobId of byId.keys()) {
    const chain: string[] = [];
    const seen = new Set<string>();
    let current: string | null = jobId;
    while (current && !seen.has(current)) {
      seen.add(current);
      chain.push(current);
      const parent: unknown = byId.get(current)?.parent_job_id;
      current = typeof parent === "string" && byId.has(parent) ? parent : null;
    }
    chain.reverse();
    roots[jobId] = chain[0];
    depths[jobId] = chain.length - 1;
  }

  const counts = new Map<string, number>();
  for (const root of Object.values(roots)) {
    counts.set(root, (counts.get(root) ?? 0) + 1);
  }
  const info: Record<string, Dict> = {};
  for (const [jobId, rootJobId] of Object.entries(roots)) {
    info[jobId] = {
      root_job_id: rootJobId,
      attempt_index: depths[jobId],
      attempt_count: counts.get(rootJobId) ?? 0,
    };
  }
  return info;
}

// ---------------------------------------------------------------------------
// Active project context
// ---------------------------------------------------------------------------

export function loadActiveContext(host: JobManagerHost): Dict | null {
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(host.activeContextPath, "utf8"));
  } catch {
    return null;
  }
  if (!isDict(data)) {
    return null;
  }
  const root = data.project_root;
  if (typeof root !== "string" || !root.trim()) {
    return null;
  }
  const name = data.project_name;
  if (typeof name !== "string" || !name.trim()) {
    data.project_name = root === ALL_PROJECTS_ROOT ? ALL_PROJECTS_NAME : path.basename(root) || root;
  }
  return data;
}

export function saveActiveContext(
  host: JobManagerHost,
  projectRoot: string | null | undefined,
  projectName?: string | null,
  batchId?: string | null,
): Dict | null {
  if (host.readOnly || !projectRoot) {
    return null;
  }
  const root = String(projectRoot);
  let name = projectName;
  if (!name) {
    name = root === ALL_PROJECTS_ROOT ? ALL_PROJECTS_NAME : path.basename(root) || root;
  }
  const payload = {
    project_root: root,
    project_name: name,
    batch_id: batchId ?? null,
    updated_at: host.clock(),
  };
  fs.mkdirSync(host.stateDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  applyPrivateDirMode(host.stateDir);
  const tmp = path.join(host.stateDir, "active_context.json.tmp");
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), {
    encoding: "utf8",
    mode: PRIVATE_FILE_MODE,
  });
  applyPrivateFileMode(tmp);
  fs.renameSync(tmp, host.activeContextPath);
  applyPrivateFileMode(host.activeContextPath);
  return payload;
}

/** Resolve the persisted telemetry for a job, falling back to the meta snapshot. */
export function resolvedTelemetry(meta: Dict, stdoutPath: string): Dict {
  const analysis = telemetry.analyzeStdout(stdoutPath, meta.executor ?? null);
  if (analysis.telemetry.has_data === true || !isDict(meta.telemetry)) {
    return { ...analysis.telemetry };
  }
  // The executor log may be gone (cleanup / restarted host). The snapshot
  // persisted at finalize is still real telemetry, so use it instead of zeros.
  return { ...(meta.telemetry as Dict) };
}

// ---------------------------------------------------------------------------
// Diff resolution (frozen final evidence + live incremental diff)
// ---------------------------------------------------------------------------

/** Finished jobs have a frozen worktree; running ones still move under us. */
export const FINISHED_DIFF_TTL_MS = 60_000;
export const RUNNING_DIFF_TTL_MS = 5_000;

export function safeDiffSummary(cwd: string, includeDiff = false, maxLines = 250, cacheTtlMs = 0): Dict {
  if (!fs.existsSync(cwd)) {
    return {
      is_git_repo: false,
      changed_files: [],
      changed_files_total: 0,
      diff_stat: "",
      message: "Working directory no longer exists",
    };
  }
  return git_ops.getDiffSummary(cwd, includeDiff, maxLines, cacheTtlMs) as Dict;
}

/**
 * Fill in diff evidence persisted in `meta.json` when a live Git diff is empty.
 *
 * The persisted block may be the only surviving record when the workspace or
 * worktree is gone. A live Git diff always wins; this only fills in when Git
 * produced nothing, so a real finished diff is never reported as zero bytes.
 */
export function withPersistedDiffEvidence(diffScope: telemetry.DiffScope, meta: Dict): telemetry.DiffScope {
  if (diffScope.files_changed > 0 || diffScope.insertions > 0 || diffScope.deletions > 0) {
    return diffScope;
  }
  const verification = isDict(meta.verification) ? meta.verification : {};
  const raw = isDict(verification.diff_scope)
    ? verification.diff_scope
    : isDict(meta.diff_scope)
      ? meta.diff_scope
      : null;
  if (raw === null) {
    return diffScope;
  }
  const filesChanged = Math.max(0, Math.trunc(Number(raw.files_changed) || 0));
  const insertions = Math.max(0, Math.trunc(Number(raw.insertions) || 0));
  const deletions = Math.max(0, Math.trunc(Number(raw.deletions) || 0));
  const outside = (Array.isArray(raw.outside_allowed_paths) ? raw.outside_allowed_paths : [])
    .map(String)
    .filter(Boolean);
  if (filesChanged === 0 && insertions === 0 && deletions === 0 && outside.length === 0) {
    return diffScope;
  }
  return {
    files_changed: filesChanged,
    insertions,
    deletions,
    outside_allowed_paths: outside,
  };
}

/**
 * Fill in the cross-engine review linkage persisted in `meta.json` when
 * `computeReview()` finds no live candidate.
 *
 * `computeReview()` is authoritative while the reviewer job exists; the
 * persisted block keeps "who reviewed whom" for archived jobs.
 */
export function withPersistedReview(review: Dict, meta: Dict): Dict {
  if (review.status !== "not_required") {
    return review;
  }
  const verification = isDict(meta.verification) ? meta.verification : {};
  const persisted = isDict(verification.review) ? verification.review : null;
  if (persisted === null) {
    return review;
  }
  const status = typeof persisted.status === "string" ? persisted.status : "";
  if (!status || status === "not_required" || status === "none") {
    return review;
  }
  return {
    status,
    cross_reviewed: persisted.cross_reviewed === true,
    reviewer_job_id: persisted.reviewer_job_id ?? null,
    reviewer_executor: persisted.reviewer_executor ?? null,
    summary: typeof persisted.summary === "string" ? persisted.summary : null,
  };
}

export function workspaceBaselineTree(meta: Dict): string | null {
  const baseline = isDict(meta.workspace_baseline) ? meta.workspace_baseline : null;
  const tree = typeof baseline?.tree === "string" ? baseline.tree.trim() : "";
  return tree || null;
}

export function normalizeFinalDiffSummary(value: unknown): Dict | null {
  if (!isDict(value)) {
    return null;
  }
  const changedFiles = Array.isArray(value.changed_files)
    ? value.changed_files.map((item: unknown) => String(item))
    : [];
  const stats = Array.isArray(value.changed_file_stats)
    ? value.changed_file_stats
        .filter(isDict)
        .map((item: Dict) => ({
          path: String(item.path ?? ""),
          additions: Math.max(0, Math.trunc(Number(item.additions) || 0)),
          deletions: Math.max(0, Math.trunc(Number(item.deletions) || 0)),
        }))
        .filter((item) => item.path)
    : [];
  return {
    is_git_repo: true,
    changed_files: changedFiles,
    changed_files_total:
      Number.isFinite(Number(value.changed_files_total)) && Number(value.changed_files_total) >= 0
        ? Math.trunc(Number(value.changed_files_total))
        : changedFiles.length,
    changed_file_stats: stats,
    insertions: Math.max(0, Math.trunc(Number(value.insertions) || 0)),
    deletions: Math.max(0, Math.trunc(Number(value.deletions) || 0)),
    diff_stat: typeof value.diff_stat === "string" ? value.diff_stat : "",
    baseline_tree: typeof value.baseline_tree === "string" ? value.baseline_tree : undefined,
    end_tree: typeof value.end_tree === "string" ? value.end_tree : undefined,
    captured_at: Number.isFinite(Number(value.captured_at)) ? Number(value.captured_at) : null,
  };
}

/**
 * Resolve the diff shown for a job.
 *
 * Priority:
 *   1. the frozen `final_diff_summary` persisted at finalize time;
 *   2. a live incremental diff against the job's own workspace baseline;
 *   3. the `git diff HEAD` summary for jobs without a workspace baseline.
 */
export function diffSummaryForMeta(
  meta: Dict,
  status: string,
  includeDiff = false,
  maxLines = 250,
  cacheTtlMs = 0,
): Dict {
  const terminal = status !== "" && status !== "running";
  if (terminal) {
    const frozen = normalizeFinalDiffSummary(meta.final_diff_summary);
    if (frozen !== null) {
      if (includeDiff) {
        const cwd = String(meta.effective_cwd ?? "");
        const baseline =
          (typeof frozen.baseline_tree === "string" && frozen.baseline_tree) ||
          workspaceBaselineTree(meta);
        const frozenEndTree =
          typeof frozen.end_tree === "string" && frozen.end_tree ? frozen.end_tree : null;
        let incremental: Dict | null = null;
        if (baseline && frozenEndTree && fs.existsSync(cwd)) {
          // Both trees were frozen at finalize time. Diffing the live workspace
          // here would show post-completion user edits and silently change the
          // task's terminal report on every poll.
          incremental = git_ops.getTreeRangeDiffSummary(
            cwd,
            baseline,
            frozenEndTree,
            true,
            maxLines,
          ) as Dict | null;
        } else if (baseline && fs.existsSync(cwd)) {
          // Frozen summary without an end tree: best-effort fallback.
          incremental = git_ops.getIncrementalDiffSummary(
            cwd,
            baseline,
            true,
            maxLines,
            0,
          ) as Dict | null;
        }
        if (incremental !== null) {
          frozen.diff = incremental.diff;
          frozen.diff_truncated = incremental.diff_truncated;
          frozen.end_tree = incremental.end_tree;
        }
      }
      return frozen;
    }
  }
  const cwd = String(meta.effective_cwd ?? "");
  const baseline = workspaceBaselineTree(meta);
  if (baseline !== null && fs.existsSync(cwd)) {
    const incremental = git_ops.getIncrementalDiffSummary(
      cwd,
      baseline,
      includeDiff,
      maxLines,
      cacheTtlMs,
    );
    if (incremental !== null) {
      return incremental as Dict;
    }
  }
  return safeDiffSummary(cwd, includeDiff, maxLines, cacheTtlMs);
}

async function safeDiffSummaryAsync(
  cwd: string,
  includeDiff = false,
  maxLines = 250,
): Promise<Dict> {
  if (!fs.existsSync(cwd)) {
    return {
      is_git_repo: false,
      changed_files: [],
      changed_files_total: 0,
      diff_stat: "",
      message: "Working directory no longer exists",
    };
  }
  return (await git_ops_async.getDiffSummaryAsync(cwd, includeDiff, maxLines)) as Dict;
}

/** Non-blocking variant of `diffSummaryForMeta` backed by `git_ops_async`. */
export async function diffSummaryForMetaAsync(
  meta: Dict,
  status: string,
  includeDiff = false,
  maxLines = 250,
): Promise<Dict> {
  const terminal = status !== "" && status !== "running";
  if (terminal) {
    const frozen = normalizeFinalDiffSummary(meta.final_diff_summary);
    if (frozen !== null) {
      if (includeDiff) {
        const cwd = String(meta.effective_cwd ?? "");
        const baseline =
          (typeof frozen.baseline_tree === "string" && frozen.baseline_tree) ||
          workspaceBaselineTree(meta);
        const frozenEndTree =
          typeof frozen.end_tree === "string" && frozen.end_tree ? frozen.end_tree : null;
        let incremental: Dict | null = null;
        if (baseline && frozenEndTree && fs.existsSync(cwd)) {
          incremental = (await git_ops_async.getTreeRangeDiffSummaryAsync(
            cwd,
            baseline,
            frozenEndTree,
            true,
            maxLines,
          )) as Dict | null;
        } else if (baseline && fs.existsSync(cwd)) {
          incremental = (await git_ops_async.getIncrementalDiffSummaryAsync(
            cwd,
            baseline,
            true,
            maxLines,
          )) as Dict | null;
        }
        if (incremental !== null) {
          frozen.diff = incremental.diff;
          frozen.diff_truncated = incremental.diff_truncated;
          frozen.end_tree = incremental.end_tree;
        }
      }
      return frozen;
    }
  }
  const cwd = String(meta.effective_cwd ?? "");
  const baseline = workspaceBaselineTree(meta);
  if (baseline !== null && fs.existsSync(cwd)) {
    const incremental = await git_ops_async.getIncrementalDiffSummaryAsync(
      cwd,
      baseline,
      includeDiff,
      maxLines,
    );
    if (incremental !== null) {
      return incremental as Dict;
    }
  }
  return safeDiffSummaryAsync(cwd, includeDiff, maxLines);
}

// ---------------------------------------------------------------------------
// Context-monitor listing
// ---------------------------------------------------------------------------

/** Lightweight job rows for the context monitor, deduplicated by job_id. */
export function listJobsForMonitor(host: JobManagerHost): Dict[] {
  const jobs: Dict[] = [];
  const seen = new Set<string>();
  for (const source of host.metaSources()) {
    let meta: Dict;
    try {
      meta = JSON.parse(fs.readFileSync(source, "utf8"));
    } catch {
      continue;
    }
    if (!isDict(meta)) {
      continue;
    }
    const jobDir = path.dirname(source);
    const jobId =
      typeof meta.job_id === "string" && meta.job_id ? meta.job_id : path.basename(jobDir);
    if (seen.has(jobId)) {
      continue;
    }
    seen.add(jobId);

    let executor =
      typeof meta.executor === "string" && meta.executor
        ? meta.executor
        : jobId.split("-")[0];
    let telemetryData: Dict = {};
    try {
      const stdoutPath =
        typeof meta.stdout_path === "string" && meta.stdout_path
          ? meta.stdout_path
          : path.join(jobDir, "stdout.log");
      telemetryData = telemetry.analyzeStdout(stdoutPath, executor || null).telemetry;
    } catch {
      telemetryData = {};
    }
    const created = parseTimestamp(meta.created_at);
    const started = parseTimestamp(meta.started_at);
    jobs.push({
      job_id: jobId,
      executor,
      project_root: typeof meta.project_root === "string" && meta.project_root ? meta.project_root : null,
      project_name: typeof meta.project_name === "string" ? meta.project_name : "",
      status: typeof meta.status === "string" ? meta.status : "",
      start_epoch: started ?? created,
      telemetry: telemetryData,
    });
  }
  return jobs;
}
