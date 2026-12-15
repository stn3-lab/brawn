/** @jsxImportSource preact */
/**
 * Preact sections for the Automation group: auto-open cockpit panel,
 * interjected auto-return controls, and sidebar title status indicators.
 */

import type { VNode } from "preact";
import { t } from "../../i18n";
import type { CockpitUiSettings } from "../../cockpit/contract/types";
import { INTERJECTED_GRACE_PRESETS, SettingsSection } from "./shared";

export function InterjectedSection({
  settings,
}: {
  settings: CockpitUiSettings;
}): VNode {
  const mode = settings.interjectedWakeMode ?? "auto_after_grace";
  const grace = Math.round(
    Math.min(300, Math.max(0, settings.interjectedWakeGraceSec ?? 15)),
  );
  const auto = mode === "auto_after_grace";
  return (
    <SettingsSection title={t("settings.interjected.title")}>
      <div class="gi-settings-line">
        <span data-interjected-mode-label={true}>
          {t(auto ? "settings.interjected.modeAuto" : "settings.interjected.modeManual")}
        </span>
        <button
          class={`gi-switch${auto ? " is-on" : ""}`}
          type="button"
          role="switch"
          aria-checked={auto ? "true" : "false"}
          data-setting="interjected-auto"
        >
          <span />
        </button>
      </div>
      <div
        class="gi-settings-grace"
        data-grace-group={true}
        hidden={mode !== "auto_after_grace"}
      >
        <span class="gi-settings-grace-label">{t("settings.interjected.grace")}</span>
        <div
          class="gi-preset-row"
          role="group"
          aria-label={t("settings.interjected.grace")}
        >
          {INTERJECTED_GRACE_PRESETS.map((value) => {
            const active = grace === value;
            return (
              <button
                key={value}
                class={`gi-preset-pill${active ? " is-active" : ""}`}
                type="button"
                data-grace-preset={value}
                aria-pressed={active ? "true" : "false"}
              >
                {`${value}s`}
              </button>
            );
          })}
        </div>
      </div>
    </SettingsSection>
  );
}

export function AutoOpenPanelSection({
  settings,
  supportsSidecar = true,
}: {
  settings: CockpitUiSettings;
  supportsSidecar?: boolean;
}): VNode {
  const enabled = settings.autoOpenPanel !== false;
  const lockedBy = settings.envOverrides?.autoOpenPanel;
  return (
    <SettingsSection title={t("settings.panel.title")}>
      <div class="gi-settings-line gi-settings-auto-panel">
        <span>{t("settings.panel.toggle")}</span>
        <button
          class={`gi-switch${enabled ? " is-on" : ""}`}
          type="button"
          role="switch"
          aria-checked={enabled ? "true" : "false"}
          data-setting="auto-open-panel"
          aria-label={t("settings.panel.toggle")}
          disabled={Boolean(lockedBy)}
        >
          <span />
        </button>
      </div>
      {!supportsSidecar ? (
        <p class="gi-settings-hint" data-sidecar-hint="standalone">
          {t("settings.panel.browserHint")}
        </p>
      ) : null}
      {lockedBy ? (
        <p class="gi-settings-hint">
          {t("settings.env.locked", { env: lockedBy })}
        </p>
      ) : null}
    </SettingsSection>
  );
}

export function SidebarTitleSection({
  settings,
}: {
  settings: CockpitUiSettings;
}): VNode {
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
  return (
    <SettingsSection title={t("settings.sidebar.title")}>
      <div
        class="gi-seg-control"
        role="radiogroup"
        aria-label={t("settings.sidebar.title")}
      >
        {options.map((option) => {
          const active = activeMode === option.value;
          const disabled = isDisabled(option.value);
          return (
            <button
              key={option.value}
              class={`gi-seg-btn${active ? " is-active" : ""}`}
              type="button"
              role="radio"
              aria-checked={active ? "true" : "false"}
              aria-disabled={disabled ? "true" : "false"}
              data-sidebar-mode={option.value}
              disabled={disabled}
            >
              {option.label}
            </button>
          );
        })}
      </div>
      {statusLockedBy ? (
        <p class="gi-settings-hint">
          {t("settings.env.locked", { env: statusLockedBy })}
        </p>
      ) : null}
      {styleLockedBy ? (
        <p class="gi-settings-hint">
          {t("settings.env.locked", { env: styleLockedBy })}
        </p>
      ) : null}
    </SettingsSection>
  );
}
