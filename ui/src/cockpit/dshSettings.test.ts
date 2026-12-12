import { afterEach, test } from "vitest";
import assert from "node:assert/strict";

import { normalizeSettingsPatch } from "./contract/settings";
import { emptyState } from "./cockpitView";
import { renderSettingsMarkup, SETTINGS_PATCH_TO_FIELD } from "./settingsView";
import { setLanguage } from "../i18n";
import type { CockpitState } from "./contract/types";

afterEach(() => {
  setLanguage("auto");
});

function stateWithEffort(
  effort: "inherit" | "low" | "high" | "max",
  explorer: "inherit" | "low" | "high" | "max",
): CockpitState {
  const base = emptyState();
  return {
    ...base,
    settings: {
      ...base.settings,
      dshReasoningEffort: effort,
      dshExplorerReasoningEffort: explorer,
    },
  } as CockpitState;
}

test("settings render both dsh effort controls in EN and ZH", () => {
  setLanguage("en");
  const en = renderSettingsMarkup(stateWithEffort("low", "max"));
  assert.match(en, /DSH Reasoning Effort/);
  assert.match(en, /Default jobs/);
  assert.match(en, /Explorer jobs/);
  assert.match(en, /data-effort="dsh"/);
  assert.match(en, /data-effort="explorer"/);
  assert.match(en, /aria-checked="true" data-effort="dsh" data-effort-value="low"/);
  assert.match(
    en,
    /aria-checked="true" data-effort="explorer" data-effort-value="max"/,
  );
  assert.match(en, /data-effort-value="inherit"/);

  setLanguage("zh");
  const zh = renderSettingsMarkup(stateWithEffort("inherit", "high"));
  assert.match(zh, /DSH 推理强度/);
  assert.match(zh, /跟随默认/);
  assert.match(zh, /最高/);
});

test("settings lock labels come from the env override map", () => {
  setLanguage("en");
  const state = stateWithEffort("low", "high");
  state.settings.envOverrides = {
    ...state.settings.envOverrides,
    dshReasoningEffort: "GEMINIRON_DSH_REASONING_EFFORT",
  };
  const markup = renderSettingsMarkup(state);
  assert.match(markup, /GEMINIRON_DSH_REASONING_EFFORT/);
  assert.match(markup, /data-effort="dsh" data-effort-value="inherit" disabled/);
});

test("settings patch normalization maps both effort keys", () => {
  assert.equal(SETTINGS_PATCH_TO_FIELD.dsh_reasoning_effort, "dshReasoningEffort");
  assert.equal(
    SETTINGS_PATCH_TO_FIELD.dsh_explorer_reasoning_effort,
    "dshExplorerReasoningEffort",
  );
  const patch = normalizeSettingsPatch({
    dsh_reasoning_effort: "low",
    dsh_explorer_reasoning_effort: "max",
  });
  assert.equal(patch.dshReasoningEffort, "low");
  assert.equal(patch.dshExplorerReasoningEffort, "max");
  assert.deepEqual(normalizeSettingsPatch({ dsh_reasoning_effort: "off" }), {});
});
