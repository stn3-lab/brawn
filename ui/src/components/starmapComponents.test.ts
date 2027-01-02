import { afterEach, test } from "vitest";
import assert from "node:assert/strict";

import { h } from "preact";

import { createHappyDom, flush, installHappyDomGlobals, mountPreact as mountComponent } from "../../../tests/helpers/happyDom";
import {
  emptyState,
  normalizeCockpitState,
  type CockpitAdapter,
  type CockpitContext,
  type CockpitNode,
  type CockpitPendingCompletion,
  type CockpitUpdate,
} from "../cockpit/cockpitContract";
import { attentionReasonText, buildBrainAttentionPrompt } from "../cockpit/failureDiagnostics";
import { HttpCockpitAdapter } from "../cockpit/httpAdapter";
import type { HttpDaemonClient } from "../cockpit/httpClient";
import { EN, ZH, setLanguage } from "../i18n";
import {
  SidePanelErrorBanner,
  SidePanelReconnectButton,
  SidePanelSessionModeToggle,
  SidePanelUpdateBanners,
  SidePanelUpdatePanel,
} from "./SidePanelOverlays";
import { AttentionBanner } from "./starmap/AttentionBanner";
import { ContextPopover, NodePopover } from "./starmap/NodePopover";
import { StarMapView } from "./starmap/StarMapView";
import {
  OnboardingCard,
  type OnboardingAction,
} from "./starmap/OnboardingCard";
import {
  PendingCapsule,
  type PendingCapsuleActionPayload,
} from "./starmap/PendingCapsule";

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

    // Centered session capsule stays anchored & clickable in Standby, holds Standby look while revealPending,
    // and lights up in place to Active when revealed.
    let modeToggles = 0;
    const unmountMode = mountComponent(
      h(SidePanelSessionModeToggle, {
        visible: true,
        enabled: false,
        busy: false,
        onToggle: () => {
          modeToggles += 1;
        },
      }),
      host,
    );
    const modeBtn = host.querySelector<HTMLButtonElement>("[data-session-mode]")!;
    assert.ok(modeBtn);
    assert.equal(modeBtn.hidden, false, "Standby must keep the session capsule anchored and visible");
    assert.equal(modeBtn.getAttribute("role"), "switch");
    assert.equal(modeBtn.getAttribute("aria-checked"), "false");
    assert.equal(modeBtn.dataset.sessionMode, "standby");
    assert.equal(modeBtn.dataset.revealState, "visible");
    assert.equal(modeBtn.classList.contains("is-standby"), true);
    assert.equal(modeBtn.classList.contains("is-active"), false);
    assert.equal(modeBtn.disabled, false);
    assert.equal(modeBtn.textContent, "Standby");
    assert.ok(modeBtn.querySelector(".side-mode-power-icon"));
    assert.equal(modeBtn.querySelector(".side-mode-dot"), null);
    modeBtn.click();
    assert.equal(modeToggles, 1, "Clicking Standby capsule must fire onToggle");

    // Pending post-boot reveal keeps capsule visible in Standby look and disabled until boot completes.
    mountComponent(
      h(SidePanelSessionModeToggle, {
        visible: true,
        enabled: true,
        busy: false,
        revealPending: true,
        revealing: false,
        onToggle: () => {
          modeToggles += 1;
        },
      }),
      host,
    );
    assert.equal(host.querySelector("[data-session-mode]"), modeBtn);
    assert.equal(modeBtn.hidden, false);
    assert.equal(modeBtn.getAttribute("role"), "switch");
    assert.equal(modeBtn.getAttribute("aria-checked"), "true");
    assert.equal(modeBtn.dataset.sessionMode, "active");
    assert.equal(modeBtn.dataset.revealState, "pending");
    assert.equal(modeBtn.classList.contains("is-standby"), true);
    assert.equal(modeBtn.classList.contains("is-active"), false);
    assert.equal(modeBtn.classList.contains("is-revealing"), false);
    assert.equal(modeBtn.disabled, true);
    assert.equal(modeBtn.textContent, "Standby");
    assert.ok(modeBtn.querySelector(".side-mode-power-icon"));
    modeBtn.click();
    assert.equal(modeToggles, 1, "Mid-boot revealPending must block accidental double-click toggle");

    // Once revealed, the same button transitions in place to luminous Active and stays interactive to pause.
    mountComponent(
      h(SidePanelSessionModeToggle, {
        visible: true,
        enabled: true,
        busy: false,
        revealPending: false,
        revealing: true,
        onToggle: () => {
          modeToggles += 1;
        },
      }),
      host,
    );
    assert.equal(host.querySelector("[data-session-mode]"), modeBtn);
    assert.equal(modeBtn.hidden, false);
    assert.equal(modeBtn.getAttribute("role"), "switch");
    assert.equal(modeBtn.getAttribute("aria-checked"), "true");
    assert.equal(modeBtn.dataset.sessionMode, "active");
    assert.equal(modeBtn.dataset.revealState, "revealing");
    assert.equal(modeBtn.classList.contains("is-active"), true);
    assert.equal(modeBtn.classList.contains("is-standby"), false);
    assert.equal(modeBtn.classList.contains("is-revealing"), true);
    assert.equal(modeBtn.disabled, false);
    assert.equal(modeBtn.textContent, "Active");
    assert.ok(modeBtn.querySelector(".side-mode-dot"));
    assert.ok(modeBtn.querySelector(".side-mode-pause-icon"));
    assert.equal(modeBtn.querySelector(".side-mode-power-icon"), null);
    modeBtn.click();
    assert.equal(modeToggles, 2);

    mountComponent(
      h(SidePanelSessionModeToggle, {
        visible: false,
        enabled: true,
        busy: false,
      }),
      host,
    );
    const hiddenBtn = host.querySelector<HTMLButtonElement>("[data-session-mode]")!;
    assert.equal(hiddenBtn.hidden, true);
    assert.equal(hiddenBtn.dataset.revealState, "hidden");
    unmountMode();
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
    assert.equal(host.querySelector("[data-brain-standby-hint]"), null);
    assert.equal(host.querySelector("img"), null);

    // Standby activatable Brain Orb includes click-to-activate hint alongside context telemetry.
    mountComponent(
      h(ContextPopover, { context, standbyActivatable: true }),
      host,
    );
    const hintEl = host.querySelector<HTMLElement>("[data-brain-standby-hint]");
    assert.ok(hintEl);
    assert.match(hintEl.textContent ?? "", /click the Brain Orb/i);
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

    // Errored NodePopover with missing failure_code still renders fallback reason + Locate Error button.
    const located: string[] = [];
    const interruptedNode = makeNode({
      id: "worker-int",
      status: "interrupted",
      failure_code: null,
      failure_detail: "worker_exited",
      attention: {
        active: true,
        code: "failed",
        sourceJobId: "worker-int",
        resolved: false,
        resolvedBy: "",
        resolvedByJobId: "",
        resolvedAt: null,
      },
    });
    mountComponent(
      h(NodePopover, {
        base: interruptedNode,
        node: interruptedNode,
        pending: false,
        onLocateError: (id) => located.push(id),
      }),
      host,
    );
    assert.match(
      host.querySelector(".gi-failure-head strong")?.textContent ?? "",
      /interrupted|exited/i,
    );
    host.querySelector<HTMLButtonElement>('[data-popover-locate="worker-int"]')!.click();
    assert.deepEqual(located, ["worker-int"]);

    unmountNode();
    assert.equal(host.childNodes.length, 0);
  } finally {
    await cleanup();
  }
});

