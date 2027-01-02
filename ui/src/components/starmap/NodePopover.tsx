/** @jsxImportSource preact */
/**
 * Read-only floating hover popover Preact components for Star Map nodes and
 * the Brain Orb.
 */

import type { VNode } from "preact";
import type { CockpitContext, CockpitNode } from "../../cockpit/cockpitContract";
import { brainScorecardLabel } from "../../cockpit/contract/topology";
import {
  attentionReasonText,
  failureHintText,
  failureReasonText,
} from "../../cockpit/failureDiagnostics";
import {
  compactTokenText,
  formatElapsed,
  statusLabel,
  toneFor,
} from "../../cockpit/miniTopo";
import { contextBucketLabel, t } from "../../i18n";
import { modelDisplayName } from "../../orbFamily";

export interface ContextPopoverProps {
  context: CockpitContext;
  /** Active host/brain provider driving the popover header label. */
  brainProvider?: string;
  /** Whether the active host emits real brain context window telemetry. */
  supportsContextTelemetry?: boolean;
  standbyActivatable?: boolean;
}

export interface NodePopoverProps {
  base: CockpitNode;
  node: CockpitNode;
  pending: boolean;
  /** Jump directly to this errored node inside Execution Graph. */
  onLocateError?: (nodeId: string) => void;
}

function PopoverHead({ title }: { title: string }): VNode {
  return (
    <div class="gi-pop-head">
      <strong>{title}</strong>
    </div>
  );
}

function FailureBanner({ node }: { node: CockpitNode }): VNode | null {
  const code = node.failure_code;
  const reason = code
    ? failureReasonText(node)
    : node.attention?.active
      ? attentionReasonText(node)
      : "";
  if (!reason) return null;
  const bannerCode = code || node.attention?.code || "attention";
  return (
    <div
      class={`gi-failure-banner is-${bannerCode}`}
      data-failure-code={bannerCode}
      role="status"
    >
      <div class="gi-failure-head">
        <span class="gi-failure-icon" aria-hidden="true">
          !
        </span>
        <strong>{reason}</strong>
      </div>
      <div class="gi-failure-hint">{failureHintText(node)}</div>
      {node.failure_detail ? (
        <div class="gi-failure-detail">{node.failure_detail}</div>
      ) : null}
    </div>
  );
}

export function ContextPopover({
  context,
  brainProvider,
  supportsContextTelemetry = true,
  standbyActivatable = false,
}: ContextPopoverProps): VNode {
  if (!supportsContextTelemetry) {
    return (
      <>
        <PopoverHead title={brainScorecardLabel(brainProvider)} />
        <div class="gi-pop-empty">{t("context.noData")}</div>
        {standbyActivatable ? (
          <div class="gi-pop-standby-hint" data-brain-standby-hint={true}>
            {t("brain.standbyPopoverHint")}
          </div>
        ) : null}
      </>
    );
  }

  const used = context.totalUsedTokens || context.tokens;
  const pct = Math.max(0, Math.min(100, Math.round(context.usedPct)));
  const tone =
    pct >= context.criticalPct
      ? "critical"
      : pct >= context.warnPct
        ? "warn"
        : "calm";

  return (
    <>
      <PopoverHead
        title={`${brainScorecardLabel(brainProvider)} · ${t("context.used")} ${pct}%`}
      />
      <div class="gi-pop-kv-grid">
        <div class="gi-pop-kv">
          <span>{t("context.used")}</span>
          <strong class="mono">
            {`${compactTokenText(used)} / ${compactTokenText(context.windowLimit)}`}
          </strong>
        </div>
        <div class="gi-pop-kv">
          <span>{t("context.warnThreshold")}</span>
          <strong class="mono">{`${Math.round(context.warnPct)}%`}</strong>
        </div>
        <div class="gi-pop-kv">
          <span>{t("context.criticalThreshold")}</span>
          <strong class="mono">{`${Math.round(context.criticalPct)}%`}</strong>
        </div>
      </div>
      <div class="gi-pop-section-title">{t("context.buckets")}</div>
      <div class="gi-pop-buckets">
        {context.buckets.length > 0 ? (
          context.buckets.map((bucket) => (
            <div key={bucket.key} class="gi-pop-bucket">
              <span>{contextBucketLabel(bucket)}</span>
              <span class="mono">{compactTokenText(bucket.tokens)}</span>
              <span class="gi-pop-bucket-bar">
                <i style={`width:${Math.min(100, bucket.pct).toFixed(1)}%`} />
              </span>
            </div>
          ))
        ) : (
          <div class="gi-pop-empty">{t("context.noData")}</div>
        )}
      </div>
      {pct >= context.warnPct ? (
        <div class={`gi-pop-recommend is-${tone}`}>
          {pct >= context.criticalPct
            ? t("context.compactCritical")
            : t("context.compact")}
        </div>
      ) : null}
      {standbyActivatable ? (
        <div class="gi-pop-standby-hint" data-brain-standby-hint={true}>
          {t("brain.standbyPopoverHint")}
        </div>
      ) : null}
    </>
  );
}

export function NodePopover({
  base,
  node,
  pending,
  onLocateError,
}: NodePopoverProps): VNode {
  const status = statusLabel(node);
  const executor = node.subtitle || modelDisplayName(node.provider);
  const isAttentionActive = Boolean(
    base.attention?.active || node.attention?.active,
  );

  return (
    <>
      <PopoverHead title={base.title} />
      <FailureBanner node={node} />
      <div class="gi-pop-tags">
        <span class={`gi-pill is-${toneFor(node.tone)}`}>{status}</span>
        {executor ? <span class="gi-pop-executor">{executor}</span> : null}
        <span class="gi-pop-elapsed mono">{formatElapsed(node.elapsedSec)}</span>
        {base.attemptCount > 1 ? (
          <span
            class="gi-pop-attempt-count mono"
            title={t("graph.runsTitle", { n: base.attemptCount })}
          >
            {t("graph.runs", { n: base.attemptCount })}
          </span>
        ) : null}
      </div>
      {pending ? (
        <div class="gi-pop-pending">
          <span class="gi-pop-pending-dot" aria-hidden="true" />
          {t("pending.awaitingShort")}
        </div>
      ) : null}
      <div class="gi-pop-summary">
        {node.summary || node.activity || t("popover.noSummary")}
      </div>
      {isAttentionActive && onLocateError ? (
        <div class="gi-pop-actions">
          <button
            class="gi-btn gi-pop-locate-btn"
            type="button"
            data-popover-locate={base.id}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onLocateError(base.id);
            }}
          >
            {t("attention.banner.locate")}
          </button>
        </div>
      ) : null}
    </>
  );
}
