import { afterEach, test } from "vitest";
import assert from "node:assert/strict";

import { createHappyDom } from "../../../tests/helpers/happyDom";
import { emptyState } from "../cockpit/cockpitView";
import type {
  CockpitContext,
  CockpitNode,
  CockpitPendingCompletion,
  CockpitUpdate,
} from "../cockpit/cockpitContract";
import { EN, ZH, setLanguage } from "../i18n";
import {
  SidePanelErrorBanner,
  SidePanelTopbarLeft,
  SidePanelReconnectButton,
  SidePanelSessionModeToggle,
  SidePanelUpdateBanners,
  SidePanelUpdatePanel,
} from "./SidePanelOverlays";
import { ContextPopover, NodePopover } from "./starmap/NodePopover";
import {
  OnboardingCard,
  type OnboardingAction,
} from "./starmap/OnboardingCard";
import {
  PendingCapsule,
  type PendingCapsuleActionPayload,
} from "./starmap/PendingCapsule";
import { h, mountComponent } from "./vnodeHtml";

afterEach(() => {
  setLanguage("auto");
});

function makeUpdate(overrides: Partial<CockpitUpdate> = {}): CockpitUpdate {
  return {
    currentVersion: "0.2.0",
    latestVersion: "0.2.4",
    available: true,
    urgency: "normal",
    summary: "Adds live Preact overlays.",
    releaseUrl: "https://example.test/releases/v0.2.4",
    checkedAt: 1_700_000_000,
    installSource: "github",
    canSelfUpgrade: true,
    dismissed: false,
    marketplaceId: "antigravity-plugins-partners/plugin/brawn",
    marketplaceUrl: "antigravity://plugin/brawn",
    upgradeCommand: "npm run upgrade",
    ...overrides,
  };
}

function makePending(
  overrides: Partial<CockpitPendingCompletion> = {},
): CockpitPendingCompletion {
  return {
    id: "job-1",
    jobId: "job-1",
    title: "Migrate overlays",
    executor: "codex",
    completedAt: null,
    wakeDeferredAt: null,
    autoReturnStatus: "counting_down",
    autoReturnAt: 1_700_000_012_000,
    graceSec: 15,
    holdManual: false,
    holdReason: null,
    ...overrides,
  };
}

function makeNode(overrides: Partial<CockpitNode> = {}): CockpitNode {
  return {
    id: "worker-1",
    title: "Refactor overlays",
    subtitle: "Codex",
    vendor: "codex",
    provider: "openai",
    model: "gpt-5.4",
    orbState: "failed",
    tone: "fail",
    pill: "Failed",
    col: 1,
    row: 0,
    jobId: "worker-1",
    status: "failed",
    diffStat: "+10 -2",
    elapsedSec: 75,
    tokens: 12_000,
    cacheHit: 50,
    attemptCount: 2,
    attempts: [],
    activity: "Running tests",
    note: "",
    review: null,
    files: [],
    logTail: [],
    summary: "Finished verification",
    effectiveCwd: "",
    projectRoot: "",
    attention: {
      active: true,
      code: "failed",
      sourceJobId: "worker-1",
      resolved: false,
      resolvedBy: "",
      resolvedByJobId: "",
      resolvedAt: null,
    },
    dependsOn: [],
    createdAt: null,
    startedAt: null,
    endedAt: null,
    batchId: "",
    finishedAt: null,
    failure_code: null,
    failure_duration_sec: null,
    failure_touched_files: false,
    failure_detail: null,
    ...overrides,
  };
}

