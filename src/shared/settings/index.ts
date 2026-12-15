// Unified persisted settings for the Brawn backend.
//
// User choices live in `<stateDir>/config.json` so the MCP server, context
// monitor, cockpit bridge, hook guard, and notifier all observe one source of
// truth. Unknown keys (`cockpit_api`, user annotations, …) are preserved and
// every write is atomic (sibling temp file + rename).
//
// Environment variables remain *read overrides*: `BRAWN_GRANULARITY`,
// `BRAWN_DEFAULT_EXECUTOR`, `BRAWN_STRICT_DELEGATE`, … win for a
// process, while `config.json` keeps the user's persisted choice for the next
// run.

export {
  DEFAULT_UNIFIED_SETTINGS,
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
