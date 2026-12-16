import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_AUTO_OPEN_PANEL,
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  resolveAutoOpenPanel,
  updateUnifiedSettings,
} from "./settings";

function tmp(prefix = "brawn-auto-panel-settings-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("auto_open_panel is env-only and defaults to true", () => {
  const dir = tmp();
  try {
    assert.equal(DEFAULT_AUTO_OPEN_PANEL, true);
    assert.equal("auto_open_panel" in DEFAULT_UNIFIED_SETTINGS, false);
    const settings = readUnifiedSettings(dir, { env: {} });
    assert.equal("auto_open_panel" in settings, false);
    assert.equal(resolveAutoOpenPanel(dir, { env: {} }), true);
    assert.deepEqual(settings.env_overrides, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto_open_panel env override controls resolveAutoOpenPanel and ignores malformed values", () => {
  const dir = tmp();
  try {
    for (const value of ["0", "false", "off", "no"]) {
      assert.equal(
        resolveAutoOpenPanel(dir, { env: { BRAWN_AUTO_OPEN_PANEL: value } }),
        false,
      );
    }
    for (const value of ["1", "true", "on", "yes"]) {
      assert.equal(
        resolveAutoOpenPanel(dir, { env: { BRAWN_AUTO_OPEN_PANEL: value } }),
        true,
      );
    }
    assert.equal(
      resolveAutoOpenPanel(dir, { env: { BRAWN_AUTO_OPEN_PANEL: "maybe" } }),
      true,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy auto_open_panel in config.json is preserved on disk and ignored in patches", () => {
  const dir = tmp();
  try {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ auto_open_panel: false }),
      "utf8",
    );
    // Env-only resolver ignores legacy persisted auto_open_panel.
    assert.equal(resolveAutoOpenPanel(dir, { env: {} }), true);
    // Patching legacy key is cleanly ignored without throwing or mutating disk.
    const updated = updateUnifiedSettings(
      dir,
      { auto_open_panel: true, language: "en" },
      { env: {} },
    );
    assert.equal(updated.language, "en");
    assert.equal(readConfig(dir).auto_open_panel, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
