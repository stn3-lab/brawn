/**
 * UI-derived task lifecycle, review, attention, threshold and failure rules.
 */

import { BENIGN_SUCCESS_STDERR } from "../../../../shared/benign_stderr";
import { executorBadge, normalizeExecutor } from "../../executorRegistry";
import { t } from "../../i18n";
import type { OrbModel } from "../../orbFamily";
import { normalizeProvider, vendorFrom } from "../../orbs";
import type { OrbState, OrbVendor } from "../../orbs";
import type {
  CockpitAttention, CockpitFailureCode, CockpitFailureDiagnostics,
  CockpitLifecycle, CockpitReview, CockpitReviewStatus, CockpitTone,
} from "./types";

export type Dict = Record<string, unknown>;

export const obj = (v: unknown): Dict => (v && typeof v === "object" && !Array.isArray(v) ? (v as Dict) : {});
export const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
export const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const nn = (v: unknown): number => Math.max(0, num(v) ?? 0);
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));
export const toPct = (v: unknown): number | null => { const n = num(v); return n === null ? null : n > 0 && n <= 1 ? n * 100 : n; };

/** Shallow snake_case -> camelCase projection for lockstep wire objects. */
export function camelObj<T>(value: unknown): Partial<T> {
  const out: Dict = {};
  for (const [k, v] of Object.entries(obj(value))) {
    if (v !== undefined) out[k.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase())] = v;
  }
  return out as Partial<T>;
}

/** Epoch-seconds timestamp: numbers pass through, ISO strings parse to seconds. */
export function toStamp(v: unknown): number | null {
  const n = num(v);
  if (n !== null) return n;
  const parsed = typeof v === "string" && v.trim() ? Date.parse(v) : Number.NaN;
  return Number.isFinite(parsed) ? parsed / 1000 : null;
}

export interface TaskSignals {
  status: string; stage: string; orbState: OrbState | null; loopHealth: string;
  idleSec: number; idleState: string; outsidePaths: readonly string[]; review: CockpitReview | null;
}

export const CONTEXT_WARN_MIN = 30;
export const CONTEXT_WARN_MAX = 90;
export const CONTEXT_CRITICAL_MIN = 40;
export const CONTEXT_CRITICAL_MAX = 98;
export const CONTEXT_THRESHOLD_GAP = 5;

/** Mirrors backend invariant: `critical >= warn + 5` within [40, 98]. */
export function clampContextThresholds(warnValue: number, criticalValue: number): { warn: number; critical: number } {
  const warn = clamp(Math.trunc(Number.isFinite(warnValue) ? warnValue : 60), CONTEXT_WARN_MIN, CONTEXT_WARN_MAX);
  const minCritical = Math.min(CONTEXT_CRITICAL_MAX, Math.max(CONTEXT_CRITICAL_MIN, warn + CONTEXT_THRESHOLD_GAP));
  const critical = clamp(Math.trunc(Number.isFinite(criticalValue) ? criticalValue : CONTEXT_CRITICAL_MAX), minCritical, CONTEXT_CRITICAL_MAX);
  return { warn, critical };
}

/** Fold known self-healed CLI stderr noise from successful jobs. */
export const filterBenignLogLines = (lines: readonly string[], succeeded: boolean): string[] =>
  succeeded ? lines.filter((line) => !BENIGN_SUCCESS_STDERR.some((pattern) => pattern.test(line))) : [...lines];

export const providerFor = (source: { modelProvider: string; model: string }): OrbModel | "" =>
  normalizeProvider(`${source.modelProvider} ${source.model}`);

export const isRunning = (s: TaskSignals): boolean =>
  /running|active|executing|working|in_progress|in-progress|started|queued|pending|dispatching/.test(s.status) ||
  s.orbState === "executing" || s.orbState === "thinking" || s.orbState === "verifying";

export const isDone = (s: TaskSignals): boolean =>
  /(^|_)(done|completed|complete|success|succeeded|passed|finished)($|_)/.test(s.status) || s.orbState === "completed";

export const isFailed = (s: TaskSignals): boolean =>
  s.loopHealth === "tripped" || /fail|error|cancel|timeout|blocked|tripped/.test(s.status) || s.orbState === "failed";

/** Only a still-running job with positive idle duration and explicit stall state is stalled. */
export const isIdleStalled = (s: TaskSignals): boolean =>
  isRunning(s) && s.idleSec > 0 &&
  (s.idleState === "warn" || s.idleState === "stalled" || s.idleState === "slow" || s.orbState === "stalled" || s.orbState === "slow_warn");

export const isLoopWarning = (s: TaskSignals): boolean => s.loopHealth === "warning";
export const isWarn = (s: TaskSignals): boolean => isIdleStalled(s) || isLoopWarning(s);
export const reviewRejected = (s: TaskSignals): boolean => s.review?.status === "rejected";

export function lifecycleFor(items: readonly TaskSignals[]): CockpitLifecycle {
  if (items.some((item) => isFailed(item) || reviewRejected(item))) return "tripped";
  if (items.some(isWarn)) return "warn";
  if (items.some(isRunning)) return "running";
  return items.length > 0 && items.every(isDone) ? "done" : "idle";
}

export function nodeTone(s: TaskSignals): CockpitTone {
  if (isFailed(s) || reviewRejected(s)) return "fail";
  if (isWarn(s)) return "warn";
  if (isDone(s)) return "pass";
  if (s.orbState === "verifying" || s.stage === "verify") return "verify";
  return isRunning(s) ? "run" : "queued";
}

