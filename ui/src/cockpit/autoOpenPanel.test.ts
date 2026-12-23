import { afterEach, test } from "vitest";
import assert from "node:assert/strict";

import { setLanguage } from "../i18n";
import { normalizeSettings, normalizeSettingsPatch } from "./contract/settings";
import { emptyState } from "./cockpitContract";
import { SETTINGS_PATCH_TO_FIELD } from "./settings/markup";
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

test("auto_open_panel toggle and hints stay omitted from lean Settings UI", () => {
  setLanguage("en");
  const en = renderSettingsHtml(stateWithPanel(true));
  assert.doesNotMatch(en, /Auto-open Cockpit/);
  assert.doesNotMatch(en, /data-setting="auto-open-panel"/);
  assert.doesNotMatch(en, /Antigravity Sidecar mode/);
  assert.doesNotMatch(en, /Standalone browser mode/);

  setLanguage("zh");
  const zh = renderSettingsHtml(stateWithPanel(false));
  assert.doesNotMatch(zh, /自动打开驾驶舱/);
  assert.doesNotMatch(zh, /data-setting="auto-open-panel"/);
  assert.doesNotMatch(zh, /独立浏览器模式/);
});

test("auto_open_panel env override stays omitted from Settings UI", () => {
  setLanguage("en");
  const state = stateWithPanel(true);
  state.settings.envOverrides = {
    ...state.settings.envOverrides,
    autoOpenPanel: "BRAWN_AUTO_OPEN_PANEL",
  };
  const markup = renderSettingsHtml(state);
  assert.doesNotMatch(markup, /BRAWN_AUTO_OPEN_PANEL/);
  assert.doesNotMatch(markup, /data-setting="auto-open-panel"/);
});

test("auto_open_panel is ignored by lean settings normalization and patches", () => {
  const base = emptyState();
  const normalized = normalizeSettings(
    { settings: { auto_open_panel: false } },
    base.context,
  );
  assert.equal(normalized.autoOpenPanel, undefined);
  assert.equal(SETTINGS_PATCH_TO_FIELD.auto_open_panel, undefined);
  assert.deepEqual(normalizeSettingsPatch({ auto_open_panel: false }), {});
  assert.deepEqual(normalizeSettingsPatch({ auto_open_panel: "nope" }), {});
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
