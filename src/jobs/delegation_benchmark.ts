// Empirical Delegation Pareto Benchmark & Curve Analyzer.
//
// Aggregates terminal job `meta.json` records by `(executor, granularity, profile)`
// to measure Quality, Cost, and Latency/Flow and classify Pareto-frontier vs dominated.

import { isDict as isRecord } from "../shared/utils";
import { ACTIVE_TASK_STATUSES, SILENT_TERMINAL_STATUSES } from "./status";
import type { Dict } from "./types";
import { DEFAULT_EXECUTOR_PRICING, estimateJobCostUsd, type TokenPricingRates } from "../telemetry/pricing";

export { DEFAULT_EXECUTOR_PRICING, estimateJobCostUsd, type TokenPricingRates };

export type ParetoStatus = "frontier" | "dominated" | "insufficient_data";

export interface ParetoPoint {
  key: string;
  quality: number;
  cost: number;
  latency: number;
}

export interface ParetoClassification {
  key: string;
  status: "frontier" | "dominated";
  is_frontier: boolean;
  dominated_by: string[];
}

export interface DelegationBenchmarkOptions {
  includeRunning?: boolean;
  includeCanceled?: boolean;
  projectRoot?: string | null;
  role?: string | null;
  sinceDays?: number | null;
  nowSec?: number;
  minSamples?: number;
  latencyMetric?: "median" | "p90";
  defaultGranularity?: string;
  defaultProfile?: string;
  pricing?: Record<string, Partial<TokenPricingRates>>;
}

interface AggregateMetrics {
  total_jobs: number;
  task_chains: number;
  completed_jobs: number;
  failed_jobs: number;
  resumed_jobs: number;
  first_pass_success_count: number;
  first_pass_success_rate: number;
  overall_success_rate: number;
  rework_rate: number;
  resume_rate: number;
  median_duration_sec: number | null;
  p90_duration_sec: number | null;
  mean_duration_sec: number | null;
  total_tokens: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  mean_tokens_per_job: number;
  cache_hit_rate: number | null;
  total_cost_usd: number;
  mean_cost_usd: number;
  cost_per_first_pass_success_usd: number | null;
  reported_cost_jobs: number;
  estimated_cost_jobs: number;
}

interface ParetoFields {
  pareto_status: ParetoStatus;
  is_pareto_frontier: boolean;
  dominated_by: string[];
}

export interface DelegationStrategySummary extends AggregateMetrics, ParetoFields {
  key: string;
  executor: string;
  granularity: string;
  profile: string;
}

export interface GranularityCurvePoint extends ParetoFields {
  granularity: string;
  total_jobs: number;
  task_chains: number;
  first_pass_success_rate: number;
  overall_success_rate: number;
  rework_rate: number;
  median_duration_sec: number | null;
  p90_duration_sec: number | null;
  total_tokens: number;
  cache_hit_rate: number | null;
  total_cost_usd: number;
  mean_cost_usd: number;
}

export interface DelegationBenchmarkTotals {
  scanned_jobs: number;
  included_jobs: number;
  excluded_jobs: number;
  task_chains: number;
  strategy_count: number;
  frontier_count: number;
  dominated_count: number;
  insufficient_data_count: number;
}

export interface DelegationBenchmarkReport {
  totals: DelegationBenchmarkTotals;
  latency_metric: "median" | "p90";
  min_samples: number;
  strategies: DelegationStrategySummary[];
  frontier: DelegationStrategySummary[];
  dominated: DelegationStrategySummary[];
  granularity_curve: GranularityCurvePoint[];
}

const GRANULARITY_ORDER = ["coarse", "balanced", "fine"];
const PARETO_EPS = 1e-9;

const finiteNumber = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const finiteNonNeg = (v: unknown): number | null => {
  const n = finiteNumber(v);
  return n !== null && n >= 0 ? n : null;
};
const roundTo = (value: number, decimals: number): number => {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
};
const normalizeLabel = (value: unknown, fallback: string): string =>
  typeof value === "string" && value.trim() ? value.trim().toLowerCase() : fallback;
const trimmedOr = (value: unknown, fallback: string): string =>
  typeof value === "string" && value.trim() ? value.trim() : fallback;

