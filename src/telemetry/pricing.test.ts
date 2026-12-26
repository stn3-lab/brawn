import { test } from "vitest";
import assert from "node:assert/strict";

import {
  DEFAULT_EXECUTOR_PRICING,
  estimateJobCostUsd,
  resolvePricingRates,
} from "./pricing";

test("resolvePricingRates matches verified Dec-2026 Gemini 4 family rules in priority order", () => {
  const carbonRates = {
    input_per_mtok: 4.0,
    cached_input_per_mtok: 0.2,
    cache_creation_per_mtok: 4.0,
    output_per_mtok: 20.0,
  };
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", resolved_model: "gemini-4-carbon" }),
    carbonRates,
  );
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", resolved_model: "gemini-4-carbon-medium" }),
    carbonRates,
  );
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", model: "carbon" }),
    carbonRates,
  );

  const neonRates = {
    input_per_mtok: 3.0,
    cached_input_per_mtok: 0.15,
    cache_creation_per_mtok: 3.0,
    output_per_mtok: 15.0,
  };
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", resolved_model: "gemini-4-neon" }),
    neonRates,
  );
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", model: "neon" }),
    neonRates,
  );

  const hydrogenRates = {
    input_per_mtok: 1.5,
    cached_input_per_mtok: 0.075,
    cache_creation_per_mtok: 1.5,
    output_per_mtok: 7.5,
  };
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", resolved_model: "gemini-4-hydrogen" }),
    hydrogenRates,
  );
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", resolved_model: "gemini-helium" }),
    hydrogenRates,
  );
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", model: "hydrogen" }),
    hydrogenRates,
  );
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", model: "helium" }),
    hydrogenRates,
  );

  // Flash-Lite precedes generic Gemini Flash; legacy Gemini Pro stays distinct from Neon/Carbon.
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", resolved_model: "gemini-2.5-flash-lite" }),
    {
      input_per_mtok: 0.3,
      cached_input_per_mtok: 0.03,
      cache_creation_per_mtok: 0.3,
      output_per_mtok: 2.5,
    },
  );
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", resolved_model: "gemini-3.1-pro" }),
    {
      input_per_mtok: 2.0,
      cached_input_per_mtok: 0.2,
      cache_creation_per_mtok: 2.0,
      output_per_mtok: 12.0,
    },
  );
  assert.deepEqual(
    resolvePricingRates({ executor: "agy", resolved_model: "gemini-3-flash" }),
    {
      input_per_mtok: 1.5,
      cached_input_per_mtok: 0.075,
      cache_creation_per_mtok: 1.5,
      output_per_mtok: 7.5,
    },
  );
});

test("resolvePricingRates matches DeepSeek V4 Pro before generic DeepSeek V4.1 Flash", () => {
  const deepseekProRates = {
    input_per_mtok: 1.32,
    cached_input_per_mtok: 0.044,
    cache_creation_per_mtok: 1.32,
    output_per_mtok: 3.96,
  };
  const deepseekFlashRates = {
    input_per_mtok: 0.3,
    cached_input_per_mtok: 0.006,
    cache_creation_per_mtok: 0.3,
    output_per_mtok: 1.2,
  };

  assert.deepEqual(
    resolvePricingRates({ executor: "dsh", resolved_model: "deepseek-v4-pro" }),
    deepseekProRates,
  );
  assert.deepEqual(
    resolvePricingRates({ executor: "dsh", resolved_model: "deepseek-v4.1-flash" }),
    deepseekFlashRates,
  );
  assert.deepEqual(
    resolvePricingRates({ executor: "claude", resolved_model: "auto/deepseek-v4.1-flash" }),
    deepseekFlashRates,
  );
});

test("DEFAULT_EXECUTOR_PRICING matches DeepSeek V4.1 Flash for dsh and Gemini 4 Neon for agy", () => {
  assert.deepEqual(DEFAULT_EXECUTOR_PRICING.dsh, {
    input_per_mtok: 0.3,
    cached_input_per_mtok: 0.006,
    cache_creation_per_mtok: 0.3,
    output_per_mtok: 1.2,
  });
  assert.deepEqual(DEFAULT_EXECUTOR_PRICING.agy, {
    input_per_mtok: 3.0,
    cached_input_per_mtok: 0.15,
    cache_creation_per_mtok: 3.0,
    output_per_mtok: 15.0,
  });

  // Carbon cost check: 200k uncached ($0.80) + 800k cached ($0.16) + 100k output ($2.00) = $2.96
  const carbonCost = estimateJobCostUsd({
    executor: "agy",
    resolved_model: "gemini-4-carbon",
    telemetry: {
      input_tokens: 1_000_000,
      cached_input_tokens: 800_000,
      cache_creation_tokens: 0,
      output_tokens: 100_000,
      total_tokens: 1_100_000,
      cost_usd: null,
    },
  });
  assert.equal(carbonCost.source, "estimated");
  assert.ok(Math.abs(carbonCost.cost_usd - 2.96) < 1e-9);

  // DeepSeek V4 Pro cost check: 200k uncached ($0.264) + 800k cached ($0.0352) + 100k output ($0.396) = $0.6952
  const proCost = estimateJobCostUsd({
    executor: "dsh",
    resolved_model: "deepseek-v4-pro",
    telemetry: {
      input_tokens: 1_000_000,
      cached_input_tokens: 800_000,
      cache_creation_tokens: 0,
      output_tokens: 100_000,
      total_tokens: 1_100_000,
      cost_usd: null,
    },
  });
  assert.equal(proCost.source, "estimated");
  assert.ok(Math.abs(proCost.cost_usd - 0.6952) < 1e-9);
});
