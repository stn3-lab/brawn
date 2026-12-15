/**
 * Pure Settings view markup assembly, optimistic snapshot guard, and shared
 * configuration metadata.
 */

import { t, type UiLanguage } from "../../i18n";
import { escapeHtml } from "../../format";
import type {
  CockpitBuildInfo,
  CockpitSelfUpgradeResult,
  CockpitSettingsSaveResult,
  CockpitState,
  CockpitStorageCleanupResult,
  CockpitUiSettings,
  CockpitUpdate,
} from "../cockpitContract";
import { formatBuildLine, getUiBuildInfo, isBuildMismatch } from "../buildInfo";
import {
  renderAgentsSection,
  renderGuardsSection,
  renderSessionActivationSection,
} from "./sections_orchestration";
import {
  renderAutoOpenPanelSection,
  renderInterjectedSection,
  renderSidebarTitleSection,
} from "./sections_automation";
import { renderContextSection, renderTtlSection } from "./sections_context";
import {
  renderDeveloperSection,
  renderEnvironmentSection,
  renderLanguageSection,
  renderUpdateSection,
  type EnvironmentCardState,
} from "./sections_interface";

export const SETTINGS_GROUP_KEYS = [
  "orchestration",
  "automation",
  "context",
  "interface",
] as const;

export type SettingsGroupKey = (typeof SETTINGS_GROUP_KEYS)[number];

export const SETTINGS_SECTION_KEYS = [
  "activation",
  "agents",
  "guards",
  "panel",
  "interjected",
  "sidebar",
  "context",
  "ttl",
  "language",
  "developer",
  "update",
  "environment",
] as const;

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

function renderBuildFooter(
  backendBuildInfo: CockpitBuildInfo | null,
  uiBuildInfo: CockpitBuildInfo | null,
): string {
  const display = backendBuildInfo ?? uiBuildInfo;
  if (!display) return "";
  const line = formatBuildLine(display);
  if (!line) return "";
  const mismatch = isBuildMismatch(backendBuildInfo, uiBuildInfo)
    ? `<span class="gr-settings-build-mismatch" data-build-mismatch>${escapeHtml(t("settings.buildMismatch"))}</span>`
    : "";
  return `<footer class="gr-settings-footer" data-settings-build-footer><span class="gr-settings-build-line">${escapeHtml(line)}</span>${mismatch}</footer>`;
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

function renderSettingsGroup(
  groupKey: SettingsGroupKey,
  title: string,
  items: string[],
): string {
  const inner = items
    .filter(Boolean)
    .join('<hr class="gi-settings-divider" aria-hidden="true" />');
  return `<section class="gi-settings-group" data-settings-group="${groupKey}" aria-label="${escapeHtml(title)}">
    <h2 class="gi-settings-group-head">${escapeHtml(title)}</h2>
    <div class="gi-settings-group-card">${inner}</div>
  </section>`;
}

export function renderSettingsMarkup(
  state: CockpitState | null,
  errorMessage = "",
  uiBuildInfo: CockpitBuildInfo | null = getUiBuildInfo(),
  environment: EnvironmentCardState = {},
  advancedOpen = false,
): string {
  const fallbackSettings: CockpitUiSettings = {
    delegationGranularity: "balanced",
    defaultExecutor: "dsh",
    disabledExecutors: [],
    strictDelegate: true,
    pollGuardEnabled: true,
    contextWarnPct: 60,
    contextCriticalPct: 80,
    ttlWarningEnabled: true,
    ttlWarningMinutes: 5,
    language: "auto",
    theme: "auto",
    developerToolsEnabled: false,
    sidebarTitleStatus: true,
    sidebarTitleStyle: "emoji",
    interjectedWakeMode: "auto_after_grace",
    interjectedWakeGraceSec: 15,
    dshReasoningEffort: "inherit",
    dshExplorerReasoningEffort: "inherit",
    autoOpenPanel: true,
    updateCheckEnabled: true,
    envOverrides: {},
  };
  const settings = state?.settings ?? fallbackSettings;
  const safeState: CockpitState = state ?? ({
    settings,
    executors: [],
  } as unknown as CockpitState);
  return `<div class="gi-settings-panel" data-settings-view role="dialog" aria-modal="true" aria-label="${escapeHtml(t("settings.title"))}">
    <header class="gi-settings-top">
      <button class="gi-settings-back" type="button" data-settings-back>${escapeHtml(t("view.back"))}</button>
      <div class="gi-settings-title">
        <strong>${escapeHtml(t("settings.title"))}</strong>
        <span>${escapeHtml(t("settings.subtitle"))}</span>
      </div>
    </header>
    ${errorMessage ? `<div class="gi-settings-error" role="alert" data-settings-error>${escapeHtml(errorMessage)}</div>` : ""}
    <div class="gi-settings-body">
      ${renderSettingsGroup("orchestration", t("settings.group.orchestration"), [
        renderSessionActivationSection(settings),
        renderAgentsSection(safeState),
        renderGuardsSection(settings),
      ])}
      ${renderSettingsGroup("automation", t("settings.group.automation"), [
        renderAutoOpenPanelSection(settings),
        renderInterjectedSection(settings),
        renderSidebarTitleSection(settings),
      ])}
      <details class="gi-settings-advanced" data-settings-advanced${advancedOpen ? " open" : ""}>
        <summary class="gi-settings-advanced-summary">${escapeHtml(t("settings.advanced.title"))}</summary>
        <div class="gi-settings-advanced-body">
          ${renderSettingsGroup("context", t("settings.group.context"), [
            renderContextSection(settings),
            renderTtlSection(settings),
          ])}
          ${renderSettingsGroup("interface", t("settings.group.interface"), [
            renderLanguageSection(settings),
            renderDeveloperSection(settings),
            renderUpdateSection(safeState, environment),
            renderEnvironmentSection(safeState, environment),
          ])}
        </div>
      </details>
    </div>
    ${renderBuildFooter(state?.buildInfo ?? null, uiBuildInfo)}
  </div>`;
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
