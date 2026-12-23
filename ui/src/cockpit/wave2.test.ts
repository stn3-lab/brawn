import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { h, render } from "preact";

import {
  installHappyDomGlobals,
  renderPendingCapsuleHtml as pendingCapsuleMarkup,
  renderScorecardHtml,
  flush,
} from "../../../tests/helpers/happyDom";
import { topologyFor } from "../../../src/cockpit/bridge/topology";
import { setLanguage } from "../i18n";
import {
  BRAIN_BOOT_DURATION_SEC,
  BRAIN_REDUCED_TRANSITION_SEC,
} from "../orbFamily";
import { SidePanel, type SidePanelView } from "../components/SidePanel";
import { emptyState, normalizeCockpitState } from "./cockpitContract";
import type {
  CockpitAdapter,
  CockpitNode,
  CockpitPendingCompletion,
  CockpitRecentSession,
  CockpitState,
} from "./cockpitContract";
import { SessionSwitcher } from "../components/CockpitChrome";
import { CockpitView } from "../components/CockpitView";
import { GitGraphView } from "../components/GitGraphView";
import { StarMapView } from "../components/starmap/StarMapView";
import {
  HOVER_INTENT_MS,
  selectVisibleSettledGems,
  STAR_SETTLED_COLLAPSED_ROWS,
  STAR_SETTLED_VISIBLE_DEFAULT,
} from "./miniTopo";
import {
  computeStarMapLayout,
  STAR_ACTIVE_MIN_HEIGHT,
  STAR_IDLE_HEIGHT,
  STAR_MIN_HEIGHT,
  starSettledGemColumns,
} from "./topoLayout";

afterEach(() => {
  setLanguage("auto");
});

function installRichDom() {
  return installHappyDomGlobals({
    width: 440,
    height: 720,
    layoutBox: {
      width: 440,
      height: 40,
      clientHeight: 164,
      scrollHeight: 200,
    },
  });
}

function makeNode(overrides: Partial<CockpitNode> = {}): CockpitNode {
  return {
    id: "job-1",
    title: "Implement ledger fix",
    subtitle: "DSH",
    vendor: "dsh",
    provider: "deepseek",
    model: "deepseek-chat",
    orbState: "completed",
    tone: "pass",
    pill: "done",
    col: 1,
    row: 0,
    jobId: "job-1",
    sessionId: "sess-123",
    status: "completed",
    diffStat: "+10 -2",
    elapsedSec: 42,
    tokens: 12000,
    cacheHit: 0.72,
    attemptCount: 1,
    attempts: [],
    activity: "Done",
    note: "",
    review: null,
    files: [{ path: "src/ledger.ts", additions: 10, deletions: 2, outside: false }],
    logTail: [],
    summary: "Implemented ledger fix cleanly.",
    effectiveCwd: "/workspace/brawn",
    projectRoot: "/workspace/brawn",
    attention: {
      active: false,
      code: "",
      sourceJobId: "",
      resolved: false,
      resolvedBy: "",
      resolvedByJobId: "",
      resolvedAt: 0,
    },
    failure_code: null,
    failure_duration_sec: null,
    failure_touched_files: false,
    failure_detail: "",
    dependsOn: [],
    createdAt: 1_700_000_000,
    startedAt: 1_700_000_000,
    finishedAt: 1_700_000_042,
    endedAt: 1_700_000_042,
    batchId: "batch-1",
    ...overrides,
  };
}

function makeBrainNode(): CockpitNode {
  return makeNode({
    id: "brain",
    jobId: "",
    sessionId: undefined,
    title: "Main session",
    subtitle: "AGY",
    vendor: "agy",
    provider: "google",
    orbState: "queued",
    tone: "queued",
    status: "idle",
    files: [],
    elapsedSec: 0,
  });
}

function makeBaseState(overrides: Partial<CockpitState> = {}): CockpitState {
  const base = emptyState();
  return {
    ...base,
    session: {
      ...base.session,
      conversationId: "conv-wave2",
      title: "Wave 2 Session",
      scoped: true,
      orchestrationEnabled: false,
    },
    nodes: [makeBrainNode()],
    ...overrides,
  };
}

function makeAdapter(overrides: Partial<CockpitAdapter> = {}): CockpitAdapter {
  return {
    fetchState: async () => makeBaseState(),
    setGranularity: async () => undefined,
    cancelJob: async () => undefined,
    getJobDetails: async () => ({}),
    updateMonitorSettings: async () => undefined,
    ...overrides,
  };
}

function makePending(
  id: string,
  overrides: Partial<CockpitPendingCompletion> = {},
): CockpitPendingCompletion {
  return {
    id,
    jobId: id,
    title: `Task ${id}`,
    executor: "dsh",
    completedAt: 1_700_000_000,
    wakeDeferredAt: 1_700_000_010,
    autoReturnStatus: "manual_mode",
    autoReturnAt: null,
    graceSec: 15,
    holdManual: true,
    holdReason: "manual_mode",
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * 1. Bottom Footer Chrome (Sidecar + Standalone) + Unified Toast + SessionSwitcher
 * ------------------------------------------------------------------ */

test("SidePanel restores 3-zone bottom footer, hides topbar in sidecar, keeps session switcher in standalone topbar, and unifies toast", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(root as unknown as Node);

    let reconnected = 0;
    const baseView = (overrides: Partial<SidePanelView> = {}): SidePanelView => ({
      activeProject: {
        projectRoot: "/workspace/brawn",
        projectName: "brawn",
      },
      hostCanMessage: true,
      hostMode: "sidecar",
      connectionStatus: "connected",
      onReconnect: () => {
        reconnected += 1;
      },
      notice: "",
      noticeKind: "info",
      toolError: "",
      cockpitState: makeBaseState(),
      cockpitAdapter: makeAdapter(),
      ...overrides,
    });

    // Sidecar mode: topbar hidden; 3-zone bottom footer hosts Reconnect (left),
    // centered Active capsule (center), and Update pill + Settings (right).
    render(h(SidePanel, { view: baseView() }), root);
    await flush(2);
    const shell = root.querySelector<HTMLElement>(".side-shell")!;
    const topbar = root.querySelector<HTMLElement>("[data-side-topbar]")!;
    const switcher = root.querySelector<HTMLElement>("[data-session-switcher]")!;
    const body = root.querySelector<HTMLElement>("[data-side-body]")!;
    const footer = root.querySelector<HTMLElement>("[data-side-footer]")!;
    const footerLeft = root.querySelector<HTMLElement>("[data-side-footer-left]")!;
    const footerCenter = root.querySelector<HTMLElement>("[data-side-footer-center]")!;
    const footerRight = root.querySelector<HTMLElement>("[data-side-footer-right]")!;
    const reconnect = root.querySelector<HTMLElement>("[data-side-reconnect]")!;
    const modeCapsule = root.querySelector<HTMLElement>("[data-session-mode]")!;
    const settings = root.querySelector<HTMLElement>("[data-side-settings]")!;
    const toast = root.querySelector<HTMLElement>("[data-side-toast]")!;

    assert.equal(shell.dataset.hostMode, "sidecar");
    assert.equal(shell.classList.contains("is-sidecar"), true);
    assert.equal(topbar.hidden, true);
    assert.equal(switcher.hidden, true);
    assert.ok(footer);
    assert.ok(footerLeft.contains(reconnect));
    assert.ok(footerCenter.contains(modeCapsule));
    assert.ok(footerRight.contains(settings));
    assert.ok(
      Boolean(body.compareDocumentPosition(footer) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
      "bottom footer must follow the scrollable body & Star Map",
    );
    assert.equal(root.querySelector<HTMLElement>("[data-side-tabs]"), null);
    assert.equal(reconnect.hidden, true);
    assert.equal(
      modeCapsule.hidden,
      true,
      "Adapter without setSessionOrchestrationMode hides the session mode capsule",
    );
    assert.equal(shell.classList.contains("is-cockpit-only"), true);
    assert.equal(root.classList.contains("is-cockpit-only"), false);
    assert.equal(root.querySelector<HTMLElement>("[data-side-detail]"), null);

    // Settings button in bottom footer opens Settings slide-over cleanly.
    settings.click();
    await flush(2);
    assert.equal(settings.getAttribute("aria-expanded"), "true");
    assert.equal(settings.classList.contains("is-open"), true);
    settings.click();
    await flush(2);
    assert.equal(settings.getAttribute("aria-expanded"), "false");

    // Reconnecting/disconnected shows the button in footer-left and invokes onReconnect on click.
    render(h(SidePanel, { view: baseView({ connectionStatus: "reconnecting" }) }), root);
    await flush(2);
    assert.equal(reconnect.hidden, false);
    assert.equal(reconnect.classList.contains("is-reconnecting"), true);
    reconnect.click();
    assert.equal(reconnected, 1);

    // Standalone mode shows topbar with ONLY session switcher; controls stay in bottom footer.
    render(
      h(SidePanel, {
        view: baseView({
          hostMode: "standalone",
          connectionStatus: "connected",
          cockpitState: makeBaseState(),
          notice: "设置已保存",
        }),
      }),
      root,
    );
    await flush(2);
    assert.equal(topbar.hidden, false);
    assert.equal(switcher.hidden, false);
    assert.equal(topbar.contains(settings), false);
    assert.equal(topbar.contains(reconnect), false);
    assert.equal(topbar.contains(modeCapsule), false);
    assert.equal(shell.classList.contains("is-sidecar"), false);
    assert.equal(reconnect.hidden, true);
    assert.equal(shell.classList.contains("is-cockpit-only"), true);
    assert.equal(toast.hidden, false);
    assert.equal(toast.textContent, "设置已保存");

    render(null, root);
  } finally {
    dom.restore();
  }
});

test("SessionSwitcher renders running/alert status dots and multi-project filter toggle", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const selected: Array<[string | null, string | null | undefined]> = [];

    const sessions: CockpitRecentSession[] = [
      {
        conversationId: "conv-a",
        title: "Alpha Session",
        projectRoot: "/workspace/brawn",
        projectName: "brawn",
        jobCount: 2,
        runningCount: 2,
        attentionCount: 0,
        active: true,
        updatedAt: 1_700_000_000,
      },
      {
        conversationId: "conv-b",
        title: "Beta Alert",
        projectRoot: "/workspace/other",
        projectName: "other",
        jobCount: 1,
        runningCount: 0,
        attentionCount: 1,
        active: false,
        updatedAt: 1_700_000_000,
      },
    ];

    render(
      h(SessionSwitcher, {
        activeConversationId: "conv-a",
        title: "Alpha Session",
        recentSessions: sessions,
        currentProjectRoot: "/workspace/brawn",
        onSelect: (id, root) => {
          selected.push([id, root]);
        },
      }),
      host as unknown as HTMLElement,
    );

    // Open popover
    const trigger = host.querySelector<HTMLElement>("[data-session-toggle]")!;
    trigger.click();
    await flush(2);

    assert.equal(host.querySelectorAll("[data-session-id]").length, 2);
    assert.ok(host.querySelector<HTMLElement>(".gi-session-dot.is-running"));
    assert.ok(host.querySelector<HTMLElement>(".gi-session-dot.is-alert"));

    // Multi-project filter toggle filters down to current project without closing popover.
    const filterBtn = host.querySelector<HTMLElement>("[data-session-project-filter]")!;
    assert.ok(filterBtn);
    filterBtn.click();
    await flush(2);
    assert.equal(host.querySelectorAll("[data-session-id]").length, 1);
    assert.equal(
      host.querySelector<HTMLElement>("[data-session-id]")?.dataset.sessionId,
      "conv-a",
    );
    assert.equal(host.querySelector<HTMLElement>("[data-session-popover]")?.hidden, false);

    // Toggle back to all projects.
    host.querySelector<HTMLElement>("[data-session-project-filter]")!.click();
    await flush(2);
    assert.equal(host.querySelectorAll("[data-session-id]").length, 2);

    // Clicking a session row invokes callback.
    host.querySelector<HTMLElement>('[data-session-id="conv-b"]')!.click();
    await flush(2);
    assert.deepEqual(selected, [["conv-b", "/workspace/other"]]);

    render(null, host as unknown as HTMLElement);
  } finally {
    dom.restore();
  }
});

