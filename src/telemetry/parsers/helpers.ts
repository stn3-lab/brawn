import { pyString } from "../../shared/utils";

export type Dict = Record<string, any>;

export const DETAIL_LIMIT = 240;

/** Truthiness for parser values: empty dict/list/string/0 are falsy; NaN is truthy. */
export function isTruthyValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) {
    return false;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  if (typeof value === "string" || Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return true;
}

/** Return the first truthy value, or undefined when none is truthy. */
export function firstTruthy(...values: unknown[]): unknown {
  for (const value of values) {
    if (isTruthyValue(value)) {
      return value;
    }
  }
  return undefined;
}

export function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Coerce a truthy value to a string; empty or absent values become "". */
export function toStr(value: unknown): string {
  return String(isTruthyValue(value) ? value : "");
}

export function toTitleCase(text: string): string {
  return text.replace(
    /[A-Za-z]+/g,
    (word) => word[0].toUpperCase() + word.slice(1).toLowerCase(),
  );
}

export function clip(text: string, limit = DETAIL_LIMIT): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) {
    return trimmed;
  }
  if (limit <= 3) {
    return trimmed.slice(0, limit);
  }
  return `${trimmed.slice(0, limit - 3)}...`;
}

export function oneLine(value: unknown, limit = 120): string {
  const text = pyString(value).split(/\s+/).filter(Boolean).join(" ");
  return clip(text, limit);
}

export function itemStatus(eventType: string, item: Dict): string {
  const status = toStr(firstTruthy(item.status)).toLowerCase();
  if (["failed", "error", "cancelled", "canceled"].includes(status)) {
    return "failed";
  }
  if (item.type === "command_execution") {
    const exitCode = item.exit_code;
    if (
      eventType === "item.completed" &&
      typeof exitCode === "number" &&
      Number.isInteger(exitCode) &&
      exitCode !== 0
    ) {
      return "failed";
    }
  }
  if (["completed", "complete", "success", "succeeded"].includes(status)) {
    return "completed";
  }
  if (eventType === "item.completed") {
    return "completed";
  }
  return "in_progress";
}
