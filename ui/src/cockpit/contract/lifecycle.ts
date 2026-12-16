/**
 * Lifecycle, review, attention and failure-diagnostic rules.
 */

import { executorBadge, normalizeExecutor } from "../../executorRegistry";
import { t } from "../../i18n";
import type { OrbModel } from "../../orbFamily";
import { normalizeProvider } from "../../orbs";
import type { OrbState, OrbVendor } from "../../orbs";
import { RUNNING_STATUSES, foldJobChains } from "./jobs";
import type { JobView } from "./jobs";
import { bool, formatCompact, getNum, normalizeFailureCode, pick, rec, text } from "./schemas";
import type { Json } from "./schemas";
import type { CockpitAttention, CockpitFailureDiagnostics, CockpitLifecycle, CockpitReview, CockpitReviewStatus, CockpitTone } from "./types";

const HUMAN_EXECUTOR_MATCHERS: ReadonlyArray<[RegExp, OrbVendor]> = [
  [/deepseek|^dsh$/, "dsh"],
  [/claude|anthropic/, "claude"],
  [/codex|openai|gpt/, "codex"],
  [/agy|gemini|google/, "agy"],
];

function humanExecutor(value: string): string {
  const raw = value.trim().toLowerCase();
  const match = HUMAN_EXECUTOR_MATCHERS.find(([re]) => re.test(raw));
  return match ? executorBadge(match[1]) : value;
}

export function reviewFor(job: JobView): CockpitReview | null {
  if (!job.review) return null;
  const s = job.review.status;
  const status: CockpitReviewStatus =
    s === "approved" ? "approved" : s === "changes_requested" || s === "rejected" ? "rejected" : s === "pending" ? "pending" : "none";
  if (status === "none" && !job.review.crossReviewed && !job.review.reviewer) return null;
  return {
    status,
    summary: job.review.summary,
    implementer: executorBadge(job.vendor),
    reviewer: job.review.reviewer ? humanExecutor(job.review.reviewer) : t("cockpit.reviewer"),
    // Trust backend flag exclusively; never guess cross-engine status from names.
    crossReviewed: job.review.crossReviewed === true,
  };
}

/** Pick reviewer harness for the topology sink, preferring an engine distinct from implementers. */
export function reviewerEngineFor(workers: readonly JobView[]): OrbVendor {
  const explicit = workers.map((job) => job.review?.reviewer).find(Boolean);
  if (explicit) return normalizeExecutor(explicit);
  const implementers = new Set(workers.map((job) => normalizeExecutor(job.executor)));
  if (implementers.has("dsh")) return implementers.has("codex") ? "claude" : "codex";
  return implementers.has("claude") ? "codex" : "dsh";
}

export const isRunning = (job: JobView): boolean =>
  RUNNING_STATUSES.test(job.status) || job.orbState === "executing" || job.orbState === "thinking" || job.orbState === "verifying";

export const isDone = (job: JobView): boolean =>
  /(^|_)(done|completed|complete|success|succeeded|passed|finished)($|_)/.test(job.status) || job.orbState === "completed";

export const isFailed = (job: JobView): boolean =>
  job.loopHealth === "tripped" || /fail|error|cancel|timeout|blocked|tripped/.test(job.status) || job.orbState === "failed";

/** Only a still-running job with positive idle duration and explicit stall state is stalled. */
export const isIdleStalled = (job: JobView): boolean =>
  isRunning(job) &&
  job.idleSec > 0 &&
  (job.idleState === "warn" || job.idleState === "stalled" || job.idleState === "slow" || job.orbState === "stalled" || job.orbState === "slow_warn");

export const isLoopWarning = (job: JobView): boolean => job.loopHealth === "warning";
export const isWarn = (job: JobView): boolean => isIdleStalled(job) || isLoopWarning(job);
export const reviewRejected = (job: JobView): boolean =>
  job.review?.status === "changes_requested" || job.review?.status === "rejected";

export function reviewDetailText(job: JobView): string {
  if (reviewRejected(job)) {
    const summary = job.review?.summary?.trim().replace(/[。.!！?？]+$/u, "") ?? "";
    return summary || t("cockpit.reviewRejected");
  }
  return job.outsidePaths.length > 0
    ? t("cockpit.scopeOutside", { paths: job.outsidePaths.slice(0, 3).join(", ") })
    : t("cockpit.reviewRejected");
}

export const latestHealthJobs = (jobs: readonly JobView[]): JobView[] => foldJobChains(jobs).chains.map((chain) => chain.latest);

