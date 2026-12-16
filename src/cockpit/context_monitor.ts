// Real-time context and usage aggregation for Antigravity conversations.
//
// Public facade for the context monitor. The implementation lives in
// `src/cockpit/context/` (types, helpers, transcript/metadata readers, caches,
// resources, context builder, usage windows and the `ContextMonitor`
// orchestration class). Debug trajectory/stats projections live separately in
// `src/debug/`. Every symbol exported here is stable, so callers and tests
// need no updates.
//
// Optional cold-start diagnostics: set `BRAWN_PROFILE_TIMING=1` to emit one
// structured JSON timing line per `snapshot` / `snapshotWithWindows` call on
// stderr. It is disabled by default and never touches payloads.

export {
  SURFACE,
  DEFAULT_WINDOW,
  VALID_WINDOWS,
  DEFAULT_SETTINGS,
  DEFAULT_CONTEXT_WINDOW,
  CLAUDE_CONTEXT_WINDOW,
} from "./context/types";
export type { MonitorSettingsV2, SessionTokenUsage } from "./context/types";
export {
  nowLocal,
  estimateTokens,
  modelTier,
  windowLimitFor,
  reconcileContextBuckets,
  sessionUsageFromSteps,
} from "./context/helpers";
export type {
  MonitorJobManagerLike,
  ContextMonitorOptions,
  SnapshotOptions,
} from "./context/state";
export { ContextMonitor } from "./context/monitor";
