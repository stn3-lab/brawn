/**
 * Lifecycle, review, attention and failure-diagnostic rules.
 *
 * Pure predicates keep the Brain's tripped/warn/run/done signal deterministic
 * for both the live and topology payloads. `vendorLabel` is shared with the
 * dashboard and imported from `src/labels.ts` rather than duplicated.
 */

import { RUNNING_STATUSES, foldJobChains } from "./jobs";
import type { JobView } from "./jobs";
import { bool, firstText, formatCompact, normalizeFailureCode, num, pick, rec } from "./schemas";
import type { Json } from "./schemas";
import type { CockpitAttention, CockpitFailureDiagnostics, CockpitLifecycle, CockpitReview, CockpitReviewStatus, CockpitTone } from "./types";
import type { OrbModel } from "../../orbFamily";
import type { OrbState } from "../../orbs";
import type { OrbVendor } from "../../orbs";
import { executorBadge } from "../../executorRegistry";
import { normalizeExecutor } from "../../executorRegistry";
import { normalizeProvider } from "../../orbs";
import { t } from "../../i18n";
import { executorBadge as vendorLabel } from "../../executorRegistry";

export function reviewFor(job: JobView): CockpitReview | null {
  if (!job.review) return null;
  const status = job.review.status;
  const normalized: CockpitReviewStatus =
    status === "approved"
      ? "approved"
      : status === "changes_requested" || status === "rejected"
        ? "rejected"
        : status === "pending"
          ? "pending"
          : "none";
  if (normalized === "none" && !job.review?.crossReviewed && !job.review?.reviewer) return null;
  const implementer = vendorLabel(job.vendor);
  const reviewer = job.review.reviewer
    ? humanExecutor(job.review.reviewer)
    : t("cockpit.reviewer");
  return {
    status: normalized,
    summary: job.review.summary,
    implementer,
    reviewer,
    // Trust the backend flag exclusively: same-engine reviews must never be
    // upgraded to "跨审" by guessing from executor names.
    crossReviewed: job.review.crossReviewed === true,
  };
}

export function humanExecutor(value: string): string {
  const raw = value.trim().toLowerCase();
  if (raw.includes("deepseek") || raw === "dsh") return executorBadge("dsh");
  if (raw.includes("claude") || raw.includes("anthropic")) return executorBadge("claude");
  if (raw.includes("codex") || raw.includes("openai") || raw.includes("gpt")) return executorBadge("codex");
  if (raw.includes("agy") || raw.includes("gemini") || raw.includes("google")) return executorBadge("agy");
  return value;
}


/**
 * Pick the reviewer harness shown in the topology sink. Prefer the engine of a
 * real reviewer job; otherwise pick an engine different from the implementers
 * so the "cross-engine" label is always truthful (`dsh` ↔ `claude`/`codex`).
 */
export function reviewerEngineFor(workers: readonly JobView[]): OrbVendor {
  const explicit = workers
    .map((job) => job.review?.reviewer)
    .find((reviewer) => Boolean(reviewer));
  if (explicit) return normalizeExecutor(explicit);
  const implementers = new Set(workers.map((job) => normalizeExecutor(job.executor)));
  if (implementers.has("dsh")) {
    return implementers.has("codex") ? "claude" : "codex";
  }
  if (implementers.has("claude")) return "codex";
  if (implementers.has("codex")) return "dsh";
  return "dsh";
}

/* ------------------------------------------------------------------ *
 * Lifecycle
 * ------------------------------------------------------------------ */

export function isRunning(job: JobView): boolean {
  return RUNNING_STATUSES.test(job.status) || job.orbState === "executing" || job.orbState === "thinking" || job.orbState === "verifying";
}

export function isDone(job: JobView): boolean {
  return /(^|_)(done|completed|complete|success|succeeded|passed|finished)($|_)/.test(job.status) || job.orbState === "completed";
}

export function isFailed(job: JobView): boolean {
  return job.loopHealth === "tripped" || /fail|error|cancel|timeout|blocked|tripped/.test(job.status) || job.orbState === "failed";
}

