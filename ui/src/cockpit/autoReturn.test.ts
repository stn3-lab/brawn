import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { h, render } from "preact";

import { emptyState, normalizeCockpitState } from "./cockpitContract";
import { PendingCapsule } from "../components/starmap/PendingCapsule";
import { StarMapView } from "../components/starmap/StarMapView";
import {
  installHappyDomGlobals,
  renderPendingCapsuleHtml as pendingCapsuleMarkup,
  renderSettingsHtml,
} from "../../../tests/helpers/happyDom";
import { setLanguage, t } from "../i18n";
import type {
  CockpitBuildInfo,
  CockpitPendingCompletion,
  CockpitState,
} from "./contract/types";

afterEach(() => {
  setLanguage("auto");
});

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

test("auto-pending capsule renders a live countdown with Report now and Defer", () => {
  setLanguage("en");
  const now = 1_700_000_000_000;
  const markup = pendingCapsuleMarkup(
    [pending({ autoReturnAt: now + 12_000 })],
    { now },
  );
  assert.match(markup, /1 done · reporting in 12s/);
  assert.match(markup, /data-pending-countdown/);
  assert.match(markup, /data-pending-count="1"/);
  assert.match(markup, /is-auto/);
  assert.match(markup, /data-pending-auto-status="auto"/);
  assert.match(markup, /data-pending-act="report"/);
  assert.match(markup, /data-pending-act="hold"/);
  assert.doesNotMatch(markup, /data-pending-act="dismiss"/);
  assert.match(markup, /Report now/);
  assert.match(markup, /Defer/);

  setLanguage("zh");
  const zh = pendingCapsuleMarkup([pending({ autoReturnAt: now + 12_000 })], { now });
  assert.match(zh, /1 项已完成 · 12s 后汇报/);
  assert.match(zh, /立即汇报/);
  assert.match(zh, /暂缓/);
});