function extractDurationSec(meta: Dict): number | null {
  const explicit = finiteNonNeg(meta.wall_duration_sec) ?? finiteNonNeg(meta.duration_sec) ?? finiteNonNeg(meta.elapsed_sec);
  if (explicit !== null) return explicit;
  const end = finiteNumber(meta.finished_at) ?? finiteNumber(meta.ended_at);
  const start = finiteNumber(meta.started_at) ?? finiteNumber(meta.created_at);
  return end !== null && start !== null && end >= start ? end - start : null;
}

/** Linear-interpolated percentile (R-7) for a numeric sequence, or `null` when empty. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const index = Math.max(0, Math.min(1, p)) * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  return lower === upper ? sorted[lower] : sorted[lower] + (index - lower) * (sorted[upper] - sorted[lower]);
}

function compareMetric(a: number, b: number): -1 | 0 | 1 {
  if (a === b) return 0;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return a < b ? -1 : 1;
  const diff = a - b;
  return Math.abs(diff) <= PARETO_EPS ? 0 : diff < 0 ? -1 : 1;
}

function dominates(a: ParetoPoint, b: ParetoPoint): boolean {
  const q = compareMetric(a.quality, b.quality);
  const c = compareMetric(a.cost, b.cost);
  const l = compareMetric(a.latency, b.latency);
  return q >= 0 && c <= 0 && l <= 0 && (q > 0 || c < 0 || l < 0);
}

/** Classify candidate strategy points into Pareto-frontier vs dominated. */
export function classifyParetoFrontier(points: readonly ParetoPoint[]): Map<string, ParetoClassification> {
  const result = new Map<string, ParetoClassification>();
  for (const candidate of points) {
    const dominatedBy = points
      .filter((other) => other.key !== candidate.key && dominates(other, candidate))
      .map((other) => other.key)
      .sort();
    const isFrontier = dominatedBy.length === 0;
    result.set(candidate.key, {
      key: candidate.key,
      status: isFrontier ? "frontier" : "dominated",
      is_frontier: isFrontier,
      dominated_by: dominatedBy,
    });
  }
  return result;
}

interface NormalizedJob {
  jobId: string;
  parentJobId: string | null;
  executor: string;
  granularity: string;
  profile: string;
  strategyKey: string;
  status: string;
  createdAt: number;
  durationSec: number | null;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  explicitCacheHitRate: number | null;
  costUsd: number;
  costSource: "reported" | "estimated" | "none";
}

function buildChainIndex(jobs: readonly NormalizedJob[]): {
  rootByJobId: Map<string, string>;
  hasResumedDescendant: Set<string>;
} {
  const byId = new Map(jobs.map((job) => [job.jobId, job]));
  const rootByJobId = new Map<string, string>();
  const hasResumedDescendant = new Set<string>();
  for (const job of jobs) {
    const visited = new Set<string>();
    let current: NormalizedJob | undefined = job;
    let rootId = job.jobId;
    let sawResume = job.parentJobId !== null;
    while (current && !visited.has(current.jobId)) {
      visited.add(current.jobId);
      rootId = current.jobId;
      if (current.parentJobId !== null) sawResume = true;
      current = current.parentJobId ? byId.get(current.parentJobId) : undefined;
    }
    rootByJobId.set(job.jobId, rootId);
    if (sawResume) hasResumedDescendant.add(rootId);
  }
  return { rootByJobId, hasResumedDescendant };
}

