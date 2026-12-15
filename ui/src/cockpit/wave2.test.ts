import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  installMiniDom,
  MiniElement,
  MiniDocument,
  flush,
} from "../../../tests/helpers/miniDom";
import { topologyFor } from "../../../src/cockpit/bridge/topology";
import { setLanguage } from "../i18n";
import { SidePanel, type SidePanelView } from "../sidePanel";
import { normalizeCockpitState } from "./cockpitContract";
import type {
  CockpitAdapter,
  CockpitNode,
  CockpitPendingCompletion,
  CockpitRecentSession,
  CockpitState,
} from "./cockpitContract";
import { emptyState, SessionSwitcher } from "./cockpitView";
import { GitGraphView } from "./gitGraphView";
import { HOVER_INTENT_MS, MiniTopology, pendingCapsuleMarkup } from "./miniTopo";
import { renderDualBarScorecard } from "./scorecard";
import {
  computeStarMapLayout,
  STAR_ACTIVE_MIN_HEIGHT,
  STAR_IDLE_HEIGHT,
  STAR_MIN_HEIGHT,
} from "./topoLayout";

afterEach(() => {
  setLanguage("auto");
});

function read(relative: string): string {
  const full = path.join(process.cwd(), relative);
  const content = fs.readFileSync(full, "utf8");
  if (!relative.endsWith(".css")) return content;
  return content.replace(/@import\s+["']([^"']+)["'];/g, (_, spec: string) =>
    fs.readFileSync(path.resolve(path.dirname(full), spec), "utf8"),
  );
}

/**
 * Extend MiniDom just enough for interactive widget tests (`MiniTopology`,
 * `GitGraphView`, `SessionSwitcher`, `SidePanel`) without modifying the shared
 * harness.
 */
function installRichDom(): {
  document: MiniDocument;
  window: Record<string, unknown>;
  restore: () => void;
} {
  const base = installMiniDom();
  const globals = globalThis as unknown as Record<string, unknown>;
  const origNode = globals.Node;
  const origCSS = globals.CSS;
  const origSVGElement = globals.SVGElement;
  const origRAF = globals.requestAnimationFrame;
  const origCAF = globals.cancelAnimationFrame;

  const docListeners = new Map<string, Array<(e: unknown) => void>>();
  const winListeners = new Map<string, Array<(e: unknown) => void>>();
  const pendingRafs = new Set<ReturnType<typeof setTimeout>>();

  const proto = MiniElement.prototype as unknown as Record<string, unknown>;
  const origQueryAll = MiniElement.prototype.querySelectorAll;
  const origClosest = MiniElement.prototype.closest;

  function matchesExtended(el: MiniElement, selector: string): boolean {
    for (const raw of selector.split(",")) {
      const part = raw.trim();
      if (!part) continue;
      // Split classes and tag/attr fragments
      const classMatches = [...part.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
      const stripped = part.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
      if (stripped && !el.matches(stripped)) continue;
      if (classMatches.every((cls) => el.classList.contains(cls))) return true;
    }
    return false;
  }

  const patchEl = () => {
    proto.querySelectorAll = function (this: MiniElement, selector: string) {
      if (!selector.includes(".")) return origQueryAll.call(this, selector);
      const out: MiniElement[] = [];
      const visit = (node: MiniElement): void => {
        for (const child of node.children) {
          if (matchesExtended(child, selector)) out.push(child);
          visit(child);
        }
      };
      visit(this);
      return out;
    };
    proto.closest = function (this: MiniElement, selector: string) {
      if (!selector.includes(".")) return origClosest.call(this, selector);
      let current: MiniElement | null = this;
      while (current) {
        if (matchesExtended(current, selector)) return current;
        current = current.parent;
      }
      return null;
    };
    proto.appendChild = function (this: MiniElement, child: MiniElement) {
      this.append(child);
      return child;
    };
    proto.replaceWith = function (this: MiniElement, next: MiniElement) {
      const parent = this.parent;
      if (!parent) return;
      const idx = parent.children.indexOf(this);
      if (idx >= 0) {
        this.parent = null;
        next.parent = parent;
        parent.children.splice(idx, 1, next);
      }
    };
    proto.remove = function (this: MiniElement) {
      if (this.parent) this.parent.removeChild(this);
    };
    proto.getBoundingClientRect = function () {
      return { top: 0, left: 0, right: 440, bottom: 40, width: 440, height: 40 };
    };
    proto.scrollIntoView = function () {
      /* no-op */
    };
    proto.getContext = function () {
      return null;
    };
    Object.defineProperty(proto, "style", {
      configurable: true,
      get(this: MiniElement & { _style?: Record<string, unknown> }) {
        if (!this._style) {
          const props = new Map<string, string>();
          this._style = {
            setProperty(name: string, value: string) {
              props.set(name, value);
            },
            getPropertyValue(name: string) {
              return props.get(name) ?? "";
            },
            removeProperty(name: string) {
              props.delete(name);
            },
            height: "",
            left: "",
            top: "",
            width: "",
          };
        }
        return this._style;
      },
    });
    Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 440 });
    Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => 164 });
    Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(proto, "offsetHeight", { configurable: true, get: () => 40 });
    Object.defineProperty(proto, "offsetWidth", { configurable: true, get: () => 440 });
    Object.defineProperty(proto, "firstElementChild", {
      configurable: true,
      get(this: MiniElement) {
        return this.children[0] ?? null;
      },
    });
    Object.defineProperty(proto, "title", {
      configurable: true,
      get(this: MiniElement) {
        return this.getAttribute("title") ?? "";
      },
      set(this: MiniElement, value: string) {
        this.setAttribute("title", value);
      },
    });
    Object.defineProperty(proto, "type", {
      configurable: true,
      get(this: MiniElement) {
        return this.getAttribute("type") ?? "";
      },
      set(this: MiniElement, value: string) {
        this.setAttribute("type", value);
      },
    });
    Object.defineProperty(proto, "className", {
      configurable: true,
      get(this: MiniElement) {
        return this.getAttribute("class") ?? "";
      },
      set(this: MiniElement, value: string) {
        this.setAttribute("class", value);
      },
    });
  };
  patchEl();

  const doc = base.document as unknown as Record<string, unknown>;
  doc.addEventListener = (type: string, fn: (e: unknown) => void) => {
    const list = docListeners.get(type) ?? [];
    list.push(fn);
    docListeners.set(type, list);
  };
  doc.removeEventListener = (type: string, fn: (e: unknown) => void) => {
    const list = docListeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  };
  doc.dispatchEvent = (event: { type: string }) => {
    for (const fn of [...(docListeners.get(event.type) ?? [])]) fn(event);
  };
  doc.visibilityState = "visible";

  const win: Record<string, unknown> = {
    document: base.document,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = globalThis.setTimeout(() => {
        pendingRafs.delete(id);
        cb(Date.now());
      }, 0);
      pendingRafs.add(id);
      return id as unknown as number;
    },
    cancelAnimationFrame: (id: number) => {
      pendingRafs.delete(id as unknown as ReturnType<typeof setTimeout>);
      globalThis.clearTimeout(id);
    },
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    innerWidth: 440,
    innerHeight: 720,
    matchMedia: () => ({ matches: false }),
  };

  globals.Node = MiniElement;
  globals.SVGElement = MiniElement;
  globals.CSS = { escape: (v: string) => v };
  globals.window = win;
  globals.requestAnimationFrame = win.requestAnimationFrame;
  globals.cancelAnimationFrame = win.cancelAnimationFrame;

  return {
    document: base.document,
    window: win,
    restore: () => {
      for (const id of pendingRafs) globalThis.clearTimeout(id);
      pendingRafs.clear();
      proto.querySelectorAll = origQueryAll;
      proto.closest = origClosest;
      delete proto.appendChild;
      delete proto.replaceWith;
      delete proto.remove;
      delete proto.getBoundingClientRect;
      delete proto.scrollIntoView;
      delete proto.getContext;
      delete proto.style;
      delete proto.clientWidth;
      delete proto.clientHeight;
      delete proto.scrollHeight;
      delete proto.offsetHeight;
      delete proto.offsetWidth;
      delete proto.firstElementChild;
      delete proto.title;
      delete proto.type;
      delete proto.className;
      if (origNode === undefined) delete globals.Node;
      else globals.Node = origNode;
      if (origCSS === undefined) delete globals.CSS;
      else globals.CSS = origCSS;
      if (origSVGElement === undefined) delete globals.SVGElement;
      else globals.SVGElement = origSVGElement;
      if (origRAF === undefined) delete globals.requestAnimationFrame;
      else globals.requestAnimationFrame = origRAF;
      if (origCAF === undefined) delete globals.cancelAnimationFrame;
      else globals.cancelAnimationFrame = origCAF;
      base.restore();
    },
  };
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
 * 1. Frameless Sidecar + Minimal Footer + Unified Toast + SessionSwitcher
 * ------------------------------------------------------------------ */

