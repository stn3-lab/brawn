// Job-level derivations: lifecycle, warnings, pulse and failure diagnostics.
import { roundHalfEven } from "../../shared/utils";
import {
  asInt,
  asNumber,
  asString,
  attentionResolvedForJob,
  isDict,
  reviewStatusFor,
  statusText,
} from "./shared";
import type {
  CockpitAttention,
  CockpitDiffScope,
  CockpitFailureCode,
  CockpitFailureDiagnostics,
  CockpitHotspot,
  CockpitPriorityState,
  CockpitPulse,
  Dict,
} from "./types";
export function diffScopeFor(job: Dict): CockpitDiffScope {
  const verification = isDict(job.verification) ? job.verification : {};
  const scope = isDict(job.diff_scope)
    ? job.diff_scope
    : isDict(verification.diff_scope)
      ? verification.diff_scope
      : {};
  return {
    files_changed: asInt(scope.files_changed),
    insertions: asInt(scope.insertions),
    deletions: asInt(scope.deletions),
    outside_allowed_paths: (Array.isArray(scope.outside_allowed_paths)
      ? scope.outside_allowed_paths
      : []
    )
      .map(String)
      .filter(Boolean),
  };
}

export function jobWarning(
  job: Dict,
  suppressed: boolean = false,
): { severity: "critical" | "warning"; message: string } | null {
  if (suppressed) {
    // A retried/downstream-fixed/dismissed chain is history, not a live alert.
    // This check must precede loop-health so a resolved `loop_guard` trip no
    // longer pins the lifecycle/hotspot to "tripped".
    return null;
  }
  const loopHealth = statusText(job.loop_health);
  if (loopHealth === "tripped" || job.timeout_reason === "loop_guard") {
    return {
      severity: "critical",
      message: asString(job.loop_warning_reason) || "循环保护已触发，任务已停止。",
    };
  }
  const idleState = statusText(job.idle_state);
  const status = statusText(job.status);
  const reviewStatus = reviewStatusFor(job);
  if (loopHealth === "warning") {
    return {
      severity: "warning",
      message: asString(job.loop_warning_reason) || "检测到重复动作或错误增多，建议关注。",
    };
  }
  if (idleState === "stalled") {
    return { severity: "warning", message: "任务长时间无新输出，可能已卡住。" };
  }
  if (idleState === "warn") {
    return { severity: "warning", message: "任务输出变慢，建议留意。" };
  }
  if (["failed", "timed_out", "timeout", "interrupted"].includes(status)) {
    return { severity: "warning", message: "任务未正常完成，需要检查日志。" };
  }
  if (reviewStatus === "changes_requested" || reviewStatus === "rejected") {
    return { severity: "warning", message: "评审要求修改，需要处理反馈。" };
  }
  return null;
}

/**
 * Session lifecycle, ignoring failures that were already resolved by a retry,
 * a downstream fix job, or an explicit dismissal.
 */
export function lifecycleFor(
  jobsOrState: Dict[] | Dict,
  attention?: ReadonlyMap<string, CockpitAttention> | Record<string, CockpitAttention> | null,
  activeCount?: number,
): CockpitPriorityState {
  let jobs: Dict[];
  let attentionMap: ReadonlyMap<string, CockpitAttention> | null = null;
  if (attention instanceof Map) {
    attentionMap = attention;
  } else if (attention && typeof attention === "object") {
    attentionMap = new Map(
      Object.entries(attention as Record<string, CockpitAttention>),
    );
  }
  if (Array.isArray(jobsOrState)) {
    jobs = jobsOrState;
  } else {
    const state = jobsOrState;
    jobs = Array.isArray(state.dashboard?.jobs)
      ? state.dashboard.jobs
      : Array.isArray(state.jobs)
        ? state.jobs
        : [];
    if (attentionMap === null && Array.isArray(state.topology?.nodes)) {
      const derived = new Map<string, CockpitAttention>();
      for (const node of state.topology.nodes) {
        const id = asString(node?.id);
        if (id && isDict(node.attention)) {
          derived.set(id, node.attention as CockpitAttention);
        }
      }
      attentionMap = derived;
    }
  }
  const running =
    activeCount ??
    jobs.filter((job) => statusText(job.status) === "running").length;
  if (
    jobs.some(
      (job) =>
        (statusText(job.loop_health) === "tripped" ||
          job.timeout_reason === "loop_guard") &&
        !attentionResolvedForJob(job, attentionMap),
    )
  ) {
    return "tripped";
  }
  if (
    jobs.some(
      (job) =>
        jobWarning(job, attentionResolvedForJob(job, attentionMap)) !== null,
    )
  ) {
    return "warn";
  }
  if (running > 0) {
    return "running";
  }
  if (jobs.some((job) => statusText(job.status) === "completed")) {
    return "done";
  }
  return "idle";
}

