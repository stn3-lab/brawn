/**
 * Star Map onboarding cards: first-run welcome card, 0-agent guidance card,
 * and dismissible legacy-geminiron migration banner.
 */

import { t } from "../../i18n";
import type { CockpitState } from "../cockpitContract";
import { esc } from "./markup";

export interface OnboardingRenderOptions {
  onboardingDismissedLocal: boolean;
  legacyBannerDismissedLocal: boolean;
  recheckBusy: boolean;
}

export function renderOnboardingMarkup(
  state: CockpitState,
  options: OnboardingRenderOptions,
): string {
  const onboarding = state.onboarding ?? {
    needed: false,
    completedAt: null,
    legacyGeminironDetected: false,
  };
  const hasTasks = state.nodes.some((node) => node.id !== "brain");
  const noAgents =
    state.executors.length > 0 &&
    state.executors.every((executor) => !executor.available);
  const availableExecutors = state.executors.filter((executor) => executor.available);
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
    !noAgents &&
    onboarding.needed === true &&
    !options.onboardingDismissedLocal &&
    !hasTasks &&
    hasAnyAvailable;
  const showLegacyBanner =
    onboarding.legacyGeminironDetected === true &&
    !options.legacyBannerDismissedLocal;

  const parts: string[] = [];

  if (showLegacyBanner) {
    parts.push(
      `<div class="gi-onboarding-banner" data-legacy-geminiron-banner role="status">
          <span class="gi-onboarding-banner-text">${esc(t("onboarding.legacyGeminiron"))}</span>
          <button class="gi-onboarding-banner-close" type="button" data-onboarding-act="dismiss-legacy" aria-label="${esc(t("onboarding.dismissNotice"))}" title="${esc(t("onboarding.dismissNotice"))}">×</button>
        </div>`,
    );
  }

  if (noAgents) {
    const cliChips = (["dsh", "claude", "codex", "agy"] as const)
      .map(
        (cli) =>
          `<span class="gi-onboarding-chip is-unavailable mono" data-onboarding-cli="${esc(cli)}">${esc(cli)}</span>`,
      )
      .join("");
    const busyAttr = options.recheckBusy ? " disabled" : "";
    const recheckLabel = options.recheckBusy
      ? t("onboarding.rechecking")
      : t("onboarding.recheck");
    parts.push(
      `<section class="gi-onboarding-card is-no-agents" data-onboarding-no-agents aria-label="${esc(t("onboarding.noAgentsTitle"))}">
          <div class="gi-onboarding-title">${esc(t("onboarding.noAgentsTitle"))}</div>
          <p class="gi-onboarding-guide">${esc(t("onboarding.noAgentsHint"))}</p>
          <div class="gi-onboarding-chips">${cliChips}</div>
          <div class="gi-onboarding-actions">
            <button class="gi-btn is-primary gi-onboarding-btn" type="button" data-onboarding-act="recheck"${busyAttr}>${esc(recheckLabel)}</button>
          </div>
        </section>`,
    );
  } else if (showWelcome) {
    const defaultName = state.settings.defaultExecutor || "dsh";
    const detectedList =
      availableExecutors.length > 0
        ? availableExecutors.map((executor) => ({
            name: executor.name,
            isDefault: executor.isDefault || executor.name === defaultName,
          }))
        : (["dsh", "claude", "codex", "agy"] as const)
            .filter((name) => state.capabilities[name] === true)
            .map((name) => ({ name, isDefault: name === defaultName }));
    const agentChips = detectedList
      .map((agent) => {
        const badge = agent.isDefault
          ? ` <em class="gi-onboarding-default">${esc(t("onboarding.defaultBadge"))}</em>`
          : "";
        return `<span class="gi-onboarding-chip${agent.isDefault ? " is-default" : ""} mono" data-onboarding-agent="${esc(agent.name)}"${agent.isDefault ? ' data-agent-default="true"' : ""}>${esc(agent.name)}${badge}</span>`;
      })
      .join("");
    parts.push(
      `<section class="gi-onboarding-card" data-onboarding-card aria-label="${esc(t("onboarding.welcomeTitle"))}">
          <p class="gi-onboarding-guide">${esc(t("onboarding.guide"))}</p>
          ${agentChips ? `<div class="gi-onboarding-chips">${agentChips}</div>` : ""}
          <div class="gi-onboarding-actions">
            <button class="gi-btn quiet gi-onboarding-btn" type="button" data-onboarding-act="copy-starter">${esc(t("onboarding.copyStarter"))}</button>
            <button class="gi-btn quiet gi-onboarding-btn" type="button" data-onboarding-act="open-settings">${esc(t("onboarding.manageAgents"))}</button>
            <button class="gi-btn is-primary gi-onboarding-btn" type="button" data-onboarding-act="dismiss-onboarding">${esc(t("onboarding.gotIt"))}</button>
          </div>
        </section>`,
    );
  }

  return parts.join("");
}
