// Small value, date, path and filesystem helpers shared by the context modules.

import * as fs from "node:fs";
import * as path from "node:path";
import type { ModelTier } from "../../../shared/contracts/monitor";
import { expandHomePath, formatLocalIso, isDict, parseIsoTimestamp, roundHalfEven, safeRealpath } from "../../shared/utils";
import { CJK_RE, CLAUDE_CONTEXT_WINDOW, DEFAULT_CONTEXT_WINDOW, Dict, KNOWN_STEP_TYPES, SessionTokenUsage } from "./types";

const pad2 = (value: number): string => String(value).padStart(2, "0");

export function nowLocal(): Date {
  return new Date();
}

export function isRecord(value: unknown): value is Dict {
  return isDict(value) && !(value instanceof Date);
}

/** Coerce to an integer, rejecting booleans and truncating toward zero. */
export function asInt(value: unknown, fallback = 0): number {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : fallback;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  }
  return fallback;
}

/** Coerce a scalar or container value to the monitor's display string. */
export function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function formatMonthDay(date: Date): string {
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function formatLocalDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function formatLocalIsoMinutes(date: Date): string {
  const formatted = formatLocalIso(date);
  return `${formatted.slice(0, 16)}${formatted.slice(19)}`;
}

export function iso(date: Date | null | undefined): string | null {
  return date == null ? null : formatLocalIso(date);
}

const ISO_LOCAL_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/;

export function parseIsoLocal(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === "number" && Number.isFinite(value)) {
    const parsed = new Date(value * 1000);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof value !== "string") return null;
  let source = value.trim();
  if (!source) return null;
  if (/[zZ]$/.test(source)) source = `${source.slice(0, -1)}+00:00`;

  const match = ISO_LOCAL_RE.exec(source);
  if (match) {
    const [, yT, mT, dT, hT, minT, sT, frac, zone] = match;
    const [year, month, day, hour, minute, second] = [yT, mT, dT, hT ?? "0", minT ?? "0", sT ?? "0"].map(Number);
    const millis = frac ? Math.trunc(Number(`0.${frac}`) * 1000) : 0;

    let offsetMs = 0;
    if (zone && zone !== "Z") {
      const zm = /^([+-])(\d{2}):?(\d{2})$/.exec(zone)!;
      offsetMs = (zm[1] === "-" ? -1 : 1) * (Number(zm[2]) * 60 + Number(zm[3])) * 60_000;
    }

    // Reject rolled-over impossible calendar dates before applying offsets.
    const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis));
    if (
      wall.getUTCFullYear() !== year ||
      wall.getUTCMonth() !== month - 1 ||
      wall.getUTCDate() !== day ||
      wall.getUTCHours() !== hour ||
      wall.getUTCMinutes() !== minute ||
      wall.getUTCSeconds() !== second
    ) {
      return null;
    }
    return zone ? new Date(wall.getTime() - offsetMs) : new Date(year, month - 1, day, hour, minute, second, millis);
  }

  let normalized = /^\d{4}-\d{2}-\d{2} /.test(source) ? source.replace(" ", "T") : source;
  normalized = normalized
    .replace(/([+-]\d{2})(\d{2})$/, "$1:$2")
    .replace(/\.(\d+)([+-]\d{2}:?\d{2})$/, (_m, digits: string, z: string) =>
      `.${digits.length > 3 ? digits.slice(0, 3) : digits.padEnd(3, "0")}${z}`,
    );
  const epochSec = parseIsoTimestamp(normalized);
  return epochSec === null ? null : new Date(epochSec * 1000);
}