function aggregateBucket(
  jobs: readonly NormalizedJob[],
  rootByJobId: ReadonlyMap<string, string>,
  hasResumedDescendant: ReadonlySet<string>,
): AggregateMetrics {
  const totalJobs = jobs.length;
  let completedJobs = 0;
  let failedJobs = 0;
  let resumedJobs = 0;
  let totalTokens = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let totalCostUsd = 0;
  let reportedCostJobs = 0;
  let estimatedCostJobs = 0;
  const durations: number[] = [];
  const explicitCacheRates: number[] = [];
  const chains = new Map<string, NormalizedJob[]>();

  for (const job of jobs) {
    if (job.status === "completed") completedJobs += 1;
    else failedJobs += 1;
    if (job.parentJobId !== null) resumedJobs += 1;
    if (job.durationSec !== null) durations.push(job.durationSec);
    totalTokens += job.totalTokens;
    inputTokens += job.inputTokens;
    cachedInputTokens += job.cachedInputTokens;
    outputTokens += job.outputTokens;
    if (job.explicitCacheHitRate !== null) explicitCacheRates.push(job.explicitCacheHitRate);
    totalCostUsd += job.costUsd;
    if (job.costSource === "reported") reportedCostJobs += 1;
    else if (job.costSource === "estimated") estimatedCostJobs += 1;

    const rootId = rootByJobId.get(job.jobId) ?? job.jobId;
    const list = chains.get(rootId);
    if (list) list.push(job);
    else chains.set(rootId, [job]);
  }

  let firstPassSuccessCount = 0;
  let overallSuccessCount = 0;
  let reworkedChains = 0;
  for (const [rootId, chainJobs] of chains.entries()) {
    const chainReworked =
      hasResumedDescendant.has(rootId) || chainJobs.length > 1 || chainJobs.some((item) => item.parentJobId !== null);
    if (chainReworked) reworkedChains += 1;
    const sorted = [...chainJobs].sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      if ((a.parentJobId === null) !== (b.parentJobId === null)) return a.parentJobId === null ? -1 : 1;
      return a.jobId.localeCompare(b.jobId);
    });
    if (sorted[sorted.length - 1].status === "completed") overallSuccessCount += 1;
    if (!chainReworked && sorted[0].status === "completed") firstPassSuccessCount += 1;
  }

  const taskChains = chains.size;
  const medianRaw = percentile(durations, 0.5);
  const p90Raw = percentile(durations, 0.9);
  const meanRaw = durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : null;
  const rawCacheRate =
    inputTokens > 0
      ? cachedInputTokens / inputTokens
      : explicitCacheRates.length > 0
        ? explicitCacheRates.reduce((a, b) => a + b, 0) / explicitCacheRates.length
        : null;

  return {
    total_jobs: totalJobs,
    task_chains: taskChains,
    completed_jobs: completedJobs,
    failed_jobs: failedJobs,
    resumed_jobs: resumedJobs,
    first_pass_success_count: firstPassSuccessCount,
    first_pass_success_rate: taskChains > 0 ? roundTo(firstPassSuccessCount / taskChains, 4) : 0,
    overall_success_rate: taskChains > 0 ? roundTo(overallSuccessCount / taskChains, 4) : 0,
    rework_rate: taskChains > 0 ? roundTo(reworkedChains / taskChains, 4) : 0,
    resume_rate: totalJobs > 0 ? roundTo(resumedJobs / totalJobs, 4) : 0,
    median_duration_sec: medianRaw !== null ? roundTo(medianRaw, 2) : null,
    p90_duration_sec: p90Raw !== null ? roundTo(p90Raw, 2) : null,
    mean_duration_sec: meanRaw !== null ? roundTo(meanRaw, 2) : null,
    total_tokens: Math.trunc(totalTokens),
    input_tokens: Math.trunc(inputTokens),
    cached_input_tokens: Math.trunc(cachedInputTokens),
    output_tokens: Math.trunc(outputTokens),
    mean_tokens_per_job: totalJobs > 0 ? Math.round(totalTokens / totalJobs) : 0,
    cache_hit_rate: rawCacheRate !== null ? roundTo(Math.max(0, Math.min(1, rawCacheRate)), 4) : null,
    total_cost_usd: roundTo(totalCostUsd, 6),
    mean_cost_usd: totalJobs > 0 ? roundTo(totalCostUsd / totalJobs, 6) : 0,
    cost_per_first_pass_success_usd:
      firstPassSuccessCount > 0 ? roundTo(totalCostUsd / firstPassSuccessCount, 6) : null,
    reported_cost_jobs: reportedCostJobs,
    estimated_cost_jobs: estimatedCostJobs,
  };
}

function classifyBuckets(
  items: ReadonlyArray<{ key: string; agg: AggregateMetrics }>,
  minSamples: number,
  latencyMetric: "median" | "p90",
): (key: string) => ParetoFields {
  const eligible: ParetoPoint[] = [];
  for (const { key, agg } of items) {
    if (agg.task_chains < minSamples) continue;
    const latency =
      latencyMetric === "p90"
        ? (agg.p90_duration_sec ?? Number.POSITIVE_INFINITY)
        : (agg.median_duration_sec ?? Number.POSITIVE_INFINITY);
    eligible.push({ key, quality: agg.first_pass_success_rate, cost: agg.mean_cost_usd, latency });
  }
  const classified = classifyParetoFrontier(eligible);
  return (key: string): ParetoFields => {
    const entry = classified.get(key);
    return entry
      ? { pareto_status: entry.status, is_pareto_frontier: entry.is_frontier, dominated_by: entry.dominated_by }
      : { pareto_status: "insufficient_data", is_pareto_frontier: false, dominated_by: [] };
  };
}

