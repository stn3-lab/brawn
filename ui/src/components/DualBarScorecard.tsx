/** @jsxImportSource preact */
/**
 * Preact component for the equal-scale horizontal dual-bar scorecard (省流成绩单).
 */

import type { VNode } from "preact";
import { brainScorecardLabel } from "../cockpit/contract/topology";
import { t } from "../i18n";
import {
  comparisonScaleMax,
  formatBrainMeta,
  formatCacheHit,
  formatCompactTokens,
  formatSubagentMeta,
  stackedBarGeometry,
  type CockpitSessionComparison,
  type StackedBarGeometry,
} from "../cockpit/scorecardMath";

export interface DualBarScorecardProps {
  comparison: CockpitSessionComparison;
  /** Active host/brain provider driving the brain row label (e.g. `"agy"`, `"codex"`, `"generic"`). */
  brainProvider?: string;
}

function StackedBar({ geometry }: { geometry: StackedBarGeometry }): VNode {
  const width = geometry.visible ? geometry.totalPct : 0;
  return (
    <span class="gi-dual-track" aria-hidden="true">
      <span
        class={`gi-dual-bar${geometry.visible ? "" : " is-empty"}`}
        role="img"
        style={`width:${width.toFixed(3)}%`}
      >
        {geometry.visible ? (
          <>
            <span
              class="gi-dual-cached"
              style={`width:${geometry.cachedSharePct.toFixed(3)}%`}
            />
            <span
              class="gi-dual-net"
              style={`width:${geometry.netSharePct.toFixed(3)}%`}
            />
          </>
        ) : null}
      </span>
    </span>
  );
}

interface ScorecardRowProps {
  kind: "brain" | "subagents";
  label: string;
  total: number;
  cacheRate: number | null | undefined;
  geometry: StackedBarGeometry;
  meta: string;
}

function ScorecardRow({
  kind,
  label,
  total,
  cacheRate,
  geometry,
  meta,
}: ScorecardRowProps): VNode {
  const cacheLabel =
    geometry.cachedTokens > 0 &&
    cacheRate !== null &&
    cacheRate !== undefined &&
    Number.isFinite(cacheRate)
      ? formatCacheHit(cacheRate)
      : "";
  return (
    <div
      class={`gi-dual-row is-${kind}`}
      data-score-row={kind}
    >
      <div class="gi-dual-head">
        <span class="gi-dual-identity">
          <span class="gi-dual-label">{label}</span>
          <span class="gi-dual-value mono">{formatCompactTokens(total)}</span>
        </span>
        {cacheLabel ? <span class="gi-dual-cache mono">{cacheLabel}</span> : null}
      </div>
      <StackedBar geometry={geometry} />
      {meta ? <div class="gi-dual-meta mono">{meta}</div> : null}
    </div>
  );
}

function LegendTooltip({
  brainLabel,
  main,
  sub,
}: {
  brainLabel: string;
  main: StackedBarGeometry;
  sub: StackedBarGeometry;
}): VNode {
  return (
    <div class="gi-dual-legend-tip" role="tooltip" data-scorecard-legend={true}>
      <div class="gi-dual-legend-item">
        <i class="gi-dual-swatch is-net" aria-hidden="true" />
        <span>{t("scorecard.legend.netNewBar")}</span>
      </div>
      <div class="gi-dual-legend-item">
        <i class="gi-dual-swatch is-cached" aria-hidden="true" />
        <span>{t("scorecard.legend.cachedBar")}</span>
      </div>
      <div class="gi-dual-legend-detail mono">
        <span>
          {`${brainLabel}: ${formatCompactTokens(main.netTokens)} + ${formatCompactTokens(main.cachedTokens)}`}
        </span>
        <span>
          {`${t("scorecard.subagents")}: ${formatCompactTokens(sub.netTokens)} + ${formatCompactTokens(sub.cachedTokens)}`}
        </span>
      </div>
    </div>
  );
}

export function DualBarScorecard({
  comparison,
  brainProvider,
}: DualBarScorecardProps): VNode {
  const hasAny =
    comparison.main.hasData ||
    comparison.subagents.hasData ||
    comparison.main.totalTokens > 0 ||
    comparison.subagents.totalTokens > 0;
  if (!hasAny) {
    return (
      <section
        class="gi-dual-scorecard is-empty"
        data-page-scorecard={true}
        aria-label={t("scorecard.label")}
      >
        <span class="gi-dual-empty">{t("scorecard.empty")}</span>
      </section>
    );
  }
  const brainLabel = brainScorecardLabel(brainProvider);
  const scaleMax = comparisonScaleMax(comparison);
  const mainGeometry = stackedBarGeometry(comparison.main, scaleMax);
  const subGeometry = stackedBarGeometry(comparison.subagents, scaleMax);
  const brainMeta = formatBrainMeta(comparison.main, comparison.subagents);
  const subagentMeta = formatSubagentMeta(comparison.subagents);
  return (
    <section
      class="gi-dual-scorecard"
      data-page-scorecard={true}
      aria-label={t("scorecard.label")}
      data-scale-max={scaleMax}
    >
      <ScorecardRow
        kind="brain"
        label={brainLabel}
        total={comparison.main.totalTokens}
        cacheRate={comparison.main.cacheHitRate}
        geometry={mainGeometry}
        meta={brainMeta}
      />
      <ScorecardRow
        kind="subagents"
        label={t("scorecard.subagents")}
        total={comparison.subagents.totalTokens}
        cacheRate={comparison.subagents.cacheHitRate}
        geometry={subGeometry}
        meta={subagentMeta}
      />
      <LegendTooltip brainLabel={brainLabel} main={mainGeometry} sub={subGeometry} />
    </section>
  );
}
