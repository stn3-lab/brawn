import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  resetUnifiedSettings,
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

test("interjected wake settings default to Plan A with a 15s grace window", () => {
  const stateDir = tmp();
  try {
    const settings = readUnifiedSettings(stateDir, { env: {}, pluginRoot: stateDir });
    assert.equal(settings.interjected_wake_mode, "auto_after_grace");
    assert.equal(settings.interjected_wake_grace_sec, 15);
    assert.equal(DEFAULT_UNIFIED_SETTINGS.interjected_wake_mode, "auto_after_grace");
    assert.equal(DEFAULT_UNIFIED_SETTINGS.interjected_wake_grace_sec, 15);
  } finally {
    cleanup(stateDir);
  }
});

test("interjected wake settings persist atomically and are read back", () => {
  const stateDir = tmp();
  try {
    const settings = updateUnifiedSettings(
      stateDir,
      {
        interjected_wake_mode: "manual",
        interjected_wake_grace_sec: 45,
      },
      { env: {}, pluginRoot: stateDir },
    );
    assert.equal(settings.interjected_wake_mode, "manual");
    assert.equal(settings.interjected_wake_grace_sec, 45);

    const persisted = readConfig(stateDir);
    assert.equal(persisted.interjected_wake_mode, "manual");
    assert.equal(persisted.interjected_wake_grace_sec, 45);
    assert.equal(
      readUnifiedSettings(stateDir, { env: {}, pluginRoot: stateDir })
        .interjected_wake_grace_sec,
      45,
    );
  } finally {
    cleanup(stateDir);
  }
});

test("persisted grace seconds are clamped to 0..300 and truncated on read", () => {
  const stateDir = tmp();
  try {
    writeConfig(stateDir, {
      interjected_wake_mode: "AUTO_AFTER_GRACE",
      interjected_wake_grace_sec: 999,
    });
    let settings = readUnifiedSettings(stateDir, { env: {}, pluginRoot: stateDir });
    assert.equal(settings.interjected_wake_mode, "auto_after_grace");
    assert.equal(settings.interjected_wake_grace_sec, 300);

    writeConfig(stateDir, { interjected_wake_grace_sec: -12.7 });
    settings = readUnifiedSettings(stateDir, { env: {}, pluginRoot: stateDir });
    assert.equal(settings.interjected_wake_grace_sec, 0);

    writeConfig(stateDir, { interjected_wake_grace_sec: 12.9 });
    settings = readUnifiedSettings(stateDir, { env: {}, pluginRoot: stateDir });
    assert.equal(settings.interjected_wake_grace_sec, 12);

    writeConfig(stateDir, { interjected_wake_mode: "sometimes" });
    settings = readUnifiedSettings(stateDir, { env: {}, pluginRoot: stateDir });
    assert.equal(settings.interjected_wake_mode, "auto_after_grace");
  } finally {
    cleanup(stateDir);
  }
});

test("update validates the interjected mode and grace range strictly", () => {
  const stateDir = tmp();
  try {
    assert.throws(
      () =>
        updateUnifiedSettings(
          stateDir,
          { interjected_wake_mode: "whenever" },
          { env: {}, pluginRoot: stateDir },
        ),
      /Invalid interjected wake mode/,
    );
    assert.throws(
      () =>
        updateUnifiedSettings(
          stateDir,
          { interjected_wake_grace_sec: 301 },
          { env: {}, pluginRoot: stateDir },
        ),
      /between 0 and 300/,
    );
    assert.throws(
      () =>
        updateUnifiedSettings(
          stateDir,
          { interjected_wake_grace_sec: 12.5 },
          { env: {}, pluginRoot: stateDir },
        ),
      /must be an integer/,
    );
    assert.throws(
      () =>
        updateUnifiedSettings(
          stateDir,
          { interjected_wake_grace_sec: "15" as unknown as number },
          { env: {}, pluginRoot: stateDir },
        ),
      /must be a finite number/,
    );
    assert.equal(readUnifiedSettings(stateDir, { env: {}, pluginRoot: stateDir })
      .interjected_wake_mode, "auto_after_grace");
  } finally {
    cleanup(stateDir);
  }
});

test("reset restores the Plan A defaults for interjected wake settings", () => {
  const stateDir = tmp();
  try {
    writeConfig(stateDir, { keep_me: 42 });
    updateUnifiedSettings(
      stateDir,
      {
        interjected_wake_mode: "manual",
        interjected_wake_grace_sec: 240,
      },
      { env: {}, pluginRoot: stateDir },
    );
    const reset = resetUnifiedSettings(stateDir, { env: {}, pluginRoot: stateDir });
    assert.equal(reset.interjected_wake_mode, "auto_after_grace");
    assert.equal(reset.interjected_wake_grace_sec, 15);
    assert.equal(readConfig(stateDir).keep_me, 42, "unknown keys are preserved");
  } finally {
    cleanup(stateDir);
  }
});