const PARETO_RANK: Record<ParetoStatus, number> = { frontier: 0, dominated: 1, insufficient_data: 2 };

function strategySort(a: DelegationStrategySummary, b: DelegationStrategySummary): number {
  const statusDiff = PARETO_RANK[a.pareto_status] - PARETO_RANK[b.pareto_status];
  if (statusDiff !== 0) return statusDiff;
  if (a.first_pass_success_rate !== b.first_pass_success_rate) {
    return b.first_pass_success_rate - a.first_pass_success_rate;
  }
  if (a.mean_cost_usd !== b.mean_cost_usd) return a.mean_cost_usd - b.mean_cost_usd;
  const latA = a.median_duration_sec ?? Number.POSITIVE_INFINITY;
  const latB = b.median_duration_sec ?? Number.POSITIVE_INFINITY;
  return latA !== latB ? latA - latB : a.key.localeCompare(b.key);
}

function granularitySort(a: GranularityCurvePoint, b: GranularityCurvePoint): number {
  const idxA = GRANULARITY_ORDER.indexOf(a.granularity);
  const idxB = GRANULARITY_ORDER.indexOf(b.granularity);
  if (idxA !== -1 && idxB !== -1) return idxA - idxB;
  if (idxA !== -1) return -1;
  if (idxB !== -1) return 1;
  return a.granularity.localeCompare(b.granularity);
}

