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
  resolveAutoOpenPanel,
  settingsEnvOverrides,
  updateUnifiedSettings,
  validateSettingsPatch,
} from "./settings";

function tmp(prefix = "geminiron-auto-panel-settings-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("auto_open_panel defaults to true", () => {
  const dir = tmp();
  try {
    assert.equal(DEFAULT_UNIFIED_SETTINGS.auto_open_panel, true);
    const settings = readUnifiedSettings(dir, { env: {} });
    assert.equal(settings.auto_open_panel, true);
    assert.equal(resolveAutoOpenPanel(dir, { env: {} }), true);
    assert.deepEqual(settings.env_overrides, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto_open_panel validates strictly and persists booleans only", () => {
  const dir = tmp();
  try {
    for (const invalid of ["true", 1, null, undefined, {}]) {
      assert.throws(
        () =>
          updateUnifiedSettings(dir, { auto_open_panel: invalid }, { env: {} }),
        /auto_open_panel must be a boolean/,
      );
      assert.throws(
        () => validateSettingsPatch({ auto_open_panel: invalid }),
        /auto_open_panel must be a boolean/,
      );
    }
    const updated = updateUnifiedSettings(
      dir,
      { auto_open_panel: false },
      { env: {} },
    );
    assert.equal(updated.auto_open_panel, false);
    assert.equal(readConfig(dir).auto_open_panel, false);
    assert.equal(readUnifiedSettings(dir, { env: {} }).auto_open_panel, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto_open_panel env override is read-only and exposed to the UI", () => {
  const dir = tmp();
  try {
    updateUnifiedSettings(dir, { auto_open_panel: true }, { env: {} });
    for (const value of ["0", "false", "off", "no"]) {
      const settings = readUnifiedSettings(dir, {
        env: { GEMINIRON_AUTO_OPEN_PANEL: value },
      });
      assert.equal(settings.auto_open_panel, false);
      assert.equal(
        settingsEnvOverrides({ GEMINIRON_AUTO_OPEN_PANEL: value }).auto_open_panel,
        "GEMINIRON_AUTO_OPEN_PANEL",
      );
    }
    for (const value of ["1", "true", "on", "yes"]) {
      assert.equal(
        readUnifiedSettings(dir, {
          env: { GEMINIRON_AUTO_OPEN_PANEL: value },
        }).auto_open_panel,
        true,
      );
    }
    // Malformed values never lock the control.
    assert.equal(
      settingsEnvOverrides({ GEMINIRON_AUTO_OPEN_PANEL: "maybe" })
        .auto_open_panel,
      undefined,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto_open_panel reset restores true but preserves an env-locked choice", () => {
  const dir = tmp();
  try {
    updateUnifiedSettings(dir, { auto_open_panel: false }, { env: {} });
    assert.equal(resetUnifiedSettings(dir, { env: {} }).auto_open_panel, true);

    updateUnifiedSettings(dir, { auto_open_panel: false }, { env: {} });
    const locked = resetUnifiedSettings(dir, {
      env: { GEMINIRON_AUTO_OPEN_PANEL: "1" },
    });
    assert.equal(locked.auto_open_panel, true);
    assert.equal(readConfig(dir).auto_open_panel, false);
    assert.equal(readUnifiedSettings(dir, { env: {} }).auto_open_panel, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