test("AttentionBanner & StarMapView render red-light reasons with fallbacks, dispatch Ask Brain prompt with busy state, and dismiss inline", async () => {
  const dom = installHappyDomGlobals({
    width: 440,
    height: 720,
    layoutBox: { width: 440, height: 180 },
    noopRaf: true,
  });
  setLanguage("en");
  try {
    // 1. Human-readable fallback reasons are never blank for interrupted / worker_exited / missing error.
    const interruptedNode = makeNode({
      id: "err-1",
      jobId: "job-err-1",
      title: "Migrate auth middleware",
      status: "interrupted",
      failure_code: null,
      failure_detail: "worker_exited",
      endedAt: 1_700_000_300,
      attention: {
        active: true,
        code: "failed",
        sourceJobId: "job-err-1",
        resolved: false,
        resolvedBy: "",
        resolvedByJobId: "",
        resolvedAt: null,
      },
    });
    const missingErrNode = makeNode({
      id: "err-2",
      jobId: "job-err-2",
      title: "Update billing webhook",
      status: "",
      activity: "",
      failure_code: null,
      failure_detail: null,
      endedAt: 1_700_000_200,
      attention: {
        active: true,
        code: "",
        sourceJobId: "job-err-2",
        resolved: false,
        resolvedBy: "",
        resolvedByJobId: "",
        resolvedAt: null,
      },
    });
    const thirdErrNode = makeNode({
      id: "err-3",
      jobId: "job-err-3",
      title: "Cleanup old fixtures",
      status: "failed",
      failure_code: "timed_out",
      failure_duration_sec: 90,
      failure_touched_files: false,
      endedAt: 1_700_000_100,
      attention: {
        active: true,
        code: "failed",
        sourceJobId: "job-err-3",
        resolved: false,
        resolvedBy: "",
        resolvedByJobId: "",
        resolvedAt: null,
      },
    });

    assert.match(attentionReasonText(interruptedNode), /interrupted|exited/i);
    assert.ok(attentionReasonText(missingErrNode).trim().length > 0);
    assert.match(attentionReasonText(thirdErrNode), /Timed out/i);

    const prompt = buildBrainAttentionPrompt([interruptedNode, missingErrNode]);
    assert.match(prompt, /Migrate auth middleware/);
    assert.match(prompt, /job-err-1/);
    assert.match(prompt, /auto-resume, supersede, or archive/i);

    // 2. Direct AttentionBanner check: shows up to 2 task titles + overflow +1.
    const bannerHost = dom.document.createElement("div");
    dom.document.body.append(bannerHost);
    const unmountBanner = mountComponent(
      h(AttentionBanner, {
        nodes: [interruptedNode, missingErrNode, thirdErrNode],
      }),
      bannerHost,
    );
    assert.equal(
      bannerHost.querySelector("[data-attention-tasks]")?.textContent,
      "Migrate auth middleware · Update billing webhook",
    );
    assert.equal(
      bannerHost.querySelector("[data-attention-overflow]")?.textContent,
      "+1",
    );
    assert.match(
      bannerHost.querySelector("[data-attention-reason]")?.textContent ?? "",
      /interrupted|exited/i,
    );
    unmountBanner();

    // 3. Full StarMapView integration: Ask Brain busy state + prompt dispatch + Locate + inline Dismiss + unavailable messaging fallback.
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const sentPrompts: string[] = [];
    const dismissedJobs: string[] = [];
    const locatedIds: Array<string | undefined> = [];
    const notices: string[] = [];
    let resolvePrompt: (() => void) | null = null;

    const adapter = {
      fetchState: async () => emptyState(),
      prefillOrSendPrompt: (text: string) => {
        sentPrompts.push(text);
        return new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        });
      },
      dismissAttention: async (jobId: string) => {
        dismissedJobs.push(jobId);
      },
    } as unknown as CockpitAdapter;

    const state = {
      ...emptyState(),
      nodes: [interruptedNode, missingErrNode],
    };

    const unmountStar = mountComponent(
      h(StarMapView, {
        state,
        adapter,
        hostCanMessage: true,
        onOpenFull: (id) => locatedIds.push(id),
        onNotify: (msg) => notices.push(msg),
      }),
      root,
    );

    const askBtn = root.querySelector<HTMLButtonElement>('[data-attention-act="ask-brain"]')!;
    assert.ok(askBtn);
    assert.equal(askBtn.disabled, false);

    // Click Ask Brain -> disables & shows busy feedback while promise is pending.
    askBtn.click();
    await flush(2);
    assert.equal(sentPrompts.length, 1);
    assert.match(sentPrompts[0]!, /Migrate auth middleware/);
    assert.equal(askBtn.disabled, true);
    assert.equal(askBtn.getAttribute("aria-busy"), "true");
    assert.match(askBtn.textContent ?? "", /Sending/);

    resolvePrompt!();
    await flush(3);
    assert.equal(askBtn.disabled, false);

    // Click Locate Error -> delegates primary errored node id to onOpenFull.
    root.querySelector<HTMLButtonElement>('[data-attention-act="locate"]')!.click();
    assert.deepEqual(locatedIds, ["err-1"]);

    // Click Dismiss -> calls adapter.dismissAttention for all active attention jobs and notifies.
    root.querySelector<HTMLButtonElement>('[data-attention-act="dismiss"]')!.click();
    await flush(3);
    assert.deepEqual(dismissedJobs, ["job-err-1", "job-err-2"]);
    assert.match(notices.at(-1) ?? "", /cleared|archived/i);

    // When hostCanMessage is false, clicking Ask Brain handles gracefully without calling prefillOrSendPrompt.
    mountComponent(
      h(StarMapView, {
        state,
        adapter,
        hostCanMessage: false,
        onNotify: (msg) => notices.push(msg),
      }),
      root,
    );
    root.querySelector<HTMLButtonElement>('[data-attention-act="ask-brain"]')!.click();
    await flush(3);
    assert.equal(sentPrompts.length, 1, "must not call prefillOrSendPrompt when host messaging is unavailable");
    assert.match(notices.at(-1) ?? "", /unavailable/i);

    // 4. Inline Dismiss wired through real HttpCockpitAdapter clears both terminal failure and completed changes_requested alerts.
    const apiActions: Array<{ action: string; body: Record<string, unknown> }> = [];
    let refreshedCount = 0;
    const completedReviewAlert = makeNode({
      id: "review-node-1",
      jobId: "job-review-1",
      title: "Cross-review payment guard",
      status: "completed",
      tone: "warn",
      orbState: "completed",
      review: {
        status: "rejected",
        summary: "Missing idempotency check",
        implementer: "dsh",
        reviewer: "codex",
        crossReviewed: true,
      },
      endedAt: 1_700_000_250,
      attention: {
        active: true,
        code: "changes_requested",
        sourceJobId: "job-review-1",
        resolved: false,
        resolvedBy: "",
        resolvedByJobId: "",
        resolvedAt: null,
      },
    });
    const realState = {
      ...emptyState(),
      session: {
        ...emptyState().session,
        conversationId: "conv-real-dismiss",
        scoped: true,
        unbound: false,
      },
      nodes: [interruptedNode, completedReviewAlert],
    };
    const realAdapter = new HttpCockpitAdapter({
      client: {
        taskActionList: async (action: string, body: Record<string, unknown>) => {
          apiActions.push({ action, body });
          return { ok: true };
        },
      } as unknown as HttpDaemonClient,
      cockpitState: () => realState,
      refresh: async () => {
        refreshedCount += 1;
      },
      notify: (msg) => notices.push(msg),
      openFullPanel: () => undefined,
    });

    mountComponent(
      h(StarMapView, {
        state: realState,
        adapter: realAdapter,
        hostCanMessage: true,
        onNotify: (msg) => notices.push(msg),
      }),
      root,
    );
    root.querySelector<HTMLButtonElement>('[data-attention-act="dismiss"]')!.click();
    await flush(4);

    assert.equal(refreshedCount, 2);
    assert.deepEqual(apiActions, [
      {
        action: "dismiss-attention",
        body: {
          job_id: "job-err-1",
          node_id: "err-1",
          reason: "dismissed in cockpit",
          conversation_id: "conv-real-dismiss",
        },
      },
      {
        action: "dismiss-attention",
        body: {
          job_id: "job-review-1",
          node_id: "review-node-1",
          reason: "dismissed in cockpit",
          conversation_id: "conv-real-dismiss",
        },
      },
    ]);

    unmountStar();
  } finally {
    dom.restore();
  }
});