test("waiting-idle capsule uses the same auto state and actions without countdown", () => {
  setLanguage("en");
  const markup = pendingCapsuleMarkup([
    pending({ autoReturnStatus: "waiting_idle", autoReturnAt: null }),
  ]);
  assert.match(markup, /1 done · report when idle/);
  assert.match(markup, /is-auto/);
  assert.match(markup, /data-pending-auto-status="auto"/);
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
  assert.match(many, /2 done · report when idle/);
  assert.match(many, /Defer all/);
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
  assert.match(held, /data-pending-auto-status="manual"/);
  assert.match(held, />Report</);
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

test("settings view omits legacy Interjected Auto-Return controls", () => {
  setLanguage("zh");
  const state = emptyState();
  const zh = renderSettingsHtml(state);
  assert.doesNotMatch(zh, /data-setting="interjected-auto"/);
  assert.doesNotMatch(zh, /data-grace-preset=/);
});

test("auto countdown ticks cleanly without composite manual suffix and cleans up timers", async () => {
  const dom = installHappyDomGlobals();
  const base = 1_700_000_000_000;
  vi.useFakeTimers({ now: base });
  const manualOnly: CockpitPendingCompletion[] = [
    pending({
      id: "manual",
      autoReturnStatus: "manual_held",
      autoReturnAt: null,
      holdManual: true,
      holdReason: "user_held",
    }),
  ];
  const items: CockpitPendingCompletion[] = [
    pending({ id: "auto", autoReturnAt: base + 12_000 }),
    manualOnly[0]!,
  ];
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.append(host as unknown as Node);
  try {
    // Empty inbox and manual-only inbox must never install a countdown interval.
    render(h(PendingCapsule, { items: [], expanded: true }), host);
    assert.equal(vi.getTimerCount(), 0, "empty inbox must not install a countdown timer");

    render(h(PendingCapsule, { items: manualOnly, expanded: true }), host);
    assert.equal(vi.getTimerCount(), 0, "manual-only inbox must not install a countdown timer");

    // Counting-down inbox installs exactly one 1s interval and ticks cleanly.
    render(h(PendingCapsule, { items, expanded: true }), host);
    assert.equal(vi.getTimerCount(), 1);
    const node = host.querySelector<HTMLElement>("[data-pending-countdown]");
    assert.ok(node);
    assert.equal(node.dataset.pendingCount, "2");
    assert.match(node.textContent ?? "", /2 done · reporting in 12s/);
    await vi.advanceTimersByTimeAsync(1000);
    assert.match(node.textContent ?? "", /2 done · reporting in 11s/);
    assert.doesNotMatch(node.textContent ?? "", /manual/);

    // Stopping countdown (e.g. deferred to manual) clears the interval and stops ticking.
    render(h(PendingCapsule, { items: manualOnly, expanded: true }), host);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(vi.getTimerCount(), 0, "deferring to manual must clear the countdown timer");
    await vi.advanceTimersByTimeAsync(3000);
    assert.equal(vi.getTimerCount(), 0);

    // Transitioning directly from counting_down to empty clears the interval.
    render(h(PendingCapsule, { items, expanded: true }), host);
    assert.equal(vi.getTimerCount(), 1);
    render(h(PendingCapsule, { items: [], expanded: true }), host);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(vi.getTimerCount(), 0, "an empty inbox must stop the timer");

    // Unmounting while counting down clears the interval.
    render(h(PendingCapsule, { items, expanded: true }), host);
    assert.equal(vi.getTimerCount(), 1);
    render(null, host);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(vi.getTimerCount(), 0, "unmount must clear the countdown timer");
  } finally {
    render(null, host);
    vi.useRealTimers();
    dom.restore();
  }
});

test("the pending countdown timer is cleared on empty state and dispose", async () => {
  const dom = installHappyDomGlobals({
    width: 440,
    height: 720,
    layoutBox: { width: 440, height: 40 },
    noopRaf: true,
  });
  const base = 1_700_000_000_000;
  vi.useFakeTimers({ now: base });
  const root = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.append(root as unknown as Node);
  try {
    render(h(StarMapView, { state: emptyState() }), root);
    const countdown = root.querySelector<HTMLElement>("[data-pending-countdown]");
    assert.equal(countdown, null);

    render(
      h(StarMapView, {
        state: {
          ...emptyState(),
          pendingCompletions: [pending({ autoReturnAt: base + 12_000 })],
        },
      }),
      root,
    );
    const node = root.querySelector<HTMLElement>("[data-pending-countdown]");
    assert.ok(node);
    assert.match(node.textContent ?? "", /12s/);
    assert.equal(vi.getTimerCount(), 1);
    await vi.advanceTimersByTimeAsync(1000);
    assert.match(node.textContent ?? "", /11s/);

    render(
      h(StarMapView, { state: { ...emptyState(), pendingCompletions: [] } }),
      root,
    );
    assert.equal(vi.getTimerCount(), 0, "an empty inbox clears the interval");

    render(
      h(StarMapView, {
        state: {
          ...emptyState(),
          pendingCompletions: [pending({ autoReturnAt: base + 12_000 })],
        },
      }),
      root,
    );
    assert.equal(vi.getTimerCount(), 1);
    render(null, root);
    assert.equal(vi.getTimerCount(), 0, "unmount clears the countdown interval");
  } finally {
    render(null, root);
    vi.useRealTimers();
    dom.restore();
  }
});

test("settings build footer uses the requested mismatch copy in zh and en", () => {
  const backend = buildInfo({ buildId: "backend-build" });
  const ui = buildInfo({ gitSha: "ui-sha", buildId: "ui-build" });
  const state = { ...emptyState(), buildInfo: backend } as CockpitState;

  setLanguage("zh");
  const zh = renderSettingsHtml(state, "", ui);
  assert.match(zh, /Brawn v0\.2\.0/);
  assert.match(zh, /data-build-mismatch/);
  assert.match(zh, /界面与后台构建版本不一致，关闭并重开侧边栏可同步刷新/);

  setLanguage("en");
  const en = renderSettingsHtml(state, "", ui);
  assert.match(
    en,
    /UI and backend builds differ — close and reopen the side panel to sync/,
  );
  assert.equal(t("settings.buildMismatch").length > 0, true);
});

test("batches with auto + manual items collapse to auto mode while preserving per-item actions", () => {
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
  assert.match(markup, /class="gi-star-pending is-multi is-auto"/);
  assert.match(markup, /2 done · reporting in 12s/);
  assert.doesNotMatch(markup, /\(1 manual\)/);
  assert.match(markup, /data-pending-countdown/);
  assert.match(markup, /data-pending-act="hold"[^>]*data-pending-all="1"[^>]*data-pending-auto-only="1"/);
  assert.match(markup, /data-pending-act="hold" data-pending-id="auto"/);
  assert.doesNotMatch(markup, /data-pending-act="hold" data-pending-id="manual"/);
  assert.match(markup, /data-pending-act="dismiss" data-pending-id="manual"/);
  assert.match(markup, /Auto-return paused/);
  assert.match(markup, /data-pending-live(?:="(?:true)?")? aria-live="polite"/);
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

  assert.match(stableA, /…s/);
  assert.doesNotMatch(stableA, /12s|7s/);
});