export function epoch(value: unknown): number | null {
  if (typeof value === "boolean" || value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const parsed = parseIsoLocal(value);
  return parsed ? parsed.getTime() / 1000 : null;
}

export function estimateTokens(value: unknown): number {
  const source = text(value);
  if (!source) return 0;
  const cjk = source.match(CJK_RE)?.length ?? 0;
  const other = Array.from(source).length - cjk;
  return Math.max(1, roundHalfEven(cjk * 0.75 + other * 0.26));
}

export function snippet(value: unknown, limit = 60): string {
  const cleaned = text(value).replace(/<[^>]{1,200}>/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(cleaned);
  return chars.length <= limit
    ? cleaned
    : `${chars.slice(0, Math.max(0, limit - 3)).join("").replace(/\s+$/, "")}...`;
}

export function modelTier(model: string): ModelTier {
  const name = model.toLowerCase();
  if (name.includes("flash")) return "flash";
  if (["high", "pro", "opus", "ultra", "xhigh"].some((t) => name.includes(t))) return "high";
  if (["medium", "sonnet", "haiku", "mini", "low"].some((t) => name.includes(t))) return "medium";
  return "other";
}

export function windowLimitFor(model: string, override: number): number {
  if (override > 0) return Math.trunc(override);
  return model.toLowerCase().includes("claude") ? CLAUDE_CONTEXT_WINDOW : DEFAULT_CONTEXT_WINDOW;
}

const CONTEXT_FIXED_BUCKET_KEYS = ["system_prompt", "system_tools", "mcp_tools", "skills", "memory_files"] as const;
const ALL_CONTEXT_BUCKET_KEYS = ["messages", "host_context", ...CONTEXT_FIXED_BUCKET_KEYS] as const;

/** Reconcile context breakdown buckets exactly with authoritative `totalUsed`. */
export function reconcileContextBuckets(bucketTokens: Record<string, number>, totalUsed: number): number {
  const target = Math.max(0, Math.trunc(Number.isFinite(totalUsed) ? totalUsed : 0));
  for (const key of ALL_CONTEXT_BUCKET_KEYS) {
    const value = bucketTokens[key];
    bucketTokens[key] = Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  }

  const sumKeys = (keys: readonly string[]) => keys.reduce((sum, key) => sum + bucketTokens[key], 0);
  let fixed = sumKeys(CONTEXT_FIXED_BUCKET_KEYS);
  if (fixed > target) {
    const scale = target / fixed;
    for (const key of CONTEXT_FIXED_BUCKET_KEYS) bucketTokens[key] = Math.floor(bucketTokens[key] * scale);
    bucketTokens.messages = 0;
    bucketTokens.host_context = Math.max(0, target - sumKeys(CONTEXT_FIXED_BUCKET_KEYS));
  } else {
    const budget = Math.max(0, target - fixed);
    bucketTokens.messages = Math.min(bucketTokens.messages, budget);
    bucketTokens.host_context = Math.max(0, budget - bucketTokens.messages);
  }

  const sum = sumKeys(ALL_CONTEXT_BUCKET_KEYS);
  if (sum > target) {
    let excess = sum - target;
    for (const key of ALL_CONTEXT_BUCKET_KEYS) {
      const trim = Math.min(bucketTokens[key], excess);
      bucketTokens[key] -= trim;
      excess -= trim;
      if (excess === 0) break;
    }
  } else if (sum < target) {
    bucketTokens.host_context += target - sum;
  }
  return sumKeys(ALL_CONTEXT_BUCKET_KEYS);
}

/** Exact session-cumulative main-session usage from `PLANNER_RESPONSE` steps only. */
export function sessionUsageFromSteps(steps: Dict[]): SessionTokenUsage {
  let uncached = 0;
  let cached = 0;
  let output = 0;
  let calls = 0;
  for (const step of steps) {
    if (step.type !== "PLANNER_RESPONSE") continue;
    const stepIn = Math.max(0, asInt(step.input_tokens));
    const stepCached = Math.max(0, asInt(step.cache_read_tokens));
    const stepOut = Math.max(0, asInt(step.output_tokens));
    if (step.has_token_data !== true && stepIn === 0 && stepCached === 0 && stepOut === 0) continue;
    calls += 1;
    uncached += stepIn;
    cached += stepCached;
    output += stepOut;
  }
  const inputTotal = uncached + cached;
  return {
    uncached_input_tokens: uncached,
    cached_tokens: cached,
    output_tokens: output,
    input_total_tokens: inputTotal,
    total_tokens: inputTotal + output,
    cache_hit_rate: inputTotal > 0 ? roundHalfEven(cached / inputTotal, 4) : null,
    calls,
    has_data: calls > 0,
  };
}

export function average(values: number[]): number {
  return values.length === 0 ? 0 : roundHalfEven(values.reduce((sum, v) => sum + v, 0) / values.length, 4);
}

export function rate(part: number, total: number): number {
  return total <= 0 ? 0 : roundHalfEven(part / total, 4);
}

const PBTXT_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };

export function unescapePbtxt(source: string): string {
  const out: string[] = [];
  for (let i = 0; i < source.length; ) {
    if (source[i] === "\\" && i + 1 < source.length) {
      const next = source[i + 1];
      if (next in PBTXT_ESCAPES) {
        out.push(PBTXT_ESCAPES[next]);
        i += 2;
        continue;
      }
      if (next === "u" && i + 6 <= source.length && /^[0-9a-fA-F]{4}$/.test(source.slice(i + 2, i + 6))) {
        out.push(String.fromCharCode(Number.parseInt(source.slice(i + 2, i + 6), 16)));
        i += 6;
        continue;
      }
      out.push(next);
      i += 2;
      continue;
    }
    out.push(source[i]);
    i += 1;
  }
  return out.join("");
}

function unquote(value: unknown): string {
  const source = text(value).trim();
  if (source.length >= 2 && source[0] === source[source.length - 1] && (source[0] === '"' || source[0] === "'")) {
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
  for (const [key, value] of Object.entries(args)) lowered[key.toLowerCase()] = value;
  for (const name of names) {
    const key = name.toLowerCase();
    if (key in lowered) {
      const value = unquote(lowered[key]);
      if (value) return value;
    }
  }
  return "";
}

export function expandUser(value: string): string {
  return expandHomePath(value);
}

export function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (value instanceof URL) return value.toString();
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

export function decodeUriBestEffort(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) =>
      Buffer.from(seq.slice(1).split("%").map((hex) => Number.parseInt(hex, 16))).toString("utf8"),
    );
  }
}

