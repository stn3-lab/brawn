/**
 * Context-window, ledger and usage-window normalization.
 *
 * Segments, turns, buckets and comparisons feed the Brain Context Popover;
 * ledger savings come from objective telemetry deltas only, so a missing value
 * stays `null` rather than being rendered as zero.
 */

import type { JobView } from "./jobs";
import { CONTEXT_WARN_MAX, CONTEXT_WARN_MIN, arr, bool, clamp, clampContextThresholds, firstText, num, pct, pct100, pick, rec, str } from "./schemas";
import type { Json } from "./schemas";
import type { CockpitComparisonMain, CockpitComparisonSubagents, CockpitContext, CockpitContextBucket, CockpitLedger, CockpitSegment, CockpitSegmentKey, CockpitTurn, CockpitUsage, CockpitUsageBucket } from "./types";
import { t } from "../../i18n";

export const SEGMENT_LABEL_KEYS: Record<CockpitSegmentKey, string> = {
  system: "cockpit.system",
  tools: "cockpit.tools",
  mcp: "cockpit.mcp",
  rules: "cockpit.rules",
  history: "cockpit.history",
};

export function segmentLabel(key: CockpitSegmentKey): string {
  return t(SEGMENT_LABEL_KEYS[key]);
}

export const SEGMENT_ORDER: CockpitSegmentKey[] = ["system", "tools", "mcp", "rules", "history"];

export function segmentKey(rawKey: string, rawLabel: string): CockpitSegmentKey | null {
  const text = `${rawKey} ${rawLabel}`.toLowerCase();
  if (/system[_\s-]*prompt|系统提示|系统指令/.test(text)) return "system";
  if (/system[_\s-]*tool|内置工具|工具定义/.test(text)) return "tools";
  if (/mcp|skill|工具服务|技能/.test(text)) return "mcp";
  if (/memor|rule|规则|记忆|memory[_\s-]*file/.test(text)) return "rules";
  if (/message|history|conversation|对话|历史/.test(text)) return "history";
  return null;
}

export function mergeSegments(items: readonly CockpitSegment[]): CockpitSegment[] {
  const merged = new Map<CockpitSegmentKey, CockpitSegment>();
  for (const item of items) {
    const existing = merged.get(item.key);
    if (existing) {
      existing.pct += item.pct;
      existing.tokens += item.tokens;
    } else {
      merged.set(item.key, { ...item });
    }
  }
  return SEGMENT_ORDER.map((key) => merged.get(key)).filter((segment): segment is CockpitSegment => segment !== undefined);
}

export function readSegments(context: Json, tokens: number, windowLimit: number): CockpitSegment[] {
  const items: CockpitSegment[] = [];
  for (const entry of arr(context.buckets)) {
    const bucket = rec(entry);
    const key = segmentKey(str(pick(bucket, "key")), str(pick(bucket, "label")));
    if (!key) continue;
    const bucketTokens = num(pick(bucket, "tokens")) ?? 0;
    const pctValue = pct100(pick(bucket, "pct")) ?? (windowLimit > 0 ? (bucketTokens / windowLimit) * 100 : 0);
    items.push({ key, label: segmentLabel(key), pct: pctValue, tokens: bucketTokens });
  }
  if (items.length === 0 && tokens > 0) {
    items.push({ key: "history", label: segmentLabel("history"), pct: windowLimit > 0 ? (tokens / windowLimit) * 100 : 0, tokens });
  }
  return mergeSegments(items);
}

