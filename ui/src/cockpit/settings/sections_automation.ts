/**
 * Settings sections for the Automation group: auto-open side panel,
 * interjected auto-return controls, and sidebar title status indicators.
 */

import { h, renderVNodeToHtml } from "../../components/vnodeHtml";
import {
  AutoOpenPanelSection,
  InterjectedSection,
  SidebarTitleSection,
} from "../../components/settings/AutomationSections";
import type { CockpitUiSettings } from "../cockpitContract";

export { INTERJECTED_GRACE_PRESETS } from "../../components/settings/shared";

export function renderInterjectedSection(settings: CockpitUiSettings): string {
  return renderVNodeToHtml(h(InterjectedSection, { settings }));
}

export function renderAutoOpenPanelSection(
  settings: CockpitUiSettings,
  supportsSidecar = true,
): string {
  return renderVNodeToHtml(
    h(AutoOpenPanelSection, { settings, supportsSidecar }),
  );
}

export function renderSidebarTitleSection(settings: CockpitUiSettings): string {
  return renderVNodeToHtml(h(SidebarTitleSection, { settings }));
}
