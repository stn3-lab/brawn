/** @jsxImportSource preact */
/**
 * Compact Red-Light Action Banner shown when the current conversation has one
 * or more active unresolved attention nodes (`node.id !== "brain" && node.attention.active`).
 *
 * Explains WHY the session has a red light (up to 2 task titles + overflow and
 * a guaranteed non-blank 1-line human-readable reason) and surfaces clear
 * actions matching the failure kind:
 *   - `auth_required` (executor known): Primary = Sign in to <Agent>, Secondary = Retry task + Dismiss
 *   - `network_error`: Primary = Retry now, Secondary = Locate + Dismiss
 *   - otherwise: Primary = Ask Brain to Handle, Secondary = Locate Error + Dismiss
 */

import type { VNode } from "preact";
import type { CockpitNode } from "../../cockpit/cockpitContract";
import {
  attentionFailureKind,
  attentionReasonText,
  buildBrainAttentionPrompt,
  effectiveFailureCode,
  executorDisplayName,
  formatAttentionTaskList,
  resolveAttentionExecutor,
} from "../../cockpit/failureDiagnostics";
import { t } from "../../i18n";

export interface AttentionBannerProps {
  nodes: readonly CockpitNode[];
  askBrainBusy?: boolean;
  dismissBusy?: boolean;
  /** Busy while an executor login window is being opened. */
  loginBusy?: boolean;
  /** Busy while the primary task is being retried. */
  retryBusy?: boolean;
  hostCanMessage?: boolean;
  canDismiss?: boolean;
  canRetry?: boolean;
  onAskBrain?: (nodes: readonly CockpitNode[], prompt: string) => void;
  /** Launch the one-click login flow for `executor`. */
  onSignIn?: (executor: string, node: CockpitNode) => void;
  /** Retry the primary node's task. */
  onRetry?: (node: CockpitNode) => void;
  onLocateError?: (nodeId: string) => void;
  onDismiss?: (nodes: readonly CockpitNode[]) => void;
}

export function AttentionBanner({
  nodes,
  askBrainBusy = false,
  dismissBusy = false,
  loginBusy = false,
  retryBusy = false,
  hostCanMessage = true,
  canDismiss = true,
  canRetry = true,
  onAskBrain,
  onSignIn,
  onRetry,
  onLocateError,
  onDismiss,
}: AttentionBannerProps): VNode | null {
  if (nodes.length === 0) return null;

  const primary = nodes[0] as CockpitNode;
  const { visibleTitles, overflowCount, summaryText } = formatAttentionTaskList(
    nodes,
    2,
  );
  const reason = attentionReasonText(primary);
  const badgeText =
    nodes.length === 1
      ? t("attention.banner.title")
      : t("attention.banner.titleCount", { n: nodes.length });
  const dismissTitle =
    nodes.length > 1
      ? t("attention.banner.dismissAllTitle", { n: nodes.length })
      : t("attention.banner.dismissTitle");
  // CTA selection keys off the structured effective `failure_code` only, so
  // free-form error text can never hijack the existing Ask Brain flow.
  const effectiveCode = effectiveFailureCode(primary);
  const failureKind = attentionFailureKind(primary);
  const authExecutor =
    failureKind === "auth_required" ? resolveAttentionExecutor(primary) : "";
  const showSignIn =
    effectiveCode === "auth_required" &&
    Boolean(authExecutor) &&
    Boolean(onSignIn);
  const showRetry =
    failureKind === "auth_required" || failureKind === "network_error";
  const retryDisabled = retryBusy || dismissBusy || loginBusy || askBrainBusy;
  const isBusy = askBrainBusy || dismissBusy || loginBusy || retryBusy;
  const retryLabel = retryBusy
    ? t("attention.banner.retrying")
    : failureKind === "network_error"
      ? t("attention.banner.retryDirect")
      : t("attention.banner.retry");

  return (
    <div
      class={`gi-star-attention${isBusy ? " is-busy" : ""}`}
      data-attention-banner=""
      data-attention-count={String(nodes.length)}
      data-attention-kind={failureKind ?? undefined}
      role="region"
      aria-label={t("attention.banner.aria")}
      aria-busy={isBusy ? "true" : "false"}
    >
      <div class="gi-attention-head">
        <span class="gi-attention-dot" aria-hidden="true" />
        <span class="gi-attention-badge">{badgeText}</span>
        <span
          class="gi-attention-tasks"
          data-attention-tasks=""
          title={summaryText}
        >
          {visibleTitles.join(" · ")}
        </span>
        {overflowCount > 0 ? (
          <span
            class="gi-attention-overflow mono"
            data-attention-overflow={String(overflowCount)}
          >
            {t("attention.banner.overflow", { n: overflowCount })}
          </span>
        ) : null}
      </div>

      <div
        class="gi-attention-reason"
        data-attention-reason=""
        title={reason}
      >
        {reason}
      </div>

      <div class="gi-attention-actions">
        {showSignIn ? (
          <button
            class="gi-btn gi-attention-primary"
            type="button"
            data-attention-act="sign-in"
            data-attention-executor={authExecutor}
            disabled={isBusy}
            aria-busy={loginBusy ? "true" : "false"}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (!isBusy) onSignIn?.(authExecutor, primary);
            }}
          >
            {loginBusy
              ? t("attention.banner.signingIn")
              : t("attention.banner.signIn", { agent: executorDisplayName(authExecutor) })}
          </button>
        ) : null}

        {showRetry ? (
          <button
            class={
              showSignIn ? "gi-btn gi-attention-locate" : "gi-btn gi-attention-primary"
            }
            type="button"
            data-attention-act="retry"
            data-attention-job={primary.attention?.sourceJobId || primary.jobId || primary.id}
            disabled={retryDisabled || !canRetry}
            aria-busy={retryBusy ? "true" : "false"}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (!retryDisabled && canRetry) onRetry?.(primary);
            }}
          >
            {retryLabel}
          </button>
        ) : null}

        {showSignIn || showRetry ? null : (
          <button
            class="gi-btn gi-attention-primary"
            type="button"
            data-attention-act="ask-brain"
            data-host-messaging={hostCanMessage ? "available" : "unavailable"}
            disabled={isBusy}
            aria-busy={askBrainBusy ? "true" : "false"}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onAskBrain?.(nodes, buildBrainAttentionPrompt(nodes));
            }}
          >
            {askBrainBusy
              ? t("attention.banner.sending")
              : t("attention.banner.askBrain")}
          </button>
        )}

        {showSignIn ? null : (
          <button
            class="gi-btn gi-attention-locate"
            type="button"
            data-attention-act="locate"
            data-locate-target={primary.id}
            disabled={dismissBusy}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onLocateError?.(primary.id);
            }}
          >
            {t("attention.banner.locate")}
          </button>
        )}

        <button
          class="gi-btn quiet gi-attention-dismiss"
          type="button"
          data-attention-act="dismiss"
          title={dismissTitle}
          disabled={isBusy || !canDismiss}
          aria-busy={dismissBusy ? "true" : "false"}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onDismiss?.(nodes);
          }}
        >
          {dismissBusy
            ? t("attention.banner.dismissing")
            : t("attention.banner.dismiss")}
        </button>
      </div>
    </div>
  );
}
