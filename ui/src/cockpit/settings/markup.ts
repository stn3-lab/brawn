/**
 * Pure Settings view markup assembly, optimistic snapshot guard, and shared
 * configuration metadata.
 */

import { t, type UiLanguage } from "../../i18n";
import type {
  CockpitBuildInfo,
  CockpitSelfUpgradeResult,
  CockpitSettingsSaveResult,
  CockpitState,
  CockpitStorageCleanupResult,
  CockpitUiSettings,
  CockpitUpdate,
} from "../cockpitContract";
import { getUiBuildInfo } from "../buildInfo";
import { h, renderVNodeToHtml } from "../../components/vnodeHtml";
import { SettingsPanel } from "../../components/settings/SettingsPanel";
import type { EnvironmentCardState } from "../../components/settings/shared";

export {
  SETTINGS_GROUP_KEYS,
  SETTINGS_SECTION_KEYS,
  type SettingsGroupKey,
} from "../../components/settings/shared";

export interface SettingsViewHost {
  updateSettings?(patch: Record<string, unknown>): Promise<CockpitSettingsSaveResult | void>;
  /** Restore every non-env-locked default; also refreshes the snapshot. */
  resetSettings?(): Promise<CockpitSettingsSaveResult | void>;
  probeExecutors?(): Promise<CockpitState["executors"]>;
  /** Remove aged terminal jobs and orphan worktrees, then return the report. */
  cleanupStorage?(): Promise<CockpitStorageCleanupResult | void>;
  /** Trigger an explicit GitHub update check. */
  checkUpdate?(force?: boolean): Promise<CockpitUpdate | null>;
  /** Trigger SHA-256 verified self-upgrade for manual GitHub installs. */
  selfUpgrade?(): Promise<CockpitSelfUpgradeResult>;
  notify?(message: string): void;
  onBack?(): void;
  /** Apply a setting locally before the next host poll lands. */
  onSettingChange?(patch: Record<string, unknown>): void;
}

export interface SettingsViewOptions extends SettingsViewHost {
  language?: UiLanguage;
  /** Explicit UI build metadata; defaults to the compile-time bundle value. */
  uiBuildInfo?: CockpitBuildInfo | null;
}

export function settingsLanguage(state: CockpitState | null): UiLanguage {
  const raw = state?.settings?.language;
  return raw === "zh" || raw === "en" ? raw : "auto";
}

export function themeLabel(): string {
  const theme =
    typeof document !== "undefined"
      ? (document.documentElement?.dataset?.theme ?? "").trim().toLowerCase()
      : "";
  if (theme === "light") return t("settings.appearance.light");
  if (theme === "dark") return t("settings.appearance.dark");
  const prefersLight =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: light)")?.matches === true;
  return prefersLight ? t("settings.appearance.light") : t("settings.appearance.dark");
}

export function renderSettingsMarkup(
  state: CockpitState | null,
  errorMessage = "",
  uiBuildInfo: CockpitBuildInfo | null = getUiBuildInfo(),
  environment: EnvironmentCardState = {},
  advancedOpen = false,
): string {
  return renderVNodeToHtml(
    h(SettingsPanel, {
      state,
      errorMessage,
      uiBuildInfo,
      environment,
      advancedOpen,
    }),
  );
}

export const SETTINGS_OPTIMISTIC_HOLD_MS = 4000;

/** snake_case mutation keys → the camelCase control they own. */
export const SETTINGS_PATCH_TO_FIELD: Record<string, keyof CockpitUiSettings> = {
  delegation_granularity: "delegationGranularity",
  default_executor: "defaultExecutor",
  disabled_executors: "disabledExecutors",
  strict_delegate: "strictDelegate",
  poll_guard_enabled: "pollGuardEnabled",
  developer_tools_enabled: "developerToolsEnabled",
  context_warn_pct: "contextWarnPct",
  context_critical_pct: "contextCriticalPct",
  ttl_warning_enabled: "ttlWarningEnabled",
  ttl_warning_minutes: "ttlWarningMinutes",
  language: "language",
  theme: "theme",
  sidebar_title_status: "sidebarTitleStatus",
  sidebar_title_style: "sidebarTitleStyle",
  interjected_wake_mode: "interjectedWakeMode",
  interjected_wake_grace_sec: "interjectedWakeGraceSec",
  dsh_reasoning_effort: "dshReasoningEffort",
  dsh_explorer_reasoning_effort: "dshExplorerReasoningEffort",
  auto_open_panel: "autoOpenPanel",
  session_activation_mode: "sessionActivationMode",
  update_check_enabled: "updateCheckEnabled",
};

export type OptimisticSettings = ReadonlyMap<
  keyof CockpitUiSettings,
  { value: unknown; at: number }
>;

/**
 * Overlay optimistic/freshly-saved controls while a mutation is in flight (or
 * during the short post-save hold). A stale poll snapshot therefore cannot
 * revert the user's choice before the backend echoes it.
 */
export function guardSettingsSnapshot(
  settings: CockpitUiSettings,
  optimistic: OptimisticSettings,
  now = Date.now(),
  holdMs = SETTINGS_OPTIMISTIC_HOLD_MS,
  force = false,
): CockpitUiSettings {
  if (optimistic.size === 0) return settings;
  const next: CockpitUiSettings = { ...settings };
  let changed = false;
  for (const [field, entry] of optimistic) {
    if (!force && now - entry.at >= holdMs) continue;
    next[field] = entry.value as never;
    changed = true;
  }
  return changed ? next : settings;
}
