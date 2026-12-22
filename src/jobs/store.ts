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
import * as telemetry from "../telemetry/telemetry";
import { atomicWriteJson } from "../shared/utils";
import {
  ALL_PROJECTS_NAME,
  ALL_PROJECTS_ROOT,
  type Dict,
  type JobManagerHost,
  type JobMetaIndex,
  type JobMetaIndexEntry,
} from "./types";
import { isDict, resolveProjectIdentity } from "./helpers";

interface FileSig { size: number; mtimeNs: bigint; ctimeNs: bigint; ino: bigint }
interface DirSig { mtimeNs: bigint; ctimeNs: bigint; nlink: bigint; size: bigint }

export function createJobMetaIndex(): JobMetaIndex {
  return {
    entries: new Map(),
    activeJobIds: new Set(),
    pendingDirs: new Set(),
    dirSig: null,
    seeded: false,
    includesLegacy: false,
    dirty: false,
    disposed: false,
    watcher: null,
  };
}

function statFileSig(filePath: string): FileSig | null {
  try {
    const s = fs.statSync(filePath, { bigint: true });
    return s.isFile() ? { size: Number(s.size), mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs, ino: s.ino } : null;
  } catch {
    return null;
  }
}

function statDirSig(dirPath: string): DirSig | null {
  try {
    const s = fs.statSync(dirPath, { bigint: true });
    return s.isDirectory() ? { mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs, nlink: s.nlink, size: s.size } : null;
  } catch {
    return null;
  }
}

const sameFileSig = (a: FileSig, b: FileSig): boolean =>
  a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.ino === b.ino;

const sameDirSig = (a: DirSig | null, b: DirSig | null): boolean =>
  a !== null && b !== null && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink && a.size === b.size;

const isRunningStatus = (value: unknown): boolean =>
  String(value ?? "").trim().toLowerCase() === "running";

function ensureJobsDirWatcher(host: JobManagerHost): void {
  const index = host.metaIndex;
  const watchAllowed =
    host.watchJobsDir ||
    host.env.BRAWN_WATCH_JOBS_DIR === "1" ||
    !(host.env.VITEST || process.env.VITEST);
  if (index.disposed || index.watcher !== null || !watchAllowed) return;
  try {
    const watcher = fs.watch(host.jobsDir, { persistent: false }, () => { index.dirty = true; });
    watcher.unref?.();
    watcher.on("error", () => {
      index.dirty = true;
      if (index.watcher === watcher) index.watcher = null;
      try { watcher.close(); } catch { /* ignore */ }
    });
    index.watcher = watcher;
  } catch {
    // Missing or unwatchable jobsDir falls back cleanly to stat-mtime freshness checks.
  }
}

export function disposeJobMetaIndex(host: JobManagerHost): void {
  host.metaIndex.disposed = true;
  const watcher = host.metaIndex.watcher;
  if (watcher === null) return;
  host.metaIndex.watcher = null;
  try { watcher.close(); } catch { /* ignore */ }
}

function upsertIndexEntry(
  host: JobManagerHost,
  jobName: string,
  jobDir: string,
  source: string,
  primary: boolean,
  sig: FileSig,
  value: Dict,
): void {
  const entry: JobMetaIndexEntry = { jobDir, jobName, source, primary, ...sig, value };
  host.metaIndex.entries.set(jobName, entry);
  host.metaIndex.pendingDirs.delete(jobName);
  host.metaCache.set(source, { size: sig.size, mtimeNs: sig.mtimeNs, value });
  if (primary && isRunningStatus(value.status)) host.metaIndex.activeJobIds.add(jobName);
  else host.metaIndex.activeJobIds.delete(jobName);
}

export function evictJobIndexEntries(host: JobManagerHost, dirNames: readonly string[]): void {
  const index = host.metaIndex;
  for (const name of dirNames) {
    const existing = index.entries.get(name);
    if (existing) {
      host.metaCache.delete(existing.source);
      index.entries.delete(name);
    }
    host.metaCache.delete(path.join(host.jobsDir, name, "meta.json"));
    index.activeJobIds.delete(name);
    index.pendingDirs.delete(name);
  }
  if (index.seeded) index.dirSig = statDirSig(host.jobsDir);
}

