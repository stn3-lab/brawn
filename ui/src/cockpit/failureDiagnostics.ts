/**
 * Bilingual, human-readable terminal-failure diagnostics.
 *
 * The backend emits structured `failure_code` / `failure_duration_sec` /
 * `failure_touched_files` / `failure_detail`; the UI turns those into one
 * sentence instead of leaking raw CLI errors. The detail (already sanitized
 * and length-limited by the backend) is shown as a secondary line only.
 */

import { escapeHtml } from "../format";
import { getLanguage, t } from "../i18n";
import type {
  CockpitAttention,
  CockpitFailureCode,
  CockpitFailureDiagnostics,
  CockpitNode,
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
  auth_required: "failure.authRequired",
  network_error: "failure.networkError",
  failed: "failure.failed",
  cancelled: "failure.cancelled",
};

const FAILURE_HINT_KEYS: Partial<Record<Exclude<CockpitFailureCode, null>, { popover: string; graph: string }>> = {
  auth_required: { popover: "failure.authHint", graph: "failure.authGraphHint" },
  network_error: { popover: "failure.networkHint", graph: "failure.networkGraphHint" },
};

/** Variant-aware hint line for a failure banner (auth/network have dedicated copy). */
export function failureHintText(
  node: CockpitFailureDiagnostics,
  variant: "popover" | "graph" = "popover",
): string {
  const code = node.failure_code;
  const dedicated = code ? FAILURE_HINT_KEYS[code] : undefined;
  if (dedicated) return t(variant === "graph" ? dedicated.graph : dedicated.popover);
  return t(variant === "graph" ? "failure.graphHint" : "failure.hint");
}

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
  const hint = failureHintText(node, variant);
  const detail = node.failure_detail
    ? `<div class="gi-failure-detail">${escapeHtml(node.failure_detail)}</div>`
    : "";
  return `<div class="gi-failure-banner is-${code}" data-failure-code="${code}" role="status">
    <div class="gi-failure-head"><span class="gi-failure-icon" aria-hidden="true">!</span><strong>${escapeHtml(reason)}</strong></div>
    <div class="gi-failure-hint">${escapeHtml(hint)}</div>
    ${detail}
  </div>`;
}

/** Effective failure code for a node: own code first, then its latest attempt. */
export function effectiveFailureCode(
  node: Pick<CockpitNode, "failure_code" | "attempts">,
): CockpitFailureCode {
  if (node.failure_code) return node.failure_code;
  const attempts = node.attempts ?? [];
  const latest = attempts.length > 0 ? attempts[attempts.length - 1] : null;
  return latest?.failure_code ?? null;
}

const AUTH_REQUIRED_RE = /\bauth_required\b|not logged in|login required|unauthori[sz]ed/;
const NETWORK_ERROR_RE = /\bnetwork_error\b|econnreset|econnrefused|etimedout|enotfound|socket hang up/;

export type AttentionFailureKind = "auth_required" | "network_error" | null;

/**
 * Actionable failure kind driving the AttentionBanner CTA set. Prefers the
 * structured `failure_code`; falls back to error text for older alerts.
 */
export function attentionFailureKind(
  node: Pick<CockpitNode, "failure_code" | "attempts">,
  errorText = "",
): AttentionFailureKind {
  const code = effectiveFailureCode(node);
  if (code === "auth_required" || code === "network_error") return code;
  const signal = `${code ?? ""} ${errorText}`.toLowerCase();
  if (AUTH_REQUIRED_RE.test(signal)) return "auth_required";
  if (NETWORK_ERROR_RE.test(signal)) return "network_error";
  return null;
}

/**
 * Resolve the executor id (`dsh`/`claude`/`codex`/`agy`) for a task node:
 * explicit node/attempt executor first, then subtitle/provider/vendor hints.
 */
export function resolveAttentionExecutor(
  node: Pick<CockpitNode, "subtitle" | "provider" | "vendor" | "attempts"> & {
    executor?: string | null;
  },
): string {
  const attempts = node.attempts ?? [];
  const latest = attempts.length > 0 ? attempts[attempts.length - 1] : null;
  const explicit = String(
    node.executor ?? (latest as { executor?: string } | null)?.executor ?? "",
  )
    .trim()
    .toLowerCase();
  const candidates = [explicit, node.provider, node.subtitle, node.vendor]
    .map((value) => String(value ?? "").trim().toLowerCase())
    .filter(Boolean);
  for (const candidate of candidates) {
    if (
      candidate === "dsh" ||
      candidate === "claude" ||
      candidate === "codex" ||
      candidate === "agy"
    ) {
      return candidate;
    }
    if (candidate.includes("claude")) return "claude";
    if (candidate.includes("codex") || candidate.includes("openai")) return "codex";
    if (candidate.includes("agy") || candidate.includes("antigravity")) return "agy";
    if (
      candidate.includes("dsh") ||
      candidate.includes("deepseek") ||
      candidate.includes("harness")
    ) {
      return "dsh";
    }
  }
  return "";
}

/** Human-facing agent label used by login CTA copy. */
export function executorDisplayName(executor: string): string {
  switch (executor) {
    case "dsh":
      return "DSH";
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "agy":
      return "Antigravity CLI";
    default:
      return executor;
  }
}

function attentionRecency(node: CockpitNode): number {
  return (
    node.endedAt ??
    node.finishedAt ??
    node.startedAt ??
    node.createdAt ??
    0
  );
}

/**
 * Active unresolved attention nodes in the current session, newest first.
 * Excludes the synthetic `"brain"` trunk node.
 */
