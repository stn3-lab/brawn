/**
 * Settings sections for the Interface group: language, developer tools,
 * update checks, environment diagnostics/cleanup, and reset defaults.
 */

import { t, type UiLanguage } from "../../i18n";
import { escapeHtml } from "../../format";
import type { CockpitState, CockpitUiSettings } from "../cockpitContract";
import { sectionHeading } from "./sections_orchestration";

export function formatBytes(value: number): string {
  const bytes = Math.max(0, Math.trunc(Number(value) || 0));
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export interface EnvironmentCardState {
  copyState?: "idle" | "copied" | "failed";
  cleanupBusy?: boolean;
  cleanupMessage?: string;
  updateCheckBusy?: boolean;
  upgradeBusy?: boolean;
  upgradedVersion?: string;
}

export function renderResetSection(): string {
  return `<div class="gi-settings-reset" data-settings-reset>
    <button class="gi-btn gi-settings-danger" type="button" data-reset-defaults>${escapeHtml(
      t("settings.reset.button"),
    )}</button>
  </div>`;
}

export function renderUpdateSection(
  state: CockpitState,
  card: EnvironmentCardState = {},
): string {
  const settings = state.settings;
  const enabled = settings.updateCheckEnabled !== false;
  const lockedBy = settings.envOverrides?.updateCheckEnabled;
  const update = state.update ?? null;
  const versionText = update?.available && update.latestVersion
    ? t("update.settings.available", { version: update.latestVersion })
    : update?.currentVersion
      ? t("update.settings.current", { version: update.currentVersion })
      : "";
  const statusPill = card.upgradedVersion
    ? `<p class="gi-settings-hint" data-settings-update-reload>${escapeHtml(t("update.reloadRequired", { version: card.upgradedVersion }))}</p>`
    : update?.available && update.latestVersion
      ? `<p class="gi-settings-hint gi-update-settings-available" data-settings-update-indicator>${escapeHtml(versionText)}${update.summary ? ` · ${escapeHtml(update.summary)}` : ""}</p>`
      : versionText
        ? `<p class="gi-settings-hint" data-settings-update-indicator>${escapeHtml(versionText)}</p>`
        : "";
  const actions: string[] = [];
  if (update?.installSource === "github" || !update) {
    actions.push(
      `<button class="gi-btn gi-settings-secondary" type="button" data-settings-check-update${card.updateCheckBusy ? " disabled" : ""}>${escapeHtml(card.updateCheckBusy ? t("update.checking") : t("update.checkNow"))}</button>`,
    );
  }
  if (update?.available && update.canSelfUpgrade && !card.upgradedVersion) {
    actions.push(
      `<button class="gi-btn gi-settings-secondary" type="button" data-settings-upgrade-now${card.upgradeBusy ? " disabled" : ""}>${escapeHtml(card.upgradeBusy ? t("update.upgrading") : t("update.upgradeNow"))}</button>`,
    );
  }
  return sectionHeading(
    t("update.settings.title"),
    `<div class="gi-settings-line gi-settings-update">
      <span>${escapeHtml(t("update.settings.autoCheck"))}</span>
      <button class="gi-switch${enabled ? " is-on" : ""}" type="button" role="switch" aria-checked="${enabled}" data-setting="update-check" aria-label="${escapeHtml(t("update.settings.autoCheck"))}"${lockedBy ? " disabled" : ""}><span></span></button>
    </div>
    ${lockedBy ? `<p class="gi-settings-hint">${escapeHtml(t("settings.env.locked", { env: lockedBy }))}</p>` : ""}
    ${statusPill}
    ${actions.length > 0 ? `<div class="gi-health-actions">${actions.join("")}</div>` : ""}`,
  );
}

export function renderEnvironmentSection(
  state: CockpitState,
  card: EnvironmentCardState = {},
): string {
  const doctor = state.doctor;
  const copyLabel =
    card.copyState === "copied"
      ? t("settings.environment.copied")
      : t("settings.environment.copy");
  const actions = `<div class="gi-health-actions">
    <button class="gi-btn gi-settings-secondary" type="button" data-cleanup${card.cleanupBusy ? " disabled" : ""}>${escapeHtml(card.cleanupBusy ? t("settings.environment.cleaning") : t("settings.environment.cleanup"))}</button>
    <button class="gi-btn gi-settings-secondary" type="button" data-copy-diagnostics>${escapeHtml(copyLabel)}</button>
    <button class="gi-btn gi-settings-danger" type="button" data-reset-defaults>${escapeHtml(t("settings.reset.button"))}</button>
  </div>`;
  if (!doctor) {
    return sectionHeading(
      t("settings.environment.title"),
      `<p class="gi-settings-empty" data-health-unavailable>${escapeHtml(t("settings.environment.unavailable"))}</p>${actions}`,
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
  const rowMarkup = rows
    .map(
      ([label, value], index) =>
        `<div class="gi-health-row" data-health-row="${index}"><span>${escapeHtml(label)}</span><span class="mono">${escapeHtml(value)}</span></div>`,
    )
    .join("");
  const executors = doctor.executors
    .map(
      (executor) =>
        `<span class="gi-health-executor${executor.available ? " is-on" : ""}" data-health-executor="${escapeHtml(executor.name)}"><span class="gi-agent-dot${executor.available ? " is-on" : ""}" aria-hidden="true"></span>${escapeHtml(executor.name)}${executor.version ? ` <span class="mono">${escapeHtml(executor.version)}</span>` : ""}</span>`,
    )
    .join("");
  const result = card.cleanupMessage
    ? `<p class="gi-settings-hint" data-cleanup-result>${escapeHtml(card.cleanupMessage)}</p>`
    : "";
  return sectionHeading(
    t("settings.environment.title"),
    `<details class="gi-health-details">
      <summary>${escapeHtml(t("settings.environment.details"))}</summary>
      <div class="gi-health-grid">${rowMarkup}</div>
      <div class="gi-health-executors" data-health-executors>${executors || escapeHtml(t("settings.environment.unavailable"))}</div>
     </details>
     ${actions}
     ${result}`,
  );
}

export function renderDeveloperSection(settings: CockpitUiSettings): string {
  const enabled = settings.developerToolsEnabled === true;
  return sectionHeading(
    t("settings.developer.title"),
    `<div class="gi-settings-line gi-settings-developer">
      <span>${escapeHtml(t("settings.developer.showTabs"))}</span>
      <button class="gi-switch${enabled ? " is-on" : ""}" type="button" role="switch" aria-checked="${enabled}" data-setting="developer-tools" aria-label="${escapeHtml(t("settings.developer.showTabs"))}"><span></span></button>
    </div>`,
  );
}

export function renderLanguageSection(settings: CockpitUiSettings): string {
  const options: Array<{ value: UiLanguage; label: string }> = [
    { value: "auto", label: t("settings.language.auto") },
    { value: "zh", label: t("settings.language.zh") },
    { value: "en", label: t("settings.language.en") },
  ];
  const buttons = options
    .map(
      (option) =>
        `<button class="gi-seg-btn${settings.language === option.value ? " is-active" : ""}" type="button" role="radio" aria-checked="${settings.language === option.value}" data-language="${option.value}">${escapeHtml(option.label)}</button>`,
    )
    .join("");
  return sectionHeading(
    t("settings.language.title"),
    `<div class="gi-seg-control" role="radiogroup">${buttons}</div>`,
  );
}