/** Analyze job `meta.json` records into Quality × Cost × Latency summaries and Pareto frontier. */
export function analyzeDelegationBenchmark(
  metas: readonly Dict[],
  options: DelegationBenchmarkOptions = {},
): DelegationBenchmarkReport {
  const includeRunning = options.includeRunning === true;
  const includeCanceled = options.includeCanceled === true;
  const projectFilter = trimmedOr(options.projectRoot, "") || null;
  const roleFilter = normalizeLabel(options.role, "") || null;
  const sinceDays =
    typeof options.sinceDays === "number" && Number.isFinite(options.sinceDays) && options.sinceDays > 0
      ? options.sinceDays
      : null;
  const nowSec = finiteNumber(options.nowSec) ?? Date.now() / 1000;
  const cutoffSec = sinceDays !== null ? nowSec - sinceDays * 86_400 : null;
  const minSamples = Math.max(1, Math.trunc(options.minSamples ?? 1));
  const latencyMetric: "median" | "p90" = options.latencyMetric === "p90" ? "p90" : "median";
  const defaultGranularity = normalizeLabel(options.defaultGranularity, "unspecified");
  const defaultProfile = trimmedOr(options.defaultProfile, "default");

  const included: NormalizedJob[] = [];
  let syntheticId = 0;

  for (const raw of metas) {
    if (!isRecord(raw)) continue;
    const status = normalizeLabel(raw.status, "unknown");
    if (!includeRunning && ACTIVE_TASK_STATUSES.has(status)) continue;
    if (!includeCanceled && SILENT_TERMINAL_STATUSES.has(status)) continue;
    if (projectFilter !== null && String(raw.project_root ?? "").trim() !== projectFilter) continue;
    if (roleFilter !== null && normalizeLabel(raw.role, "") !== roleFilter) continue;
    if (cutoffSec !== null) {
      const jobTime =
        finiteNumber(raw.finished_at) ??
        finiteNumber(raw.ended_at) ??
        finiteNumber(raw.created_at) ??
        finiteNumber(raw.started_at);
      if (jobTime !== null && jobTime < cutoffSec) continue;
    }

    const executor = normalizeLabel(raw.executor, "unknown");
    const granularity = normalizeLabel(
      raw.delegation_granularity ?? raw.granularity ?? (isRecord(raw.settings) ? raw.settings.delegation_granularity : undefined),
      defaultGranularity,
    );
    const profile = trimmedOr(raw.profile ?? raw.agent_profile, defaultProfile);
    const tele = isRecord(raw.telemetry) ? raw.telemetry : {};
    const inputTokens = finiteNonNeg(tele.input_tokens) ?? 0;
    const cachedInputTokens = finiteNonNeg(tele.cached_input_tokens) ?? 0;
    const outputTokens = finiteNonNeg(tele.output_tokens) ?? 0;
    const explicitRate = finiteNonNeg(tele.cache_hit_rate);
    const costInfo = estimateJobCostUsd(raw, options.pricing);

    included.push({
      jobId: trimmedOr(raw.job_id, "") || `job-${++syntheticId}`,
      parentJobId: trimmedOr(raw.parent_job_id, "") || null,
      executor,
      granularity,
      profile,
      strategyKey: `${executor}::${granularity}::${profile}`,
      status,
      createdAt: finiteNumber(raw.created_at) ?? 0,
      durationSec: extractDurationSec(raw),
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens: finiteNonNeg(tele.total_tokens) ?? inputTokens + outputTokens,
      explicitCacheHitRate: explicitRate !== null && explicitRate <= 1 ? explicitRate : null,
      costUsd: costInfo.cost_usd,
      costSource: costInfo.source,
    });
  }

  const { rootByJobId, hasResumedDescendant } = buildChainIndex(included);
  const byStrategy = new Map<string, { executor: string; granularity: string; profile: string; jobs: NormalizedJob[] }>();
  const byGranularity = new Map<string, NormalizedJob[]>();
  const allChains = new Set<string>();

  for (const job of included) {
    allChains.add(rootByJobId.get(job.jobId) ?? job.jobId);
    const strat = byStrategy.get(job.strategyKey);
    if (strat) strat.jobs.push(job);
    else byStrategy.set(job.strategyKey, { executor: job.executor, granularity: job.granularity, profile: job.profile, jobs: [job] });
    const gran = byGranularity.get(job.granularity);
    if (gran) gran.push(job);
    else byGranularity.set(job.granularity, [job]);
  }

  const strategyBuckets = [...byStrategy.entries()].map(([key, bucket]) => ({
    key,
    bucket,
    agg: aggregateBucket(bucket.jobs, rootByJobId, hasResumedDescendant),
  }));
  const strategyPareto = classifyBuckets(strategyBuckets, minSamples, latencyMetric);
  const strategies: DelegationStrategySummary[] = strategyBuckets
    .map(({ key, bucket, agg }) => ({
      key,
      executor: bucket.executor,
      granularity: bucket.granularity,
      profile: bucket.profile,
      ...agg,
      ...strategyPareto(key),
    }))
    .sort(strategySort);

  const curveBuckets = [...byGranularity.entries()].map(([key, jobs]) => ({
    key,
    agg: aggregateBucket(jobs, rootByJobId, hasResumedDescendant),
  }));
  const curvePareto = classifyBuckets(curveBuckets, minSamples, latencyMetric);
  const granularityCurve: GranularityCurvePoint[] = curveBuckets
    .map(({ key: granularity, agg }) => ({
      granularity,
      total_jobs: agg.total_jobs,
      task_chains: agg.task_chains,
      first_pass_success_rate: agg.first_pass_success_rate,
      overall_success_rate: agg.overall_success_rate,
      rework_rate: agg.rework_rate,
      median_duration_sec: agg.median_duration_sec,
      p90_duration_sec: agg.p90_duration_sec,
      total_tokens: agg.total_tokens,
      cache_hit_rate: agg.cache_hit_rate,
      total_cost_usd: agg.total_cost_usd,
      mean_cost_usd: agg.mean_cost_usd,
      ...curvePareto(granularity),
    }))
    .sort(granularitySort);

  const frontier = strategies.filter((item) => item.pareto_status === "frontier");
  const dominated = strategies.filter((item) => item.pareto_status === "dominated");
  return {
    totals: {
      scanned_jobs: metas.length,
      included_jobs: included.length,
      excluded_jobs: metas.length - included.length,
      task_chains: allChains.size,
      strategy_count: strategies.length,
      frontier_count: frontier.length,
      dominated_count: dominated.length,
      insufficient_data_count: strategies.length - frontier.length - dominated.length,
    },
    latency_metric: latencyMetric,
    min_samples: minSamples,
    strategies,
    frontier,
    dominated,
    granularity_curve: granularityCurve,
  };
}
