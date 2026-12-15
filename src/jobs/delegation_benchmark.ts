// Empirical Delegation Pareto Benchmark & Curve Analyzer.
//
// Aggregates terminal job `meta.json` records by `(executor, granularity, profile)`
// to measure Quality (first-pass success rate, rework/resume rate), Cost (tokens,
// cache hit rate, reported/estimated USD), and Latency/Flow (median & p90 wall
// duration), and classifies each strategy as Pareto-frontier vs dominated.
//
// Pure, deterministic TypeScript with zero external dependencies.

import type { Dict } from "./types";

export interface TokenPricingRates {
  /** USD per 1M uncached input tokens. */
  input_per_mtok: number;
  /** USD per 1M cached input tokens. */
  cached_input_per_mtok: number;
  /** USD per 1M cache-creation input tokens. */
  cache_creation_per_mtok: number;
  /** USD per 1M output tokens. */
  output_per_mtok: number;
}

/**
 * Conservative built-in fallback token rates (USD per 1M tokens) used only when
 * `telemetry.cost_usd` is absent from a job's `meta.json`. Callers may override
 * per executor or model key via `DelegationBenchmarkOptions.pricing`.
 */
export const DEFAULT_EXECUTOR_PRICING: Readonly<Record<string, TokenPricingRates>> = {
  dsh: {
    input_per_mtok: 0.27,
    cached_input_per_mtok: 0.07,
    cache_creation_per_mtok: 0.27,
    output_per_mtok: 1.1,
  },
  claude: {
    input_per_mtok: 3.0,
    cached_input_per_mtok: 0.3,
    cache_creation_per_mtok: 3.75,
    output_per_mtok: 15.0,
  },
  codex: {
    input_per_mtok: 2.5,
    cached_input_per_mtok: 0.625,
    cache_creation_per_mtok: 2.5,
    output_per_mtok: 10.0,
  },
  agy: {
    input_per_mtok: 1.25,
    cached_input_per_mtok: 0.3125,
    cache_creation_per_mtok: 1.25,
    output_per_mtok: 10.0,
  },
  acp: {
    input_per_mtok: 1.5,
    cached_input_per_mtok: 0.3,
    cache_creation_per_mtok: 1.5,
    output_per_mtok: 6.0,
  },
  default: {
    input_per_mtok: 1.0,
    cached_input_per_mtok: 0.25,
    cache_creation_per_mtok: 1.0,
    output_per_mtok: 4.0,
  },
};

export type ParetoStatus = "frontier" | "dominated" | "insufficient_data";

export interface ParetoPoint {
  key: string;
  /** Objective to MAXIMIZE (e.g., first-pass success rate in [0, 1]). */
  quality: number;
  /** Objective to MINIMIZE (e.g., mean cost USD >= 0). */
  cost: number;
  /** Objective to MINIMIZE (e.g., median or p90 wall duration seconds >= 0). */
  latency: number;
}

export interface ParetoClassification {
  key: string;
  status: "frontier" | "dominated";
  is_frontier: boolean;
  dominated_by: string[];
}

export interface DelegationBenchmarkOptions {
  /** Include non-terminal jobs (`running`, `queued`, `pending`). Default `false`. */
  includeRunning?: boolean;
  /** Include user-canceled jobs (`canceled`, `cancelled`). Default `false`. */
  includeCanceled?: boolean;
  /** Optional filter restricting analysis to one `project_root`. */
  projectRoot?: string | null;
  /** Optional filter restricting analysis to one `role` (e.g., `implementer`). */
  role?: string | null;
  /** Minimum task chains required to participate in Pareto frontier classification. Default `1`. */
  minSamples?: number;
  /** Latency coordinate used for Pareto dominance (`median` or `p90`). Default `"median"`. */
  latencyMetric?: "median" | "p90";
  /** Label used when a job record omits `delegation_granularity` / `granularity`. */
  defaultGranularity?: string;
  /** Label used when a job record omits `profile`. */
  defaultProfile?: string;
  /** Optional USD/MTok pricing overrides keyed by model name or executor name. */
  pricing?: Record<string, Partial<TokenPricingRates>>;
}

export interface DelegationStrategySummary {
  key: string;
  executor: string;
  granularity: string;
  profile: string;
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
  pareto_status: ParetoStatus;
  is_pareto_frontier: boolean;
  dominated_by: string[];
}

