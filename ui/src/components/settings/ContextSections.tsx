/** @jsxImportSource preact */
/**
 * Preact sections for the Context group: context threshold sliders and
 * prompt-cache TTL warning controls.
 */

import type { VNode } from "preact";
import { t } from "../../i18n";
import type { CockpitUiSettings } from "../../cockpit/contract/types";
import { SettingsSection } from "./shared";

export function ContextSection({
  settings,
}: {
  settings: CockpitUiSettings;
}): VNode {
  return (
    <SettingsSection title={t("settings.context.title")}>
      <div class="gi-range-row">
        <label for="gi-warn-pct">{t("settings.context.warn")}</label>
        <input
          id="gi-warn-pct"
          type="range"
          min={30}
          max={90}
          step={1}
          value={settings.contextWarnPct}
          data-range="warn"
        />
        <output class="mono" data-output="warn">
          {`${settings.contextWarnPct}%`}
        </output>
      </div>
      <div class="gi-range-row">
        <label for="gi-critical-pct">{t("settings.context.critical")}</label>
        <input
          id="gi-critical-pct"
          type="range"
          min={40}
          max={98}
          step={1}
          value={settings.contextCriticalPct}
          data-range="critical"
        />
        <output class="mono" data-output="critical">
          {`${settings.contextCriticalPct}%`}
        </output>
      </div>
    </SettingsSection>
  );
}

export function TtlSection({
  settings,
}: {
  settings: CockpitUiSettings;
}): VNode {
  const enabled = settings.ttlWarningEnabled;
  return (
    <SettingsSection title={t("settings.ttl.title")}>
      <div class="gi-settings-line">
        <span>{t("settings.ttl.enable")}</span>
        <button
          class={`gi-switch${enabled ? " is-on" : ""}`}
          type="button"
          role="switch"
          aria-checked={enabled ? "true" : "false"}
          data-setting="ttl"
        >
          <span />
        </button>
      </div>
      <div
        class="gi-range-row"
        data-ttl-minutes-row={true}
        hidden={!enabled}
      >
        <label for="gi-ttl-minutes">{t("settings.ttl.minutes")}</label>
        <input
          id="gi-ttl-minutes"
          type="range"
          min={1}
          max={30}
          step={1}
          value={settings.ttlWarningMinutes}
          data-range="ttl-minutes"
          disabled={!enabled}
        />
        <output class="mono" data-output="ttl-minutes">
          {`${settings.ttlWarningMinutes}m`}
        </output>
      </div>
    </SettingsSection>
  );
}
