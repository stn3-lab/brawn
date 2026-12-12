// Canonical task status buckets shared by wake, resolution, and sidebar code.
//
// Keeping these sets in one dependency-free module prevents one subsystem from
// treating `idle_timeout`/`loop_guard`/`error` differently from another.

export const ACTIVE_TASK_STATUSES = new Set([
  "running",
  "queued",
  "pending",
  "starting",
  "in_progress",
]);

/** Terminal failures that may be resumed, superseded, or dismissed. */
export const TERMINAL_FAILURE_STATUSES = new Set([
  "failed",
  "timed_out",
  "timeout",
  "interrupted",
  "canceled",
  "cancelled",
  "idle_timeout",
  "loop_guard",
  "error",
]);

/** Failures that warrant an alarm/wake; intentional cancels are excluded. */
export const ABNORMAL_FAILURE_STATUSES = new Set([
  "failed",
  "timed_out",
  "timeout",
  "interrupted",
  "idle_timeout",
  "loop_guard",
  "error",
]);

/** Deliberately canceled work must stay silent (no wake, no red badge). */
export const SILENT_TERMINAL_STATUSES = new Set(["canceled", "cancelled"]);

/** Terminal failures whose resume is proven by an existing child job. */
export const LEGACY_CHILD_RESOLVED_STATUSES = new Set([
  "failed",
  "timed_out",
  "timeout",
  "interrupted",
  "idle_timeout",
  "loop_guard",
  "error",
]);

export function statusText(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}
