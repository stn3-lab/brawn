// Usage windows (5h / today / 7d / all), costs and alerts inputs.

import type { MonitorSettings, UsageWindow } from "../../../shared/contracts/monitor";
import { formatCommaInt, roundHalfEven } from "../../shared/utils";
import {
  CONTEXT_CRITICAL_PCT,
  CONTEXT_WARN_PCT,
  DEFAULT_WINDOW,
  Dict,
  MonitorSettingsV2,
  TTL_WARNING_ENABLED,
  TTL_WARNING_MINUTES,
  VALID_WINDOWS,
} from "./types";
import { asInt, formatLocalDateKey, formatLocalIsoMinutes, formatMonthDay, isRecord, iso, rate, text } from "./helpers";
import { ContextMonitorState } from "./state";

export function inWindow(turn: Dict, start: Date, end: Date): boolean {
  const created: Date | null = turn.dt;
  return created instanceof Date && start.getTime() <= created.getTime() && created.getTime() <= end.getTime();
}

function startOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

export function buildDailyCalendar(conversations: Dict[], jobs: Dict[], end: Date, daysCount = 35): Dict[] {
  const startDay = startOfDay(end);
  startDay.setDate(startDay.getDate() - (daysCount - 1));
  const map = new Map<string, Dict>();
  for (let offset = 0; offset < daysCount; offset += 1) {
    const day = new Date(startDay);
    day.setDate(day.getDate() + offset);
    const key = formatLocalDateKey(day);
    map.set(key, {
      date_key: key,
      label: formatMonthDay(day),
      weekday: (day.getDay() + 6) % 7,
      uncached_input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      cold_start_tokens: 0,
      cold_start_count: 0,
      calls: 0,
      executor_tokens: 0,
      executor_uncached_tokens: 0,
    });
  }
  for (const conversation of conversations) {
    for (const turn of conversation.turns) {
      if (!(turn.dt instanceof Date)) continue;
      const bucket = map.get(formatLocalDateKey(startOfDay(turn.dt)));
      if (!bucket) continue;
      bucket.calls += 1;
      bucket.uncached_input_tokens += turn.input_tokens;
      bucket.cached_input_tokens += turn.cache_read_tokens;
      bucket.output_tokens += turn.output_tokens;
      if (turn.kind === "turn" && turn.is_cold_start) {
        bucket.cold_start_count += 1;
        bucket.cold_start_tokens += turn.input_tokens;
      }
    }
  }
  for (const job of jobs) {
    if (typeof job.start_epoch !== "number" || !Number.isFinite(job.start_epoch)) continue;
    const bucket = map.get(formatLocalDateKey(startOfDay(new Date(job.start_epoch * 1000))));
    if (!bucket) continue;
    const tele = isRecord(job.telemetry) ? job.telemetry : {};
    const jobIn = asInt(tele.input_tokens);
    const jobCached = asInt(tele.cached_input_tokens);
    const jobOut = asInt(tele.output_tokens);
    bucket.executor_tokens += asInt(tele.total_tokens) || jobIn + jobOut;
    bucket.executor_uncached_tokens += Math.max(0, jobIn - jobCached);
  }
  return [...map.values()];
}

function emptyTimelineBucket(key: string, label: string, floored: Date): Dict {
  return {
    bucket_key: key,
    label,
    uncached_input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    cold_start_tokens: 0,
    calls: 0,
    _start: floored,
  };
}

export function buildTimeline(records: Dict[], start: Date, end: Date, hourly: boolean): Dict[] {
  const bucketOf = (created: Date): [string, string, Date] => {
    if (hourly) {
      const floored = new Date(created);
      floored.setMinutes(0, 0, 0);
      return [formatLocalIsoMinutes(floored), `${String(floored.getHours()).padStart(2, "0")}:00`, floored];
    }
    const day = startOfDay(created);
    return [formatLocalDateKey(day), formatMonthDay(day), day];
  };

  const buckets = new Map<string, Dict>();
  for (const record of records) {
    if (!(record.dt instanceof Date)) continue;
    const [key, label, floored] = bucketOf(record.dt);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = emptyTimelineBucket(key, label, floored);
      buckets.set(key, bucket);
    }
    bucket.calls += 1;
    bucket.uncached_input_tokens += record.input_tokens;
    bucket.cached_input_tokens += record.cache_read_tokens;
    bucket.output_tokens += record.output_tokens;
    if (record.is_cold_start) bucket.cold_start_tokens += record.input_tokens;
  }

  const [, , first] = bucketOf(start);
  const [, , last] = bucketOf(end);
  const stepMs = hourly ? 3600_000 : 86_400_000;
  const expected: Array<[string, string, Date]> = [];
  for (let cursor = first; cursor.getTime() <= last.getTime() && expected.length < 400; ) {
    expected.push(bucketOf(cursor));
    cursor = new Date(cursor.getTime() + stepMs);
  }

  const ordered =
    expected.length >= 400
      ? [...buckets.values()].sort((a, b) => a._start.getTime() - b._start.getTime())
      : expected.map(([key, label, floored]) => buckets.get(key) ?? emptyTimelineBucket(key, label, floored));

  return ordered.map(({ _start, ...publicBucket }) => publicBucket);
}