export function normPath(value: unknown): string {
  const source = unquote(value);
  if (!source) return "";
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
  if (!Array.isArray(items)) return [];
  const calls: Dict[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    let args = item.args;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = { _raw: args };
      }
    }
    calls.push({
      name: text(item.name),
      args: isRecord(args) ? args : {},
      call_id: text(item.call_id ?? item.callId ?? item.id) || null,
      status: text(item.status),
      sub_calls: normalizeToolCalls(item.sub_calls ?? item.subCalls ?? item.subtools ?? item.children),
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

export function sortedEntries(target: string, predicate: (entry: string) => boolean): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(target);
  } catch {
    return [];
  }
  return entries.filter(predicate).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function sameSignature(
  left: { mtimeNs: bigint; size: number } | null,
  right: { mtimeNs: bigint; size: number } | null,
): boolean {
  return Boolean(left && right && left.mtimeNs === right.mtimeNs && left.size === right.size);
}

/** Separator- and drive-case-normalized comparison key for path prefix checks. */
export function comparablePath(value: string): string {
  const slashed = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" || /^[A-Za-z]:\//.test(slashed) ? slashed.toLowerCase() : slashed;
}

/** Path-aware project match used by conversation selection and job filters. */
export function projectMatches(left: string | null, right: string | null): boolean {
  if (!left || !right) return false;
  const l = comparablePath(normPath(left));
  const r = comparablePath(normPath(right));
  return Boolean(l && r) && (l === r || l.startsWith(`${r}/`) || r.startsWith(`${l}/`));
}

export function turnLabel(step: Dict): string {
  let source = text(step.content)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/The current local time is:[^\n]*/gi, " ");
  const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(source);
  if (request) source = request[1];
  const cleaned = source
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return snippet(cleaned, 48) || "用户输入";
}

const READ_TOOLS = new Set(["read_file", "read", "view_file", "open_file"]);
const EDIT_TOOLS = new Set(["write_file", "edit_file", "replace_file_content"]);
const RUN_TOOLS = new Set(["run_command", "bash", "shell"]);
const IGNORED_TOOLS = new Set(["update_focus", "update_steps", "send_message"]);

export function toolLabel(step: Dict): string {
  for (const call of step.tool_calls) {
    const { name, args } = call;
    if (name === "call_mcp_tool") {
      const label = [argValue(args, "ServerName", "server"), argValue(args, "ToolName", "tool_name")]
        .filter(Boolean)
        .join(".");
      if (label) return snippet(`MCP: ${label}`, 60);
    }
    if (READ_TOOLS.has(name) || EDIT_TOOLS.has(name)) {
      const target = argValue(args, "Path", "path", "TargetFile", "file_path");
      if (target) return snippet(`${READ_TOOLS.has(name) ? "读取" : "编辑"}: ${path.basename(target)}`, 60);
    }
    if (RUN_TOOLS.has(name)) {
      const command = argValue(args, "CommandLine", "command", "cmd");
      if (command) return snippet(`运行: ${command}`, 60);
    }
    if (name && !IGNORED_TOOLS.has(name)) return snippet(name, 60);
  }
  return "";
}
