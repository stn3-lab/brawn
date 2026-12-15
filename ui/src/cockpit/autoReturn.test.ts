import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { normalizeCockpitState } from "./cockpitContract";
import { emptyState } from "./cockpitView";
import {
  PendingCountdownTicker,
  pendingCapsuleMarkup,
} from "./miniTopo";
import { installMiniDom, parseHtml } from "../../../tests/helpers/miniDom";
import {
  INTERJECTED_GRACE_PRESETS,
  renderSettingsMarkup,
  SETTINGS_PATCH_TO_FIELD,
  SettingsView,
} from "./settingsView";
import { setLanguage, t } from "../i18n";
import type {
  CockpitBuildInfo,
  CockpitPendingCompletion,
  CockpitState,
} from "./contract/types";

afterEach(() => {
  setLanguage("auto");
});

function read(file: string): string {
  const content = fs.readFileSync(path.join(process.cwd(), file), "utf8");
  const subDir =
    file === "ui/src/cockpit/miniTopo.ts"
      ? "ui/src/cockpit/starmap"
      : file === "ui/src/cockpit/settingsView.ts"
        ? "ui/src/cockpit/settings"
        : null;
  if (!subDir) return content;
  const dirPath = path.join(process.cwd(), subDir);
  const parts = fs
    .readdirSync(dirPath)
    .filter((entry) => entry.endsWith(".ts"))
    .sort()
    .map((entry) => fs.readFileSync(path.join(dirPath, entry), "utf8"));
  return [content, ...parts].join("\n");
}

function pending(
  overrides: Partial<CockpitPendingCompletion> = {},
): CockpitPendingCompletion {
  return {
    id: "job-1",
    jobId: "job-1",
    title: "Fix the ledger",
    executor: "codex",
    completedAt: null,
    wakeDeferredAt: null,
    autoReturnStatus: "counting_down",
    autoReturnAt: Date.now() + 12_000,
    graceSec: 15,
    holdManual: false,
    holdReason: null,
    ...overrides,
  };
}

function buildInfo(overrides: Partial<CockpitBuildInfo> = {}): CockpitBuildInfo {
  return {
    version: "0.2.0",
    gitSha: "abc1234",
    builtAt: new Date(2026, 11, 10, 3, 26).toISOString(),
    buildId: "build-a",
    ...overrides,
  };
}

