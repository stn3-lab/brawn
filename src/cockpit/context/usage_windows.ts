// Usage windows (5h / today / 7d / all), costs and alerts inputs.

import type { MonitorSettings, UsageWindow } from "../../../shared/contracts/monitor";
import { formatCommaInt, roundHalfEven } from "../../shared/utils";
import { DEFAULT_WINDOW, Dict, MonitorSettingsV2, VALID_WINDOWS } from "./types";
import { asInt, formatLocalDateKey, formatLocalIsoMinutes, formatMonthDay, isRecord, iso, rate, text } from "./helpers";
import { ContextMonitorState } from "./state";

// -- usage -------------------------------------------------------------

export function inWindow(turn: Dict, start: Date, end: Date): boolean {
  const created: Date | null = turn.dt;
  if (created === null || !(created instanceof Date)) {
    return false;
  }
  return start.getTime() <= created.getTime() && created.getTime() <= end.getTime();
}

export function buildDailyCalendar(
  conversations: Dict[],
  jobs: Dict[],
  end: Date,
  daysCount = 35,
): Dict[] {
  const endDay = new Date(end);
  endDay.setHours(0, 0, 0, 0);
  const startDay = new Date(endDay);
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
      const dt: Date | null = turn.dt;
      if (!(dt instanceof Date)) continue;
      const day = new Date(dt);
      day.setHours(0, 0, 0, 0);
      const bucket = map.get(formatLocalDateKey(day));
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
    const day = new Date(job.start_epoch * 1000);
    day.setHours(0, 0, 0, 0);
    const bucket = map.get(formatLocalDateKey(day));
    if (!bucket) continue;
    const tele = isRecord(job.telemetry) ? job.telemetry : {};
    const jobIn = asInt(tele.input_tokens);
    const jobCached = asInt(tele.cached_input_tokens);
    const jobOut = asInt(tele.output_tokens);
    const jobTotal = asInt(tele.total_tokens) || jobIn + jobOut;
    bucket.executor_tokens += jobTotal;
    bucket.executor_uncached_tokens += Math.max(0, jobIn - jobCached);
  }
  return [...map.values()];
}

export function buildTimeline(
  records: Dict[],
  start: Date,
  end: Date,
  hourly: boolean,
): Dict[] {
  const bucketOf = (created: Date): [string, string, Date] => {
    if (hourly) {
      const floored = new Date(created);
      floored.setMinutes(0, 0, 0);
      return [formatLocalIsoMinutes(floored), `${String(floored.getHours()).padStart(2, "0")}:00`, floored];
    }
    const day = new Date(created);
    day.setHours(0, 0, 0, 0);
    return [formatLocalDateKey(day), formatMonthDay(day), day];
  };

  const buckets = new Map<string, Dict>();
  for (const record of records) {
    const created: Date | null = record.dt;
    if (!(created instanceof Date)) {
      continue;
    }
    const [key, label, floored] = bucketOf(created);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        bucket_key: key,
        label,
        uncached_input_tokens: 0,
        cached_input_tokens: 0,
        output_tokens: 0,
        cold_start_tokens: 0,
        calls: 0,
        _start: floored,
      };
      buckets.set(key, bucket);
    }
    bucket.calls += 1;
    bucket.uncached_input_tokens += record.input_tokens;
    bucket.cached_input_tokens += record.cache_read_tokens;
    bucket.output_tokens += record.output_tokens;
    if (record.is_cold_start) {
      bucket.cold_start_tokens += record.input_tokens;
    }
  }

  const [, , first] = bucketOf(start);
  const [, , last] = bucketOf(end);
  const stepMs = hourly ? 3600_000 : 86_400_000;
  const expected: Array<[string, string, Date]> = [];
  let cursor = first;
  let guard = 0;
  while (cursor.getTime() <= last.getTime() && guard < 400) {
    expected.push(bucketOf(cursor));
    cursor = new Date(cursor.getTime() + stepMs);
    guard += 1;
  }

  let ordered: Dict[];
  if (guard >= 400) {
    ordered = [...buckets.values()].sort(
      (left, right) => left._start.getTime() - right._start.getTime(),
    );
  } else {
    ordered = expected.map(([key, label, floored]) => {
      return (
        buckets.get(key) ?? {
          bucket_key: key,
          label,
          uncached_input_tokens: 0,
          cached_input_tokens: 0,
          output_tokens: 0,
          cold_start_tokens: 0,
          calls: 0,
          _start: floored,
        }
      );
    });
  }
  return ordered.map((bucket) => {
    const { _start, ...publicBucket } = bucket;
    return publicBucket;
  });
}

