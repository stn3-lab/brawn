/**
 * Pure math, formatting, and empty-state helpers for the equal-scale
 * horizontal dual-bar scorecard (省流成绩单).
 *
 * Leaf module: zero imports from `ui/src/components/` so Preact components
 * and the `scorecard.ts` facade stay strictly acyclic.
 */

import { formatCount, t } from "../i18n";
import type {
  CockpitComparisonMain,
  CockpitComparisonSubagents,
  CockpitSessionComparison,
  CockpitSessionScorecard,
} from "./cockpitContract";

export type { CockpitSessionComparison };

export interface StackedBarGeometry {
  /** Percent of the shared track occupied by this row (0..100). */
  totalPct: number;
  /** Cached share of the row's own total (0..100). */
  cachedSharePct: number;
  /** Net-new + output share of the row's own total (0..100). */
  netSharePct: number;
  /** Whether a visible sliver must be forced (row has tokens). */
  visible: boolean;
  /** Cached token count actually painted. */
  cachedTokens: number;
  netTokens: number;
}

export function scorecardScaleMax(comparison: CockpitSessionComparison | null | undefined): number {
  return comparisonScaleMax(comparison);
}

export function comparisonScaleMax(comparison: CockpitSessionComparison | null | undefined): number {
  const main = Math.max(0, comparison?.main.totalTokens ?? 0);
  const sub = Math.max(0, comparison?.subagents.totalTokens ?? 0);
  return Math.max(main, sub, 1);
}

function share(value: number, total: number): number {
  if (!Number.isFinite(value) || value <= 0 || total <= 0) return 0;
  return Math.min(100, Math.max(0, (value / total) * 100));
}

export function stackedBarGeometry(
  row: Pick<CockpitComparisonMain, "totalTokens" | "cachedTokens"> | null | undefined,
  scaleMax: number,
): StackedBarGeometry {
  const total = Math.max(0, row?.totalTokens ?? 0);
  const cached = Math.min(total, Math.max(0, row?.cachedTokens ?? 0));
  const net = Math.max(0, total - cached);
  return {
    totalPct: share(total, Math.max(1, scaleMax)),
    cachedSharePct: share(cached, total),
    netSharePct: share(net, total),
    visible: total > 0,
    cachedTokens: cached,
    netTokens: net,
  };
}

/** `128k`, `1.2M`, `980` — compact tokens for the ultra-dense scorecard. */
export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000) {
    const scaled = value / 1_000_000;
    return `${scaled.toFixed(scaled >= 10 ? 0 : 1).replace(/\.0$/, "")}M`;
  }
  if (value >= 1_000) {
    const scaled = value / 1_000;
    return `${scaled.toFixed(scaled >= 100 ? 0 : 1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(value));
}

export function formatCacheHit(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return t("scorecard.cacheHitNone");
  return t("scorecard.cacheHit", { pct: Math.round(rate) });
}

function countNoun(
  value: number,
  oneKey: string,
  manyKey: string,
): string {
  const count = Math.max(0, Math.round(value));
  return count === 1 ? t(oneKey) : t(manyKey, { n: formatCount(count) });
}

export function formatSubagentMeta(
  subagents: Pick<CockpitComparisonSubagents, "jobCount" | "toolCalls">,
): string {
  return t("scorecard.meta", {
    subagents: countNoun(
      subagents.jobCount,
      "scorecard.oneSubagent",
      "scorecard.subagentCount",
    ),
    tools: countNoun(subagents.toolCalls, "scorecard.oneTool", "scorecard.tools"),
  });
}

/** Brain-side secondary metadata must mirror the subagent row's structure. */
export function formatBrainMeta(
  main: Pick<CockpitComparisonMain, "calls">,
  subagents: Pick<CockpitComparisonSubagents, "jobCount">,
): string {
  const turns = countNoun(main.calls, "scorecard.oneTurn", "scorecard.turns");
  if (subagents.jobCount <= 0) {
    return t("scorecard.brainMetaNoSubagents", { turns });
  }
  const delegated = countNoun(
    subagents.jobCount,
    "scorecard.delegatedOne",
    "scorecard.delegated",
  );
  return t("scorecard.brainMeta", { turns, delegated });
}

/** Zeroed scorecard for the first paint before the host responds. */
export function emptyScorecard(): CockpitSessionScorecard {
  const emptyMain = {
    totalTokens: 0,
    cachedTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheHitRate: null,
    calls: 0,
    hasData: false,
  };
  return {
    tasksTotal: 0,
    tasksCompleted: 0,
    tasksRunning: 0,
    tasksFailed: 0,
    subagentTokensTotal: 0,
    subagentCachedTokens: 0,
    subagentCacheHitRate: 0,
    subagentToolCalls: 0,
    subagentWallMs: 0,
    byExecutor: {
      dsh: { tasks: 0, tokens: 0, tokenShare: 0 },
      claude: { tasks: 0, tokens: 0, tokenShare: 0 },
      codex: { tasks: 0, tokens: 0, tokenShare: 0 },
      agy: { tasks: 0, tokens: 0, tokenShare: 0 },
    },
    brainContextTokens: 0,
    brainContextLimit: 512_000,
    brainUsedPct: 0,
    offloadRatio: 0,
    offloadRatioBasis: "",
    estimatedBrainTokensSaved: 0,
    estimatedBrainTokensSavedBasis: "",
    pendingCompletionsCount: 0,
    comparison: {
      main: { ...emptyMain },
      subagents: { ...emptyMain, jobCount: 0, toolCalls: 0 },
    },
  };
}
