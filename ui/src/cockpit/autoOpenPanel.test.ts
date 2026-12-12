import { afterEach, test } from "vitest";
import assert from "node:assert/strict";

import { setLanguage } from "../i18n";
import { normalizeSettings, normalizeSettingsPatch } from "./contract/settings";
import { emptyState } from "./cockpitView";
import { renderSettingsMarkup, SETTINGS_PATCH_TO_FIELD } from "./settingsView";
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

test("settings render the auto_open_panel toggle with both modes explained", () => {
  setLanguage("en");
  const enabled = renderSettingsMarkup(stateWithPanel(true));
  assert.match(enabled, /Auto-open Cockpit/);
  assert.match(enabled, /data-setting="auto-open-panel"/);
  assert.match(enabled, /aria-checked="true" data-setting="auto-open-panel"/);
  assert.match(enabled, /sidecar:\/\/geminiron\/cockpit\//);
  assert.match(enabled, /Antigravity Sidecar mode/);
  assert.match(enabled, /Standalone browser mode/);

  const disabled = renderSettingsMarkup(stateWithPanel(false));
  assert.match(disabled, /aria-checked="false" data-setting="auto-open-panel"/);

  setLanguage("zh");
  const zh = renderSettingsMarkup(stateWithPanel(true));
  assert.match(zh, /自动打开驾驶舱/);
  assert.match(zh, /独立浏览器模式/);
});

test("auto_open_panel env lock disables the toggle and names the variable", () => {
  setLanguage("en");
  const state = stateWithPanel(true);
  state.settings.envOverrides = {
    ...state.settings.envOverrides,
    autoOpenPanel: "GEMINIRON_AUTO_OPEN_PANEL",
  };
  const markup = renderSettingsMarkup(state);
  assert.match(markup, /GEMINIRON_AUTO_OPEN_PANEL/);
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

test("dsh effort rows show their own env-lock hints", () => {
  setLanguage("en");
  const state = stateWithPanel(true);
  state.settings.envOverrides = {
    ...state.settings.envOverrides,
    dshReasoningEffort: "GEMINIRON_DSH_REASONING_EFFORT",
    dshExplorerReasoningEffort: "GEMINIRON_DSH_EXPLORER_REASONING_EFFORT",
  };
  const markup = renderSettingsMarkup(state);
  assert.match(markup, /data-effort-lock="dsh">[^<]*GEMINIRON_DSH_REASONING_EFFORT/);
  assert.match(
    markup,
    /data-effort-lock="explorer">[^<]*GEMINIRON_DSH_EXPLORER_REASONING_EFFORT/,
  );
});

test("only the locked dsh row carries a hint", () => {
  setLanguage("en");
  const state = stateWithPanel(true);
  state.settings.envOverrides = {
    ...state.settings.envOverrides,
    dshExplorerReasoningEffort: "GEMINIRON_DSH_EXPLORER_REASONING_EFFORT",
  };
  const markup = renderSettingsMarkup(state);
  assert.ok(!markup.includes('data-effort-lock="dsh"'));
  assert.match(
    markup,
    /data-effort-lock="explorer">[^<]*GEMINIRON_DSH_EXPLORER_REASONING_EFFORT/,
  );
});