export interface GranularityCurvePoint {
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
  pareto_status: ParetoStatus;
  is_pareto_frontier: boolean;
  dominated_by: string[];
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

const RUNNING_STATUSES = new Set([
  "running",
  "queued",
  "pending",
  "starting",
  "in_progress",
]);
const CANCELED_STATUSES = new Set(["canceled", "cancelled"]);
const GRANULARITY_ORDER = ["coarse", "balanced", "fine"];
const PARETO_EPS = 1e-9;

function isRecord(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNeg(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return value;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function normalizeLabel(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().toLowerCase();
  return trimmed || fallback;
}

function extractGranularity(meta: Dict, fallback: string): string {
  const candidate =
    meta.delegation_granularity ??
    meta.granularity ??
    (isRecord(meta.settings) ? meta.settings.delegation_granularity : undefined);
  return normalizeLabel(candidate, fallback);
}

function extractProfile(meta: Dict, fallback: string): string {
  const candidate = meta.profile ?? meta.agent_profile;
  if (typeof candidate !== "string") return fallback;
  const trimmed = candidate.trim();
  return trimmed || fallback;
}

function extractDurationSec(meta: Dict): number | null {
  const explicit =
    finiteNonNeg(meta.wall_duration_sec) ??
    finiteNonNeg(meta.duration_sec) ??
    finiteNonNeg(meta.elapsed_sec);
  if (explicit !== null) {
    return explicit;
  }
  const end = finiteNumber(meta.finished_at) ?? finiteNumber(meta.ended_at);
  const start = finiteNumber(meta.started_at) ?? finiteNumber(meta.created_at);
  if (end !== null && start !== null && end >= start) {
    return end - start;
  }
  return null;
}

function resolvePricingRates(
  meta: Dict,
  customPricing?: Record<string, Partial<TokenPricingRates>>,
): TokenPricingRates {
  const executor = normalizeLabel(meta.executor, "default");
  const model = normalizeLabel(meta.resolved_model ?? meta.model, "");
  const base = DEFAULT_EXECUTOR_PRICING[executor] ?? DEFAULT_EXECUTOR_PRICING.default;
  if (!customPricing) {
    return base;
  }
  const override =
    (model ? customPricing[model] : undefined) ??
    customPricing[executor] ??
    customPricing.default;
  if (!override) {
    return base;
  }
  return {
    input_per_mtok: finiteNonNeg(override.input_per_mtok) ?? base.input_per_mtok,
    cached_input_per_mtok:
      finiteNonNeg(override.cached_input_per_mtok) ?? base.cached_input_per_mtok,
    cache_creation_per_mtok:
      finiteNonNeg(override.cache_creation_per_mtok) ?? base.cache_creation_per_mtok,
    output_per_mtok: finiteNonNeg(override.output_per_mtok) ?? base.output_per_mtok,
  };
}

/**
 * Compute linear-interpolated percentile (R-7) for a numeric sequence.
 * Returns `null` when `values` is empty.
 */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const clampedP = Math.max(0, Math.min(1, p));
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const index = clampedP * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  const weight = index - lower;
  return sorted[lower] + weight * (sorted[upper] - sorted[lower]);
}

/**
 * Resolve a job's USD cost: prefers authoritative `telemetry.cost_usd` (or
 * `meta.cost_usd`), otherwise estimates deterministically from token counts.
 */
export function estimateJobCostUsd(
  meta: Dict,
  customPricing?: Record<string, Partial<TokenPricingRates>>,
): { cost_usd: number; source: "reported" | "estimated" | "none" } {
  const tele = isRecord(meta.telemetry) ? meta.telemetry : {};
  const reported = finiteNonNeg(tele.cost_usd) ?? finiteNonNeg(meta.cost_usd);
  if (reported !== null) {
    return { cost_usd: reported, source: "reported" };
  }

  const inputTokens = finiteNonNeg(tele.input_tokens) ?? 0;
  const cachedInputTokens = finiteNonNeg(tele.cached_input_tokens) ?? 0;
  const cacheCreationTokens = finiteNonNeg(tele.cache_creation_tokens) ?? 0;
  const outputTokens = finiteNonNeg(tele.output_tokens) ?? 0;
  const netNewInputTokens = finiteNonNeg(tele.net_new_input_tokens) ?? 0;
  const totalTokens = finiteNonNeg(tele.total_tokens) ?? 0;

  if (
    inputTokens === 0 &&
    cachedInputTokens === 0 &&
    cacheCreationTokens === 0 &&
    outputTokens === 0 &&
    netNewInputTokens === 0 &&
    totalTokens === 0
  ) {
    return { cost_usd: 0, source: "none" };
  }

  const rates = resolvePricingRates(meta, customPricing);
  let uncachedInput = Math.max(
    0,
    inputTokens - cachedInputTokens - cacheCreationTokens,
  );
  if (inputTokens === 0 && netNewInputTokens > 0) {
    uncachedInput = netNewInputTokens;
  } else if (
    inputTokens === 0 &&
    cachedInputTokens === 0 &&
    cacheCreationTokens === 0 &&
    outputTokens === 0 &&
    totalTokens > 0
  ) {
    uncachedInput = totalTokens;
  }

  const cost =
    (uncachedInput / 1_000_000) * rates.input_per_mtok +
    (cachedInputTokens / 1_000_000) * rates.cached_input_per_mtok +
    (cacheCreationTokens / 1_000_000) * rates.cache_creation_per_mtok +
    (outputTokens / 1_000_000) * rates.output_per_mtok;

  return { cost_usd: Math.max(0, cost), source: "estimated" };
}

function compareMetric(a: number, b: number): -1 | 0 | 1 {
  if (a === b) return 0;
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    return a < b ? -1 : 1;
  }
  const diff = a - b;
  if (Math.abs(diff) <= PARETO_EPS) return 0;
  return diff < 0 ? -1 : 1;
}

/**
 * True when strategy `a` Pareto-dominates `b`:
 *   - `a.quality >= b.quality` (higher is better)
 *   - `a.cost <= b.cost` (lower is better)
 *   - `a.latency <= b.latency` (lower is better)
 *   - and strictly better on at least one axis.
 */
function dominates(a: ParetoPoint, b: ParetoPoint): boolean {
  const qCmp = compareMetric(a.quality, b.quality); // want >= (0 or 1)
  const cCmp = compareMetric(a.cost, b.cost); // want <= (0 or -1)
  const lCmp = compareMetric(a.latency, b.latency); // want <= (0 or -1)
  if (qCmp < 0 || cCmp > 0 || lCmp > 0) {
    return false;
  }
  return qCmp > 0 || cCmp < 0 || lCmp < 0;
}

/**
 * Classify a set of candidate strategy points into Pareto-frontier vs dominated.
 * Ties across all three axes are non-dominating so both remain on the frontier.
 */
export function classifyParetoFrontier(
  points: readonly ParetoPoint[],
): Map<string, ParetoClassification> {
  const result = new Map<string, ParetoClassification>();
  for (const candidate of points) {
    const dominators: string[] = [];
    for (const other of points) {
      if (other.key === candidate.key) continue;
      if (dominates(other, candidate)) {
        dominators.push(other.key);
      }
    }
    dominators.sort();
    const isFrontier = dominators.length === 0;
    result.set(candidate.key, {
      key: candidate.key,
      status: isFrontier ? "frontier" : "dominated",
      is_frontier: isFrontier,
      dominated_by: dominators,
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

function buildChainIndex(jobs: readonly NormalizedJob[]): {
  rootByJobId: Map<string, string>;
  hasResumedDescendant: Set<string>;
} {
  const byId = new Map<string, NormalizedJob>();
  for (const job of jobs) {
    byId.set(job.jobId, job);
  }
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
      if (current.parentJobId !== null) {
        sawResume = true;
      }
      const parentId: string | null = current.parentJobId;
      current = parentId ? byId.get(parentId) : undefined;
    }
    rootByJobId.set(job.jobId, rootId);
    if (sawResume) {
      hasResumedDescendant.add(rootId);
    }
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
    if (job.status === "completed") {
      completedJobs += 1;
    } else {
      failedJobs += 1;
    }
    if (job.parentJobId !== null) {
      resumedJobs += 1;
    }
    if (job.durationSec !== null) {
      durations.push(job.durationSec);
    }
    totalTokens += job.totalTokens;
    inputTokens += job.inputTokens;
    cachedInputTokens += job.cachedInputTokens;
    outputTokens += job.outputTokens;
    if (job.explicitCacheHitRate !== null) {
      explicitCacheRates.push(job.explicitCacheHitRate);
    }
    totalCostUsd += job.costUsd;
    if (job.costSource === "reported") reportedCostJobs += 1;
    else if (job.costSource === "estimated") estimatedCostJobs += 1;

    const rootId = rootByJobId.get(job.jobId) ?? job.jobId;
    const list = chains.get(rootId);
    if (list) list.push(job);
    else chains.set(rootId, [job]);
  }

  const taskChains = chains.size;
  let firstPassSuccessCount = 0;
  let overallSuccessCount = 0;
  let reworkedChains = 0;

  for (const [rootId, chainJobs] of chains.entries()) {
    const chainReworked =
      hasResumedDescendant.has(rootId) ||
      chainJobs.length > 1 ||
      chainJobs.some((item) => item.parentJobId !== null);
    if (chainReworked) {
      reworkedChains += 1;
    }
    const sortedAttempts = [...chainJobs].sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      if ((a.parentJobId === null) !== (b.parentJobId === null)) {
        return a.parentJobId === null ? -1 : 1;
      }
      return a.jobId.localeCompare(b.jobId);
    });
    const latest = sortedAttempts[sortedAttempts.length - 1];
    if (latest.status === "completed") {
      overallSuccessCount += 1;
    }
    if (!chainReworked && sortedAttempts[0].status === "completed") {
      firstPassSuccessCount += 1;
    }
  }

  const medianRaw = percentile(durations, 0.5);
  const p90Raw = percentile(durations, 0.9);
  const meanRaw =
    durations.length > 0
      ? durations.reduce((acc, value) => acc + value, 0) / durations.length
      : null;

  let cacheHitRate: number | null = null;
  if (inputTokens > 0) {
    cacheHitRate = roundTo(
      Math.max(0, Math.min(1, cachedInputTokens / inputTokens)),
      4,
    );
  } else if (explicitCacheRates.length > 0) {
    const avg =
      explicitCacheRates.reduce((acc, value) => acc + value, 0) /
      explicitCacheRates.length;
    cacheHitRate = roundTo(Math.max(0, Math.min(1, avg)), 4);
  }

  const firstPassRate = taskChains > 0 ? roundTo(firstPassSuccessCount / taskChains, 4) : 0;
  const overallRate = taskChains > 0 ? roundTo(overallSuccessCount / taskChains, 4) : 0;
  const reworkRate = taskChains > 0 ? roundTo(reworkedChains / taskChains, 4) : 0;
  const resumeRate = totalJobs > 0 ? roundTo(resumedJobs / totalJobs, 4) : 0;
  const meanCostUsd = totalJobs > 0 ? roundTo(totalCostUsd / totalJobs, 6) : 0;
  const costPerFirstPass =
    firstPassSuccessCount > 0 ? roundTo(totalCostUsd / firstPassSuccessCount, 6) : null;

  return {
    total_jobs: totalJobs,
    task_chains: taskChains,
    completed_jobs: completedJobs,
    failed_jobs: failedJobs,
    resumed_jobs: resumedJobs,
    first_pass_success_count: firstPassSuccessCount,
    first_pass_success_rate: firstPassRate,
    overall_success_rate: overallRate,
    rework_rate: reworkRate,
    resume_rate: resumeRate,
    median_duration_sec: medianRaw !== null ? roundTo(medianRaw, 2) : null,
    p90_duration_sec: p90Raw !== null ? roundTo(p90Raw, 2) : null,
    mean_duration_sec: meanRaw !== null ? roundTo(meanRaw, 2) : null,
    total_tokens: Math.trunc(totalTokens),
    input_tokens: Math.trunc(inputTokens),
    cached_input_tokens: Math.trunc(cachedInputTokens),
    output_tokens: Math.trunc(outputTokens),
    mean_tokens_per_job: totalJobs > 0 ? Math.round(totalTokens / totalJobs) : 0,
    cache_hit_rate: cacheHitRate,
    total_cost_usd: roundTo(totalCostUsd, 6),
    mean_cost_usd: meanCostUsd,
    cost_per_first_pass_success_usd: costPerFirstPass,
    reported_cost_jobs: reportedCostJobs,
    estimated_cost_jobs: estimatedCostJobs,
  };
}

function strategySort(a: DelegationStrategySummary, b: DelegationStrategySummary): number {
  const rank = (status: ParetoStatus): number =>
    status === "frontier" ? 0 : status === "dominated" ? 1 : 2;
  const statusDiff = rank(a.pareto_status) - rank(b.pareto_status);
  if (statusDiff !== 0) return statusDiff;
  if (a.first_pass_success_rate !== b.first_pass_success_rate) {
    return b.first_pass_success_rate - a.first_pass_success_rate;
  }
  if (a.mean_cost_usd !== b.mean_cost_usd) {
    return a.mean_cost_usd - b.mean_cost_usd;
  }
  const latA = a.median_duration_sec ?? Number.POSITIVE_INFINITY;
  const latB = b.median_duration_sec ?? Number.POSITIVE_INFINITY;
  if (latA !== latB) return latA - latB;
  return a.key.localeCompare(b.key);
}

function granularitySort(a: GranularityCurvePoint, b: GranularityCurvePoint): number {
  const idxA = GRANULARITY_ORDER.indexOf(a.granularity);
  const idxB = GRANULARITY_ORDER.indexOf(b.granularity);
  if (idxA !== -1 && idxB !== -1) return idxA - idxB;
  if (idxA !== -1) return -1;
  if (idxB !== -1) return 1;
  return a.granularity.localeCompare(b.granularity);
}

/**
 * Analyze job `meta.json` records into Quality × Cost × Latency summaries
 * grouped by `(executor, granularity, profile)` plus a granularity curve and
 * Pareto-frontier classification.
 */
export function analyzeDelegationBenchmark(
  metas: readonly Dict[],
  options: DelegationBenchmarkOptions = {},
): DelegationBenchmarkReport {
  const includeRunning = options.includeRunning === true;
  const includeCanceled = options.includeCanceled === true;
  const projectFilter =
    typeof options.projectRoot === "string" && options.projectRoot.trim()
      ? options.projectRoot.trim()
      : null;
  const roleFilter =
    typeof options.role === "string" && options.role.trim()
      ? options.role.trim().toLowerCase()
      : null;
  const minSamples = Math.max(1, Math.trunc(options.minSamples ?? 1));
  const latencyMetric: "median" | "p90" =
    options.latencyMetric === "p90" ? "p90" : "median";
  const defaultGranularity = normalizeLabel(
    options.defaultGranularity,
    "unspecified",
  );
  const defaultProfile =
    typeof options.defaultProfile === "string" && options.defaultProfile.trim()
      ? options.defaultProfile.trim()
      : "default";

  const included: NormalizedJob[] = [];
  let syntheticId = 0;

  for (const raw of metas) {
    if (!isRecord(raw)) continue;
    const status = normalizeLabel(raw.status, "unknown");
    if (!includeRunning && RUNNING_STATUSES.has(status)) continue;
    if (!includeCanceled && CANCELED_STATUSES.has(status)) continue;
    if (projectFilter !== null && String(raw.project_root ?? "").trim() !== projectFilter) {
      continue;
    }
    if (roleFilter !== null && normalizeLabel(raw.role, "") !== roleFilter) {
      continue;
    }

    const jobId =
      typeof raw.job_id === "string" && raw.job_id.trim()
        ? raw.job_id.trim()
        : `job-${++syntheticId}`;
    const parentJobId =
      typeof raw.parent_job_id === "string" && raw.parent_job_id.trim()
        ? raw.parent_job_id.trim()
        : null;
    const executor = normalizeLabel(raw.executor, "unknown");
    const granularity = extractGranularity(raw, defaultGranularity);
    const profile = extractProfile(raw, defaultProfile);
    const strategyKey = `${executor}::${granularity}::${profile}`;

    const tele = isRecord(raw.telemetry) ? raw.telemetry : {};
    const inputTokens = finiteNonNeg(tele.input_tokens) ?? 0;
    const cachedInputTokens = finiteNonNeg(tele.cached_input_tokens) ?? 0;
    const outputTokens = finiteNonNeg(tele.output_tokens) ?? 0;
    const totalTokens =
      finiteNonNeg(tele.total_tokens) ?? inputTokens + outputTokens;
    const explicitCacheHitRate = finiteNonNeg(tele.cache_hit_rate);
    const costInfo = estimateJobCostUsd(raw, options.pricing);

    included.push({
      jobId,
      parentJobId,
      executor,
      granularity,
      profile,
      strategyKey,
      status,
      createdAt: finiteNumber(raw.created_at) ?? 0,
      durationSec: extractDurationSec(raw),
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens,
      explicitCacheHitRate:
        explicitCacheHitRate !== null && explicitCacheHitRate <= 1
          ? explicitCacheHitRate
          : null,
      costUsd: costInfo.cost_usd,
      costSource: costInfo.source,
    });
  }

  const { rootByJobId, hasResumedDescendant } = buildChainIndex(included);

  // Group by (executor, granularity, profile)
  const byStrategy = new Map<
    string,
    { executor: string; granularity: string; profile: string; jobs: NormalizedJob[] }
  >();
  const byGranularity = new Map<string, NormalizedJob[]>();
  const allChains = new Set<string>();

  for (const job of included) {
    allChains.add(rootByJobId.get(job.jobId) ?? job.jobId);
    const existing = byStrategy.get(job.strategyKey);
    if (existing) {
      existing.jobs.push(job);
    } else {
      byStrategy.set(job.strategyKey, {
        executor: job.executor,
        granularity: job.granularity,
        profile: job.profile,
        jobs: [job],
      });
    }
    const granList = byGranularity.get(job.granularity);
    if (granList) granList.push(job);
    else byGranularity.set(job.granularity, [job]);
  }

  const rawStrategies: Array<
    Omit<DelegationStrategySummary, "pareto_status" | "is_pareto_frontier" | "dominated_by">
  > = [];
  const eligibleStrategyPoints: ParetoPoint[] = [];

  for (const [key, bucket] of byStrategy.entries()) {
    const agg = aggregateBucket(bucket.jobs, rootByJobId, hasResumedDescendant);
    rawStrategies.push({
      key,
      executor: bucket.executor,
      granularity: bucket.granularity,
      profile: bucket.profile,
      ...agg,
    });
    if (agg.task_chains >= minSamples) {
      const latency =
        latencyMetric === "p90"
          ? (agg.p90_duration_sec ?? Number.POSITIVE_INFINITY)
          : (agg.median_duration_sec ?? Number.POSITIVE_INFINITY);
      eligibleStrategyPoints.push({
        key,
        quality: agg.first_pass_success_rate,
        cost: agg.mean_cost_usd,
        latency,
      });
    }
  }

  const strategyPareto = classifyParetoFrontier(eligibleStrategyPoints);
  const strategies: DelegationStrategySummary[] = rawStrategies
    .map((item) => {
      const classification = strategyPareto.get(item.key);
      if (!classification) {
        return {
          ...item,
          pareto_status: "insufficient_data" as const,
          is_pareto_frontier: false,
          dominated_by: [],
        };
      }
      return {
        ...item,
        pareto_status: classification.status,
        is_pareto_frontier: classification.is_frontier,
        dominated_by: classification.dominated_by,
      };
    })
    .sort(strategySort);

  // Build granularity roll-up curve
  const rawCurve: Array<{ granularity: string; agg: AggregateMetrics }> = [];
  const eligibleCurvePoints: ParetoPoint[] = [];

  for (const [granularity, bucketJobs] of byGranularity.entries()) {
    const agg = aggregateBucket(bucketJobs, rootByJobId, hasResumedDescendant);
    rawCurve.push({ granularity, agg });
    if (agg.task_chains >= minSamples) {
      const latency =
        latencyMetric === "p90"
          ? (agg.p90_duration_sec ?? Number.POSITIVE_INFINITY)
          : (agg.median_duration_sec ?? Number.POSITIVE_INFINITY);
      eligibleCurvePoints.push({
        key: granularity,
        quality: agg.first_pass_success_rate,
        cost: agg.mean_cost_usd,
        latency,
      });
    }
  }

  const curvePareto = classifyParetoFrontier(eligibleCurvePoints);
  const granularityCurve: GranularityCurvePoint[] = rawCurve
    .map(({ granularity, agg }): GranularityCurvePoint => {
      const classification = curvePareto.get(granularity);
      return {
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
        pareto_status: classification ? classification.status : "insufficient_data",
        is_pareto_frontier: classification ? classification.is_frontier : false,
        dominated_by: classification ? classification.dominated_by : [],
      };
    })
    .sort(granularitySort);

  const frontier = strategies.filter((item) => item.pareto_status === "frontier");
  const dominated = strategies.filter((item) => item.pareto_status === "dominated");
  const insufficientDataCount =
    strategies.length - frontier.length - dominated.length;

  return {
    totals: {
      scanned_jobs: metas.length,
      included_jobs: included.length,
      excluded_jobs: metas.length - included.length,
      task_chains: allChains.size,
      strategy_count: strategies.length,
      frontier_count: frontier.length,
      dominated_count: dominated.length,
      insufficient_data_count: insufficientDataCount,
    },
    latency_metric: latencyMetric,
    min_samples: minSamples,
    strategies,
    frontier,
    dominated,
    granularity_curve: granularityCurve,
  };
}