export function lifecycleFor(jobs: readonly JobView[]): CockpitLifecycle {
  const current = latestHealthJobs(jobs);
  if (current.some((job) => isFailed(job) || reviewRejected(job))) return "tripped";
  if (current.some(isWarn)) return "warn";
  if (current.some(isRunning)) return "running";
  return current.length > 0 && current.every(isDone) ? "done" : "idle";
}

export const ACTIVE_TONES = new Set<CockpitTone>(["run", "verify"]);

export function nodeTone(job: JobView): CockpitTone {
  if (isFailed(job) || reviewRejected(job)) return "fail";
  if (isWarn(job)) return "warn";
  if (isDone(job)) return "pass";
  if (job.orbState === "verifying" || job.stage === "verify") return "verify";
  return isRunning(job) ? "run" : "queued";
}

export function nodeOrbState(job: JobView): OrbState {
  if (job.orbState) return job.orbState;
  if (isFailed(job) || reviewRejected(job)) return "failed";
  if (isIdleStalled(job)) return "stalled";
  if (isLoopWarning(job)) return "slow_warn";
  if (isDone(job)) return "completed";
  if (job.stage === "verify" || job.status.includes("verif")) return "verifying";
  return isRunning(job) ? "executing" : "queued";
}

export const providerFor = (source: { modelProvider: string; model: string }): OrbModel | "" =>
  normalizeProvider(`${source.modelProvider} ${source.model}`);

export const brainPillFor = (lifecycle: CockpitLifecycle): string => t(`cockpit.brainPill.${lifecycle}`);

export function nodePill(job: JobView): string {
  if (job.loopHealth === "tripped") return t("cockpit.nodePill.tripped");
  if (isFailed(job)) return t("cockpit.nodePill.failed");
  if (reviewRejected(job)) return t("cockpit.nodePill.reviewRejected");
  if (isIdleStalled(job)) return t("cockpit.nodePill.stalled");
  if (isLoopWarning(job)) return t("cockpit.nodePill.loopWarn");
  if (isDone(job)) return t("cockpit.nodePill.passed");
  if (job.orbState === "verifying" || job.stage === "verify") return t("cockpit.nodePill.verifying");
  return isRunning(job) ? t("cockpit.nodePill.running") : t("cockpit.nodePill.queued");
}

export function nodeActivity(job: JobView): string {
  if (job.activity) return job.activity;
  if (job.loopHealth === "tripped") return t("cockpit.nodeActivity.tripped");
  if (isIdleStalled(job)) return t("cockpit.nodeActivity.stalled", { idle: formatCompact(job.idleSec) });
  if (isLoopWarning(job)) return t("cockpit.nodeActivity.loopWarn");
  if (reviewRejected(job)) return t("cockpit.nodeActivity.reviewRejected", { detail: reviewDetailText(job) });
  if (isDone(job)) return t("cockpit.nodeActivity.done");
  return isRunning(job) ? t("cockpit.nodeActivity.running") : t("cockpit.nodeActivity.waiting");
}

export function readFailureDiagnostics(entry: Json, source?: JobView): CockpitFailureDiagnostics {
  const code = normalizeFailureCode(pick(entry, "failure_code")) ?? source?.failure_code ?? null;
  if (code === null) {
    return { failure_code: null, failure_duration_sec: null, failure_touched_files: false, failure_detail: null };
  }
  const touchedRaw = pick(entry, "failure_touched_files");
  return {
    failure_code: code,
    failure_duration_sec: getNum(entry, "failure_duration_sec") ?? source?.failure_duration_sec ?? null,
    failure_touched_files: touchedRaw === undefined ? (source?.failure_touched_files ?? false) : bool(touchedRaw),
    failure_detail: text(entry, "failure_detail") || source?.failure_detail || null,
  };
}

export const neutralAttention = (): CockpitAttention => ({
  active: false, code: "", sourceJobId: "", resolved: false, resolvedBy: "", resolvedByJobId: "", resolvedAt: null,
});

export function readAttention(value: unknown): CockpitAttention {
  const a = rec(value);
  return {
    active: bool(pick(a, "active", "open", "unresolved")),
    code: text(a, "code", "reason", "kind"),
    sourceJobId: text(a, "source_job_id", "job_id"),
    resolved: bool(pick(a, "resolved")),
    resolvedBy: text(a, "resolved_by"),
    resolvedByJobId: text(a, "resolved_by_job_id"),
    resolvedAt: getNum(a, "resolved_at"),
  };
}

export function attentionFromJob(job: JobView | undefined): CockpitAttention {
  if (!job || !isFailed(job)) return neutralAttention();
  return { ...neutralAttention(), active: !isDone(job), code: job.loopHealth === "tripped" ? "loop" : "failed", sourceJobId: job.id };
}