test("SidePanel hides topbar in sidecar mode, renders minimal footer controls, toggles shell classes, and unifies toast", () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const panel = new SidePanel(root as unknown as HTMLElement);

    let reconnected = 0;
    const baseView = (overrides: Partial<SidePanelView> = {}): SidePanelView => ({
      jobs: [],
      visibleJobs: [],
      activeProject: {
        projectRoot: "/workspace/brawn",
        projectName: "brawn",
      },
      granularity: "balanced",
      hostCanMessage: true,
      hostMode: "sidecar",
      connectionStatus: "connected",
      onReconnect: () => {
        reconnected += 1;
      },
      busyActions: new Set(),
      armedAction: null,
      notice: "",
      noticeKind: "info",
      toolError: "",
      cockpitState: makeBaseState(),
      cockpitAdapter: makeAdapter(),
      ...overrides,
    });

    // Sidecar mode: frameless (topbar hidden), reconnect hidden while connected,
    // dev tabs hidden when developerToolsEnabled === false, no dead side-detail.
    panel.update(baseView());
    const shell = root.querySelector(".side-shell")!;
    const topbar = root.querySelector("[data-side-topbar]")!;
    const footer = root.querySelector("[data-side-footer]")!;
    const reconnect = root.querySelector("[data-side-reconnect]")!;
    const tabs = root.querySelector("[data-side-tabs]")!;
    const settings = root.querySelector("[data-side-settings]")!;
    const toast = root.querySelector("[data-side-toast]")!;

    assert.equal(shell.dataset.hostMode, "sidecar");
    assert.equal(shell.classList.contains("is-sidecar"), true);
    assert.equal(topbar.hidden, true);
    assert.ok(footer.contains(reconnect));
    assert.ok(footer.contains(tabs));
    assert.ok(footer.contains(settings));
    assert.equal(reconnect.hidden, true);
    assert.equal(tabs.hidden, true);
    assert.equal(shell.classList.contains("is-cockpit-only"), true);
    assert.equal(root.classList.contains("is-cockpit-only"), false);
    assert.equal(root.querySelector("[data-side-detail]"), null);

    // Reconnecting/disconnected shows the button and invokes onReconnect on click.
    panel.update(baseView({ connectionStatus: "reconnecting" }));
    assert.equal(reconnect.hidden, false);
    assert.equal(reconnect.classList.contains("is-reconnecting"), true);
    reconnect.click();
    assert.equal(reconnected, 1);

    // Standalone mode shows topbar; dev tools enabled reveals footer tabs & toggles shell classes.
    const devState = makeBaseState({
      settings: {
        ...emptyState().settings,
        developerToolsEnabled: true,
      },
    });
    panel.update(
      baseView({
        hostMode: "standalone",
        connectionStatus: "connected",
        cockpitState: devState,
        activeTab: "trajectory",
        notice: "设置已保存",
      }),
    );
    assert.equal(topbar.hidden, false);
    assert.equal(shell.classList.contains("is-sidecar"), false);
    assert.equal(reconnect.hidden, true);
    assert.equal(tabs.hidden, false);
    assert.equal(shell.classList.contains("is-trajectory-tab"), true);
    assert.equal(shell.classList.contains("is-cockpit-only"), false);
    assert.equal(toast.hidden, false);
    assert.equal(toast.textContent, "设置已保存");

    panel.dispose();

    // Unified toast z-index strictly exceeds settings overlay (120).
    const cockpitCss = read("ui/src/cockpit/cockpit.css");
    assert.match(cockpitCss, /\.gi-toast\s*\{[\s\S]*?position:\s*fixed[\s\S]*?z-index:\s*200/);
    assert.match(cockpitCss, /\.gi-settings-host\s*\{[\s\S]*?z-index:\s*120/);
    const stylesCss = read("ui/src/styles.css");
    assert.doesNotMatch(stylesCss, /\.side-detail\b/);
    assert.match(stylesCss, /\.side-topbar\[hidden\]\s*\{[\s\S]*?display:\s*none/);
    assert.match(stylesCss, /\.side-footer\s*\{[\s\S]*?height:\s*30px/);
  } finally {
    dom.restore();
  }
});

test("SessionSwitcher renders running/alert status dots and multi-project filter toggle", () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const selected: Array<[string | null, string | null | undefined]> = [];
    const switcher = new SessionSwitcher(host as unknown as HTMLElement, (id, root) => {
      selected.push([id, root]);
    });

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

    switcher.update({
      activeConversationId: "conv-a",
      title: "Alpha Session",
      recentSessions: sessions,
      currentProjectRoot: "/workspace/brawn",
    });

    // Open popover
    const trigger = host.querySelector("[data-session-toggle]")!;
    trigger.click();

    assert.equal(host.querySelectorAll("[data-session-id]").length, 2);
    assert.ok(host.querySelector(".gi-session-dot.is-running"));
    assert.ok(host.querySelector(".gi-session-dot.is-alert"));

    // Multi-project filter toggle filters down to current project without closing popover.
    const filterBtn = host.querySelector("[data-session-project-filter]")!;
    assert.ok(filterBtn);
    filterBtn.click();
    assert.equal(host.querySelectorAll("[data-session-id]").length, 1);
    assert.equal(
      host.querySelector("[data-session-id]")?.dataset.sessionId,
      "conv-a",
    );
    assert.equal(host.querySelector("[data-session-popover]")?.hidden, false);

    // Toggle back to all projects.
    host.querySelector("[data-session-project-filter]")!.click();
    assert.equal(host.querySelectorAll("[data-session-id]").length, 2);

    // Clicking a session row invokes callback.
    host.querySelector('[data-session-id="conv-b"]')!.click();
    assert.deepEqual(selected, [["conv-b", "/workspace/other"]]);

    switcher.dispose();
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
  assert.ok(settledLayout.height >= STAR_MIN_HEIGHT);
  assert.equal(settledLayout.nodes.some((n) => n.tier === "settled"), true);
});

test("Brain Orb click enables immediately in Standby, opens 2-step pause confirm in Active, and never opens Git Graph", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const modeCalls: Array<[string, boolean]> = [];
    const openedGraph: Array<string | undefined> = [];
    const adapter = makeAdapter({
      setSessionOrchestrationMode: async (convId, enabled) => {
        modeCalls.push([convId, enabled]);
      },
    });
    const topo = new MiniTopology(root as unknown as HTMLElement, {
      adapter,
      onOpenFull: (nodeId) => openedGraph.push(nodeId),
    });

    // Standby state: idle height, data-orb-orchestration="standby", no emptyEl.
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
    };
    topo.update(makeBaseState({ context: standbyContext }));
    const canvas = root.querySelector("[data-star-canvas]")!;
    const brainCanvas = root.querySelector("[data-brain-orb]")!;
    const brainBtn = root.querySelector('[data-star-node="brain"]')!;
    const contextBadge = root.querySelector("[data-context-badge]")!;
    assert.equal(canvas.classList.contains("is-idle"), true);
    assert.equal(root.querySelector("[data-star-empty]"), null);
    assert.equal(brainCanvas.dataset.orbOrchestration, "standby");
    assert.equal(root.querySelector(".gi-star-brain-standby-badge"), null);
    const standbyOverlay = root.querySelector("[data-brain-standby-overlay]");
    assert.ok(standbyOverlay, "standby Brain Orb renders the centered power-socket overlay");
    assert.match(standbyOverlay.innerHTML, /<svg[^>]*viewBox="0 0 24 24"/i);
    assert.match(standbyOverlay.innerHTML, /M12 3v9M6\.34 6\.64a8 8 0 1 0 11\.32 0/);
    const armOverlay = root.querySelector(".gi-star-brain-arm-overlay")!;
    assert.match(armOverlay.innerHTML, /<svg[^>]*viewBox="0 0 24 24"/i);
    assert.ok(root.querySelector(".gi-brain-preheat-ring"), "pre-heat SVG ring exists inside the orb arc");
    assert.equal(contextBadge.textContent, "点击开启");
    assert.equal(contextBadge.classList.contains("is-standby"), true);
    // Repeated Standby polling ticks must never overwrite the Standby prompt back to XX% · XXk.
    topo.update(makeBaseState({ context: { ...standbyContext, usedPct: 43, totalUsedTokens: 86_000 } }));
    assert.equal(contextBadge.textContent, "点击开启");
    assert.equal(contextBadge.classList.contains("is-standby"), true);

    // Standby hover popover still preserves context telemetry breakdown.
    brainBtn.dispatchEvent(dom.document.createEvent("mouseover", brainBtn));
    await new Promise((resolve) => setTimeout(resolve, HOVER_INTENT_MS + 40));
    const standbyPop = root.querySelector("[data-star-popover]")!;
    assert.equal(standbyPop.hidden, false);
    assert.match(standbyPop.innerHTML, /43%/);
    assert.match(standbyPop.innerHTML, /86\.0k/);

    // Clicking Brain Orb in Standby immediately enables orchestration.
    brainBtn.click();
    await flush();
    assert.deepEqual(modeCalls, [["conv-wave2", true]]);
    assert.deepEqual(openedGraph, []);

    // Switch to Active state with a running worker: brain canvas updates in place
    // and the live context badge is restored.
    const activeState = makeBaseState({
      session: {
        ...makeBaseState().session,
        orchestrationEnabled: true,
      },
      context: standbyContext,
      nodes: [makeBrainNode(), worker],
    });
    topo.update(activeState);
    assert.equal(canvas.classList.contains("is-idle"), false);
    assert.equal(root.querySelector("[data-brain-orb]"), brainCanvas);
    assert.equal(brainCanvas.dataset.orbOrchestration, "active");
    assert.equal(brainBtn.getAttribute("data-orchestration"), "active");
    assert.equal(contextBadge.classList.contains("is-standby"), false);
    assert.equal(contextBadge.textContent, "42% · 84.0k");
    // CSS styles the dormant power-socket overlay, dark & light hover pre-heat
    // ring, and pointer-transparent Brain popover.
    const brainCss = read("ui/src/cockpit/cockpit.css");
    assert.match(
      brainCss,
      /\.gi-star-brain-standby-overlay\s*\{[\s\S]*?width: 58px;[\s\S]*?height: 58px;[\s\S]*?pointer-events: none;/,
    );
    assert.match(
      brainCss,
      /\.gi-star-brain\[data-orchestration="standby"\] \.gi-star-brain-standby-overlay\s*\{[\s\S]*?opacity: 1;/,
    );
    assert.match(
      brainCss,
      /\.gi-brain-preheat-ring\s*\{[\s\S]*?stroke: var\(--gi-accent-solid, #3b82f6\);[\s\S]*?opacity: 0;/,
    );
    assert.match(
      brainCss,
      /\.gi-star-brain\[data-orchestration="standby"\]:hover \.gi-brain-preheat-ring,[\s\S]*?opacity: 1;/,
    );
    assert.match(
      brainCss,
      /\.gi-cockpit\[data-theme="light"\] \.gi-star-brain-standby-overlay[\s\S]*?color: #3f3f46;/,
    );
    assert.match(
      brainCss,
      /\.gi-cockpit\[data-theme="light"\] \.gi-star-brain\[data-orchestration="standby"\]:hover \.gi-star-brain-standby-overlay[\s\S]*?color: #1a73e8;/,
    );
    assert.match(
      brainCss,
      /\.gi-star-popover\[data-pop-id="brain"\]\s*\{\s*pointer-events: none;/,
    );

    // 1st click in Active arms on-orb pause confirmation (no adapter call yet).
    brainBtn.click();
    assert.equal(brainBtn.getAttribute("data-pause-armed"), "true");
    const armRing = root.querySelector("[data-brain-arm-ring]")!;
    const armRingStyle = (armRing as unknown as {
      style: { getPropertyValue(name: string): string };
    }).style;
    assert.equal(contextBadge.textContent, "再点暂停 · 1 运行中");
    assert.equal(root.querySelector("[data-brain-pause-confirm]"), null);
    assert.deepEqual(modeCalls, [["conv-wave2", true]]);
    assert.deepEqual(openedGraph, []);
    // Armed state suppresses the hover tooltip even after the intent delay.
    brainBtn.dispatchEvent(dom.document.createEvent("mouseover", brainBtn));
    await new Promise((resolve) => setTimeout(resolve, HOVER_INTENT_MS + 40));
    assert.equal(root.querySelector("[data-star-popover]")!.hidden, true);

    // Escape aborts without pausing and restores the live context badge.
    const docDispatch = (event: { type: string }): void =>
      (dom.document as unknown as { dispatchEvent(e: { type: string }): void }).dispatchEvent(event);
    const esc = dom.document.createEvent("keydown", brainBtn);
    esc.key = "Escape";
    docDispatch(esc);
    assert.equal(brainBtn.getAttribute("data-pause-armed"), null);
    assert.notEqual(contextBadge.textContent, "再点暂停");
    // Cancellation rewinds the ring to signal "still active" and then clears.
    assert.equal(brainBtn.getAttribute("data-pause-rewinding"), "true");
    assert.notEqual(armRingStyle.getPropertyValue("--arm-rewind-from"), "");
    assert.deepEqual(modeCalls, [["conv-wave2", true]]);
    await new Promise((resolve) => setTimeout(resolve, 420));
    assert.equal(brainBtn.getAttribute("data-pause-rewinding"), null);
    assert.equal(armRingStyle.getPropertyValue("--arm-rewind-from"), "");

    // Outside click also aborts with a rewind and without pausing.
    brainBtn.click();
    assert.equal(brainBtn.getAttribute("data-pause-armed"), "true");
    docDispatch(dom.document.createEvent("click", root));
    assert.equal(brainBtn.getAttribute("data-pause-armed"), null);
    assert.equal(brainBtn.getAttribute("data-pause-rewinding"), "true");
    assert.deepEqual(modeCalls, [["conv-wave2", true]]);
    await new Promise((resolve) => setTimeout(resolve, 420));
    assert.equal(brainBtn.getAttribute("data-pause-rewinding"), null);

    // Timeout rewinds the full ring from empty without pausing.
    brainBtn.click();
    assert.equal(brainBtn.getAttribute("data-pause-armed"), "true");
    await new Promise((resolve) => setTimeout(resolve, 3560));
    assert.equal(brainBtn.getAttribute("data-pause-armed"), null);
    assert.equal(brainBtn.getAttribute("data-pause-rewinding"), "true");
    assert.equal(armRingStyle.getPropertyValue("--arm-rewind-from"), "194.78");
    assert.deepEqual(modeCalls, [["conv-wave2", true]]);
    await new Promise((resolve) => setTimeout(resolve, 420));
    assert.equal(brainBtn.getAttribute("data-pause-rewinding"), null);

    // 2nd click while armed disarms and pauses orchestration (no "still active" rewind).
    brainBtn.click();
    assert.equal(brainBtn.getAttribute("data-pause-armed"), "true");
    brainBtn.click();
    await flush();
    assert.equal(brainBtn.getAttribute("data-pause-armed"), null);
    assert.equal(brainBtn.getAttribute("data-pause-rewinding"), null);
    assert.equal(contextBadge.classList.contains("is-standby"), true);
    assert.equal(contextBadge.textContent, "点击开启");
    assert.deepEqual(modeCalls, [
      ["conv-wave2", true],
      ["conv-wave2", false],
    ]);
    assert.deepEqual(openedGraph, []);

    // Clicking a subagent node still opens Git Graph for that node.
    const workerBtn = root.querySelector('[data-star-node="run-1"]')!;
    workerBtn.click();
    assert.deepEqual(openedGraph, ["run-1"]);

    topo.dispose();
  } finally {
    dom.restore();
  }
});

test("Standby Brain Orb click stays in Standby and warns when all local agents are disabled", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const modeCalls: Array<[string, boolean]> = [];
    const notices: string[] = [];
    const adapter = makeAdapter({
      setSessionOrchestrationMode: async (convId, enabled) => {
        modeCalls.push([convId, enabled]);
        throw new Error("no_enabled_agents");
      },
    });
    const topo = new MiniTopology(root as unknown as HTMLElement, {
      adapter,
      onNotify: (message) => notices.push(message),
    });

    // Case 1: Local state already shows all available agents disabled -> block locally & warn.
    topo.update(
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
    );
    const brainBtn = root.querySelector('[data-star-node="brain"]')!;
    brainBtn.click();
    await flush();
    assert.deepEqual(modeCalls, [], "must not call setSessionOrchestrationMode when 0 available agents are enabled");
    assert.equal(brainBtn.getAttribute("data-orchestration"), "standby");
    assert.ok(
      notices.some((msg) => msg.includes("启用至少一个")),
      `expected toast warning, got: ${notices.join(" | ")}`,
    );

    // Case 2: Backend rejects with no_enabled_agents -> rolls back to Standby & warns.
    notices.length = 0;
    topo.update(
      makeBaseState({
        settings: { ...emptyState().settings, disabledExecutors: [] },
        executors: [
          { name: "dsh", available: true, path: "/bin/dsh", version: "1.0", isDefault: true },
        ],
      }),
    );
    brainBtn.click();
    await flush();
    assert.deepEqual(modeCalls, [["conv-wave2", true]]);
    assert.equal(brainBtn.getAttribute("data-orchestration"), "standby");
    assert.ok(notices.some((msg) => msg.includes("启用至少一个")));

    topo.dispose();
  } finally {
    dom.restore();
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
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    let currentItems = [...items];
    const reported: string[][] = [];
    const topo = new MiniTopology(root as unknown as HTMLElement, {
      onReportPending: async (ids) => {
        reported.push([...ids]);
        currentItems = currentItems.filter((item) => !ids.includes(item.id));
        topo.update(
          makeBaseState({
            pendingCompletions: currentItems,
            pendingCompletionsCount: currentItems.length,
          }),
        );
      },
    });

    topo.update(
      makeBaseState({
        pendingCompletions: currentItems,
        pendingCompletionsCount: currentItems.length,
      }),
    );

    // Expand multi-item capsule.
    root.querySelector("[data-pending-toggle]")!.click();
    assert.ok(root.querySelector(".gi-star-pending-list"));

    // Report single item j1 -> 2 items remain -> list remains expanded!
    root.querySelector('[data-pending-act="report"][data-pending-id="j1"]')!.click();
    await flush();
    assert.deepEqual(reported, [["j1"]]);
    assert.ok(
      root.querySelector(".gi-star-pending-list"),
      "expanded multi-item list must remain open while >1 items remain",
    );

    topo.dispose();
  } finally {
    dom.restore();
  }
});

/* ------------------------------------------------------------------ *
 * 4. Scorecard Light Strip + Hover Legend
 * ------------------------------------------------------------------ */

test("Scorecard renders hover legend tooltip with net-new/cached swatches", () => {
  setLanguage("zh");
  const state = makeBaseState();
  state.scorecard.comparison.main.hasData = true;
  state.scorecard.comparison.main.totalTokens = 100_000;
  state.scorecard.comparison.main.cachedTokens = 60_000;
  state.scorecard.comparison.main.cacheHitRate = 60;
  state.scorecard.comparison.subagents.hasData = true;
  state.scorecard.comparison.subagents.totalTokens = 300_000;
  state.scorecard.comparison.subagents.cachedTokens = 210_000;
  state.scorecard.comparison.subagents.cacheHitRate = 70;

  const html = renderDualBarScorecard(state.scorecard.comparison);
  assert.match(html, /data-scorecard-legend/);
  assert.match(html, /gi-dual-legend-tip/);
  assert.match(html, /gi-dual-swatch is-net/);
  assert.match(html, /gi-dual-swatch is-cached/);
  assert.match(html, /70%/);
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

    const graph = new GitGraphView(root as unknown as HTMLElement, { adapter });
    graph.update(
      makeBaseState({
        nodes: [makeBrainNode(), runningNode, settledWithSession, settledNoSession, failedAlert],
      }),
    );

    // Every row head carries data-graph-row-head for real height measurement.
    assert.equal(root.querySelectorAll("[data-graph-row-head]").length, 5);

    // Running node: 2-step cancel, no native open buttons while running.
    const runRow = root.querySelector('[data-graph-row="run-1"]')!;
    assert.equal(runRow.querySelector("[data-graph-open-native]"), null);
    const cancelBtn1 = runRow.querySelector("[data-graph-cancel]")!;
    assert.match(cancelBtn1.textContent, /中止任务/);
    cancelBtn1.click();
    assert.equal(cancelled.length, 0);
    const cancelBtn2 = root
      .querySelector('[data-graph-row="run-1"]')!
      .querySelector("[data-graph-cancel]")!;
    assert.match(cancelBtn2.textContent, /确认中止/);
    cancelBtn2.click();
    await flush();
    assert.deepEqual(cancelled, ["run-1"]);

    // Settled node with sessionId: split Open in DSH + Copy command.
    const doneRow = root.querySelector('[data-graph-row="done-1"]')!;
    const openBtn = doneRow.querySelector("[data-graph-open-native]")!;
    assert.match(openBtn.textContent, /在 DSH 中打开/);
    openBtn.click();
    await flush();
    root
      .querySelector('[data-graph-row="done-1"]')!
      .querySelector("[data-graph-copy-command]")!
      .click();
    await flush();
    assert.deepEqual(nativeCalls, [
      ["done-1", "open"],
      ["done-1", "command"],
    ]);

    // Settled node without sessionId: no native open buttons.
    const noSessRow = root.querySelector('[data-graph-row="done-2"]')!;
    assert.equal(noSessRow.querySelector("[data-graph-open-native]"), null);
    assert.equal(noSessRow.querySelector("[data-graph-copy-command]"), null);

    // Unresolved failure alert: lightweight dismiss button + native open (since settled & has sessionId).
    const failRow = root.querySelector('[data-graph-row="fail-1"]')!;
    assert.ok(failRow.querySelector("[data-graph-open-native]"));
    failRow.querySelector("[data-graph-dismiss]")!.click();
    await flush();
    assert.deepEqual(dismissed, ["fail-1"]);

    graph.dispose();

    // Narrow <520px CSS keeps elapsed & diff visible (does not hide them).
    const css = read("ui/src/cockpit/cockpit.css");
    const narrowMatch = css.match(/@media \(max-width: 520px\) \{[\s\S]*?\n\}/);
    assert.ok(narrowMatch);
    assert.doesNotMatch(narrowMatch[0], /\.gi-graph-elapsed\s*\{[^}]*display:\s*none/);
    assert.doesNotMatch(narrowMatch[0], /\.gi-graph-diff\s*\{[^}]*display:\s*none/);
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
 * 6. Settings 4-Group CSS + Legacy CSS Pruning
 * ------------------------------------------------------------------ */

test("cockpit.css styles 4-group Settings cards, has one .gi-switch rule, and prunes dead legacy CSS", () => {
  const css = read("ui/src/cockpit/cockpit.css");
  assert.match(css, /\.gi-settings-group\s*\{/);
  assert.match(css, /\.gi-settings-group-head\b[\s\S]*?\.gi-settings-group-title\s*\{/);
  assert.match(css, /\.gi-settings-group-card\s*\{/);
  assert.match(css, /\.gi-settings-divider\s*\{/);
  assert.match(css, /\.gi-settings-subrow\s*\{/);
  assert.equal(
    (css.match(/^\.gi-switch\s*\{/gm) ?? []).length,
    1,
    "duplicate .gi-switch rule must be eliminated",
  );
  assert.doesNotMatch(css, /\.gi-l1\b/);
  assert.doesNotMatch(css, /\.gi-drawer\b/);
});

test("armed pause badge shows the live subagent count and standby tethers turn dashed", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const adapter = makeAdapter({
      setSessionOrchestrationMode: async () => undefined,
    });
    const topo = new MiniTopology(root as unknown as HTMLElement, { adapter });
    const canvas = root.querySelector("[data-star-canvas]")!;
    const base = makeBaseState();
    const running = (id: string): CockpitNode =>
      makeNode({ id, status: "running", tone: "run", orbState: "executing" });

    // Standby with live workers: orbs stay alive but the Brain hangs off them
    // with a low-contrast dashed tether.
    topo.update(
      makeBaseState({
        nodes: [makeBrainNode(), running("run-a"), running("run-b")],
      }),
    );
    assert.equal(canvas.dataset.brainOrchestration, "standby");
    const css = read("ui/src/cockpit/cockpit.css");
    assert.match(
      css,
      /\[data-brain-orchestration="standby"\] \.gi-star-tether\[data-edge-from="brain"\]\s*\{[\s\S]*?stroke-dasharray: 4 4;[\s\S]*?opacity: 0\.42;/,
    );

    // Active orchestration: arming pause reports both live subagents.
    topo.update(
      makeBaseState({
        session: { ...base.session, orchestrationEnabled: true },
        nodes: [makeBrainNode(), running("run-a"), running("run-b")],
      }),
    );
    assert.equal(canvas.dataset.brainOrchestration, "active");
    const brainBtn = root.querySelector('[data-star-node="brain"]')!;
    brainBtn.click();
    const contextBadge = root.querySelector("[data-context-badge]")!;
    assert.equal(contextBadge.textContent, "再点暂停 · 2 运行中");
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
 * 7. First-run Onboarding Card, 0-Agent Card & Legacy Geminiron Banner
 * ------------------------------------------------------------------ */

test("Star Map renders first-run onboarding card when needed and hides once dismissed or when jobs exist", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const dismissedKinds: string[] = [];
    let settingsOpened = 0;
    const adapter = makeAdapter({
      dismissOnboarding: async (kind) => {
        dismissedKinds.push(kind ?? "onboarding");
      },
    });
    const topo = new MiniTopology(root as unknown as HTMLElement, {
      adapter,
      onOpenSettings: () => {
        settingsOpened += 1;
      },
    });

    const executors = [
      { name: "dsh", available: true, path: "/usr/local/bin/dsh", version: "1.0.0", isDefault: true },
      { name: "codex", available: true, path: "/usr/local/bin/codex", version: "2.0.0", isDefault: false },
      { name: "claude", available: false, path: "", version: "", isDefault: false },
    ];

    // Needed + >=1 agent available + no tasks -> card renders with detected agent chips & actions.
    topo.update(
      makeBaseState({
        nodes: [makeBrainNode()],
        executors,
        onboarding: {
          needed: true,
          completedAt: null,
          legacyGeminironDetected: false,
        },
      }),
    );
    const card = root.querySelector("[data-onboarding-card]");
    assert.ok(card, "first-run onboarding card should render");
    assert.ok(card.querySelector('[data-onboarding-agent="dsh"][data-agent-default="true"]'));
    assert.ok(card.querySelector('[data-onboarding-agent="codex"]'));
    assert.equal(card.querySelector('[data-onboarding-agent="claude"]'), null);

    // Manage agents button fires onOpenSettings.
    card.querySelector('[data-onboarding-act="open-settings"]')!.click();
    assert.equal(settingsOpened, 1);

    // When a task exists, the onboarding card hides automatically.
    topo.update(
      makeBaseState({
        nodes: [makeBrainNode(), makeNode({ id: "job-1" })],
        executors,
        onboarding: {
          needed: true,
          completedAt: null,
          legacyGeminironDetected: false,
        },
      }),
    );
    assert.equal(root.querySelector("[data-onboarding-card]"), null);

    // Back to empty session -> shows again, then clicking "Got it" dismisses cleanly.
    topo.update(
      makeBaseState({
        nodes: [makeBrainNode()],
        executors,
        onboarding: {
          needed: true,
          completedAt: null,
          legacyGeminironDetected: false,
        },
      }),
    );
    const dismissBtn = root.querySelector('[data-onboarding-act="dismiss-onboarding"]');
    assert.ok(dismissBtn);
    dismissBtn.click();
    await flush();
    assert.deepEqual(dismissedKinds, ["onboarding"]);
    assert.equal(root.querySelector("[data-onboarding-card]"), null);

    topo.dispose();
  } finally {
    dom.restore();
  }
});

test("Star Map renders 0-agent card when all executors are unavailable and Recheck invokes probeExecutors", async () => {
  const dom = installRichDom();
  setLanguage("en");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    let probeCalls = 0;
    const adapter = makeAdapter({
      probeExecutors: async () => {
        probeCalls += 1;
        return [
          { name: "dsh", available: true, path: "/usr/local/bin/dsh", version: "1.0.0", isDefault: true },
        ];
      },
    });
    const topo = new MiniTopology(root as unknown as HTMLElement, { adapter });
    topo.update(
      makeBaseState({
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
          legacyGeminironDetected: false,
        },
      }),
    );

    const card = root.querySelector("[data-onboarding-no-agents]");
    assert.ok(card, "0-agent card should render");
    assert.equal(root.querySelector("[data-onboarding-card]"), null);
    for (const cli of ["dsh", "claude", "codex", "agy"]) {
      assert.ok(card.querySelector(`[data-onboarding-cli="${cli}"]`), `should list ${cli}`);
    }

    card.querySelector('[data-onboarding-act="recheck"]')!.click();
    await flush();
    assert.equal(probeCalls, 1);
    // After recheck finds dsh, the 0-agent card disappears and welcome card shows.
    assert.equal(root.querySelector("[data-onboarding-no-agents]"), null);
    assert.ok(root.querySelector("[data-onboarding-card]"));

    topo.dispose();
  } finally {
    dom.restore();
  }
});

test("Star Map renders dismissible legacy geminiron banner", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const dismissedKinds: string[] = [];
    const adapter = makeAdapter({
      dismissOnboarding: async (kind) => {
        dismissedKinds.push(kind ?? "onboarding");
      },
    });
    const topo = new MiniTopology(root as unknown as HTMLElement, { adapter });
    topo.update(
      makeBaseState({
        nodes: [makeBrainNode()],
        onboarding: {
          needed: false,
          completedAt: 1_700_000_000,
          legacyGeminironDetected: true,
        },
      }),
    );

    const banner = root.querySelector("[data-legacy-geminiron-banner]");
    assert.ok(banner, "legacy geminiron banner should render");
    banner.querySelector('[data-onboarding-act="dismiss-legacy"]')!.click();
    await flush();
    assert.deepEqual(dismissedKinds, ["legacy_geminiron"]);
    assert.equal(root.querySelector("[data-legacy-geminiron-banner]"), null);

    topo.dispose();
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
    const graph = new GitGraphView(root as unknown as HTMLElement);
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
    graph.update(
      makeBaseState({
        nodes: [makeBrainNode(), agyNode, claudeNode],
        edges: [
          { from: "brain", to: "agy-1", tone: "pass" },
          { from: "brain", to: "claude-1", tone: "pass" },
        ],
      }),
    );

    const agyRow = root.querySelector('[data-graph-row="agy-1"]')!;
    const agyEngine = agyRow.querySelector(".gi-graph-engine")!;
    assert.equal(agyEngine.dataset.provider, "google");
    assert.equal(agyEngine.getAttribute("title"), "AGY · gemini-4-neon-high");
    assert.match(agyEngine.textContent ?? "", /AGY.*gemini-4-neon-high/);
    assert.equal(agyRow.querySelector("[data-graph-model]")?.textContent, "gemini-4-neon-high");

    const claudeRow = root.querySelector('[data-graph-row="claude-1"]')!;
    const claudeEngine = claudeRow.querySelector(".gi-graph-engine")!;
    assert.equal(claudeEngine.getAttribute("title"), "Claude · deepseek-chat");
    assert.match(claudeEngine.textContent ?? "", /Claude.*deepseek-chat/);

    // Brain trunk row stays clean without a subagent model suffix.
    const brainRow = root.querySelector('[data-graph-row="brain"]')!;
    assert.equal(brainRow.querySelector("[data-graph-model]"), null);

    graph.dispose();
  } finally {
    dom.restore();
  }
});

test("SidePanel renders quiet footer update pill + inline panel for normal updates, critical top banner, and gated Marketplace migration card", async () => {
  const dom = installRichDom();
  setLanguage("zh");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const panel = new SidePanel(root as unknown as HTMLElement);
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
      jobs: [],
      visibleJobs: [],
      activeProject: { projectRoot: "/workspace/brawn", projectName: "brawn" },
      granularity: "balanced",
      hostCanMessage: true,
      hostMode: "sidecar",
      connectionStatus: "connected",
      busyActions: new Set(),
      armedAction: null,
      notice: "",
      noticeKind: "info",
      toolError: "",
      cockpitState: makeBaseState({ update }),
      cockpitAdapter: adapter,
    });

    // 1) Normal update: quiet pill in footer, no critical banner, no migration card.
    panel.update(
      viewWithUpdate({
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
    );

    const pill = root.querySelector("[data-update-pill]")!;
    assert.equal(pill.hidden, false);
    assert.equal(pill.textContent, "v0.2.1 ↑");
    assert.equal(root.querySelector("[data-update-critical-banner]"), null);
    assert.equal(root.querySelector("[data-marketplace-migration]"), null);

    // Clicking pill opens compact inline panel with upgrade/copy/skip actions.
    pill.click();
    const inlinePanel = root.querySelector("[data-update-panel]")!;
    assert.equal(inlinePanel.hidden, false);
    assert.ok(inlinePanel.querySelector("[data-update-upgrade]"));
    assert.ok(inlinePanel.querySelector("[data-update-copy]"));
    assert.ok(inlinePanel.querySelector("[data-update-dismiss]"));

    // Clicking Skip dismisses version and closes inline panel.
    inlinePanel.querySelector("[data-update-dismiss]")!.click();
    await flush();
    assert.deepEqual(dismissedVersions, ["0.2.1"]);
    assert.equal(inlinePanel.hidden, true);

    // 2) Critical update: prominent top warning strip (ignores prior normal dismissals) + upgrade action.
    panel.update(
      viewWithUpdate({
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
    );
    assert.equal(pill.hidden, true);
    const criticalBanner = root.querySelector("[data-update-critical-banner]")!;
    assert.ok(criticalBanner);
    criticalBanner.querySelector("[data-update-upgrade]")!.click();
    await flush();
    assert.equal(upgradeCalls, 1);
    assert.ok(root.querySelector("[data-update-reload]"));

    // 3) Marketplace migration card renders ONLY for github + marketplaceId, with 2-step safe switch.
    const migrationCard = root.querySelector("[data-marketplace-migration]")!;
    assert.ok(migrationCard);
    migrationCard.querySelector("[data-migration-start]")!.click();
    const confirmBtn = root.querySelector("[data-migration-confirm]")!;
    assert.ok(confirmBtn);
    confirmBtn.click();
    await flush();
    assert.equal(migrationCalls, 1);
    const deepLink = root.querySelector("[data-migration-deeplink]")!;
    assert.equal(
      deepLink.getAttribute("href"),
      "antigravity://plugin/brawn?marketplace=antigravity-plugins-partners",
    );
    assert.match(
      root.querySelector("[data-migration-cli]")?.textContent ?? "",
      /agy plugin install brawn@antigravity-plugins-partners/,
    );

    panel.dispose();
  } finally {
    dom.restore();
  }
});
