// Built-in token pricing tables and deterministic USD cost estimation helpers.

type Dict = Record<string, any>;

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

function isRecord(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNeg(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

function normalizeLabel(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().toLowerCase();
  return trimmed || fallback;
}

export function resolvePricingRates(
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
