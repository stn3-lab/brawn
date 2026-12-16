/**
 * Context-window, ledger and usage-window normalization.
 */

import { t } from "../../i18n";
import type { JobView } from "./jobs";
import {
  CONTEXT_WARN_MAX, CONTEXT_WARN_MIN, arr, bool, clamp, clampContextThresholds,
  firstText, getBool, getNum, getPct, getPct100, hasKeys, mapList, nn, pick, rec, str, text,
} from "./schemas";
import type { Json } from "./schemas";
import type {
  CockpitComparisonMain, CockpitComparisonSubagents, CockpitContext, CockpitContextBucket,
  CockpitLedger, CockpitSegment, CockpitSegmentKey, CockpitTurn, CockpitUsage, CockpitUsageBucket,
} from "./types";

const SEGMENT_ORDER: readonly CockpitSegmentKey[] = ["system", "tools", "mcp", "rules", "history"];
const SEGMENT_PATTERNS: ReadonlyArray<[RegExp, CockpitSegmentKey]> = [
  [/system[_\s-]*prompt|系统提示|系统指令/, "system"],
  [/system[_\s-]*tool|内置工具|工具定义/, "tools"],
  [/mcp|skill|工具服务|技能/, "mcp"],
  [/memor|rule|规则|记忆|memory[_\s-]*file/, "rules"],
  [/message|history|conversation|对话|历史/, "history"],
];

function readSegments(context: Json, tokens: number, windowLimit: number): CockpitSegment[] {
  const merged = new Map<CockpitSegmentKey, CockpitSegment>();
  const add = (key: CockpitSegmentKey, pctVal: number, tok: number): void => {
    const existing = merged.get(key);
    if (existing) { existing.pct += pctVal; existing.tokens += tok; }
    else merged.set(key, { key, label: t(`cockpit.${key}`), pct: pctVal, tokens: tok });
  };
  for (const entry of arr(context.buckets)) {
    const bucket = rec(entry);
    const haystack = `${str(bucket.key)} ${str(bucket.label)}`.toLowerCase();
    const key = SEGMENT_PATTERNS.find(([re]) => re.test(haystack))?.[1];
    if (!key) continue;
    const tok = getNum(bucket, "tokens") ?? 0;
    add(key, getPct100(bucket, "pct") ?? (windowLimit > 0 ? (tok / windowLimit) * 100 : 0), tok);
  }
  if (merged.size === 0 && tokens > 0) add("history", windowLimit > 0 ? (tokens / windowLimit) * 100 : 0, tokens);
  return SEGMENT_ORDER.map((k) => merged.get(k)).filter((s): s is CockpitSegment => s !== undefined);
}

function readSessionTurns(rawTurns: unknown): CockpitTurn[] {
  return mapList(rawTurns, (entry): CockpitTurn | null => {
    const turn = rec(entry);
    if (str(turn.kind).toLowerCase() === "checkpoint") {
      return { hit: 0, gapSec: getNum(turn, "gap_sec"), newTokens: 0, cold: false, expected: true, label: text(turn, "label") || t("cockpit.checkpoint") };
    }
    const hit = getPct(turn, "cache_hit_rate", "hit");
    if (hit === null) return null;
    const cachedRead = getNum(turn, "cache_read_tokens") ?? 0;
    // `input_tokens` is uncached input; only fall back to `total_prompt_tokens - cache_read_tokens`.
    const uncachedInput = getNum(turn, "input_tokens");
    const totalPrompt = getNum(turn, "total_prompt_tokens");
    return {
      hit: clamp(hit, 0, 100),
      gapSec: getNum(turn, "gap_sec"),
      newTokens: Math.max(0, uncachedInput ?? (totalPrompt === null ? 0 : totalPrompt - cachedRead)),
      cold: getBool(turn, "is_cold_start"),
      expected: getBool(turn, "expected"),
      label: text(turn, "label") || t("cockpit.turn", { n: getNum(turn, "turn_number") ?? 0 }),
    };
  }).slice(-12);
}

function weightedCacheHit(jobs: readonly JobView[]): number | null {
  let weighted = 0;
  let total = 0;
  for (const job of jobs) {
    if (job.cacheHit === null || job.tokens <= 0) continue;
    weighted += job.cacheHit * job.tokens;
    total += job.tokens;
  }
  return total > 0 ? weighted / total : null;
}

function readComparisonTokens(raw: Json) {
  const total = nn(raw, "total_tokens");
  const cached = nn(raw, "cached_tokens");
  const uncached = Math.max(0, getNum(raw, "uncached_input_tokens") ?? Math.max(0, total - cached));
  const output = Math.max(0, getNum(raw, "output_tokens") ?? Math.max(0, total - cached - uncached));
  const inputTotal = cached + uncached;
  return {
    totalTokens: total || cached + uncached + output,
    cachedTokens: cached,
    uncachedInputTokens: uncached,
    outputTokens: output,
    cacheHitRate: getPct(raw, "cache_hit_rate") ?? (inputTotal > 0 ? (cached / inputTotal) * 100 : null),
    hasData: getBool(raw, "has_data") || total > 0,
  };
}

