export type Dict = Record<string, any>;

export const DETAIL_LIMIT = 240;

/** Format a parser-detail value into display text using standard JS serialization. */
export function formatValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => formatValue(item))
      .filter((part) => part !== "")
      .join("\n");
  }
  if (typeof value === "object") {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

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
  const text = formatValue(value).split(/\s+/).filter(Boolean).join(" ");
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

const COMMAND_EXITED_PREFIX_RE = /^\s*Command exited with code\s+(\d+)\b/i;
const BRACKET_EXIT_CODE_RE = /\[exit code:\s*(\d+)\]/i;
const BRACKET_EXIT_CODE_GLOBAL_RE = /\[exit code:\s*(\d+)\]/gi;
const BRACKET_EXIT_CODE_LINE_RE = /^\[exit code:\s*\d+\]$/i;
const EXITED_WITH_CODE_RE = /\bexited\s+with\s+(?:exit\s+)?(?:code|status)[:=\s]+(\d+)\b/i;
const PLAIN_EXIT_CODE_RE = /\bexit(?:\s+code|\s+status)[:=\s]+(\d+)\b/i;

/** True when a trimmed output line is solely a `[exit code: N]` marker. */
export function isBracketExitCodeLine(line: string): boolean {
  return BRACKET_EXIT_CODE_LINE_RE.test(line);
}

/** True when `raw` contains any bracketed `[exit code: N]` marker with `N !== 0`. */
export function hasNonZeroBracketExitCode(raw: unknown): boolean {
  const text = typeof raw === "string" ? raw : formatValue(raw);
  for (const match of text.matchAll(BRACKET_EXIT_CODE_GLOBAL_RE)) {
    if (Number.parseInt(match[1], 10) !== 0) {
      return true;
    }
  }
  return false;
}

/** Extract an exit code from `Command exited with code N`, `[exit code: N]`, or `exit code/status: N`. */
export function parseExitCodeFromText(raw: unknown): number | null {
  const text = typeof raw === "string" ? raw : formatValue(raw);
  const cmdPrefix = COMMAND_EXITED_PREFIX_RE.exec(text);
  if (cmdPrefix) return Number.parseInt(cmdPrefix[1], 10);
  const bracket = BRACKET_EXIT_CODE_RE.exec(text);
  if (bracket) return Number.parseInt(bracket[1], 10);
  const exitedWith = EXITED_WITH_CODE_RE.exec(text);
  if (exitedWith) return Number.parseInt(exitedWith[1], 10);
  const plain = PLAIN_EXIT_CODE_RE.exec(text);
  if (plain) return Number.parseInt(plain[1], 10);
  return null;
}