/* ------------------------------------------------------------------ *
 * 2. Star Map Adaptive Height + Brain Orb Switch + Hover
 * ------------------------------------------------------------------ */

test("Star Map layout shrinks to idle height when only Brain exists and expands with active/settled nodes", () => {
  const idleLayout = computeStarMapLayout({
    width: 440,
    brain: { id: "brain", tier: "brain" },
    active: [],
    alerts: [],
    settled: [],
  });
  assert.equal(idleLayout.height, STAR_IDLE_HEIGHT);
  assert.equal(idleLayout.nodes.length, 1);
  const brainPos = idleLayout.nodes.find((n) => n.id === "brain")!;
  assert.equal(brainPos.x, 220);
  assert.ok(brainPos.y > 40 && brainPos.y < STAR_IDLE_HEIGHT - 40);

  const activeLayout = computeStarMapLayout({
    width: 440,
    brain: { id: "brain", tier: "brain" },
    active: [{ id: "run-1", tier: "active" }],
    alerts: [],
    settled: [],
  });
  assert.ok(activeLayout.height >= STAR_ACTIVE_MIN_HEIGHT);

  const settledLayout = computeStarMapLayout({
    width: 440,
    brain: { id: "brain", tier: "brain" },
    active: [],
    alerts: [],
    settled: [{ id: "done-1", tier: "settled" }],
  });
  assert.ok(settledLayout.height > STAR_IDLE_HEIGHT);
  assert.ok(settledLayout.height < STAR_MIN_HEIGHT, "idle+1 settled gem must not leave a 380px void");
  assert.equal(
    settledLayout.height,
    Math.ceil(settledLayout.settledBottom + settledLayout.margin),
  );
  assert.equal(settledLayout.nodes.some((n) => n.tier === "settled"), true);

  // Expanding/collapsing settled gems grows/shrinks downward only without shifting header or leading gems.
  for (const active of [[], [{ id: "run-1", tier: "active" as const }]]) {
    const collapsed = computeStarMapLayout({
      width: 440,
      brain: { id: "brain", tier: "brain" },
      active,
      alerts: [],
      settled: Array.from({ length: 23 }, (_, idx) => ({
        id: `s-${idx}`,
        tier: "settled" as const,
      })),
      settledTrailingSlot: true,
    });
    const expanded = computeStarMapLayout({
      width: 440,
      brain: { id: "brain", tier: "brain" },
      active,
      alerts: [],
      settled: Array.from({ length: 48 }, (_, idx) => ({
        id: `s-${idx}`,
        tier: "settled" as const,
      })),
      settledTrailingSlot: true,
    });
    assert.equal(collapsed.settledHeaderY, expanded.settledHeaderY);
    assert.equal(collapsed.settledTop, expanded.settledTop);
    assert.equal(
      collapsed.nodes.find((n) => n.id === "brain")?.y,
      expanded.nodes.find((n) => n.id === "brain")?.y,
    );
    if (active.length > 0) {
      assert.equal(
        collapsed.nodes.find((n) => n.id === "run-1")?.y,
        expanded.nodes.find((n) => n.id === "run-1")?.y,
      );
    }
    assert.equal(
      collapsed.nodes.find((n) => n.id === "s-0")?.y,
      expanded.nodes.find((n) => n.id === "s-0")?.y,
    );
    assert.equal(
      collapsed.nodes.find((n) => n.id === "s-12")?.y,
      expanded.nodes.find((n) => n.id === "s-12")?.y,
    );
    assert.ok(expanded.height > collapsed.height);
  }
});

