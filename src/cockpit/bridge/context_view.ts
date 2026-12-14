// Context / token usage cards and the session scorecard.
import { roundHalfEven } from "../../shared/utils";
import type { ContextMonitor, SessionTokenUsage } from "../context_monitor";
import { isTaskResolved } from "../../jobs/resolution";
import {
  asInt,
  asNumber,
  asString,
  compactUsage,
  HEAVY_CONTEXT_TOKENS,
  isDict,
  percent,
  statusText,
} from "./shared";
import type {
  CockpitContext,
  CockpitSessionComparison,
  CockpitSessionScorecard,
  CockpitUsageSummary,
  Dict,
} from "./types";
export function ttlState(
  context: Dict,
  settings: Dict,
): {
  ttl_risk: boolean;
  ttl_remaining_sec: number;
  ttl_window_sec: number;
  ttl_warning_enabled: boolean;
} {
  const idleSec = Math.max(0, asNumber(context.idle_sec));
  const ttlMinutes = Math.max(1, Math.min(30, asInt(settings.ttl_warning_minutes, 5)));
  const ttlWindowSec = ttlMinutes * 60;
  const ttlWarnSec = Math.min(90, ttlWindowSec * 0.35);
  const remain = Math.max(0, ttlWindowSec - idleSec);
  const total = asNumber(context.total_used_tokens);
  const enabled = settings.ttl_warning_enabled !== false;
  return {
    ttl_risk: enabled && total >= HEAVY_CONTEXT_TOKENS && remain <= ttlWarnSec,
    ttl_remaining_sec: roundHalfEven(remain, 1),
    ttl_window_sec: ttlWindowSec,
    ttl_warning_enabled: enabled,
  };
}