/**
 * Idle/stall warning: ONLY a still-running job that explicitly reports an idle
 * warn/stalled state and a positive idle duration. A completed job can never
 * be "stalled", so the bogus "已 0 秒没有新的输出" copy never appears.
 */
export function isIdleStalled(job: JobView): boolean {
  if (!isRunning(job)) return false;
  if (!(job.idleSec > 0)) return false;
  return (
    job.idleState === "warn" ||
    job.idleState === "stalled" ||
    job.idleState === "slow" ||
    job.orbState === "stalled" ||
    job.orbState === "slow_warn"
  );
}

/** Loop-health warning (consecutive errors / turn budget), independent of idle. */
export function isLoopWarning(job: JobView): boolean {
  return job.loopHealth === "warning";
}

export function isWarn(job: JobView): boolean {
  return isIdleStalled(job) || isLoopWarning(job);
}

/**
 * A rejected cross-engine review is a real, objective signal: a different
 * implementer/reviewer engine read the diff and asked for changes. There is no
 * longer a synthetic verification "gate" to fail, so this is review-only.
 */
export function reviewRejected(job: JobView): boolean {
  return job.review?.status === "changes_requested" || job.review?.status === "rejected";
}

/**
 * Human-readable review evidence, used instead of a stall tip.
 *
 * The backend emits `changes_requested` (see `computeReview()` in
 * `src/telemetry/telemetry.ts`); `rejected` is the normalized frontend alias. Both must
 * surface the reviewer's own summary first — that is the objective evidence.
 */
export function reviewDetailText(job: JobView): string {
  const status = job.review?.status;
  if (status === "changes_requested" || status === "rejected") {
    // The sentence template already adds its own terminator; a reviewer summary
    // that ends in one must not render as "……。。".
    const summary = job.review?.summary?.trim().replace(/[。.!！?？]+$/u, "") ?? "";
    return summary || t("cockpit.reviewRejected");
  }
  const outside = job.diffScope?.outside ?? [];
  if (outside.length > 0) {
    return t("cockpit.scopeOutside", { paths: outside.slice(0, 3).join(", ") });
  }
  return t("cockpit.reviewRejected");
}

/**
 * Latest attempt per resume/retry chain. Historical failures must never keep a
 * chain in `tripped` once a later attempt completed cleanly (B2 regression).
 */
export function latestHealthJobs(jobs: readonly JobView[]): JobView[] {
  return foldJobChains(jobs).chains.map((chain) => chain.latest);
}

export function lifecycleFor(jobs: readonly JobView[]): CockpitLifecycle {
  const current = latestHealthJobs(jobs);
  if (current.some((job) => job.loopHealth === "tripped" || isFailed(job) || reviewRejected(job))) return "tripped";
  if (current.some((job) => isWarn(job) || reviewRejected(job))) return "warn";
  if (current.some(isRunning)) return "running";
  if (current.length > 0 && current.every(isDone)) return "done";
  return "idle";
}

/* ------------------------------------------------------------------ *
 * Topology
 * ------------------------------------------------------------------ */

export const ACTIVE_TONES = new Set<CockpitTone>(["run", "verify"]);

export function nodeTone(job: JobView): CockpitTone {
  if (job.loopHealth === "tripped" || isFailed(job) || reviewRejected(job)) return "fail";
  if (isIdleStalled(job) || isLoopWarning(job)) return "warn";
  if (isDone(job)) return "pass";
  if (job.orbState === "verifying" || job.stage === "verify") return "verify";
  if (isRunning(job)) return "run";
  return "queued";
}

export function nodeOrbState(job: JobView): OrbState {
  if (job.orbState) return job.orbState;
  if (job.loopHealth === "tripped" || isFailed(job) || reviewRejected(job)) return "failed";
  if (isIdleStalled(job)) return "stalled";
  if (isLoopWarning(job)) return "slow_warn";
  if (isDone(job)) return "completed";
  if (job.stage === "verify" || job.status.includes("verif")) return "verifying";
  if (isRunning(job)) return "executing";
  return "queued";
}

export function providerFor(source: { modelProvider: string; model: string }): OrbModel | "" {
  return normalizeProvider(`${source.modelProvider} ${source.model}`);
}

export function nodeProvider(job: JobView): OrbModel | "" {
  return providerFor(job);
}

