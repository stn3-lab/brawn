/**
 * Full-panel slide-over Settings view barrel.
 *
 * Re-exports all section renderers, optimistic snapshot guard, and the
 * `SettingsView` controller from `./settings/*`.
 */

export {
  renderAgentsSection,
  renderDshEffortSection,
  renderGuardsSection,
  renderSessionActivationSection,
} from "./settings/sections_orchestration";
export {
  INTERJECTED_GRACE_PRESETS,
  renderAutoOpenPanelSection,
  renderInterjectedSection,
  renderSidebarTitleSection,
} from "./settings/sections_automation";
export {
  renderContextSection,
  renderTtlSection,
} from "./settings/sections_context";
export {
  renderDeveloperSection,
  renderEnvironmentSection,
  renderLanguageSection,
  renderResetSection,
  renderUpdateSection,
  type EnvironmentCardState,
} from "./settings/sections_interface";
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
