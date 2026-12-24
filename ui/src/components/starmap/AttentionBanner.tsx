/** @jsxImportSource preact */
/**
 * Compact Red-Light Action Banner shown when the current conversation has one
 * or more active unresolved attention nodes (`node.id !== "brain" && node.attention.active`).
 *
 * Explains WHY the session has a red light (up to 2 task titles + overflow and
 * a guaranteed non-blank 1-line human-readable reason) and surfaces 3 clear
 * actions matching our ownership model:
 *   1. Primary: Ask Brain to Handle (structured prompt to main conversation)
 *   2. Secondary: Locate Error (jump to & highlight the exact node in Execution Graph)
 *   3. Secondary: Dismiss (1-click archive to clear obsolete red lights)
 */

import type { VNode } from "preact";
import type { CockpitNode } from "../../cockpit/cockpitContract";
import {
  attentionReasonText,
  buildBrainAttentionPrompt,
  formatAttentionTaskList,
} from "../../cockpit/failureDiagnostics";
import { t } from "../../i18n";

export interface AttentionBannerProps {
  nodes: readonly CockpitNode[];
  askBrainBusy?: boolean;
  dismissBusy?: boolean;
  hostCanMessage?: boolean;
  canDismiss?: boolean;
  onAskBrain?: (nodes: readonly CockpitNode[], prompt: string) => void;
  onLocateError?: (nodeId: string) => void;
  onDismiss?: (nodes: readonly CockpitNode[]) => void;
}

export function AttentionBanner({
  nodes,
  askBrainBusy = false,
  dismissBusy = false,
  hostCanMessage = true,
  canDismiss = true,
  onAskBrain,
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
  const isBusy = askBrainBusy || dismissBusy;

  return (
    <div
      class={`gi-star-attention${isBusy ? " is-busy" : ""}`}
      data-attention-banner=""
      data-attention-count={String(nodes.length)}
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
