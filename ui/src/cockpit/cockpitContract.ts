/**
 * Brawn Cockpit contract — thin public facade.
 *
 * Implementation lives in `./contract/`:
 *   types.ts      wire-derived panel types (`CamelKeys<T>` over `shared/contracts/cockpit.ts`)
 *   lifecycle.ts  UI task status/tone/orb/pill/activity/review/attention derivations
 *   topology.ts   node/attempt/edge mapping and resume-chain folding
 *   settings.ts   unified settings, env overrides, brain priority, host capabilities, executors
 *   state.ts      top-level `CockpitState` hydration and `emptyState()` defaults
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
  CockpitExecutorLoginResult,
  CockpitExecutorStatus,
  CockpitFailureCode,
  CockpitFailureDiagnostics,
  CockpitFile,
  CockpitGranularity,
  CockpitHostCapabilities,
  CockpitJobDetails,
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
  CockpitRetryTaskResult,
  CockpitSelfUpgradeResult,
  CockpitSession,
  CockpitSessionComparison,
  CockpitSessionScorecard,
  CockpitSessionScorecardExecutor,
  CockpitSettingsSaveResult,
  CockpitState,
  CockpitStorageCleanupResult,
  CockpitTone,
  CockpitUiSettings,
  CockpitUpdate,
  ExecutorName,
  ExecutorReadiness,
  ExecutorReadinessReason,
} from "./contract/types";

export {
  clampContextThresholds,
  CONTEXT_CRITICAL_MAX,
  CONTEXT_CRITICAL_MIN,
  CONTEXT_THRESHOLD_GAP,
  CONTEXT_WARN_MAX,
  CONTEXT_WARN_MIN,
  filterBenignLogLines,
  neutralAttention,
  readAttention,
} from "./contract/lifecycle";
export {
  appearanceAutoKey,
  normalizeBrain,
  normalizeDisabledExecutors,
  normalizeExecutorStatuses,
  normalizeHostCapabilities,
  normalizeHostId,
  normalizeSettingsPatch,
  reloadRequiredKey,
  resolveHostCapabilities,
  resolveHostId,
  sessionActiveHintKey,
  sessionPausedToastKey,
  upgradeSuccessToastKey,
} from "./contract/settings";
export { emptyState, normalizeCockpitState, normalizeUpdate } from "./contract/state";
export { formatSanitizedDiagnostics } from "../../../shared/contracts/cockpit";
