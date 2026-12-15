/**
 * Settings sections for the Orchestration group: session activation mode,
 * local executor roster, guard switches, and DSH reasoning effort controls.
 */

import { t } from "../../i18n";
import { escapeHtml } from "../../format";
import type { CockpitState, CockpitUiSettings } from "../cockpitContract";

export function sectionHeading(title: string, body: string, extra = ""): string {
  return `<section class="gi-settings-section">${extra}<div class="gi-settings-section-head"><h3>${escapeHtml(title)}</h3></div>${body}</section>`;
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
