/** @jsxImportSource preact */
/**
 * Preact sections for the Interface group: language, developer tools,
 * update checks, environment diagnostics/cleanup, and reset defaults.
 */

import type { VNode } from "preact";
import { t, type UiLanguage } from "../../i18n";
import type { CockpitState, CockpitUiSettings } from "../../cockpit/contract/types";
import { formatBytes, SettingsSection, type EnvironmentCardState } from "./shared";

export function ResetSection(): VNode {
  return (
    <div class="gi-settings-reset" data-settings-reset={true}>
      <button
        class="gi-btn gi-settings-danger"
        type="button"
        data-reset-defaults={true}
      >
        {t("settings.reset.button")}
      </button>
    </div>
  );
}

export function UpdateSection({
  state,
  card = {},
  supportsSidecar = true,
}: {
  state: CockpitState;
  card?: EnvironmentCardState;
  supportsSidecar?: boolean;
}): VNode {
  const settings = state.settings;
  const enabled = settings.updateCheckEnabled !== false;
  const lockedBy = settings.envOverrides?.updateCheckEnabled;
  const update = state.update ?? null;
  const versionText =
    update?.available && update.latestVersion
      ? t("update.settings.available", { version: update.latestVersion })
      : update?.currentVersion
        ? t("update.settings.current", { version: update.currentVersion })
        : "";
  const showCheckButton = update?.installSource === "github" || !update;
  const showUpgradeButton = Boolean(
    update?.available && update.canSelfUpgrade && !card.upgradedVersion,
  );
  return (
    <SettingsSection title={t("update.settings.title")}>
      <div class="gi-settings-line gi-settings-update">
        <span>{t("update.settings.autoCheck")}</span>
        <button
          class={`gi-switch${enabled ? " is-on" : ""}`}
          type="button"
          role="switch"
          aria-checked={enabled ? "true" : "false"}
          data-setting="update-check"
          aria-label={t("update.settings.autoCheck")}
          disabled={Boolean(lockedBy)}
        >
          <span />
        </button>
      </div>
      {lockedBy ? (
        <p class="gi-settings-hint">
          {t("settings.env.locked", { env: lockedBy })}
        </p>
      ) : null}
      {card.upgradedVersion ? (
        <p class="gi-settings-hint" data-settings-update-reload={true}>
          {t(
            supportsSidecar
              ? "update.reloadRequired"
              : "update.reloadRequiredBrowser",
            { version: card.upgradedVersion },
          )}
        </p>
      ) : update?.available && update.latestVersion ? (
        <p
          class="gi-settings-hint gi-update-settings-available"
          data-settings-update-indicator={true}
        >
          {`${versionText}${update.summary ? ` · ${update.summary}` : ""}`}
        </p>
      ) : versionText ? (
        <p class="gi-settings-hint" data-settings-update-indicator={true}>
          {versionText}
        </p>
      ) : null}
      {showCheckButton || showUpgradeButton ? (
        <div class="gi-health-actions">
          {showCheckButton ? (
            <button
              class="gi-btn gi-settings-secondary"
              type="button"
              data-settings-check-update={true}
              disabled={Boolean(card.updateCheckBusy)}
            >
              {card.updateCheckBusy ? t("update.checking") : t("update.checkNow")}
            </button>
          ) : null}
          {showUpgradeButton ? (
            <button
              class="gi-btn gi-settings-secondary"
              type="button"
              data-settings-upgrade-now={true}
              disabled={Boolean(card.upgradeBusy)}
            >
              {card.upgradeBusy ? t("update.upgrading") : t("update.upgradeNow")}
            </button>
          ) : null}
        </div>
      ) : null}
    </SettingsSection>
  );
}

