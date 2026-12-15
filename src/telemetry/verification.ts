// Diff-scope measurement, verification facts, and cross-engine review linkage.

import { pyString } from "../shared/utils";
import { isDict, readBounded } from "./usage_parsers";

type Dict = Record<string, any>;

export const SUMMARY_SCAN_BYTES = 256 * 1024;

const BLOCKING_REVIEW_RE =
  /(?:changes?\s+requested|request(?:ing)?\s+changes|blocking|rejected|cannot\s+approve|not\s+approved|不通过|需修改|无法通过|拒绝)/i;
const NO_BLOCKING_RE = /\bno\s+(?:blocking|critical|major)\s+issues?\b|\bno\s+issues?\s+found\b/i;

const RUNNING_STATUSES = new Set(["running", "queued", "pending", "starting", "in_progress"]);
const FAILED_STATUSES = new Set(["failed", "timed_out", "interrupted", "canceled", "cancelled"]);

export function notRequiredReview(): Dict {
  return {
    status: "not_required",
    cross_reviewed: false,
    reviewer_job_id: null,
    reviewer_executor: null,
    summary: null,
  };
}

/** Flatten a multi-line summary into one bounded display line. */
function oneLine(value: unknown, limit = 160): string {
  const text = pyString(value).split(/\s+/).filter(Boolean).join(" ");
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, Math.max(0, limit - 3))}...`;
}

function normalizeChangedPath(line: string): string {
  let text = line.replace(/\s+$/, "").replace(/^"+|"+$/g, "");
  if (
    text.length >= 3 &&
    " MADRCU?!".includes(text[0]) &&
    " MADRCU?!".includes(text[1]) &&
    text[2] === " "
  ) {
    text = text.slice(3);
  }
  text = text.trim().replace(/^"+|"+$/g, "");
  const arrow = text.indexOf(" -> ");
  if (arrow >= 0) {
    text = text.slice(arrow + 4).trim();
  }
  return text;
}

function diffScopePaths(changedFiles: string[]): string[] {
  const paths: string[] = [];
  for (const line of changedFiles) {
    if (typeof line !== "string" || !line.trim()) {
      continue;
    }
    const changedPath = normalizeChangedPath(line);
    if (changedPath && !paths.includes(changedPath)) {
      paths.push(changedPath);
    }
  }
  return paths;
}

function matchesPrefix(path: string, prefix: string): boolean {
  const cleaned = prefix.trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned === ".") {
    return true;
  }
  return path === cleaned || path.startsWith(`${cleaned}/`);
}

export interface DiffScope {
  files_changed: number;
  insertions: number;
  deletions: number;
  outside_allowed_paths: string[];
}

export function buildDiffScope(
  changedFiles: string[] | null | undefined,
  filesChanged: number | null | undefined,
  diffStat: string,
  allowedPaths: string[] | null | undefined,
): DiffScope {
  const paths = diffScopePaths(changedFiles ?? []);
  const stat = diffStat || "";
  const statFiles = /(\d+)\s+files?\s+changed/.exec(stat);
  const insertions = /(\d+)\s+insertions?\(\+\)/.exec(stat);
  const deletions = /(\d+)\s+deletions?\(-\)/.exec(stat);

  let fileCount = filesChanged;
  if (fileCount === null || fileCount === undefined || fileCount < 0) {
    fileCount = paths.length;
  }
  if (statFiles) {
    fileCount = Math.max(fileCount, Number.parseInt(statFiles[1], 10));
  }

  const outside: string[] = [];
  const prefixes = (allowedPaths ?? []).filter((p) => typeof p === "string" && p.trim());
  if (prefixes.length > 0) {
    for (const path of paths) {
      if (!prefixes.some((prefix) => matchesPrefix(path, prefix))) {
        outside.push(path);
      }
    }
  }

  return {
    files_changed: fileCount,
    insertions: insertions ? Number.parseInt(insertions[1], 10) : 0,
    deletions: deletions ? Number.parseInt(deletions[1], 10) : 0,
    outside_allowed_paths: outside,
  };
}

export interface VerificationFactsInput {
  diffScope: DiffScope;
  review: Dict | null | undefined;
}

/**
 * Materialize the objective verification facts for one job.
 *
 * This is intentionally NOT a gate: there is no `passed`/`warning`/`failed`
 * verdict, no forced state machine, and no regex guess about whether tests,
 * typecheck, or build "passed" inside an executor's stdout. What remains is
 * evidence a reviewer can read directly:
 *
 * - `diff_scope`: files changed, insertions, deletions, and any paths outside
 *   the caller's `allowed_paths` (informational, never a blocking gate),
 * - `review`: cross-engine review linkage (who reviewed whom, if a reviewer was
 *   dispatched) as optional context.
 *
 * The authoritative outcome lives in `status`, `exit_code`, and `last_message`,
 * and health lives in `telemetry` / `loop_health`.
 */
export function buildVerification(input: VerificationFactsInput): Dict {
  return {
    diff_scope: input.diffScope,
    review: input.review || notRequiredReview(),
  };
}

function peerSummary(meta: Dict): string {
  const rawPath = meta.last_msg_path;
  if (typeof rawPath !== "string" || !rawPath) {
    return "";
  }
  return readBounded(rawPath, SUMMARY_SCAN_BYTES).trim();
}

function reviewIsBlocking(summary: string): boolean {
  if (!summary) {
    return false;
  }
  if (NO_BLOCKING_RE.test(summary)) {
    return false;
  }
  return BLOCKING_REVIEW_RE.test(summary);
}

/** Resolve whether a reviewer job in the same batch approved this job. */
export function computeReview(jobMeta: Dict, peers: Dict[] | null | undefined): Dict {
  const jobId = jobMeta.job_id;
  const batchId = jobMeta.batch_id;
  const peerList = (peers ?? []).filter((peer): peer is Dict => isDict(peer));
  const byId = new Map<string, Dict>();
  for (const peer of peerList) {
    const id = typeof peer.job_id === "string" ? peer.job_id : "";
    if (id) byId.set(id, peer);
  }

  // A reviewer retry chain is one logical reviewer. Dependencies may have been
  // recorded only on an earlier attempt, while the latest attempt owns the
  // verdict, so group attempts by chain root before matching targets.
  const chainRoot = (peer: Dict): string => {
    const startId = typeof peer.job_id === "string" ? peer.job_id : "";
    let current = peer;
    const seen = new Set<string>([startId]);
    while (true) {
      const parentId =
        typeof current.parent_job_id === "string" ? current.parent_job_id : "";
      if (!parentId || seen.has(parentId)) break;
      const parent = byId.get(parentId);
      if (!parent) break;
      seen.add(parentId);
      current = parent;
    }
    const explicit =
      (typeof current.root_job_id === "string" && current.root_job_id) ||
      (typeof peer.root_job_id === "string" && peer.root_job_id) ||
      "";
    return explicit && byId.has(explicit)
      ? explicit
      : typeof current.job_id === "string"
        ? current.job_id
        : "";
  };

  const attemptsByChain = new Map<string, Dict[]>();
  for (const peer of peerList) {
    if (peer.job_id === jobId || peer.role !== "reviewer") continue;
    const chainId = chainRoot(peer);
    if (!chainId) continue;
    const attempts = attemptsByChain.get(chainId) ?? [];
    attempts.push(peer);
    attemptsByChain.set(chainId, attempts);
  }

  const createdAt = (item: Dict): number => {
    const value = Number(item.created_at || 0);
    return Number.isFinite(value) ? value : 0;
  };

  const candidates: Array<{ latest: Dict; dependsOn: Set<string> }> = [];
  for (const attempts of attemptsByChain.values()) {
    const ordered = [...attempts].sort(
      (left, right) => createdAt(left) - createdAt(right),
    );
    const latest = ordered[ordered.length - 1];
    const dependsOn = new Set<string>();
    for (const attempt of ordered) {
      if (Array.isArray(attempt.depends_on)) {
        for (const dep of attempt.depends_on) dependsOn.add(String(dep));
      }
    }
    if (!dependsOn.has(String(jobId))) continue;
    const peerBatch = latest.batch_id;
    if (batchId && peerBatch && peerBatch !== batchId) {
      continue;
    }
    candidates.push({ latest, dependsOn });
  }

  if (candidates.length === 0) {
    return notRequiredReview();
  }

  // Ties keep the earliest candidate: a strict `>` preserves the first maximum.
  let candidate = candidates[0];
  for (const entry of candidates.slice(1)) {
    if (createdAt(entry.latest) > createdAt(candidate.latest)) {
      candidate = entry;
    }
  }
  const reviewer = candidate.latest;
  const reviewerStatus = String(reviewer.status ?? "").trim().toLowerCase().replace(/-/g, "_");
  const summary = peerSummary(reviewer);
  const exitCode = reviewer.exit_code;
  const exitedNonzero = typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode !== 0;

  let status: string;
  if (RUNNING_STATUSES.has(reviewerStatus)) {
    status = "pending";
  } else if (reviewerStatus === "completed") {
    status = exitedNonzero || reviewIsBlocking(summary) ? "changes_requested" : "approved";
  } else if (FAILED_STATUSES.has(reviewerStatus)) {
    status = "changes_requested";
  } else {
    status = "pending";
  }

  const reviewerExecutor = reviewer.executor;
  return {
    status,
    cross_reviewed: Boolean(
      reviewerExecutor && jobMeta.executor && reviewerExecutor !== jobMeta.executor,
    ),
    reviewer_job_id: reviewer.job_id ?? null,
    reviewer_executor: reviewerExecutor ?? null,
    summary: oneLine(summary, 300) || null,
  };
}
