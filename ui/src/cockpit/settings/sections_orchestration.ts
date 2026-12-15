/**
 * Settings sections for the Orchestration group: session activation mode,
 * local executor roster, guard switches, and DSH reasoning effort controls.
 */

import { h, renderVNodeToHtml } from "../../components/vnodeHtml";
import {
  AgentsSection,
  DshEffortSection,
  GuardsSection,
  SessionActivationSection,
} from "../../components/settings/OrchestrationSections";
import type { CockpitState, CockpitUiSettings } from "../cockpitContract";

export function renderSessionActivationSection(settings: CockpitUiSettings): string {
  return renderVNodeToHtml(h(SessionActivationSection, { settings }));
}

export function renderGuardsSection(settings: CockpitUiSettings): string {
  return renderVNodeToHtml(h(GuardsSection, { settings }));
}

export function renderDshEffortSection(settings: CockpitUiSettings): string {
  return renderVNodeToHtml(h(DshEffortSection, { settings }));
}

export function renderAgentsSection(state: CockpitState): string {
  return renderVNodeToHtml(h(AgentsSection, { state }));
}
