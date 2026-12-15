/** @jsxImportSource preact */
/**
 * Preact sections for the Orchestration group: session activation mode,
 * local executor roster, guard switches, and DSH reasoning effort controls.
 */

import { Fragment, type VNode } from "preact";
import { t } from "../../i18n";
import type { CockpitState, CockpitUiSettings } from "../../cockpit/contract/types";
import { SettingsSection } from "./shared";

export function SessionActivationSection({
  settings,
}: {
  settings: CockpitUiSettings;
}): VNode {
  const activationLocked = settings.envOverrides?.sessionActivationMode;
  const activationMode =
    settings.sessionActivationMode === "always_on" ? "always_on" : "opt_in";
  return (
    <SettingsSection title={t("settings.guards.activation.title")}>
      <div
        class="gi-seg-control"
        role="radiogroup"
        data-env-locked={activationLocked ?? ""}
      >
        {(["opt_in", "always_on"] as const).map((value) => {
          const active = activationMode === value;
          const locked = Boolean(activationLocked);
          return (
            <button
              key={value}
              class={`gi-seg-btn${active ? " is-active" : ""}`}
              type="button"
              role="radio"
              aria-checked={active ? "true" : "false"}
              aria-disabled={locked ? "true" : "false"}
              data-session-activation-mode={value}
              disabled={locked}
            >
              {t(`settings.guards.activation.${value}`)}
            </button>
          );
        })}
      </div>
      {activationLocked ? (
        <p class="gi-settings-hint" data-session-activation-hint={true}>
          {t("settings.env.locked", { env: activationLocked })}
        </p>
      ) : null}
    </SettingsSection>
  );
}

function GuardRow({
  guardKey,
  label,
  enabled,
  lockedBy,
  hint,
}: {
  guardKey: string;
  label: string;
  enabled: boolean;
  lockedBy: string | undefined;
  hint?: string;
}): VNode {
  return (
    <Fragment>
      <div class="gi-settings-line gi-settings-guard" data-guard-row={guardKey}>
        <span>{label}</span>
        <button
          class={`gi-switch${enabled ? " is-on" : ""}`}
          type="button"
          role="switch"
          aria-checked={enabled ? "true" : "false"}
          data-setting={guardKey}
          aria-label={label}
          disabled={Boolean(lockedBy)}
        >
          <span />
        </button>
      </div>
      {hint ? (
        <p class="gi-settings-hint" data-guard-hint={guardKey}>
          {hint}
        </p>
      ) : null}
      {lockedBy ? (
        <p class="gi-settings-hint">
          {t("settings.env.locked", { env: lockedBy })}
        </p>
      ) : null}
    </Fragment>
  );
}

export function GuardsSection({
  settings,
}: {
  settings: CockpitUiSettings;
}): VNode {
  const strictLocked = settings.envOverrides?.strictDelegate;
  return (
    <SettingsSection title={t("settings.guards.title")}>
      <div class="gi-settings-guards">
        <GuardRow
          guardKey="strict-delegate"
          label={t("settings.guards.strict")}
          enabled={settings.strictDelegate !== false}
          lockedBy={strictLocked}
          hint={t("settings.guards.strictHint")}
        />
      </div>
    </SettingsSection>
  );
}

const DSH_EFFORT_LEVELS: ReadonlyArray<{
  value: "inherit" | "low" | "high" | "max";
  key: string;
}> = [
  { value: "inherit", key: "settings.dsh.inherit" },
  { value: "low", key: "settings.dsh.low" },
  { value: "high", key: "settings.dsh.high" },
  { value: "max", key: "settings.dsh.max" },
];

function DshEffortRow({
  kind,
  labelKey,
  selected,
  lockedBy,
}: {
  kind: "dsh" | "explorer";
  labelKey: string;
  selected: string;
  lockedBy: string | undefined;
}): VNode {
  const label = t(labelKey);
  return (
    <Fragment>
      <div class="gi-settings-line gi-settings-effort" data-effort-row={kind}>
        <span>{label}</span>
        <div class="gi-seg-control" role="radiogroup" aria-label={label}>
          {DSH_EFFORT_LEVELS.map((level) => {
            const active = selected === level.value;
            return (
              <button
                key={level.value}
                class={`gi-seg-btn${active ? " is-active" : ""}`}
                type="button"
                role="radio"
                aria-checked={active ? "true" : "false"}
                data-effort={kind}
                data-effort-value={level.value}
                disabled={Boolean(lockedBy)}
              >
                {t(level.key)}
              </button>
            );
          })}
        </div>
      </div>
      {lockedBy ? (
        <p class="gi-settings-hint" data-effort-lock={kind}>
          {t("settings.env.locked", { env: lockedBy })}
        </p>
      ) : null}
    </Fragment>
  );
}