test("AttentionBanner switches CTAs for auth_required / network_error, launches login, copies commands and re-probes after login", async () => {
  const dom = installHappyDomGlobals({
    width: 440,
    height: 720,
    layoutBox: { width: 440, height: 180 },
    noopRaf: true,
  });
  setLanguage("en");
  try {
    const authNode = makeNode({
      id: "job-auth-1",
      jobId: "job-auth-1",
      title: "Ship billing fix",
      subtitle: "Antigravity CLI",
      vendor: "agy",
      provider: "google",
      status: "failed",
      failure_code: "auth_required",
      failure_detail: "not logged in",
      endedAt: 1_700_000_300,
      attention: {
        active: true,
        code: "failed",
        sourceJobId: "job-auth-1",
        resolved: false,
        resolvedBy: "",
        resolvedByJobId: "",
        resolvedAt: null,
      },
    });
    const netNode = makeNode({
      id: "job-net-1",
      jobId: "job-net-1",
      title: "Fetch upstream data",
      subtitle: "Codex",
      vendor: "codex",
      provider: "openai",
      status: "failed",
      failure_code: "network_error",
      failure_detail: "ECONNRESET",
      endedAt: 1_700_000_200,
      attention: {
        active: true,
        code: "failed",
        sourceJobId: "job-net-1",
        resolved: false,
        resolvedBy: "",
        resolvedByJobId: "",
        resolvedAt: null,
      },
    });

    // 1. auth_required with known executor -> Sign in to <Agent> primary + Retry + Dismiss.
    const bannerHost = dom.document.createElement("div");
    dom.document.body.append(bannerHost);
    const signIns: Array<{ executor: string; nodeId: string }> = [];
    const retries: string[] = [];
    const unmountBanner = mountComponent(
      h(AttentionBanner, {
        nodes: [authNode],
        onSignIn: (executor, node) => signIns.push({ executor, nodeId: node.id }),
        onRetry: (node) => retries.push(node.id),
      }),
      bannerHost,
    );
    assert.equal(bannerHost.querySelector("[data-attention-kind]")?.getAttribute("data-attention-kind"), "auth_required");
    const signInBtn = bannerHost.querySelector<HTMLButtonElement>('[data-attention-act="sign-in"]');
    assert.ok(signInBtn);
    assert.equal(signInBtn.textContent, "Sign in to Antigravity CLI");
    assert.equal(signInBtn.getAttribute("data-attention-executor"), "agy");
    assert.equal(bannerHost.querySelector('[data-attention-act="ask-brain"]'), null);
    assert.equal(
      bannerHost.querySelector('[data-attention-act="locate"]'),
      null,
      "auth_required with a known executor keeps a crisp 3-button bar",
    );
    const authActs = [...bannerHost.querySelectorAll<HTMLButtonElement>('[data-attention-act]')].map(
      (btn) => btn.getAttribute("data-attention-act"),
    );
    assert.deepEqual(authActs, ["sign-in", "retry", "dismiss"]);
    assert.deepEqual(
      [...bannerHost.querySelectorAll(".gi-attention-primary")].map((el) => el.getAttribute("data-attention-act")),
      ["sign-in"],
    );
    const authRetry = bannerHost.querySelector<HTMLButtonElement>('[data-attention-act="retry"]');
    assert.ok(authRetry);
    assert.equal(authRetry.textContent, "Retry task");
    assert.ok(bannerHost.querySelector('[data-attention-act="dismiss"]'));
    signInBtn.click();
    await flush(2);
    authRetry.click();
    await flush(2);
    assert.deepEqual(signIns, [{ executor: "agy", nodeId: "job-auth-1" }]);
    assert.deepEqual(retries, ["job-auth-1"]);
    unmountBanner();

    // 2. network_error -> Retry now primary + Locate + Dismiss.
    const unmountNet = mountComponent(
      h(AttentionBanner, {
        nodes: [netNode],
        onRetry: (node) => retries.push(node.id),
      }),
      bannerHost,
    );
    assert.equal(bannerHost.querySelector("[data-attention-kind]")?.getAttribute("data-attention-kind"), "network_error");
    const retryBtn = bannerHost.querySelector<HTMLButtonElement>('[data-attention-act="retry"]');
    assert.ok(retryBtn);
    assert.equal(retryBtn.textContent, "Retry now");
    assert.equal(bannerHost.querySelector('[data-attention-act="sign-in"]'), null);
    assert.equal(
      bannerHost.querySelector('[data-attention-act="ask-brain"]'),
      null,
      "network_error never renders Ask Brain alongside Retry",
    );
    assert.ok(bannerHost.querySelector('[data-attention-act="locate"]'));
    assert.ok(bannerHost.querySelector('[data-attention-act="dismiss"]'));
    const netActs = [...bannerHost.querySelectorAll<HTMLButtonElement>('[data-attention-act]')].map(
      (btn) => btn.getAttribute("data-attention-act"),
    );
    assert.deepEqual(netActs, ["retry", "locate", "dismiss"]);
    assert.deepEqual(
      [...bannerHost.querySelectorAll(".gi-attention-primary")].map((el) => el.getAttribute("data-attention-act")),
      ["retry"],
    );

    retryBtn.click();
    await flush(2);
    assert.deepEqual(retries, ["job-auth-1", "job-net-1"]);
    unmountNet();

    // 3. zh copy lives naturally in Chinese.
    setLanguage("zh");
    const unmountZh = mountComponent(
      h(AttentionBanner, {
        nodes: [authNode],
        onSignIn: () => undefined,
        onRetry: () => undefined,
      }),
      bannerHost,
    );
    assert.equal(
      bannerHost.querySelector('[data-attention-act="sign-in"]')?.textContent,
      "登录 Antigravity CLI",
    );
    assert.equal(
      bannerHost.querySelector('[data-attention-act="retry"]')?.textContent,
      "重试任务",
    );
    assert.equal(bannerHost.querySelector('[data-attention-act="ask-brain"]'), null);
    assert.equal(bannerHost.querySelector('[data-attention-act="locate"]'), null);
    unmountZh();
    setLanguage("en");

    // 4. StarMapView: login with launch fallback copies command + toast, then re-probes on window focus and stops when ready.
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const notices: string[] = [];
    const loginCalls: unknown[][] = [];
    const retryCalls: unknown[][] = [];
    let probeCount = 0;
    let probeResult: Array<{ name: string; available: boolean; path: string; version: string; isDefault: boolean; readiness?: "ready" | "needs_setup"; readinessReason?: "auth_expired" }> = [
      { name: "agy", available: true, path: "/bin/agy", version: "1.0", isDefault: false, readiness: "needs_setup", readinessReason: "auth_expired" },
    ];
    const copiedTexts: string[] = [];
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copiedTexts.push(text);
          },
        },
      },
    });
    try {
      const adapter = {
        fetchState: async () => emptyState(),
        probeExecutors: async () => {
          probeCount += 1;
          return probeResult;
        },
        openExecutorLogin: async (...args: unknown[]) => {
          loginCalls.push(args);
          return {
            ok: true,
            launched: false,
            mode: "open",
            executor: "agy",
            command: "agy login",
            launch_target: "command",
          };
        },
        retryTask: async (...args: unknown[]) => {
          retryCalls.push(args);
          return { ok: true, jobId: "job-new", retriedFrom: String(args[0]) };
        },
        dismissAttention: async () => undefined,
      } as unknown as CockpitAdapter;

      const state = { ...emptyState(), nodes: [authNode] };
      const unmountStar = mountComponent(
        h(StarMapView, {
          state,
          adapter,
          hostCanMessage: true,
          onNotify: (msg) => notices.push(msg),
        }),
        root,
      );
      root.querySelector<HTMLButtonElement>('[data-attention-act="sign-in"]')!.click();
      await flush(4);
      assert.deepEqual(loginCalls, [["agy"]]);
      assert.deepEqual(copiedTexts, ["agy login"]);
      assert.match(notices.at(-1) ?? "", /agy login/);

      // Retry from the banner calls adapter.retryTask with the task job id.
      root.querySelector<HTMLButtonElement>('[data-attention-act="retry"]')!.click();
      await flush(4);
      assert.deepEqual(retryCalls, [["job-auth-1"]]);

      // After launching login, focus triggers executor re-probe.
      const beforeFocus = probeCount;
      dom.window.dispatchEvent(new dom.window.Event("focus"));
      await flush(4);
      assert.ok(probeCount > beforeFocus, "focus should trigger a post-login re-probe");

      // Once the executor is ready, re-probe stops.
      probeResult = [
        { name: "agy", available: true, path: "/bin/agy", version: "1.0", isDefault: false, readiness: "ready" },
      ];
      dom.window.dispatchEvent(new dom.window.Event("focus"));
      await flush(4);
      const settledCount = probeCount;
      dom.window.dispatchEvent(new dom.window.Event("focus"));
      await flush(4);
      assert.equal(probeCount, settledCount, "re-probe stops once the executor is ready");
      unmountStar();
    } finally {
      if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  } finally {
    dom.restore();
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

test("StarMapView shows context arc/badge on agy and codex and hides them only when supportsContextTelemetry is false", async () => {
  const dom = installHappyDomGlobals({
    width: 440,
    height: 720,
    layoutBox: { width: 440, height: 180 },
    noopRaf: true,
  });
  setLanguage("en");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);

    // 1. Antigravity: context arc & badge shown.
    const agyState = normalizeCockpitState({
      host_id: "agy",
      context: { total_used_tokens: 80_000, window_limit: 400_000, used_pct: 20 },
    });
    const unmount = mountComponent(h(StarMapView, { state: agyState }), root);
    assert.equal(
      root.querySelector<HTMLElement>('[data-star-node="brain"]')?.dataset.contextTelemetry,
      "true",
    );
    assert.ok(root.querySelector(".gi-context-arc-svg"));
    assert.match(root.querySelector("[data-context-badge]")?.textContent ?? "", /20% · 80\.0k/);

    // 2. Codex Desktop (omitted host_capabilities -> defaults supportsContextTelemetry: true):
    // displays its real context window ring and token count just like Antigravity.
    const codexState = normalizeCockpitState({
      host_id: "codex",
      context: { total_used_tokens: 64_000, window_limit: 200_000, used_pct: 32 },
    });
    mountComponent(h(StarMapView, { state: codexState }), root);
    assert.equal(
      root.querySelector<HTMLElement>('[data-star-node="brain"]')?.dataset.contextTelemetry,
      "true",
    );
    assert.ok(root.querySelector(".gi-context-arc-svg"));
    assert.match(root.querySelector("[data-context-badge]")?.textContent ?? "", /32% · 64\.0k/);

    // 3. Generic host (omitted host_capabilities -> defaults supportsContextTelemetry: false):
    // hides context ring SVG and badge.
    const genericState = normalizeCockpitState({
      host_id: "generic",
      context: { total_used_tokens: 0, window_limit: 512_000, used_pct: 0 },
    });
    mountComponent(h(StarMapView, { state: genericState }), root);
    assert.equal(
      root.querySelector<HTMLElement>('[data-star-node="brain"]')?.dataset.contextTelemetry,
      "false",
    );
    assert.equal(root.querySelector(".gi-context-arc-svg"), null);
    assert.equal(root.querySelector("[data-context-badge]"), null);

    unmount();

    // ContextPopover omits percentage/buckets when supportsContextTelemetry is false.
    const popHost = dom.document.createElement("div");
    dom.document.body.append(popHost);
    const unmountPop = mountComponent(
      h(ContextPopover, {
        context: genericState.context,
        brainProvider: "generic",
        supportsContextTelemetry: false,
      }),
      popHost,
    );
    assert.equal(popHost.querySelector(".gi-pop-head strong")?.textContent, "Brain");
    assert.equal(popHost.querySelector(".gi-pop-kv-grid"), null);
    assert.match(popHost.textContent ?? "", /No context telemetry yet/);
    unmountPop();
  } finally {
    dom.restore();
  }
});

