/**
 * Settings sections for the Context group: context threshold sliders and
 * prompt-cache TTL warning controls.
 */

import { t } from "../../i18n";
import { escapeHtml } from "../../format";
import type { CockpitUiSettings } from "../cockpitContract";
import { sectionHeading } from "./sections_orchestration";

export function renderContextSection(settings: CockpitUiSettings): string {
  return sectionHeading(
    t("settings.context.title"),
    `<div class="gi-range-row">
      <label for="gi-warn-pct">${escapeHtml(t("settings.context.warn"))}</label>
      <input id="gi-warn-pct" type="range" min="30" max="90" step="1" value="${settings.contextWarnPct}" data-range="warn" />
      <output class="mono" data-output="warn">${settings.contextWarnPct}%</output>
    </div>
    <div class="gi-range-row">
      <label for="gi-critical-pct">${escapeHtml(t("settings.context.critical"))}</label>
      <input id="gi-critical-pct" type="range" min="40" max="98" step="1" value="${settings.contextCriticalPct}" data-range="critical" />
      <output class="mono" data-output="critical">${settings.contextCriticalPct}%</output>
    </div>`,
  );
}

export function renderTtlSection(settings: CockpitUiSettings): string {
  return sectionHeading(
    t("settings.ttl.title"),
    `<div class="gi-settings-line">
      <span>${escapeHtml(t("settings.ttl.enable"))}</span>
      <button class="gi-switch${settings.ttlWarningEnabled ? " is-on" : ""}" type="button" role="switch" aria-checked="${settings.ttlWarningEnabled}" data-setting="ttl"><span></span></button>
    </div>
    <div class="gi-range-row" data-ttl-minutes-row${settings.ttlWarningEnabled ? "" : " hidden"}>
      <label for="gi-ttl-minutes">${escapeHtml(t("settings.ttl.minutes"))}</label>
      <input id="gi-ttl-minutes" type="range" min="1" max="30" step="1" value="${settings.ttlWarningMinutes}" data-range="ttl-minutes" ${settings.ttlWarningEnabled ? "" : "disabled"} />
      <output class="mono" data-output="ttl-minutes">${settings.ttlWarningMinutes}m</output>
    </div>`,
  );
}