export function DshEffortSection({
  settings,
}: {
  settings: CockpitUiSettings;
}): VNode {
  const baseLocked = settings.envOverrides?.dshReasoningEffort;
  const explorerLocked = settings.envOverrides?.dshExplorerReasoningEffort;
  return (
    <SettingsSection title={t("settings.dsh.title")}>
      <div class="gi-settings-efforts">
        <DshEffortRow
          kind="dsh"
          labelKey="settings.dsh.base"
          selected={settings.dshReasoningEffort ?? "inherit"}
          lockedBy={baseLocked}
        />
        <DshEffortRow
          kind="explorer"
          labelKey="settings.dsh.explorer"
          selected={settings.dshExplorerReasoningEffort ?? "inherit"}
          lockedBy={explorerLocked}
        />
      </div>
    </SettingsSection>
  );
}

export function AgentsSection({ state }: { state: CockpitState }): VNode {
  const executorLockedBy = state.settings.envOverrides?.defaultExecutor;
  const disabledSet = new Set<string>(state.settings.disabledExecutors ?? []);
  const executors: CockpitState["executors"] =
    state.executors.length > 0
      ? state.executors
      : (["dsh", "claude", "codex", "agy"] as const).map((name) => ({
          name,
          available: false,
          path: "",
          version: "",
          isDefault: name === state.settings.defaultExecutor,
        }));

  const availableExecutors = executors.filter((executor) => executor.available);
  const enabledAvailableCount = availableExecutors.filter(
    (executor) => !disabledSet.has(executor.name),
  ).length;
  const allExecutorsDisabled = executors.every((executor) =>
    disabledSet.has(executor.name),
  );
  const showAllDisabled =
    (availableExecutors.length > 0 && enabledAvailableCount === 0) ||
    allExecutorsDisabled;

  return (
    <SettingsSection title={t("settings.agents.title")}>
      <div class="gi-agent-list">
        {executors.map((executor) => {
          const isDisabled = disabledSet.has(executor.name);
          const isEnabled = !isDisabled;
          const needsSetup =
            executor.available &&
            isEnabled &&
            executor.readiness === "needs_setup";
          const defaulted =
            executor.name === state.settings.defaultExecutor && isEnabled;
          const label =
            executor.name === "dsh"
              ? "DSH"
              : executor.name === "claude"
                ? "Claude Code"
                : executor.name === "codex"
                  ? "Codex"
                  : executor.name === "agy"
                    ? "Antigravity CLI"
                    : executor.name;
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

          return (
            <Fragment key={executor.name}>
              <div
                class={`gi-agent-row${executor.available ? "" : " is-missing"}${isDisabled ? " is-disabled" : ""}${needsSetup ? " is-needs-setup" : ""}`}
                data-executor-row={executor.name}
              >
                <span class={`gi-agent-dot${dotClass}`} aria-hidden="true" />
                <span class="gi-agent-name">{label}</span>
                <span class={`gi-badge${badgeClass}`}>{badgeText}</span>
                <span class="gi-agent-version mono">
                  {executor.version
                    ? `${t("settings.agents.version")} ${executor.version}`
                    : ""}
                </span>
                {defaulted ? (
                  <span
                    class="gi-agent-default is-active"
                    data-executor-active={executor.name}
                    title={t("settings.agents.defaultActive")}
                    aria-label={t("settings.agents.defaultActive")}
                  >
                    {t("settings.agents.defaultActive")}
                  </span>
                ) : (
                  <button
                    class="gi-agent-default is-action"
                    type="button"
                    data-executor={executor.name}
                    disabled={!(executor.available && isEnabled && !executorLockedBy)}
                    aria-pressed="false"
                  >
                    {t("settings.agents.setDefault")}
                  </button>
                )}
                <button
                  class={`gi-switch${isEnabled ? " is-on" : ""}`}
                  type="button"
                  role="switch"
                  aria-checked={isEnabled ? "true" : "false"}
                  data-executor-toggle={executor.name}
                  aria-label={t("settings.agents.toggleAria", { name: label })}
                >
                  <span />
                </button>
              </div>
              {setupHint ? (
                <p
                  class="gi-agent-setup-hint"
                  data-executor-setup-hint={executor.name}
                  data-readiness-reason={setupReason}
                >
                  {setupHint}
                </p>
              ) : null}
            </Fragment>
          );
        })}
      </div>
      {showAllDisabled ? (
        <div
          class="gi-settings-warning"
          role="alert"
          data-all-agents-disabled={true}
        >
          {t("settings.agents.allDisabledWarning")}
        </div>
      ) : null}
      <div class="gi-agent-foot" data-env-locked={executorLockedBy ?? ""}>
        {executorLockedBy ? (
          <p class="gi-settings-hint">
            {t("settings.env.locked", { env: executorLockedBy })}
          </p>
        ) : null}
        <button class="gi-btn gi-settings-secondary" type="button" data-probe={true}>
          {t("common.recheck")}
        </button>
      </div>
    </SettingsSection>
  );
}