export function executorUsage(jobs: Dict[], start: Date, end: Date): Dict {
  const startEpoch = start.getTime() / 1000;
  const endEpoch = end.getTime() / 1000;
  const selected = jobs.filter((job) => {
    const value = job.start_epoch;
    return value !== null && startEpoch <= value && value <= endEpoch;
  });

  let inputTokens = 0;
  let cachedTokens = 0;
  let creationTokens = 0;
  let uncachedTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let cost = 0;
  let hasCost = false;
  const byExecutor = new Map<string, Dict>();
  const byModel = new Map<string, Dict>();

  for (const job of selected) {
    const tele = isRecord(job.telemetry) ? job.telemetry : {};
    const jobInput = asInt(tele.input_tokens);
    const jobCached = asInt(tele.cached_input_tokens);
    const jobCreation = asInt(tele.cache_creation_tokens);
    const jobUncached = Math.max(0, jobInput - jobCached - jobCreation);
    const jobOutput = asInt(tele.output_tokens);
    const jobTotal = asInt(tele.total_tokens) || jobInput + jobOutput;
    inputTokens += jobInput;
    cachedTokens += jobCached;
    creationTokens += jobCreation;
    uncachedTokens += jobUncached;
    outputTokens += jobOutput;
    totalTokens += jobTotal;
    const jobCost = tele.cost_usd;
    const hasJobCost =
      typeof jobCost === "number" && Number.isFinite(jobCost);
    if (hasJobCost) {
      cost += jobCost;
      hasCost = true;
    }
    const executor = job.executor || "unknown";
    let entry = byExecutor.get(executor);
    if (!entry) {
      entry = {
        executor,
        jobs: 0,
        input_tokens: 0,
        uncached_input_tokens: 0,
        cache_creation_tokens: 0,
        total_tokens: 0,
        cached_input_tokens: 0,
        output_tokens: 0,
        cost_usd: 0,
      };
      byExecutor.set(executor, entry);
    }
    entry.jobs += 1;
    entry.input_tokens += jobInput;
    entry.uncached_input_tokens += jobUncached;
    entry.cache_creation_tokens += jobCreation;
    entry.total_tokens += jobTotal;
    entry.cached_input_tokens += jobCached;
    entry.output_tokens += jobOutput;
    if (hasJobCost) {
      entry.cost_usd += jobCost;
    }

    const modelName = text(job.model) || text(tele.model) || executor;
    const modelKey = `${executor}:${modelName}`;
    let modelEntry = byModel.get(modelKey);
    if (!modelEntry) {
      modelEntry = {
        model: modelName,
        executor,
        jobs: 0,
        input_tokens: 0,
        uncached_input_tokens: 0,
        cache_creation_tokens: 0,
        cached_input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        cost_usd: 0,
      };
      byModel.set(modelKey, modelEntry);
    }
    modelEntry.jobs += 1;
    modelEntry.input_tokens += jobInput;
    modelEntry.uncached_input_tokens += jobUncached;
    modelEntry.cache_creation_tokens += jobCreation;
    modelEntry.cached_input_tokens += jobCached;
    modelEntry.output_tokens += jobOutput;
    modelEntry.total_tokens += jobTotal;
    if (hasJobCost) {
      modelEntry.cost_usd += jobCost;
    }
  }

  const executors = [...byExecutor.values()].map((entry) => ({
    executor: entry.executor,
    jobs: entry.jobs,
    input_tokens: entry.input_tokens,
    uncached_input_tokens: entry.uncached_input_tokens,
    cache_creation_tokens: entry.cache_creation_tokens,
    total_tokens: entry.total_tokens,
    cached_input_tokens: entry.cached_input_tokens,
    output_tokens: entry.output_tokens,
    cache_hit_rate: rate(entry.cached_input_tokens, entry.input_tokens),
    cost_usd: roundHalfEven(entry.cost_usd, 2),
  }));
  executors.sort((left, right) => right.total_tokens - left.total_tokens);

  const executorModels = [...byModel.values()].map((entry) => ({
    model: entry.model,
    executor: entry.executor,
    jobs: entry.jobs,
    input_tokens: entry.input_tokens,
    uncached_input_tokens: entry.uncached_input_tokens,
    cache_creation_tokens: entry.cache_creation_tokens,
    cached_input_tokens: entry.cached_input_tokens,
    output_tokens: entry.output_tokens,
    total_tokens: entry.total_tokens,
    cache_hit_rate: rate(entry.cached_input_tokens, entry.input_tokens),
    cost_usd: roundHalfEven(entry.cost_usd, 2),
  }));
  executorModels.sort((left, right) => right.total_tokens - left.total_tokens);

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
    by_executor: executors,
    by_model: executorModels,
  };
}

