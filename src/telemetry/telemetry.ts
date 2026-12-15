// Bounded, objective telemetry for executor jobs.
//
// This module reports evidence only: token usage (input/cached/cache-write/
// output), cache hit rate, turns, tool calls, errors, and cost, plus loop-health
// evaluation and cross-engine review linkage. It never regex-guesses whether a
// `tests`/`typecheck`/`build`/`lint` step "passed" from command strings or
// stdout text, and it does not compute a mandatory verification gate status.
//
// The parse cache is keyed by the file path plus `(size, mtime_ns)` so repeated
// dashboard polls stay a single `stat`. Token accounting normalizes
// `input_tokens` to the *total* prompt input (cached + cache-write + uncached).

import { fileStatSig } from "../shared/utils";
import {
  emptyTelemetry,
  MAX_SCAN_BYTES,
  parseAgy,
  parseClaude,
  parseCodex,
  parseDsh,
  parseGeneric,
  readBounded,
} from "./usage_parsers";

type Dict = Record<string, any>;

export { MAX_SCAN_BYTES, emptyTelemetry };
export {
  SUMMARY_SCAN_BYTES,
  notRequiredReview,
  buildDiffScope,
  buildVerification,
  computeReview,
  type DiffScope,
  type VerificationFactsInput,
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
  resolvePricingRates,
  estimateJobCostUsd,
  type TokenPricingRates,
} from "./pricing";

interface CacheEntry {
  size: number;
  mtimeNs: bigint;
  analysis: { telemetry: Dict };
}
const CACHE = new Map<string, CacheEntry>();

function emptyAnalysis(): { telemetry: Dict } {
  return { telemetry: emptyTelemetry() };
}

/** Drop the stat-keyed parse cache (tests and long-lived state resets). */
export function clearCache(): void {
  CACHE.clear();
}

/**
 * Return cached objective telemetry for a stdout log.
 *
 * This is deliberately evidence-only: token usage, cache hit rate, turns, tool
 * calls, errors, and cost. It never guesses pass/fail by regex-matching the
 * executor's shell commands or output — exit codes and job status are the
 * authoritative, objective outcome signals.
 */
export function analyzeStdout(path: string, executor: string | null | undefined): { telemetry: Dict } {
  const signature = fileStatSig(path);
  if (!signature) {
    return emptyAnalysis();
  }
  const key = String(path);
  const cached = CACHE.get(key);
  if (cached && cached.size === signature.size && cached.mtimeNs === signature.mtimeNs) {
    return cached.analysis;
  }

  const text = readBounded(path);
  let analysis: { telemetry: Dict };
  if (executor === "claude") {
    analysis = parseClaude(text);
  } else if (executor === "dsh") {
    analysis = parseDsh(text);
  } else if (executor === "codex") {
    analysis = parseCodex(text);
  } else if (executor === "agy") {
    analysis = parseAgy(text);
  } else {
    analysis = parseGeneric();
  }
  CACHE.set(key, { size: signature.size, mtimeNs: signature.mtimeNs, analysis });
  return analysis;
}

export function readTelemetry(path: string, executor: string | null | undefined): Dict {
  return { ...analyzeStdout(path, executor).telemetry };
}