export function readSessionTurns(context: Json): CockpitTurn[] {
  return arr(context.turns)
    .map((entry): CockpitTurn | null => {
      const turn = rec(entry);
      if (str(turn.kind).toLowerCase() === "checkpoint") {
        return {
          hit: 0,
          gapSec: num(pick(turn, "gap_sec", "gapSec")),
          newTokens: 0,
          cold: false,
          expected: true,
          label: firstText(pick(turn, "label"), t("cockpit.checkpoint")),
        };
      }
      const hit = pct(pick(turn, "cache_hit_rate", "cacheHitRate", "hit"));
      if (hit === null) return null;
      const kind = str(turn.kind).toLowerCase();
      const cachedRead = num(pick(turn, "cache_read_tokens", "cacheReadTokens")) ?? 0;
      // `input_tokens` is defined by the backend as *uncached* input. Payloads
      // that only carry `total_prompt_tokens` derive uncached as total prompt
      // minus cache reads; never subtract cache from `input_tokens`.
      const uncachedInput = num(pick(turn, "input_tokens", "inputTokens"));
      const sortedPrompt = num(pick(turn, "total_prompt_tokens", "totalPromptTokens"));
      return {
        hit: clamp(hit, 0, 100),
        gapSec: num(pick(turn, "gap_sec", "gapSec")),
        newTokens: Math.max(
          0,
          uncachedInput ?? (sortedPrompt === null ? 0 : sortedPrompt - cachedRead),
        ),
        cold: bool(pick(turn, "is_cold_start", "isColdStart")),
        expected: kind === "checkpoint" || bool(pick(turn, "expected")),
        label: firstText(
          pick(turn, "label"),
          t("cockpit.turn", { n: num(pick(turn, "turn_number", "turnNumber")) ?? 0 }),
        ),
      };
    })
    .filter((turn): turn is CockpitTurn => turn !== null)
    .slice(-12);
}

export function executorTurns(jobs: readonly JobView[]): CockpitTurn[] {
  return jobs
    .filter((job) => job.cacheHit !== null && job.turns > 0)
    .slice(0, 12)
    .reverse()
    .map((job) => ({
      hit: clamp(job.cacheHit ?? 0, 0, 100),
      gapSec: null,
      newTokens: job.tokens,
      cold: false,
      expected: false,
      label: job.title,
    }));
}

/** Token-weighted cache hit across executor jobs, used when context data is thin. */
export function weightedCacheHit(jobs: readonly JobView[]): number | null {
  let weighted = 0;
  let total = 0;
  for (const job of jobs) {
    if (job.cacheHit === null || job.tokens <= 0) continue;
    weighted += job.cacheHit * job.tokens;
    total += job.tokens;
  }
  return total > 0 ? weighted / total : null;
}

export function compactCheckpoint(context: Json): number | null {
  const explicit = num(pick(context, "compact_at", "compactAt", "checkpoint_index"));
  if (explicit !== null) return explicit;
  const checkpoint = arr(context.turns).findIndex((entry) => str(rec(entry).kind).toLowerCase() === "checkpoint");
  if (checkpoint >= 0) {
    const length = arr(context.turns).length;
    if (length <= 12) return checkpoint;
  }
  return null;
}

export function readContextBucket(value: unknown): CockpitContextBucket | null {
  const bucket = rec(value);
  if (Object.keys(bucket).length === 0) return null;
  const key = firstText(pick(bucket, "key", "id", "kind"));
  const label = firstText(pick(bucket, "label", "name", "title"), key);
  if (!key && !label) return null;
  return {
    key: key || label,
    label: label || key,
    tokens: Math.max(0, num(pick(bucket, "tokens", "token_count", "tokenCount")) ?? 0),
    pct: clamp(pct100(pick(bucket, "pct", "percent")) ?? 0, 0, 100),
    kind: firstText(pick(bucket, "kind", "type"), "bucket"),
  };
}

export function readComparisonMain(value: unknown): CockpitComparisonMain {
  const main = rec(value);
  const total = Math.max(0, num(pick(main, "total_tokens", "totalTokens")) ?? 0);
  const cached = Math.max(0, num(pick(main, "cached_tokens", "cachedTokens")) ?? 0);
  const uncached = Math.max(
    0,
    num(pick(main, "uncached_input_tokens", "uncachedInputTokens")) ?? Math.max(0, total - cached),
  );
  const output = Math.max(0, num(pick(main, "output_tokens", "outputTokens")) ?? Math.max(0, total - cached - uncached));
  const calls = Math.max(0, num(pick(main, "calls", "call_count", "callCount")) ?? 0);
  const hit = pct(pick(main, "cache_hit_rate", "cacheHitRate"));
  const inputTotal = cached + uncached;
  return {
    totalTokens: total || cached + uncached + output,
    cachedTokens: cached,
    uncachedInputTokens: uncached,
    outputTokens: output,
    cacheHitRate: hit ?? (inputTotal > 0 ? (cached / inputTotal) * 100 : null),
    calls,
    hasData: bool(pick(main, "has_data", "hasData")) || total > 0 || calls > 0,
  };
}