interface UsageBucket {
  jobs: number;
  input_tokens: number;
  uncached_input_tokens: number;
  cache_creation_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cost_usd: number;
  [extra: string]: unknown;
}

function accumulateUsage(
  map: Map<string, UsageBucket>,
  key: string,
  meta: Dict,
  tokens: { input: number; uncached: number; creation: number; cached: number; output: number; total: number },
  costUsd: number | null,
): void {
  let entry = map.get(key);
  if (!entry) {
    entry = {
      ...meta,
      jobs: 0,
      input_tokens: 0,
      uncached_input_tokens: 0,
      cache_creation_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      cost_usd: 0,
    };
    map.set(key, entry);
  }
  entry.jobs += 1;
  entry.input_tokens += tokens.input;
  entry.uncached_input_tokens += tokens.uncached;
  entry.cache_creation_tokens += tokens.creation;
  entry.cached_input_tokens += tokens.cached;
  entry.output_tokens += tokens.output;
  entry.total_tokens += tokens.total;
  if (costUsd !== null) entry.cost_usd += costUsd;
}

function finalizeUsageBuckets(map: Map<string, UsageBucket>): Dict[] {
  return [...map.values()]
    .map((entry) => ({
      ...entry,
      cache_hit_rate: rate(entry.cached_input_tokens, entry.input_tokens),
      cost_usd: roundHalfEven(entry.cost_usd, 2),
    }))
    .sort((a, b) => b.total_tokens - a.total_tokens);
}

export function executorUsage(jobs: Dict[], start: Date, end: Date): Dict {
  const startEpoch = start.getTime() / 1000;
  const endEpoch = end.getTime() / 1000;
  const selected = jobs.filter((job) => job.start_epoch !== null && startEpoch <= job.start_epoch && job.start_epoch <= endEpoch);

  let inputTokens = 0;
  let cachedTokens = 0;
  let creationTokens = 0;
  let uncachedTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let cost = 0;
  let hasCost = false;
  const byExecutor = new Map<string, UsageBucket>();
  const byModel = new Map<string, UsageBucket>();

  for (const job of selected) {
    const tele = isRecord(job.telemetry) ? job.telemetry : {};
    const input = asInt(tele.input_tokens);
    const cached = asInt(tele.cached_input_tokens);
    const creation = asInt(tele.cache_creation_tokens);
    const uncached = Math.max(0, input - cached - creation);
    const output = asInt(tele.output_tokens);
    const total = asInt(tele.total_tokens) || input + output;
    inputTokens += input;
    cachedTokens += cached;
    creationTokens += creation;
    uncachedTokens += uncached;
    outputTokens += output;
    totalTokens += total;

    const jobCost = typeof tele.cost_usd === "number" && Number.isFinite(tele.cost_usd) ? tele.cost_usd : null;
    if (jobCost !== null) {
      cost += jobCost;
      hasCost = true;
    }

    const executor = job.executor || "unknown";
    const modelName = text(job.model) || text(tele.model) || executor;
    const tokens = { input, uncached, creation, cached, output, total };
    accumulateUsage(byExecutor, executor, { executor }, tokens, jobCost);
    accumulateUsage(byModel, `${executor}:${modelName}`, { model: modelName, executor }, tokens, jobCost);
  }

  return {
    total_jobs: selected.length,
    offloaded_total_tokens: totalTokens,
    input_tokens: inputTokens,
    uncached_input_tokens: uncachedTokens,
    cache_creation_tokens: creationTokens,
    cached_input_tokens: cachedTokens,
    output_tokens: outputTokens,
    cache_hit_rate: rate(cachedTokens, inputTokens),
    cost_usd: hasCost ? roundHalfEven(cost, 2) : 0,
    by_executor: finalizeUsageBuckets(byExecutor),
    by_model: finalizeUsageBuckets(byModel),
  };
}

