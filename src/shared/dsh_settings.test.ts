import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_DSH_REASONING_EFFORT,
  DEFAULT_UNIFIED_SETTINGS,
  normalizeDshReasoningEffort,
  readUnifiedSettings,
  resolveDshReasoningEffort,
} from "./settings";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
}

test("dsh reasoning efforts are env-only and default to inherit for every role", () => {
  const state = tmp("brawn-dsh-settings-");
  const plugins = tmp("brawn-dsh-plugins-");
  try {
    assert.equal(DEFAULT_DSH_REASONING_EFFORT, "inherit");
    assert.equal("dsh_reasoning_effort" in DEFAULT_UNIFIED_SETTINGS, false);
    assert.equal(
      "dsh_explorer_reasoning_effort" in DEFAULT_UNIFIED_SETTINGS,
      false,
    );
    const settings = readUnifiedSettings(state, { env: {}, pluginRoot: plugins });
    assert.equal("dsh_reasoning_effort" in settings, false);
    assert.equal(resolveDshReasoningEffort("implementer", {}), "inherit");
    assert.equal(resolveDshReasoningEffort("explorer", {}), "inherit");
  } finally {
    cleanup(state, plugins);
  }
});

test("env overrides drive resolveDshReasoningEffort and ignore malformed values", () => {
  assert.equal(
    resolveDshReasoningEffort("implementer", {
      BRAWN_DSH_REASONING_EFFORT: "max",
      BRAWN_DSH_EXPLORER_REASONING_EFFORT: "low",
    }),
    "max",
  );
  assert.equal(
    resolveDshReasoningEffort("explorer", {
      BRAWN_DSH_REASONING_EFFORT: "max",
      BRAWN_DSH_EXPLORER_REASONING_EFFORT: "low",
    }),
    "low",
  );
  assert.equal(
    resolveDshReasoningEffort("implementer", {
      BRAWN_DSH_REASONING_EFFORT: "ultra",
    }),
    "inherit",
  );
  assert.equal(
    resolveDshReasoningEffort("explorer", {
      BRAWN_DSH_REASONING_EFFORT: "high",
      BRAWN_DSH_EXPLORER_REASONING_EFFORT: "inherit",
    }),
    "high",
  );
  assert.equal(
    resolveDshReasoningEffort("tester", {
      BRAWN_DSH_REASONING_EFFORT: "inherit",
      BRAWN_DSH_EXPLORER_REASONING_EFFORT: "max",
    }),
    "inherit",
  );
  assert.equal(normalizeDshReasoningEffort(" MAX "), "max");
  assert.equal(normalizeDshReasoningEffort("inherit"), "inherit");
  assert.equal(normalizeDshReasoningEffort("off"), null);
});