export function EnvironmentSection({
  state,
  card = {},
}: {
  state: CockpitState;
  card?: EnvironmentCardState;
}): VNode {
  const doctor = state.doctor;
  const copyLabel =
    card.copyState === "copied"
      ? t("settings.environment.copied")
      : t("settings.environment.copy");
  const actions = (
    <div class="gi-health-actions">
      <button
        class="gi-btn gi-settings-secondary"
        type="button"
        data-cleanup={true}
        disabled={Boolean(card.cleanupBusy)}
      >
        {card.cleanupBusy
          ? t("settings.environment.cleaning")
          : t("settings.environment.cleanup")}
      </button>
      <button
        class="gi-btn gi-settings-secondary"
        type="button"
        data-copy-diagnostics={true}
      >
        {copyLabel}
      </button>
      <button
        class="gi-btn gi-settings-danger"
        type="button"
        data-reset-defaults={true}
      >
        {t("settings.reset.button")}
      </button>
    </div>
  );

  if (!doctor) {
    return (
      <SettingsSection title={t("settings.environment.title")}>
        <p class="gi-settings-empty" data-health-unavailable={true}>
          {t("settings.environment.unavailable")}
        </p>
        {actions}
      </SettingsSection>
    );
  }

  const rows: Array<[string, string]> = [
    [
      t("settings.environment.platform"),
      `${doctor.platform || t("common.unknown")} ${doctor.arch || ""}`.trim(),
    ],
    [t("settings.environment.node"), doctor.node_version || t("common.unknown")],
    [
      t("settings.environment.git"),
      doctor.git_available
        ? doctor.git_version || t("settings.environment.available")
        : t("settings.agents.unavailable"),
    ],
    [
      t("settings.environment.sqlite"),
      doctor.sqlite_mode === "degraded"
        ? t("settings.environment.unavailableExecutor")
        : doctor.sqlite_mode,
    ],
    [
      t("settings.environment.dataDir"),
      doctor.data_dir_writable
        ? t("settings.environment.writable")
        : t("settings.environment.notWritable"),
    ],
    [
      t("settings.environment.wake"),
      `${doctor.wake_status}${doctor.wake_detail ? ` · ${doctor.wake_detail}` : ""}`,
    ],
    [
      t("settings.environment.storage"),
      `${formatBytes(doctor.storage.total_bytes)} · ${doctor.storage.jobs_count} ${t("settings.environment.jobs")} · ${doctor.storage.orphan_worktrees_count} ${t("settings.environment.orphans")}`,
    ],
  ];

  return (
    <SettingsSection title={t("settings.environment.title")}>
      <details class="gi-health-details">
        <summary>{t("settings.environment.details")}</summary>
        <div class="gi-health-grid">
          {rows.map(([label, value], index) => (
            <div key={index} class="gi-health-row" data-health-row={index}>
              <span>{label}</span>
              <span class="mono">{value}</span>
            </div>
          ))}
        </div>
        <div class="gi-health-executors" data-health-executors={true}>
          {doctor.executors.length > 0
            ? doctor.executors.map((executor) => (
                <span
                  key={executor.name}
                  class={`gi-health-executor${executor.available ? " is-on" : ""}`}
                  data-health-executor={executor.name}
                >
                  <span
                    class={`gi-agent-dot${executor.available ? " is-on" : ""}`}
                    aria-hidden="true"
                  />
                  {executor.name}
                  {executor.version ? (
                    <>
                      {" "}
                      <span class="mono">{executor.version}</span>
                    </>
                  ) : null}
                </span>
              ))
            : t("settings.environment.unavailable")}
        </div>
      </details>
      {actions}
      {card.cleanupMessage ? (
        <p class="gi-settings-hint" data-cleanup-result={true}>
          {card.cleanupMessage}
        </p>
      ) : null}
    </SettingsSection>
  );
}

export function DeveloperSection({
  settings,
}: {
  settings: CockpitUiSettings;
}): VNode {
  const enabled = settings.developerToolsEnabled === true;
  return (
    <SettingsSection title={t("settings.developer.title")}>
      <div class="gi-settings-line gi-settings-developer">
        <span>{t("settings.developer.showTabs")}</span>
        <button
          class={`gi-switch${enabled ? " is-on" : ""}`}
          type="button"
          role="switch"
          aria-checked={enabled ? "true" : "false"}
          data-setting="developer-tools"
          aria-label={t("settings.developer.showTabs")}
        >
          <span />
        </button>
      </div>
    </SettingsSection>
  );
}

export function LanguageSection({
  settings,
}: {
  settings: CockpitUiSettings;
}): VNode {
  const options: Array<{ value: UiLanguage; label: string }> = [
    { value: "auto", label: t("settings.language.auto") },
    { value: "zh", label: t("settings.language.zh") },
    { value: "en", label: t("settings.language.en") },
  ];
  return (
    <SettingsSection title={t("settings.language.title")}>
      <div class="gi-seg-control" role="radiogroup">
        {options.map((option) => {
          const active = settings.language === option.value;
          return (
            <button
              key={option.value}
              class={`gi-seg-btn${active ? " is-active" : ""}`}
              type="button"
              role="radio"
              aria-checked={active ? "true" : "false"}
              data-language={option.value}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </SettingsSection>
  );
}
