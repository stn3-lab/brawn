import { afterEach, test } from "vitest";
import assert from "node:assert/strict";

import { setLanguage } from "../i18n";
import { normalizeSettings, normalizeSettingsPatch } from "./contract/settings";
import { emptyState } from "./cockpitView";
import { SETTINGS_PATCH_TO_FIELD } from "./settingsView";
import { renderSettingsHtml } from "../../../tests/helpers/happyDom";
import type { CockpitState } from "./contract/types";

afterEach(() => {
  setLanguage("auto");
});

function stateWithPanel(enabled: boolean): CockpitState {
  const base = emptyState();
  return {
    ...base,
    settings: { ...base.settings, autoOpenPanel: enabled },
  } as CockpitState;
}

test("settings render the compact auto_open_panel toggle", () => {
  setLanguage("en");
  const enabled = renderSettingsHtml(stateWithPanel(true));
  assert.match(enabled, /Auto-open Cockpit/);
  assert.match(enabled, /data-setting="auto-open-panel"/);
  assert.match(enabled, /aria-checked="true" data-setting="auto-open-panel"/);
  // The old sidecar/browser explanatory hint paragraphs were removed.
  assert.doesNotMatch(enabled, /Antigravity Sidecar mode/);
  assert.doesNotMatch(enabled, /Standalone browser mode/);

  const disabled = renderSettingsHtml(stateWithPanel(false));
  assert.match(disabled, /aria-checked="false" data-setting="auto-open-panel"/);

  setLanguage("zh");
  const zh = renderSettingsHtml(stateWithPanel(true));
  assert.match(zh, /自动打开驾驶舱/);
  assert.doesNotMatch(zh, /独立浏览器模式/);
});

test("auto_open_panel env lock disables the toggle and names the variable", () => {
  setLanguage("en");
  const state = stateWithPanel(true);
  state.settings.envOverrides = {
    ...state.settings.envOverrides,
    autoOpenPanel: "BRAWN_AUTO_OPEN_PANEL",
  };
  const markup = renderSettingsHtml(state);
  assert.match(markup, /BRAWN_AUTO_OPEN_PANEL/);
  assert.match(markup, /data-setting="auto-open-panel" aria-label="[^"]*" disabled/);
});

test("auto_open_panel normalizes from snake_case settings", () => {
  const base = emptyState();
  const normalized = normalizeSettings(
    { settings: { auto_open_panel: false } },
    base.context,
  );
  assert.equal(normalized.autoOpenPanel, false);
  assert.equal(
    normalizeSettings({ settings: {} }, base.context).autoOpenPanel,
    true,
  );
  assert.equal(SETTINGS_PATCH_TO_FIELD.auto_open_panel, "autoOpenPanel");
  assert.deepEqual(normalizeSettingsPatch({ auto_open_panel: false }), {
    autoOpenPanel: false,
  });
  assert.deepEqual(normalizeSettingsPatch({ auto_open_panel: "nope" }), {});
  assert.deepEqual(
    normalizeSettingsPatch({ auto_open_panel: false }).autoOpenPanel,
    false,
  );
});

test("dsh effort UI stays omitted even when env overrides are present", () => {
  setLanguage("en");
  const state = stateWithPanel(true);
  state.settings.envOverrides = {
    ...state.settings.envOverrides,
    dshReasoningEffort: "BRAWN_DSH_REASONING_EFFORT",
    dshExplorerReasoningEffort: "BRAWN_DSH_EXPLORER_REASONING_EFFORT",
  };
  const markup = renderSettingsHtml(state);
  assert.ok(!markup.includes('data-effort-lock="dsh"'));
  assert.ok(!markup.includes('data-effort-lock="explorer"'));
  assert.ok(!markup.includes('data-effort="dsh"'));
});
