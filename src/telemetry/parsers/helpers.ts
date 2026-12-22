import { isDict, readBoundedTail } from "../../shared/utils";

export { isDict };

export type Dict = Record<string, any>;

export const DETAIL_LIMIT = 240;
export const MAX_SCAN_BYTES = 16 * 1024 * 1024;

/** Format a parser-detail value into display text using standard JS serialization. */
export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => formatValue(item)).filter(Boolean).join("\n");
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
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string" || Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

/** Return the first truthy value, or undefined when none is truthy. */
export function firstTruthy(...values: unknown[]): unknown {
  for (const value of values) {
    if (isTruthyValue(value)) return value;
  }
  return undefined;
}

/** Coerce a truthy value to a string; empty or absent values become "". */
export function toStr(value: unknown): string {
  return String(isTruthyValue(value) ? value : "");
}

/** Parse a finite number or integer string, truncate toward zero, and clamp to non-negative. */
export function toInt(value: unknown): number {
  if (typeof value === "boolean") return 0;
  if (typeof value === "number") return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    return Math.max(0, Number.parseInt(value.trim(), 10));
  }
  return 0;
}

export function toTitleCase(text: string): string {
  return text.replace(/[A-Za-z]+/g, (word) => word[0].toUpperCase() + word.slice(1).toLowerCase());
}

export function clip(text: string, limit = DETAIL_LIMIT): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  if (limit <= 3) return trimmed.slice(0, limit);
  return `${trimmed.slice(0, limit - 3)}...`;
}

export function oneLine(value: unknown, limit = 120): string {
  return clip(formatValue(value).split(/\s+/).filter(Boolean).join(" "), limit);
}

/** Read up to the last `maxBytes` of a file as UTF-8. Returns "" on read error. */
export function readBounded(
  filePath: string,
  maxBytes = MAX_SCAN_BYTES,
  dropPartialFirstLine = false,
): string {
  return readBoundedTail(filePath, maxBytes, dropPartialFirstLine);
}

/** Yield every JSON object line from a JSONL chunk. */
export function* iterJsonEvents(text: string): Generator<Dict> {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isDict(parsed)) yield parsed;
  }
}

/** Extract Claude message content blocks as an array. */
export function contentBlocks(message: unknown, fallback?: unknown): unknown[] {
  const content = isDict(message) ? message.content : fallback;
  if (Array.isArray(content)) return content;
  return content === null || content === undefined ? [] : [content];
}

export function itemStatus(eventType: string, item: Dict): string {
  const status = toStr(firstTruthy(item.status)).toLowerCase();
  if (["failed", "error", "cancelled", "canceled"].includes(status)) return "failed";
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
  if (["completed", "complete", "success", "succeeded"].includes(status)) return "completed";
  return eventType === "item.completed" ? "completed" : "in_progress";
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
    if (Number.parseInt(match[1], 10) !== 0) return true;
  }
  return false;
}

/** Single canonical DSH `tool_result` failure predicate shared by stream & telemetry parsers. */
export function dshToolResultFailed(event: Dict): boolean {
  const status = toStr(event.status).trim().toLowerCase();
  const resultText = firstTruthy(event.result, event.output, event.text, "");
  return (
    (status !== "" && !["completed", "success", "ok"].includes(status)) ||
    Boolean(firstTruthy(event.isError, event.is_error, event.error)) ||
    hasNonZeroBracketExitCode(resultText)
  );
}

/** Extract an exit code from `Command exited with code N`, `[exit code: N]`, or `exit code/status: N`. */
export function parseExitCodeFromText(raw: unknown): number | null {
  const text = typeof raw === "string" ? raw : formatValue(raw);
  return (
    parseFirstCapture(COMMAND_EXITED_PREFIX_RE, text) ??
    parseFirstCapture(BRACKET_EXIT_CODE_RE, text) ??
    parseFirstCapture(EXITED_WITH_CODE_RE, text) ??
    parseFirstCapture(PLAIN_EXIT_CODE_RE, text)
  );
}

function parseFirstCapture(re: RegExp, text: string): number | null {
  const match = re.exec(text);
  return match ? Number.parseInt(match[1], 10) : null;
}
