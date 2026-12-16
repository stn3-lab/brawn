/**
 * Star Map onboarding card mount adapter and structural signature helper.
 */

import {
  OnboardingCard,
  resolveOnboardingView,
  type OnboardingAction,
} from "../../components/starmap/OnboardingCard";
import { h, mountComponent } from "../../components/vnodeHtml";
import { t } from "../../i18n";
import type { CockpitState } from "../cockpitContract";

export interface OnboardingRenderOptions {
  onboardingDismissedLocal: boolean;
  recheckBusy: boolean;
}

export function onboardingSignature(
  state: CockpitState,
  options: OnboardingRenderOptions,
): string {
  const view = resolveOnboardingView(state, options);
  if (view.kind === "none") return "";
  return JSON.stringify([
    view,
    t("onboarding.welcomeTitle"),
    t("onboarding.noAgentsTitle"),
  ]);
}

export function mountOnboardingCard(
  container: HTMLElement,
  state: CockpitState,
  options: OnboardingRenderOptions,
  onAction: (action: OnboardingAction) => void,
): () => void {
  return mountComponent(
    h(OnboardingCard, {
      state,
      onboardingDismissedLocal: options.onboardingDismissedLocal,
      recheckBusy: options.recheckBusy,
      onAction,
    }),
    container,
  );
}