/**
 * Builds alert lists, window boundaries and usage aggregations. Only shared
 * state is needed; the context builder is composed separately by the monitor.
 */
export class UsageMonitor {
  constructor(readonly state: ContextMonitorState) {}

  buildAlerts(
    conversation: Dict | null,
    context: Dict,
    settings: MonitorSettingsV2,
    now: Date,
  ): Dict[] {
    const alerts: Dict[] = [];
    if (conversation === null) {
      return alerts;
    }
    const totalUsed: number = context.total_used_tokens;
    const limit: number = context.window_limit;
    const warnPct = Math.max(30, Math.min(90, asInt(settings.context_warn_pct, 60)));
    const criticalPct = Math.max(
      Math.max(warnPct + 5, 40),
      Math.min(98, asInt(settings.context_critical_pct, 80)),
    );
    const warnTokens = Math.max(0, roundHalfEven(limit * (warnPct / 100)));
    const criticalLine = Math.max(0, roundHalfEven(limit * (criticalPct / 100)));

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
        detail: `当前上下文 ${formatCommaInt(totalUsed)} tokens，已超过预警线 ${formatCommaInt(
          warnTokens,
        )} tokens。`,
        action_hint: "当前阶段完成后执行 /compact，避免上下文过高影响推理质量。",
      });
    }

    const turns: Dict[] = conversation.turns;
    const latestTurn =
      [...turns].reverse().find((turn) => turn.kind === "turn" && turn.in_active_window) ?? null;
    if (latestTurn !== null && latestTurn.is_cold_start) {
      alerts.push({
        id: "cold_start_latest",
        severity: "warning",
        title: "上一轮发生缓存冷启动",
        detail: `上一轮缓存读取为 0，${formatCommaInt(
          latestTurn.input_tokens,
        )} tokens 需按新输入重新计费。`,
        action_hint: "保持连续对话节奏，避免长时间静默后继续同一会话。",
      });
    }

    let idleSec: number = context.idle_sec;
    if (latestTurn !== null && latestTurn.dt instanceof Date) {
      idleSec = Math.max(0, (this.state._clock().getTime() - latestTurn.dt.getTime()) / 1000);
    }
    const ttlWindowSec = Math.max(1, asInt(settings.ttl_warning_minutes, 5)) * 60;
    const ttlWarnSec = Math.min(90, ttlWindowSec * 0.35);
    const ttlRemainingSec = Math.max(0, ttlWindowSec - idleSec);
    if (
      settings.ttl_warning_enabled !== false &&
      totalUsed >= 100_000 &&
      idleSec >= 240 &&
      idleSec <= 3600 &&
      ttlRemainingSec <= ttlWarnSec
    ) {
      const minutes = Math.trunc(idleSec / 60);
      const severity = totalUsed >= 150_000 ? "warning" : "info";
      alerts.push({
        id: "cache_ttl_risk",
        severity,
        title: `上下文较重且已静默 ${minutes} 分钟，缓存可能即将失效`,
        detail:
          `当前上下文 ${formatCommaInt(totalUsed)} tokens，距上一轮已 ${minutes} 分钟。` +
          `估算缓存 TTL 窗口为 ${Math.round(ttlWindowSec / 60)} 分钟，剩余约 ${Math.round(
            ttlRemainingSec,
          )} 秒。`,
        action_hint: "继续前建议 /compact，或在缓存过期后重新开始任务。",
      });
    }
    return alerts;
  }

  resolveWindow(
    window: string | null | undefined,
    settings: MonitorSettings,
    conversations: Dict[],
    jobs: Dict[],
    now: Date,
  ): [UsageWindow, Date, string] {
    // Legacy callers may still pass `"since_reset"`; normalize it to the
    // rolling 7-day window instead of a hardcoded weekday boundary.
    const normalized = window === "since_reset" ? "7d" : window;
    const key = VALID_WINDOWS.includes(normalized as UsageWindow)
      ? (normalized as UsageWindow)
      : DEFAULT_WINDOW;
    if (key === "5h") {
      return [key, new Date(now.getTime() - 5 * 3600_000), "近 5 小时"];
    }
    if (key === "today") {
      const start = new Date(now);
      start.setHours(0, 0, 0, 0);
      return [key, start, "今天"];
    }
    if (key === "all") {
      let earliest: Date | null = null;
      for (const conversation of conversations) {
        const candidate: Date = conversation.created_dt;
        if (earliest === null || candidate.getTime() < earliest.getTime()) {
          earliest = candidate;
        }
      }
      for (const job of jobs) {
        if (job.start_epoch === null) {
          continue;
        }
        const candidate = new Date(job.start_epoch * 1000);
        if (earliest === null || candidate.getTime() < earliest.getTime()) {
          earliest = candidate;
        }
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
        if (!inWindow(turn, start, end)) {
          continue;
        }
        timelineRecords.push(turn);
        if (turn.kind === "checkpoint") {
          convCalls += 1;
          calls += 1;
          convUncached += turn.input_tokens;
          uncached += turn.input_tokens;
          convCached += turn.cache_read_tokens;
          cached += turn.cache_read_tokens;
          convOutput += turn.output_tokens;
          output += turn.output_tokens;
          if (convLast === null || turn.dt.getTime() > convLast.getTime()) {
            convLast = turn.dt;
          }
          continue;
        }
        convCalls += 1;
        calls += 1;
        convUncached += turn.input_tokens;
        uncached += turn.input_tokens;
        convCached += turn.cache_read_tokens;
        cached += turn.cache_read_tokens;
        convOutput += turn.output_tokens;
        output += turn.output_tokens;
        if (convLast === null || turn.dt.getTime() > convLast.getTime()) {
          convLast = turn.dt;
        }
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

    const modelRows: Dict[] = [];
    for (const entry of byModel.values()) {
      const prompt = entry.uncached_input_tokens + entry.cached_input_tokens;
      modelRows.push({
        ...entry,
        cache_hit_rate: rate(entry.cached_input_tokens, prompt),
      });
    }
    modelRows.sort((left, right) => right.uncached_input_tokens - left.uncached_input_tokens);
    byConversation.sort((left, right) => right.uncached_input_tokens - left.uncached_input_tokens);

    const totalPrompt = uncached + cached;
    const span = end.getTime() - start.getTime();
    const hourly =
      ["5h", "today"].includes(windowKey) && span <= 72 * 3600_000;
    const timeline = buildTimeline(timelineRecords, start, end, hourly);
    const daily = buildDailyCalendar(conversations, jobs, end);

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
        timeline,
        daily,
      },
      executors: executorUsage(jobs, start, end),
    };
  }
}