export function readComparisonSubagents(value: unknown): CockpitComparisonSubagents {
  const sub = rec(value);
  const total = Math.max(0, num(pick(sub, "total_tokens", "totalTokens")) ?? 0);
  const cached = Math.max(0, num(pick(sub, "cached_tokens", "cachedTokens")) ?? 0);
  const uncached = Math.max(
    0,
    num(pick(sub, "uncached_input_tokens", "uncachedInputTokens")) ?? Math.max(0, total - cached),
  );
  const output = Math.max(0, num(pick(sub, "output_tokens", "outputTokens")) ?? Math.max(0, total - cached - uncached));
  const hit = pct(pick(sub, "cache_hit_rate", "cacheHitRate"));
  const inputTotal = cached + uncached;
  return {
    totalTokens: total || cached + uncached + output,
    cachedTokens: cached,
    uncachedInputTokens: uncached,
    outputTokens: output,
    cacheHitRate: hit ?? (inputTotal > 0 ? (cached / inputTotal) * 100 : null),
    jobCount: Math.max(0, num(pick(sub, "job_count", "jobCount")) ?? 0),
    toolCalls: Math.max(0, num(pick(sub, "tool_calls", "toolCalls")) ?? 0),
    hasData: bool(pick(sub, "has_data", "hasData")) || total > 0,
  };
}

export function emptyComparisonMain(): CockpitComparisonMain {
  return {
    totalTokens: 0,
    cachedTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheHitRate: null,
    calls: 0,
    hasData: false,
  };
}

