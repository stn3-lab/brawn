// Pure normalization helpers for executor limits.
//
// Shared by JobManager and the loop-guard/verification paths.

export const WALL_TIMEOUT_DEFAULT_SEC = 14400;
export const WALL_TIMEOUT_MIN_SEC = 30;
export const WALL_TIMEOUT_MAX_SEC = 86400;
export const IDLE_TIMEOUT_DEFAULT_SEC = 1080;
export const IDLE_TIMEOUT_MIN_SEC = 60;
export const IDLE_TIMEOUT_MAX_SEC = 7200;

export const LOOP_MAX_CONSECUTIVE_ERRORS_DEFAULT = 12;
export const LOOP_MAX_CONSECUTIVE_ERRORS_MAX = 100;
export const LOOP_MAX_TURNS_DEFAULT = 0;
export const LOOP_MAX_TURNS_MAX = 1000;

/** Truncate finite numbers toward zero, map booleans to 1/0, parse integer strings; throw otherwise. */
export function coerceInt(value: unknown, message: string): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  throw new Error(message);
}

/** Clamp the hard consecutive-error circuit breaker (0 disables it). */
export function normalizeMaxConsecutiveErrors(value?: number | null): number {
  if (value === null || value === undefined) {
    return LOOP_MAX_CONSECUTIVE_ERRORS_DEFAULT;
  }
  const count = coerceInt(value, "max_consecutive_errors must be an integer.");
  return Math.max(0, Math.min(count, LOOP_MAX_CONSECUTIVE_ERRORS_MAX));
}

/** Clamp the optional hard turn cap (0 disables it). */
export function normalizeMaxTurns(value?: number | null): number {
  if (value === null || value === undefined) {
    return LOOP_MAX_TURNS_DEFAULT;
  }
  const turns = coerceInt(value, "max_turns must be an integer.");
  return Math.max(0, Math.min(turns, LOOP_MAX_TURNS_MAX));
}

/** Normalize repo-relative prefixes used for diff-scope verification. */
export function normalizeAllowedPaths(value?: string[] | null): string[] {
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error("allowed_paths must be a list of repo-relative path prefixes.");
  }
  const paths: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      continue;
    }
    let cleaned = item.trim().replace(/\\/g, "/");
    while (cleaned.startsWith("./")) {
      cleaned = cleaned.slice(2);
    }
    cleaned = cleaned.replace(/^\/+|\/+$/g, "");
    if (cleaned && !paths.includes(cleaned)) {
      paths.push(cleaned);
    }
  }
  return paths;
}
