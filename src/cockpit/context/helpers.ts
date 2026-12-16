// Small value, date, path and filesystem helpers shared by the context modules.
//
// The coercion helpers keep the monitor's exact value semantics.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelTier } from "../../../shared/contracts/monitor";
import { formatLocalIso, parseIsoTimestamp, roundHalfEven, safeRealpath } from "../../shared/utils";
import { CJK_RE, CLAUDE_CONTEXT_WINDOW, DEFAULT_CONTEXT_WINDOW, Dict, KNOWN_STEP_TYPES, SessionTokenUsage } from "./types";

export function nowLocal(): Date {
  return new Date();
}

export function isRecord(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/** Coerce to an integer, rejecting booleans and truncating toward zero. */
export function asInt(value: unknown, fallback = 0): number {
  if (typeof value === "boolean" || value === null || value === undefined) {
    return fallback;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) : fallback;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (/^[+-]?\d+$/.test(text)) {
      return Number.parseInt(text, 10);
    }
  }
  return fallback;
}

/** Coerce a scalar or container value to the monitor's display string. */
export function text(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean") {
    return value ? "True" : "False";
  }
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function formatMonthDay(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatLocalDateKey(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatLocalIsoMinutes(date: Date): string {
  const iso = formatLocalIso(date);
  return `${iso.slice(0, 16)}${iso.slice(19)}`;
}

export function iso(date: Date | null | undefined): string | null {
  return date === null || date === undefined ? null : formatLocalIso(date);
}

export function parseIsoLocal(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const parsed = new Date(value * 1000);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof value !== "string") {
    return null;
  }
  let source = value.trim();
  if (!source) {
    return null;
  }
  if (/[zZ]$/.test(source)) {
    source = `${source.slice(0, -1)}+00:00`;
  }

  // A timezone-less timestamp is interpreted as local time.
  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(
      source,
    );
  if (match) {
    const [, yearText, monthText, dayText, hourText, minuteText, secondText, fraction, zone] = match;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const hour = Number(hourText ?? "0");
    const minute = Number(minuteText ?? "0");
    const second = Number(secondText ?? "0");
    const millis = fraction ? Math.trunc(Number(`0.${fraction}`) * 1000) : 0;

    let offsetMs = 0;
    if (zone) {
      if (zone !== "Z") {
        const zoneMatch = /^([+-])(\d{2}):?(\d{2})$/.exec(zone)!;
        const offsetMinutes = Number(zoneMatch[2]) * 60 + Number(zoneMatch[3]);
        offsetMs = (zoneMatch[1] === "-" ? -offsetMinutes : offsetMinutes) * 60_000;
      }
    }

    // Validate the wall-clock components before applying any offset: `Date`
    // silently rolls over impossible dates, so reject them explicitly.
    const wallClock = new Date(
      Date.UTC(year, month - 1, day, hour, minute, second, millis),
    );
    if (
      wallClock.getUTCFullYear() !== year ||
      wallClock.getUTCMonth() !== month - 1 ||
      wallClock.getUTCDate() !== day ||
      wallClock.getUTCHours() !== hour ||
      wallClock.getUTCMinutes() !== minute ||
      wallClock.getUTCSeconds() !== second
    ) {
      return null;
    }
    if (zone) {
      return new Date(wallClock.getTime() - offsetMs);
    }
    return new Date(
      year,
      month - 1,
      day,
      hour,
      minute,
      second,
      millis,
    );
  }

  let normalized = source;
  if (/^\d{4}-\d{2}-\d{2} /.test(normalized)) {
    normalized = normalized.replace(" ", "T");
  }
  normalized = normalized.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  normalized = normalized.replace(/\.(\d+)([+-]\d{2}:?\d{2})$/, (_match, digits: string, zone: string) => {
    const trimmed = digits.length > 3 ? digits.slice(0, 3) : digits.padEnd(3, "0");
    return `.${trimmed}${zone}`;
  });
  const epochSeconds = parseIsoTimestamp(normalized);
  if (epochSeconds === null) {
    return null;
  }
  return new Date(epochSeconds * 1000);
}

export function epoch(value: unknown): number | null {
  if (typeof value === "boolean" || value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  const parsed = parseIsoLocal(value);
  return parsed ? parsed.getTime() / 1000 : null;
}

export function estimateTokens(value: unknown): number {
  const source = text(value);
  if (!source) {
    return 0;
  }
  const cjk = source.match(CJK_RE)?.length ?? 0;
  const other = Array.from(source).length - cjk;
  return Math.max(1, roundHalfEven(cjk * 0.75 + other * 0.26));
}

export function snippet(value: unknown, limit = 60): string {
  let cleaned = text(value).replace(/<[^>]{1,200}>/g, " ");
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  const chars = Array.from(cleaned);
  if (chars.length <= limit) {
    return cleaned;
  }
  return `${chars.slice(0, Math.max(0, limit - 3)).join("").replace(/\s+$/, "")}...`;
}

export function modelTier(model: string): ModelTier {
  const name = model.toLowerCase();
  if (name.includes("flash")) {
    return "flash";
  }
  if (["high", "pro", "opus", "ultra", "xhigh"].some((token) => name.includes(token))) {
    return "high";
  }
  if (["medium", "sonnet", "haiku", "mini", "low"].some((token) => name.includes(token))) {
    return "medium";
  }
  return "other";
}

export function windowLimitFor(model: string, override: number): number {
  if (override > 0) {
    return Math.trunc(override);
  }
  return model.toLowerCase().includes("claude")
    ? CLAUDE_CONTEXT_WINDOW
    : DEFAULT_CONTEXT_WINDOW;
}

const CONTEXT_FIXED_BUCKET_KEYS = [
  "system_prompt",
  "system_tools",
  "mcp_tools",
  "skills",
  "memory_files",
] as const;

/**
 * Force the context breakdown to reconcile exactly with the authoritative
 * prompt occupancy (`totalUsed`).
 *
 * Heuristic fixed buckets (system/tools/MCP/skills/memory) can legitimately
 * sum above a small reported prompt after compaction. Truncating each scaled
 * bucket keeps the fixed sum at or below `totalUsed`; any residual is then
 * assigned to `host_context`, never left as an over-sum that host_context
 * clamps to zero. Returns the reconciled integer total.
 */
export function reconcileContextBuckets(
  bucketTokens: Record<string, number>,
  totalUsed: number,
): number {
  const target = Math.max(
    0,
    Math.trunc(Number.isFinite(totalUsed) ? totalUsed : 0),
  );
  const keys = ["messages", "host_context", ...CONTEXT_FIXED_BUCKET_KEYS];
  for (const key of keys) {
    const value = bucketTokens[key];
    bucketTokens[key] = Number.isFinite(value)
      ? Math.max(0, Math.trunc(value))
      : 0;
  }

  const fixedSum = (): number =>
    CONTEXT_FIXED_BUCKET_KEYS.reduce((sum, key) => sum + bucketTokens[key], 0);
  let fixed = fixedSum();
  if (fixed > target) {
    // Trim proportionally with a floor so the fixed buckets cannot overshoot.
    const scale = target / fixed;
    for (const key of CONTEXT_FIXED_BUCKET_KEYS) {
      bucketTokens[key] = Math.floor(bucketTokens[key] * scale);
    }
    fixed = fixedSum();
    bucketTokens.messages = 0;
    bucketTokens.host_context = Math.max(0, target - fixed);
  } else {
    const messageBudget = Math.max(0, target - fixed);
    bucketTokens.messages = Math.min(bucketTokens.messages, messageBudget);
    bucketTokens.host_context = Math.max(
      0,
      messageBudget - bucketTokens.messages,
    );
  }

  // Defensive final reconciliation for any future bucket combination.
  let sum = keys.reduce((total, key) => total + bucketTokens[key], 0);
  if (sum > target) {
    let excess = sum - target;
    for (const key of ["messages", "host_context", ...CONTEXT_FIXED_BUCKET_KEYS]) {
      const trim = Math.min(bucketTokens[key], excess);
      bucketTokens[key] -= trim;
      excess -= trim;
      if (excess === 0) break;
    }
  } else if (sum < target) {
    bucketTokens.host_context += target - sum;
  }
  sum = keys.reduce((total, key) => total + bucketTokens[key], 0);
  return sum;
}


/**
 * Exact session-cumulative main-session usage.
 *
 * Only `PLANNER_RESPONSE` rows are counted. `CHECKPOINT` rows repeat the live
 * prompt size after a compaction, so including them would double-count.
 */
export function sessionUsageFromSteps(steps: Dict[]): SessionTokenUsage {
  let uncached = 0;
  let cached = 0;
  let output = 0;
  let calls = 0;
  for (const step of steps) {
    if (step.type !== "PLANNER_RESPONSE") {
      continue;
    }
    const stepInput = Math.max(0, asInt(step.input_tokens));
    const stepCached = Math.max(0, asInt(step.cache_read_tokens));
    const stepOutput = Math.max(0, asInt(step.output_tokens));
    const explicit =
      step.has_token_data === true ||
      stepInput > 0 ||
      stepCached > 0 ||
      stepOutput > 0;
    if (!explicit) {
      continue;
    }
    calls += 1;
    uncached += stepInput;
    cached += stepCached;
    output += stepOutput;
  }
  const inputTotal = uncached + cached;
  const total = inputTotal + output;
  return {
    uncached_input_tokens: uncached,
    cached_tokens: cached,
    output_tokens: output,
    input_total_tokens: inputTotal,
    total_tokens: total,
    cache_hit_rate: inputTotal > 0 ? roundHalfEven(cached / inputTotal, 4) : null,
    calls,
    has_data: calls > 0,
  };
}

export function average(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  return roundHalfEven(values.reduce((sum, value) => sum + value, 0) / values.length, 4);
}

export function rate(part: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return roundHalfEven(part / total, 4);
}

export function unescapePbtxt(source: string): string {
  const out: string[] = [];
  const escapes: Record<string, string> = {
    n: "\n",
    t: "\t",
    r: "\r",
    '"': '"',
    "\\": "\\",
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\" && index + 1 < source.length) {
      const next = source[index + 1];
      if (next in escapes) {
        out.push(escapes[next]);
        index += 2;
        continue;
      }
      if (next === "u" && index + 6 <= source.length) {
        const digits = source.slice(index + 2, index + 6);
        if (/^[0-9a-fA-F]{4}$/.test(digits)) {
          const codePoint = Number.parseInt(digits, 16);
          out.push(String.fromCharCode(codePoint));
          index += 6;
          continue;
        }
      }
      out.push(next);
      index += 2;
      continue;
    }
    out.push(char);
    index += 1;
  }
  return out.join("");
}

export function unquote(value: unknown): string {
  const source = text(value).trim();
  if (
    source.length >= 2 &&
    source[0] === source[source.length - 1] &&
    (source[0] === '"' || source[0] === "'")
  ) {
    if (source[0] === '"') {
      try {
        const parsed = JSON.parse(source);
        return typeof parsed === "string" ? parsed : source.slice(1, -1);
      } catch {
        return source.slice(1, -1);
      }
    }
    return source.slice(1, -1);
  }
  return source;
}

export function argValue(args: Dict, ...names: string[]): string {
  const lowered: Dict = {};
  for (const [key, value] of Object.entries(args)) {
    lowered[String(key).toLowerCase()] = value;
  }
  for (const name of names) {
    const key = name.toLowerCase();
    if (key in lowered) {
      const value = unquote(lowered[key]);
      if (value) {
        return value;
      }
    }
  }
  return "";
}

export function expandUser(value: string): string {
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (value instanceof URL) {
      return value.toString();
    }
    if (typeof value === "string" && value) {
      return value;
    }
  }
  return undefined;
}

