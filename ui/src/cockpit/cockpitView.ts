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
import { t, setLanguage, getLanguage, onLanguageChange, type ResolvedLanguage } from "../i18n";
import { mountOrbs } from "../orbs";
import {
  CockpitShell,
  normalizedProjectRoot,
  SessionSwitcherMenu,
} from "../components/CockpitChrome";
import { h, mountComponent } from "../components/vnodeHtml";
import {
  type CockpitAdapter,
  type CockpitGranularity,
  type CockpitRecentSession,
  type CockpitState,
} from "./cockpitContract";
import {
  emptyScorecard,
  mountDualBarScorecard,
} from "./scorecard";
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
  projectRoot?: string | null;
  /** Bubble a locally-applied settings toggle to the surrounding shell. */
  onSettingsChanged?: (patch: Record<string, unknown>) => void;
  /** Let the shell keep the cockpit slot mounted while Settings overlays it. */
  onSettingsVisibilityChange?: (open: boolean) => void;
  /** Open Settings from inner widgets (such as the Star Map onboarding card). */
  onOpenSettings?: () => void;
  /** Activate session orchestration from Standby when the Brain Orb is clicked. */
  onActivateOrchestration?: () => void;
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
  if (total <= 0) return "0m";
  return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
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

/**
 * Compact header session switcher: a clickable title plus a small popover with
 * the unbound reset and the recent-session list. It deliberately adds no
 * toolbar row.
 */