export function readComparisonMain(value: unknown): CockpitComparisonMain {
  const raw = rec(value);
  const base = readComparisonTokens(raw);
  const calls = nn(raw, "calls", "call_count");
  return { ...base, calls, hasData: base.hasData || calls > 0 };
}

export function readComparisonSubagents(value: unknown): CockpitComparisonSubagents {
  const raw = rec(value);
  return { ...readComparisonTokens(raw), jobCount: nn(raw, "job_count"), toolCalls: nn(raw, "tool_calls") };
}

export function normalizeContext(contextRaw: unknown, source: Json, jobs: readonly JobView[]): CockpitContext {
  const ctx = rec(contextRaw);
  const settings = rec(ctx.settings);
  const windowLimit = Math.max(1, getNum(ctx, "window_limit", "context_window") ?? 512_000);
  const tokens = nn(ctx, "total_tokens", "total_used_tokens", "used_tokens", "tokens");
  const usedPct = getPct100(ctx, "used_pct") ?? clamp((tokens / windowLimit) * 100, 0, 100);
  const warnLine = Math.max(1, getNum(ctx, "warn_tokens", "warn_line", "compact_warn_tokens") ?? getNum(settings, "compact_warn_tokens") ?? 150_000);
  const turnSummary = rec(pick(ctx, "turn_summary"));
  const sessionTurns = readSessionTurns(pick(ctx, "turns", "recent_turns"));
  const fallbackTurns: CockpitTurn[] = sessionTurns.length
    ? []
    : jobs.filter((j) => j.cacheHit !== null && j.turns > 0).slice(0, 12).reverse().map((j) => ({
        hit: clamp(j.cacheHit ?? 0, 0, 100), gapSec: null, newTokens: j.tokens, cold: false, expected: false, label: j.title,
      }));
  const turns = sessionTurns.length > 0 ? sessionTurns : fallbackTurns;
  const idleSec = getNum(ctx, "idle_sec");
  const ttlRisk = bool(pick(ctx, "ttl_risk", "cache_ttl_risk")) || getBool(source, "ttl_risk");
  const ttlWindowSec = Math.max(60, getNum(ctx, "ttl_window_sec") ?? 300);
  const buckets = mapList(ctx.buckets, (entry): CockpitContextBucket | null => {
    const b = rec(entry);
    const key = text(b, "key", "id", "kind");
    const label = text(b, "label", "name", "title") || key;
    if (!key && !label) return null;
    return {
      key: key || label, label: label || key,
      tokens: nn(b, "tokens", "token_count"),
      pct: clamp(getPct100(b, "pct", "percent") ?? 0, 0, 100),
      kind: text(b, "kind", "type") || "bucket",
    };
  });
  const thresholds = clampContextThresholds(
    clamp(getPct100(ctx, "warn_pct", "context_warn_pct") ?? 60, CONTEXT_WARN_MIN, CONTEXT_WARN_MAX),
    getPct100(ctx, "critical_pct", "context_critical_pct") ?? 80,
  );
  const mainSessionUsage = readComparisonMain(pick(ctx, "main_session_usage", "session_usage"));
  const sessionUsage = readComparisonMain(pick(ctx, "session_usage"));
  const rawTurnsList = arr(ctx.turns);
  const checkpointIdx = rawTurnsList.findIndex((entry) => str(rec(entry).kind).toLowerCase() === "checkpoint");
  return {
    conversationId: text(ctx, "conversation_id"),
    hasData: tokens > 0 || arr(ctx.buckets).length > 0 || sessionTurns.length > 0 || jobs.length > 0,
    tokens, windowLimit, usedPct, warnLine,
    reservePct: clamp(getPct100(ctx, "autocompact_buffer_pct", "reserve_pct") ?? 5, 0, 40),
    cacheHit: getPct(ctx, "cache_hit_rate") ?? getPct(turnSummary, "latest_cache_hit_rate") ?? weightedCacheHit(jobs),
    cacheDrop: getBool(ctx, "cache_drop") || (getBool(turnSummary, "latest_is_cold_start") && getBool(ctx, "unexpected_drop")),
    latestColdStart: getBool(ctx, "is_latest_cold_start"),
    ttlRisk,
    ttlLeftSec: getNum(ctx, "ttl_remaining_sec", "ttl_left_sec", "ttl_left") ?? (ttlRisk && idleSec !== null ? Math.max(0, 300 - idleSec) : 0),
    idleSec,
    segments: readSegments(ctx, tokens, windowLimit),
    turns,
    turnSource: sessionTurns.length > 0 ? "session" : fallbackTurns.length > 0 ? "executors" : "none",
    compactAt: turns !== sessionTurns ? null : getNum(ctx, "compact_at", "checkpoint_index") ?? (checkpointIdx >= 0 && rawTurnsList.length <= 12 ? checkpointIdx : null),
    compactionCount: nn(ctx, "compaction_count"),
    settings,
    totalUsedTokens: Math.max(0, getNum(ctx, "total_used_tokens") ?? tokens),
    buckets,
    turnSummary,
    ttlWarningEnabled: getBool(ctx, "ttl_warning_enabled", true),
    ttlWindowSec,
    ttlRemainingSec: Math.max(0, getNum(ctx, "ttl_remaining_sec") ?? Math.max(0, ttlWindowSec - (idleSec ?? 0))),
    warnPct: thresholds.warn,
    criticalPct: thresholds.critical,
    activeProjectRoot: text(ctx, "active_project_root"),
    sessionUsage: sessionUsage.hasData ? sessionUsage : mainSessionUsage,
    mainSessionUsage,
  };
}

