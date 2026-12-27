// Built-in token pricing tables and deterministic USD cost estimation helpers.

import { isDict as isRecord } from "../shared/utils";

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
 * Built-in official Dec-2026 fallback token rates (USD per 1M tokens) used
 * when `telemetry.cost_usd` is absent from a job's `meta.json` and no
 * model-specific rule matches. Callers may override per executor or model key
 * via `DelegationBenchmarkOptions.pricing`.
 */
export const DEFAULT_EXECUTOR_PRICING: Readonly<Record<string, TokenPricingRates>> = {
  // DeepSeek V4.1 Flash (Peak official)
  dsh: {
    input_per_mtok: 0.3,
    cached_input_per_mtok: 0.006,
    cache_creation_per_mtok: 0.3,
    output_per_mtok: 1.2,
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
  // Gemini 4 Neon
  agy: {
    input_per_mtok: 3.0,
    cached_input_per_mtok: 0.15,
    cache_creation_per_mtok: 3.0,
    output_per_mtok: 15.0,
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

export interface ModelPricingRule {
  readonly pattern: RegExp;
  readonly rates: TokenPricingRates;
}

/**
 * Deterministic model-aware token pricing rules (official Dec-2026 API list
 * prices, USD per 1M tokens) checked against normalized `resolved_model ?? model`
 * before falling back to `DEFAULT_EXECUTOR_PRICING[executor]`.
 *
 * Order matters:
 * - `deepseek.*pro` precedes generic `deepseek`
 * - `carbon`, `neon`, and `hydrogen|helium` precede generic `gemini.*pro` / `gemini.*flash`
 * - `gemini.*flash[-_\s]?lite` precedes generic `gemini.*flash`
 */
export const MODEL_PRICING_RULES: readonly ModelPricingRule[] = [
  // DeepSeek V4 Pro (Peak official)
  {
    pattern: /deepseek.*pro/,
    rates: {
      input_per_mtok: 1.32,
      cached_input_per_mtok: 0.044,
      cache_creation_per_mtok: 1.32,
      output_per_mtok: 3.96,
    },
  },
  // DeepSeek V4.1 Flash / deepseek-flash (Peak official)
  {
    pattern: /deepseek/,
    rates: {
      input_per_mtok: 0.3,
      cached_input_per_mtok: 0.006,
      cache_creation_per_mtok: 0.3,
      output_per_mtok: 1.2,
    },
  },
  // Gemini 4 Carbon (must precede any generic gemini rule)
  {
    pattern: /carbon/,
    rates: {
      input_per_mtok: 4.0,
      cached_input_per_mtok: 0.2,
      cache_creation_per_mtok: 4.0,
      output_per_mtok: 20.0,
    },
  },
  // Gemini 4 Neon
  {
    pattern: /neon/,
    rates: {
      input_per_mtok: 3.0,
      cached_input_per_mtok: 0.15,
      cache_creation_per_mtok: 3.0,
      output_per_mtok: 15.0,
    },
  },
  // Gemini 4 Hydrogen / Gemini Helium
  {
    pattern: /(?:hydrogen|helium)/,
    rates: {
      input_per_mtok: 1.5,
      cached_input_per_mtok: 0.075,
      cache_creation_per_mtok: 1.5,
      output_per_mtok: 7.5,
    },
  },
  // Budget Gemini Flash-Lite (must precede generic gemini.*flash)
  {
    pattern: /gemini.*flash[-_\s]?lite/,
    rates: {
      input_per_mtok: 0.3,
      cached_input_per_mtok: 0.03,
      cache_creation_per_mtok: 0.3,
      output_per_mtok: 2.5,
    },
  },
  // Legacy Gemini 3.1 Pro fallback (after neon/carbon)
  {
    pattern: /gemini.*pro/,
    rates: {
      input_per_mtok: 2.0,
      cached_input_per_mtok: 0.2,
      cache_creation_per_mtok: 2.0,
      output_per_mtok: 12.0,
    },
  },
  // Standard Gemini Flash fallback (after flash-lite)
  {
    pattern: /gemini.*flash/,
    rates: {
      input_per_mtok: 1.5,
      cached_input_per_mtok: 0.075,
      cache_creation_per_mtok: 1.5,
      output_per_mtok: 7.5,
    },
  },
  {
    pattern: /haiku/,
    rates: {
      input_per_mtok: 0.8,
      cached_input_per_mtok: 0.08,
      cache_creation_per_mtok: 1.0,
      output_per_mtok: 4.0,
    },
  },
  {
    pattern: /opus/,
    rates: {
      input_per_mtok: 5.0,
      cached_input_per_mtok: 0.5,
      cache_creation_per_mtok: 6.25,
      output_per_mtok: 25.0,
    },
  },
  {
    pattern: /sonnet/,
    rates: {
      input_per_mtok: 3.0,
      cached_input_per_mtok: 0.3,
      cache_creation_per_mtok: 3.75,
      output_per_mtok: 15.0,
    },
  },
  {
    pattern: /minimax/,
    rates: {
      input_per_mtok: 0.3,
      cached_input_per_mtok: 0.075,
      cache_creation_per_mtok: 0.3,
      output_per_mtok: 1.2,
    },
  },
  // OpenAI GPT-5.4 family (pro / nano / mini precede base gpt-5.4 / gpt-5.4-codex)
  {
    pattern: /gpt-5\.4.*pro/,
    rates: {
      input_per_mtok: 30.0,
      cached_input_per_mtok: 3.0,
      cache_creation_per_mtok: 30.0,
      output_per_mtok: 180.0,
    },
  },
  {
    pattern: /gpt-5\.4.*nano/,
    rates: {
      input_per_mtok: 0.2,
      cached_input_per_mtok: 0.02,
      cache_creation_per_mtok: 0.2,
      output_per_mtok: 1.25,
    },
  },
  {
    pattern: /gpt-5\.4.*mini/,
    rates: {
      input_per_mtok: 0.75,
      cached_input_per_mtok: 0.075,
      cache_creation_per_mtok: 0.75,
      output_per_mtok: 4.5,
    },
  },
  {
    pattern: /gpt-5\.4/,
    rates: {
      input_per_mtok: 2.5,
      cached_input_per_mtok: 0.25,
      cache_creation_per_mtok: 2.5,
      output_per_mtok: 15.0,
    },
  },
  // OpenAI GPT-5.2 / GPT-5.3 / GPT-5.3-Codex family
  {
    pattern: /gpt-5\.[23].*pro/,
    rates: {
      input_per_mtok: 21.0,
      cached_input_per_mtok: 2.1,
      cache_creation_per_mtok: 21.0,
      output_per_mtok: 168.0,
    },
  },
  {
    pattern: /gpt-5\.[23].*mini/,
    rates: {
      input_per_mtok: 0.25,
      cached_input_per_mtok: 0.025,
      cache_creation_per_mtok: 0.25,
      output_per_mtok: 2.0,
    },
  },
  {
    pattern: /gpt-5\.[23]/,
    rates: {
      input_per_mtok: 1.75,
      cached_input_per_mtok: 0.175,
      cache_creation_per_mtok: 1.75,
      output_per_mtok: 14.0,
    },
  },
  // OpenAI GPT-5 / GPT-5.1 / GPT-5-Codex / GPT-5.1-Codex family
  {
    pattern: /gpt-5(?:\.1)?.*pro/,
    rates: {
      input_per_mtok: 15.0,
      cached_input_per_mtok: 1.5,
      cache_creation_per_mtok: 15.0,
      output_per_mtok: 120.0,
    },
  },
  {
    pattern: /gpt-5(?:\.1)?.*nano/,
    rates: {
      input_per_mtok: 0.05,
      cached_input_per_mtok: 0.005,
      cache_creation_per_mtok: 0.05,
      output_per_mtok: 0.4,
    },
  },
  {
    pattern: /gpt-5(?:\.1)?.*mini/,
    rates: {
      input_per_mtok: 0.25,
      cached_input_per_mtok: 0.025,
      cache_creation_per_mtok: 0.25,
      output_per_mtok: 2.0,
    },
  },
  {
    pattern: /gpt-5/,
    rates: {
      input_per_mtok: 1.25,
      cached_input_per_mtok: 0.125,
      cache_creation_per_mtok: 1.25,
      output_per_mtok: 10.0,
    },
  },
  // OpenAI Codex-Mini standalone
  {
    pattern: /codex[-_\s]?mini/,
    rates: {
      input_per_mtok: 1.5,
      cached_input_per_mtok: 0.375,
      cache_creation_per_mtok: 1.5,
      output_per_mtok: 6.0,
    },
  },
  // OpenAI o4-mini & o3 reasoning family
  {
    pattern: /(?:^|[\s/:_-])o4[-_\s]?mini(?:$|[\s._-])/,
    rates: {
      input_per_mtok: 1.1,
      cached_input_per_mtok: 0.275,
      cache_creation_per_mtok: 1.1,
      output_per_mtok: 4.4,
    },
  },
  {
    pattern: /(?:^|[\s/:_-])o3[-_\s]?pro(?:$|[\s._-])/,
    rates: {
      input_per_mtok: 20.0,
      cached_input_per_mtok: 5.0,
      cache_creation_per_mtok: 20.0,
      output_per_mtok: 80.0,
    },
  },
  {
    pattern: /(?:^|[\s/:_-])o3[-_\s]?mini(?:$|[\s._-])/,
    rates: {
      input_per_mtok: 1.1,
      cached_input_per_mtok: 0.55,
      cache_creation_per_mtok: 1.1,
      output_per_mtok: 4.4,
    },
  },
  {
    pattern: /(?:^|[\s/:_-])o3(?:$|[\s._-])/,
    rates: {
      input_per_mtok: 2.0,
      cached_input_per_mtok: 0.5,
      cache_creation_per_mtok: 2.0,
      output_per_mtok: 8.0,
    },
  },
];

const ANTHROPIC_MODEL_RE = /(?:claude|anthropic|sonnet|opus|haiku)/;
const NON_ANTHROPIC_MODEL_RE =
  /(?:deepseek|minimax|gemini|hydrogen|flash[-_\s]?lite|openai|gpt[-_\s.]?\d|gpt-|codex|chatgpt|qwen|glm|kimi|moonshot|llama|mistral|grok)|(?:^|[\s/:_-])o[134](?:$|[\s._-])/;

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

function normalizedMetaModel(meta: Dict): string {
  return normalizeLabel(meta.resolved_model, "") || normalizeLabel(meta.model, "");
}

function matchModelPricing(model: string): TokenPricingRates | undefined {
  if (!model) return undefined;
  for (const rule of MODEL_PRICING_RULES) {
    if (rule.pattern.test(model)) {
      return rule.rates;
    }
  }
  return undefined;
}

function isExplicitNonAnthropicModel(model: string): boolean {
  if (!model || ANTHROPIC_MODEL_RE.test(model)) {
    return false;
  }
  return NON_ANTHROPIC_MODEL_RE.test(model);
}

export function resolvePricingRates(
  meta: Dict,
  customPricing?: Record<string, Partial<TokenPricingRates>>,
): TokenPricingRates {
  const executor = normalizeLabel(meta.executor, "default");
  const model = normalizedMetaModel(meta);
  const base =
    matchModelPricing(model) ??
    DEFAULT_EXECUTOR_PRICING[executor] ??
    DEFAULT_EXECUTOR_PRICING.default;
  if (!customPricing) {
    return base;
  }
  const rawModel =
    (typeof meta.resolved_model === "string" && meta.resolved_model.trim()) ||
    (typeof meta.model === "string" && meta.model.trim()) ||
    "";
  const override =
    (model ? customPricing[model] : undefined) ??
    (rawModel ? customPricing[rawModel] : undefined) ??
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
 * `meta.cost_usd`), except when Claude Code runs a gateway-backed non-Anthropic
 * model (where reported `total_cost_usd` is Anthropic-priced and token counts
 * are available), otherwise estimates deterministically from token counts.
 */
export function estimateJobCostUsd(
  meta: Dict,
  customPricing?: Record<string, Partial<TokenPricingRates>>,
): { cost_usd: number; source: "reported" | "estimated" | "none" } {
  const tele = isRecord(meta.telemetry) ? meta.telemetry : {};
  const reported = finiteNonNeg(tele.cost_usd) ?? finiteNonNeg(meta.cost_usd);

  const inputTokens = finiteNonNeg(tele.input_tokens) ?? 0;
  const cachedInputTokens = finiteNonNeg(tele.cached_input_tokens) ?? 0;
  const cacheCreationTokens = finiteNonNeg(tele.cache_creation_tokens) ?? 0;
  const outputTokens = finiteNonNeg(tele.output_tokens) ?? 0;
  const netNewInputTokens = finiteNonNeg(tele.net_new_input_tokens) ?? 0;
  const totalTokens = finiteNonNeg(tele.total_tokens) ?? 0;
  const hasTokens =
    inputTokens > 0 ||
    cachedInputTokens > 0 ||
    cacheCreationTokens > 0 ||
    outputTokens > 0 ||
    netNewInputTokens > 0 ||
    totalTokens > 0;

  const executor = normalizeLabel(meta.executor, "default");
  const model = normalizedMetaModel(meta);
  const preferModelEstimate =
    hasTokens && executor === "claude" && isExplicitNonAnthropicModel(model);

  if (reported !== null && !preferModelEstimate) {
    return { cost_usd: reported, source: "reported" };
  }

  if (!hasTokens) {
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
