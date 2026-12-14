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

test("settings omit DSH Reasoning Effort UI in both EN and ZH", () => {
  setLanguage("en");
  const en = renderSettingsMarkup(stateWithEffort("low", "max"));
  assert.doesNotMatch(en, /DSH Reasoning Effort/);
  assert.doesNotMatch(en, /data-effort="dsh"/);
  assert.doesNotMatch(en, /data-effort="explorer"/);

  setLanguage("zh");
  const zh = renderSettingsMarkup(stateWithEffort("inherit", "high"));
  assert.doesNotMatch(zh, /DSH 推理强度/);
  assert.doesNotMatch(zh, /data-effort=/);
});

test("settings patch normalization keeps backwards-compatible mapping for effort keys", () => {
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
