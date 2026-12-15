/** @jsxImportSource preact */
/**
 * Preact component for the equal-scale horizontal dual-bar scorecard (省流成绩单).
 */

import type { VNode } from "preact";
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
  total: number;
  cacheRate: number | null | undefined;
  geometry: StackedBarGeometry;
  meta: string;
}

function ScorecardRow({
  kind,
  total,
  cacheRate,
  geometry,
  meta,
}: ScorecardRowProps): VNode {
  const breakdownTitle = `${t("scorecard.tip")} · ${t("scorecard.legend.cached")}: ${formatCompactTokens(geometry.cachedTokens)} · ${t("scorecard.legend.netNew")}: ${formatCompactTokens(geometry.netTokens)}`;
  return (
    <div
      class={`gi-dual-row is-${kind}`}
      data-score-row={kind}
      title={breakdownTitle}
    >
      <div class="gi-dual-head">
        <span class="gi-dual-identity">
          <span class="gi-dual-label">
            {t(kind === "brain" ? "scorecard.brain" : "scorecard.subagents")}
          </span>
          <span class="gi-dual-value mono">{formatCompactTokens(total)}</span>
        </span>
        <span class="gi-dual-cache mono">{formatCacheHit(cacheRate)}</span>
      </div>
      <StackedBar geometry={geometry} />
      {meta ? <div class="gi-dual-meta mono">{meta}</div> : null}
    </div>
  );
}

function LegendTooltip({
  main,
  sub,
}: {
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
          {`${t("scorecard.brain")}: ${formatCompactTokens(main.netTokens)} + ${formatCompactTokens(main.cachedTokens)}`}
        </span>
        <span>
          {`${t("scorecard.subagents")}: ${formatCompactTokens(sub.netTokens)} + ${formatCompactTokens(sub.cachedTokens)}`}
        </span>
      </div>
    </div>
  );
}

export function DualBarScorecard({ comparison }: DualBarScorecardProps): VNode {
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
        total={comparison.main.totalTokens}
        cacheRate={comparison.main.cacheHitRate}
        geometry={mainGeometry}
        meta={brainMeta}
      />
      <ScorecardRow
        kind="subagents"
        total={comparison.subagents.totalTokens}
        cacheRate={comparison.subagents.cacheHitRate}
        geometry={subGeometry}
        meta={subagentMeta}
      />
      <LegendTooltip main={mainGeometry} sub={subGeometry} />
    </section>
  );
}
