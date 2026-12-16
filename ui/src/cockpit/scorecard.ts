/**
 * Equal-scale horizontal dual-bar scorecard (省流成绩单).
 *
 * Both rows share `scaleMax = max(main.total, subagents.total, 1)` so a short
 * bar always means fewer real tokens — not a different axis. Each bar stacks
 * cached tokens (richer translucent tone) against net-new input + output
 * (brighter accent), preserving the exact total.
 */

import { DualBarScorecard } from "../components/DualBarScorecard";
import { h, mountComponent, renderVNodeToHtml } from "../components/vnodeHtml";
import type { CockpitSessionComparison } from "./scorecardMath";

export {
  comparisonScaleMax,
  emptyScorecard,
  formatBrainMeta,
  formatCacheHit,
  formatCompactTokens,
  formatSubagentMeta,
  scorecardScaleMax,
  stackedBarGeometry,
  type StackedBarGeometry,
} from "./scorecardMath";

export function mountDualBarScorecard(
  container: HTMLElement,
  comparison: CockpitSessionComparison,
): () => void {
  return mountComponent(h(DualBarScorecard, { comparison }), container);
}

export function renderDualBarScorecard(comparison: CockpitSessionComparison): string {
  return renderVNodeToHtml(h(DualBarScorecard, { comparison }));
}
