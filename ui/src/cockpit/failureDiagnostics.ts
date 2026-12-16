/**
 * Bilingual, human-readable terminal-failure diagnostics.
 *
 * The backend emits structured `failure_code` / `failure_duration_sec` /
 * `failure_touched_files` / `failure_detail`; the UI turns those into one
 * sentence instead of leaking raw CLI errors. The detail (already sanitized
 * and length-limited by the backend) is shown as a secondary line only.
 */

import { escapeHtml } from "../format";
import { t } from "../i18n";
import type {
  CockpitAttention,
  CockpitFailureCode,
  CockpitFailureDiagnostics,
} from "./cockpitContract";

export function failureDurationText(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.max(0, Math.round(seconds));
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return t("failure.duration.hour", { h: hours, m: minutes });
  }
  if (total >= 60) return t("failure.duration.min", { n: Math.floor(total / 60) });
  return t("failure.duration.sec", { n: total });
}

const FAILURE_KEYS: Record<Exclude<CockpitFailureCode, null>, string> = {
  timed_out: "failure.timedOut",
  idle_timeout: "failure.idleTimeout",
  loop_guard: "failure.loopGuard",
  failed: "failure.failed",
  cancelled: "failure.cancelled",
};

/** The reason line without the recommendation, exported for tests. */
export function failureReasonText(node: CockpitFailureDiagnostics): string {
  const code = node.failure_code;
  if (!code) return "";
  const key = FAILURE_KEYS[code];
  if (!key) return "";
  const showDuration = code === "timed_out" || code === "idle_timeout";
  const duration = showDuration ? failureDurationText(node.failure_duration_sec) : "";
  const reason = t(key);
  const touched = t(
    node.failure_touched_files ? "failure.touchedFiles" : "failure.noTouchedFiles",
  );
  const detail = duration ? `${duration} · ${touched}` : touched;
  return t("failure.headline", { reason, touched: detail });
}

/** Calm summary for a failure that was resumed/superseded/dismissed. */
export function resolutionNoteMarkup(
  node: CockpitFailureDiagnostics & { attention?: CockpitAttention | null },
): string {
  const attention = node.attention;
  if (!attention?.resolved) return "";
  const kind = attention.resolvedBy;
  const label =
    kind === "resumed"
      ? t("status.resumed")
      : kind === "superseded"
        ? t("status.superseded")
        : kind === "dismissed"
          ? t("status.archived")
          : kind === "retry"
            ? t("status.retry")
            : kind === "downstream"
              ? t("status.brainFixed")
              : kind === "brain"
                ? t("status.brainResolved")
                : t("status.resolved");
  const byTask = attention.resolvedByJobId;
  const link = byTask
    ? ` <button class="gi-resolution-link" type="button" data-graph-reveal="${escapeHtml(byTask)}">${escapeHtml(t("status.resolutionTask", { id: byTask }))}</button>`
    : "";
  const detail = node.failure_detail
    ? `<div class="gi-failure-detail">${escapeHtml(node.failure_detail)}</div>`
    : "";
  return `<div class="gi-resolution-note" data-resolution-kind="${escapeHtml(kind || "resolved")}" role="status">
    <span class="gi-resolution-pill">${escapeHtml(label)}</span>${link}
    ${detail}
  </div>`;
}

export function failureBannerMarkup(
  node: CockpitFailureDiagnostics,
  variant: "popover" | "graph" = "popover",
): string {
  const code = node.failure_code;
  if (!code) return "";
  const reason = failureReasonText(node);
  if (!reason) return "";
  const hint = t(variant === "graph" ? "failure.graphHint" : "failure.hint");
  const detail = node.failure_detail
    ? `<div class="gi-failure-detail">${escapeHtml(node.failure_detail)}</div>`
    : "";
  return `<div class="gi-failure-banner is-${code}" data-failure-code="${code}" role="status">
    <div class="gi-failure-head"><span class="gi-failure-icon" aria-hidden="true">!</span><strong>${escapeHtml(reason)}</strong></div>
    <div class="gi-failure-hint">${escapeHtml(hint)}</div>
    ${detail}
  </div>`;
}
