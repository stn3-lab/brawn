// Low-level helpers shared by the cockpit bridge modules.
import { normalizedStatusText } from "../../jobs/status";
import { isDict, roundHalfEven } from "../../shared/utils";
import type { CockpitAttention, CockpitUsageSummary, Dict } from "./types";

export const HEAVY_CONTEXT_TOKENS = 100_000;
export { isDict, normalizedStatusText as statusText };

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

export function asInt(value: unknown, fallback = 0): number {
  const number = asNumber(value, fallback);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

export function asString(value: unknown, fallback = ""): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}

export function percent(part: number, total: number): number {
  if (!(total > 0)) {
    return 0;
  }
  return roundHalfEven((part / total) * 100, 1);
}

export function compactUsage(payload: Dict): CockpitUsageSummary {
  const gemini = isDict(payload.usage?.gemini) ? payload.usage.gemini : {};
  const executors = isDict(payload.usage?.executors) ? payload.usage.executors : {};
  return {
    total_tokens: asInt(gemini.total_tokens),
    input_tokens: asInt(gemini.total_prompt_tokens),
    output_tokens: asInt(gemini.output_tokens),
    cache_hit_rate: asNumber(gemini.cache_hit_rate),
    cold_start_count: asInt(gemini.cold_start_count),
    local_tokens: asInt(executors.offloaded_total_tokens),
    local_cost_usd: asNumber(executors.cost_usd),
    total_jobs: asInt(executors.total_jobs),
  };
}

export function chainRootId(job: Dict, byId: ReadonlyMap<string, Dict>): string {
  const startId = asString(job.job_id);
  let current = job;
  const seen = new Set<string>([startId]);
  while (true) {
    const parentId = asString(current.parent_job_id);
    if (!parentId || seen.has(parentId)) break;
    const parent = byId.get(parentId);
    if (!parent) break;
    seen.add(parentId);
    current = parent;
  }
  const explicit = asString(current.root_job_id) || asString(job.root_job_id);
  return explicit && byId.has(explicit) ? explicit : asString(current.job_id);
}

export function reviewStatusFor(job: Dict): string {
  const verification = isDict(job.verification) ? job.verification : {};
  const review = isDict(verification.review)
    ? verification.review
    : isDict(job.review)
      ? job.review
      : {};
  return normalizedStatusText(review.status);
}
export function attentionResolvedForJob(
  job: Dict,
  attention: ReadonlyMap<string, CockpitAttention> | null | undefined,
): boolean {
  if (!attention) {
    return false;
  }
  const root = asString(job.root_job_id) || asString(job.job_id);
  const entry = attention.get(root);
  return Boolean(entry && entry.resolved && !entry.active);
}