test("SidePanelOverlays mounts banners, inline panel, error banner, and reconciles reconnect button in place", async () => {
  const { host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const events: string[] = [];
    const criticalUpdate = makeUpdate({
      urgency: "critical",
      summary: '<img src=x onerror="alert(1)"> critical fix',
    });

    const unmountBanners = mountComponent(
      h(SidePanelUpdateBanners, {
        update: criticalUpdate,
        isCritical: true,
        showMigration: true,
        upgradedVersion: "",
        upgradeBusy: false,
        migrationStep: "idle",
        migrationResult: null,
        onUpgrade: () => events.push("upgrade"),
        onCopyCommand: () => events.push("copy"),
        onMigrationStart: () => events.push("mig-start"),
        onMigrationDismiss: () => events.push("mig-dismiss"),
      }),
      host,
    );

    const bannerEl = host.querySelector<HTMLElement>("[data-update-critical-banner]");
    const migrationEl = host.querySelector<HTMLElement>("[data-marketplace-migration]");
    assert.ok(bannerEl && migrationEl);
    assert.equal(host.querySelector("img"), null, "JSX must escape HTML in update summary");
    assert.match(bannerEl.textContent ?? "", /<img src=x/);

    bannerEl.querySelector<HTMLButtonElement>("[data-update-upgrade]")!.click();
    bannerEl.querySelector<HTMLButtonElement>("[data-update-copy]")!.click();
    migrationEl.querySelector<HTMLButtonElement>("[data-migration-start]")!.click();
    migrationEl.querySelector<HTMLButtonElement>("[data-migration-dismiss]")!.click();
    assert.deepEqual(events, ["upgrade", "copy", "mig-start", "mig-dismiss"]);

    // Reconcile into upgraded + migration ready states on the same container.
    mountComponent(
      h(SidePanelUpdateBanners, {
        update: criticalUpdate,
        isCritical: true,
        showMigration: true,
        upgradedVersion: "0.2.4",
        upgradeBusy: false,
        migrationStep: "ready",
        migrationResult: {
          deepLink: "antigravity://plugin/brawn",
          cliCommand: "agy plugin install brawn",
        },
        onMigrationCopyCli: () => events.push("mig-copy-cli"),
      }),
      host,
    );
    assert.equal(host.querySelector("[data-update-critical-banner]"), bannerEl);
    assert.ok(host.querySelector("[data-update-reload]"));
    assert.equal(
      host.querySelector<HTMLAnchorElement>("[data-migration-deeplink]")?.getAttribute("href"),
      "antigravity://plugin/brawn",
    );
    host.querySelector<HTMLButtonElement>("[data-migration-copy-cli]")!.click();
    assert.equal(events.at(-1), "mig-copy-cli");
    unmountBanners();
    assert.equal(host.childNodes.length, 0);

    // Inline panel
    const panelEvents: string[] = [];
    const unmountPanel = mountComponent(
      h(SidePanelUpdatePanel, {
        update: makeUpdate(),
        upgradedVersion: "",
        upgradeBusy: false,
        onClose: () => panelEvents.push("close"),
        onUpgrade: () => panelEvents.push("upgrade"),
        onCopyCommand: () => panelEvents.push("copy"),
        onDismiss: () => panelEvents.push("dismiss"),
      }),
      host,
    );
    host.querySelector<HTMLButtonElement>("[data-update-upgrade]")!.click();
    host.querySelector<HTMLButtonElement>("[data-update-copy]")!.click();
    host.querySelector<HTMLButtonElement>("[data-update-dismiss]")!.click();
    host.querySelector<HTMLButtonElement>("[data-update-panel-close]")!.click();
    assert.deepEqual(panelEvents, ["upgrade", "copy", "dismiss", "close"]);
    unmountPanel();

    // Error banner
    let retries = 0;
    const unmountErr = mountComponent(
      h(SidePanelErrorBanner, {
        toolError: "<script>evil()</script> offline",
        onRetry: () => {
          retries += 1;
        },
      }),
      host,
    );
    assert.equal(host.querySelector("script"), null);
    assert.match(host.textContent ?? "", /<script>evil\(\)<\/script> offline/);
    host.querySelector<HTMLButtonElement>("[data-side-retry]")!.click();
    assert.equal(retries, 1);
    unmountErr();

    // Reconnect button reconciles the same <button> element in place.
    let reconnects = 0;
    const unmountReconnect = mountComponent(
      h(SidePanelReconnectButton, {
        status: "connected",
        onReconnect: () => {
          reconnects += 1;
        },
      }),
      host,
    );
    const btn = host.querySelector<HTMLButtonElement>("[data-side-reconnect]")!;
    assert.equal(btn.hidden, true);

    mountComponent(
      h(SidePanelReconnectButton, {
        status: "reconnecting",
        onReconnect: () => {
          reconnects += 1;
        },
      }),
      host,
    );
    assert.equal(host.querySelector("[data-side-reconnect]"), btn);
    assert.equal(btn.hidden, false);
    assert.equal(btn.classList.contains("is-reconnecting"), true);
    assert.equal(btn.dataset.connStatus, "reconnecting");
    btn.click();
    assert.equal(reconnects, 1);

    unmountReconnect();
    assert.equal(host.childNodes.length, 0);

    // Session mode toggle + topbar-left layout reconciles in place with zero emojis.
    let modeToggles = 0;
    const unmountTopbarLeft = mountComponent(
      h(SidePanelTopbarLeft, {
        modeVisible: true,
        modeEnabled: false,
        modeBusy: false,
        onToggleMode: () => {
          modeToggles += 1;
        },
        connectionStatus: "connected",
      }),
      host,
    );
    const modeBtn = host.querySelector<HTMLButtonElement>("[data-session-mode]")!;
    assert.ok(modeBtn);
    assert.equal(modeBtn.hidden, false);
    assert.equal(modeBtn.getAttribute("role"), "switch");
    assert.equal(modeBtn.getAttribute("aria-checked"), "false");
    assert.equal(modeBtn.dataset.sessionMode, "standby");
    assert.equal(modeBtn.classList.contains("is-standby"), true);
    assert.equal(modeBtn.textContent, "Standby");
    modeBtn.click();
    assert.equal(modeToggles, 1);

    mountComponent(
      h(SidePanelTopbarLeft, {
        modeVisible: true,
        modeEnabled: true,
        modeBusy: false,
        onToggleMode: () => {
          modeToggles += 1;
        },
        connectionStatus: "disconnected",
      }),
      host,
    );
    assert.equal(host.querySelector("[data-session-mode]"), modeBtn);
    assert.equal(modeBtn.getAttribute("aria-checked"), "true");
    assert.equal(modeBtn.dataset.sessionMode, "active");
    assert.equal(modeBtn.classList.contains("is-active"), true);
    assert.equal(modeBtn.textContent, "Active");
    assert.equal(host.querySelector<HTMLButtonElement>("[data-side-reconnect]")!.hidden, false);

    mountComponent(
      h(SidePanelSessionModeToggle, {
        visible: false,
        enabled: false,
        busy: false,
      }),
      host,
    );
    assert.equal(host.querySelector<HTMLButtonElement>("[data-session-mode]")!.hidden, true);
    unmountTopbarLeft();
    assert.equal(host.childNodes.length, 0);
  } finally {
    await cleanup();
  }
});