export function providerFromValues(provider: string, model: string): OrbModel | "" {
  return providerFor({ modelProvider: provider, model });
}

export function brainPillFor(lifecycle: CockpitLifecycle): string {
  return t(`cockpit.brainPill.${lifecycle}`);
}

export function nodePill(job: JobView): string {
  if (job.loopHealth === "tripped") return t("cockpit.nodePill.tripped");
  if (isFailed(job)) return t("cockpit.nodePill.failed");
  if (reviewRejected(job)) return t("cockpit.nodePill.reviewRejected");
  if (isIdleStalled(job)) return t("cockpit.nodePill.stalled");
  if (isLoopWarning(job)) return t("cockpit.nodePill.loopWarn");
  if (isDone(job)) return t("cockpit.nodePill.passed");
  if (job.orbState === "verifying" || job.stage === "verify") {
    return t("cockpit.nodePill.verifying");
  }
  if (isRunning(job)) return t("cockpit.nodePill.running");
  return t("cockpit.nodePill.queued");
}

export function nodeActivity(job: JobView): string {
  if (job.activity) return job.activity;
  if (job.loopHealth === "tripped") return t("cockpit.nodeActivity.tripped");
  if (isIdleStalled(job)) {
    return t("cockpit.nodeActivity.stalled", { idle: formatCompact(job.idleSec) });
  }
  if (isLoopWarning(job)) return t("cockpit.nodeActivity.loopWarn");
  if (reviewRejected(job)) {
    return t("cockpit.nodeActivity.reviewRejected", { detail: reviewDetailText(job) });
  }
  if (isDone(job)) return t("cockpit.nodeActivity.done");
  if (isRunning(job)) return t("cockpit.nodeActivity.running");
  return t("cockpit.nodeActivity.waiting");
}

export function readFailureDiagnostics(entry: Json, source?: JobView): CockpitFailureDiagnostics {
  const code =
    normalizeFailureCode(pick(entry, "failure_code", "failureCode")) ??
    source?.failureCode ??
    null;
  if (code === null) {
    return {
      failure_code: null,
      failure_duration_sec: null,
      failure_touched_files: false,
      failure_detail: null,
    };
  }
  return {
    failure_code: code,
    failure_duration_sec:
      num(pick(entry, "failure_duration_sec", "failureDurationSec")) ??
      source?.failureDurationSec ??
      null,
    failure_touched_files:
      pick(entry, "failure_touched_files", "failureTouchedFiles") === undefined
        ? (source?.failureTouchedFiles ?? false)
        : bool(pick(entry, "failure_touched_files", "failureTouchedFiles")),
    failure_detail:
      firstText(pick(entry, "failure_detail", "failureDetail")) ||
      source?.failureDetail ||
      null,
  };
}

export function neutralAttention(): CockpitAttention {
  return {
    active: false,
    code: "",
    sourceJobId: "",
    resolved: false,
    resolvedBy: "",
    resolvedByJobId: "",
    resolvedAt: null,
  };
}

export function readAttention(value: unknown): CockpitAttention {
  const attention = rec(value);
  const rawCode = firstText(pick(attention, "code", "reason", "kind"));
  return {
    active: bool(pick(attention, "active", "open", "unresolved")),
    code: rawCode,
    sourceJobId: firstText(pick(attention, "source_job_id", "sourceJobId", "job_id", "jobId")),
    resolved: bool(pick(attention, "resolved")),
    resolvedBy: firstText(pick(attention, "resolved_by", "resolvedBy")),
    resolvedByJobId: firstText(pick(attention, "resolved_by_job_id", "resolvedByJobId")),
    resolvedAt: num(pick(attention, "resolved_at", "resolvedAt")),
  };
}

export function attentionFromJob(job: JobView | undefined): CockpitAttention {
  if (!job) return neutralAttention();
  const failed = isFailed(job);
  return {
    active: failed && !isDone(job),
    code: failed ? job.loopHealth === "tripped" ? "loop" : "failed" : "",
    sourceJobId: failed ? job.id : "",
    resolved: false,
    resolvedBy: "",
    resolvedByJobId: "",
    resolvedAt: null,
  };
}