test("OnboardingCard, SidePanelOverlays, and HttpCockpitAdapter render Codex-native copy without AGY wording", async () => {
  const { host, cleanup } = createHappyDom();
  try {
    setLanguage("en");
    const baseWelcome = {
      executors: [
        { name: "dsh", available: true, path: "/bin/dsh", version: "1.0", is_default: true },
        { name: "codex", available: true, path: "/bin/codex", version: "2.0", is_default: false },
      ],
      onboarding: { needed: true, completed_at: null },
    };

    // Codex onboarding avoids /brawn and Antigravity Sidecar wording.
    const codexWelcome = normalizeCockpitState({ host_id: "codex", ...baseWelcome });
    const unmount = mountComponent(
      h(OnboardingCard, {
        state: codexWelcome,
        onboardingDismissedLocal: false,
        recheckBusy: false,
      }),
      host,
    );
    assert.equal(
      host.querySelector<HTMLElement>("[data-onboarding-card]")?.dataset.onboardingHost,
      "codex",
    );
    const codexGuideEn = host.querySelector(".gi-onboarding-guide")?.textContent ?? "";
    assert.match(codexGuideEn, /Codex/i);
    assert.match(codexGuideEn, /Brawn MCP/i);
    assert.doesNotMatch(codexGuideEn, /\/brawn|Antigravity|Sidecar/i);

    setLanguage("zh");
    mountComponent(
      h(OnboardingCard, {
        state: codexWelcome,
        onboardingDismissedLocal: false,
        recheckBusy: false,
      }),
      host,
    );
    const codexGuideZh = host.querySelector(".gi-onboarding-guide")?.textContent ?? "";
    assert.match(codexGuideZh, /Codex/);
    assert.doesNotMatch(codexGuideZh, /\/brawn|Antigravity|Sidecar/i);

    // Antigravity onboarding preserves /brawn copy untouched.
    setLanguage("en");
    const agyWelcome = normalizeCockpitState({ host_id: "agy", ...baseWelcome });
    mountComponent(
      h(OnboardingCard, {
        state: agyWelcome,
        onboardingDismissedLocal: false,
        recheckBusy: false,
      }),
      host,
    );
    assert.match(host.querySelector(".gi-onboarding-guide")?.textContent ?? "", /\/brawn/);
    unmount();

    // Update overlays branch reload guidance on Codex vs Antigravity.
    const unmountPanel = mountComponent(
      h(SidePanelUpdatePanel, {
        update: makeUpdate(),
        hostId: "codex",
        supportsSidecar: false,
        upgradedVersion: "0.3.0",
        upgradeBusy: false,
      }),
      host,
    );
    assert.match(
      host.querySelector("[data-update-reload]")?.textContent ?? "",
      /Restart ChatGPT Desktop \/ Codex to reload the updated Brawn plugin/,
    );
    assert.doesNotMatch(host.textContent ?? "", /Antigravity/);
    unmountPanel();

    // Session mode active hint avoids AGY in ZH when hostId is codex.
    setLanguage("zh");
    const unmountMode = mountComponent(
      h(SidePanelSessionModeToggle, {
        visible: true,
        enabled: true,
        busy: false,
        hostId: "codex",
      }),
      host,
    );
    const modeTip = host.querySelector<HTMLButtonElement>("[data-session-mode]")?.title ?? "";
    assert.match(modeTip, /Codex/);
    assert.doesNotMatch(modeTip, /AGY/);
    unmountMode();

    // HttpCockpitAdapter upgrade and pause toasts are Codex-aware.
    setLanguage("en");
    const notices: string[] = [];
    const adapter = new HttpCockpitAdapter({
      client: {
        selfUpgrade: async () => ({ ok: true, version: "0.3.0", requires_reload: true }),
        setSessionOrchestrationMode: async () => ({
          ok: true,
          active_jobs_count: 0,
          active_same_cwd_count: 0,
        }),
      } as unknown as HttpDaemonClient,
      cockpitState: () => codexWelcome,
      refresh: async () => undefined,
      notify: (msg) => notices.push(msg),
      openFullPanel: () => undefined,
    });
    await adapter.selfUpgrade();
    await adapter.setSessionOrchestrationMode("conv-codex", false);
    assert.match(notices[0] ?? "", /restart ChatGPT Desktop \/ Codex/i);
    assert.doesNotMatch(notices[0] ?? "", /Antigravity/i);
    assert.match(notices[1] ?? "", /native Codex mode/i);
    assert.doesNotMatch(notices[1] ?? "", /AGY/i);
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
