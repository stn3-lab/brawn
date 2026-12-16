// Unified persisted settings for the Brawn backend.
//
// User choices live in `<stateDir>/config.json` so the MCP server, context
// monitor, cockpit bridge, hook guard, and notifier all observe one source of
// truth. Unknown/legacy keys (`cockpit_api`, user annotations, …) are preserved
// verbatim on disk and every write is atomic (sibling temp file + rename).
//
// Environment variables remain *read overrides*: `BRAWN_DEFAULT_EXECUTOR`,
// `BRAWN_SESSION_ACTIVATION_MODE`, `BRAWN_SIDEBAR_TITLE_STATUS`, … win for a
// process, while `config.json` keeps the user's persisted choice for the next
// run.

export {
  DEFAULT_AUTO_OPEN_PANEL,
  DEFAULT_CONTEXT_CRITICAL_PCT,
  DEFAULT_CONTEXT_WARN_PCT,
  DEFAULT_DELEGATION_GRANULARITY,
  DEFAULT_DSH_REASONING_EFFORT,
  DEFAULT_INTERJECTED_WAKE_GRACE_SEC,
  DEFAULT_INTERJECTED_WAKE_MODE,
  DEFAULT_POLL_GUARD_ENABLED,
  DEFAULT_STRICT_DELEGATE,
  DEFAULT_TTL_WARNING_ENABLED,
  DEFAULT_TTL_WARNING_MINUTES,
  DEFAULT_UNIFIED_SETTINGS,
  DEFAULT_UPDATE_CHECK_ENABLED,
  DSH_REASONING_EFFORTS,
  EXECUTOR_NAMES,
  GRANULARITIES,
  INTERJECTED_WAKE_MODES,
  LANGUAGES,
  SESSION_ACTIVATION_MODES,
  SETTINGS_LIMITS,
  SIDEBAR_TITLE_STYLES,
  type DelegationGranularity,
  type DshReasoningEffort,
  type ExecutorName,
  type InterjectedWakeMode,
  type Language,
  type SessionActivationMode,
  type SettingsEnvOverrides,
  type SettingsPatch,
  type SettingsReadOptions,
  type SettingsWriteOptions,
  type SidebarTitleStyle,
  type UnifiedSettings,
} from "./types";

export { configPath, readConfig } from "./io";

export {
  areAllExecutorsDisabled,
  defaultExecutorPinnedByEnv,
  isUnifiedSettingsKey,
  normalizeBooleanSetting,
  normalizeDisabledExecutors,
  normalizeDshReasoningEffort,
  normalizeExecutor,
  normalizeGranularity,
  normalizeInterjectedWakeMode,
  normalizeLanguage,
  normalizeSessionActivationMode,
  normalizeSidebarTitleStyle,
  pickUnifiedSettingsPatch,
  readUnifiedSettings,
  resetUnifiedSettings,
  resolveAutoOpenPanel,
  resolveDefaultExecutor,
  resolveDefaultExecutorSafe,
  resolveDisabledExecutors,
  resolveDshReasoningEffort,
  resolveGranularity,
  resolveInterjectedWakeGraceSec,
  resolvePollGuardEnabled,
  resolveSessionActivationMode,
  resolveSidebarTitleStatus,
  resolveSidebarTitleStyle,
  resolveStrictDelegate,
  resolveUpdateCheckEnabled,
  setDefaultExecutor,
  setDelegationGranularity,
  settingsEnvOverrides,
  updateUnifiedSettings,
  validateSettingsPatch,
} from "./resolvers";