export class SessionSwitcher {
  private readonly root: HTMLElement;
  private title = "";
  private buttonTitle: string | undefined;
  private activeConversationId = "";
  private unbound = false;
  private sessions: readonly CockpitRecentSession[] = [];
  private currentProjectRoot: string | null = null;
  private onlyCurrentProject = false;
  private open = false;
  private unmountMenu: (() => void) | null = null;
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
      this.root.querySelector<HTMLButtonElement>("[data-session-toggle]")?.focus();
    }
  };

  constructor(
    root: HTMLElement,
    onSelect: (conversationId: string | null, projectRoot?: string | null) => void,
  ) {
    this.root = root;
    this.onSelect = onSelect;
    root.classList.add("gi-session-switcher");
    this.renderMenu();
    document.addEventListener("click", this.onDocumentClick);
    root.addEventListener("keydown", this.onKey);
  }

  dispose(): void {
    document.removeEventListener("click", this.onDocumentClick);
    this.root.removeEventListener("keydown", this.onKey);
    this.unmountMenu?.();
    this.unmountMenu = null;
  }

  update(state: SessionSwitcherState): void {
    this.activeConversationId = state.activeConversationId.trim();
    this.sessions = state.recentSessions;
    this.currentProjectRoot = state.currentProjectRoot ?? null;
    this.unbound = state.unbound === true;
    const nextTitle =
      state.unbound === true
        ? t("unbound.title")
        : state.title.trim() || t("app.session");
    this.title = nextTitle;
    this.buttonTitle = `${nextTitle} · ${t("session.switch")}`;
    const currentRoot = normalizedProjectRoot(this.currentProjectRoot);
    const distinctProjects = new Set(
      this.sessions
        .map((session) => normalizedProjectRoot(session.projectRoot))
        .filter(Boolean),
    );
    if (distinctProjects.size <= 1 || !currentRoot) {
      this.onlyCurrentProject = false;
    }
    this.renderMenu();
  }

  private setOpen(open: boolean): void {
    this.open = open;
    this.renderMenu();
    if (open) {
      const first = this.root.querySelector<HTMLElement>(
        "[data-session-popover] [data-session-auto], [data-session-popover] [data-session-id]",
      );
      first?.focus({ preventScroll: true });
    }
  }

  private renderMenu(): void {
    this.unmountMenu = mountComponent(
      h(SessionSwitcherMenu, {
        title: this.title,
        buttonTitle: this.buttonTitle,
        activeConversationId: this.activeConversationId,
        recentSessions: this.sessions,
        currentProjectRoot: this.currentProjectRoot,
        unbound: this.unbound,
        open: this.open,
        onlyCurrentProject: this.onlyCurrentProject,
        onToggleOpen: () => this.setOpen(!this.open),
        onToggleProjectFilter: () => {
          this.onlyCurrentProject = !this.onlyCurrentProject;
          this.renderMenu();
        },
        onSelectAuto: () => {
          this.setOpen(false);
          this.onSelect(null);
        },
        onSelectSession: (conversationId, projectRoot) => {
          this.setOpen(false);
          this.onSelect(conversationId, projectRoot);
        },
      }),
      this.root,
    );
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
      sessionActivationMode: "opt_in",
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
  private projectRoot: string | null = null;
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
  private resizeObserver: ResizeObserver | null = null;
  private readonly unsubscribeLanguage: () => void;

  private scorecardEl!: HTMLElement;
  private starHost!: HTMLElement;
  private graphHost!: HTMLElement;
  private settingsHost!: HTMLElement;
  private star: MiniTopology | null = null;
  private graph: GitGraphView | null = null;
  private settings: SettingsView | null = null;
  private toastTimer: number | undefined;
  private toastMessage = "";
  private toastVisible = false;
  private unmountChrome: (() => void) | null = null;
  private unmountScorecard: (() => void) | null = null;
  private graphOpen = true;
  private displayedConversationId = "";

  constructor(root: HTMLElement, options: CockpitControllerOptions) {
    this.root = root;
    this.options = options;
    this.adapter = options.adapter;
    this.mode = options.mode;
    this.projectRoot = options.projectRoot ?? null;
    if (this.projectRoot) this.root.dataset.projectRoot = this.projectRoot;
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

  private renderChrome(): void {
    if (this.destroyed) return;
    const state = this.state;
    const unbound = state?.session.unbound === true;
    const taskCount = state
      ? state.nodes.filter((node) => node.id !== "brain").length
      : 0;
    this.unmountChrome = mountComponent(
      h(CockpitShell, {
        mode: this.mode,
        unbound,
        recentSessions: state?.session.recentSessions ?? [],
        currentProjectRoot: this.projectRoot,
        graphOpen: this.graphOpen,
        taskCount,
        toastMessage: this.toastMessage,
        toastVisible: this.toastVisible,
        onToggleGraph: () => this.setGraphOpen(!this.graphOpen),
        onSelectUnboundSession: (conversationId, projectRoot) => {
          this.options.onSelectConversation?.(conversationId, projectRoot);
        },
      }),
      this.root,
    );
  }

  private build(): void {
    const root = this.root;
    root.classList.add("gi-cockpit", `is-${this.mode}`);
    this.renderChrome();
    const q = <T extends Element>(selector: string): T => root.querySelector<T>(selector)!;
    this.scorecardEl = q<HTMLElement>("[data-page-scorecard]");
    this.starHost = q<HTMLElement>("[data-page-topo]");
    this.graphHost = q<HTMLElement>("[data-page-graph]");
    this.settingsHost = q<HTMLElement>("[data-settings-host]");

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
      onActivateOrchestration: this.options.onActivateOrchestration,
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
      fetchDiagnostics: this.adapter.fetchDiagnostics
        ? () => this.adapter.fetchDiagnostics!()
        : undefined,
      openLogs: this.adapter.openLogs
        ? () => this.adapter.openLogs!()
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
    mountOrbs(root);
    this.syncNarrow();
  }

  private bind(): void {
    this.root.addEventListener("keydown", this.onRootKeyDown);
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
    this.renderChrome();
    if (unbound) {
      // Zero cross-session leak: no scorecard, Star Map, Git Graph or pending
      // capsule from any other conversation while the panel has no owner.
      this.root.dataset.uiLanguage = getLanguage();
      return;
    }
    this.renderScorecard(state);
    this.star?.update(state);
    this.graph?.update(state);
    this.applyView();
    this.root.dataset.uiLanguage = getLanguage();
  }

  private renderScorecard(state: CockpitState): void {
    this.unmountScorecard = mountDualBarScorecard(
      this.scorecardEl,
      state.scorecard.comparison,
    );
  }

  private applyView(): void {
    this.renderChrome();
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
    this.projectRoot = projectRoot ?? null;
    if (projectRoot) this.root.dataset.projectRoot = projectRoot;
    else delete this.root.dataset.projectRoot;
    if (this.state?.session.unbound === true) {
      this.renderChrome();
    }
  }

  showToast(message: string): void {
    if (!message) return;
    if (this.options.notify) {
      this.options.notify(message);
      return;
    }
    this.toastMessage = message;
    this.toastVisible = true;
    this.renderChrome();
    if (this.toastTimer !== undefined) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastVisible = false;
      this.renderChrome();
    }, 2400);
  }

  dispose(): void {
    this.destroyed = true;
    if (this.pollTimer !== undefined) window.clearTimeout(this.pollTimer);
    if (this.slowTimer !== undefined) window.clearTimeout(this.slowTimer);
    if (this.toastTimer !== undefined) window.clearTimeout(this.toastTimer);
    this.root.removeEventListener("keydown", this.onRootKeyDown);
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
    this.unmountChrome?.();
    this.unmountChrome = null;
    this.unsubscribeLanguage();
  }
}

export { emptyState, GRANULARITY_LABEL_KEYS, idleReadiness };
