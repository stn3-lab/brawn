// Unified task resolution metadata.
//
// A terminal failure can stop being an alarm in three ways: it was resumed by a
// follow-up attempt, superseded by a newer dispatch, or explicitly dismissed by
// the user. The canonical shape is persisted on job meta as
//
//   resolution: { kind, at, by_task_id?, reason? }
//
// `isTaskResolved` also understands historical tasks that predate this field:
// an old failed parent already has a child job, and an old explicit resolve
// stored `resolved_by_brain`.

import {
  LEGACY_CHILD_RESOLVED_STATUSES,
  TERMINAL_FAILURE_STATUSES,
  statusText,
} from "./status";

export type TaskResolutionKind = "resumed" | "superseded" | "dismissed";

export interface TaskResolution {
  kind: TaskResolutionKind;
  /** ISO-8601 timestamp. */
  at: string;
  by_task_id?: string | null;
  reason?: string | null;
}

type Dict = Record<string, any>;

const RESOLUTION_KINDS = new Set<TaskResolutionKind>([
  "resumed",
  "superseded",
  "dismissed",
]);

/** Terminal failures a resume/supersede action may resolve. */
export const RESOLVABLE_FAILURE_STATUSES = TERMINAL_FAILURE_STATUSES;

export const MAX_RESOLUTION_REASON_LENGTH = 500;

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Clamp a free-form reason so persisted metadata stays bounded. */
export function normalizeResolutionReason(value: unknown): string | null {
  const reason = asString(value);
  if (!reason) return null;
  return reason.length > MAX_RESOLUTION_REASON_LENGTH
    ? reason.slice(0, MAX_RESOLUTION_REASON_LENGTH)
    : reason;
}

export function isTerminalFailureStatus(status: unknown): boolean {
  return RESOLVABLE_FAILURE_STATUSES.has(statusText(status));
}

/** Normalize an arbitrary persisted value into the canonical resolution shape. */
export function normalizeTaskResolution(value: unknown): TaskResolution | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const raw = value as Dict;
  const kind = asString(raw.kind).toLowerCase();
  if (!RESOLUTION_KINDS.has(kind as TaskResolutionKind)) {
    return null;
  }
  const at = asString(raw.at);
  if (!at) {
    return null;
  }
  const byTaskId = asString(raw.by_task_id ?? raw.byTaskId) || null;
  const reason = asString(raw.reason) || null;
  return {
    kind: kind as TaskResolutionKind,
    at,
    by_task_id: byTaskId,
    reason,
  };
}

/**
 * True when a task no longer represents a live failure.
 *
 * `allTasks` is required only for the historical parent-with-child fallback.
 */
export function isTaskResolved(
  task: Dict | null | undefined,
  allTasks: Iterable<Dict> = [],
  resumedParentIds?: ReadonlySet<string>,
): boolean {
  if (!task || typeof task !== "object") {
    return false;
  }
  if (normalizeTaskResolution(task.resolution) !== null) {
    return true;
  }
  if (task.resolved_by_brain === true) {
    return true;
  }
  const status = statusText(task.status);
  const jobId = asString(task.job_id);
  if (!jobId || !LEGACY_CHILD_RESOLVED_STATUSES.has(status)) {
    return false;
  }
  const parents = resumedParentIds ?? resumedParentIdsOf(allTasks);
  return parents.has(jobId);
}

/**
 * Index jobs that already have a child attempt.
 *
 * Passing this set to `isTaskResolved` keeps per-job checks O(1), so a full
 * sidebar/dashboard pass is O(n) instead of O(n²).
 */
export function resumedParentIdsOf(tasks: Iterable<Dict>): Set<string> {
  const parents = new Set<string>();
  for (const task of tasks) {
    if (!task) continue;
    const jobId = asString(task.job_id);
    const parentId = asString(task.parent_job_id);
    if (parentId && parentId !== jobId) {
      parents.add(parentId);
    }
  }
  return parents;
}

export interface MarkTaskResolvedInput {
  kind: TaskResolutionKind;
  /** Epoch seconds; converted to ISO for `resolution.at`. */
  nowSec: number;
  byTaskId?: string | null;
  reason?: string | null;
}

/**
 * Persist the canonical resolution fields on one meta object.
 *
 * Legacy fields stay in sync so older dashboards and attention rules keep
 * working, while `resolution` is the single new source of truth.
 */
export function markTaskResolved(meta: Dict, input: MarkTaskResolvedInput): TaskResolution {
  const at = new Date(input.nowSec * 1000).toISOString();
  const byTaskId = asString(input.byTaskId) || null;
  const reason = normalizeResolutionReason(input.reason);
  const resolution: TaskResolution = {
    kind: input.kind,
    at,
    by_task_id: byTaskId,
    reason,
  };
  meta.resolution = resolution;
  meta.resolved_at = input.nowSec;
  meta.resolved_by = input.kind;
  if (byTaskId) {
    meta.resolved_by_job_id = byTaskId;
  }
  meta.resolved_reason = reason;
  return resolution;
}

/** Epoch seconds for a persisted resolution, or null when unparseable. */
export function resolutionTimestamp(resolution: TaskResolution | null | undefined): number | null {
  if (!resolution) {
    return null;
  }
  const parsed = Date.parse(resolution.at);
  return Number.isFinite(parsed) ? parsed / 1000 : null;
}
