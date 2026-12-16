import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_INTERJECTED_WAKE_GRACE_SEC,
  DEFAULT_INTERJECTED_WAKE_MODE,
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  resetUnifiedSettings,
  resolveInterjectedWakeGraceSec,
  updateUnifiedSettings,
} from "./settings";

function tmp(prefix = "brawn-settings-interjected-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function writeConfig(stateDir: string, patch: Record<string, unknown>): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify(patch, null, 2),
    "utf8",
  );
}

test("interjected wake defaults to auto_after_grace with a 15s grace window", () => {
  assert.equal(DEFAULT_INTERJECTED_WAKE_MODE, "auto_after_grace");
  assert.equal(DEFAULT_INTERJECTED_WAKE_GRACE_SEC, 15);
  assert.equal("interjected_wake_mode" in DEFAULT_UNIFIED_SETTINGS, false);
  assert.equal("interjected_wake_grace_sec" in DEFAULT_UNIFIED_SETTINGS, false);
  assert.equal(resolveInterjectedWakeGraceSec({}), 15);
});

test("BRAWN_INTERJECTED_WAKE_GRACE_SEC env override is clamped to 0..300 and truncated", () => {
  assert.equal(
    resolveInterjectedWakeGraceSec({ BRAWN_INTERJECTED_WAKE_GRACE_SEC: "45" }),
    45,
  );
  assert.equal(
    resolveInterjectedWakeGraceSec({ BRAWN_INTERJECTED_WAKE_GRACE_SEC: "999" }),
    300,
  );
  assert.equal(
    resolveInterjectedWakeGraceSec({ BRAWN_INTERJECTED_WAKE_GRACE_SEC: "-12.7" }),
    0,
  );
  assert.equal(
    resolveInterjectedWakeGraceSec({ BRAWN_INTERJECTED_WAKE_GRACE_SEC: "12.9" }),
    12,
  );
  assert.equal(
    resolveInterjectedWakeGraceSec({ BRAWN_INTERJECTED_WAKE_GRACE_SEC: "bogus" }),
    15,
  );
});

test("legacy interjected wake keys in config.json are preserved on disk and ignored on read/patch/reset", () => {
  const stateDir = tmp();
  try {
    writeConfig(stateDir, {
      keep_me: 42,
      interjected_wake_mode: "manual",
      interjected_wake_grace_sec: 240,
    });
    const read = readUnifiedSettings(stateDir, { env: {}, pluginRoot: stateDir });
    assert.equal("interjected_wake_mode" in read, false);
    assert.equal("interjected_wake_grace_sec" in read, false);

    // Patching legacy keys is a clean no-op (never throws or corrupts disk).
    updateUnifiedSettings(
      stateDir,
      { interjected_wake_mode: "whenever", interjected_wake_grace_sec: 999 },
      { env: {}, pluginRoot: stateDir },
    );
    assert.equal(readConfig(stateDir).interjected_wake_mode, "manual");
    assert.equal(readConfig(stateDir).interjected_wake_grace_sec, 240);

    resetUnifiedSettings(stateDir, { env: {}, pluginRoot: stateDir });
    assert.equal(readConfig(stateDir).keep_me, 42, "unknown keys are preserved");
    assert.equal(readConfig(stateDir).interjected_wake_mode, "manual");
  } finally {
    cleanup(stateDir);
  }
});