test("Brain Orb powers on one-way from Standby with choreographed Active capsule reveal, Active click is no-op, and unbound/missing-callback stay non-activatable", async () => {
  vi.useFakeTimers();
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(root as unknown as Node);
    const modeCalls: Array<[string, boolean]> = [];
    const adapter = makeAdapter({
      setSessionOrchestrationMode: async (convId, enabled) => {
        modeCalls.push([convId, enabled]);
      },
    });
    const renderPanel = (view: SidePanelView) => {
      render(h(SidePanel, { view }), root);
    };

    const worker = makeNode({
      id: "run-1",
      status: "running",
      tone: "run",
      orbState: "executing",
    });
    const standbyContext = {
      ...emptyState().context,
      usedPct: 42,
      tokens: 84_000,
      totalUsedTokens: 84_000,
      windowLimit: 200_000,
      ttlWarningEnabled: true,
      ttlRisk: true,
      ttlRemainingSec: 45,
    };
    const makePanelView = (
      cockpitState: CockpitState,
      cockpitAdapter: CockpitAdapter = adapter,
    ): SidePanelView => ({
      activeProject: {
        projectRoot: "/workspace/brawn",
        projectName: "brawn",
      },
      hostCanMessage: true,
      hostMode: "sidecar",
      connectionStatus: "connected",
      notice: "",
      noticeKind: "info",
      toolError: "",
      cockpitState: {
        ...cockpitState,
        settings: { ...cockpitState.settings, language: "zh" },
      },
      cockpitAdapter,
      activeConversationId: cockpitState.session.conversationId,
    });

    renderPanel(makePanelView(makeBaseState({ context: standbyContext })));
    await vi.advanceTimersByTimeAsync(0);
    const footer = root.querySelector<HTMLElement>("[data-side-footer]")!;
    const footerCenter = root.querySelector<HTMLElement>("[data-side-footer-center]")!;
    const canvas = root.querySelector<HTMLElement>("[data-star-canvas]")!;
    const brainCanvas = root.querySelector<HTMLElement>("[data-brain-orb]")!;
    const brainBtn = root.querySelector<HTMLElement>('[data-star-node="brain"]')!;
    const brainPower = root.querySelector<HTMLElement>("[data-brain-power]")!;
    const modeCapsule = footerCenter.querySelector<HTMLButtonElement>("[data-session-mode]")!;
    const contextBadge = root.querySelector<HTMLElement>("[data-context-badge]")!;

    // Star Map canvas stays pure (no corner toggle); session capsule lives in bottom footer center and stays anchored in Standby.
    assert.equal(canvas.querySelector("[data-star-mode-toggle]"), null);
    assert.equal(canvas.querySelector("[data-session-mode]"), null);
    assert.ok(footer.contains(modeCapsule));
    assert.equal(modeCapsule.hidden, false);
    assert.equal(modeCapsule.getAttribute("role"), "switch");
    assert.equal(modeCapsule.getAttribute("aria-checked"), "false");
    assert.equal(modeCapsule.dataset.sessionMode, "standby");
    assert.equal(modeCapsule.dataset.revealState, "visible");
    assert.equal(modeCapsule.classList.contains("is-standby"), true);
    assert.equal(modeCapsule.classList.contains("is-active"), false);
    assert.equal(modeCapsule.disabled, false);
    assert.equal(modeCapsule.textContent, "待机");
    assert.equal(modeCapsule.dataset.hoverSuppressed, undefined);
    assert.ok(modeCapsule.querySelector(".side-mode-power-icon"));

    assert.equal(canvas.classList.contains("is-idle"), true);
    assert.equal(root.querySelector<HTMLElement>("[data-star-empty]"), null);
    assert.equal(brainCanvas.dataset.orbOrchestration, "standby");
    assert.equal(brainBtn.dataset.brainActivatable, "true");
    assert.equal(brainPower.hidden, false, "Standby bound Brain Orb must show centered power icon");
    assert.equal(root.querySelector<HTMLElement>("[data-brain-standby-overlay]"), null);
    assert.equal(root.querySelector<HTMLElement>("[data-brain-arm-ring]"), null);
    assert.equal(root.querySelector<HTMLElement>("[data-context-ttl]"), null);
    assert.equal(root.querySelector<HTMLElement>("[data-star-settled-open]"), null);
    assert.equal(root.querySelector<HTMLElement>("[data-star-settled-hint]"), null);

    // Pure Brain Orb always displays context % · tokens even in Standby.
    assert.equal(contextBadge.textContent, "42% · 84.0k");

    // Repeated Standby polling ticks keep updating real context telemetry.
    renderPanel(
      makePanelView(
        makeBaseState({
          context: { ...standbyContext, usedPct: 43, totalUsedTokens: 86_000 },
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(contextBadge.textContent, "43% · 86.0k");

    // Standby hover popover preserves context telemetry breakdown and adds click-to-activate hint.
    brainBtn.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }) as unknown as Event);
    await vi.advanceTimersByTimeAsync(HOVER_INTENT_MS + 40);
    const standbyPop = root.querySelector<HTMLElement>("[data-star-popover]")!;
    assert.equal(standbyPop.hidden, false);
    assert.match(standbyPop.innerHTML, /43%/);
    assert.match(standbyPop.innerHTML, /86\.0k/);
    assert.doesNotMatch(standbyPop.innerHTML, /TTL/);
    assert.ok(standbyPop.querySelector("[data-brain-standby-hint]"));

    // Clicking Brain Orb in Standby activates orchestration immediately and starts choreographed boot.
    brainBtn.click();
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(modeCalls, [["conv-wave2", true]]);
    assert.equal(brainCanvas.dataset.orbOrchestration, "active");
    assert.equal(brainBtn.dataset.brainActivatable, "false");
    assert.equal(brainPower.hidden, true);

    // Choreographed reveal: capsule stays anchored in muted Standby look & disabled during Brain Orb boot even across polls.
    assert.equal(modeCapsule.hidden, false);
    assert.equal(modeCapsule.dataset.sessionMode, "active");
    assert.equal(modeCapsule.getAttribute("aria-checked"), "true");
    assert.equal(modeCapsule.dataset.revealState, "pending");
    assert.equal(modeCapsule.classList.contains("is-standby"), true);
    assert.equal(modeCapsule.classList.contains("is-active"), false);
    assert.equal(modeCapsule.disabled, true);
    assert.equal(modeCapsule.textContent, "待机");
    modeCapsule.click();
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(modeCalls, [["conv-wave2", true]], "mid-boot capsule click must not toggle back to Standby");
    await vi.advanceTimersByTimeAsync(Math.round(BRAIN_BOOT_DURATION_SEC * 1000) - 50);
    const activeState = makeBaseState({
      session: {
        ...makeBaseState().session,
        orchestrationEnabled: true,
      },
      context: standbyContext,
      nodes: [makeBrainNode(), worker],
    });
    renderPanel(makePanelView(activeState));
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(modeCapsule.hidden, false);
    assert.equal(modeCapsule.classList.contains("is-standby"), true, "poll mid-boot must not light up Active capsule early");
    assert.equal(modeCapsule.dataset.revealState, "pending");
    assert.equal(modeCapsule.disabled, true);

    // Once Brain Orb boot completes (~0.95s), centered capsule lights up in place to Active.
    await vi.advanceTimersByTimeAsync(60);
    assert.equal(modeCapsule.hidden, false);
    assert.equal(modeCapsule.dataset.sessionMode, "active");
    assert.equal(modeCapsule.getAttribute("aria-checked"), "true");
    assert.equal(modeCapsule.dataset.revealState, "revealing");
    assert.equal(modeCapsule.classList.contains("is-active"), true);
    assert.equal(modeCapsule.classList.contains("is-standby"), false);
    assert.equal(modeCapsule.classList.contains("is-revealing"), true);
    assert.equal(modeCapsule.disabled, false);
    assert.equal(modeCapsule.textContent, "编排中");
    assert.ok(modeCapsule.querySelector(".side-mode-dot"));
    assert.equal(canvas.classList.contains("is-idle"), false);
    assert.equal(root.querySelector<HTMLElement>("[data-brain-orb]"), brainCanvas);
    assert.equal(brainBtn.getAttribute("data-orchestration"), "active");
    assert.equal(contextBadge.textContent, "42% · 84.0k");

    // Clicking Brain Orb while Active is a strict no-op (one-way Standby -> Active only).
    brainBtn.click();
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(modeCalls, [["conv-wave2", true]]);

    // Clicking centered Active capsule in footer pauses back to Standby immediately, staying anchored in place.
    modeCapsule.click();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(brainBtn.getAttribute("data-pause-armed"), null);
    assert.equal(modeCapsule.hidden, false);
    assert.equal(modeCapsule.dataset.sessionMode, "standby");
    assert.equal(modeCapsule.getAttribute("aria-checked"), "false");
    assert.equal(modeCapsule.dataset.revealState, "visible");
    assert.equal(modeCapsule.classList.contains("is-standby"), true);
    assert.equal(modeCapsule.classList.contains("is-active"), false);
    assert.equal(modeCapsule.textContent, "待机");
    assert.equal(
      modeCapsule.dataset.hoverSuppressed,
      "true",
      "pausing via the capsule suppresses Standby green hover glow until the pointer leaves",
    );
    const modeCapsuleWrap = footerCenter.querySelector<HTMLElement>(".side-mode-capsule-wrap")!;
    modeCapsuleWrap.dispatchEvent(new window.MouseEvent("mouseleave", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(modeCapsule.dataset.hoverSuppressed, undefined);
    assert.ok(modeCapsule.querySelector(".side-mode-power-icon"));
    assert.equal(brainPower.hidden, false);
    assert.equal(brainBtn.dataset.brainActivatable, "true");
    assert.equal(contextBadge.textContent, "42% · 84.0k");
    assert.deepEqual(modeCalls, [
      ["conv-wave2", true],
      ["conv-wave2", false],
    ]);

    // Clicking the Standby bottom capsule directly activates orchestration too (same handleSessionModeToggle path),
    // and reduced-motion live Standby -> Active lights up in place after BRAIN_REDUCED_TRANSITION_SEC (0.18s).
    const origMatchMedia = dom.window.matchMedia;
    (dom.window as unknown as { matchMedia: (q: string) => MediaQueryList }).matchMedia = (q: string) =>
      ({
        matches: q.includes("prefers-reduced-motion"),
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList;
    try {
      modeCapsule.click();
      await vi.advanceTimersByTimeAsync(0);
      assert.deepEqual(modeCalls, [
        ["conv-wave2", true],
        ["conv-wave2", false],
        ["conv-wave2", true],
      ]);
      assert.equal(brainCanvas.dataset.orbOrchestration, "active");
      assert.equal(brainPower.hidden, true);
      assert.equal(modeCapsule.hidden, false);
      assert.equal(modeCapsule.classList.contains("is-standby"), true);
      assert.equal(modeCapsule.dataset.revealState, "pending");
      assert.equal(modeCapsule.disabled, true);
      await vi.advanceTimersByTimeAsync(Math.round(BRAIN_REDUCED_TRANSITION_SEC * 1000) - 20);
      assert.equal(modeCapsule.classList.contains("is-standby"), true);
      assert.equal(modeCapsule.dataset.revealState, "pending");
      await vi.advanceTimersByTimeAsync(30);
      assert.equal(modeCapsule.hidden, false);
      assert.equal(modeCapsule.classList.contains("is-active"), true);
      assert.equal(modeCapsule.classList.contains("is-revealing"), true);
      assert.equal(modeCapsule.dataset.revealState, "revealing");
      assert.equal(modeCapsule.disabled, false);
      assert.equal(modeCapsule.textContent, "编排中");
    } finally {
      (dom.window as unknown as { matchMedia: typeof origMatchMedia }).matchMedia = origMatchMedia;
    }

    // Opening / switching into an already-Active session shows Active capsule immediately (zero delay).
    const alreadyActiveRoot = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(alreadyActiveRoot as unknown as Node);
    render(
      h(SidePanel, {
        view: makePanelView(
          makeBaseState({
            session: {
              ...makeBaseState().session,
              conversationId: "conv-already-active",
              orchestrationEnabled: true,
            },
          }),
        ),
      }),
      alreadyActiveRoot,
    );
    await vi.advanceTimersByTimeAsync(0);
    const immediateCapsule = alreadyActiveRoot.querySelector<HTMLButtonElement>("[data-session-mode]")!;
    assert.equal(immediateCapsule.hidden, false);
    assert.equal(immediateCapsule.classList.contains("is-active"), true);
    assert.equal(immediateCapsule.getAttribute("aria-checked"), "true");
    assert.equal(immediateCapsule.dataset.revealState, "visible");
    assert.equal(immediateCapsule.classList.contains("is-revealing"), false);
    render(null, alreadyActiveRoot);

    // Hovering a subagent orb renders a slim lightweight preview.
    const workerBtn = root.querySelector<HTMLElement>('[data-star-node="run-1"]')!;
    workerBtn.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }) as unknown as Event);
    await vi.advanceTimersByTimeAsync(HOVER_INTENT_MS + 40);
    const workerPop = root.querySelector<HTMLElement>("[data-star-popover]")!;
    assert.equal(workerPop.hidden, false);
    assert.match(workerPop.innerHTML, /Implement ledger fix/);
    assert.match(workerPop.innerHTML, /00:42/);
    assert.doesNotMatch(workerPop.innerHTML, /点击下方展开详情|gi-pop-kv-grid|gi-pop-files-summary/);

    // Unbound session or adapter without setSessionOrchestrationMode hides capsule & Brain Orb power icon and ignores clicks.
    const callsBeforeGuards = modeCalls.length;
    renderPanel(
      makePanelView(
        makeBaseState({
          session: { ...makeBaseState().session, unbound: true, orchestrationEnabled: false },
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(modeCapsule.hidden, true);

    renderPanel(
      makePanelView(
        makeBaseState({
          session: { ...makeBaseState().session, conversationId: "", orchestrationEnabled: false },
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(root.querySelector<HTMLElement>('[data-star-node="brain"]')?.dataset.brainActivatable, "false");
    assert.equal(root.querySelector<HTMLElement>("[data-brain-power]")?.hidden, true);
    root.querySelector<HTMLElement>('[data-star-node="brain"]')?.click();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(modeCalls.length, callsBeforeGuards);

    renderPanel(makePanelView(makeBaseState(), makeAdapter()));
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(modeCapsule.hidden, true);
    assert.equal(root.querySelector<HTMLElement>('[data-star-node="brain"]')?.dataset.brainActivatable, "false");
    assert.equal(root.querySelector<HTMLElement>("[data-brain-power]")?.hidden, true);
    root.querySelector<HTMLElement>('[data-star-node="brain"]')?.click();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(modeCalls.length, callsBeforeGuards);

    render(null, root);
  } finally {
    dom.restore();
    vi.useRealTimers();
  }
});

test("Active -> Standby keeps hover suppression through Chromium disabled-triggered blur/mouseleave until wrapper mouseleave", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(root as unknown as Node);
    const deferred: { resolve: (() => void) | null } = { resolve: null };
    const adapter = makeAdapter({
      setSessionOrchestrationMode: async () =>
        await new Promise<void>((resolve) => {
          deferred.resolve = resolve;
        }),
    });
    const activeState = makeBaseState({
      session: {
        ...makeBaseState().session,
        orchestrationEnabled: true,
      },
    });
    render(
      h(SidePanel, {
        view: {
          activeProject: {
            projectRoot: "/workspace/brawn",
            projectName: "brawn",
          },
          hostCanMessage: true,
          hostMode: "sidecar",
          connectionStatus: "connected",
          notice: "",
          noticeKind: "info",
          toolError: "",
          cockpitState: {
            ...activeState,
            settings: { ...activeState.settings, language: "zh" },
          },
          cockpitAdapter: adapter,
          activeConversationId: activeState.session.conversationId,
        },
      }),
      root,
    );
    await flush(2);

    const modeCapsuleWrap = root.querySelector<HTMLElement>(".side-mode-capsule-wrap")!;
    const modeCapsule = root.querySelector<HTMLButtonElement>("[data-session-mode]")!;
    assert.ok(modeCapsuleWrap.contains(modeCapsule));
    assert.equal(modeCapsule.dataset.sessionMode, "active");
    assert.equal(modeCapsule.disabled, false);

    // Clicking Active capsule sets disabled=true while async pause is in flight.
    modeCapsule.click();
    await flush(2);
    assert.equal(modeCapsule.disabled, true);
    assert.equal(modeCapsule.dataset.sessionMode, "standby");
    assert.equal(modeCapsule.dataset.hoverSuppressed, "true");

    // Chromium fires synthetic blur and mouseleave on the newly-disabled <button>.
    modeCapsule.dispatchEvent(new dom.window.FocusEvent("blur", { bubbles: false }) as unknown as Event);
    modeCapsule.dispatchEvent(new dom.window.MouseEvent("mouseleave", { bubbles: false }) as unknown as Event);
    await flush(2);
    assert.equal(
      modeCapsule.dataset.hoverSuppressed,
      "true",
      "synthetic blur/mouseleave on disabled button must not clear hover suppression",
    );

    // Once the async pause finishes and the button re-enables, suppression still holds.
    assert.ok(deferred.resolve);
    deferred.resolve();
    await flush(3);
    assert.equal(modeCapsule.disabled, false);
    assert.equal(modeCapsule.dataset.hoverSuppressed, "true");

    // Genuine pointer exit on the always-enabled wrapper clears suppression.
    modeCapsuleWrap.dispatchEvent(new dom.window.MouseEvent("mouseleave", { bubbles: false }) as unknown as Event);
    await flush(2);
    assert.equal(modeCapsule.dataset.hoverSuppressed, undefined);

    render(null, root);
  } finally {
    dom.restore();
  }
});

test("Brain Orb Standby click stays in Standby and warns when all local agents are disabled", async () => {
  vi.useFakeTimers();
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(root as unknown as Node);
    const modeCalls: Array<[string, boolean]> = [];
    const adapter = makeAdapter({
      setSessionOrchestrationMode: async (convId, enabled) => {
        modeCalls.push([convId, enabled]);
        throw new Error("no_enabled_agents");
      },
    });
    const renderPanel = (view: SidePanelView) => {
      render(h(SidePanel, { view }), root);
    };
    const viewWith = (cockpitState: CockpitState): SidePanelView => ({
      activeProject: {
        projectRoot: "/workspace/brawn",
        projectName: "brawn",
      },
      hostCanMessage: true,
      hostMode: "sidecar",
      connectionStatus: "connected",
      notice: "",
      noticeKind: "info",
      toolError: "",
      cockpitState: {
        ...cockpitState,
        settings: { ...cockpitState.settings, language: "zh" },
      },
      cockpitAdapter: adapter,
      activeConversationId: cockpitState.session.conversationId,
    });

    // Case 1: Local state already shows all available agents disabled -> block locally & warn.
    renderPanel(
      viewWith(
        makeBaseState({
          settings: {
            ...emptyState().settings,
            disabledExecutors: ["dsh", "claude"],
          },
          executors: [
            { name: "dsh", available: true, path: "/bin/dsh", version: "1.0", isDefault: true },
            { name: "claude", available: true, path: "/bin/claude", version: "1.0", isDefault: false },
            { name: "codex", available: false, path: "", version: "", isDefault: false },
          ],
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    const brainBtn = root.querySelector<HTMLElement>('[data-star-node="brain"]')!;
    const brainPower = root.querySelector<HTMLElement>("[data-brain-power]")!;
    const modeCapsule = root.querySelector<HTMLButtonElement>("[data-side-footer-center] [data-session-mode]")!;
    const toast = root.querySelector<HTMLElement>("[data-side-toast]")!;
    brainBtn.click();
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(modeCalls, [], "must not call setSessionOrchestrationMode when 0 available agents are enabled");
    assert.equal(brainBtn.getAttribute("data-orchestration"), "standby");
    assert.equal(brainPower.hidden, false);
    assert.equal(modeCapsule.hidden, false);
    assert.equal(modeCapsule.dataset.sessionMode, "standby");
    assert.equal(modeCapsule.classList.contains("is-standby"), true);
    assert.equal(toast.hidden, false);
    assert.match(toast.textContent ?? "", /启用至少一个/);

    // Clicking the Standby bottom capsule directly hits the same no-enabled-agent toast guard.
    await vi.advanceTimersByTimeAsync(2700);
    assert.equal(toast.hidden, true);
    modeCapsule.click();
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(modeCalls, [], "Standby capsule click must also block locally when 0 agents are enabled");
    assert.equal(modeCapsule.classList.contains("is-standby"), true);
    assert.equal(toast.hidden, false);
    assert.match(toast.textContent ?? "", /启用至少一个/);

    // Case 2: Backend rejects with no_enabled_agents -> rolls back to Standby, cancels reveal timer, & warns.
    await vi.advanceTimersByTimeAsync(2700);
    assert.equal(toast.hidden, true);
    renderPanel(
      viewWith(
        makeBaseState({
          settings: { ...emptyState().settings, disabledExecutors: [] },
          executors: [
            { name: "dsh", available: true, path: "/bin/dsh", version: "1.0", isDefault: true },
          ],
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    brainBtn.click();
    await vi.advanceTimersByTimeAsync(Math.round(BRAIN_BOOT_DURATION_SEC * 1000) + 50);
    assert.deepEqual(modeCalls, [["conv-wave2", true]]);
    assert.equal(brainBtn.getAttribute("data-orchestration"), "standby");
    assert.equal(brainPower.hidden, false);
    assert.equal(modeCapsule.hidden, false);
    assert.equal(modeCapsule.dataset.sessionMode, "standby");
    assert.equal(modeCapsule.classList.contains("is-standby"), true, "rollback must cancel delayed Active capsule ignition");
    assert.equal(modeCapsule.classList.contains("is-active"), false);
    assert.equal(modeCapsule.dataset.revealState, "visible");
    assert.equal(modeCapsule.disabled, false);
    assert.equal(toast.hidden, false);
    assert.match(toast.textContent ?? "", /启用至少一个/);

    render(null, root);
  } finally {
    dom.restore();
    vi.useRealTimers();
  }
});

/* ------------------------------------------------------------------ *
 * 3. Pending Capsule Multi-Item UX
 * ------------------------------------------------------------------ */

test("Pending Capsule shows Report All on collapsed manual multi-item bar and stays open after single-item action", async () => {
  setLanguage("zh");
  const items = [makePending("j1"), makePending("j2"), makePending("j3")];

  // Collapsed manual multi-item bar includes direct Report All button.
  const collapsed = pendingCapsuleMarkup(items, { expanded: false });
  assert.match(collapsed, /data-pending-act="report"[^>]*data-pending-all="1"/);
  assert.match(collapsed, /全部汇报/);

  // Interactive retention: after single-item report with >1 remaining, list stays expanded.
  const dom = installRichDom();
  try {
    const root = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(root as unknown as Node);
    let currentItems = [...items];
    const reported: string[][] = [];
    const renderStar = () => {
      render(
        h(StarMapView, {
          state: makeBaseState({
            pendingCompletions: currentItems,
            pendingCompletionsCount: currentItems.length,
          }),
          onReportPending: async (ids) => {
            reported.push([...ids]);
            currentItems = currentItems.filter((item) => !ids.includes(item.id));
            renderStar();
          },
        }),
        root,
      );
    };

    renderStar();
    await flush(2);

    // Expand multi-item capsule.
    root.querySelector<HTMLElement>("[data-pending-toggle]")!.click();
    await flush(2);
    assert.ok(root.querySelector<HTMLElement>(".gi-star-pending-list"));

    // Report single item j1 -> 2 items remain -> list remains expanded!
    root.querySelector<HTMLElement>('[data-pending-act="report"][data-pending-id="j1"]')!.click();
    await flush();
    assert.deepEqual(reported, [["j1"]]);
    assert.ok(
      root.querySelector<HTMLElement>(".gi-star-pending-list"),
      "expanded multi-item list must remain open while >1 items remain",
    );

    // Switching conversations (or incrementing resetNonce) resets expanded pending capsule state cleanly.
    render(
      h(StarMapView, {
        state: makeBaseState({
          session: { ...makeBaseState().session, conversationId: "conv-other" },
          context: { ...makeBaseState().context, conversationId: "conv-other" },
          pendingCompletions: currentItems,
          pendingCompletionsCount: currentItems.length,
        }),
      }),
      root,
    );
    await flush(2);
    assert.equal(
      root.querySelector<HTMLElement>(".gi-star-pending-list"),
      null,
      "switching conversations must collapse the expanded pending capsule",
    );

    // Re-expand and verify explicit resetNonce also collapses cleanly.
    root.querySelector<HTMLElement>("[data-pending-toggle]")!.click();
    await flush(2);
    assert.ok(root.querySelector<HTMLElement>(".gi-star-pending-list"));
    render(
      h(StarMapView, {
        resetNonce: 1,
        state: makeBaseState({
          session: { ...makeBaseState().session, conversationId: "conv-other" },
          context: { ...makeBaseState().context, conversationId: "conv-other" },
          pendingCompletions: currentItems,
          pendingCompletionsCount: currentItems.length,
        }),
      }),
      root,
    );
    await flush(2);
    assert.equal(
      root.querySelector<HTMLElement>(".gi-star-pending-list"),
      null,
      "incrementing resetNonce must collapse the expanded pending capsule",
    );

    render(null, root);
  } finally {
    dom.restore();
  }
});

/* ------------------------------------------------------------------ *
 * 4. Scorecard Light Strip + Hover Legend
 * ------------------------------------------------------------------ */

test("Scorecard renders hover legend tooltip without native row title and hides missing cache hit", () => {
  setLanguage("zh");
  const state = makeBaseState();
  state.scorecard.comparison.main.hasData = true;
  state.scorecard.comparison.main.totalTokens = 100_000;
  state.scorecard.comparison.main.cachedTokens = 0;
  state.scorecard.comparison.main.cacheHitRate = null;
  state.scorecard.comparison.subagents.hasData = true;
  state.scorecard.comparison.subagents.totalTokens = 300_000;
  state.scorecard.comparison.subagents.cachedTokens = 210_000;
  state.scorecard.comparison.subagents.cacheHitRate = 70;

  const html = renderScorecardHtml(state.scorecard.comparison);
  assert.match(html, /data-scorecard-legend/);
  assert.match(html, /gi-dual-legend-tip/);
  assert.match(html, /gi-dual-swatch is-net/);
  assert.match(html, /gi-dual-swatch is-cached/);
  assert.match(html, /复用缓存/);
  assert.match(html, /新增消耗/);
  assert.match(html, /70%/);
  assert.doesNotMatch(html, /缓存命中 --/);
  assert.doesNotMatch(html, /data-score-row="[^"]+"[^>]*title=/);
});

/* ------------------------------------------------------------------ *
 * 5. Git Graph Fixes + Narrow Priority + Actions + session_id Projection
 * ------------------------------------------------------------------ */

test("GitGraphView emits data-graph-row-head, 2-step cancel, split native open/copy, and dismiss actions", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const cancelled: string[] = [];
    const nativeCalls: Array<[string, string]> = [];
    const dismissed: string[] = [];

    const adapter = makeAdapter({
      cancelJob: async (jobId) => {
        cancelled.push(jobId);
      },
      openTaskNative: async (jobId, mode) => {
        nativeCalls.push([jobId, mode ?? "open"]);
        return {
          ok: true,
          launched: (mode ?? "open") === "open",
          mode: mode ?? "open",
          executor: "dsh",
          session_id: "dsh-sess-42",
          cwd: "/workspace/brawn",
          worktree_fallback: false,
          command: "dsh --resume dsh-sess-42",
          launch_target: "terminal",
        };
      },
      dismissAttention: async (jobId) => {
        dismissed.push(jobId);
      },
    });

    const runningNode = makeNode({
      id: "run-1",
      jobId: "run-1",
      status: "running",
      tone: "run",
      orbState: "executing",
      sessionId: "sess-run",
    });
    const settledWithSession = makeNode({
      id: "done-1",
      jobId: "done-1",
      vendor: "dsh",
      status: "completed",
      tone: "pass",
      sessionId: "dsh-sess-42",
    });
    const settledNoSession = makeNode({
      id: "done-2",
      jobId: "done-2",
      vendor: "codex",
      status: "completed",
      tone: "pass",
      sessionId: undefined,
    });
    const failedAlert = makeNode({
      id: "fail-1",
      jobId: "fail-1",
      status: "failed",
      tone: "fail",
      orbState: "failed",
      sessionId: "claude-sess-7",
      vendor: "claude",
      attention: {
        active: true,
        code: "failed",
        sourceJobId: "fail-1",
        resolved: false,
        resolvedBy: "",
        resolvedByJobId: "",
        resolvedAt: 0,
      },
    });

    render(
      h(GitGraphView, {
        state: makeBaseState({
          nodes: [makeBrainNode(), runningNode, settledWithSession, settledNoSession, failedAlert],
        }),
        adapter,
      }),
      root as unknown as HTMLElement,
    );

    // Every row head carries data-graph-row-head for real height measurement.
    assert.equal(root.querySelectorAll("[data-graph-row-head]").length, 5);

    // Running node: 2-step cancel (Escape disarms), no native open buttons while running.
    const runRow = root.querySelector<HTMLElement>('[data-graph-row="run-1"]')!;
    assert.equal(runRow.querySelector<HTMLElement>("[data-graph-open-native]"), null);
    const cancelBtn1 = runRow.querySelector<HTMLElement>("[data-graph-cancel]")!;
    assert.match(cancelBtn1.textContent, /中止任务/);
    cancelBtn1.click();
    await flush(2);
    assert.equal(cancelled.length, 0);
    assert.match(
      root.querySelector<HTMLElement>('[data-graph-row="run-1"] [data-graph-cancel]')!.textContent,
      /确认中止/,
    );
    // Escape cancels the armed confirmation cleanly.
    dom.document.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event,
    );
    await flush(2);
    assert.match(
      root.querySelector<HTMLElement>('[data-graph-row="run-1"] [data-graph-cancel]')!.textContent,
      /中止任务/,
    );
    assert.equal(cancelled.length, 0);
    // Re-arm and confirm.
    root.querySelector<HTMLElement>('[data-graph-row="run-1"] [data-graph-cancel]')!.click();
    await flush(2);
    const cancelBtn2 = root
      .querySelector<HTMLElement>('[data-graph-row="run-1"]')!
      .querySelector<HTMLElement>("[data-graph-cancel]")!;
    assert.match(cancelBtn2.textContent, /确认中止/);
    cancelBtn2.click();
    await flush();
    assert.deepEqual(cancelled, ["run-1"]);

    // Settled node with sessionId: split Open in DSH + Copy command.
    const doneRow = root.querySelector<HTMLElement>('[data-graph-row="done-1"]')!;
    const openBtn = doneRow.querySelector<HTMLElement>("[data-graph-open-native]")!;
    assert.match(openBtn.textContent, /在 DSH 中打开/);
    openBtn.click();
    await flush();
    root
      .querySelector<HTMLElement>('[data-graph-row="done-1"]')!
      .querySelector<HTMLElement>("[data-graph-copy-command]")!
      .click();
    await flush();
    assert.deepEqual(nativeCalls, [
      ["done-1", "open"],
      ["done-1", "command"],
    ]);

    // Settled node without sessionId: no native open buttons.
    const noSessRow = root.querySelector<HTMLElement>('[data-graph-row="done-2"]')!;
    assert.equal(noSessRow.querySelector<HTMLElement>("[data-graph-open-native]"), null);
    assert.equal(noSessRow.querySelector<HTMLElement>("[data-graph-copy-command]"), null);

    // Unresolved failure alert: lightweight dismiss button + native open (since settled & has sessionId).
    const failRow = root.querySelector<HTMLElement>('[data-graph-row="fail-1"]')!;
    assert.ok(failRow.querySelector<HTMLElement>("[data-graph-open-native]"));
    failRow.querySelector<HTMLElement>("[data-graph-dismiss]")!.click();
    await flush();
    assert.deepEqual(dismissed, ["fail-1"]);

    render(null, root as unknown as HTMLElement);
  } finally {
    dom.restore();
  }
});

test("topologyFor and normalizeCockpitState forward session_id onto CockpitNode", () => {
  const topo = topologyFor(
    [
      {
        job_id: "job-sess",
        executor: "dsh",
        role: "implementer",
        status: "completed",
        task_title: "Wire session id",
        session_id: "dsh-session-999",
        created_at: 100,
        started_at: 100,
        finished_at: 120,
      },
    ],
    null,
    "done",
    {
      tone: "done",
      label: "done",
      active_count: 0,
      completed_count: 1,
      total_count: 1,
      hotspot: null,
    },
    null,
    {
      state: "idle",
      brain_active: false,
      subagent_active: false,
      active_subagents: 0,
      reason: null,
      source: "none",
      cache_ttl_alert: false,
      health_summary: {
        context_used_pct: 10,
        context_warn_pct: 60,
        context_critical_pct: 80,
        cache_ttl_alert: false,
        cache_ttl_warning_enabled: true,
        active_subagents: 0,
        attention_open_count: 0,
        pending_completions_count: 0,
      },
    },
  );
  const wireNode = topo.nodes.find((n) => n.job_id === "job-sess");
  assert.equal(wireNode?.session_id, "dsh-session-999");

  const normalized = normalizeCockpitState({ topology: topo });
  const clientNode = normalized.nodes.find((n) => n.jobId === "job-sess");
  assert.equal(clientNode?.sessionId, "dsh-session-999");
});

/* ------------------------------------------------------------------ *
 * 6. Armed Pause Badge & Manual Paused Capsule
 * ------------------------------------------------------------------ */

test("Star Map tracks standby vs active orchestration on canvas while Brain Orb keeps context display", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(root as unknown as Node);
    const adapter = makeAdapter({
      setSessionOrchestrationMode: async () => undefined,
    });
    const base = makeBaseState();
    const running = (id: string): CockpitNode =>
      makeNode({ id, status: "running", tone: "run", orbState: "executing" });

    // Standby with live workers: canvas reflects standby orchestration state.
    render(
      h(StarMapView, {
        adapter,
        state: makeBaseState({
          nodes: [makeBrainNode(), running("run-a"), running("run-b")],
        }),
      }),
      root,
    );
    const canvas = root.querySelector<HTMLElement>("[data-star-canvas]")!;
    assert.equal(canvas.dataset.brainOrchestration, "standby");

    // Active orchestration: canvas reflects active state with zero floating corner toggle.
    render(
      h(StarMapView, {
        adapter,
        state: makeBaseState({
          session: { ...base.session, orchestrationEnabled: true },
          nodes: [makeBrainNode(), running("run-a"), running("run-b")],
        }),
      }),
      root,
    );
    assert.equal(canvas.dataset.brainOrchestration, "active");
    assert.equal(root.querySelector("[data-star-mode-toggle]"), null);
    render(
      h(StarMapView, {
        adapter,
        state: makeBaseState({
          session: { ...base.session, orchestrationEnabled: false },
          nodes: [makeBrainNode(), running("run-a"), running("run-b")],
        }),
      }),
      root,
    );
    assert.equal(canvas.dataset.brainOrchestration, "standby");
    render(null, root);
  } finally {
    dom.restore();
  }
});

test("manual_paused pending items render the paused status label", () => {
  setLanguage("zh");
  const markup = pendingCapsuleMarkup([
    makePending("paused-1", {
      autoReturnStatus: "manual_paused",
      holdReason: "orchestration_paused",
    }),
  ]);
  assert.match(markup, /编排已暂停 · 等待手动汇报/);
});

/* ------------------------------------------------------------------ *
 * 7. First-run Onboarding Card & 0-Agent Card
 * ------------------------------------------------------------------ */

test("Star Map renders first-run onboarding card when needed and hides once dismissed or when jobs exist", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(root as unknown as Node);
    const dismissedKinds: string[] = [];
    let settingsOpened = 0;
    const adapter = makeAdapter({
      dismissOnboarding: async (kind) => {
        dismissedKinds.push(kind ?? "onboarding");
      },
    });
    const renderStar = (state: CockpitState) => {
      render(
        h(StarMapView, {
          state,
          adapter,
          onOpenSettings: () => {
            settingsOpened += 1;
          },
        }),
        root,
      );
    };

    const executors = [
      { name: "dsh", available: true, path: "/usr/local/bin/dsh", version: "1.0.0", isDefault: true },
      { name: "codex", available: true, path: "/usr/local/bin/codex", version: "2.0.0", isDefault: false },
      { name: "claude", available: false, path: "", version: "", isDefault: false },
    ];

    // Needed + >=1 agent available + no tasks -> card renders with detected agent chips & actions.
    renderStar(
      makeBaseState({
        nodes: [makeBrainNode()],
        executors,
        onboarding: {
          needed: true,
          completedAt: null,
        },
      }),
    );
    const card = root.querySelector<HTMLElement>("[data-onboarding-card]");
    assert.ok(card, "first-run onboarding card should render");
    assert.ok(card.querySelector<HTMLElement>('[data-onboarding-agent="dsh"][data-agent-default="true"]'));
    assert.ok(card.querySelector<HTMLElement>('[data-onboarding-agent="codex"]'));
    assert.equal(card.querySelector<HTMLElement>('[data-onboarding-agent="claude"]'), null);

    // Manage agents button fires onOpenSettings.
    card.querySelector<HTMLElement>('[data-onboarding-act="open-settings"]')!.click();
    assert.equal(settingsOpened, 1);

    // When a task exists, the onboarding card hides automatically.
    renderStar(
      makeBaseState({
        nodes: [makeBrainNode(), makeNode({ id: "job-1" })],
        executors,
        onboarding: {
          needed: true,
          completedAt: null,
        },
      }),
    );
    assert.equal(root.querySelector<HTMLElement>("[data-onboarding-card]"), null);

    // Back to empty session -> shows again, then clicking "Got it" dismisses cleanly.
    renderStar(
      makeBaseState({
        nodes: [makeBrainNode()],
        executors,
        onboarding: {
          needed: true,
          completedAt: null,
        },
      }),
    );
    const dismissBtn = root.querySelector<HTMLElement>('[data-onboarding-act="dismiss-onboarding"]');
    assert.ok(dismissBtn);
    dismissBtn.click();
    await flush();
    assert.deepEqual(dismissedKinds, ["onboarding"]);
    assert.equal(root.querySelector<HTMLElement>("[data-onboarding-card]"), null);

    render(null, root);
  } finally {
    dom.restore();
  }
});

test("Star Map renders 0-agent card when all executors are unavailable and Recheck invokes probeExecutors", async () => {
  const dom = installRichDom();
  setLanguage("en");
  try {
    const root = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(root as unknown as Node);
    let probeCalls = 0;
    const adapter = makeAdapter({
      probeExecutors: async () => {
        probeCalls += 1;
        return [
          { name: "dsh", available: true, path: "/usr/local/bin/dsh", version: "1.0.0", isDefault: true },
        ];
      },
    });
    render(
      h(StarMapView, {
        adapter,
        state: makeBaseState({
          nodes: [makeBrainNode()],
          executors: [
            { name: "dsh", available: false, path: "", version: "", isDefault: true },
            { name: "claude", available: false, path: "", version: "", isDefault: false },
            { name: "codex", available: false, path: "", version: "", isDefault: false },
            { name: "agy", available: false, path: "", version: "", isDefault: false },
          ],
          onboarding: {
            needed: true,
            completedAt: null,
          },
        }),
      }),
      root,
    );

    const card = root.querySelector<HTMLElement>("[data-onboarding-no-agents]");
    assert.ok(card, "0-agent card should render");
    assert.equal(root.querySelector<HTMLElement>("[data-onboarding-card]"), null);
    for (const cli of ["dsh", "claude", "codex", "agy"]) {
      assert.ok(card.querySelector<HTMLElement>(`[data-onboarding-cli="${cli}"]`), `should list ${cli}`);
    }

    card.querySelector<HTMLElement>('[data-onboarding-act="recheck"]')!.click();
    await flush();
    assert.equal(probeCalls, 1);
    // After recheck finds dsh, the 0-agent card disappears and welcome card shows.
    assert.equal(root.querySelector<HTMLElement>("[data-onboarding-no-agents]"), null);
    assert.ok(root.querySelector<HTMLElement>("[data-onboarding-card]"));

    render(null, root);
  } finally {
    dom.restore();
  }
});

/* ------------------------------------------------------------------ *
 * 6. Git Graph Model Visibility + Tiered Update & Marketplace Migration UI
 * ------------------------------------------------------------------ */

test("GitGraphView displays subagent resolved model alongside executor with full model title", () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const agyNode = makeNode({
      id: "agy-1",
      jobId: "agy-1",
      title: "Fix model detection",
      subtitle: "AGY",
      vendor: "agy",
      provider: "google",
      model: "gemini-4-neon-high",
    });
    const claudeNode = makeNode({
      id: "claude-1",
      jobId: "claude-1",
      title: "Refactor parser",
      subtitle: "Claude",
      vendor: "claude",
      provider: "deepseek",
      model: "deepseek-chat",
    });
    render(
      h(GitGraphView, {
        state: makeBaseState({
          nodes: [makeBrainNode(), agyNode, claudeNode],
          edges: [
            { from: "brain", to: "agy-1", tone: "pass" },
            { from: "brain", to: "claude-1", tone: "pass" },
          ],
        }),
      }),
      root as unknown as HTMLElement,
    );

    const agyRow = root.querySelector<HTMLElement>('[data-graph-row="agy-1"]')!;
    const agyEngine = agyRow.querySelector<HTMLElement>(".gi-graph-engine")!;
    assert.equal(agyEngine.dataset.provider, "google");
    assert.equal(agyEngine.getAttribute("title"), "AGY · gemini-4-neon-high");
    assert.match(agyEngine.textContent ?? "", /AGY.*gemini-4-neon-high/);
    assert.equal(agyRow.querySelector<HTMLElement>("[data-graph-model]")?.textContent, "gemini-4-neon-high");

    const claudeRow = root.querySelector<HTMLElement>('[data-graph-row="claude-1"]')!;
    const claudeEngine = claudeRow.querySelector<HTMLElement>(".gi-graph-engine")!;
    assert.equal(claudeEngine.getAttribute("title"), "Claude · deepseek-chat");
    assert.match(claudeEngine.textContent ?? "", /Claude.*deepseek-chat/);

    // Brain trunk row stays clean without a subagent model suffix.
    const brainRow = root.querySelector<HTMLElement>('[data-graph-row="brain"]')!;
    assert.equal(brainRow.querySelector<HTMLElement>("[data-graph-model]"), null);

    render(null, root as unknown as HTMLElement);
  } finally {
    dom.restore();
  }
});

test("SidePanel renders quiet top-bar update pill + inline panel for normal updates, critical top banner, and gated Marketplace migration card", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(root as unknown as Node);
    const dismissedVersions: string[] = [];
    let upgradeCalls = 0;
    let migrationCalls = 0;

    const adapter = makeAdapter({
      dismissUpdate: async (version) => {
        dismissedVersions.push(version);
      },
      selfUpgrade: async () => {
        upgradeCalls += 1;
        return { ok: true, version: "0.2.1", requiresReload: true };
      },
      prepareMarketplaceMigration: async () => {
        migrationCalls += 1;
        return {
          ok: true,
          deepLink: "antigravity://plugin/brawn?marketplace=antigravity-plugins-partners",
          cliCommand: "agy plugin install brawn@antigravity-plugins-partners",
        };
      },
    });

    const viewWithUpdate = (update: CockpitState["update"]): SidePanelView => ({
      activeProject: { projectRoot: "/workspace/brawn", projectName: "brawn" },
      hostCanMessage: true,
      hostMode: "sidecar",
      connectionStatus: "connected",
      notice: "",
      noticeKind: "info",
      toolError: "",
      cockpitState: makeBaseState({ update }),
      cockpitAdapter: adapter,
    });

    // 1) Normal update: quiet pill in footer, no critical banner, no migration card.
    render(
      h(SidePanel, {
        view: viewWithUpdate({
          currentVersion: "0.2.0-beta",
          latestVersion: "0.2.1",
          available: true,
          urgency: "normal",
          summary: "Polishes subagent model badges.",
          releaseUrl: "https://github.com/stn3-lab/brawn/releases/tag/v0.2.1",
          checkedAt: 1_700_000_000,
          installSource: "github",
          canSelfUpgrade: true,
          dismissed: false,
          marketplaceId: null,
          marketplaceUrl: null,
          upgradeCommand: "curl -fsSL https://github.com/stn3-lab/brawn/releases/download/v0.2.1/brawn-v0.2.1.tar.gz",
        }),
      }),
      root,
    );
    await flush(2);

    const footer = root.querySelector<HTMLElement>("[data-side-footer]")!;
    const body = root.querySelector<HTMLElement>("[data-side-body]")!;
    const pill = root.querySelector<HTMLElement>("[data-update-pill]")!;
    assert.ok(footer.contains(pill), "update pill must live in the bottom footer");
    assert.equal(pill.hidden, false);
    assert.equal(pill.textContent, "v0.2.1 ↑");
    assert.equal(root.querySelector<HTMLElement>("[data-update-critical-banner]"), null);
    assert.equal(root.querySelector<HTMLElement>("[data-marketplace-migration]"), null);

    // Clicking pill opens compact inline panel upward directly above the bottom footer,
    // and repositions .gi-toast to the top so copy/upgrade toasts never cover action buttons.
    const shell = root.querySelector<HTMLElement>(".side-shell")!;
    const toast = root.querySelector<HTMLElement>("[data-side-toast]")!;
    assert.equal(shell.classList.contains("is-update-panel-open"), false);
    assert.equal(toast.dataset.toastPosition, "bottom");

    pill.click();
    await flush(2);
    const inlinePanel = root.querySelector<HTMLElement>("[data-update-panel]")!;
    assert.equal(inlinePanel.hidden, false);
    assert.equal(inlinePanel.hasAttribute("hidden"), false);
    assert.equal(shell.classList.contains("is-update-panel-open"), true);
    assert.equal(toast.dataset.toastPosition, "top");
    assert.ok(
      Boolean(body.compareDocumentPosition(inlinePanel) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
      "inline update panel must sit below the scrollable body",
    );
    assert.ok(
      Boolean(inlinePanel.compareDocumentPosition(footer) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
      "inline update panel must open upward above the bottom footer",
    );
    assert.ok(inlinePanel.querySelector<HTMLElement>("[data-update-upgrade]"));
    assert.ok(inlinePanel.querySelector<HTMLElement>("[data-update-copy]"));
    assert.ok(inlinePanel.querySelector<HTMLElement>("[data-update-dismiss]"));

    // Clicking Skip dismisses version, closes inline panel, and restores bottom toast position.
    inlinePanel.querySelector<HTMLElement>("[data-update-dismiss]")!.click();
    await flush();
    assert.deepEqual(dismissedVersions, ["0.2.1"]);
    assert.equal(inlinePanel.hidden, true);
    assert.equal(shell.classList.contains("is-update-panel-open"), false);
    assert.equal(toast.dataset.toastPosition, "bottom");

    // 2) Critical update: prominent top warning strip (ignores prior normal dismissals) + upgrade action.
    render(
      h(SidePanel, {
        view: viewWithUpdate({
          currentVersion: "0.2.0-beta",
          latestVersion: "0.2.1",
          available: true,
          urgency: "critical",
          summary: "Fixes critical wake deadlock.",
          releaseUrl: "https://github.com/stn3-lab/brawn/releases/tag/v0.2.1",
          checkedAt: 1_700_000_000,
          installSource: "github",
          canSelfUpgrade: true,
          dismissed: false,
          marketplaceId: "antigravity-plugins-partners/plugin/brawn",
          marketplaceUrl: "antigravity://plugin/brawn?marketplace=antigravity-plugins-partners",
          upgradeCommand: "curl -fsSL https://github.com/stn3-lab/brawn/releases/download/v0.2.1/brawn-v0.2.1.tar.gz",
        }),
      }),
      root,
    );
    await flush(2);
    assert.equal(pill.hidden, true);
    const criticalBanner = root.querySelector<HTMLElement>("[data-update-critical-banner]")!;
    assert.ok(criticalBanner);
    criticalBanner.querySelector<HTMLElement>("[data-update-upgrade]")!.click();
    await flush();
    assert.equal(upgradeCalls, 1);
    assert.ok(root.querySelector<HTMLElement>("[data-update-reload]"));

    // 3) Marketplace migration card renders ONLY for github + marketplaceId, with 2-step safe switch + dismiss.
    const migrationCard = root.querySelector<HTMLElement>("[data-marketplace-migration]")!;
    assert.ok(migrationCard);
    assert.ok(migrationCard.querySelector<HTMLElement>("[data-migration-dismiss]"));
    migrationCard.querySelector<HTMLElement>("[data-migration-start]")!.click();
    await flush(2);
    const confirmBtn = root.querySelector<HTMLElement>("[data-migration-confirm]")!;
    assert.ok(confirmBtn);
    confirmBtn.click();
    await flush();
    assert.equal(migrationCalls, 1);
    const deepLink = root.querySelector<HTMLElement>("[data-migration-deeplink]")!;
    assert.equal(
      deepLink.getAttribute("href"),
      "antigravity://plugin/brawn?marketplace=antigravity-plugins-partners",
    );
    assert.match(
      root.querySelector<HTMLElement>("[data-migration-cli]")?.textContent ?? "",
      /agy plugin install brawn@antigravity-plugins-partners/,
    );
    root.querySelector<HTMLElement>("[data-migration-dismiss]")!.click();
    await flush(2);
    assert.equal(root.querySelector<HTMLElement>("[data-marketplace-migration]"), null);

    render(null, root);
  } finally {
    dom.restore();
  }
});

test("Star Map uses full-row-aligned +N / collapse orbs across widths, persists across ticks, resets on session switch, and has no header toggle or cross-card coupling", async () => {
  const dom = installRichDom();
  setLanguage("en");
  const resizeCallbacks: Array<(entries: Array<{ contentRect: { width: number } }>) => void> = [];
  const origResizeObserver = globalThis.ResizeObserver;
  class MockResizeObserver {
    private readonly cb: (entries: Array<{ contentRect: { width: number } }>) => void;
    constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) {
      this.cb = cb;
      resizeCallbacks.push(cb);
    }
    observe(): void {}
    disconnect(): void {}
    unobserve(): void {}
  }
  globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

  try {
    const settledNodes = Array.from({ length: 121 }, (_, idx) =>
      makeNode({
        id: `settled-${String(idx).padStart(3, "0")}`,
        jobId: `settled-${String(idx).padStart(3, "0")}`,
        title: `Settled task ${idx}`,
        status: "completed",
        tone: "pass",
        orbState: "completed",
        finishedAt: 1_700_000_000 + idx * 10,
        endedAt: 1_700_000_000 + idx * 10,
      }),
    );

    // 1. Pure selector: 2 full rows (slots = gemColumns * 2); when overflowing, slots - 1 gems + "+N".
    assert.equal(STAR_SETTLED_COLLAPSED_ROWS, 2);
    assert.equal(STAR_SETTLED_VISIBLE_DEFAULT, 24);
    assert.equal(starSettledGemColumns(440), 12);
    assert.equal(starSettledGemColumns(280), 10);
    assert.equal(starSettledGemColumns(220), 8);

    const attentionNode = {
      ...settledNodes[5]!,
      attention: { ...settledNodes[5]!.attention, active: true, code: "failed" },
    };
    const withAttention = settledNodes.map((n, i) => (i === 5 ? attentionNode : n));
    const slice12 = selectVisibleSettledGems(withAttention, {
      columns: 12,
      pendingJobIds: new Set(["settled-002"]),
    });
    assert.equal(slice12.totalCount, 121);
    assert.equal(slice12.collapsedCapacity, 24);
    assert.equal(slice12.collapsible, true);
    assert.equal(slice12.visible.length, 23, "2 full rows (24 slots) minus 1 slot for +N orb");
    assert.equal(slice12.hiddenCount, 98);
    assert.equal(slice12.visible[0]?.id, "settled-120", "newest gem comes first");
    assert.ok(slice12.visible.some((n) => n.id === "settled-002"), "pending gem stays visible");
    assert.ok(slice12.visible.some((n) => n.id === "settled-005"), "unresolved-attention gem stays visible");

    // Narrow 8-column width -> 16 slots -> 15 gems + "+106".
    const slice8 = selectVisibleSettledGems(settledNodes, { columns: 8 });
    assert.equal(slice8.collapsedCapacity, 16);
    assert.equal(slice8.visible.length, 15);
    assert.equal(slice8.hiddenCount, 106);

    // Pinned count exceeding slots - 1 rounds up to a full row boundary so row before +N is 100% full.
    const manyPinned = new Set(settledNodes.slice(0, 25).map((n) => n.id));
    const pinnedSlice = selectVisibleSettledGems(settledNodes.slice(0, 40), {
      columns: 12,
      pendingJobIds: manyPinned,
    });
    assert.equal(pinnedSlice.visible.length, 35, "Math.ceil((25 + 1) / 12) * 12 - 1 = 35");
    assert.equal(pinnedSlice.hiddenCount, 5);
    assert.equal((pinnedSlice.visible.length + 1) % 12, 0);

    // <= slots shows all gems with no overflow orb.
    const fitsExactly = selectVisibleSettledGems(settledNodes.slice(0, 24), { columns: 12 });
    assert.equal(fitsExactly.visible.length, 24);
    assert.equal(fitsExactly.hiddenCount, 0);
    assert.equal(fitsExactly.collapsible, false);

    // 2. DOM integration via StarMapView (at 440px -> 12 columns).
    const root = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(root as unknown as Node);
    const makeSessionState = (conversationId: string, nodes: CockpitNode[]) =>
      makeBaseState({
        session: { ...makeBaseState().session, conversationId },
        context: { ...makeBaseState().context, conversationId },
        nodes: [makeBrainNode(), ...nodes],
      });
    const renderStar = (state: CockpitState) => {
      render(h(StarMapView, { state }), root);
    };

    renderStar(makeSessionState("conv-long-1", settledNodes));
    await flush(2);
    const label = root.querySelector<HTMLElement>("[data-star-settled-label]")!;
    const gemsHost = root.querySelector<HTMLElement>("[data-star-gems]")!;
    const canvas = root.querySelector<HTMLElement>("[data-star-canvas]")!;

    // No header toggle button exists anywhere in the settled title bar.
    assert.equal(root.querySelector("[data-star-settled-toggle]"), null);
    assert.equal(label.textContent, "Settled · 121");
    assert.equal(gemsHost.querySelectorAll(".gi-star-gem").length, 23);

    const moreOrb = gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-more]")!;
    assert.ok(moreOrb, "+N overflow orb must render in the gem grid");
    assert.equal(gemsHost.querySelector("[data-star-settled-collapse]"), null);
    assert.equal(moreOrb.textContent, "+98");
    assert.equal(moreOrb.title, "Show 98 more settled tasks");
    assert.equal(moreOrb.getAttribute("aria-expanded"), "false");
    assert.equal(moreOrb.dataset.gridRow, "1", "+N sits on the 2nd row (index 1)");
    assert.equal(moreOrb.dataset.gridCol, "11", "+N sits in the exact final column (col 11 of 12)");
    // Shares exact row Y with row-2 gems.
    const row2FirstGem = gemsHost.querySelectorAll<HTMLElement>(".gi-star-gem")[12]!;
    assert.equal(moreOrb.style.top, row2FirstGem.style.top);

    // Dynamic ResizeObserver narrowing from 440px -> 220px (12 cols -> 8 cols) recomputes slice & orb slot.
    resizeCallbacks.at(-1)?.([{ contentRect: { width: 220 } }]);
    await flush();
    assert.equal(gemsHost.querySelectorAll(".gi-star-gem").length, 15);
    const narrowMoreOrb = gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-more]")!;
    assert.equal(narrowMoreOrb.textContent, "+106");
    assert.equal(narrowMoreOrb.dataset.gridRow, "1");
    assert.equal(narrowMoreOrb.dataset.gridCol, "7", "exact final column of 8-col grid");

    // Resize back to 440px (12 cols).
    resizeCallbacks.at(-1)?.([{ contentRect: { width: 440 } }]);
    await flush();
    assert.equal(gemsHost.querySelectorAll(".gi-star-gem").length, 23);
    assert.equal(gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-more]")!.textContent, "+98");

    // Clicking +N expands all 121 gems inline and renders the compact collapse orb in slot 121,
    // growing downward only without shifting Brain, SETTLED header, or leading gems.
    const settledHost = root.querySelector<HTMLElement>("[data-star-settled]")!;
    const brainBtn = root.querySelector<HTMLElement>('[data-star-node="brain"]')!;
    const collapsedHeight = Number.parseFloat(canvas.style.height);
    const collapsedHeaderY = settledHost.style.getPropertyValue("--settled-header-y");
    const collapsedBrainTop = brainBtn.style.top;
    const collapsedFirstGemTop = gemsHost.querySelectorAll<HTMLElement>(".gi-star-gem")[0]!.style.top;
    gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-more]")!.click();
    await flush(2);
    assert.equal(gemsHost.querySelectorAll(".gi-star-gem").length, 121);
    assert.equal(gemsHost.querySelector("[data-star-settled-more]"), null);
    assert.equal(settledHost.style.getPropertyValue("--settled-header-y"), collapsedHeaderY);
    assert.equal(brainBtn.style.top, collapsedBrainTop);
    assert.equal(gemsHost.querySelectorAll<HTMLElement>(".gi-star-gem")[0]!.style.top, collapsedFirstGemTop);
    const collapseOrb = gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-collapse]")!;
    assert.ok(collapseOrb, "collapse orb must appear right after the last gem when expanded");
    assert.equal(collapseOrb.title, "Collapse");
    assert.equal(collapseOrb.getAttribute("aria-expanded"), "true");
    assert.equal(collapseOrb.dataset.gridRow, "10");
    assert.equal(collapseOrb.dataset.gridCol, "1");
    assert.ok(Number.parseFloat(canvas.style.height) > collapsedHeight);
    assert.ok(
      Number.parseFloat(collapseOrb.dataset.safeBottom ?? "0") <=
        Number.parseFloat(canvas.dataset.safeBottom ?? "0") + 0.1,
      "collapse orb must never be clipped by the canvas bottom",
    );

    // Live WS/poll ticks on the same conversation preserve expanded state.
    const nextTickNodes = [
      ...settledNodes,
      makeNode({
        id: "settled-121",
        jobId: "settled-121",
        title: "Settled task 121",
        status: "completed",
        tone: "pass",
        orbState: "completed",
        finishedAt: 1_700_002_000,
        endedAt: 1_700_002_000,
      }),
    ];
    renderStar(makeSessionState("conv-long-1", nextTickNodes));
    await flush(2);
    assert.equal(gemsHost.querySelectorAll(".gi-star-gem").length, 122);
    assert.ok(gemsHost.querySelector("[data-star-settled-collapse]"));
    assert.equal(label.textContent, "Settled · 122");

    // Clicking collapse orb returns cleanly to 2 full rows with +N orb.
    gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-collapse]")!.click();
    await flush(2);
    assert.equal(gemsHost.querySelectorAll(".gi-star-gem").length, 23);
    assert.equal(gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-more]")!.textContent, "+99");

    // Switching to another conversation resets expanded state cleanly.
    gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-more]")!.click();
    await flush(2);
    assert.ok(gemsHost.querySelector("[data-star-settled-collapse]"));
    const otherSessionNodes = Array.from({ length: 30 }, (_, idx) =>
      makeNode({
        id: `other-${idx}`,
        jobId: `other-${idx}`,
        title: `Other ${idx}`,
        status: "completed",
        tone: "pass",
        orbState: "completed",
        finishedAt: 1_700_010_000 + idx * 10,
      }),
    );
    renderStar(makeSessionState("conv-long-2", otherSessionNodes));
    await flush(2);
    assert.equal(gemsHost.querySelectorAll(".gi-star-gem").length, 23);
    assert.equal(gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-more]")!.textContent, "+7");
    assert.equal(label.textContent, "Settled · 30");

    // zh-CN localization check on +N and collapse orbs.
    setLanguage("zh");
    renderStar(makeSessionState("conv-long-2", otherSessionNodes));
    await flush(2);
    assert.equal(label.textContent, "已沉淀 · 30");
    assert.equal(
      gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-more]")!.title,
      "展开其余 7 个已沉淀任务",
    );
    gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-more]")!.click();
    await flush(2);
    assert.equal(
      gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-collapse]")!.title,
      "收起",
    );
    gemsHost.querySelector<HTMLButtonElement>("[data-star-settled-collapse]")!.click();
    await flush(2);
    assert.equal(gemsHost.querySelectorAll(".gi-star-gem").length, 23);

    // <= 24 settled gems renders all gems with NO overflow or collapse orb.
    renderStar(makeSessionState("conv-long-2", otherSessionNodes.slice(0, 24)));
    await flush(2);
    assert.equal(gemsHost.querySelectorAll(".gi-star-gem").length, 24);
    assert.equal(gemsHost.querySelector("[data-star-settled-more]"), null);
    assert.equal(gemsHost.querySelector("[data-star-settled-collapse]"), null);

    render(null, root);

    // 3. Independent cards: clicking/expanding rows in Execution Graph must NOT mutate Star Map.
    setLanguage("en");
    const cockpitHost = dom.document.createElement("div");
    dom.document.body.append(cockpitHost);
    const thirtyState = makeSessionState("conv-independent", otherSessionNodes);
    render(
      h(CockpitView, {
        mode: "embedded",
        adapter: makeAdapter(),
        manualPolling: true,
        state: thirtyState,
      }),
      cockpitHost as unknown as HTMLElement,
    );
    await flush(2);

    const starGemsBefore = [...cockpitHost.querySelectorAll<HTMLElement>("[data-star-gems] .gi-star-gem")].map(
      (el) => el.dataset.starNode,
    );
    assert.equal(starGemsBefore.length, 23);
    assert.equal(starGemsBefore.includes("other-0"), false, "oldest gem is behind +7 orb");

    const olderGraphRowToggle = cockpitHost.querySelector<HTMLElement>(
      '[data-graph-row="other-0"] [data-graph-toggle]',
    )!;
    assert.ok(olderGraphRowToggle, "Execution Graph renders older settled task");
    olderGraphRowToggle.click();

    const starGemsAfter = [...cockpitHost.querySelectorAll<HTMLElement>("[data-star-gems] .gi-star-gem")].map(
      (el) => el.dataset.starNode,
    );
    assert.deepEqual(starGemsAfter, starGemsBefore, "Graph click must not mutate Star Map settled slice");
    assert.equal(
      cockpitHost.querySelectorAll("[data-page-topo] .is-selected").length,
      0,
      "Graph click must not inject selection styling into Star Map",
    );
    assert.equal(
      cockpitHost.querySelector<HTMLButtonElement>("[data-star-settled-more]")?.textContent,
      "+7",
    );

    render(null, cockpitHost as unknown as HTMLElement);
  } finally {
    globalThis.ResizeObserver = origResizeObserver;
    dom.restore();
  }
});

