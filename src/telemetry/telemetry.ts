// Bounded, objective telemetry for executor jobs.
//
// Reports measured evidence only (tokens, cache hit rate, turns, tool calls,
// errors, cost, loop health, and cross-engine review linkage). Shares the
// `(size, mtimeNs)` stat cache and single-pass JSONL decoder in `parsers/tracker.ts`.

import { MAX_SCAN_BYTES, type Dict } from "./parsers/helpers";
import {
  analyzeStdoutCached,
  clearSnapshotCache,
  emptyTelemetry,
} from "./parsers/tracker";

export { MAX_SCAN_BYTES, emptyTelemetry };
export {
  SUMMARY_SCAN_BYTES,
  notRequiredReview,
  matchesAllowedPath,
  isTestFilePath,
  isReadOnlyProbeCommand,
  buildDiffScope,
  buildVerification,
  buildVerificationReceipt,
  computeReview,
  inferModelFamily,
  type DiffScope,
  type ModelFamily,
  type VerificationFactsInput,
  type VerificationReceipt,
  type VerificationReceiptInput,
} from "./verification";
export {
  WARN_CONSECUTIVE_ERRORS,
  WARN_TURNS,
  WARN_TOTAL_TOKENS,
  evaluateLoopHealth,
  summarizeHealth,
  type LoopHealthOptions,
} from "./loop_health";
export {
  DEFAULT_EXECUTOR_PRICING,
  MODEL_PRICING_RULES,
  resolvePricingRates,
  estimateJobCostUsd,
  type ModelPricingRule,
  type TokenPricingRates,
} from "./pricing";

/** Drop the shared stat-keyed parse cache (tests and long-lived state resets). */
export function clearCache(): void {
  clearSnapshotCache();
}

/** Return cached objective telemetry for a stdout log. */
export function analyzeStdout(
  path: string,
  executor: string | null | undefined,
  preloadedText?: string,
): { telemetry: Dict } {
  return analyzeStdoutCached(path, executor, preloadedText);
}

export function readTelemetry(path: string, executor: string | null | undefined): Dict {
  return { ...analyzeStdout(path, executor).telemetry };
}