export function priorityFor(
  jobs: Dict[],
  activeCount: number,
  attention?: ReadonlyMap<string, CockpitAttention> | null,
): CockpitPriorityState {
  return lifecycleFor(jobs, attention, activeCount);
}

export function hotspotFor(
  jobs: Dict[],
  attention?: ReadonlyMap<string, CockpitAttention> | null,
): CockpitHotspot | null {
  let best: { job: Dict; severity: "critical" | "warning"; message: string; score: number } | null =
    null;
  for (const job of jobs) {
    const warning = jobWarning(job, attentionResolvedForJob(job, attention));
    if (warning === null) {
      continue;
    }
    const score = warning.severity === "critical" ? 2 : 1;
    if (best === null || score > best.score) {
      best = { job, ...warning, score };
    }
  }
  if (best === null) {
    return null;
  }
  return {
    job_id: asString(best.job.job_id),
    title: asString(best.job.task_title) || asString(best.job.job_id),
    severity: best.severity,
    message: best.message,
  };
}

export function pulseFor(
  jobs: Dict[],
  priority: CockpitPriorityState,
  attention?: ReadonlyMap<string, CockpitAttention> | null,
): CockpitPulse {
  const activeCount = jobs.filter((job) => statusText(job.status) === "running").length;
  const completedCount = jobs.filter((job) => statusText(job.status) === "completed").length;
  const hotspot = hotspotFor(jobs, attention);
  let label: string;
  if (priority === "tripped") {
    label = hotspot ? `已熔断 · ${hotspot.title}` : "异常熔断";
  } else if (priority === "warn") {
    label = hotspot ? `需关注 · ${hotspot.title}` : "有任务需要关注";
  } else if (priority === "running") {
    label = `${activeCount} 并行中`;
  } else if (priority === "done") {
    label = `本轮 ${completedCount} 项已完成`;
  } else {
    label = "Brawn 就绪";
  }
  return {
    tone: priority,
    label,
    active_count: activeCount,
    completed_count: completedCount,
    total_count: jobs.length,
    hotspot,
  };
}

export function changedFileStats(job: Dict): Array<{ path: string; additions: number; deletions: number }> {
  return Array.isArray(job.changed_file_stats)
    ? job.changed_file_stats
        .map((stat) => {
          const item = isDict(stat) ? stat : {};
          return {
            path: asString(item.path),
            additions: asInt(item.additions),
            deletions: asInt(item.deletions),
          };
        })
        .filter((stat) => stat.path)
    : [];
}

/**
 * Normalize a verification review payload. `cross_reviewed` must always be a
 * real boolean: only different implementer/reviewer engines count as a cross
 * review, so same-engine self-review is never labelled as one by the UI.
 */
export function reviewInfo(job: Dict): Dict | null {
  const verification = isDict(job.verification) ? job.verification : {};
  if (!isDict(verification.review)) {
    return null;
  }
  const review = { ...verification.review };
  review.cross_reviewed = review.cross_reviewed === true;
  return review;
}

export function nullableTimestamp(value: unknown): number | null {
  const number = asNumber(value, Number.NaN);
  return Number.isFinite(number) ? number : null;
}