test("PendingCapsule mounts live, fires toggle/action callbacks, escapes titles, and reconciles in place", async () => {
  const { host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const now = 1_700_000_000_000;
    const items = [
      makePending({ id: "auto-1", title: "<b>XSS</b> task", autoReturnAt: now + 9_000 }),
      makePending({
        id: "manual-1",
        title: "Held task",
        autoReturnStatus: "manual_held",
        autoReturnAt: null,
        holdManual: true,
        holdReason: "user_held",
      }),
    ];
    let toggles = 0;
    const actions: PendingCapsuleActionPayload[] = [];

    const unmount = mountComponent(
      h(PendingCapsule, {
        items,
        expanded: false,
        now,
        onToggle: () => {
          toggles += 1;
        },
        onAction: (payload) => actions.push(payload),
      }),
      host,
    );

    const card = host.querySelector<HTMLElement>("[data-star-pending-card]")!;
    assert.ok(card);
    assert.equal(card.dataset.pendingAutoStatus, "auto");
    assert.equal(host.querySelector(".gi-star-pending-list"), null);
    assert.doesNotMatch(host.innerHTML, /🔔/, "PendingCapsule must use CSS dot instead of bell emoji");

    card.querySelector<HTMLButtonElement>("[data-pending-toggle]")!.click();
    assert.equal(toggles, 1);

    // Re-render expanded in place.
    mountComponent(
      h(PendingCapsule, {
        items,
        expanded: true,
        now,
        onToggle: () => {
          toggles += 1;
        },
        onAction: (payload) => actions.push(payload),
      }),
      host,
    );
    assert.equal(host.querySelector("[data-star-pending-card]"), card);
    assert.ok(host.querySelector(".gi-star-pending-list"));
    assert.equal(host.querySelector("b"), null, "task titles must be escaped");
    assert.match(host.textContent ?? "", /<b>XSS<\/b> task/);

    card.querySelector<HTMLButtonElement>('[data-pending-act="hold"][data-pending-all="1"]')!.click();
    card.querySelector<HTMLButtonElement>('[data-pending-act="dismiss"][data-pending-id="manual-1"]')!.click();
    assert.deepEqual(actions, [
      { action: "hold", all: true, autoOnly: true },
      { action: "dismiss", id: "manual-1", all: false, autoOnly: false },
    ]);

    unmount();
    assert.equal(host.childNodes.length, 0);
  } finally {
    await cleanup();
  }
});

test("i18n dictionaries (en/zh) contain zero emoji characters", () => {
  const emojiPattern =
    /[\p{Extended_Pictographic}\u26A1\u26A0\u2699\u2728\u2705\u274C\u23F3\u23F8]/u;
  for (const [locale, dict] of [
    ["en", EN],
    ["zh", ZH],
  ] as const) {
    for (const [key, value] of Object.entries(dict)) {
      assert.doesNotMatch(
        value,
        emojiPattern,
        `${locale}["${key}"] must not contain emoji characters: ${value}`,
      );
    }
  }
});