function sumJobs(jobs: readonly JobView[]): { tokens: number; turns: number; cost: number | null } {
  let tokens = 0;
  let turns = 0;
  let costSum = 0;
  let costCount = 0;
  for (const job of jobs) {
    tokens += job.tokens;
    turns += job.turns;
    if (job.cost !== null) { costSum += job.cost; costCount += 1; }
  }
  return { tokens, turns, cost: costCount > 0 ? costSum : null };
}

export function normalizeLedger(source: Json, jobs: readonly JobView[], context: CockpitContext): CockpitLedger {
  const ledger = rec(pick(source, "ledger", "savings_ledger"));
  const ctx = rec(source.context);
  const totals = sumJobs(jobs);
  const localTokens = getNum(ledger, "local_tokens", "executor_tokens") ?? getNum(ctx, "local_tokens") ?? totals.tokens;
  const brainTokens =
    getNum(ledger, "brain_tokens", "antigravity_tokens") ??
    getNum(ctx, "brain_tokens") ??
    getNum(source, "brain_tokens") ??
    (context.hasData ? context.tokens : null);
  return {
    brainTokens,
    brainTurns: getNum(ledger, "brain_turns", "antigravity_turns") ?? getNum(ctx, "brain_turns") ?? getNum(rec(ctx.turn_summary), "all_turns"),
    localTokens,
    localTurns: getNum(ledger, "local_turns", "executor_turns") ?? getNum(ctx, "local_turns") ?? totals.turns,
    localCost: getNum(ledger, "local_cost_usd", "executor_cost_usd") ?? getNum(ctx, "local_cost_usd") ?? totals.cost,
    offloadPct: getPct(ledger, "offload_pct") ?? getPct(ctx, "offload_pct"),
    savedTokens: getNum(ledger, "saved_tokens_estimate", "saved_tokens") ?? getNum(ctx, "saved_tokens_estimate", "saved_tokens"),
    savedNote:
      firstText(pick(ledger, "saved_note", "callout")) ||
      (brainTokens !== null && localTokens > 0 && brainTokens + localTokens > 0
        ? t("cockpit.savedShare", { share: Math.round((localTokens / (brainTokens + localTokens)) * 100) })
        : t("cockpit.savedLocal")),
  };
}

function usageBucket(value: unknown): CockpitUsageBucket {
  const b = rec(value);
  return {
    tokens: nn(b, "tok", "tokens", "total_tokens"),
    cost: getNum(b, "cost", "cost_usd", "local_cost_usd"),
    inputTokens: getNum(b, "input_tokens") ?? undefined,
    outputTokens: getNum(b, "output_tokens") ?? undefined,
    cacheHitRate: getPct(b, "cache_hit_rate"),
    coldStartCount: getNum(b, "cold_start_count") ?? undefined,
    localTokens: getNum(b, "local_tokens") ?? undefined,
    localCost: getNum(b, "local_cost_usd") ?? undefined,
    totalJobs: getNum(b, "total_jobs") ?? undefined,
  };
}

export function normalizeUsage(source: Json, contextRaw: Json, jobs: readonly JobView[]): CockpitUsage {
  const direct = rec(pick(source, "usage", "usage_windows"));
  const usage = hasKeys(direct) ? direct : rec(contextRaw.usage);
  const { tokens, cost } = sumJobs(jobs);
  const fallback: CockpitUsageBucket = { tokens, cost };
  const pickWindow = (ctxKey: string, usageKeys: string[]): CockpitUsageBucket => {
    const ctxVal = pick(contextRaw, ctxKey);
    if (ctxVal !== undefined) return usageBucket(ctxVal);
    const bucket = usageBucket(pick(usage, ...usageKeys));
    return bucket.tokens || bucket.cost !== null ? bucket : fallback;
  };
  return {
    fiveHour: pickWindow("usage_5h", ["5h", "five_hour"]),
    sinceReset: pickWindow("usage_since_reset", ["reset", "since_reset"]),
  };
}
