/**
 * Settings sections for the Automation group: auto-open side panel,
 * interjected auto-return controls, and sidebar title status indicators.
 */

import { t } from "../../i18n";
import { escapeHtml } from "../../format";
import type { CockpitUiSettings } from "../cockpitContract";
import { sectionHeading } from "./sections_orchestration";

export const INTERJECTED_GRACE_PRESETS = [5, 15, 30, 60] as const;

/**
 * Plan A controls: choose auto-return vs strict manual, plus the quiet buffer.
 * The buffer only matters in auto mode, so it collapses when manual is picked.
 */
export function renderInterjectedSection(settings: CockpitUiSettings): string {
  const mode = settings.interjectedWakeMode ?? "auto_after_grace";
  const grace = Math.round(
    Math.min(300, Math.max(0, settings.interjectedWakeGraceSec ?? 15)),
  );
  const auto = mode === "auto_after_grace";
  const presets = INTERJECTED_GRACE_PRESETS.map(
    (value) =>
      `<button class="gi-preset-pill${grace === value ? " is-active" : ""}" type="button" data-grace-preset="${value}" aria-pressed="${grace === value}">${value}s</button>`,
  ).join("");
  const gracePanel =
    `<div class="gi-settings-grace" data-grace-group${mode === "auto_after_grace" ? "" : " hidden"}>
      <span class="gi-settings-grace-label">${escapeHtml(t("settings.interjected.grace"))}</span>
      <div class="gi-preset-row" role="group" aria-label="${escapeHtml(t("settings.interjected.grace"))}">${presets}</div>
    </div>`;
  return sectionHeading(
    t("settings.interjected.title"),
    `<div class="gi-settings-line">
      <span data-interjected-mode-label>${escapeHtml(t(auto ? "settings.interjected.modeAuto" : "settings.interjected.modeManual"))}</span>
      <button class="gi-switch${auto ? " is-on" : ""}" type="button" role="switch" aria-checked="${auto}" data-setting="interjected-auto"><span></span></button>
    </div>
     ${gracePanel}`,
  );
}

export function renderAutoOpenPanelSection(settings: CockpitUiSettings): string {
  const enabled = settings.autoOpenPanel !== false;
  const lockedBy = settings.envOverrides?.autoOpenPanel;
  return sectionHeading(
    t("settings.panel.title"),
    `<div class="gi-settings-line gi-settings-auto-panel">
      <span>${escapeHtml(t("settings.panel.toggle"))}</span>
      <button class="gi-switch${enabled ? " is-on" : ""}" type="button" role="switch" aria-checked="${enabled}" data-setting="auto-open-panel" aria-label="${escapeHtml(t("settings.panel.toggle"))}"${lockedBy ? " disabled" : ""}><span></span></button>
    </div>
    ${lockedBy ? `<p class="gi-settings-hint">${escapeHtml(t("settings.env.locked", { env: lockedBy }))}</p>` : ""}`,
  );
}

export function renderSidebarTitleSection(settings: CockpitUiSettings): string {
  const enabled = settings.sidebarTitleStatus !== false;
  const style = settings.sidebarTitleStyle === "symbols" ? "symbols" : "emoji";
  const activeMode: "off" | "emoji" | "symbols" = !enabled ? "off" : style;
  const statusLockedBy = settings.envOverrides?.sidebarTitleStatus;
  const styleLockedBy = settings.envOverrides?.sidebarTitleStyle;
  const isDisabled = (value: "off" | "emoji" | "symbols"): boolean => {
    if (value === "off") return Boolean(statusLockedBy);
    if (statusLockedBy && !enabled) return true;
    if (styleLockedBy && value !== style) return true;
    return false;
  };
  const options: Array<{ value: "off" | "emoji" | "symbols"; label: string }> = [
    { value: "off", label: t("settings.sidebar.modeOff") },
    { value: "emoji", label: t("settings.sidebar.modeEmoji") },
    { value: "symbols", label: t("settings.sidebar.modeSymbols") },
  ];
  const buttons = options
    .map((option) => {
      const disabled = isDisabled(option.value);
      return `<button class="gi-seg-btn${activeMode === option.value ? " is-active" : ""}" type="button" role="radio" aria-checked="${activeMode === option.value}" aria-disabled="${disabled}" data-sidebar-mode="${option.value}"${disabled ? " disabled" : ""}>${escapeHtml(option.label)}</button>`;
    })
    .join("");
  const lockHints = [
    statusLockedBy
      ? `<p class="gi-settings-hint">${escapeHtml(
          t("settings.env.locked", { env: statusLockedBy }),
        )}</p>`
      : "",
    styleLockedBy
      ? `<p class="gi-settings-hint">${escapeHtml(
          t("settings.env.locked", { env: styleLockedBy }),
        )}</p>`
      : "",
  ].join("");
  return sectionHeading(
    t("settings.sidebar.title"),
    `<div class="gi-seg-control" role="radiogroup" aria-label="${escapeHtml(t("settings.sidebar.title"))}">${buttons}</div>
    ${lockHints}`,
  );
}