export function normalizeContext(contextRaw: unknown, source: Json, jobs: readonly JobView[]): CockpitContext {
  const context = rec(contextRaw);
  const settings = rec(pick(context, "settings"));
  const windowLimit = Math.max(1, num(pick(context, "window_limit", "windowLimit", "context_window", "contextWindow")) ?? 512_000);
  const tokens = Math.max(
    0,
    num(pick(context, "total_tokens", "totalTokens", "total_used_tokens", "totalUsedTokens", "used_tokens", "usedTokens", "tokens")) ?? 0,
  );
  const usedPct = pct100(pick(context, "used_pct", "usedPct")) ?? clamp((tokens / windowLimit) * 100, 0, 100);
  const warnLine = Math.max(
    1,
    num(
      pick(
        context,
        "warn_tokens",
        "warnTokens",
        "warn_line",
        "warnLine",
        "compact_warn_tokens",
        "compactWarnTokens",
      ),
    ) ??
      num(pick(settings, "compact_warn_tokens", "compactWarnTokens")) ??
      150_000,
  );
  const reservePct = clamp(pct100(pick(context, "autocompact_buffer_pct", "autocompactBufferPct", "reserve_pct", "reservePct")) ?? 5, 0, 40);
  const turnSummary = rec(pick(context, "turn_summary", "turnSummary"));
  const cacheHitRaw =
    pct(pick(context, "cache_hit_rate", "cacheHitRate")) ??
    pct(pick(turnSummary, "latest_cache_hit_rate", "latestCacheHitRate")) ??
    weightedCacheHit(jobs);
  const sessionTurns = readSessionTurns({
    ...context,
    turns: pick(context, "turns", "recent_turns", "recentTurns"),
  });
  const fallbackTurns = sessionTurns.length === 0 ? executorTurns(jobs) : [];
  const turns = sessionTurns.length > 0 ? sessionTurns : fallbackTurns;
  const idleSec = num(pick(context, "idle_sec", "idleSec"));
  const latestColdStart = bool(pick(context, "is_latest_cold_start", "isLatestColdStart"));
  const ttlRisk =
    bool(pick(context, "ttl_risk", "ttlRisk", "cache_ttl_risk", "cacheTtlRisk")) ||
    bool(pick(source, "ttl_risk", "ttlRisk"));
  const ttlLeftRaw = num(
    pick(context, "ttl_remaining_sec", "ttlRemainingSec", "ttl_left_sec", "ttlLeftSec", "ttl_left", "ttlLeft"),
  );
  const fallbackTtl = ttlRisk && idleSec !== null ? Math.max(0, 300 - idleSec) : 0;
  const ttlLeftSec = ttlLeftRaw ?? fallbackTtl;
  const cacheDrop =
    bool(pick(context, "cache_drop", "cacheDrop")) ||
    (bool(pick(turnSummary, "latest_is_cold_start", "latestIsColdStart")) &&
      bool(pick(context, "unexpected_drop", "unexpectedDrop")));
  const hasSegments = arr(context.buckets).length > 0;
  const buckets = arr(context.buckets)
    .map(readContextBucket)
    .filter((bucket): bucket is CockpitContextBucket => bucket !== null);
  const warnPctRaw = num(pick(context, "warn_pct", "warnPct", "context_warn_pct", "contextWarnPct"));
  const criticalPctRaw = num(pick(context, "critical_pct", "criticalPct", "context_critical_pct", "contextCriticalPct"));
  const thresholds = clampContextThresholds(
    clamp(pct100(warnPctRaw) ?? 60, CONTEXT_WARN_MIN, CONTEXT_WARN_MAX),
    pct100(criticalPctRaw) ?? 80,
  );
  const warnPct = thresholds.warn;
  const criticalPct = thresholds.critical;
  const ttlWarningEnabled = context.ttl_warning_enabled === undefined
    ? true
    : bool(pick(context, "ttl_warning_enabled", "ttlWarningEnabled"));
  const ttlWindowSec = Math.max(60, num(pick(context, "ttl_window_sec", "ttlWindowSec")) ?? 300);
  const ttlRemainingSec = Math.max(
    0,
    num(pick(context, "ttl_remaining_sec", "ttlRemainingSec")) ?? Math.max(0, ttlWindowSec - (idleSec ?? 0)),
  );
  const mainSessionUsage = readComparisonMain(
    pick(context, "main_session_usage", "mainSessionUsage", "session_usage", "sessionUsage"),
  );
  const sessionUsage = readComparisonMain(pick(context, "session_usage", "sessionUsage"));
  return {
    conversationId: firstText(pick(context, "conversation_id", "conversationId")),
    hasData: tokens > 0 || hasSegments || sessionTurns.length > 0 || jobs.length > 0,
    tokens,
    windowLimit,
    usedPct,
    warnLine,
    reservePct,
    cacheHit: cacheHitRaw,
    cacheDrop,
    latestColdStart,
    ttlRisk,
    ttlLeftSec,
    idleSec,
    segments: readSegments(context, tokens, windowLimit),
    turns,
    turnSource: sessionTurns.length > 0 ? "session" : fallbackTurns.length > 0 ? "executors" : "none",
    compactAt: turns === sessionTurns ? compactCheckpoint(context) : null,
    compactionCount: Math.max(0, num(pick(context, "compaction_count", "compactionCount")) ?? 0),
    settings,
    totalUsedTokens: Math.max(0, num(pick(context, "total_used_tokens", "totalUsedTokens")) ?? tokens),
    buckets,
    turnSummary,
    ttlWarningEnabled,
    ttlWindowSec,
    ttlRemainingSec,
    warnPct,
    criticalPct,
    activeProjectRoot: firstText(pick(context, "active_project_root", "activeProjectRoot")),
    sessionUsage: sessionUsage.hasData ? sessionUsage : mainSessionUsage,
    mainSessionUsage,
  };
}