test("ContextPopover and NodePopover mount live with failure diagnostics and safe JSX escaping", async () => {
  const { host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const context: CockpitContext = {
      ...emptyState().context,
      tokens: 150_000,
      totalUsedTokens: 150_000,
      windowLimit: 200_000,
      usedPct: 75,
      warnPct: 70,
      criticalPct: 90,
      buckets: [
        { key: "system", label: "System <img>", tokens: 50_000, pct: 25, kind: "system" },
      ],
    };

    const unmountContext = mountComponent(h(ContextPopover, { context }), host);
    assert.match(host.textContent ?? "", /75%/);
    assert.match(host.textContent ?? "", /150k \/ 200k/);
    assert.ok(host.querySelector(".gi-pop-recommend.is-warn"));
    assert.equal(host.querySelector("img"), null);
    unmountContext();

    const node = makeNode({
      title: "<svg onload=alert(1)> Worker",
      summary: "Summary <script>x</script>",
      failure_code: "timed_out",
      failure_duration_sec: 120,
      failure_touched_files: true,
      failure_detail: "Detail <b>boom</b>",
    });

    const unmountNode = mountComponent(
      h(NodePopover, { base: node, node, pending: true }),
      host,
    );
    assert.equal(host.querySelector("svg"), null);
    assert.equal(host.querySelector("script"), null);
    assert.equal(host.querySelector("b"), null);
    assert.ok(host.querySelector('[data-failure-code="timed_out"]'));
    assert.ok(host.querySelector(".gi-pop-pending"));
    assert.ok(host.querySelector(".gi-pop-attempt-count"));
    assert.match(host.querySelector(".gi-failure-detail")?.textContent ?? "", /Detail <b>boom<\/b>/);

    unmountNode();
    assert.equal(host.childNodes.length, 0);
  } finally {
    await cleanup();
  }
});

test("OnboardingCard mounts live for 0-agent and welcome states and dispatches actions cleanly", async () => {
  const { host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const actions: OnboardingAction[] = [];
    const noAgentsState = {
      ...emptyState(),
      executors: [
        { name: "dsh", available: false, path: "", version: "", isDefault: true },
        { name: "claude", available: false, path: "", version: "", isDefault: false },
      ],
      onboarding: { needed: true, completedAt: null },
    };

    const unmount = mountComponent(
      h(OnboardingCard, {
        state: noAgentsState,
        onboardingDismissedLocal: false,
        recheckBusy: false,
        onAction: (action) => actions.push(action),
      }),
      host,
    );
    assert.ok(host.querySelector("[data-onboarding-no-agents]"));
    host.querySelector<HTMLButtonElement>('[data-onboarding-act="recheck"]')!.click();
    assert.deepEqual(actions, ["recheck"]);

    // Transition to welcome card with available agents.
    const welcomeState = {
      ...emptyState(),
      executors: [
        { name: "dsh", available: true, path: "/bin/dsh", version: "1.0", isDefault: true },
        { name: "codex", available: true, path: "/bin/codex", version: "2.0", isDefault: false },
      ],
      onboarding: { needed: true, completedAt: null },
    };
    mountComponent(
      h(OnboardingCard, {
        state: welcomeState,
        onboardingDismissedLocal: false,
        recheckBusy: false,
        onAction: (action) => actions.push(action),
      }),
      host,
    );
    assert.equal(host.querySelector("[data-onboarding-no-agents]"), null);
    const welcomeCard = host.querySelector<HTMLElement>("[data-onboarding-card]")!;
    assert.ok(welcomeCard);
    assert.ok(welcomeCard.querySelector('[data-onboarding-agent="dsh"][data-agent-default="true"]'));
    welcomeCard.querySelector<HTMLButtonElement>('[data-onboarding-act="copy-starter"]')!.click();
    welcomeCard.querySelector<HTMLButtonElement>('[data-onboarding-act="open-settings"]')!.click();
    welcomeCard.querySelector<HTMLButtonElement>('[data-onboarding-act="dismiss-onboarding"]')!.click();
    assert.deepEqual(actions, [
      "recheck",
      "copy-starter",
      "open-settings",
      "dismiss-onboarding",
    ]);

    // Dismissed locally renders null.
    mountComponent(
      h(OnboardingCard, {
        state: welcomeState,
        onboardingDismissedLocal: true,
        recheckBusy: false,
      }),
      host,
    );
    assert.equal(host.querySelector("[data-onboarding-card]"), null);

    unmount();
    assert.equal(host.childNodes.length, 0);
  } finally {
    await cleanup();
  }
});

test("i18n dictionaries (en/zh) contain zero emoji characters", () => {
  const emojiPattern =
    /[\p{Extended_Pictographic}\u26A1\u26A0\u2699\u2728\u2705\u274C\u23F3\u23F8]/u;
  for (const [locale, dict] of [
    ["en", EN],
    ["zh", ZH],
  ] as const) {
    for (const [key, value] of Object.entries(dict)) {
      assert.doesNotMatch(
        value,
        emojiPattern,
        `${locale}["${key}"] must not contain emoji characters: ${value}`,
      );
    }
  }
});