export function nodeOrbState(s: TaskSignals): OrbState {
  if (s.orbState) return s.orbState;
  if (isFailed(s) || reviewRejected(s)) return "failed";
  if (isIdleStalled(s)) return "stalled";
  if (isLoopWarning(s)) return "slow_warn";
  if (isDone(s)) return "completed";
  if (s.stage === "verify" || s.status.includes("verif")) return "verifying";
  return isRunning(s) ? "executing" : "queued";
}

export const brainPillFor = (lifecycle: CockpitLifecycle): string => t(`cockpit.brainPill.${lifecycle}`);

export function nodePill(s: TaskSignals): string {
  if (s.loopHealth === "tripped") return t("cockpit.nodePill.tripped");
  if (isFailed(s)) return t("cockpit.nodePill.failed");
  if (reviewRejected(s)) return t("cockpit.nodePill.reviewRejected");
  if (isIdleStalled(s)) return t("cockpit.nodePill.stalled");
  if (isLoopWarning(s)) return t("cockpit.nodePill.loopWarn");
  if (isDone(s)) return t("cockpit.nodePill.passed");
  if (s.orbState === "verifying" || s.stage === "verify") return t("cockpit.nodePill.verifying");
  return isRunning(s) ? t("cockpit.nodePill.running") : t("cockpit.nodePill.queued");
}

function formatCompact(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return total >= 3600 ? `${Math.floor(total / 3600)}h${Math.floor((total % 3600) / 60)}m`
    : total >= 60 ? `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s` : `${total}s`;
}

export function nodeActivity(s: TaskSignals, explicit: string): string {
  if (explicit) return explicit;
  if (s.loopHealth === "tripped") return t("cockpit.nodeActivity.tripped");
  if (isIdleStalled(s)) return t("cockpit.nodeActivity.stalled", { idle: formatCompact(s.idleSec) });
  if (isLoopWarning(s)) return t("cockpit.nodeActivity.loopWarn");
  if (reviewRejected(s)) {
    const summary = s.review?.summary?.trim().replace(/[。.!！?？]+$/u, "") ?? "";
    const detail = summary || (s.outsidePaths.length > 0 ? t("cockpit.scopeOutside", { paths: s.outsidePaths.slice(0, 3).join(", ") }) : t("cockpit.reviewRejected"));
    return t("cockpit.nodeActivity.reviewRejected", { detail });
  }
  return isDone(s) ? t("cockpit.nodeActivity.done") : isRunning(s) ? t("cockpit.nodeActivity.running") : t("cockpit.nodeActivity.waiting");
}

export function parseReview(raw: unknown, vendor: OrbVendor): CockpitReview | null {
  const r = obj(raw);
  if (Object.keys(r).length === 0) return null;
  const s = str(r.status).toLowerCase();
  const status: CockpitReviewStatus =
    s === "approved" ? "approved" : s === "changes_requested" || s === "rejected" ? "rejected" : s === "pending" ? "pending" : "none";
  // Trust backend flag exclusively; never guess cross-engine status from names.
  const crossReviewed = r.cross_reviewed === true || r.crossReviewed === true;
  const reviewerRaw = str(r.reviewer_executor ?? r.reviewer);
  if (status === "none" && !crossReviewed && !reviewerRaw) return null;
  return {
    status, summary: str(r.summary), implementer: executorBadge(vendor),
    reviewer: reviewerRaw ? executorBadge(vendorFrom(reviewerRaw)) : t("cockpit.reviewer"),
    crossReviewed,
  };
}

/** Pick reviewer harness for the topology sink, preferring an engine distinct from implementers. */
export function reviewerEngineFor(executors: readonly string[], reviewers: readonly (string | undefined)[]): OrbVendor {
  const explicit = reviewers.find(Boolean);
  if (explicit) return normalizeExecutor(explicit);
  const implementers = new Set(executors.map((e) => normalizeExecutor(e)));
  if (implementers.has("dsh")) return implementers.has("codex") ? "claude" : "codex";
  return implementers.has("claude") ? "codex" : "dsh";
}

const FAILURE_CODES = new Set<Exclude<CockpitFailureCode, null>>([
  "timed_out", "idle_timeout", "loop_guard", "auth_required", "network_error", "failed", "cancelled",
]);

export function readFailureDiagnostics(entry: Dict, fallback?: CockpitFailureDiagnostics): CockpitFailureDiagnostics {
  const rawCode = str(entry.failure_code).toLowerCase();
  const code: CockpitFailureCode = FAILURE_CODES.has(rawCode as Exclude<CockpitFailureCode, null>) ? (rawCode as CockpitFailureCode) : (fallback?.failure_code ?? null);
  if (code === null) return { failure_code: null, failure_duration_sec: null, failure_touched_files: false, failure_detail: null };
  return {
    failure_code: code,
    failure_duration_sec: num(entry.failure_duration_sec ?? entry.elapsed_sec) ?? fallback?.failure_duration_sec ?? null,
    failure_touched_files: typeof entry.failure_touched_files === "boolean" ? entry.failure_touched_files : (fallback?.failure_touched_files ?? false),
    failure_detail: str(entry.failure_detail ?? entry.failure_reason ?? entry.loop_warning_reason) || fallback?.failure_detail || null,
  };
}

export const neutralAttention = (): CockpitAttention => ({
  active: false, code: "", sourceJobId: "", resolved: false, resolvedBy: "", resolvedByJobId: "", resolvedAt: null,
});

export function readAttention(value: unknown): CockpitAttention {
  const a = camelObj<CockpitAttention>(value);
  return {
    ...neutralAttention(),
    active: a.active === true, code: str(a.code), sourceJobId: str(a.sourceJobId),
    resolved: a.resolved === true, resolvedBy: str(a.resolvedBy), resolvedByJobId: str(a.resolvedByJobId),
    resolvedAt: num(a.resolvedAt),
  };
}