test("container aria-labels for side cockpit and star canvas refresh on language switch", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(root as unknown as Node);
    const baseState = makeBaseState();
    render(
      h(SidePanel, {
        view: {
          activeProject: {
            projectRoot: "/workspace/brawn",
            projectName: "brawn",
          },
          hostCanMessage: true,
          hostMode: "sidecar",
          connectionStatus: "connected",
          notice: "",
          noticeKind: "info",
          toolError: "",
          cockpitState: {
            ...baseState,
            settings: { ...baseState.settings, language: "zh" },
          },
          cockpitAdapter: makeAdapter(),
        },
      }),
      root,
    );
    await flush(2);

    const cockpitSlot = root.querySelector<HTMLElement>("[data-side-cockpit]")!;
    const starCanvas = root.querySelector<HTMLElement>("[data-star-canvas]")!;
    assert.equal(cockpitSlot.getAttribute("aria-label"), "Brawn 驾驶舱");
    assert.equal(starCanvas.getAttribute("aria-label"), "星图");

    setLanguage("en");
    await flush(2);
    assert.equal(cockpitSlot.getAttribute("aria-label"), "Brawn cockpit");
    assert.equal(starCanvas.getAttribute("aria-label"), "Star Map");

    setLanguage("zh");
    await flush(2);
    assert.equal(cockpitSlot.getAttribute("aria-label"), "Brawn 驾驶舱");
    assert.equal(starCanvas.getAttribute("aria-label"), "星图");

    render(null, root);

    // Unmounted instances must unsubscribe their language listeners.
    setLanguage("en");
    await flush(2);
    assert.equal(cockpitSlot.getAttribute("aria-label"), "Brawn 驾驶舱");
    assert.equal(starCanvas.getAttribute("aria-label"), "星图");
  } finally {
    dom.restore();
  }
});
