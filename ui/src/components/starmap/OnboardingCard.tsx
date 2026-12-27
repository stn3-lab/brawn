/** @jsxImportSource preact */
/**
 * Preact component for Star Map onboarding cards: first-run welcome card and
 * 0-agent guidance card.
 */

import type { VNode } from "preact";
import {
  normalizeHostId,
  resolveHostId,
  type CockpitState,
} from "../../cockpit/cockpitContract";
import { t } from "../../i18n";

export function onboardingCopyKeys(hostId?: string | null): {
  guide: string;
  starterPrompt: string;
  starterCopyFailed: string;
} {
  const normalized = normalizeHostId(hostId);
  if (normalized === "codex") {
    return {
      guide: "onboarding.guideCodex",
      starterPrompt: "onboarding.starterPromptCodex",
      starterCopyFailed: "onboarding.starterCopyFailedCodex",
    };
  }
  if (!normalized || normalized === "agy") {
    return {
      guide: "onboarding.guide",
      starterPrompt: "onboarding.starterPrompt",
      starterCopyFailed: "onboarding.starterCopyFailed",
    };
  }
  return {
    guide: "onboarding.guideGeneric",
    starterPrompt: "onboarding.starterPromptGeneric",
    starterCopyFailed: "onboarding.starterCopyFailedGeneric",
  };
}

export type OnboardingAction =
  | "recheck"
  | "copy-starter"
  | "open-settings"
  | "dismiss-onboarding";

export interface OnboardingCardProps {
  state: CockpitState;
  onboardingDismissedLocal: boolean;
  recheckBusy: boolean;
  onAction?: (action: OnboardingAction) => void;
}

export type OnboardingViewModel =
  | { kind: "none" }
  | { kind: "no-agents"; recheckBusy: boolean }
  | {
      kind: "welcome";
      agents: Array<{ name: string; isDefault: boolean }>;
    };

export function resolveOnboardingView(
  state: CockpitState,
  options: {
    onboardingDismissedLocal: boolean;
    recheckBusy: boolean;
  },
): OnboardingViewModel {
  const onboarding = state.onboarding ?? {
    needed: false,
    completedAt: null,
  };
  const hasTasks = state.nodes.some((node) => node.id !== "brain");
  const noAgents =
    state.executors.length > 0 &&
    state.executors.every((executor) => !executor.available);
  if (noAgents) {
    return { kind: "no-agents", recheckBusy: options.recheckBusy };
  }

  const availableExecutors = state.executors.filter(
    (executor) => executor.available,
  );
  const hasAnyAvailable =
    state.executors.length > 0
      ? availableExecutors.length > 0
      : Boolean(
          state.capabilities.dsh ||
            state.capabilities.claude ||
            state.capabilities.codex ||
            state.capabilities.agy,
        );
  const showWelcome =
    onboarding.needed === true &&
    !options.onboardingDismissedLocal &&
    !hasTasks &&
    hasAnyAvailable;

  if (!showWelcome) {
    return { kind: "none" };
  }

  const defaultName = state.settings.defaultExecutor || "dsh";
  const agents =
    availableExecutors.length > 0
      ? availableExecutors.map((executor) => ({
          name: executor.name,
          isDefault: executor.isDefault || executor.name === defaultName,
        }))
      : (["dsh", "claude", "codex", "agy"] as const)
          .filter((name) => state.capabilities[name] === true)
          .map((name) => ({ name, isDefault: name === defaultName }));

  return { kind: "welcome", agents };
}

export function OnboardingCard({
  state,
  onboardingDismissedLocal,
  recheckBusy,
  onAction,
}: OnboardingCardProps): VNode | null {
  const view = resolveOnboardingView(state, {
    onboardingDismissedLocal,
    recheckBusy,
  });

  if (view.kind === "none") return null;

  const fire = (event: Event, action: OnboardingAction): void => {
    event.preventDefault();
    event.stopPropagation();
    onAction?.(action);
  };

  if (view.kind === "no-agents") {
    return (
      <section
        class="gi-onboarding-card is-no-agents"
        data-onboarding-no-agents={true}
        aria-label={t("onboarding.noAgentsTitle")}
      >
        <div class="gi-onboarding-title">{t("onboarding.noAgentsTitle")}</div>
        <p class="gi-onboarding-guide">{t("onboarding.noAgentsHint")}</p>
        <div class="gi-onboarding-chips">
          {(["dsh", "claude", "codex", "agy"] as const).map((cli) => (
            <span
              key={cli}
              class="gi-onboarding-chip is-unavailable mono"
              data-onboarding-cli={cli}
            >
              {cli}
            </span>
          ))}
        </div>
        <div class="gi-onboarding-actions">
          <button
            class="gi-btn is-primary gi-onboarding-btn"
            type="button"
            data-onboarding-act="recheck"
            disabled={view.recheckBusy}
            onClick={(event) => fire(event, "recheck")}
          >
            {view.recheckBusy
              ? t("onboarding.rechecking")
              : t("onboarding.recheck")}
          </button>
        </div>
      </section>
    );
  }

  const hostId = resolveHostId(state);
  const copyKeys = onboardingCopyKeys(hostId);

  return (
    <section
      class="gi-onboarding-card"
      data-onboarding-card={true}
      data-onboarding-host={hostId}
      aria-label={t("onboarding.welcomeTitle")}
    >
      <p class="gi-onboarding-guide">{t(copyKeys.guide)}</p>
      {view.agents.length > 0 ? (
        <div class="gi-onboarding-chips">
          {view.agents.map((agent) => (
            <span
              key={agent.name}
              class={`gi-onboarding-chip${agent.isDefault ? " is-default" : ""} mono`}
              data-onboarding-agent={agent.name}
              data-agent-default={agent.isDefault ? "true" : undefined}
            >
              {agent.name}
              {agent.isDefault ? (
                <>
                  {" "}
                  <em class="gi-onboarding-default">
                    {t("onboarding.defaultBadge")}
                  </em>
                </>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
      <div class="gi-onboarding-actions">
        <button
          class="gi-btn quiet gi-onboarding-btn"
          type="button"
          data-onboarding-act="copy-starter"
          onClick={(event) => fire(event, "copy-starter")}
        >
          {t("onboarding.copyStarter")}
        </button>
        <button
          class="gi-btn quiet gi-onboarding-btn"
          type="button"
          data-onboarding-act="open-settings"
          onClick={(event) => fire(event, "open-settings")}
        >
          {t("onboarding.manageAgents")}
        </button>
        <button
          class="gi-btn is-primary gi-onboarding-btn"
          type="button"
          data-onboarding-act="dismiss-onboarding"
          onClick={(event) => fire(event, "dismiss-onboarding")}
        >
          {t("onboarding.gotIt")}
        </button>
      </div>
    </section>
  );
}
