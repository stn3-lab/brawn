/**
 * Full-panel slide-over Settings view.
 *
 * Six sections, all sourced from the unified payload and persisted with
 * `POST /api/settings`. Language switching applies locally first
 * (zero-latency), then persists; all other controls update on commit.
 */

import { t, setLanguage, storeLanguage, onLanguageChange, type UiLanguage } from "../i18n";
import { escapeHtml } from "../format";
import {
  clampContextThresholds,
  CONTEXT_CRITICAL_MAX,
  CONTEXT_CRITICAL_MIN,
  CONTEXT_THRESHOLD_GAP,
  CONTEXT_WARN_MAX,
  CONTEXT_WARN_MIN,
  formatSanitizedDiagnostics,
  normalizeSettingsPatch,
  type CockpitBuildInfo,
  type CockpitSelfUpgradeResult,
  type CockpitSettingsSaveResult,
  type CockpitState,
  type CockpitStorageCleanupResult,
  type CockpitUiSettings,
  type CockpitUpdate,
  type ExecutorName,
} from "./cockpitContract";
import { formatBuildLine, getUiBuildInfo, isBuildMismatch } from "./buildInfo";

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

function normalizeUiLanguage(value: unknown): UiLanguage | null {
  return value === "auto" || value === "zh" || value === "en" ? value : null;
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

function sectionHeading(title: string, body: string, extra = ""): string {
  return `<section class="gi-settings-section">${extra}<div class="gi-settings-section-head"><h3>${escapeHtml(title)}</h3></div>${body}</section>`;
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

export function renderSessionActivationSection(settings: CockpitUiSettings): string {
  const activationLocked = settings.envOverrides?.sessionActivationMode;
  const activationMode = settings.sessionActivationMode === "always_on" ? "always_on" : "opt_in";
  const activationButtons = (["opt_in", "always_on"] as const)
    .map(
      (value) =>
        `<button class="gi-seg-btn${activationMode === value ? " is-active" : ""}" type="button" role="radio" aria-checked="${activationMode === value}" aria-disabled="${Boolean(activationLocked)}" data-session-activation-mode="${value}"${activationLocked ? " disabled" : ""}>${escapeHtml(t(`settings.guards.activation.${value}`))}</button>`,
    )
    .join("");
  const activationHint = activationLocked
    ? `<p class="gi-settings-hint" data-session-activation-hint>${escapeHtml(
        t("settings.env.locked", { env: activationLocked }),
      )}</p>`
    : "";
  return sectionHeading(
    t("settings.guards.activation.title"),
    `<div class="gi-seg-control" role="radiogroup" data-env-locked="${escapeHtml(
      activationLocked ?? "",
    )}">${activationButtons}</div>${activationHint}`,
  );
}

export function renderGuardsSection(settings: CockpitUiSettings): string {
  const strictLocked = settings.envOverrides?.strictDelegate;
  const row = (
    key: string,
    label: string,
    enabled: boolean,
    lockedBy: string | undefined,
    hint?: string,
  ): string =>
    `<div class="gi-settings-line gi-settings-guard" data-guard-row="${key}">
      <span>${escapeHtml(label)}</span>
      <button class="gi-switch${enabled ? " is-on" : ""}" type="button" role="switch" aria-checked="${enabled}" data-setting="${key}" aria-label="${escapeHtml(label)}"${lockedBy ? " disabled" : ""}><span></span></button>
    </div>
    ${hint ? `<p class="gi-settings-hint" data-guard-hint="${escapeHtml(key)}">${escapeHtml(hint)}</p>` : ""}
    ${lockedBy ? `<p class="gi-settings-hint">${escapeHtml(t("settings.env.locked", { env: lockedBy }))}</p>` : ""}`;
  return sectionHeading(
    t("settings.guards.title"),
    `<div class="gi-settings-guards">
      ${row("strict-delegate", t("settings.guards.strict"), settings.strictDelegate !== false, strictLocked, t("settings.guards.strictHint"))}
    </div>`,
  );
}

export function renderResetSection(): string {
  return `<div class="gi-settings-reset" data-settings-reset>
    <button class="gi-btn gi-settings-danger" type="button" data-reset-defaults>${escapeHtml(
      t("settings.reset.button"),
    )}</button>
  </div>`;
}

export function renderContextSection(settings: CockpitUiSettings): string {
  return sectionHeading(
    t("settings.context.title"),
    `<div class="gi-range-row">
      <label for="gi-warn-pct">${escapeHtml(t("settings.context.warn"))}</label>
      <input id="gi-warn-pct" type="range" min="30" max="90" step="1" value="${settings.contextWarnPct}" data-range="warn" />
      <output class="mono" data-output="warn">${settings.contextWarnPct}%</output>
    </div>
    <div class="gi-range-row">
      <label for="gi-critical-pct">${escapeHtml(t("settings.context.critical"))}</label>
      <input id="gi-critical-pct" type="range" min="40" max="98" step="1" value="${settings.contextCriticalPct}" data-range="critical" />
      <output class="mono" data-output="critical">${settings.contextCriticalPct}%</output>
    </div>`,
  );
}

export function renderTtlSection(settings: CockpitUiSettings): string {
  return sectionHeading(
    t("settings.ttl.title"),
    `<div class="gi-settings-line">
      <span>${escapeHtml(t("settings.ttl.enable"))}</span>
      <button class="gi-switch${settings.ttlWarningEnabled ? " is-on" : ""}" type="button" role="switch" aria-checked="${settings.ttlWarningEnabled}" data-setting="ttl"><span></span></button>
    </div>
    <div class="gi-range-row" data-ttl-minutes-row${settings.ttlWarningEnabled ? "" : " hidden"}>
      <label for="gi-ttl-minutes">${escapeHtml(t("settings.ttl.minutes"))}</label>
      <input id="gi-ttl-minutes" type="range" min="1" max="30" step="1" value="${settings.ttlWarningMinutes}" data-range="ttl-minutes" ${settings.ttlWarningEnabled ? "" : "disabled"} />
      <output class="mono" data-output="ttl-minutes">${settings.ttlWarningMinutes}m</output>
    </div>`,
  );
}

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

export function renderDshEffortSection(settings: CockpitUiSettings): string {
  const levels: Array<{
    value: "inherit" | "low" | "high" | "max";
    key: string;
  }> = [
    { value: "inherit", key: "settings.dsh.inherit" },
    { value: "low", key: "settings.dsh.low" },
    { value: "high", key: "settings.dsh.high" },
    { value: "max", key: "settings.dsh.max" },
  ];
  const row = (
    kind: "dsh" | "explorer",
    labelKey: string,
    selected: string,
    lockedBy: string | undefined,
  ): string => {
    const buttons = levels
      .map(
        (level) =>
          `<button class="gi-seg-btn${selected === level.value ? " is-active" : ""}" type="button" role="radio" aria-checked="${selected === level.value}" data-effort="${kind}" data-effort-value="${level.value}"${lockedBy ? " disabled" : ""}>${escapeHtml(t(level.key))}</button>`,
      )
      .join("");
    const lockHint = lockedBy
      ? `<p class="gi-settings-hint" data-effort-lock="${kind}">${escapeHtml(t("settings.env.locked", { env: lockedBy }))}</p>`
      : "";
    return `<div class="gi-settings-line gi-settings-effort" data-effort-row="${kind}">
      <span>${escapeHtml(t(labelKey))}</span>
      <div class="gi-seg-control" role="radiogroup" aria-label="${escapeHtml(t(labelKey))}">${buttons}</div>
    </div>${lockHint}`;
  };
  const baseLocked = settings.envOverrides?.dshReasoningEffort;
  const explorerLocked = settings.envOverrides?.dshExplorerReasoningEffort;
  return sectionHeading(
    t("settings.dsh.title"),
    `<div class="gi-settings-efforts">
      ${row("dsh", "settings.dsh.base", settings.dshReasoningEffort ?? "inherit", baseLocked)}
      ${row("explorer", "settings.dsh.explorer", settings.dshExplorerReasoningEffort ?? "inherit", explorerLocked)}
    </div>`,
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

export function renderAgentsSection(state: CockpitState): string {
  const executorLockedBy = state.settings.envOverrides?.defaultExecutor;
  const disabledSet = new Set<string>(state.settings.disabledExecutors ?? []);
  const executors: CockpitState["executors"] = state.executors.length > 0
    ? state.executors
    : (["dsh", "claude", "codex", "agy"] as const).map((name) => ({
        name,
        available: false,
        path: "",
        version: "",
        isDefault: name === state.settings.defaultExecutor,
      }));
  const rows = executors
    .map((executor) => {
      const isDisabled = disabledSet.has(executor.name);
      const isEnabled = !isDisabled;
      const needsSetup =
        executor.available &&
        isEnabled &&
        executor.readiness === "needs_setup";
      const defaulted = executor.name === state.settings.defaultExecutor && isEnabled;
      const label = executor.name === "dsh" ? "DSH" : executor.name === "claude" ? "Claude Code" : executor.name === "codex" ? "Codex" : executor.name === "agy" ? "Antigravity CLI" : executor.name;
      const dotClass =
        executor.available && isEnabled
          ? needsSetup
            ? " is-warn"
            : " is-on"
          : "";
      const badgeClass = isDisabled
        ? " is-disabled"
        : needsSetup
          ? " is-warn"
          : executor.available
            ? " is-ok"
            : " is-muted";
      const badgeText = isDisabled
        ? t("settings.agents.disabled")
        : needsSetup
          ? t("settings.agents.needsSetup")
          : executor.available
            ? t("settings.agents.available")
            : t("settings.agents.unavailable");
      const setupReason = executor.readinessReason ?? "missing_api_key";
      const setupHint = needsSetup
        ? setupReason === "desktop_account_only"
          ? t("settings.agents.hint.desktopAccountOnly")
          : t("settings.agents.hint.missingApiKey")
        : "";
      const action = defaulted
        ? `<span class="gi-agent-default is-active" data-executor-active="${escapeHtml(executor.name)}" title="${escapeHtml(t("settings.agents.defaultActive"))}" aria-label="${escapeHtml(t("settings.agents.defaultActive"))}">${escapeHtml(t("settings.agents.defaultActive"))}</span>`
        : `<button class="gi-agent-default is-action" type="button" data-executor="${escapeHtml(executor.name)}" ${executor.available && isEnabled && !executorLockedBy ? "" : "disabled"} aria-pressed="false">${escapeHtml(t("settings.agents.setDefault"))}</button>`;
      const toggle = `<button class="gi-switch${isEnabled ? " is-on" : ""}" type="button" role="switch" aria-checked="${isEnabled}" data-executor-toggle="${escapeHtml(executor.name)}" aria-label="${escapeHtml(t("settings.agents.toggleAria", { name: label }))}"><span></span></button>`;
      const rowHtml = `<div class="gi-agent-row${executor.available ? "" : " is-missing"}${isDisabled ? " is-disabled" : ""}${needsSetup ? " is-needs-setup" : ""}" data-executor-row="${escapeHtml(executor.name)}">
        <span class="gi-agent-dot${dotClass}" aria-hidden="true"></span>
        <span class="gi-agent-name">${escapeHtml(label)}</span>
        <span class="gi-badge${badgeClass}">${escapeHtml(badgeText)}</span>
        <span class="gi-agent-version mono">${executor.version ? `${escapeHtml(t("settings.agents.version"))} ${escapeHtml(executor.version)}` : ""}</span>
        ${action}
        ${toggle}
      </div>`;
      return setupHint
        ? `${rowHtml}<p class="gi-agent-setup-hint" data-executor-setup-hint="${escapeHtml(executor.name)}" data-readiness-reason="${escapeHtml(setupReason)}">${escapeHtml(setupHint)}</p>`
        : rowHtml;
    })
    .join("");
  const availableExecutors = executors.filter((executor) => executor.available);
  const enabledAvailableCount = availableExecutors.filter(
    (executor) => !disabledSet.has(executor.name),
  ).length;
  const allExecutorsDisabled = executors.every((executor) =>
    disabledSet.has(executor.name),
  );
  const allDisabledBanner =
    (availableExecutors.length > 0 && enabledAvailableCount === 0) ||
    allExecutorsDisabled
      ? `<div class="gi-settings-warning" role="alert" data-all-agents-disabled>${escapeHtml(t("settings.agents.allDisabledWarning"))}</div>`
      : "";
  const hint = executorLockedBy
    ? `<p class="gi-settings-hint">${escapeHtml(
        t("settings.env.locked", { env: executorLockedBy }),
      )}</p>`
    : "";
  return sectionHeading(
    t("settings.agents.title"),
    `<div class="gi-agent-list">${rows}</div>
     ${allDisabledBanner}
     <div class="gi-agent-foot" data-env-locked="${escapeHtml(executorLockedBy ?? "")}">
      ${hint}
      <button class="gi-btn gi-settings-secondary" type="button" data-probe>${escapeHtml(t("common.recheck"))}</button>
     </div>`,
  );
}

function formatBytes(value: number): string {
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

/**
 * Resolve the interactive control for a delegated event.
 *
 * `closest()` walks ancestors, so a selector such as `[data-language]` can
 * match a *container* attribute (such as the cockpit root's `data-language`),
 * hijacking every click in the drawer. Every handler must therefore (a) use a
 * control-specific selector and (b) reject any match that lives outside the
 * rendered Settings markup.
 */
function ownControl<T extends HTMLElement = HTMLElement>(
  root: Element,
  target: EventTarget | null,
  selector: string,
): T | null {
  if (!(target instanceof Element)) return null;
  const match = target.closest<T>(selector);
  if (!match || match === root) return null;
  return root.contains(match) ? match : null;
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

export class SettingsView {
  private readonly host: HTMLElement;
  private readonly options: SettingsViewOptions;
  private state: CockpitState | null = null;
  private open = false;
  private signature = "";
  private warnPct = 60;
  private criticalPct = 80;
  private mutating = 0;
  /** Last backend rejection, rendered as an inline alert inside the drawer. */
  private errorMessage = "";
  /** In-DOM reset confirmation timer; never relies on blocking dialogs. */
  private resetTimer: ReturnType<typeof setTimeout> | undefined;
  /** Monotonic token shared by every mutation (and mirrored per owned field). */
  private mutationSequence = 0;
  private readonly fieldGeneration = new Map<
    keyof CockpitUiSettings,
    number
  >();
  private readonly optimistic = new Map<
    keyof CockpitUiSettings,
    { value: unknown; at: number }
  >();
  private readonly unsubscribeLanguage: () => void;
  private readonly uiBuildInfo: CockpitBuildInfo | null;
  private copyState: "idle" | "copied" | "failed" = "idle";
  private copyTimer: ReturnType<typeof setTimeout> | undefined;
  private cleanupBusy = false;
  private cleanupMessage = "";
  private updateCheckBusy = false;
  private upgradeBusy = false;
  private upgradedVersion = "";
  private advancedOpen = false;

  constructor(host: HTMLElement, options: SettingsViewOptions) {
    this.host = host;
    this.options = options;
    this.uiBuildInfo = options.uiBuildInfo !== undefined ? options.uiBuildInfo : getUiBuildInfo();
    this.host.hidden = true;
    this.host.addEventListener("click", (event) => void this.onClick(event));
    this.host.addEventListener("input", (event) => this.onInput(event));
    this.host.addEventListener("change", (event) => void this.onChange(event));
    this.unsubscribeLanguage = onLanguageChange(() => {
      if (!this.open) return;
      this.signature = "";
      this.render();
    });
  }

  dispose(): void {
    this.unsubscribeLanguage();
    this.disarmResetConfirmation();
    if (this.copyTimer !== undefined) {
      clearTimeout(this.copyTimer);
      this.copyTimer = undefined;
    }
  }

  get isOpen(): boolean {
    return this.open;
  }

  show(state: CockpitState | null): void {
    this.open = true;
    this.host.hidden = false;
    this.update(state);
    this.host.querySelector<HTMLElement>("[data-settings-back]")?.focus({ preventScroll: true });
  }

  hide(): void {
    this.open = false;
    this.host.hidden = true;
    this.disarmResetConfirmation();
  }

  toggle(state: CockpitState | null): void {
    if (this.open) this.hide();
    else this.show(state);
  }

  /** Merge guarded settings into an incoming poll without mutating the input. */
  guardState(state: CockpitState | null): CockpitState | null {
    if (!state) return state;
    const now = Date.now();
    const guarded = guardSettingsSnapshot(
      state.settings,
      this.optimistic,
      now,
      SETTINGS_OPTIMISTIC_HOLD_MS,
      this.mutating > 0,
    );
    for (const [field, entry] of this.optimistic) {
      const echoed = JSON.stringify(state.settings[field]) === JSON.stringify(entry.value);
      const expired = this.mutating === 0 && now - entry.at >= SETTINGS_OPTIMISTIC_HOLD_MS;
      if (echoed || expired) this.optimistic.delete(field);
    }
    return guarded === state.settings ? state : { ...state, settings: guarded };
  }

  update(state: CockpitState | null): void {
    this.state = this.guardState(state);
    this.render();
  }

  /** Repaint from the locally authoritative state without consuming the guard. */
  private render(): void {
    if (!this.open) return;
    this.warnPct = this.state?.settings.contextWarnPct ?? this.warnPct;
    this.criticalPct = this.state?.settings.contextCriticalPct ?? this.criticalPct;
    const signature = JSON.stringify({
      settings: this.state?.settings ?? null,
      executors: this.state?.executors ?? null,
      buildInfo: this.state?.buildInfo ?? null,
      doctor: this.state?.doctor ?? null,
      update: this.state?.update ?? null,
      theme: themeLabel(),
      error: this.errorMessage,
      copyState: this.copyState,
      cleanupBusy: this.cleanupBusy,
      cleanupMessage: this.cleanupMessage,
      updateCheckBusy: this.updateCheckBusy,
      upgradeBusy: this.upgradeBusy,
      upgradedVersion: this.upgradedVersion,
    });
    if (signature === this.signature) return;
    this.signature = signature;
    this.host.innerHTML = renderSettingsMarkup(
      this.state,
      this.errorMessage,
      this.uiBuildInfo,
      {
        copyState: this.copyState,
        cleanupBusy: this.cleanupBusy,
        cleanupMessage: this.cleanupMessage,
        updateCheckBusy: this.updateCheckBusy,
        upgradeBusy: this.upgradeBusy,
        upgradedVersion: this.upgradedVersion,
      },
      this.advancedOpen,
    );
    const advanced = this.host.querySelector<HTMLDetailsElement>("[data-settings-advanced]");
    if (advanced) {
      advanced.addEventListener("toggle", () => {
        this.advancedOpen =
          typeof advanced.open === "boolean"
            ? advanced.open
            : advanced.hasAttribute("open");
      });
    }
  }

  /** Mark controls as locally authoritative before the host round-trip. */
  private markOptimistic(patch: Record<string, unknown>): void {
    const at = Date.now();
    for (const [key, value] of Object.entries(patch)) {
      const field = SETTINGS_PATCH_TO_FIELD[key];
      if (!field) continue;
      this.optimistic.set(field, { value, at });
    }
    if (this.state) {
      const settings = { ...this.state.settings };
      for (const [key, value] of Object.entries(patch)) {
        const field = SETTINGS_PATCH_TO_FIELD[key];
        if (!field) continue;
        settings[field] = value as never;
      }
      this.state = { ...this.state, settings };
    }
    this.signature = "";
    this.render();
  }

  private values(): { warn: number; critical: number } {
    const warnInput = this.host.querySelector<HTMLInputElement>('[data-range="warn"]');
    const criticalInput = this.host.querySelector<HTMLInputElement>('[data-range="critical"]');
    return clampContextThresholds(
      Number(warnInput?.value ?? this.warnPct),
      Number(criticalInput?.value ?? this.criticalPct),
    );
  }

  private onInput(event: Event): void {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    const range = target.dataset.range;
    if (!range) return;
    if (range === "warn" || range === "critical") {
      const warnInput = this.host.querySelector<HTMLInputElement>('[data-range="warn"]');
      const criticalInput = this.host.querySelector<HTMLInputElement>('[data-range="critical"]');
      const warnOutput = this.host.querySelector<HTMLElement>('[data-output="warn"]');
      const criticalOutput = this.host.querySelector<HTMLElement>('[data-output="critical"]');
      const raw = Number(target.value);
      if (range === "warn") {
        const nextWarn = Math.min(
          CONTEXT_WARN_MAX,
          Math.max(CONTEXT_WARN_MIN, Math.trunc(Number.isFinite(raw) ? raw : this.warnPct)),
        );
        const rawCritical = Number(criticalInput?.value ?? this.criticalPct);
        const currentCritical = Math.trunc(Number.isFinite(rawCritical) ? rawCritical : this.criticalPct);
        const nextCritical = Math.min(
          CONTEXT_CRITICAL_MAX,
          Math.max(CONTEXT_CRITICAL_MIN, currentCritical, nextWarn + CONTEXT_THRESHOLD_GAP),
        );
        this.warnPct = nextWarn;
        this.criticalPct = nextCritical;
      } else {
        const nextCritical = Math.min(
          CONTEXT_CRITICAL_MAX,
          Math.max(CONTEXT_CRITICAL_MIN, Math.trunc(Number.isFinite(raw) ? raw : this.criticalPct)),
        );
        const rawWarn = Number(warnInput?.value ?? this.warnPct);
        const currentWarn = Math.trunc(Number.isFinite(rawWarn) ? rawWarn : this.warnPct);
        const nextWarn = Math.max(
          CONTEXT_WARN_MIN,
          Math.min(CONTEXT_WARN_MAX, currentWarn, nextCritical - CONTEXT_THRESHOLD_GAP),
        );
        this.warnPct = nextWarn;
        this.criticalPct = nextCritical;
      }
      if (warnInput) warnInput.value = String(this.warnPct);
      if (criticalInput) criticalInput.value = String(this.criticalPct);
      if (warnOutput) warnOutput.textContent = `${this.warnPct}%`;
      if (criticalOutput) criticalOutput.textContent = `${this.criticalPct}%`;
      return;
    }
    const output = this.host.querySelector<HTMLElement>(`[data-output="${range}"]`);
    if (output) output.textContent = range === "ttl-minutes" ? `${target.value}m` : `${target.value}%`;
  }

  /**
   * Surface a failed save instead of silently reverting. The adapter throws the
   * backend's structured message, so the drawer can show *why* it was rejected.
   */
  private reportFailure(error: unknown): void {
    const detail =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : "";
    this.errorMessage = detail;
    this.options.notify?.(
      detail ? t("settings.rejected", { error: detail }) : t("settings.failed"),
    );
  }

  private async persist(patch: Record<string, unknown>, message?: string): Promise<void> {
    if (!this.options.updateSettings) {
      this.options.notify?.(t("settings.failed"));
      return;
    }
    const fields = Object.keys(patch)
      .map((key) => SETTINGS_PATCH_TO_FIELD[key])
      .filter((field): field is keyof CockpitUiSettings => Boolean(field));
    // Snapshot the pre-mutation values so a failed request can restore every
    // control instead of leaving the optimistic value stuck on screen.
    const previous = new Map<keyof CockpitUiSettings, unknown>();
    for (const field of fields) previous.set(field, this.state?.settings[field]);
    const previousLanguage = settingsLanguage(this.state);
    const languageValue = normalizeUiLanguage(patch.language);
    const token = ++this.mutationSequence;
    for (const field of fields) this.fieldGeneration.set(field, token);
    this.errorMessage = "";
    this.markOptimistic(patch);
    if (languageValue) setLanguage(languageValue);
    this.mutating += 1;
    try {
      const result = await this.options.updateSettings(patch);
      let appliedLanguage: UiLanguage | null = null;
      if (result?.settings) {
        const at = Date.now();
        const settings = this.state ? { ...this.state.settings } : null;
        for (const [key, value] of Object.entries(result.settings)) {
          const field = SETTINGS_PATCH_TO_FIELD[key] ?? (key as keyof CockpitUiSettings);
          // A newer mutation owns this field: drop the stale response instead
          // of letting an out-of-order reply overwrite the latest choice.
          const latest = this.fieldGeneration.get(field);
          if (latest !== undefined && latest > token) continue;
          this.optimistic.set(field, { value, at });
          if (settings && field in settings) {
            (settings as Record<string, unknown>)[field] = value;
          }
          if (field === "language") appliedLanguage = normalizeUiLanguage(value);
        }
        if (settings && this.state) this.state = { ...this.state, settings };
      }
      if (languageValue) {
        const finalLanguage = appliedLanguage ?? languageValue;
        const latest = this.fieldGeneration.get("language");
        if (latest === undefined || latest <= token) {
          setLanguage(finalLanguage);
          storeLanguage(finalLanguage);
        }
      }
      this.errorMessage = "";
      // Resolve the toast *after* a language switch is applied so an English
      // selection never leaves a Chinese "saved" message on screen.
      this.options.notify?.(message ?? t("settings.saved"));
    } catch (error) {
      const settings = this.state ? { ...this.state.settings } : null;
      let rollbackLanguage = false;
      for (const field of fields) {
        const latest = this.fieldGeneration.get(field);
        if (latest !== undefined && latest > token) continue;
        this.optimistic.delete(field);
        if (settings && previous.has(field)) {
          (settings as Record<string, unknown>)[field] = previous.get(field);
        }
        if (field === "language") rollbackLanguage = true;
      }
      if (settings && this.state) this.state = { ...this.state, settings };
      if (rollbackLanguage) setLanguage(previousLanguage);
      this.reportFailure(error);
    } finally {
      this.mutating = Math.max(0, this.mutating - 1);
      this.signature = "";
      this.render();
    }
  }

  /**
   * Restore every non-env-locked default through the backend, then repaint
   * from the authoritative response. Language is re-applied because a reset
   * commonly flips it back to `auto`.
   */
  private async resetToDefaults(): Promise<void> {
    const reset = this.options.resetSettings;
    if (!reset) {
      this.options.notify?.(t("settings.failed"));
      return;
    }
    const previousLanguage = settingsLanguage(this.state);
    this.errorMessage = "";
    this.mutating += 1;
    try {
      const result = await reset();
      const state = result?.state ?? null;
      const authoritative = state?.settings ?? null;
      const patch = normalizeSettingsPatch(result?.settings);
      const hasPatch = Object.keys(patch).length > 0;
      if (authoritative === null && !hasPatch) {
        // Nothing authoritative came back. Keeping stale values while saying
        // "Defaults restored" would be a lie; surface a failure instead.
        this.reportFailure(new Error(t("settings.resetNoResult")));
        return;
      }
      if (this.state) {
        const nextSettings: CockpitUiSettings =
          authoritative !== null
            ? { ...authoritative }
            : { ...this.state.settings, ...patch };
        this.state = state
          ? { ...state, settings: nextSettings }
          : { ...this.state, settings: nextSettings };
        this.optimistic.clear();
        const language = normalizeUiLanguage(nextSettings.language);
        if (language) {
          setLanguage(language);
          storeLanguage(language);
        }
      }
      this.errorMessage = "";
      this.signature = "";
      this.render();
      this.options.notify?.(t("settings.reset.done"));
    } catch (error) {
      if (this.state) {
        this.state = {
          ...this.state,
          settings: { ...this.state.settings, language: previousLanguage },
        };
        setLanguage(previousLanguage);
      }
      this.reportFailure(error);
    } finally {
      this.mutating = Math.max(0, this.mutating - 1);
      this.signature = "";
      this.render();
    }
  }

  private disarmResetConfirmation(button?: Element | null): void {
    if (this.resetTimer !== undefined) {
      clearTimeout(this.resetTimer);
      this.resetTimer = undefined;
    }
    const target =
      button ??
      this.host.querySelector<HTMLElement>(
        'button[data-reset-defaults][data-confirming="true"]',
      );
    if (target) {
      target.removeAttribute("data-confirming");
      target.textContent = t("settings.reset.button");
    }
  }

  private armResetConfirmation(button: Element): void {
    this.disarmResetConfirmation(button);
    button.setAttribute("data-confirming", "true");
    button.textContent = t("settings.reset.confirm");
    // Auto-cancel so an abandoned confirmation can never linger on screen.
    this.resetTimer = setTimeout(() => this.disarmResetConfirmation(), 8000);
    const cancelOnEscape = (event: Event): void => {
      const key = (event as KeyboardEvent).key;
      if (key === "Escape") {
        event.stopPropagation();
        this.disarmResetConfirmation(button);
      }
    };
    button.addEventListener("keydown", cancelOnEscape, { once: true });
    button.addEventListener("blur", () => this.disarmResetConfirmation(button), {
      once: true,
    });
  }

  private async writeClipboard(text: string): Promise<boolean> {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall back to textarea selection copy when the Clipboard API is unavailable.
    }
    try {
      if (typeof document !== "undefined" && document.body) {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        const copied = document.execCommand("copy");
        document.body.removeChild(area);
        return copied;
      }
    } catch {
      // No clipboard API available in this host.
    }
    return false;
  }

  private async copyDiagnostics(): Promise<void> {
    const buildInfo = this.state?.buildInfo;
    const report = formatSanitizedDiagnostics(
      this.state?.doctor ?? null,
      buildInfo
        ? {
            version: buildInfo.version,
            git_sha: buildInfo.gitSha,
            built_at: buildInfo.builtAt,
            build_id: buildInfo.buildId,
          }
        : null,
    );
    const copied = await this.writeClipboard(report);
    this.copyState = copied ? "copied" : "failed";
    this.options.notify?.(
      copied
        ? t("settings.environment.copied")
        : t("settings.environment.copyFailed"),
    );
    this.signature = "";
    this.render();
    if (this.copyTimer !== undefined) clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => {
      this.copyState = "idle";
      this.copyTimer = undefined;
      this.signature = "";
      this.render();
    }, 2000);
  }

  private async runCleanup(): Promise<void> {
    if (this.cleanupBusy) return;
    const cleanup = this.options.cleanupStorage;
    if (!cleanup) {
      this.options.notify?.(t("settings.environment.cleanupFailed"));
      return;
    }
    this.cleanupBusy = true;
    this.cleanupMessage = "";
    this.signature = "";
    this.render();
    try {
      const result = await cleanup();
      if (result?.state) {
        this.state = this.guardState(result.state);
      }
      if (result) {
        const preserved =
          (result.errors?.length ?? 0) + (result.skippedWorktrees?.length ?? 0);
        this.cleanupMessage = t(
          result.partial || preserved > 0
            ? "settings.environment.cleanupPartial"
            : "settings.environment.cleanupDone",
          {
            jobs: result.removedJobs,
            worktrees: result.removedWorktrees,
            size: formatBytes(result.reclaimedBytes),
            count: preserved,
          },
        );
        this.options.notify?.(this.cleanupMessage);
      } else {
        this.cleanupMessage = t("settings.environment.cleanupFailed");
        this.options.notify?.(this.cleanupMessage);
      }
    } catch {
      this.cleanupMessage = t("settings.environment.cleanupFailed");
      this.options.notify?.(this.cleanupMessage);
    } finally {
      this.cleanupBusy = false;
      this.signature = "";
      this.render();
    }
  }

  private async onChange(event: Event): Promise<void> {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    const range = target.dataset.range;
    if (range === "warn" || range === "critical") {
      const values = this.values();
      this.warnPct = values.warn;
      this.criticalPct = values.critical;
      // Clamp the two range controls *visibly* before sending, so the saved
      // value never silently jumps on the next authoritative read.
      const warnInput = this.host.querySelector<HTMLInputElement>('[data-range="warn"]');
      const criticalInput = this.host.querySelector<HTMLInputElement>('[data-range="critical"]');
      if (warnInput) warnInput.value = String(values.warn);
      if (criticalInput) criticalInput.value = String(values.critical);
      const warnOutput = this.host.querySelector<HTMLElement>('[data-output="warn"]');
      const criticalOutput = this.host.querySelector<HTMLElement>('[data-output="critical"]');
      if (warnOutput) warnOutput.textContent = `${values.warn}%`;
      if (criticalOutput) criticalOutput.textContent = `${values.critical}%`;
      await this.persist({
        context_warn_pct: values.warn,
        context_critical_pct: values.critical,
      });
      return;
    }
    if (range === "ttl-minutes") {
      const minutes = Math.min(30, Math.max(1, Number(target.value)));
      await this.persist({ ttl_warning_minutes: minutes });
      return;
    }
    if (target.matches("[data-grace-input]")) {
      const seconds = Math.round(
        Math.min(300, Math.max(0, Number(target.value) || 0)),
      );
      target.value = String(seconds);
      this.syncGracePresets(seconds);
      await this.persist({ interjected_wake_grace_sec: seconds });
    }
  }

  private syncGracePresets(seconds: number): void {
    for (const button of this.host.querySelectorAll<HTMLElement>(
      "button[data-grace-preset]",
    )) {
      const active = Number(button.dataset.gracePreset) === seconds;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    }
  }

  private async onClick(event: Event): Promise<void> {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    // Pressing any other control cancels an armed reset confirmation.
    if (!ownControl(this.host, target, "button[data-reset-defaults]")) {
      const armed = this.host.querySelector<HTMLElement>(
        'button[data-reset-defaults][data-confirming="true"]',
      );
      if (armed) this.disarmResetConfirmation(armed);
    }
    if (ownControl(this.host, target, "button[data-settings-back]")) {
      this.hide();
      this.options.onBack?.();
      return;
    }
    const hostRoot = this.host;
    const language = ownControl(hostRoot, target, "button[data-language]");
    if (language?.dataset.language) {
      const value = language.dataset.language as UiLanguage;
      // The persist path applies the language only after the backend accepts
      // it, stores it on success, and rolls it back on failure.
      await this.persist({ language: value });
      return;
    }
    const effort = ownControl(hostRoot, target, "button[data-effort]");
    if (effort?.dataset.effort && effort.dataset.effortValue) {
      const kind = effort.dataset.effort;
      const value = effort.dataset.effortValue;
      if (
        (kind === "dsh" && this.state?.settings.envOverrides?.dshReasoningEffort) ||
        (kind === "explorer" &&
          this.state?.settings.envOverrides?.dshExplorerReasoningEffort)
      ) {
        return;
      }
      for (const button of this.host.querySelectorAll<HTMLElement>(
        `button[data-effort="${kind}"]`,
      )) {
        button.classList.toggle("is-active", button === effort);
        button.setAttribute("aria-checked", String(button === effort));
      }
      await this.persist(
        kind === "explorer"
          ? { dsh_explorer_reasoning_effort: value }
          : { dsh_reasoning_effort: value },
      );
      return;
    }
    const executorToggle = ownControl<HTMLButtonElement>(
      hostRoot,
      target,
      "button[data-executor-toggle]",
    );
    if (executorToggle?.dataset.executorToggle && !executorToggle.disabled) {
      const name = executorToggle.dataset.executorToggle as ExecutorName;
      const currentDisabled = new Set<string>(this.state?.settings.disabledExecutors ?? []);
      if (currentDisabled.has(name)) currentDisabled.delete(name);
      else currentDisabled.add(name);
      const nextDisabled = (["dsh", "claude", "codex", "agy"] as const).filter((item) =>
        currentDisabled.has(item),
      );
      this.options.onSettingChange?.({ disabled_executors: nextDisabled });
      await this.persist({ disabled_executors: nextDisabled });
      return;
    }
    const executor = ownControl<HTMLButtonElement>(
      hostRoot,
      target,
      "button[data-executor]",
    );
    if (executor?.dataset.executor && !executor.disabled) {
      if (this.state?.settings.envOverrides?.defaultExecutor) return;
      await this.persist({ default_executor: executor.dataset.executor });
      return;
    }
    const copy = ownControl(hostRoot, target, "button[data-copy-diagnostics]");
    if (copy) {
      await this.copyDiagnostics();
      return;
    }
    const cleanup = ownControl<HTMLButtonElement>(hostRoot, target, "button[data-cleanup]");
    if (cleanup) {
      if (!cleanup.disabled) await this.runCleanup();
      return;
    }
    const checkUpdateBtn = ownControl<HTMLButtonElement>(
      hostRoot,
      target,
      "button[data-settings-check-update]",
    );
    if (checkUpdateBtn && !checkUpdateBtn.disabled) {
      if (!this.options.checkUpdate || this.updateCheckBusy) return;
      this.updateCheckBusy = true;
      this.signature = "";
      this.render();
      try {
        const update = await this.options.checkUpdate(true);
        if (update && this.state) {
          this.state = { ...this.state, update };
        }
        this.options.notify?.(
          update?.available && update.latestVersion
            ? t("update.settings.available", { version: update.latestVersion })
            : t("update.upToDate"),
        );
      } catch {
        this.options.notify?.(t("settings.failed"));
      } finally {
        this.updateCheckBusy = false;
        this.signature = "";
        this.render();
      }
      return;
    }
    const upgradeBtn = ownControl<HTMLButtonElement>(
      hostRoot,
      target,
      "button[data-settings-upgrade-now]",
    );
    if (upgradeBtn && !upgradeBtn.disabled) {
      if (!this.options.selfUpgrade || this.upgradeBusy) return;
      this.upgradeBusy = true;
      this.signature = "";
      this.render();
      try {
        const result = await this.options.selfUpgrade();
        if (result.ok) {
          this.upgradedVersion =
            result.version || this.state?.update?.latestVersion || "";
        }
      } finally {
        this.upgradeBusy = false;
        this.signature = "";
        this.render();
      }
      return;
    }
    const probe = ownControl(hostRoot, target, "button[data-probe]");
    if (probe) {
      probe.setAttribute("disabled", "");
      probe.textContent = t("settings.probing");
      try {
        const executors = await this.options.probeExecutors?.();
        if (executors && this.state) {
          this.state = { ...this.state, executors };
          this.signature = "";
          this.render();
        }
        this.options.notify?.(t("settings.probed"));
      } catch {
        this.options.notify?.(t("settings.failed"));
      } finally {
        // Always restore the button, even when the probe or a re-render throws.
        const button =
          this.host.querySelector<HTMLElement>("[data-probe]") ?? probe;
        button.removeAttribute("disabled");
        button.textContent = t("common.recheck");
      }
      return;
    }
    const sidebarMode = ownControl<HTMLButtonElement>(
      hostRoot,
      target,
      "button[data-sidebar-mode]",
    );
    if (sidebarMode?.dataset.sidebarMode && !sidebarMode.disabled) {
      const mode = sidebarMode.dataset.sidebarMode;
      const statusLocked = Boolean(this.state?.settings.envOverrides?.sidebarTitleStatus);
      const styleLocked = Boolean(this.state?.settings.envOverrides?.sidebarTitleStyle);
      const currentEnabled = this.state?.settings.sidebarTitleStatus !== false;
      const currentStyle =
        this.state?.settings.sidebarTitleStyle === "symbols" ? "symbols" : "emoji";
      let patch: Record<string, unknown>;
      if (mode === "off") {
        if (statusLocked) return;
        patch = { sidebar_title_status: false };
      } else {
        const nextStyle = mode === "symbols" ? "symbols" : "emoji";
        if (statusLocked && !currentEnabled) return;
        if (styleLocked && nextStyle !== currentStyle) return;
        patch = styleLocked
          ? { sidebar_title_status: true }
          : { sidebar_title_status: true, sidebar_title_style: nextStyle };
      }
      for (const button of this.host.querySelectorAll<HTMLElement>(
        "button[data-sidebar-mode]",
      )) {
        button.classList.toggle("is-active", button === sidebarMode);
        button.setAttribute("aria-checked", String(button === sidebarMode));
      }
      this.options.onSettingChange?.(patch);
      await this.persist(patch);
      return;
    }
    const sidebarStyle = ownControl<HTMLButtonElement>(
      hostRoot,
      target,
      "button[data-sidebar-style]",
    );
    if (sidebarStyle?.dataset.sidebarStyle && !sidebarStyle.disabled) {
      if (this.state?.settings.envOverrides?.sidebarTitleStyle) return;
      const value =
        sidebarStyle.dataset.sidebarStyle === "symbols" ? "symbols" : "emoji";
      for (const button of this.host.querySelectorAll<HTMLElement>(
        "button[data-sidebar-style]",
      )) {
        button.classList.toggle("is-active", button === sidebarStyle);
        button.setAttribute("aria-checked", String(button === sidebarStyle));
      }
      const hint = this.host.querySelector<HTMLElement>("[data-sidebar-hint]");
      if (hint && !this.state?.settings.envOverrides?.sidebarTitleStatus) {
        hint.textContent =
          value === "symbols"
            ? t("settings.sidebar.hintSymbols")
            : t("settings.sidebar.hint");
      }
      this.options.onSettingChange?.({ sidebar_title_style: value });
      await this.persist({ sidebar_title_style: value });
      return;
    }
    const setting = ownControl(hostRoot, target, "button[data-setting]");
    if (setting?.dataset.setting === "sidebar-title") {
      if (
        this.state?.settings.envOverrides?.sidebarTitleStatus ||
        (setting as HTMLButtonElement).disabled
      ) {
        return;
      }
      const enabled = setting.getAttribute("aria-checked") !== "true";
      setting.setAttribute("aria-checked", String(enabled));
      setting.classList.toggle("is-on", enabled);
      const styleLocked = Boolean(this.state?.settings.envOverrides?.sidebarTitleStyle);
      for (const button of this.host.querySelectorAll<HTMLButtonElement>(
        "button[data-sidebar-style]",
      )) {
        button.disabled = !enabled || styleLocked;
      }
      const styleRow = this.host.querySelector<HTMLElement>("[data-sidebar-style-row]");
      if (styleRow) styleRow.hidden = !enabled;
      this.options.onSettingChange?.({ sidebar_title_status: enabled });
      await this.persist({ sidebar_title_status: enabled });
      return;
    }
    if (setting?.dataset.setting === "auto-open-panel") {
      if (
        this.state?.settings.envOverrides?.autoOpenPanel ||
        (setting as HTMLButtonElement).disabled
      ) {
        return;
      }
      const enabled = setting.getAttribute("aria-checked") !== "true";
      setting.setAttribute("aria-checked", String(enabled));
      setting.classList.toggle("is-on", enabled);
      this.options.onSettingChange?.({ auto_open_panel: enabled });
      await this.persist({ auto_open_panel: enabled });
      return;
    }
    if (setting?.dataset.setting === "developer-tools") {
      const enabled = setting.getAttribute("aria-checked") !== "true";
      setting.setAttribute("aria-checked", String(enabled));
      setting.classList.toggle("is-on", enabled);
      this.options.onSettingChange?.({ developer_tools_enabled: enabled });
      await this.persist({ developer_tools_enabled: enabled });
      return;
    }
    if (setting?.dataset.setting === "update-check") {
      if (
        this.state?.settings.envOverrides?.updateCheckEnabled ||
        (setting as HTMLButtonElement).disabled
      ) {
        return;
      }
      const enabled = setting.getAttribute("aria-checked") !== "true";
      setting.setAttribute("aria-checked", String(enabled));
      setting.classList.toggle("is-on", enabled);
      this.options.onSettingChange?.({ update_check_enabled: enabled });
      await this.persist({ update_check_enabled: enabled });
      return;
    }
    if (setting?.dataset.setting === "ttl") {
      const enabled = setting.getAttribute("aria-checked") !== "true";
      setting.setAttribute("aria-checked", String(enabled));
      setting.classList.toggle("is-on", enabled);
      const range = this.host.querySelector<HTMLInputElement>('[data-range="ttl-minutes"]');
      if (range) range.disabled = !enabled;
      const row = this.host.querySelector<HTMLElement>("[data-ttl-minutes-row]");
      if (row) row.hidden = !enabled;
      await this.persist({ ttl_warning_enabled: enabled });
      return;
    }
    if (setting?.dataset.setting === "strict-delegate") {
      if (this.state?.settings.envOverrides?.strictDelegate) return;
      const enabled = setting.getAttribute("aria-checked") !== "true";
      setting.setAttribute("aria-checked", String(enabled));
      setting.classList.toggle("is-on", enabled);
      await this.persist({ strict_delegate: enabled });
      return;
    }
    if (setting?.dataset.setting === "poll-guard") {
      if (this.state?.settings.envOverrides?.pollGuardEnabled) return;
      const enabled = setting.getAttribute("aria-checked") !== "true";
      setting.setAttribute("aria-checked", String(enabled));
      setting.classList.toggle("is-on", enabled);
      await this.persist({ poll_guard_enabled: enabled });
      return;
    }
    if (setting?.dataset.setting === "interjected-auto") {
      const enabled = setting.getAttribute("aria-checked") !== "true";
      setting.setAttribute("aria-checked", String(enabled));
      setting.classList.toggle("is-on", enabled);
      const group = this.host.querySelector<HTMLElement>("[data-grace-group]");
      if (group) group.hidden = !enabled;
      const label = this.host.querySelector<HTMLElement>(
        "[data-interjected-mode-label]",
      );
      if (label) {
        label.textContent = t(
          enabled
            ? "settings.interjected.modeAuto"
            : "settings.interjected.modeManual",
        );
      }
      await this.persist({
        interjected_wake_mode: enabled ? "auto_after_grace" : "manual",
      });
      return;
    }
    const activationBtn = ownControl(
      hostRoot,
      target,
      "button[data-session-activation-mode]",
    );
    if (activationBtn?.dataset.sessionActivationMode) {
      if (
        this.state?.settings.envOverrides?.sessionActivationMode ||
        (activationBtn as HTMLButtonElement).disabled
      ) {
        return;
      }
      const value =
        activationBtn.dataset.sessionActivationMode === "always_on"
          ? "always_on"
          : "opt_in";
      for (const button of this.host.querySelectorAll<HTMLElement>(
        "button[data-session-activation-mode]",
      )) {
        button.classList.toggle("is-active", button === activationBtn);
        button.setAttribute("aria-checked", String(button === activationBtn));
      }
      const hint = this.host.querySelector<HTMLElement>("[data-session-activation-hint]");
      if (hint) hint.textContent = t(`settings.guards.activation.hint.${value}`);
      await this.persist({ session_activation_mode: value });
      return;
    }
    const interjectedMode = ownControl(
      hostRoot,
      target,
      "button[data-interjected-mode]",
    );
    if (interjectedMode?.dataset.interjectedMode) {
      const value =
        interjectedMode.dataset.interjectedMode === "manual"
          ? "manual"
          : "auto_after_grace";
      for (const button of this.host.querySelectorAll<HTMLElement>(
        "button[data-interjected-mode]",
      )) {
        button.classList.toggle("is-active", button === interjectedMode);
        button.setAttribute("aria-checked", String(button === interjectedMode));
      }
      const group = this.host.querySelector<HTMLElement>("[data-grace-group]");
      if (group) group.hidden = value === "manual";
      await this.persist({ interjected_wake_mode: value });
      return;
    }
    const preset = ownControl(hostRoot, target, "button[data-grace-preset]");
    if (preset?.dataset.gracePreset) {
      const seconds = Math.round(
        Math.min(300, Math.max(0, Number(preset.dataset.gracePreset) || 0)),
      );
      this.syncGracePresets(seconds);
      await this.persist({ interjected_wake_grace_sec: seconds });
      return;
    }
    const reset = ownControl(hostRoot, target, "button[data-reset-defaults]");
    if (reset) {
      // Pure in-DOM two-step confirmation. No `window.confirm`: sandboxed
      // iframes/webviews may throw SecurityError or silently return false,
      // which can block Reset forever.
      if (reset.getAttribute("data-confirming") !== "true") {
        this.armResetConfirmation(reset);
        return;
      }
      this.disarmResetConfirmation(reset);
      await this.resetToDefaults();
      return;
    }
  }
}