/** Builds alert lists, window boundaries and usage aggregations. */
export class UsageMonitor {
  constructor(readonly state: ContextMonitorState) {}

  buildAlerts(conversation: Dict | null, context: Dict, _settings: MonitorSettingsV2, _now: Date): Dict[] {
    const alerts: Dict[] = [];
    if (conversation === null) return alerts;

    const totalUsed: number = context.total_used_tokens;
    const limit: number = context.window_limit;
    const warnTokens = Math.max(0, roundHalfEven(limit * (CONTEXT_WARN_PCT / 100)));
    const criticalLine = Math.max(0, roundHalfEven(limit * (CONTEXT_CRITICAL_PCT / 100)));

    if (totalUsed >= criticalLine && criticalLine > 0) {
      alerts.push({
        id: "context_critical",
        severity: "critical",
        title: "上下文过高，强烈建议 /compact",
        detail:
          `当前上下文 ${formatCommaInt(totalUsed)} tokens，已超过严重阈值 ` +
          `(${formatCommaInt(criticalLine)})。继续长任务可能触发强制压缩或缓存失效。`,
        action_hint: "尽快执行 /compact，或拆分为子任务后继续。",
      });
    } else if (totalUsed >= warnTokens) {
      alerts.push({
        id: "context_warning",
        severity: "warning",
        title: "上下文已超过预警线，建议阶段完成后 /compact",
        detail: `当前上下文 ${formatCommaInt(totalUsed)} tokens，已超过预警线 ${formatCommaInt(warnTokens)} tokens。`,
        action_hint: "当前阶段完成后执行 /compact，避免上下文过高影响推理质量。",
      });
    }

    const turns: Dict[] = conversation.turns;
    const latestTurn = [...turns].reverse().find((t) => t.kind === "turn" && t.in_active_window) ?? null;
    if (latestTurn?.is_cold_start) {
      alerts.push({
        id: "cold_start_latest",
        severity: "warning",
        title: "上一轮发生缓存冷启动",
        detail: `上一轮缓存读取为 0，${formatCommaInt(latestTurn.input_tokens)} tokens 需按新输入重新计费。`,
        action_hint: "保持连续对话节奏，避免长时间静默后继续同一会话。",
      });
    }

    const idleSec: number =
      latestTurn?.dt instanceof Date
        ? Math.max(0, (this.state._clock().getTime() - latestTurn.dt.getTime()) / 1000)
        : context.idle_sec;
    const ttlWindowSec = TTL_WARNING_MINUTES * 60;
    const ttlRemainingSec = Math.max(0, ttlWindowSec - idleSec);
    if (
      TTL_WARNING_ENABLED &&
      totalUsed >= 100_000 &&
      idleSec >= 240 &&
      idleSec <= 3600 &&
      ttlRemainingSec <= Math.min(90, ttlWindowSec * 0.35)
    ) {
      const minutes = Math.trunc(idleSec / 60);
      alerts.push({
        id: "cache_ttl_risk",
        severity: totalUsed >= 150_000 ? "warning" : "info",
        title: `上下文较重且已静默 ${minutes} 分钟，缓存可能即将失效`,
        detail:
          `当前上下文 ${formatCommaInt(totalUsed)} tokens，距上一轮已 ${minutes} 分钟。` +
          `估算缓存 TTL 窗口为 ${Math.round(ttlWindowSec / 60)} 分钟，剩余约 ${Math.round(ttlRemainingSec)} 秒。`,
        action_hint: "继续前建议 /compact，或在缓存过期后重新开始任务。",
      });
    }
    return alerts;
  }

