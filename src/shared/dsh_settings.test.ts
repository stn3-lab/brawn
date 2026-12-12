import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_UNIFIED_SETTINGS,
  normalizeDshReasoningEffort,
  readUnifiedSettings,
  resetUnifiedSettings,
  resolveDshReasoningEffort,
  updateUnifiedSettings,
} from "./settings";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
}

test("dsh reasoning efforts default to inherit for every role", () => {
  const state = tmp("geminiron-dsh-settings-");
  const plugins = tmp("geminiron-dsh-plugins-");
  try {
    assert.equal(DEFAULT_UNIFIED_SETTINGS.dsh_reasoning_effort, "inherit");
    assert.equal(
      DEFAULT_UNIFIED_SETTINGS.dsh_explorer_reasoning_effort,
      "inherit",
    );
    const settings = readUnifiedSettings(state, { env: {}, pluginRoot: plugins });
    assert.equal(settings.dsh_reasoning_effort, "inherit");
    assert.equal(settings.dsh_explorer_reasoning_effort, "inherit");
    assert.equal(resolveDshReasoningEffort(settings, "implementer"), "inherit");
    assert.equal(resolveDshReasoningEffort(settings, "explorer"), "inherit");
  } finally {
    cleanup(state, plugins);
  }
});

test("dsh reasoning efforts validate strictly and persist", () => {
  const state = tmp("geminiron-dsh-settings-");
  const plugins = tmp("geminiron-dsh-plugins-");
  try {
    const updated = updateUnifiedSettings(
      state,
      {
        dsh_reasoning_effort: "low",
        dsh_explorer_reasoning_effort: "max",
      },
      { env: {}, pluginRoot: plugins },
    );
    assert.equal(updated.dsh_reasoning_effort, "low");
    assert.equal(updated.dsh_explorer_reasoning_effort, "max");

    for (const key of [
      "dsh_reasoning_effort",
      "dsh_explorer_reasoning_effort",
    ]) {
      assert.throws(
        () =>
          updateUnifiedSettings(state, { [key]: "medium" }, { env: {} }),
        /Expected one of \["inherit","low","high","max"\]/,
      );
      assert.throws(
        () => updateUnifiedSettings(state, { [key]: 2 }, { env: {} }),
        /Invalid dsh/,
      );
    }

    const reset = resetUnifiedSettings(state, { env: {}, pluginRoot: plugins });
    assert.equal(reset.dsh_reasoning_effort, "inherit");
    assert.equal(reset.dsh_explorer_reasoning_effort, "inherit");
  } finally {
    cleanup(state, plugins);
  }
});

test("env overrides win over persisted dsh effort and surface as locks", () => {
  const state = tmp("geminiron-dsh-settings-");
  const plugins = tmp("geminiron-dsh-plugins-");
  try {
    updateUnifiedSettings(
      state,
      {
        dsh_reasoning_effort: "low",
        dsh_explorer_reasoning_effort: "high",
      },
      { env: {}, pluginRoot: plugins },
    );
    const settings = readUnifiedSettings(state, {
      env: {
        GEMINIRON_DSH_REASONING_EFFORT: "max",
        GEMINIRON_DSH_EXPLORER_REASONING_EFFORT: "low",
      },
      pluginRoot: plugins,
    });
    assert.equal(settings.dsh_reasoning_effort, "max");
    assert.equal(settings.dsh_explorer_reasoning_effort, "low");
    assert.equal(
      settings.env_overrides.dsh_reasoning_effort,
      "GEMINIRON_DSH_REASONING_EFFORT",
    );
    assert.equal(
      settings.env_overrides.dsh_explorer_reasoning_effort,
      "GEMINIRON_DSH_EXPLORER_REASONING_EFFORT",
    );

    // A malformed env value is ignored; the persisted value still wins.
    const malformed = readUnifiedSettings(state, {
      env: {
        GEMINIRON_DSH_REASONING_EFFORT: "ultra",
        GEMINIRON_DSH_EXPLORER_REASONING_EFFORT: "inherit",
      },
      pluginRoot: plugins,
    });
    assert.equal(malformed.dsh_reasoning_effort, "low");
    assert.equal(malformed.dsh_explorer_reasoning_effort, "inherit");
    assert.equal(malformed.env_overrides.dsh_reasoning_effort, undefined);
  } finally {
    cleanup(state, plugins);
  }
});

test("explorer effort falls back to the general dsh effort unless explicitly set", () => {
  assert.equal(
    resolveDshReasoningEffort(
      { dsh_reasoning_effort: "high", dsh_explorer_reasoning_effort: "inherit" },
      "explorer",
    ),
    "high",
  );
  assert.equal(
    resolveDshReasoningEffort(
      { dsh_reasoning_effort: "high", dsh_explorer_reasoning_effort: "low" },
      "explorer",
    ),
    "low",
  );
  assert.equal(
    resolveDshReasoningEffort(
      { dsh_reasoning_effort: "high", dsh_explorer_reasoning_effort: "low" },
      "implementer",
    ),
    "high",
  );
  assert.equal(
    resolveDshReasoningEffort(
      { dsh_reasoning_effort: "inherit", dsh_explorer_reasoning_effort: "max" },
      "tester",
    ),
    "inherit",
  );
  assert.equal(normalizeDshReasoningEffort(" MAX "), "max");
  assert.equal(normalizeDshReasoningEffort("inherit"), "inherit");
  assert.equal(normalizeDshReasoningEffort("off"), null);
});