export function decodeUriBestEffort(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/(?:%[0-9a-fA-F]{2})+/g, (sequence) => {
      const bytes = sequence
        .slice(1)
        .split("%")
        .map((hex) => Number.parseInt(hex, 16));
      return Buffer.from(bytes).toString("utf8");
    });
  }
}

export function normPath(value: unknown): string {
  const source = unquote(value);
  if (!source) {
    return "";
  }
  try {
    return safeRealpath(expandUser(source));
  } catch {
    return source;
  }
}

export function normalizeToolCalls(value: unknown): Dict[] {
  let items = value;
  if (typeof items === "string") {
    try {
      items = JSON.parse(items);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(items)) {
    return [];
  }
  const calls: Dict[] = [];
  for (const item of items) {
    if (!isRecord(item)) {
      continue;
    }
    const name = text(item.name);
    let args = item.args;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = { _raw: args };
      }
    }
    if (!isRecord(args)) {
      args = {};
    }
    const subCalls = item.sub_calls ?? item.subCalls ?? item.subtools ?? item.children;
    calls.push({
      name,
      args,
      call_id: text(item.call_id ?? item.callId ?? item.id) || null,
      status: text(item.status),
      sub_calls: normalizeToolCalls(subCalls),
    });
  }
  return calls;
}