function fakeHost(): HTMLElement {
  return {
    hidden: false,
    innerHTML: "",
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement;
}

test("counting-down capsule renders a live countdown with Report and Hold", () => {
  setLanguage("en");
  const now = 1_700_000_000_000;
  const markup = pendingCapsuleMarkup(
    [pending({ autoReturnAt: now + 12_000 })],
    { now },
  );
  assert.match(markup, /1 done · auto-reporting in 12s/);
  assert.match(markup, /data-pending-countdown/);
  assert.match(markup, /data-pending-count="1"/);
  assert.match(markup, /is-counting_down/);
  assert.match(markup, /data-pending-act="report"/);
  assert.match(markup, /data-pending-act="hold"/);
  assert.doesNotMatch(markup, /data-pending-act="dismiss"/);
  assert.match(markup, /Report now/);
  assert.match(markup, /Hold/);

  setLanguage("zh");
  const zh = pendingCapsuleMarkup([pending({ autoReturnAt: now + 12_000 })], { now });
  assert.match(zh, /1 个任务已完成 · 12s 后自动汇报/);
  assert.match(zh, /立即汇报/);
  assert.match(zh, /暂不汇报/);
});

test("waiting-idle capsule reports after the brain is idle, with the same actions", () => {
  setLanguage("en");
  const markup = pendingCapsuleMarkup([
    pending({ autoReturnStatus: "waiting_idle", autoReturnAt: null }),
  ]);
  assert.match(markup, /1 done · auto-report when idle/);
  assert.match(markup, /is-waiting_idle/);
  assert.match(markup, /data-pending-act="report"/);
  assert.match(markup, /data-pending-act="hold"/);
  assert.doesNotMatch(markup, /data-pending-countdown/);

  const many = pendingCapsuleMarkup(
    [
      pending({ id: "a", autoReturnStatus: "waiting_idle", autoReturnAt: null }),
      pending({ id: "b", autoReturnStatus: "waiting_idle", autoReturnAt: null }),
    ],
    { expanded: true },
  );
  assert.match(many, /2 done · auto-report when idle/);
  assert.match(many, /Hold all/);
  assert.match(many, /data-pending-act="hold"/);
});

test("manual states render Report/Dismiss with clear held or topic-switch copy", () => {
  setLanguage("en");
  const held = pendingCapsuleMarkup([
    pending({
      autoReturnStatus: "manual_held",
      autoReturnAt: null,
      holdManual: true,
      holdReason: "user_held",
    }),
  ]);
  assert.match(held, /Report to Brain/);
  assert.match(held, /data-pending-act="dismiss"/);
  assert.match(held, /Auto-return paused/);

  const topic = pendingCapsuleMarkup([
    pending({
      autoReturnStatus: "manual_topic_switched",
      autoReturnAt: null,
      holdManual: true,
      holdReason: "topic_switched",
    }),
  ]);
  assert.match(topic, /New topic detected/);
  assert.match(topic, /data-pending-act="dismiss"/);

  const manualMode = pendingCapsuleMarkup([
    pending({
      autoReturnStatus: "manual_mode",
      autoReturnAt: null,
      holdManual: true,
      holdReason: "manual_mode",
    }),
  ]);
  assert.match(manualMode, /Manual confirmation mode/);

  // Legacy payloads without the new fields keep the original capsule and add
  // no misleading auto-return status.
  const legacy = pendingCapsuleMarkup([
    pending({
      autoReturnStatus: undefined,
      autoReturnAt: undefined,
      graceSec: undefined,
      holdManual: undefined,
      holdReason: undefined,
    }),
  ]);
  assert.match(legacy, /1 completed · awaiting action/);
  assert.match(legacy, /data-pending-act="dismiss"/);
  assert.doesNotMatch(legacy, /data-pending-status/);
});

test("state payload normalization carries auto-return metadata and defaults legacy items to manual", () => {
  const state = normalizeCockpitState({
    pending_completions: [
      {
        id: "auto",
        job_id: "auto",
        task_title: "auto",
        auto_return_status: "counting_down",
        auto_return_at: 1_700_000_012_000,
        grace_sec: 15,
        hold_manual: false,
        hold_reason: null,
      },
      {
        id: "legacy",
        job_id: "legacy",
        task_title: "legacy",
      },
    ],
  });
  assert.equal(state.pendingCompletions[0].autoReturnStatus, "counting_down");
  assert.equal(state.pendingCompletions[0].autoReturnAt, 1_700_000_012_000);
  assert.equal(state.pendingCompletions[0].graceSec, 15);
  assert.equal(state.pendingCompletions[1].autoReturnStatus, "manual_held");
  assert.equal(state.pendingCompletions[1].autoReturnAt, null);
});

test("settings view renders the compact Interjected Auto-Return switch with preset pills", () => {
  setLanguage("zh");
  const state = {
    ...emptyState(),
    settings: {
      ...emptyState().settings,
      interjectedWakeMode: "auto_after_grace" as const,
      interjectedWakeGraceSec: 30,
    },
  } as CockpitState;
  const zh = renderSettingsMarkup(state);
  assert.match(zh, /插话后自动回流/);
  assert.match(zh, /空闲静默后自动汇报（推荐）/);
  assert.match(zh, /data-setting="interjected-auto"/);
  assert.match(zh, /aria-checked="true" data-setting="interjected-auto"/);
  // The verbose mode buttons and free-form numeric input were removed.
  assert.doesNotMatch(zh, /data-interjected-mode=/);
  assert.doesNotMatch(zh, /data-grace-input/);
  for (const preset of INTERJECTED_GRACE_PRESETS) {
    assert.match(zh, new RegExp(`data-grace-preset="${preset}"`));
  }
  assert.match(zh, /data-grace-preset="30"[^>]*aria-pressed="true"/);
  assert.doesNotMatch(zh, /data-grace-group hidden/);

  setLanguage("en");
  const en = renderSettingsMarkup(state);
  assert.match(en, /Interjected Auto-Return/);
  assert.match(en, /Auto-report after quiet idle \(recommended\)/);
  assert.match(en, /Quiet buffer \(seconds\)/);

  const manual = renderSettingsMarkup({
    ...state,
    settings: { ...state.settings, interjectedWakeMode: "manual" },
  });
  assert.match(manual, /Always wait for manual confirmation/);
  assert.match(manual, /aria-checked="false" data-setting="interjected-auto"/);
  assert.match(manual, /data-grace-group hidden/);
});

test("settings mutations persist the interjected mode and grace seconds through the shared patch map", async () => {
  assert.equal(SETTINGS_PATCH_TO_FIELD.interjected_wake_mode, "interjectedWakeMode");
  assert.equal(
    SETTINGS_PATCH_TO_FIELD.interjected_wake_grace_sec,
    "interjectedWakeGraceSec",
  );
  const patches: Array<Record<string, unknown>> = [];
  const view = new SettingsView(fakeHost(), {
    updateSettings: async (patch) => {
      patches.push(patch);
    },
  }) as unknown as {
    state: CockpitState;
    persist(patch: Record<string, unknown>): Promise<void>;
  };
  view.state = emptyState();
  await view.persist({ interjected_wake_mode: "manual" });
  await view.persist({ interjected_wake_grace_sec: 45 });
  assert.deepEqual(patches, [
    { interjected_wake_mode: "manual" },
    { interjected_wake_grace_sec: 45 },
  ]);
  assert.equal(view.state.settings.interjectedWakeMode, "manual");
  assert.equal(view.state.settings.interjectedWakeGraceSec, 45);
});

test("mixed countdown ticks keep the manual suffix and clean up timers", () => {
  const dom = installMiniDom();
  const base = 1_700_000_000_000;
  vi.useFakeTimers({ now: base });
  let items: CockpitPendingCompletion[] = [
    pending({ id: "auto", autoReturnAt: base + 12_000 }),
    pending({
      id: "manual",
      autoReturnStatus: "manual_held",
      autoReturnAt: null,
      holdManual: true,
      holdReason: "user_held",
    }),
  ];
  const root = parseHtml(
    pendingCapsuleMarkup(items, { expanded: true, now: base }),
    dom.document,
  )[0];
  const node = root.querySelector("[data-pending-countdown]") as unknown as {
    textContent: string;
    dataset: Record<string, string>;
  };
  assert.ok(node);
  assert.equal(node.dataset.pendingManualCount, "1");
  const ticker = new PendingCountdownTicker(
    () => root as unknown as ParentNode,
    () => items,
  );
  try {
    ticker.sync(true);
    assert.match(node.textContent, /12s \(1 manual\)/);
    vi.advanceTimersByTime(1000);
    assert.match(node.textContent, /11s \(1 manual\)/);
    assert.match(node.textContent, /auto-reporting/);

    ticker.sync(false);
    const stopped = node.textContent;
    vi.advanceTimersByTime(3000);
    assert.equal(node.textContent, stopped);
    assert.equal(vi.getTimerCount(), 0);

    ticker.sync(true);
    items = [];
    vi.advanceTimersByTime(1000);
    assert.equal(vi.getTimerCount(), 0, "an empty inbox must stop the timer");
  } finally {
    ticker.stop();
    vi.useRealTimers();
    dom.restore();
  }
});

test("the pending countdown timer is cleared on empty state and dispose", () => {
  const source = read("ui/src/cockpit/miniTopo.ts");
  assert.match(source, /class PendingCountdownTicker/);
  assert.match(source, /private stopPendingCountdown\(\): void/);
  assert.match(
    source,
    /dispose\(\): void \{[\s\S]{0,1200}?this\.stopPendingCountdown\(\)/,
  );
  assert.match(source, /this\.pendingCountdown\.sync\(active\)/);
  assert.match(source, /globalThis\.clearInterval/);
  assert.match(source, /\[data-pending-countdown\]/);
  assert.match(source, /data-pending-manual-count/);
});

test("settings build footer uses the requested mismatch copy in zh and en", () => {
  const backend = buildInfo({ buildId: "backend-build" });
  const ui = buildInfo({ gitSha: "ui-sha", buildId: "ui-build" });
  const state = { ...emptyState(), buildInfo: backend } as CockpitState;

  setLanguage("zh");
  const zh = renderSettingsMarkup(state, "", ui);
  assert.match(zh, /Brawn v0\.2\.0 · abc1234 · 2026-12-10 03:26/);
  assert.match(zh, /data-build-mismatch/);
  assert.match(zh, /界面与后台构建版本不一致，关闭并重开侧边栏可同步刷新/);

  setLanguage("en");
  const en = renderSettingsMarkup(state, "", ui);
  assert.match(
    en,
    /UI and backend builds differ — close and reopen the side panel to sync/,
  );
  assert.equal(t("settings.buildMismatch").length > 0, true);
});

test("mixed manual + auto groups keep the countdown and Hold reachable", () => {
  setLanguage("en");
  const now = 1_700_000_000_000;
  const markup = pendingCapsuleMarkup(
    [
      pending({ id: "auto", autoReturnAt: now + 12_000 }),
      pending({
        id: "manual",
        autoReturnStatus: "manual_held",
        autoReturnAt: null,
        holdManual: true,
        holdReason: "user_held",
      }),
    ],
    { expanded: true, now },
  );
  assert.match(markup, /class="gi-star-pending is-multi is-mixed"/);
  assert.match(markup, /1 done · auto-reporting in 12s \(1 manual\)/);
  assert.match(markup, /data-pending-countdown/);
  assert.match(markup, /data-pending-act="hold"[^>]*data-pending-all="1"[^>]*data-pending-auto-only="1"/);
  assert.match(markup, /data-pending-act="hold" data-pending-id="auto"/);
  assert.doesNotMatch(markup, /data-pending-act="hold" data-pending-id="manual"/);
  assert.match(markup, /data-pending-act="dismiss" data-pending-id="manual"/);
  assert.match(markup, /Auto-return paused/);
  assert.match(markup, /data-pending-live aria-live="polite"/);
  assert.doesNotMatch(markup, /data-star-pending-card[^>]*aria-live=/);
});

test("pendingSignature ignores live countdown seconds", () => {
  const now = 1_700_000_000_000;
  const item = pending({ autoReturnAt: now + 12_000 });
  const stableA = pendingCapsuleMarkup([item], {
    now,
    countdownPlaceholder: true,
  });
  const stableB = pendingCapsuleMarkup([item], {
    now: now + 5_000,
    countdownPlaceholder: true,
  });
  assert.equal(stableA, stableB, "signature markup must not contain live seconds");

  const liveA = pendingCapsuleMarkup([item], { now });
  const liveB = pendingCapsuleMarkup([item], { now: now + 5_000 });
  assert.notEqual(liveA, liveB);

  const source = read("ui/src/cockpit/miniTopo.ts");
  assert.match(source, /countdownPlaceholder: true/);
  assert.match(source, /signature !== this\.pendingSignature/);
  assert.match(source, /data-pending-auto-only/);
});
