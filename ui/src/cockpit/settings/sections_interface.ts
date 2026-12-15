/**
 * Settings sections for the Interface group: language, developer tools,
 * update checks, environment diagnostics/cleanup, and reset defaults.
 */

import { h, renderVNodeToHtml } from "../../components/vnodeHtml";
import {
  DeveloperSection,
  EnvironmentSection,
  LanguageSection,
  ResetSection,
  UpdateSection,
} from "../../components/settings/InterfaceSections";
import type { EnvironmentCardState } from "../../components/settings/shared";
import type { CockpitState, CockpitUiSettings } from "../cockpitContract";

export { formatBytes, type EnvironmentCardState } from "../../components/settings/shared";

export function renderResetSection(): string {
  return renderVNodeToHtml(h(ResetSection, null));
}

export function renderUpdateSection(
  state: CockpitState,
  card: EnvironmentCardState = {},
  supportsSidecar = true,
): string {
  return renderVNodeToHtml(h(UpdateSection, { state, card, supportsSidecar }));
}

export function renderEnvironmentSection(
  state: CockpitState,
  card: EnvironmentCardState = {},
): string {
  return renderVNodeToHtml(h(EnvironmentSection, { state, card }));
}

export function renderDeveloperSection(settings: CockpitUiSettings): string {
  return renderVNodeToHtml(h(DeveloperSection, { settings }));
}

export function renderLanguageSection(settings: CockpitUiSettings): string {
  return renderVNodeToHtml(h(LanguageSection, { settings }));
}