export function normalizeStepType(raw: unknown): string {
  const value = text(raw).toUpperCase();
  return KNOWN_STEP_TYPES.has(value) ? value : "GENERIC";
}

export function isDir(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

export function statSignature(target: string): { mtimeNs: bigint; size: number } | null {
  try {
    const stat = fs.statSync(target, { bigint: true });
    return { mtimeNs: stat.mtimeNs, size: Number(stat.size) };
  } catch {
    return null;
  }
}

export function readDirSafe(target: string): string[] {
  try {
    return fs.readdirSync(target);
  } catch {
    return [];
  }
}

export function sortedEntries(target: string, predicate: (entry: string) => boolean): string[] {
  return readDirSafe(target)
    .filter(predicate)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

export function sameSignature(
  left: { mtimeNs: bigint; size: number } | null,
  right: { mtimeNs: bigint; size: number } | null,
): boolean {
  return Boolean(
    left &&
      right &&
      left.mtimeNs === right.mtimeNs &&
      left.size === right.size,
  );
}

/** Separator- and drive-case-normalized comparison key for path prefix checks. */
export function comparablePath(value: string): string {
  const slashed = value.replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32" || /^[A-Za-z]:\//.test(slashed)) {
    return slashed.toLowerCase();
  }
  return slashed;
}

/** Path-aware project match used by conversation selection and job filters. */
export function projectMatches(left: string | null, right: string | null): boolean {
  if (!left || !right) {
    return false;
  }
  const leftNorm = comparablePath(normPath(left));
  const rightNorm = comparablePath(normPath(right));
  if (!leftNorm || !rightNorm) {
    return false;
  }
  return (
    leftNorm === rightNorm ||
    leftNorm.startsWith(`${rightNorm}/`) ||
    rightNorm.startsWith(`${leftNorm}/`)
  );
}

/** Strip host wrapper tags and local-time suffixes from a user prompt step. */
export function userRequestText(step: Dict): string {
  let source = text(step.content)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/The current local time is:[^\n]*/gi, " ");
  const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(source);
  if (request) {
    source = request[1];
  }
  return source
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function turnLabel(step: Dict): string {
  return snippet(userRequestText(step), 48) || "用户输入";
}

export function toolLabel(step: Dict): string {
  for (const call of step.tool_calls) {
    const name = call.name;
    const args = call.args;
    if (name === "call_mcp_tool") {
      const server = argValue(args, "ServerName", "server");
      const tool = argValue(args, "ToolName", "tool_name");
      if (server || tool) {
        return snippet(`MCP: ${[server, tool].filter(Boolean).join(".")}`, 60);
      }
    }
    if (["read_file", "read", "view_file", "open_file"].includes(name)) {
      const target = argValue(args, "Path", "path", "TargetFile", "file_path");
      if (target) {
        return snippet(`读取: ${path.basename(target)}`, 60);
      }
    }
    if (["write_file", "edit_file", "replace_file_content"].includes(name)) {
      const target = argValue(args, "Path", "path", "TargetFile", "file_path");
      if (target) {
        return snippet(`编辑: ${path.basename(target)}`, 60);
      }
    }
    if (["run_command", "bash", "shell"].includes(name)) {
      const command = argValue(args, "CommandLine", "command", "cmd");
      if (command) {
        return snippet(`运行: ${command}`, 60);
      }
    }
    if (name && !["update_focus", "update_steps", "send_message"].includes(name)) {
      return snippet(name, 60);
    }
  }
  return "";
}

