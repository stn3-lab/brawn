/**
 * Reusable cockpit controller.
 *
 * Embedded layout, top to bottom:
 *   1. equal-scale dual-bar scorecard (shared by both views)
 *   2. Star Map  (◎ 星图) with the Pending Action Capsule inside its stage
 *   3. inline collapsible Git Graph accordion (⎇ 谱系)
 *
 * Pending completions never live at the bottom of the page: the Star Map HUD
 * owns Report/Dismiss actions so they are always in view.
 *
 * Context telemetry lives on the Brain Orb (arc + badge + hover popover), so
 * there is no standalone Context card in the side panel. Settings open as a
 * full-panel slide-over, and every visible string routes through `t()`.
 */

import { availableExecutorLabel } from "../executorRegistry";
import { escapeHtml } from "../format";
import { t, setLanguage, getLanguage, onLanguageChange, type ResolvedLanguage } from "../i18n";
import { mountOrbs } from "../orbs";
import {
  type CockpitAdapter,
  type CockpitGranularity,
  type CockpitRecentSession,
  type CockpitSession,
  type CockpitState,
} from "./cockpitContract";
import { DualBarScorecard } from "../components/DualBarScorecard";
import { h, mountComponent } from "../components/vnodeHtml";
import { emptyScorecard, renderDualBarScorecard } from "./scorecard";
import { MiniTopology, pendingCapsuleMarkup } from "./miniTopo";
import { GitGraphView } from "./gitGraphView";
import { SettingsView } from "./settingsView";
import { storeLanguage, type UiLanguage } from "../i18n";

export type CockpitMode = "drawer" | "embedded";
/** Compatibility alias: `"graph"` selects the inline accordion. */
export type CockpitPageView = "star" | "graph";

/** Compatibility constant for the context drawer tests. */
export const CONTEXT_DRAWER_DEFAULT_OPEN = false;

export interface CockpitControllerOptions {
  mode: CockpitMode;
  adapter: CockpitAdapter;
  startOpen?: boolean;
  showFullPanel?: boolean;
  fullPanelLabel?: string;
  pollMs?: number;
  manualPolling?: boolean;
  notify?: (message: string) => void;
  /** Accepted for API compatibility; embedded mode does not mount a Context card. */
  mountTelemetry?: (host: HTMLElement) => void;
  projectRoot?: string | null;
  /** Bubble a locally-applied settings toggle to the surrounding shell. */
  onSettingsChanged?: (patch: Record<string, unknown>) => void;
  /** Let the shell keep the cockpit slot mounted while Settings overlays it. */
  onSettingsVisibilityChange?: (open: boolean) => void;
  /** Open Settings from inner widgets (such as the Star Map onboarding card). */
  onOpenSettings?: () => void;
  /** Focus a recent session (or null to return to the unbound picker). */
  onSelectConversation?: (
    conversationId: string | null,
    projectRoot?: string | null,
  ) => void;
}

const GRANULARITY_LABEL_KEYS: Record<CockpitGranularity, string> = {
  coarse: "settings.granularity.coarse",
  balanced: "settings.granularity.balanced",
  fine: "settings.granularity.fine",
};

export function contextTone(usedPct: number): "" | "warn" | "bad" {
  if (usedPct > 80) return "bad";
  if (usedPct >= 60) return "warn";
  return "";
}

