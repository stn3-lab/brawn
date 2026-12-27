/** @jsxImportSource preact */
/**
 * Preact sections for Interface (language + sidebar title status) and the
 * single bottom Maintenance & Diagnostics collapsible body.
 */

import type { VNode } from "preact";
import { t, type UiLanguage } from "../../i18n";
import {
  normalizeHostId,
  reloadRequiredKey,
} from "../../cockpit/contract/settings";
import type {
  CockpitBuildInfo,
  CockpitState,
  CockpitUiSettings,
} from "../../cockpit/contract/types";
import { formatBytes, SettingsSection, type EnvironmentCardState } from "./shared";

export function LanguageSection({
  settings,
  onSelectLanguage,
}: {
  settings: CockpitUiSettings;
  onSelectLanguage?: (language: UiLanguage) => void;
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
              onClick={() => onSelectLanguage?.(option.value)}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </SettingsSection>
  );
}

export function SidebarTitleSection({
  settings,
  onToggleSidebarTitle,
}: {
  settings: CockpitUiSettings;
  onToggleSidebarTitle?: (enabled: boolean) => void;
}): VNode {
  const enabled = settings.sidebarTitleStatus !== false;
  const lockedBy = settings.envOverrides?.sidebarTitleStatus;
  return (
    <SettingsSection title={t("settings.sidebar.title")}>
      <div class="gi-settings-line gi-settings-sidebar">
        <span>{t("settings.sidebar.toggle")}</span>
        <button
          class={`gi-switch${enabled ? " is-on" : ""}`}
          type="button"
          role="switch"
          aria-checked={enabled ? "true" : "false"}
          data-setting="sidebar-title"
          aria-label={t("settings.sidebar.toggle")}
          disabled={Boolean(lockedBy)}
          onClick={() => {
            if (!lockedBy) onToggleSidebarTitle?.(!enabled);
          }}
        >
          <span />
        </button>
      </div>
      {lockedBy ? (
        <p class="gi-settings-hint">
          {t("settings.env.locked", { env: lockedBy })}
        </p>
      ) : null}
    </SettingsSection>
  );
}

export function MaintenanceSection({
  state,
  card = {},
  uiBuildInfo = null,
  hostId = "agy",
  supportsSidecar = true,
  supportsNativeWake = true,
  onCleanup,
  onCopyDiagnostics,
  onOpenLogs,
  onCheckUpdate,
  onSelfUpgrade,
}: {
  state: CockpitState;
  card?: EnvironmentCardState;
  uiBuildInfo?: CockpitBuildInfo | null;
  hostId?: string;
  supportsSidecar?: boolean;
  supportsNativeWake?: boolean;
  onCleanup?: () => void;
  onCopyDiagnostics?: () => void;
  onOpenLogs?: () => void;
  onCheckUpdate?: () => void;
  onSelfUpgrade?: () => void;
}): VNode {
  const doctor = state.doctor;
  const update = state.update ?? null;
  const usesEventDrivenSync =
    normalizeHostId(hostId) === "codex" || !supportsNativeWake;
  const copyLabel =
    card.copyState === "copied"
      ? t("settings.environment.copied")
      : t("settings.environment.copy");

  const currentVersion =
    update?.currentVersion ||
    state.buildInfo?.version ||
    uiBuildInfo?.version ||
    "";
  const versionText =
    update?.available && update.latestVersion
      ? t("update.settings.available", { version: update.latestVersion })
      : currentVersion
        ? t("update.settings.current", { version: currentVersion })
        : "";
  const showCheckButton = update?.installSource === "github" || !update;
  const showUpgradeButton = Boolean(
    update?.available && update.canSelfUpgrade && !card.upgradedVersion,
  );

  const rows: Array<[string, string]> = doctor
    ? [
        [
          t("settings.environment.platform"),
          `${doctor.platform || t("common.unknown")} ${doctor.arch || ""}`.trim(),
        ],
        [
          t("settings.environment.node"),
          doctor.node_version || t("common.unknown"),
        ],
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
          usesEventDrivenSync
            ? t("settings.environment.wakeEventDriven")
            : `${doctor.wake_status}${doctor.wake_detail ? ` · ${doctor.wake_detail}` : ""}`,
        ],
        [
          t("settings.environment.storage"),
          `${formatBytes(doctor.storage.total_bytes)} · ${doctor.storage.jobs_count} ${t("settings.environment.jobs")} · ${doctor.storage.orphan_worktrees_count} ${t("settings.environment.orphans")}`,
        ],
      ]
    : [];

  return (
    <div class="gi-maintenance-content" data-maintenance-body={true}>
      <div class="gi-maintenance-block">
        {doctor ? (
          <div class="gi-health-grid">
            {rows.map(([label, value], index) => (
              <div key={index} class="gi-health-row" data-health-row={index}>
                <span>{label}</span>
                <span class="mono">{value}</span>
              </div>
            ))}
          </div>
        ) : (
          <p class="gi-settings-empty" data-health-unavailable={true}>
            {t("settings.environment.unavailable")}
          </p>
        )}
        <div class="gi-health-actions">
          <button
            class="gi-btn gi-settings-secondary"
            type="button"
            data-cleanup={true}
            disabled={Boolean(card.cleanupBusy)}
            onClick={() => {
              if (!card.cleanupBusy) onCleanup?.();
            }}
          >
            {card.cleanupBusy
              ? t("settings.environment.cleaning")
              : t("settings.environment.cleanup")}
          </button>
          <button
            class="gi-btn gi-settings-secondary"
            type="button"
            data-copy-diagnostics={true}
            onClick={() => onCopyDiagnostics?.()}
          >
            {copyLabel}
          </button>
          <button
            class="gi-btn gi-settings-secondary"
            type="button"
            data-open-logs={true}
            disabled={Boolean(card.openLogsBusy)}
            onClick={() => {
              if (!card.openLogsBusy) onOpenLogs?.();
            }}
          >
            {t("settings.environment.openLogs")}
          </button>
        </div>
        {card.cleanupMessage ? (
          <p class="gi-settings-hint" data-cleanup-result={true}>
            {card.cleanupMessage}
          </p>
        ) : null}
      </div>

      <hr class="gi-settings-divider" aria-hidden="true" />

      <div class="gi-maintenance-block">
        {card.upgradedVersion ? (
          <p class="gi-settings-hint" data-settings-update-reload={true}>
            {t(reloadRequiredKey(hostId, supportsSidecar), {
              version: card.upgradedVersion,
            })}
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
                onClick={() => {
                  if (!card.updateCheckBusy) onCheckUpdate?.();
                }}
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
                onClick={() => {
                  if (!card.upgradeBusy) onSelfUpgrade?.();
                }}
              >
                {card.upgradeBusy ? t("update.upgrading") : t("update.upgradeNow")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