export function cockpitContext(
  monitor: ContextMonitor,
  projectRoot: string | null,
  window: string | null,
  conversationId: string | null,
  jobs: Dict[],
  precomputed?: {
    primary: unknown;
    windows: Record<string, CockpitUsageSummary>;
  },
): CockpitContext {
  const snapshot = precomputed ?? monitor.snapshotWithWindows(
    conversationId,
    window,
    projectRoot,
  );
  const selected = snapshot.primary as Dict;
  const windows = snapshot.windows;
  const usageWindows: Record<string, CockpitUsageSummary> = windows;
  const fiveHourSummary = usageWindows["5h"] ?? compactUsage(selected);
  const sinceResetSummary = usageWindows.since_reset ?? compactUsage(selected);
  const context = isDict(selected.context) ? selected.context : {};
  const turnSummary = isDict(context.turn_summary) ? context.turn_summary : {};
  const settings = isDict(selected.settings) ? selected.settings : {};
  const ttl = ttlState(context, settings);
  const usage = compactUsage(selected);
  const warnPct = Math.max(
    30,
    Math.min(90, asInt(settings.context_warn_pct ?? context.warn_pct, 60)),
  );
  const criticalPct = Math.max(
    Math.max(warnPct + 5, 40),
    Math.min(98, asInt(settings.context_critical_pct ?? context.critical_pct, 80)),
  );
  const windowLimit = asInt(context.window_limit);
  const sessionUsage: SessionTokenUsage =
    isDict(context.session_usage)
      ? {
          uncached_input_tokens: asInt(context.session_usage.uncached_input_tokens),
          cached_tokens: asInt(context.session_usage.cached_tokens),
          output_tokens: asInt(context.session_usage.output_tokens),
          input_total_tokens: asInt(context.session_usage.input_total_tokens),
          total_tokens: asInt(context.session_usage.total_tokens),
          cache_hit_rate:
            context.session_usage.cache_hit_rate === null
              ? null
              : asNumber(context.session_usage.cache_hit_rate),
          calls: asInt(context.session_usage.calls),
          has_data: context.session_usage.has_data === true,
        }
      : {
          uncached_input_tokens: 0,
          cached_tokens: 0,
          output_tokens: 0,
          input_total_tokens: 0,
          total_tokens: 0,
          cache_hit_rate: null,
          calls: 0,
          has_data: false,
        };
  const brainTokens = usage.total_tokens;
  const localTokens = usage.local_tokens;
  const brainTurns = isDict(selected.usage?.gemini) ? asInt(selected.usage.gemini.calls) : 0;
  const localTurns = jobs.reduce((sum, job) => {
    const telemetry = isDict(job.telemetry) ? job.telemetry : {};
    return sum + asInt(telemetry.turns);
  }, 0);
  const combined = brainTokens + localTokens;

  return {
    conversation_id: selected.active_conversation_id ?? null,
    total_tokens: asInt(context.total_used_tokens),
    window_limit: asInt(context.window_limit),
    used_pct: asNumber(context.used_pct),
    // Derived from the live percentage threshold; `compact_warn_tokens` is not
    // consulted.
    warn_tokens:
      windowLimit > 0
        ? Math.max(0, roundHalfEven(windowLimit * (warnPct / 100)))
        : 0,
    cache_hit_rate: asNumber(turnSummary.latest_cache_hit_rate),
    is_latest_cold_start: Boolean(turnSummary.latest_is_cold_start),
    idle_sec: Math.max(0, asNumber(context.idle_sec)),
    ttl_risk: ttl.ttl_risk,
    ttl_remaining_sec: ttl.ttl_remaining_sec,
    ttl_warning_enabled: ttl.ttl_warning_enabled,
    ttl_window_sec: ttl.ttl_window_sec,
    warn_pct: warnPct,
    critical_pct: criticalPct,
    active_project_root:
      asString(context.active_project_root) ||
      (projectRoot && projectRoot !== "__all__" ? projectRoot : null),
    session_usage: sessionUsage,
    main_session_usage: sessionUsage,
    buckets: Array.isArray(context.buckets) ? context.buckets : [],
    recent_turns: Array.isArray(context.turns) ? context.turns.slice(-12) : [],
    turns: Array.isArray(context.turns) ? context.turns : [],
    turn_summary: turnSummary,
    deferred: Array.isArray(context.deferred) ? context.deferred : [],
    details: isDict(context.details) ? context.details : {},
    conversations: Array.isArray(selected.conversations) ? selected.conversations : [],
    alerts: Array.isArray(selected.alerts) ? selected.alerts : [],
    usage_5h: fiveHourSummary,
    usage_since_reset: sinceResetSummary,
    usage_windows: usageWindows,
    usage_window: asString(selected.window, "since_reset"),
    usage_window_label: asString(selected.window_label),
    usage_window_start_iso: asString(selected.window_start_iso),
    brain_tokens: brainTokens,
    brain_turns: brainTurns,
    local_tokens: localTokens,
    local_turns: localTurns,
    local_cost_usd: usage.local_cost_usd,
    offload_pct: percent(localTokens, combined),
    saved_tokens_estimate: Math.max(0, localTokens - brainTokens),
    settings,
  };
}

/**
 * Session-level "token-saving report card".
 *
 * Every number is derived from job telemetry / the live context payload; the
 * only estimate is `estimated_brain_tokens_saved`, deliberately defined as the
 * subagents' *net-new input tokens* (a measurable lower bound of tokens the
 * brain did not have to ingest) and documented in `_basis`.
 */