export function normalizeLedger(source: Json, jobs: readonly JobView[], context: CockpitContext): CockpitLedger {
  const ledger = rec(pick(source, "ledger", "savings_ledger", "savingsLedger"));
  const contextRaw = rec(pick(source, "context"));
  const localTokens =
    num(pick(ledger, "local_tokens", "localTokens", "executor_tokens", "executorTokens")) ??
    num(pick(contextRaw, "local_tokens", "localTokens")) ??
    jobs.reduce((total, job) => total + job.tokens, 0);
  const localTurns =
    num(pick(ledger, "local_turns", "localTurns", "executor_turns", "executorTurns")) ??
    num(pick(contextRaw, "local_turns", "localTurns")) ??
    jobs.reduce((total, job) => total + job.turns, 0);
  const costValues = jobs.map((job) => job.cost).filter((cost): cost is number => cost !== null);
  const localCost =
    num(pick(ledger, "local_cost_usd", "localCostUsd", "executor_cost_usd", "executorCostUsd")) ??
    num(pick(contextRaw, "local_cost_usd", "localCostUsd")) ??
    (costValues.length ? costValues.reduce((total, cost) => total + cost, 0) : null);
  const brainTokens =
    num(pick(ledger, "brain_tokens", "brainTokens", "antigravity_tokens", "antigravityTokens")) ??
    num(pick(contextRaw, "brain_tokens", "brainTokens")) ??
    num(pick(source, "brain_tokens", "brainTokens")) ??
    (context.hasData ? context.tokens : null);
  const brainTurns =
    num(pick(ledger, "brain_turns", "brainTurns", "antigravity_turns", "antigravityTurns")) ??
    num(pick(contextRaw, "brain_turns", "brainTurns")) ??
    num(pick(rec(contextRaw.turn_summary), "all_turns", "allTurns")) ??
    null;
  const offloadPct =
    pct(pick(ledger, "offload_pct", "offloadPct")) ??
    pct(pick(contextRaw, "offload_pct", "offloadPct")) ??
    null;
  const savedTokens =
    num(pick(ledger, "saved_tokens_estimate", "savedTokensEstimate", "saved_tokens", "savedTokens")) ??
    num(pick(contextRaw, "saved_tokens_estimate", "savedTokensEstimate", "saved_tokens", "savedTokens")) ??
    null;
  const providedNote = firstText(pick(ledger, "saved_note", "savedNote", "callout"));
  let savedNote = providedNote;
  if (!savedNote) {
    if (brainTokens !== null && localTokens > 0 && brainTokens + localTokens > 0) {
      const share = Math.round((localTokens / (brainTokens + localTokens)) * 100);
      savedNote = t("cockpit.savedShare", { share });
    } else {
      savedNote = t("cockpit.savedLocal");
    }
  }
  return {
    brainTokens,
    brainTurns,
    localTokens,
    localTurns,
    localCost,
    offloadPct,
    savedTokens,
    savedNote,
  };
}

export function usageBucket(value: unknown): CockpitUsageBucket {
  const bucket = rec(value);
  return {
    tokens: Math.max(0, num(pick(bucket, "tok", "tokens", "total_tokens", "totalTokens")) ?? 0),
    cost: num(pick(bucket, "cost", "cost_usd", "costUsd", "local_cost_usd", "localCostUsd")),
    inputTokens: num(pick(bucket, "input_tokens", "inputTokens")) ?? undefined,
    outputTokens: num(pick(bucket, "output_tokens", "outputTokens")) ?? undefined,
    cacheHitRate: pct(pick(bucket, "cache_hit_rate", "cacheHitRate")),
    coldStartCount: num(pick(bucket, "cold_start_count", "coldStartCount")) ?? undefined,
    localTokens: num(pick(bucket, "local_tokens", "localTokens")) ?? undefined,
    localCost: num(pick(bucket, "local_cost_usd", "localCostUsd")) ?? undefined,
    totalJobs: num(pick(bucket, "total_jobs", "totalJobs")) ?? undefined,
  };
}

export function normalizeUsage(source: Json, contextRaw: Json, jobs: readonly JobView[]): CockpitUsage {
  const usage = rec(pick(source, "usage", "usage_windows", "usageWindows")) || rec(pick(contextRaw, "usage"));
  const fiveHour = usageBucket(pick(usage, "5h", "five_hour", "fiveHour"));
  const sinceReset = usageBucket(pick(usage, "reset", "since_reset", "sinceReset"));
  const contextFiveHour = usageBucket(pick(contextRaw, "usage_5h", "usage5h"));
  const contextSinceReset = usageBucket(pick(contextRaw, "usage_since_reset", "usageSinceReset"));
  const totalTokens = jobs.reduce((total, job) => total + job.tokens, 0);
  const costValues = jobs.map((job) => job.cost).filter((cost): cost is number => cost !== null);
  const totalCost = costValues.length ? costValues.reduce((total, cost) => total + cost, 0) : null;
  const hasContextFiveHour = pick(contextRaw, "usage_5h", "usage5h") !== undefined;
  const hasContextSinceReset = pick(contextRaw, "usage_since_reset", "usageSinceReset") !== undefined;
  return {
    fiveHour:
      hasContextFiveHour
        ? contextFiveHour
        : fiveHour.tokens || fiveHour.cost !== null
          ? fiveHour
          : { tokens: totalTokens, cost: totalCost },
    sinceReset:
      hasContextSinceReset
        ? contextSinceReset
        : sinceReset.tokens || sinceReset.cost !== null
          ? sinceReset
          : { tokens: totalTokens, cost: totalCost },
  };
}
