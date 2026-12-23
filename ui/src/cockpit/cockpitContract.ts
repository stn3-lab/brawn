/**
 * Brawn Cockpit contract — thin public facade.
 *
 * Implementation lives in `./contract/` (one real module per file):
 *
 *   types.ts      wire-contract interfaces/types (pure declarations)
 *   schemas.ts    defensive readers and shared scalar normalizers
 *   jobs.ts       job-view normalization, diff stats, resume-chain folding
 *   lifecycle.ts  tripped/warn/run/done predicates, review/attention rules
 *   topology.ts   node/attempt/edge contract transformation
 *   context.ts    context segments, turns, buckets, ledger and usage windows
 *   settings.ts   unified settings, env overrides, brain priority, executors
 *   pulse.ts      brain pulse, hotspot and progress copy
 *   session.ts    session scope, deferred completions and the scorecard
 *   state.ts      top-level `CockpitState` normalization + takeover copy
 *
 * Shared labels live outside this directory in `../labels.ts`; the standalone
 * scorecard renderer lives in `../scorecard.ts`. Neither is part of the
 * contract facade, so there are no `contract/labels.ts`, `contract/usage.ts` or
 * `contract/scorecard.ts` modules.
 *
 * The cockpit accepts two payload shapes defensively:
 *
 * 1. The unified `CockpitState` JSON emitted by the scheduler
 *    (`priority_state` / `pulse` / `topology` / `context` / `dashboard` /
 *    `delegation_granularity`).
 * 2. The `DashboardState` payload (a `jobs` array plus health summaries),
 *    accepted from hosts that emit only the older dashboard shape.
 *
 * Everything downstream consumes only the normalized, user-facing shape defined
 * in `./contract/types`. Internal Git plumbing (worktrees, branches, merges)
 * never appears here.
 */

export type {
  CockpitAdapter,
  CockpitAttempt,
  CockpitAttention,
  CockpitBrain,
  CockpitBrainHealthSummary,
  CockpitBrainState,
  CockpitBuildInfo,
  CockpitCapabilities,
  CockpitComparisonMain,
  CockpitComparisonSubagents,
  CockpitContext,
  CockpitContextBucket,
  CockpitDoctorExecutorWire,
  CockpitDoctorSqliteMode,
  CockpitDoctorStorageWire,
  CockpitDoctorWakeStatus,
  CockpitDoctorWire,
  CockpitEdge,
  CockpitEnvOverrides,
  CockpitExecutorStatus,
  CockpitFailureCode,
  CockpitFailureDiagnostics,
  CockpitFile,
  CockpitGranularity,
  CockpitHostCapabilities,
  CockpitHotspot,
  CockpitJobDetails,
  CockpitLedger,
  CockpitLifecycle,
  CockpitMarketplaceMigrationResult,
  CockpitNativeOpenMode,
  CockpitNativeOpenResult,
  CockpitNode,
  CockpitOnboarding,
  CockpitPendingCompletion,
  CockpitRecentSession,
  CockpitReview,
  CockpitReviewStatus,
  CockpitSegment,
  CockpitSegmentKey,
  CockpitSelfUpgradeResult,
  CockpitSession,
  CockpitSessionComparison,
  CockpitSessionScorecard,
  CockpitSessionScorecardExecutor,
  CockpitSettingsSaveResult,
  CockpitState,
  CockpitStorageCleanupResult,
  CockpitTone,
  CockpitTurn,
  CockpitUiSettings,
  CockpitUpdate,
  CockpitUsage,
  CockpitUsageBucket,
  CockpitUsageWindow,
  ExecutorName,
  ExecutorReadiness,
  ExecutorReadinessReason,
} from "./contract/types";

export {
  COCKPIT_SEGMENT_LABELS,
  standaloneReadinessHint,
  TAKEOVER_LABEL,
  TAKEOVER_TITLE,
} from "./contract/state";
export {
  clampContextThresholds,
  CONTEXT_CRITICAL_MAX,
  CONTEXT_CRITICAL_MIN,
  CONTEXT_THRESHOLD_GAP,
  CONTEXT_WARN_MAX,
  CONTEXT_WARN_MIN,
  normalizeFailureCode,
} from "./contract/schemas";
export { filterBenignLogLines } from "./contract/jobs";
// Trust the backend flag exclusively: `crossReviewed: job.review.crossReviewed === true`.
// Same-engine reviews must never be upgraded to "跨审" by guessing executor names.
export { neutralAttention, readAttention } from "./contract/lifecycle";
export {
  normalizeBrain,
  normalizeDisabledExecutors,
  normalizeExecutorStatuses,
  normalizeHostCapabilities,
  normalizeSettingsPatch,
  resolveHostCapabilities,
} from "./contract/settings";
export { emptyState, normalizeCockpitState, normalizeUpdate } from "./contract/state";
export { formatSanitizedDiagnostics } from "../../../shared/contracts/cockpit";