const FAILURE_CODES = new Set<CockpitFailureCode>([
  "timed_out",
  "idle_timeout",
  "loop_guard",
  "failed",
  "cancelled",
]);
const FAILURE_DETAIL_MAX = 240;

/** Keep only the first meaningful, non-stack line of an error string. */
export function conciseFailureDetail(value: unknown): string | null {
  const raw = asString(value);
  if (!raw.trim()) {
    return null;
  }
  for (const line of raw.replace(/\r/g, "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(at\s|traceback\b|file\s+"|caused by:)/i.test(trimmed)) continue;
    const flattened = trimmed.replace(/\s+/g, " ");
    return flattened.length > FAILURE_DETAIL_MAX
      ? `${flattened.slice(0, FAILURE_DETAIL_MAX - 1)}…`
      : flattened;
  }
  return null;
}

export function normalizeFailureCode(value: unknown): CockpitFailureCode {
  const text = statusText(value);
  return FAILURE_CODES.has(text as CockpitFailureCode)
    ? (text as CockpitFailureCode)
    : null;
}

export function derivedFailureCode(job: Dict): CockpitFailureCode {
  const status = statusText(job.status);
  const timeoutReason = statusText(job.timeout_reason);
  const loopHealth = statusText(job.loop_health);
  if (
    status === "loop_guard" ||
    loopHealth === "tripped" ||
    timeoutReason === "loop_guard"
  ) {
    return "loop_guard";
  }
  if (status === "idle_timeout" || timeoutReason === "idle_timeout") {
    return "idle_timeout";
  }
  if (status === "timed_out" || status === "timeout") {
    return timeoutReason === "idle" ? "idle_timeout" : "timed_out";
  }
  if (status === "cancelled" || status === "canceled") {
    return "cancelled";
  }
  if (["failed", "interrupted", "error"].includes(status)) {
    return "failed";
  }
  return null;
}

/**
 * Structured terminal-failure metadata for a cockpit node / task item.
 *
 * The frontend uses `failure_code` + `failure_duration_sec` +
 * `failure_touched_files` to render a bilingual human sentence, and
 * `failure_detail` only for a short expandable reason (never a raw stack dump).
 */
export function failureDiagnosticsFor(job: Dict): CockpitFailureDiagnostics {
  const code = derivedFailureCode(job) ?? normalizeFailureCode(job.failure_code);
  if (code === null) {
    return {
      failure_code: null,
      failure_duration_sec: null,
      failure_touched_files: false,
      failure_detail: null,
    };
  }
  const durationRaw = asNumber(job.failure_duration_sec, Number.NaN);
  const elapsedRaw = asNumber(job.elapsed_sec, Number.NaN);
  const duration = Number.isFinite(durationRaw)
    ? Math.max(0, durationRaw)
    : Number.isFinite(elapsedRaw)
      ? Math.max(0, elapsedRaw)
      : null;
  const verification = isDict(job.verification) ? job.verification : {};
  const diffScope = isDict(job.diff_scope)
    ? job.diff_scope
    : isDict(verification.diff_scope)
      ? verification.diff_scope
      : {};
  const touched =
    typeof job.failure_touched_files === "boolean"
      ? job.failure_touched_files
      : asInt(job.changed_files_count) > 0 ||
        asInt(job.files_changed) > 0 ||
        asInt(diffScope.files_changed) > 0 ||
        (Array.isArray(job.changed_files) && job.changed_files.length > 0) ||
        (Array.isArray(diffScope.changed_files) && diffScope.changed_files.length > 0);
  const detail =
    conciseFailureDetail(job.failure_detail) ??
    conciseFailureDetail(job.failure_reason) ??
    conciseFailureDetail(job.loop_warning_reason) ??
    conciseFailureDetail(job.stderr_tail) ??
    conciseFailureDetail(job.error) ??
    null;
  return {
    failure_code: code,
    failure_duration_sec: duration === null ? null : roundHalfEven(duration, 1),
    failure_touched_files: touched,
    failure_detail: detail,
  };
}

