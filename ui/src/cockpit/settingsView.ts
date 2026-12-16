/**
 * Full-panel slide-over Settings view barrel.
 *
 * Re-exports the `SettingsView` controller, optimistic snapshot guard, and
 * shared settings metadata/markup helpers.
 */

export {
  INTERJECTED_GRACE_PRESETS,
  type EnvironmentCardState,
} from "../components/settings/shared";
export {
  guardSettingsSnapshot,
  renderSettingsMarkup,
  SETTINGS_GROUP_KEYS,
  SETTINGS_OPTIMISTIC_HOLD_MS,
  SETTINGS_PATCH_TO_FIELD,
  SETTINGS_SECTION_KEYS,
  settingsLanguage,
  themeLabel,
  type OptimisticSettings,
  type SettingsGroupKey,
  type SettingsViewHost,
  type SettingsViewOptions,
} from "./settings/markup";
export { SettingsView } from "./settings/controller";