  resolveWindow(
    window: string | null | undefined,
    _settings: MonitorSettings,
    conversations: Dict[],
    jobs: Dict[],
    now: Date,
  ): [UsageWindow, Date, string] {
    const normalized = window === "since_reset" ? "7d" : window;
    const key = VALID_WINDOWS.includes(normalized as UsageWindow) ? (normalized as UsageWindow) : DEFAULT_WINDOW;
    if (key === "5h") return [key, new Date(now.getTime() - 5 * 3600_000), "近 5 小时"];
    if (key === "today") return [key, startOfDay(now), "今天"];
    if (key === "all") {
      let earliest: Date | null = null;
      const consider = (candidate: Date): void => {
        if (earliest === null || candidate.getTime() < earliest.getTime()) earliest = candidate;
      };
      for (const conversation of conversations) consider(conversation.created_dt);
      for (const job of jobs) {
        if (job.start_epoch !== null) consider(new Date(job.start_epoch * 1000));
      }
      return [key, earliest ?? now, "全部时间"];
    }
    return ["7d", new Date(now.getTime() - 7 * 86_400_000), "近 7 天"];
  }

  buildUsage(
    conversations: Dict[],
    jobs: Dict[],
    start: Date,
    end: Date,
    windowKey: UsageWindow,
    includeHistory = true,
  ): Dict {
    let calls = 0;
    let uncached = 0;
    let cached = 0;
    let output = 0;
    let coldStartCount = 0;
    let coldStartTokens = 0;
    const byModel = new Map<string, Dict>();
    const byConversation: Dict[] = [];
    const timelineRecords: Dict[] = [];

    for (const conversation of conversations) {
      let convCalls = 0;
      let convUncached = 0;
      let convCached = 0;
      let convOutput = 0;
      let convCold = 0;
      let convLast: Date | null = null;
      for (const turn of conversation.turns) {
        if (!inWindow(turn, start, end)) continue;
        if (includeHistory) timelineRecords.push(turn);
        convCalls += 1;
        calls += 1;
        convUncached += turn.input_tokens;
        uncached += turn.input_tokens;
        convCached += turn.cache_read_tokens;
        cached += turn.cache_read_tokens;
        convOutput += turn.output_tokens;
        output += turn.output_tokens;
        if (convLast === null || turn.dt.getTime() > convLast.getTime()) convLast = turn.dt;
        if (turn.kind === "checkpoint") continue;

        if (turn.is_cold_start) {
          coldStartCount += 1;
          coldStartTokens += turn.input_tokens;
          convCold += 1;
        }
        const modelKey = turn.model || "unknown";
        let entry = byModel.get(modelKey);
        if (!entry) {
          entry = {
            model: modelKey,
            tier: turn.model_tier,
            calls: 0,
            uncached_input_tokens: 0,
            cached_input_tokens: 0,
            output_tokens: 0,
          };
          byModel.set(modelKey, entry);
        }
        entry.calls += 1;
        entry.uncached_input_tokens += turn.input_tokens;
        entry.cached_input_tokens += turn.cache_read_tokens;
        entry.output_tokens += turn.output_tokens;
      }
      if (convCalls) {
        byConversation.push({
          conversation_id: conversation.id,
          title: conversation.title,
          project_name: conversation.project_name,
          calls: convCalls,
          uncached_input_tokens: convUncached,
          cached_input_tokens: convCached,
          output_tokens: convOutput,
          cache_hit_rate: rate(convCached, convUncached + convCached),
          cold_start_count: convCold,
          last_active_at: iso(convLast),
        });
      }
    }

    const modelRows: Dict[] = [...byModel.values()]
      .map((entry): Dict => ({
        ...entry,
        cache_hit_rate: rate(entry.cached_input_tokens, entry.uncached_input_tokens + entry.cached_input_tokens),
      }))
      .sort((a, b) => b.uncached_input_tokens - a.uncached_input_tokens);
    byConversation.sort((a, b) => b.uncached_input_tokens - a.uncached_input_tokens);

    const totalPrompt = uncached + cached;
    const hourly = ["5h", "today"].includes(windowKey) && end.getTime() - start.getTime() <= 72 * 3600_000;
    return {
      gemini: {
        calls,
        uncached_input_tokens: uncached,
        cached_input_tokens: cached,
        output_tokens: output,
        total_prompt_tokens: totalPrompt,
        total_tokens: totalPrompt + output,
        cache_hit_rate: rate(cached, totalPrompt),
        cold_start_count: coldStartCount,
        cold_start_tokens: coldStartTokens,
        cold_start_share: rate(coldStartTokens, uncached),
        by_model: modelRows,
        by_conversation: byConversation.slice(0, 20),
        timeline: includeHistory ? buildTimeline(timelineRecords, start, end, hourly) : [],
        daily: includeHistory ? buildDailyCalendar(conversations, jobs, end) : [],
      },
      executors: executorUsage(jobs, start, end),
    };
  }
}