export function sessionScorecardFor(
  jobs: Dict[],
  context: CockpitContext,
  pendingCount: number,
  measuredAt: number,
): CockpitSessionScorecard {
  const running = new Set(["running", "queued", "pending", "starting", "in_progress"]);
  const failed = new Set(["failed", "timed_out", "timeout", "interrupted", "canceled", "cancelled"]);
  let completedCount = 0;
  let runningCount = 0;
  let failedCount = 0;
  let tokensTotal = 0;
  let cachedTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let toolCalls = 0;
  let wallMs = 0;
  let netNewInput = 0;
  const byExecutor: Record<string, { tasks: number; tokens: number; token_share: number }> = {
    dsh: { tasks: 0, tokens: 0, token_share: 0 },
    claude: { tasks: 0, tokens: 0, token_share: 0 },
    codex: { tasks: 0, tokens: 0, token_share: 0 },
    agy: { tasks: 0, tokens: 0, token_share: 0 },
  };

  for (const job of jobs) {
    const status = statusText(job.status);
    if (status === "completed") completedCount += 1;
    else if (running.has(status)) runningCount += 1;
    else if (failed.has(status) && !isTaskResolved(job, jobs)) failedCount += 1;

    const telemetry = isDict(job.telemetry) ? job.telemetry : {};
    const tokens = Math.max(0, asInt(telemetry.total_tokens));
    const cached = Math.max(0, asInt(telemetry.cached_input_tokens));
    const input = Math.max(0, asInt(telemetry.input_tokens));
    const output = Math.max(0, asInt(telemetry.output_tokens));
    const netNew = Math.max(0, asInt(telemetry.net_new_input_tokens));
    tokensTotal += tokens;
    cachedTokens += cached;
    inputTokens += input;
    outputTokens += output;
    netNewInput += netNew;
    toolCalls += Math.max(0, asInt(telemetry.tool_calls));
    wallMs += Math.max(0, Math.round(asNumber(job.elapsed_sec) * 1000));

    const executor = statusText(job.executor);
    if (executor === "dsh" || executor === "claude" || executor === "codex" || executor === "agy") {
      byExecutor[executor].tasks += 1;
      byExecutor[executor].tokens += tokens;
    }
  }

  for (const key of Object.keys(byExecutor)) {
    byExecutor[key].token_share = percent(byExecutor[key].tokens, tokensTotal);
  }

  const brainTokens = Math.max(0, asInt(context.total_tokens));
  const brainLimit = Math.max(0, asInt(context.window_limit));
  const combined = tokensTotal + brainTokens;
  const mainUsage = context.session_usage;
  const subagentTotal = inputTokens + outputTokens;
  const comparison: CockpitSessionComparison = {
    main: {
      uncached_input_tokens: mainUsage.uncached_input_tokens,
      cached_tokens: mainUsage.cached_tokens,
      output_tokens: mainUsage.output_tokens,
      input_total_tokens: mainUsage.input_total_tokens,
      total_tokens: mainUsage.total_tokens,
      cache_hit_rate: mainUsage.cache_hit_rate,
      calls: mainUsage.calls,
      has_data: mainUsage.has_data,
    },
    subagents: {
      // `telemetry.input_tokens` already includes cached tokens, so uncached is
      // read from `net_new_input_tokens` rather than subtracting again.
      uncached_input_tokens: netNewInput,
      cached_tokens: cachedTokens,
      output_tokens: outputTokens,
      total_tokens: subagentTotal,
      cache_hit_rate:
        inputTokens > 0 ? roundHalfEven(cachedTokens / inputTokens, 4) : null,
      job_count: jobs.length,
      tool_calls: toolCalls,
      has_data: jobs.length > 0 && subagentTotal > 0,
    },
  };

  return {
    tasks_total: jobs.length,
    tasks_completed: completedCount,
    tasks_running: runningCount,
    tasks_failed: failedCount,
    subagent_tokens_total: tokensTotal,
    subagent_cached_tokens: cachedTokens,
    subagent_cache_hit_rate:
      inputTokens > 0 ? roundHalfEven(cachedTokens / inputTokens, 4) : 0,
    subagent_tool_calls: toolCalls,
    subagent_wall_ms: wallMs,
    by_executor: {
      dsh: { ...byExecutor.dsh },
      claude: { ...byExecutor.claude },
      codex: { ...byExecutor.codex },
      agy: { ...byExecutor.agy },
    },
    brain_context_tokens: brainTokens,
    brain_context_limit: brainLimit,
    brain_used_pct: asNumber(context.used_pct),
    offload_ratio: percent(tokensTotal, combined),
    offload_ratio_basis:
      "子代理总 token / (子代理总 token + 当前会话主脑上下文 token)，单位百分比。",
    estimated_brain_tokens_saved: netNewInput,
    estimated_brain_tokens_saved_basis:
      "保守下限：子代理遥测中的净新增输入 token 合计（不含输出与主脑重放成本）；" +
      "实际节省通常更高，因此只作为可追溯的下限估算。",
    pending_completions_count: pendingCount,
    comparison,
    inputs: {
      brain_tokens_in_window: Math.max(0, asInt(context.brain_tokens)),
      subagent_net_new_input_tokens: netNewInput,
      measured_at: measuredAt,
    },
  };
}