function parseJsonDict(source: string): Dict | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(source, "utf8"));
    return isDict(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function metaPath(host: JobManagerHost, jobId: string): string {
  return path.join(host.jobsDir, jobId, "meta.json");
}

export function metaSources(host: JobManagerHost): string[] {
  syncJobIndex(host, false);
  return [...host.metaIndex.entries.values()]
    .filter((entry) => entry.primary)
    .map((entry) => entry.source)
    .sort();
}

export function saveMeta(host: JobManagerHost, meta: Dict): void {
  if (host.readOnly) throw new Error("JobManager is in read-only mode.");
  const withIdentity = ensureProjectIdentity(meta);
  const jobId = String(withIdentity.job_id);
  const target = metaPath(host, jobId);
  atomicWriteJson(target, withIdentity);
  const sig = statFileSig(target);
  if (!sig) {
    evictJobIndexEntries(host, [jobId]);
    return;
  }
  upsertIndexEntry(host, jobId, path.dirname(target), target, true, sig, structuredClone(withIdentity));
  if (host.metaIndex.seeded) host.metaIndex.dirSig = statDirSig(host.jobsDir);
}

export function loadMeta(host: JobManagerHost, jobId: string): Dict {
  const target = metaPath(host, jobId);
  const sig = statFileSig(target);
  if (!sig) {
    evictJobIndexEntries(host, [jobId]);
    throw new Error(`Unknown job_id: ${jobId}`);
  }
  const cached = host.metaIndex.entries.get(jobId);
  if (cached && cached.source === target && sameFileSig(cached, sig)) {
    return structuredClone(cached.value);
  }
  const raw = parseJsonDict(target);
  if (raw === null) {
    evictJobIndexEntries(host, [jobId]);
    throw new Error(`Invalid meta for job_id: ${jobId}`);
  }
  const normalized = ensureProjectIdentity(raw);
  upsertIndexEntry(host, jobId, path.dirname(target), target, true, sig, normalized);
  return structuredClone(normalized);
}

export function ensureProjectIdentity(meta: Dict): Dict {
  if (!isDict(meta)) return meta;
  if (typeof meta.project_root === "string" && meta.project_root.trim()) {
    if (typeof meta.project_name !== "string" || !meta.project_name.trim()) {
      meta.project_name = path.basename(meta.project_root) || meta.project_root;
    }
    return meta;
  }
  const fallbackWorktree: Dict = { ...(isDict(meta.worktree) ? meta.worktree : {}) };
  for (const key of ["repo_root", "repository_root", "original_cwd"]) {
    if (meta[key] && fallbackWorktree[key] === undefined) fallbackWorktree[key] = meta[key];
  }
  const [projectRoot, projectName] = resolveProjectIdentity(
    meta.original_cwd || meta.effective_cwd || "",
    fallbackWorktree,
  );
  meta.project_root = projectRoot;
  meta.project_name = projectName;
  return meta;
}

function normalizeAndIndexDiskEntry(
  host: JobManagerHost,
  jobName: string,
  jobDir: string,
  source: string,
  primary: boolean,
  sig: FileSig,
): void {
  const raw = parseJsonDict(source);
  if (raw === null || Object.keys(raw).length === 0) {
    evictJobIndexEntries(host, [jobName]);
    if (statDirSig(jobDir) !== null) host.metaIndex.pendingDirs.add(jobName);
    return;
  }
  if (primary && raw.job_id) {
    const hadIdentity = typeof raw.project_root === "string" && Boolean(raw.project_root);
    ensureProjectIdentity(raw);
    if (!hadIdentity && !host.readOnly) {
      try { host.saveMeta(raw); return; } catch { /* fall through */ }
    }
  }
  upsertIndexEntry(host, jobName, jobDir, source, primary, sig, raw);
}

function probeJobDirEntry(host: JobManagerHost, jobName: string, includeLegacy: boolean): void {
  const index = host.metaIndex;
  const jobDir = path.join(host.jobsDir, jobName);
  const primaryPath = path.join(jobDir, "meta.json");
  let sig = statFileSig(primaryPath);
  const primary = sig !== null;
  let source = primary ? primaryPath : "";
  if (!primary && includeLegacy) {
    const legacyPath = path.join(jobDir, "job.json");
    sig = statFileSig(legacyPath);
    if (sig) source = legacyPath;
  }
  if (!source || !sig) {
    evictJobIndexEntries(host, [jobName]);
    if (statDirSig(jobDir) !== null) index.pendingDirs.add(jobName);
    return;
  }
  const existing = index.entries.get(jobName);
  if (existing && existing.source === source && sameFileSig(existing, sig)) {
    index.pendingDirs.delete(jobName);
    return;
  }
  normalizeAndIndexDiskEntry(host, jobName, jobDir, source, primary, sig);
}

function syncJobIndex(host: JobManagerHost, includeLegacy: boolean): void {
  ensureJobsDirWatcher(host);
  const index = host.metaIndex;
  const currentDirSig = statDirSig(host.jobsDir);
  if (!currentDirSig) {
    index.entries.clear();
    index.activeJobIds.clear();
    index.pendingDirs.clear();
    host.metaCache.clear();
    index.dirSig = null;
    index.seeded = index.includesLegacy = index.dirty = false;
    return;
  }
  const needsFullScan =
    !index.seeded ||
    index.dirty ||
    (includeLegacy && !index.includesLegacy) ||
    !sameDirSig(index.dirSig, currentDirSig);
  if (!needsFullScan) {
    for (const [jobName, entry] of [...index.entries.entries()]) {
      const sig = statFileSig(entry.source);
      if (!sig) {
        evictJobIndexEntries(host, [jobName]);
        if (statDirSig(entry.jobDir) !== null) index.pendingDirs.add(jobName);
      } else if (!sameFileSig(entry, sig)) {
        normalizeAndIndexDiskEntry(host, jobName, entry.jobDir, entry.source, entry.primary, sig);
      }
    }
    for (const jobName of [...index.pendingDirs]) {
      probeJobDirEntry(host, jobName, includeLegacy);
    }
    return;
  }
  let names: string[];
  try { names = fs.readdirSync(host.jobsDir).sort(); } catch { return; }
  const present = new Set(names);
  for (const jobName of [...index.entries.keys()]) {
    if (!present.has(jobName)) evictJobIndexEntries(host, [jobName]);
  }
  for (const jobName of [...index.pendingDirs]) {
    if (!present.has(jobName)) index.pendingDirs.delete(jobName);
  }
  for (const jobName of names) {
    probeJobDirEntry(host, jobName, includeLegacy);
  }
  index.dirSig = statDirSig(host.jobsDir) ?? currentDirSig;
  index.seeded = true;
  index.dirty = false;
  index.includesLegacy = index.includesLegacy || includeLegacy;
}

function collectDashboardMetas(host: JobManagerHost): Dict[] {
  const metas: Dict[] = [];
  const seen = new Set<string>();
  const active = host.metaIndex.activeJobIds;
  for (const entry of host.metaIndex.entries.values()) {
    if (!entry.primary || !entry.value.job_id) continue;
    const jobId = String(entry.value.job_id);
    if (seen.has(jobId)) continue;
    seen.add(jobId);
    let meta = structuredClone(entry.value);
    if (active.has(entry.jobName)) meta = host.reconcileLiveness(meta);
    metas.push(meta);
  }
  return metas.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
}

export function loadAllMetas(host: JobManagerHost): Dict[] {
  syncJobIndex(host, false);
  return collectDashboardMetas(host);
}

export function loadCockpitMetaSnapshot(host: JobManagerHost): {
  dashboardMetas: Dict[];
  monitorMetas: Array<{ meta: Dict; jobDir: string; jobName: string }>;
} {
  syncJobIndex(host, true);
  const dashboardMetas = collectDashboardMetas(host);
  const byId = new Map(dashboardMetas.map((meta) => [String(meta.job_id), meta]));
  const entries = [...host.metaIndex.entries.values()].sort((a, b) =>
    a.jobName < b.jobName ? -1 : a.jobName > b.jobName ? 1 : 0,
  );
  return {
    dashboardMetas,
    monitorMetas: entries.map((entry) => ({
      meta: entry.primary
        ? byId.get(String(entry.value.job_id)) ?? structuredClone(entry.value)
        : structuredClone(entry.value),
      jobDir: entry.jobDir,
      jobName: entry.jobName,
    })),
  };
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
  atomicWriteJson(host.activeContextPath, payload);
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

async function safeDiffSummary(
  cwd: string,
  includeDiff = false,
  maxLines = 250,
  cacheTtlMs = 0,
  baseCommit?: string | null,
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
  return (await git_ops.getDiffSummary(cwd, includeDiff, maxLines, cacheTtlMs, baseCommit)) as Dict;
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

function worktreeBaseCommit(meta: Dict): string | null {
  const wt = isDict(meta.worktree) ? meta.worktree : null;
  const base = typeof wt?.base_commit === "string" ? wt.base_commit.trim() : "";
  return base || null;
}

export function normalizeFinalDiffSummary(value: unknown): Dict | null {
  if (!isDict(value)) return null;
  const changedFiles = Array.isArray(value.changed_files) ? value.changed_files.map(String) : [];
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
  const total = Number(value.changed_files_total);
  return {
    is_git_repo: true,
    changed_files: changedFiles,
    changed_files_total: Number.isFinite(total) && total >= 0 ? Math.trunc(total) : changedFiles.length,
    changed_file_stats: stats,
    insertions: Math.max(0, Math.trunc(Number(value.insertions) || 0)),
    deletions: Math.max(0, Math.trunc(Number(value.deletions) || 0)),
    diff_stat: typeof value.diff_stat === "string" ? value.diff_stat : "",
    baseline_tree: typeof value.baseline_tree === "string" ? value.baseline_tree : undefined,
    end_tree: typeof value.end_tree === "string" ? value.end_tree : undefined,
    captured_at: Number.isFinite(Number(value.captured_at)) ? Number(value.captured_at) : null,
  };
}

export function cachedDiffSummaryForMeta(meta: Dict, status: string, cacheTtlMs = 0): Dict | null {
  if (status !== "" && status !== "running") {
    const frozen = normalizeFinalDiffSummary(meta.final_diff_summary);
    if (frozen !== null) return frozen;
  }
  const cwd = String(meta.effective_cwd ?? "");
  if (!cwd) return null;
  const baseline = workspaceBaselineTree(meta);
  if (baseline !== null) {
    const incremental = git_ops.getCachedIncrementalDiffSummary(cwd, baseline, cacheTtlMs);
    if (incremental !== null) return incremental as Dict;
  }
  return git_ops.getCachedDiffSummary(cwd, cacheTtlMs, worktreeBaseCommit(meta)) as Dict | null;
}

export async function diffSummaryForMeta(
  meta: Dict,
  status: string,
  includeDiff = false,
  maxLines = 250,
  cacheTtlMs = 0,
): Promise<Dict> {
  if (status !== "" && status !== "running") {
    const frozen = normalizeFinalDiffSummary(meta.final_diff_summary);
    if (frozen !== null) {
      if (includeDiff) {
        const cwd = String(meta.effective_cwd ?? "");
        const baseline = (typeof frozen.baseline_tree === "string" && frozen.baseline_tree) || workspaceBaselineTree(meta);
        const endTree = typeof frozen.end_tree === "string" && frozen.end_tree ? frozen.end_tree : null;
        const incremental =
          baseline && fs.existsSync(cwd)
            ? ((endTree
                ? await git_ops.getTreeRangeDiffSummary(cwd, baseline, endTree, true, maxLines)
                : await git_ops.getIncrementalDiffSummary(cwd, baseline, true, maxLines, 0)) as Dict | null)
            : null;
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
    const incremental = await git_ops.getIncrementalDiffSummary(cwd, baseline, includeDiff, maxLines, cacheTtlMs);
    if (incremental !== null) return incremental as Dict;
  }
  return safeDiffSummary(cwd, includeDiff, maxLines, cacheTtlMs, worktreeBaseCommit(meta));
}
