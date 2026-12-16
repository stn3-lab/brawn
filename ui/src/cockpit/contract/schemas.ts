/**
 * Defensive payload readers and shared scalar normalizers.
 *
 * `pick()` checks snake_case keys and their camelCase twins automatically so
 * wire payloads and re-hydrated view models normalize through one path.
 */

import type { CockpitFailureCode, CockpitGranularity, CockpitLifecycle, CockpitTone, ExecutorName } from "./types";

export type Json = Record<string, unknown>;

export const CANONICAL_EXECUTORS: readonly ExecutorName[] = ["dsh", "claude", "codex", "agy"];
export const COCKPIT_TONES: readonly CockpitTone[] = ["pass", "run", "warn", "fail", "queued", "verify"];

const toCamel = (key: string): string => key.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());

export const rec = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const hasKeys = (v: Json): boolean => Object.keys(v).length > 0;

export function pick(source: Json, ...keys: string[]): unknown {
  for (const key of keys) {
    const direct = source[key];
    if (direct !== undefined && direct !== null) return direct;
    if (key.includes("_")) {
      const camel = source[toCamel(key)];
      if (camel !== undefined && camel !== null) return camel;
    }
  }
  return undefined;
}

export const str = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : fallback;

export function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const parsed = Number(v);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Epoch-seconds timestamp: numbers pass through, ISO strings parse to seconds. */
export function stamp(v: unknown): number | null {
  const n = num(v);
  if (n !== null) return n;
  if (typeof v === "string" && v.trim()) {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed / 1000;
  }
  return null;
}

export function bool(v: unknown, fallback = false): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const t = v.trim();
    return t ? /^(1|true|yes|on)$/i.test(t) : fallback;
  }
  return fallback;
}

export const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));
/** Accept 0..1 fractions or 0..100 percentages; always return 0..100. */
export const pct = (v: unknown): number | null => { const n = num(v); return n === null ? null : n > 0 && n <= 1 ? n * 100 : n; };
/** Accept an already-percentage 0..100 value without rescaling; clamp to 0..100. */
export const pct100 = (v: unknown): number | null => { const n = num(v); return n === null ? null : clamp(n, 0, 100); };
export const posInt = (v: unknown): number | null => { const n = num(v); return n !== null && n > 0 ? Math.trunc(n) : null; };

export function firstText(...values: unknown[]): string {
  for (const v of values) { const s = str(v); if (s) return s; }
  return "";
}

/** First non-empty trimmed string across snake/camel keys. */
export function text(source: Json, ...keys: string[]): string {
  for (const k of keys) { const s = str(pick(source, k)); if (s) return s; }
  return "";
}

export const getNum = (s: Json, ...k: string[]): number | null => num(pick(s, ...k));
export const nn = (s: Json, ...k: string[]): number => Math.max(0, getNum(s, ...k) ?? 0);
export const getBool = (s: Json, k: string, fallback = false): boolean => bool(pick(s, k), fallback);
export const getPct = (s: Json, ...k: string[]): number | null => pct(pick(s, ...k));
export const getPct100 = (s: Json, ...k: string[]): number | null => pct100(pick(s, ...k));
export const getStamp = (s: Json, ...k: string[]): number | null => stamp(pick(s, ...k));

export function oneOfNull<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  const raw = str(v).toLowerCase();
  return (allowed as readonly string[]).includes(raw) ? (raw as T) : null;
}
export const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => oneOfNull(v, allowed) ?? fallback;

export function mapList<T>(value: unknown, mapper: (entry: unknown, index: number) => T | null): T[] {
  const out: T[] = [];
  const items = arr(value);
  for (let i = 0; i < items.length; i += 1) {
    const mapped = mapper(items[i], i);
    if (mapped !== null) out.push(mapped);
  }
  return out;
}

/** Mirrors backend invariant: `critical >= warn + 5` within [40, 98]. */
export const CONTEXT_WARN_MIN = 30;
export const CONTEXT_WARN_MAX = 90;
export const CONTEXT_CRITICAL_MIN = 40;
export const CONTEXT_CRITICAL_MAX = 98;
export const CONTEXT_THRESHOLD_GAP = 5;

export function clampContextThresholds(warnValue: number, criticalValue: number): { warn: number; critical: number } {
  const warn = clamp(Math.trunc(Number.isFinite(warnValue) ? warnValue : 60), CONTEXT_WARN_MIN, CONTEXT_WARN_MAX);
  const minCritical = Math.min(CONTEXT_CRITICAL_MAX, Math.max(CONTEXT_CRITICAL_MIN, warn + CONTEXT_THRESHOLD_GAP));
  const critical = clamp(Math.trunc(Number.isFinite(criticalValue) ? criticalValue : CONTEXT_CRITICAL_MAX), minCritical, CONTEXT_CRITICAL_MAX);
  return { warn, critical };
}

const GRANULARITY_MAP: Record<string, CockpitGranularity> = { coarse: "coarse", 粗: "coarse", fine: "fine", 细: "fine" };
const FAILURE_CODE_MAP: Record<string, Exclude<CockpitFailureCode, null>> = {
  timed_out: "timed_out", timeout: "timed_out",
  idle_timeout: "idle_timeout", idle: "idle_timeout",
  loop_guard: "loop_guard", loop: "loop_guard", tripped: "loop_guard",
  cancelled: "cancelled", canceled: "cancelled", cancel: "cancelled",
  failed: "failed", failure: "failed", error: "failed",
};
const LIFECYCLE_MAP: Record<string, CockpitLifecycle> = {
  tripped: "tripped", trip: "tripped", fault: "tripped", p0: "tripped",
  warn: "warn", warning: "warn", stalled: "warn", p1: "warn",
  running: "running", busy: "running", p2: "running",
  done: "done", ready: "done", complete: "done", p3: "done",
  idle: "idle", quiet: "idle", p4: "idle",
};

export const normalizeGranularity = (v: unknown): CockpitGranularity => GRANULARITY_MAP[str(v).toLowerCase()] ?? "balanced";
export const normalizeFailureCode = (v: unknown): CockpitFailureCode => FAILURE_CODE_MAP[str(v).toLowerCase()] ?? null;
export const normalizeLifecycle = (v: unknown): CockpitLifecycle | null => LIFECYCLE_MAP[str(v).toLowerCase()] ?? null;

export function formatCompact(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total >= 3600) return `${Math.floor(total / 3600)}h${Math.floor((total % 3600) / 60)}m`;
  if (total >= 60) return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
  return `${total}s`;
}
