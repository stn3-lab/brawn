/** @jsxImportSource preact */
/**
 * Preact sections for the Orchestration group: default session mode and
 * slim local executor roster.
 */

import { Fragment, type VNode } from "preact";
import { t } from "../../i18n";
import { normalizeHostId } from "../../cockpit/contract/settings";
import type {
  CockpitState,
  CockpitUiSettings,
  ExecutorName,
} from "../../cockpit/contract/types";
import { SettingsSection } from "./shared";

export function SessionActivationSection({
  settings,
  hostId = "agy",
  supportsHookInjection = true,
  onSelectActivationMode,
}: {
  settings: CockpitUiSettings;
  hostId?: string;
  supportsHookInjection?: boolean;
  onSelectActivationMode?: (mode: "opt_in" | "always_on") => void;
}): VNode {
  const activationLocked = settings.envOverrides?.sessionActivationMode;
  const activationMode =
    settings.sessionActivationMode === "always_on" ? "always_on" : "opt_in";
  const noHooksHintKey =
    normalizeHostId(hostId) === "codex"
      ? "settings.guards.activation.hint.codexNoHooks"
      : "settings.guards.activation.hint.noHooks";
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
              onClick={() => {
                if (!locked) onSelectActivationMode?.(value);
              }}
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
      ) : !supportsHookInjection ? (
        <p class="gi-settings-hint" data-session-activation-hint={true}>
          {t(noHooksHintKey)}
        </p>
      ) : null}
    </SettingsSection>
  );
}

export function AgentsSection({
  state,
  probing = false,
  onSelectDefaultExecutor,
  onToggleExecutor,
  onProbeExecutors,
}: {
  state: CockpitState;
  probing?: boolean;
  onSelectDefaultExecutor?: (name: ExecutorName) => void;
  onToggleExecutor?: (name: ExecutorName) => void;
  onProbeExecutors?: () => void;
}): VNode {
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
          // Only show a status badge when attention is needed (disabled,
          // needs setup, or unavailable). Healthy available rows rely on the
          // green dot alone to stay visually calm and single-line.
          const statusBadge: { cls: string; text: string } | null = isDisabled
            ? { cls: " is-disabled", text: t("settings.agents.disabled") }
            : needsSetup
              ? { cls: " is-warn", text: t("settings.agents.needsSetup") }
              : !executor.available
                ? { cls: " is-muted", text: t("settings.agents.unavailable") }
                : null;
          const setupReason = executor.readinessReason ?? "missing_api_key";
          const setupHint = needsSetup
            ? setupReason === "desktop_account_only"
              ? t("settings.agents.hint.desktopAccountOnly")
              : t("settings.agents.hint.missingApiKey")
            : "";
          const rowTooltip = executor.version
            ? `${label} · ${executor.version}`
            : label;

          return (
            <Fragment key={executor.name}>
              <div
                class={`gi-agent-row${executor.available ? "" : " is-missing"}${isDisabled ? " is-disabled" : ""}${needsSetup ? " is-needs-setup" : ""}`}
                data-executor-row={executor.name}
                title={rowTooltip}
              >
                <span class={`gi-agent-dot${dotClass}`} aria-hidden="true" />
                <span class="gi-agent-meta">
                  <span class="gi-agent-name">{label}</span>
                  {statusBadge ? (
                    <span class={`gi-badge${statusBadge.cls}`}>
                      {statusBadge.text}
                    </span>
                  ) : null}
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
                    onClick={() => {
                      if (executor.available && isEnabled && !executorLockedBy) {
                        onSelectDefaultExecutor?.(executor.name as ExecutorName);
                      }
                    }}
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
                  onClick={() => onToggleExecutor?.(executor.name as ExecutorName)}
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
        <button
          class="gi-btn gi-settings-secondary"
          type="button"
          data-probe={true}
          disabled={probing}
          onClick={() => {
            if (!probing) onProbeExecutors?.();
          }}
        >
          {probing ? t("settings.probing") : t("common.recheck")}
        </button>
      </div>
    </SettingsSection>
  );
}