export function activeAttentionNodes(
  nodes: readonly CockpitNode[],
): CockpitNode[] {
  return nodes
    .filter((node) => node.id !== "brain" && node.attention?.active === true)
    .sort((left, right) => {
      const delta = attentionRecency(right) - attentionRecency(left);
      if (delta !== 0) return delta;
      return left.id.localeCompare(right.id);
    });
}

const INTERRUPTED_RE =
  /\b(interrupted|worker_exited|worker\s+exited|process_exited|aborted|killed|orphaned|sigterm|sigkill|disconnected)\b/i;
const IDLE_TIMEOUT_RE = /\b(idle_timeout|idle\s+timeout|stalled)\b/i;
const TIMED_OUT_RE = /\b(timed_out|timed\s+out|timeout)\b/i;
const LOOP_GUARD_RE = /\b(loop_guard|loop\s+guard|tripped)\b/i;
const CANCELLED_RE = /\b(cancelled|canceled)\b/i;
const GENERIC_ERROR_TOKEN_RE = /^(failed|error|unknown|null|undefined|none)$/i;

function compactOneLine(raw: string, maxChars = 110): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  const chars = Array.from(collapsed);
  if (chars.length <= maxChars) return collapsed;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

/**
 * Guaranteed non-blank 1-line human-readable failure/interruption reason for
 * an active attention node. Reuses `failureReasonText` first, then falls back
 * cleanly for `interrupted` / `worker_exited` / review-rejected / missing error.
 */
export function attentionReasonText(node: CockpitNode): string {
  const latestAttempt =
    node.attempts.length > 0 ? node.attempts[node.attempts.length - 1] : null;
  const effective: CockpitFailureDiagnostics = {
    failure_code: node.failure_code ?? latestAttempt?.failure_code ?? null,
    failure_duration_sec:
      node.failure_duration_sec ?? latestAttempt?.failure_duration_sec ?? null,
    failure_touched_files:
      node.failure_touched_files || latestAttempt?.failure_touched_files || false,
    failure_detail:
      node.failure_detail ?? latestAttempt?.failure_detail ?? null,
  };

  const structured = failureReasonText(effective);
  if (structured) return structured;

  const reviewStatus = node.review?.status ?? latestAttempt?.review?.status;
  if (
    node.attention?.code === "changes_requested" ||
    reviewStatus === "rejected"
  ) {
    return t("attention.reason.changesRequested");
  }

  const statusText = (node.status || latestAttempt?.status || "").trim();
  const detailText = (effective.failure_detail || "").trim();
  const activityText = (node.activity || latestAttempt?.activity || "").trim();
  const signalText = `${statusText} ${node.attention?.code ?? ""} ${detailText} ${activityText}`;

  if (INTERRUPTED_RE.test(signalText)) {
    return t("attention.reason.interrupted");
  }
  if (IDLE_TIMEOUT_RE.test(signalText)) {
    return t("failure.idleTimeout");
  }
  if (TIMED_OUT_RE.test(signalText)) {
    return t("failure.timedOut");
  }
  if (LOOP_GUARD_RE.test(signalText)) {
    return t("failure.loopGuard");
  }
  if (CANCELLED_RE.test(signalText)) {
    return t("failure.cancelled");
  }

  const oneLineDetail = compactOneLine(detailText);
  if (oneLineDetail && !GENERIC_ERROR_TOKEN_RE.test(oneLineDetail)) {
    return oneLineDetail;
  }

  if (
    node.attention?.code === "failed" ||
    /fail|error/i.test(statusText)
  ) {
    return t("attention.reason.failed");
  }

  return t("attention.reason.fallback");
}

export interface AttentionTaskListSummary {
  visibleTitles: string[];
  overflowCount: number;
  summaryText: string;
}

/** Format up to `maxVisible` (default 2) task titles plus overflow count. */
export function formatAttentionTaskList(
  nodes: readonly CockpitNode[],
  maxVisible = 2,
): AttentionTaskListSummary {
  const limit = Math.max(1, maxVisible);
  const titles = nodes.map(
    (node) => node.title.trim() || t("cockpit.taskDefault"),
  );
  const visibleTitles = titles.slice(0, limit);
  const overflowCount = Math.max(0, titles.length - visibleTitles.length);
  const sep = getLanguage() === "zh" ? "、" : ", ";
  const joined = visibleTitles.join(sep);
  const summaryText =
    overflowCount > 0
      ? `${joined} ${t("attention.banner.overflow", { n: overflowCount })}`
      : joined;
  return { visibleTitles, overflowCount, summaryText };
}

/**
 * Build a concise, structured prompt asking the main brain to inspect and
 * resolve (auto-resume/supersede/archive) execution-level red-light tasks or
 * explicitly ask the user when a product decision is needed.
 */
export function buildBrainAttentionPrompt(
  nodes: readonly CockpitNode[],
): string {
  const listed = nodes.slice(0, 4);
  const overflow = Math.max(0, nodes.length - listed.length);
  const lines: string[] = [t("attention.prompt.header")];
  for (const node of listed) {
    const title = node.title.trim() || t("cockpit.taskDefault");
    const jobId = node.attention?.sourceJobId || node.jobId || node.id;
    const reason = attentionReasonText(node);
    lines.push(`- ${title} (${jobId}): ${reason}`);
  }
  if (overflow > 0) {
    lines.push(t("attention.prompt.more", { n: overflow }));
  }
  lines.push(t("attention.prompt.footer"));
  return lines.join("\n");
}
