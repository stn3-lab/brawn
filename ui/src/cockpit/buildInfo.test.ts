import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import {
  formatBuildLine,
  formatBuildTimestamp,
  getUiBuildInfo,
  isBuildMismatch,
} from "./buildInfo";
import type { CockpitBuildInfo, CockpitState } from "./contract/types";
import { emptyState } from "./cockpitView";
import { SettingsView } from "./settingsView";
import { setLanguage } from "../i18n";
import { createHappyDom, renderSettingsHtml } from "../../../tests/helpers/happyDom";

afterEach(() => {
  setLanguage("auto");
});

function buildInfo(overrides: Partial<CockpitBuildInfo> = {}): CockpitBuildInfo {
  return {
    version: "0.2.0",
    gitSha: "575cd25",
    builtAt: new Date(2026, 11, 10, 3, 26).toISOString(),
    buildId: "build-a",
    ...overrides,
  };
}

test("formatBuildTimestamp renders local YYYY-MM-DD HH:mm and rejects invalid input", () => {
  assert.equal(formatBuildTimestamp(""), "");
  assert.equal(formatBuildTimestamp("not-a-date"), "");
  assert.equal(
    formatBuildTimestamp(new Date(2026, 11, 10, 3, 26).toISOString()),
    "2026-12-10 03:26",
  );
  assert.equal(
    formatBuildTimestamp(new Date(2026, 0, 2, 9, 5).toISOString()),
    "2026-01-02 09:05",
  );
});

test("formatBuildLine omits missing parts and keeps the product prefix", () => {
  assert.equal(
    formatBuildLine(buildInfo()),
    "Brawn v0.2.0 · 575cd25 · 2026-12-10 03:26",
  );
  assert.equal(
    formatBuildLine(buildInfo({ builtAt: "" })),
    "Brawn v0.2.0 · 575cd25",
  );
  assert.equal(formatBuildLine(buildInfo({ gitSha: "", builtAt: "" })), "Brawn v0.2.0");
  assert.equal(formatBuildLine(null), "");
});

test("isBuildMismatch is commit-aware and ignores same-commit build timestamps", () => {
  const backend = buildInfo();
  assert.equal(isBuildMismatch(backend, buildInfo()), false);
  // A separately-built bundle from the same commit has a different build id
  // but is NOT a stale bundle.
  assert.equal(isBuildMismatch(backend, buildInfo({ buildId: "build-b" })), false);
  // A genuinely different commit is a mismatch.
  assert.equal(
    isBuildMismatch(backend, buildInfo({ gitSha: "def5678", buildId: "build-b" })),
    true,
  );
  assert.equal(isBuildMismatch(backend, buildInfo({ buildId: "" })), false);
  assert.equal(isBuildMismatch(buildInfo({ buildId: "" }), buildInfo()), false);
  assert.equal(isBuildMismatch(null, buildInfo()), false);
  assert.equal(isBuildMismatch(backend, null), false);
  assert.equal(isBuildMismatch(null, null), false);
  // Dev bundles without a commit fall back to build-id comparison.
  assert.equal(
    isBuildMismatch(
      buildInfo({ gitSha: "dev", buildId: "a" }),
      buildInfo({ gitSha: "dev", buildId: "b" }),
    ),
    true,
  );
});

test("getUiBuildInfo accepts an explicit override without touching globals", () => {
  assert.equal(getUiBuildInfo(null), null);
  assert.equal(getUiBuildInfo("not-an-object"), null);
  assert.deepEqual(getUiBuildInfo({ version: "1.2.3", git_sha: "abc", built_at: "", build_id: "x" }), {
    version: "1.2.3",
    gitSha: "abc",
    builtAt: "",
    buildId: "x",
  });
});

test("SettingsView footer prefers backend metadata and hides the hint on a match", async () => {
  setLanguage("en");
  const backend = buildInfo();
  const state = { ...emptyState(), buildInfo: backend } as CockpitState;
  const { host, cleanup } = createHappyDom();
  const view = new SettingsView(host, { uiBuildInfo: buildInfo() });
  try {
    view.show(state);
    assert.ok(host.querySelector("footer.gr-settings-footer[data-settings-build-footer]"));
    assert.match(host.innerHTML, /Brawn v0\.2\.0/);
    assert.doesNotMatch(host.innerHTML, /575cd25/);
    assert.doesNotMatch(host.innerHTML, /data-build-mismatch/);
  } finally {
    view.dispose();
    await cleanup();
  }
});

test("SettingsView footer shows the localized hint when backend and UI build ids differ", async () => {
  const backend = buildInfo({ gitSha: "backend-sha", buildId: "backend-build" });
  const ui = buildInfo({ gitSha: "ui-sha", buildId: "ui-build" });
  const state = { ...emptyState(), buildInfo: backend } as CockpitState;

  setLanguage("zh");
  const zhEnv = createHappyDom();
  const zhView = new SettingsView(zhEnv.host, { uiBuildInfo: ui });
  try {
    zhView.show(state);
    assert.match(zhEnv.host.innerHTML, /data-build-mismatch/);
    assert.match(zhEnv.host.innerHTML, /界面与后台构建版本不一致，关闭并重开侧边栏可同步刷新/);
  } finally {
    zhView.dispose();
    await zhEnv.cleanup();
  }

  setLanguage("en");
  const enEnv = createHappyDom();
  const enView = new SettingsView(enEnv.host, { uiBuildInfo: ui });
  try {
    enView.show(state);
    assert.match(enEnv.host.innerHTML, /data-build-mismatch/);
    assert.match(enEnv.host.innerHTML, /UI and backend builds differ — close and reopen the side panel to sync/);
  } finally {
    enView.dispose();
    await enEnv.cleanup();
  }
});

test("Settings footer falls back to UI metadata and is omitted when both sides are absent", () => {
  setLanguage("en");
  const ui = buildInfo({ version: "9.9.9", gitSha: "ui-sha", buildId: "ui-build" });
  const withUi = renderSettingsHtml(null, "", ui);
  assert.match(withUi, /Brawn v9\.9\.9/);
  assert.doesNotMatch(withUi, /ui-sha/);
  assert.doesNotMatch(withUi, /data-build-mismatch/);

  const withoutBuildInfo = renderSettingsHtml(null, "", null);
  assert.doesNotMatch(withoutBuildInfo, /data-settings-build-footer/);
});

test("SettingsView footer escapes hostile version and git sha characters", async () => {
  setLanguage("en");
  const hostile = buildInfo({
    version: '<img src=x onerror="alert(1)">',
    gitSha: '"><script>alert(2)</script>',
  });
  const state = { ...emptyState(), buildInfo: hostile } as CockpitState;
  const { host, cleanup } = createHappyDom();
  const view = new SettingsView(host, { uiBuildInfo: hostile });
  try {
    view.show(state);
    assert.doesNotMatch(host.innerHTML, /<img\b/i);
    assert.doesNotMatch(host.innerHTML, /<script\b/i);
    assert.equal(host.querySelector("img"), null);
    assert.equal(host.querySelector("script"), null);
    assert.match(host.innerHTML, /&lt;img src=x onerror=(?:&quot;|")alert\(1\)(?:&quot;|")&gt;/);
    // Full git sha is omitted from the lean footer (lives in Copy Diagnostics).
    assert.doesNotMatch(host.innerHTML, /alert\(2\)/);
  } finally {
    view.dispose();
    await cleanup();
  }
});
