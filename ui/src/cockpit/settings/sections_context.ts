/**
 * Settings sections for the Context group: context threshold sliders and
 * prompt-cache TTL warning controls.
 */

import { h, renderVNodeToHtml } from "../../components/vnodeHtml";
import {
  ContextSection,
  TtlSection,
} from "../../components/settings/ContextSections";
import type { CockpitUiSettings } from "../cockpitContract";

export function renderContextSection(settings: CockpitUiSettings): string {
  return renderVNodeToHtml(h(ContextSection, { settings }));
}

export function renderTtlSection(settings: CockpitUiSettings): string {
  return renderVNodeToHtml(h(TtlSection, { settings }));
}
