// Canonical task status buckets shared by wake, resolution, telemetry, guard, and sidebar code.

export const ACTIVE_TASK_STATUSES = new Set([
  "running",
  "queued",
  "pending",
  "starting",
  "in_progress",
]);

/** Deliberately canceled work must stay silent (no wake, no red badge). */
export const SILENT_TERMINAL_STATUSES = new Set(["canceled", "cancelled"]);

/** Core failed/canceled statuses used by telemetry verification & loop-health checks. */
export const CORE_FAILED_STATUSES = new Set([
  "failed",
  "timed_out",
  "interrupted",
  "canceled",
  "cancelled",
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

/** Terminal failures that may be resumed, superseded, or dismissed. */
export const TERMINAL_FAILURE_STATUSES = new Set([
  ...ABNORMAL_FAILURE_STATUSES,
  ...SILENT_TERMINAL_STATUSES,
]);

/** Every terminal status (completed or failed/canceled). */
export const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  ...TERMINAL_FAILURE_STATUSES,
]);

/** Terminal failures whose resume is proven by an existing child job. */
export const LEGACY_CHILD_RESOLVED_STATUSES = ABNORMAL_FAILURE_STATUSES;

export function statusText(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** Lowercased status/token text with hyphens normalized to underscores. */
export function normalizedStatusText(value: unknown): string {
  if (typeof value === "string") return value.trim().toLowerCase().replace(/-/g, "_");
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value).trim().toLowerCase().replace(/-/g, "_");
  }
  return "";
}
