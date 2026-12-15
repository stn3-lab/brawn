// Loop-health evaluation, warning thresholds, and batch/project health rollups.

import { isTaskResolved, resumedParentIdsOf } from "../jobs/resolution";
import { roundHalfEven } from "../shared/utils";
import { emptyTelemetry, isDict, toInt } from "./usage_parsers";

type Dict = Record<string, any>;

export const WARN_CONSECUTIVE_ERRORS = 5;
export const WARN_TURNS = 60;
export const WARN_TOTAL_TOKENS = 15_000_000;

const FAILED_STATUSES = new Set(["failed", "timed_out", "interrupted", "canceled", "cancelled"]);
const TERMINAL_STATUSES = new Set([...FAILED_STATUSES, "completed"]);

export interface LoopHealthOptions {
  status?: string | null;
  timeoutReason?: string | null;
  persisted?: string | null;
}

/** Return `[loop_health, loop_warning_reason]` from telemetry + persisted state. */
export function evaluateLoopHealth(
  telemetry: Dict | null | undefined,
  options: LoopHealthOptions = {},
): [string, string | null] {
  if (options.timeoutReason === "loop_guard" || options.persisted === "tripped") {
    return ["tripped", "循环熔断：达到硬性循环/预算上限"];
  }

  const tele = telemetry || {};
  const normalized = String(options.status ?? "").trim().toLowerCase().replace(/-/g, "_");
  const consecutive = toInt(tele.consecutive_errors);
  const turns = toInt(tele.turns);
  const totalTokens = toInt(tele.total_tokens);

  if (TERMINAL_STATUSES.has(normalized)) {
    if (normalized !== "completed" && consecutive >= WARN_CONSECUTIVE_ERRORS) {
      return ["warning", `连续工具错误 ${consecutive} 次，任务未正常完成`];
    }
    return ["ok", null];
  }

  const reasons: string[] = [];
  if (consecutive >= WARN_CONSECUTIVE_ERRORS) {
    reasons.push(`连续工具错误 ${consecutive} 次，可能在反复试错`);
  }
  if (turns >= WARN_TURNS) {
    reasons.push(`轮次偏多（${turns} 轮）`);
  }
  if (totalTokens >= WARN_TOTAL_TOKENS) {
    reasons.push(`token 消耗偏高（约 ${(totalTokens / 1_000_000).toFixed(1)}M）`);
  }
  if (reasons.length > 0) {
    return ["warning", `${reasons.join("；")}，建议关注或适时干预`];
  }
  return ["ok", null];
}

function telemetryOf(job: Dict): Dict {
  return isDict(job.telemetry) ? job.telemetry : emptyTelemetry();
}

function hotspot(jobs: Dict[]): [string | null, string | null] {
  const resumedParents = resumedParentIdsOf(jobs);
  let best: Dict | null = null;
  let bestScore = 0;
  let bestReason: string | null = null;
  for (const job of jobs) {
    if (isTaskResolved(job, jobs, resumedParents)) continue;
    const loopHealth = String(job.loop_health ?? "");
    const status = String(job.status ?? "").trim().toLowerCase().replace(/-/g, "_");
    const idleState = String(job.idle_state ?? "");
    const tele = telemetryOf(job);
    const consecutive = toInt(tele.consecutive_errors);
    const totalErrors = toInt(tele.total_errors);
    let reason: string | null = null;
    let score = 0;
    if (loopHealth === "tripped" || job.timeout_reason === "loop_guard") {
      score = 4;
      reason = "loop_guard";
    } else if (loopHealth === "warning") {
      score = 3;
      reason = "loop_warning";
    } else if (idleState === "stalled") {
      score = 3;
      reason = "stalled";
    } else if (idleState === "warn") {
      score = 2;
      reason = "idle_warning";
    } else if (status === "failed") {
      score = 2;
      reason = "job_failed";
    } else if (status === "running" && (consecutive > 0 || totalErrors > 0)) {
      score = 1;
      reason = "job_errors";
    }
    if (score > bestScore) {
      best = job;
      bestScore = score;
      bestReason = reason;
    }
  }
  if (best === null) {
    return [null, null];
  }
  return [best.job_id ?? null, bestReason];
}

/**
 * Aggregate objective telemetry and loop health across jobs.
 *
 * No `gate_*` counters: the dashboard reports measured tokens, cache hit rate,
 * errors, cost, and loop-health hotspots rather than a coarse per-job
 * verification verdict.
 */
export function summarizeHealth(jobs: Dict[]): Dict {
  const resumedParents = resumedParentIdsOf(jobs);
  const totals: Dict = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
    net_new_input_tokens: 0,
    total_tokens: 0,
    total_turns: 0,
    total_errors: 0,
  };
  const costs: number[] = [];
  const counts: Dict = {
    running_jobs: 0,
    completed_jobs: 0,
    failed_jobs: 0,
    warning_jobs: 0,
    loop_tripped_jobs: 0,
  };
  for (const job of jobs) {
    const tele = telemetryOf(job);
    for (const key of Object.keys(totals)) {
      const source = key === "total_turns" ? "turns" : key;
      totals[key] += toInt(tele[source]);
    }
    const cost = tele.cost_usd;
    if (typeof cost === "number" && Number.isFinite(cost)) {
      costs.push(cost);
    }

    const status = String(job.status ?? "").trim().toLowerCase();
    if (status === "running") {
      counts.running_jobs += 1;
    } else if (status === "completed") {
      counts.completed_jobs += 1;
    } else if (status === "failed" && !isTaskResolved(job, jobs, resumedParents)) {
      counts.failed_jobs += 1;
    }

    const loopHealth = String(job.loop_health ?? "");
    if (loopHealth === "warning" && !isTaskResolved(job, jobs, resumedParents)) {
      counts.warning_jobs += 1;
    }
    if (
      (loopHealth === "tripped" || job.timeout_reason === "loop_guard") &&
      !isTaskResolved(job, jobs, resumedParents)
    ) {
      counts.loop_tripped_jobs += 1;
    }
  }

  const inputTokens = totals.input_tokens;
  const [hotspotJobId, hotspotReason] = hotspot(jobs);
  return {
    total_jobs: jobs.length,
    ...counts,
    ...totals,
    cache_hit_rate: inputTokens > 0 ? roundHalfEven(totals.cached_input_tokens / inputTokens, 4) : null,
    cost_usd: costs.length > 0 ? roundHalfEven(costs.reduce((sum, value) => sum + value, 0), 6) : null,
    hotspot_job_id: hotspotJobId,
    hotspot_reason: hotspotReason,
  };
}