export function formatLeft(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total <= 0) return "⏱ 0m";
  return `⏱ ${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
}

export interface SessionSwitcherState {
  title: string;
  activeConversationId: string;
  recentSessions: readonly CockpitRecentSession[];
  /** Project currently painted in the cockpit; tags only other projects. */
  currentProjectRoot?: string | null;
  /** A manual open waiting for an owner: show the calm bind-waiting title. */
  unbound?: boolean;
}

function normalizedProjectRoot(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

function recentProjectTag(
  session: CockpitRecentSession,
  currentProjectRoot: string | null | undefined,
): string {
  const current = normalizedProjectRoot(currentProjectRoot);
  const root = normalizedProjectRoot(session.projectRoot);
  if (!root || !current || root === current) return "";
  const name = session.projectName.trim();
  if (name) return name;
  const parts = root.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}


/**
 * Calm "waiting to bind" card for a manually opened (`+` menu) side panel.
 *
 * Until the host reports a live owning conversation, the panel must never paint
 * another session's scorecard / Star Map / Git Graph. The recent-session list
 * gives the user a deliberate one-click way out (and so does the header
 * switcher's "Waiting to bind" reset).
 */
export function unboundMarkup(
  session: Pick<CockpitSession, "recentSessions">,
  currentProjectRoot?: string | null,
): string {
  const rows = session.recentSessions
    .map((entry) => {
      const tag = recentProjectTag(entry, currentProjectRoot);
      return `<button class="gi-unbound-session" type="button" data-unbound-session="${escapeHtml(entry.conversationId)}" data-unbound-project="${escapeHtml(entry.projectRoot)}">
        <span class="gi-unbound-session-title" title="${escapeHtml(entry.title)}">${escapeHtml(entry.title)}</span>
        ${tag ? `<span class="gi-unbound-session-project" title="${escapeHtml(entry.projectRoot)}">${escapeHtml(tag)}</span>` : ""}
        ${entry.jobCount > 0 ? `<span class="gi-unbound-session-count mono">${escapeHtml(t("session.jobCount", { n: entry.jobCount }))}</span>` : ""}
      </button>`;
    })
    .join("");
  return `<section class="gi-unbound" data-unbound-card role="status" aria-live="polite">
    <div class="gi-unbound-pulse" aria-hidden="true"><span></span></div>
    <h2 class="gi-unbound-title">${escapeHtml(t("unbound.title"))}</h2>
    <p class="gi-unbound-body">${escapeHtml(t("unbound.body"))}</p>
    <p class="gi-unbound-listening mono">${escapeHtml(t("unbound.listening"))}</p>
    ${rows ? `<div class="gi-unbound-pick">${escapeHtml(t("unbound.pick"))}</div><div class="gi-unbound-list">${rows}</div>` : ""}
  </section>`;
}

/**
 * Compact header session switcher: a clickable title plus a small popover with
 * the unbound reset and the recent-session list. It deliberately adds no
 * toolbar row.
 */
export class SessionSwitcher {
  private readonly root: HTMLElement;
  private readonly button: HTMLButtonElement;
  private readonly label: HTMLElement;
  private readonly popover: HTMLElement;
  private activeConversationId = "";
  private unbound = false;
  private sessions: readonly CockpitRecentSession[] = [];
  private currentProjectRoot: string | null = null;
  private onlyCurrentProject = false;
  private open = false;
  private popoverSignature = "";
  private readonly onSelect: (
    conversationId: string | null,
    projectRoot?: string | null,
  ) => void;

  private readonly onDocumentClick = (event: Event): void => {
    if (!this.open) return;
    if (event.target instanceof Node && this.root.contains(event.target)) return;
    this.setOpen(false);
  };

  private readonly onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && this.open) {
      event.preventDefault();
      this.setOpen(false);
      this.button.focus();
    }
  };

  constructor(
    root: HTMLElement,
    onSelect: (conversationId: string | null, projectRoot?: string | null) => void,
  ) {
    this.root = root;
    this.onSelect = onSelect;
    root.classList.add("gi-session-switcher");
    root.innerHTML = `
      <button class="side-session-title" type="button" data-session-toggle
        aria-haspopup="menu" aria-expanded="false">
        <span class="side-session-label"></span>
        <span class="side-session-caret" aria-hidden="true">▾</span>
      </button>
      <div class="gi-session-popover" data-session-popover role="menu" hidden></div>`;
    this.button = root.querySelector<HTMLButtonElement>("[data-session-toggle]")!;
    this.label = root.querySelector<HTMLElement>(".side-session-label")!;
    this.popover = root.querySelector<HTMLElement>("[data-session-popover]")!;
    this.button.addEventListener("click", (event) => {
      event.preventDefault();
      this.setOpen(!this.open);
    });
    root.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.closest("[data-session-project-filter]")) {
        event.preventDefault();
        event.stopPropagation();
        this.onlyCurrentProject = !this.onlyCurrentProject;
        this.popoverSignature = "";
        this.renderPopover();
        return;
      }
      if (target.closest("[data-session-auto]")) {
        event.preventDefault();
        this.setOpen(false);
        this.onSelect(null);
        return;
      }
      const option = target.closest<HTMLElement>("[data-session-id]");
      if (option?.dataset.sessionId) {
        event.preventDefault();
        this.setOpen(false);
        this.onSelect(option.dataset.sessionId, option.dataset.sessionProject ?? null);
      }
    });
    document.addEventListener("click", this.onDocumentClick);
    root.addEventListener("keydown", this.onKey);
  }

  dispose(): void {
    document.removeEventListener("click", this.onDocumentClick);
    this.root.removeEventListener("keydown", this.onKey);
  }

  update(state: SessionSwitcherState): void {
    this.activeConversationId = state.activeConversationId.trim();
    this.sessions = state.recentSessions;
    this.currentProjectRoot = state.currentProjectRoot ?? null;
    this.unbound = state.unbound === true;
    const title =
      state.unbound === true
        ? t("unbound.title")
        : state.title.trim() || t("app.session");
    if (this.label.textContent !== title) this.label.textContent = title;
    if (this.button.title !== title) this.button.title = `${title} · ${t("session.switch")}`;
    this.renderPopover();
  }

  private setOpen(open: boolean): void {
    this.open = open;
    this.button.setAttribute("aria-expanded", String(open));
    this.popover.hidden = !open;
    if (open) {
      this.renderPopover();
      const first = this.popover.querySelector<HTMLElement>("[data-session-auto], [data-session-id]");
      first?.focus({ preventScroll: true });
    }
  }

  private renderPopover(): void {
    const auto = this.activeConversationId === "" && !this.unbound;
    const currentRoot = normalizedProjectRoot(this.currentProjectRoot);
    const distinctProjects = new Set(
      this.sessions
        .map((session) => normalizedProjectRoot(session.projectRoot))
        .filter(Boolean),
    );
    const hasMultipleProjects = distinctProjects.size > 1 && Boolean(currentRoot);
    if (!hasMultipleProjects && this.onlyCurrentProject) {
      this.onlyCurrentProject = false;
    }
    const visibleSessions =
      hasMultipleProjects && this.onlyCurrentProject
        ? this.sessions.filter((session) => {
            const active =
              session.active || this.activeConversationId === session.conversationId;
            return (
              active || normalizedProjectRoot(session.projectRoot) === currentRoot
            );
          })
        : this.sessions;
    const rows = visibleSessions
      .map((session) => {
        const active = session.active || this.activeConversationId === session.conversationId;
        const tag = recentProjectTag(session, this.currentProjectRoot);
        const alertCount = session.attentionCount ?? 0;
        const runningCount = session.runningCount ?? 0;
        const statusDot =
          alertCount > 0
            ? `<span class="gi-session-dot is-alert" data-session-status="alert" title="${escapeHtml(t("session.status.alert"))}" aria-label="${escapeHtml(t("session.status.alert"))}"></span>`
            : runningCount > 0
              ? `<span class="gi-session-dot is-running" data-session-status="running" title="${escapeHtml(t("session.status.running"))}" aria-label="${escapeHtml(t("session.status.running"))}"></span>`
              : "";
        return `<button class="gi-session-option${active ? " is-active" : ""}" type="button"
          role="menuitemradio" aria-checked="${active}" data-session-id="${escapeHtml(session.conversationId)}"
          data-session-project="${escapeHtml(session.projectRoot)}">
          ${statusDot}
          <span class="gi-session-option-title" title="${escapeHtml(session.title)}">${escapeHtml(session.title)}</span>
          ${tag ? `<span class="gi-session-project" title="${escapeHtml(session.projectRoot)}">${escapeHtml(tag)}</span>` : ""}
          ${session.jobCount > 0 ? `<span class="gi-session-badge mono" title="${escapeHtml(t("session.jobCount", { n: session.jobCount }))}">${session.jobCount}</span>` : ""}
          <span class="gi-session-check" aria-hidden="true">${active ? "✓" : ""}</span>
        </button>`;
      })
      .join("");
    const filterButton = hasMultipleProjects
      ? `<button class="gi-session-filter${this.onlyCurrentProject ? " is-active" : ""}" type="button" data-session-project-filter aria-pressed="${this.onlyCurrentProject}">${escapeHtml(this.onlyCurrentProject ? t("session.filterCurrentProject") : t("session.filterAllProjects"))}</button>`
      : "";
    const html = `
      <button class="gi-session-option${auto ? " is-active" : ""}" type="button"
        role="menuitemradio" aria-checked="${auto}" data-session-auto>
        <span class="gi-session-option-title">${escapeHtml(t("session.auto"))}</span>
        <span class="gi-session-check" aria-hidden="true">${auto ? "✓" : ""}</span>
      </button>
      <div class="gi-session-divider" role="separator"></div>
      <div class="gi-session-heading-row"><span class="gi-session-heading">${escapeHtml(t("session.recent"))}</span>${filterButton}</div>
      ${rows || `<div class="gi-session-empty">${escapeHtml(t("session.none"))}</div>`}`;
    // Re-rendering an open popover on every 2.5s poll would steal focus.
    if (html === this.popoverSignature) return;
    this.popoverSignature = html;
    this.popover.innerHTML = html;
  }
}

function emptyContext(): CockpitState["context"] {
  return {
    conversationId: "",
    hasData: false,
    tokens: 0,
    windowLimit: 512_000,
    usedPct: 0,
    warnLine: 150_000,
    reservePct: 5,
    cacheHit: null,
    cacheDrop: false,
    latestColdStart: false,
    ttlRisk: false,
    ttlLeftSec: 0,
    idleSec: null,
    segments: [],
    turns: [],
    turnSource: "none",
    compactAt: null,
    compactionCount: 0,
    settings: {},
    totalUsedTokens: 0,
    buckets: [],
    turnSummary: {},
    ttlWarningEnabled: true,
    ttlWindowSec: 300,
    ttlRemainingSec: 0,
    warnPct: 60,
    criticalPct: 80,
    activeProjectRoot: "",
    sessionUsage: {
      totalTokens: 0,
      cachedTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheHitRate: null,
      calls: 0,
      hasData: false,
    },
    mainSessionUsage: {
      totalTokens: 0,
      cachedTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheHitRate: null,
      calls: 0,
      hasData: false,
    },
  };
}

function emptyLedger() {
  return {
    brainTokens: null,
    brainTurns: null,
    localTokens: 0,
    localTurns: 0,
    localCost: null,
    offloadPct: null,
    savedTokens: null,
    savedNote: "",
  };
}

function idleReadiness(state: CockpitState): string {
  const available = availableExecutorLabel(state.capabilities);
  return available ? `${t("live.idle")} · ${available}` : t("live.idle");
}

function emptyState(): CockpitState {
  return {
    lifecycle: "idle",
    pulseText: t("live.idle"),
    pulseTip: "",
    granularity: "balanced",
    projectName: "",
    progress: "",
    capabilities: { dsh: true, claude: true, codex: true, agy: false, agentapi: true },
    nodes: [],
    edges: [],
    hotspot: null,
    context: emptyContext(),
    ledger: emptyLedger(),
    usage: { fiveHour: { tokens: 0, cost: null }, sinceReset: { tokens: 0, cost: null } },
    degraded: true,
    session: {
      conversationId: "",
      title: "",
      scoped: false,
      source: "none",
      pinned: false,
      unbound: false,
      openedAt: null,
      recentSessions: [],
    },
    pendingCompletions: [],
    pendingCompletionsCount: 0,
    scorecard: emptyScorecard(),
    brain: {
      state: "idle",
      brain_active: false,
      brainActive: false,
      subagent_active: false,
      subagentActive: false,
      active_subagents: 0,
      activeSubagents: 0,
      source: "idle",
      reason: null,
      cache_ttl_alert: false,
      health_summary: {
        context_used_pct: 0,
        context_warn_pct: 60,
        context_critical_pct: 80,
        cache_ttl_alert: false,
        cache_ttl_warning_enabled: true,
        active_subagents: 0,
        attention_open_count: 0,
        pending_completions_count: 0,
      },
    },
    settings: {
      delegationGranularity: "balanced",
      defaultExecutor: "dsh",
      disabledExecutors: [],
      strictDelegate: true,
      pollGuardEnabled: true,
      contextWarnPct: 60,
      contextCriticalPct: 80,
      ttlWarningEnabled: true,
      ttlWarningMinutes: 5,
      language: "auto",
      theme: "auto",
      developerToolsEnabled: false,
      sidebarTitleStatus: true,
      sidebarTitleStyle: "emoji",
      dshReasoningEffort: "inherit",
      dshExplorerReasoningEffort: "inherit",
      autoOpenPanel: true,
      updateCheckEnabled: true,
      envOverrides: {},
    },
    executors: [],
    attentionOpenCount: 0,
    projectRoot: "",
    buildInfo: null,
    doctor: null,
    onboarding: {
      needed: false,
      completedAt: null,
      legacyGeminironDetected: false,
    },
    update: null,
  };
}

/**
 * Compatibility wrapper for pure pending markup. It renders the same Star Map
 * capsule used by `MiniTopology`, so embedders and tests receive escaped,
 * actionable markup.
 */
export function pendingMarkup(
  state: Pick<CockpitState, "pendingCompletions"> | CockpitState["pendingCompletions"],
): string {
  const items = Array.isArray(state) ? state : state.pendingCompletions;
  return pendingCapsuleMarkup(items);
}

export class CockpitController {
  private readonly root: HTMLElement;
  private readonly options: CockpitControllerOptions;
  private readonly adapter: CockpitAdapter;
  private readonly mode: CockpitMode;

  private state: CockpitState | null = null;
  private language: ResolvedLanguage = "zh";
  private languageSetting: UiLanguage | "" = "";
  private pollTimer: number | undefined;
  private slowTimer: number | undefined;
  private polling = false;
  private destroyed = false;
  private readonly onVisibility = (): void => this.schedule();
  private readonly onResize = (): void => this.syncNarrow();
  private readonly onRootKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && this.settings?.isOpen) {
      event.preventDefault();
      this.closeSettings();
    }
  };
  private readonly onSettingsHostClick = (event: Event): void => {
    if (event.target instanceof HTMLElement && event.target.closest("[data-settings-back]")) {
      this.settings?.hide();
    }
  };
  private readonly onGraphToggleClick = (event: Event): void => {
    event.preventDefault();
    this.setGraphOpen(!this.graphOpen);
  };
  private readonly onUnboundClick = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const option = target.closest<HTMLElement>("[data-unbound-session]");
    const conversationId = option?.dataset.unboundSession;
    if (!conversationId) return;
    event.preventDefault();
    this.options.onSelectConversation?.(
      conversationId,
      option?.dataset.unboundProject || null,
    );
  };
  private resizeObserver: ResizeObserver | null = null;
  private readonly unsubscribeLanguage: () => void;

  private scorecardEl!: HTMLElement;
  private unboundEl!: HTMLElement;
  private starHost!: HTMLElement;
  private graphHost!: HTMLElement;
  private graphSection!: HTMLElement;
  private graphToggle!: HTMLButtonElement;
  private graphMeta!: HTMLElement;
  private graphTitle!: HTMLElement;
  private settingsHost!: HTMLElement;
  private toast!: HTMLElement;
  private star: MiniTopology | null = null;
  private graph: GitGraphView | null = null;
  private settings: SettingsView | null = null;
  private toastTimer: number | undefined;
  private unboundSignature = "";
  private scorecardSignature = "";
  private unmountScorecard: (() => void) | null = null;
  private graphOpen = true;
  private displayedConversationId = "";

  constructor(root: HTMLElement, options: CockpitControllerOptions) {
    this.root = root;
    this.options = options;
    this.adapter = options.adapter;
    this.mode = options.mode;
    if (options.projectRoot) this.root.dataset.projectRoot = options.projectRoot;
    this.build();
    this.bind();
    this.unsubscribeLanguage = onLanguageChange(() => {
      // Repaint data views immediately. SettingsView subscribes separately so
      // an in-flight language choice is never reverted by stale polled state.
      if (this.state) this.renderContent(this.state);
    });
    this.update(emptyState());
    if (!this.options.manualPolling) {
      void this.refresh();
      this.schedule();
    }
  }

  /* ---------------------------- markup ---------------------------- */

  private build(): void {
    const root = this.root;
    root.classList.add("gi-cockpit", `is-${this.mode}`);
    root.innerHTML = `
      <div class="${this.mode === "embedded" ? "gi-embedded-shell" : "gi-dock"}">
        <div class="gi-page" data-drawer-body>
          <div class="gi-unbound-host" data-page-unbound hidden></div>
          <div class="gi-scorecard-slot" data-page-scorecard></div>
          <div class="gi-page-topo" data-page-topo></div>
          <section class="gi-inline-graph" data-inline-graph>
            <button class="gi-inline-graph-head" type="button" data-graph-accordion-toggle aria-expanded="true">
              <span class="gi-inline-graph-title" data-graph-accordion-title>⎇ ${t("graph.title")}</span>
              <span class="gi-inline-graph-meta mono" data-graph-accordion-meta></span>
              <span class="gi-inline-graph-chevron" data-graph-accordion-chevron aria-hidden="true">▾</span>
            </button>
            <div class="gi-page-graph" data-page-graph hidden></div>
          </section>
        </div>
      </div>
      <div class="gi-settings-host" data-settings-host hidden></div>
      <div class="gi-toast" data-toast role="status" aria-live="polite" hidden></div>`;
    const q = <T extends Element>(selector: string): T => root.querySelector<T>(selector)!;
    this.scorecardEl = q<HTMLElement>("[data-page-scorecard]");
    this.unboundEl = q<HTMLElement>("[data-page-unbound]");
    this.starHost = q<HTMLElement>("[data-page-topo]");
    this.graphHost = q<HTMLElement>("[data-page-graph]");
    this.graphSection = q<HTMLElement>("[data-inline-graph]");
    this.graphToggle = q<HTMLButtonElement>("[data-graph-accordion-toggle]");
    this.graphMeta = q<HTMLElement>("[data-graph-accordion-meta]");
    this.graphTitle = q<HTMLElement>("[data-graph-accordion-title]");
    this.settingsHost = q<HTMLElement>("[data-settings-host]");
    this.toast = q<HTMLElement>("[data-toast]");

    this.star = new MiniTopology(this.starHost, {
      adapter: this.adapter,
      compact: this.mode === "embedded",
      showFooter: false,
      autoFocusHotspot: false,
      onNotify: (message) => this.showToast(message),
      onOpenFull: (nodeId) => this.openGraph(nodeId),
      onReportPending: (ids) => this.applyPendingAction("report", ids),
      onDismissPending: (ids) => this.applyPendingAction("dismiss", ids),
      onHoldPending: (ids) => this.applyPendingAction("hold", ids),
      onOpenSettings: () =>
        this.options.onOpenSettings
          ? this.options.onOpenSettings()
          : this.toggleSettings(true),
    });
    this.graph = new GitGraphView(this.graphHost, {
      adapter: this.adapter,
      onNotify: (message) => this.showToast(message),
    });
    this.settings = new SettingsView(this.settingsHost, {
      updateSettings: this.adapter.updateSettings
        ? (patch) => this.adapter.updateSettings!(patch)
        : undefined,
      resetSettings: this.adapter.resetSettings
        ? () => this.adapter.resetSettings!()
        : undefined,
      probeExecutors: this.adapter.probeExecutors
        ? async () => {
            const executors = await this.adapter.probeExecutors!();
            if (this.state) this.state = { ...this.state, executors };
            return executors;
          }
        : undefined,
      cleanupStorage: this.adapter.cleanupStorage
        ? () => this.adapter.cleanupStorage!()
        : undefined,
      checkUpdate: this.adapter.checkUpdate
        ? (force) => this.adapter.checkUpdate!(force)
        : undefined,
      selfUpgrade: this.adapter.selfUpgrade
        ? () => this.adapter.selfUpgrade!()
        : undefined,
      notify: (message) => this.showToast(message),
      onBack: () => this.closeSettings(),
      onSettingChange: (patch) => this.handleSettingsChange(patch),
    });
    this.settingsHost.addEventListener("click", this.onSettingsHostClick);
    this.unboundEl.addEventListener("click", this.onUnboundClick);
    mountOrbs(root);
    this.syncNarrow();
  }

  private bind(): void {
    this.root.addEventListener("keydown", this.onRootKeyDown);
    this.graphToggle.addEventListener("click", this.onGraphToggleClick);
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("resize", this.onResize);
    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver(() => this.syncNarrow());
      this.resizeObserver.observe(this.root);
    }
    this.syncNarrow();
  }

  private handleSettingsChange(patch: Record<string, unknown>): void {
    if (!this.state) return;
    if ("developer_tools_enabled" in patch) {
      const enabled = patch.developer_tools_enabled === true;
      this.state = {
        ...this.state,
        settings: { ...this.state.settings, developerToolsEnabled: enabled },
      };
    }
    if ("sidebar_title_status" in patch) {
      const enabled = patch.sidebar_title_status === true;
      this.state = {
        ...this.state,
        settings: { ...this.state.settings, sidebarTitleStatus: enabled },
      };
    }
    if ("sidebar_title_style" in patch) {
      const style =
        patch.sidebar_title_style === "symbols" ? "symbols" : "emoji";
      this.state = {
        ...this.state,
        settings: { ...this.state.settings, sidebarTitleStyle: style },
      };
    }
    if ("auto_open_panel" in patch) {
      const enabled = patch.auto_open_panel === true;
      this.state = {
        ...this.state,
        settings: { ...this.state.settings, autoOpenPanel: enabled },
      };
    }
    if ("update_check_enabled" in patch) {
      const enabled = patch.update_check_enabled === true;
      this.state = {
        ...this.state,
        settings: { ...this.state.settings, updateCheckEnabled: enabled },
      };
    }
    if ("disabled_executors" in patch && Array.isArray(patch.disabled_executors)) {
      const disabled = patch.disabled_executors.filter(
        (name): name is "dsh" | "claude" | "codex" | "agy" =>
          name === "dsh" || name === "claude" || name === "codex" || name === "agy",
      );
      this.state = {
        ...this.state,
        settings: { ...this.state.settings, disabledExecutors: disabled },
      };
    }
    this.options.onSettingsChanged?.(patch);
  }

  private syncNarrow(): void {
    const width = this.root.getBoundingClientRect().width || window.innerWidth;
    this.root.classList.toggle("is-narrow", width < 560);
  }

  /* --------------------------- polling ---------------------------- */

  private schedule(): void {
    if (this.destroyed || this.options.manualPolling) return;
    if (this.pollTimer !== undefined) window.clearTimeout(this.pollTimer);
    if (this.slowTimer !== undefined) window.clearTimeout(this.slowTimer);
    this.pollTimer = undefined;
    this.slowTimer = undefined;
    if (document.hidden) {
      this.slowTimer = window.setTimeout(() => void this.refresh(), Math.max(this.options.pollMs ?? 45_000, 30_000));
      return;
    }
    this.pollTimer = window.setTimeout(() => void this.refresh(), this.options.pollMs ?? 45_000);
  }

  private async refresh(): Promise<void> {
    if (this.destroyed || this.polling) return;
    this.polling = true;
    try {
      const next = await this.adapter.fetchState();
      this.update(next ?? emptyState());
    } catch {
      this.markDegraded();
    } finally {
      this.polling = false;
      this.schedule();
    }
  }

  private markDegraded(): void {
    this.root.classList.add("is-degraded");
    this.showToast(t("common.loading"));
  }

  /* ---------------------------- render ---------------------------- */

  update(state: CockpitState): void {
    if (this.destroyed) return;
    const nextConversationId = state.session.conversationId || state.context.conversationId;
    const sessionChanged =
      this.displayedConversationId !== "" &&
      nextConversationId !== "" &&
      nextConversationId !== this.displayedConversationId;
    if (sessionChanged) {
      // Nothing selected/expanded in the previous conversation may linger, but
      // the Execution Graph itself remains expanded by default across sessions.
      this.graphOpen = true;
      this.star?.resetTransient();
      this.graph?.resetTransient();
    }
    if (nextConversationId) this.displayedConversationId = nextConversationId;
    // A stale poll snapshot must not flip language/controls while a settings
    // mutation is in flight (or during its brief post-save hold).
    const guarded = this.settings?.guardState(state) ?? state;
    this.state = guarded;
    this.language = setLanguage(guarded.settings.language);
    if (guarded.settings.language !== this.languageSetting) {
      // Keep the local first-paint mirror aligned with the authoritative
      // backend setting; the cockpit cache never stores live settings.
      this.languageSetting = guarded.settings.language;
      storeLanguage(guarded.settings.language);
    }
    this.renderContent(guarded);
    // Pass the authoritative poll snapshot so the guard can prune echoed
    // values; the guarded copy above is only for this paint.
    this.settings?.update(state);
  }

  private renderContent(state: CockpitState): void {
    const unbound = state.session.unbound === true;
    this.root.classList.toggle("is-unbound", unbound);
    this.renderUnbound(state, unbound);
    if (unbound) {
      // Zero cross-session leak: no scorecard, Star Map, Git Graph or pending
      // capsule from any other conversation while the panel has no owner.
      this.graphSection.hidden = true;
      this.starHost.hidden = true;
      this.root.dataset.uiLanguage = getLanguage();
      return;
    }
    this.graphSection.hidden = false;
    this.starHost.hidden = false;
    this.renderScorecard(state);
    this.star?.update(state);
    this.graph?.update(state);
    this.graphTitle.textContent = `⎇ ${t("graph.title")}`;
    this.graphMeta.textContent = t("graph.taskCount", {
      n: state.nodes.filter((node) => node.id !== "brain").length,
    });
    this.applyView();
    this.root.dataset.uiLanguage = getLanguage();
  }

  private renderUnbound(state: CockpitState, unbound: boolean): void {
    if (!unbound) {
      if (this.unboundSignature !== "") {
        this.unboundSignature = "";
        this.unboundEl.innerHTML = "";
        this.unboundEl.hidden = true;
      }
      return;
    }
    const html = unboundMarkup(state.session, this.options.projectRoot ?? null);
    if (html !== this.unboundSignature) {
      this.unboundSignature = html;
      this.unboundEl.innerHTML = html;
    }
    this.unboundEl.hidden = false;
  }

  private renderScorecard(state: CockpitState): void {
    if (
      typeof this.scorecardEl.appendChild === "function" &&
      typeof document !== "undefined" &&
      typeof document.createTextNode === "function"
    ) {
      this.unmountScorecard = mountComponent(
        h(DualBarScorecard, { comparison: state.scorecard.comparison }),
        this.scorecardEl,
      );
      return;
    }
    const html = renderDualBarScorecard(state.scorecard.comparison);
    if (html !== this.scorecardSignature) {
      this.scorecardSignature = html;
      this.scorecardEl.innerHTML = html;
    }
  }

  private applyView(): void {
    this.graphHost.hidden = !this.graphOpen;
    this.graphSection.classList.toggle("is-open", this.graphOpen);
    this.graphToggle.setAttribute("aria-expanded", String(this.graphOpen));
    this.root.dataset.view = this.graphOpen ? "graph" : "star";
  }

  /** Open/close the inline graph without swapping the Star Map away. */
  setGraphOpen(open: boolean): void {
    if (this.graphOpen === open) {
      this.applyView();
      return;
    }
    this.graphOpen = open;
    this.applyView();
    if (open && this.state) {
      this.graph?.update(this.state);
    }
  }

  /**
   * Clear conversation-scoped transient UI: Star Map hover/popover, transient
   * selection, expanded Git Graph rows and file/attempt accordions. Used when
   * the session switcher moves to a different conversation.
   */
  resetTransient(): void {
    // A conversation transition returns the panel to its expanded default.
    this.graphOpen = true;
    this.star?.resetTransient();
    this.graph?.resetTransient();
    this.applyView();
  }

  /** A node click opens the inline graph and reveals that exact task row. */
  openGraph(nodeId?: string): void {
    if (!nodeId) {
      this.setGraphOpen(!this.graphOpen);
      return;
    }
    this.setGraphOpen(true);
    if (this.state) this.graph?.update(this.state);
    this.graph?.revealTask(nodeId);
  }

  setView(view: CockpitPageView): void {
    if (view !== "star" && view !== "graph") return;
    this.setGraphOpen(view === "graph");
  }

  getView(): CockpitPageView {
    return this.graphOpen ? "graph" : "star";
  }

  getLanguage(): ResolvedLanguage {
    return this.language;
  }

  private async applyPendingAction(
    action: "report" | "dismiss" | "hold",
    ids: readonly string[],
  ): Promise<void> {
    if (ids.length === 0) return;
    const method =
      action === "report"
        ? this.adapter.reportPending
        : action === "hold"
          ? this.adapter.holdPending
          : this.adapter.dismissPending;
    if (!method) throw new Error("pending action unavailable");
    await method.call(this.adapter, ids);
    // Re-read immediately so the Star Map capsule/halo disappear in the same
    // interaction, even if a poll is already in flight.
    const next = await this.adapter.fetchState();
    if (next) this.update(next);
    else await this.refresh();
  }

  toggleSettings(force?: boolean): void {
    if (!this.settings) return;
    const open = force ?? !this.settings.isOpen;
    if (open) this.settings.show(this.state);
    else this.settings.hide();
    this.root.classList.toggle("is-settings-open", open);
    this.options.onSettingsVisibilityChange?.(open);
  }

  isSettingsOpen(): boolean {
    return this.settings?.isOpen ?? false;
  }

  closeSettings(): void {
    this.settings?.hide();
    this.root.classList.remove("is-settings-open");
    this.options.onSettingsVisibilityChange?.(false);
  }

  setProjectRoot(projectRoot: string | null | undefined): void {
    if (this.destroyed) return;
    if (projectRoot) this.root.dataset.projectRoot = projectRoot;
    else delete this.root.dataset.projectRoot;
  }

  showToast(message: string): void {
    if (!message) return;
    if (this.options.notify) {
      this.options.notify(message);
      return;
    }
    this.toast.textContent = message;
    this.toast.hidden = false;
    if (this.toastTimer !== undefined) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toast.hidden = true;
    }, 2400);
  }

  dispose(): void {
    this.destroyed = true;
    if (this.pollTimer !== undefined) window.clearTimeout(this.pollTimer);
    if (this.slowTimer !== undefined) window.clearTimeout(this.slowTimer);
    if (this.toastTimer !== undefined) window.clearTimeout(this.toastTimer);
    this.root.removeEventListener("keydown", this.onRootKeyDown);
    this.graphToggle.removeEventListener("click", this.onGraphToggleClick);
    this.settingsHost.removeEventListener("click", this.onSettingsHostClick);
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("resize", this.onResize);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.unmountScorecard?.();
    this.unmountScorecard = null;
    this.star?.dispose();
    this.graph?.dispose();
    this.settings?.dispose();
    this.unsubscribeLanguage();
  }
}

export { emptyState, GRANULARITY_LABEL_KEYS, idleReadiness };
