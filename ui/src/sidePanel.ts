import { h, render, type ComponentChild } from "preact";
import { escapeHtml } from "./format";
import type {
  CockpitAdapter,
  CockpitRecentSession,
  CockpitState,
  CockpitUpdate,
} from "./cockpit/cockpitContract";
import { copyText } from "./cockpit/httpClient";
import type {
  EventStreamStatus,
  UiMode,
} from "./cockpit/httpClient";
import { SessionSwitcher } from "./components/CockpitChrome";
import { CockpitView } from "./components/CockpitView";
import {
  SidePanelErrorBanner,
  SidePanelReconnectButton,
  SidePanelSessionModeToggle,
  SidePanelUpdateBanners,
  SidePanelUpdatePanel,
  type MigrationResult,
  type MigrationStep,
} from "./components/SidePanelOverlays";
import { onLanguageChange, t } from "./i18n";
import {
  BRAIN_BOOT_DURATION_SEC,
  BRAIN_REDUCED_TRANSITION_SEC,
} from "./orbFamily";
import { SIDE_SETTINGS_ICON } from "./sidePanelIcons";

export interface ActiveProject {
  projectRoot: string | null;
  projectName: string | null;
}

export interface SidePanelView {
  activeProject: ActiveProject;
  projectRoot?: string | null;
  projectPinned?: boolean;
  hostCanMessage: boolean;
  /** Hosting mode: `sidecar` hides `.side-topbar`; `standalone` shows the session switcher in `.side-topbar`. */
  hostMode?: UiMode;
  /** Live WebSocket connection status; polling is healthy HTTP fallback. */
  connectionStatus?: EventStreamStatus;
  /** Manual reconnect/refresh trigger shown when WS is disconnected/reconnecting. */
  onReconnect?: () => void;
  notice: string;
  noticeKind: "info" | "success" | "danger";
  toolError: string;
  /** Pre-normalized cockpit state pushed by the host, when available. */
  cockpitState?: CockpitState | null;
  /** Adapter that lets the embedded cockpit drive the host (0-Token actions). */
  cockpitAdapter?: CockpitAdapter;
  /** Exact active conversation; empty means this manual panel is unbound. */
  activeConversationId?: string;
  /** Session switcher/card selection: focus an id, null returns to unbound. */
  onSelectConversation?: (
    conversationId: string | null,
    projectRoot?: string | null,
  ) => void;
  /** Error-banner action: re-run boot/session reconciliation. */
  onRetry?: () => void;
}

/* ------------------------------------------------------------------ *
 * Shell
 * ------------------------------------------------------------------ */

function shellMarkup(): string {
  return `
    <div class="side-shell" data-side-view="overview" data-top-tab="flow" data-host-mode="standalone">
      <header class="side-topbar" data-side-topbar>
        <div class="side-session" data-session-switcher data-session-title></div>
      </header>
      <div class="side-body" data-side-body>
        <div class="side-error-slot" data-side-messages hidden></div>
        <div class="side-update-banners" data-side-update-banners hidden></div>
        <section class="side-cockpit" data-side-cockpit aria-label="${escapeHtml(t("side.detail.cockpitAria"))}"></section>
        <div class="side-loading" data-side-loading>${t("common.loading")}</div>
      </div>
      <div class="side-update-panel" data-update-panel hidden></div>
      <footer class="side-footer" data-side-footer>
        <div class="side-footer-left" data-side-footer-left></div>
        <div class="side-footer-center" data-side-footer-center></div>
        <div class="side-footer-right" data-side-footer-right>
          <button class="side-update-pill mono" type="button" data-update-pill hidden></button>
          <button class="side-gear" type="button" data-side-settings aria-label="${t("view.settings")}" title="${t("view.settings")}" aria-expanded="false">${SIDE_SETTINGS_ICON}</button>
        </div>
      </footer>
      <div class="gi-toast" data-side-toast role="status" aria-live="polite" hidden></div>
    </div>`;
}

function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true
    );
  } catch {
    return false;
  }
}

const MIGRATION_DISMISS_STORAGE_KEY = "brawn.migrationDismissed";

function readMigrationDismissed(): boolean {
  try {
    return typeof window !== "undefined" &&
      window.sessionStorage?.getItem(MIGRATION_DISMISS_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeMigrationDismissed(): void {
  try {
    if (typeof window !== "undefined") {
      window.sessionStorage?.setItem(MIGRATION_DISMISS_STORAGE_KEY, "1");
    }
  } catch {
    // Restricted webview hosts may forbid sessionStorage.
  }
}

function enrichRecentSessions(
  sessions: readonly CockpitRecentSession[],
  state: CockpitState | null | undefined,
): CockpitRecentSession[] {
  const activeId = state?.session.conversationId?.trim() || "";
  if (!activeId || !state) return [...sessions];
  const runningNodes = state.nodes.filter(
    (node) => node.id !== "brain" && (node.tone === "run" || node.tone === "verify"),
  ).length;
  const alertNodes = state.nodes.filter(
    (node) => node.id !== "brain" && node.attention.active,
  ).length;
  return sessions.map((entry) => {
    if (entry.conversationId !== activeId) return entry;
    return {
      ...entry,
      runningCount: Math.max(entry.runningCount ?? 0, runningNodes),
      attentionCount: Math.max(entry.attentionCount ?? 0, alertNodes),
    };
  });
}

function hasEnabledAvailableAgent(state: CockpitState): boolean {
  const disabled = new Set<string>(state.settings.disabledExecutors ?? []);
  if (state.executors.length > 0) {
    return state.executors.some(
      (executor) => executor.available && !disabled.has(executor.name),
    );
  }
  // When executor probe data hasn't arrived yet, only block locally if all 4
  // known executors are explicitly disabled; otherwise let the backend decide.
  return !(["dsh", "claude", "codex", "agy"] as const).every((name) =>
    disabled.has(name),
  );
}

function mountPreact(vnode: ComponentChild, container: HTMLElement): () => void {
  render(vnode, container);
  return () => render(null, container);
}

export class SidePanel {
  private readonly shell: HTMLElement;
  private readonly topbar: HTMLElement;
  private readonly sessionSwitcherRoot: HTMLElement;
  private readonly body: HTMLElement;
  private readonly footerLeft: HTMLElement;
  private readonly footerCenter: HTMLElement;
  private readonly loading: HTMLElement;
  private sessionSelectHandler:
    | ((conversationId: string | null, projectRoot?: string | null) => void)
    | undefined;
  private readonly messages: HTMLElement;
  private readonly updateBanners: HTMLElement;
  private readonly updatePanel: HTMLElement;
  private readonly updatePill: HTMLButtonElement;
  private readonly cockpitSlot: HTMLElement;
  private readonly settingsBtn: HTMLButtonElement;
  private readonly toast: HTMLElement;
  private unmountSessionSwitcher: (() => void) | null = null;
  private unmountCockpit: (() => void) | null = null;
  private unmountMessages: (() => void) | null = null;
  private unmountUpdateBanners: (() => void) | null = null;
  private unmountUpdatePanel: (() => void) | null = null;
  private unmountFooterLeft: (() => void) | null = null;
  private unmountFooterCenter: (() => void) | null = null;
  private orchestrationBusy = false;
  private orchestrationOptimistic: boolean | null = null;
  private orchestrationOptimisticConversationId = "";
  private lastModeConversationId = "";
  private lastModeEnabled: boolean | null = null;
  private capsuleRevealPending = false;
  private capsuleRevealing = false;
  private capsuleStandbyHoverSuppressed = false;
  private capsuleRevealTimer: ReturnType<typeof setTimeout> | undefined;
  private updatePanelOpen = false;
  private upgradeBusy = false;
  private upgradedVersion = "";
  private migrationDismissed = readMigrationDismissed();
  private migrationStep: MigrationStep = "idle";
  private migrationResult: MigrationResult | null = null;
  private cockpitAdapter: CockpitAdapter | null = null;
  private cockpitState: CockpitState | null = null;
  private cockpitSettingsOpen = false;
  private cockpitResetNonce = 0;
  private panelRoot: string | null = null;
  private panelProjectPinned = false;
  private onReconnect: (() => void) | undefined;
  private lastView: SidePanelView | null = null;
  private lastNotice = "";
  private toastTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly unsubscribeLanguage: () => void;

  constructor(root: HTMLElement) {
    root.innerHTML = shellMarkup();
    const shell = root.querySelector<HTMLElement>(".side-shell");
    const topbar = root.querySelector<HTMLElement>("[data-side-topbar]");
    const body = root.querySelector<HTMLElement>("[data-side-body]");
    const footerLeft = root.querySelector<HTMLElement>("[data-side-footer-left]");
    const footerCenter = root.querySelector<HTMLElement>("[data-side-footer-center]");
    const sessionSwitcherRoot = root.querySelector<HTMLElement>("[data-session-switcher]");
    const loading = root.querySelector<HTMLElement>("[data-side-loading]");
    const messages = root.querySelector<HTMLElement>("[data-side-messages]");
    const updateBanners = root.querySelector<HTMLElement>("[data-side-update-banners]");
    const updatePanel = root.querySelector<HTMLElement>("[data-update-panel]");
    const updatePill = root.querySelector<HTMLButtonElement>("[data-update-pill]");
    const cockpitSlot = root.querySelector<HTMLElement>("[data-side-cockpit]");
    const settingsBtn = root.querySelector<HTMLButtonElement>("[data-side-settings]");
    const toast = root.querySelector<HTMLElement>("[data-side-toast]");
    if (
      !shell ||
      !topbar ||
      !body ||
      !footerLeft ||
      !footerCenter ||
      !sessionSwitcherRoot ||
      !loading ||
      !messages ||
      !updateBanners ||
      !updatePanel ||
      !updatePill ||
      !cockpitSlot ||
      !settingsBtn ||
      !toast
    ) {
      throw new Error("Side panel shell could not be mounted");
    }
    this.shell = shell;
    this.topbar = topbar;
    this.sessionSwitcherRoot = sessionSwitcherRoot;
    this.body = body;
    this.footerLeft = footerLeft;
    this.footerCenter = footerCenter;
    this.unmountSessionSwitcher = mountPreact(
      h(SessionSwitcher, {
        title: t("app.session"),
        activeConversationId: "",
        recentSessions: [],
        onSelect: (conversationId, projectRoot) =>
          this.sessionSelectHandler?.(conversationId, projectRoot),
      }),
      sessionSwitcherRoot,
    );
    this.loading = loading;
    this.messages = messages;
    this.updateBanners = updateBanners;
    this.updatePanel = updatePanel;
    this.updatePill = updatePill;
    this.cockpitSlot = cockpitSlot;
    this.settingsBtn = settingsBtn;
    this.toast = toast;
    this.unmountFooterLeft = mountPreact(
      h(SidePanelReconnectButton, {
        status: "connected",
        onReconnect: () => this.onReconnect?.(),
      }),
      this.footerLeft,
    );
    this.unmountFooterCenter = mountPreact(
      h(SidePanelSessionModeToggle, {
        visible: false,
        enabled: false,
        busy: false,
        revealPending: false,
        revealing: false,
        onToggle: () => void this.handleSessionModeToggle(),
      }),
      this.footerCenter,
    );
    updatePill.addEventListener("click", () => {
      this.updatePanelOpen = !this.updatePanelOpen;
      if (this.lastView) this.syncUpdates(this.lastView);
    });
    settingsBtn.addEventListener("click", () => {
      if (!this.cockpitAdapter) return;
      this.setCockpitSettingsOpen(!this.cockpitSettingsOpen);
    });
    this.unsubscribeLanguage = onLanguageChange(() => this.syncChromeLanguage());
  }

  /* --------------------------- cockpit ----------------------------- */

  private setCockpitSettingsOpen(open: boolean): void {
    this.cockpitSettingsOpen = open;
    this.settingsBtn.classList.toggle("is-open", open);
    this.settingsBtn.setAttribute("aria-expanded", String(open));
    this.renderCockpit();
  }

  private renderCockpit(): void {
    if (!this.cockpitAdapter || !this.cockpitState) return;
    this.unmountCockpit = mountPreact(
      h(CockpitView, {
        mode: "embedded",
        adapter: this.cockpitAdapter,
        state: this.cockpitState,
        manualPolling: true,
        pollMs: 45_000,
        projectRoot: this.panelRoot,
        settingsOpen: this.cockpitSettingsOpen,
        resetNonce: this.cockpitResetNonce,
        onSettingsOpenChange: (open) => {
          this.cockpitSettingsOpen = open;
          this.settingsBtn.classList.toggle("is-open", open);
          this.settingsBtn.setAttribute("aria-expanded", String(open));
          this.renderCockpit();
        },
        notify: (message) => this.showToast(message),
        onSelectConversation: (conversationId, root) =>
          this.sessionSelectHandler?.(conversationId, root),
        onOpenSettings: () => this.setCockpitSettingsOpen(true),
        onActivateOrchestration:
          typeof this.cockpitAdapter.setSessionOrchestrationMode === "function"
            ? () => void this.handleSessionModeToggle(true)
            : undefined,
      }),
      this.cockpitSlot,
    );
  }

  private syncCockpit(view: SidePanelView): void {
    const projectRoot = view.projectRoot ?? view.activeProject.projectRoot ?? null;
    const projectPinned = Boolean(view.projectPinned);
    if (projectRoot !== this.panelRoot || projectPinned !== this.panelProjectPinned) {
      this.panelRoot = projectRoot;
      this.panelProjectPinned = projectPinned;
    }
    if (view.cockpitAdapter && view.cockpitState) {
      this.loading.hidden = true;
      if (this.cockpitAdapter !== view.cockpitAdapter) {
        this.unmountCockpit?.();
        this.unmountCockpit = null;
        this.cockpitAdapter = view.cockpitAdapter;
        this.cockpitSlot.hidden = false;
      }
      const incomingConvId = view.cockpitState.session.conversationId?.trim() || "";
      this.cockpitState =
        this.orchestrationOptimistic !== null &&
        incomingConvId !== "" &&
        incomingConvId === this.orchestrationOptimisticConversationId
          ? {
              ...view.cockpitState,
              session: {
                ...view.cockpitState.session,
                orchestrationEnabled: this.orchestrationOptimistic,
              },
            }
          : view.cockpitState;
      this.renderCockpit();
      this.applyCockpitVisibility();
      return;
    }
    // No adapter/state yet. A failed boot must never leave the spinner up:
    // hide it and let the error banner (with its Retry action) own the body.
    this.cockpitSlot.hidden = true;
    this.loading.hidden = Boolean(view.toolError);
    this.applyCockpitVisibility();
  }

  /** Re-render static chrome labels after a live language switch. */
  private syncChromeLanguage(): void {
    this.cockpitSlot.setAttribute("aria-label", t("side.detail.cockpitAria"));
    this.settingsBtn.title = t("view.settings");
    this.settingsBtn.setAttribute("aria-label", t("view.settings"));
    if (this.lastView) {
      this.syncTopbar(this.lastView);
      this.syncFooter(this.lastView);
      this.syncMessages(this.lastView);
      this.syncUpdates(this.lastView);
    }
  }

  private applyCockpitVisibility(): void {
    const hasAdapter = this.cockpitAdapter !== null;
    this.shell.classList.toggle("is-cockpit-only", hasAdapter);
    this.cockpitSlot.hidden = !hasAdapter;
    this.settingsBtn.hidden = !hasAdapter;
    this.body.dataset.tab = "flow";
  }

  /** Show the single unified fixed-position toast above Settings and Cockpit. */
  showToast(message: string, kind: "info" | "success" | "danger" = "info"): void {
    if (!message) return;
    this.toast.textContent = message;
    this.toast.dataset.kind = kind;
    this.toast.hidden = false;
    if (this.toastTimer !== undefined) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast.hidden = true;
      this.toastTimer = undefined;
    }, 2600);
  }

  private clearCapsuleRevealTimer(): void {
    if (this.capsuleRevealTimer !== undefined) {
      clearTimeout(this.capsuleRevealTimer);
      this.capsuleRevealTimer = undefined;
    }
  }

  dispose(): void {
    if (this.toastTimer !== undefined) {
      clearTimeout(this.toastTimer);
      this.toastTimer = undefined;
    }
    this.clearCapsuleRevealTimer();
    this.unsubscribeLanguage();
    this.unmountMessages?.();
    this.unmountMessages = null;
    this.unmountUpdateBanners?.();
    this.unmountUpdateBanners = null;
    this.unmountUpdatePanel?.();
    this.unmountUpdatePanel = null;
    this.unmountFooterLeft?.();
    this.unmountFooterLeft = null;
    this.unmountFooterCenter?.();
    this.unmountFooterCenter = null;
    this.unmountSessionSwitcher?.();
    this.unmountSessionSwitcher = null;
    this.unmountCockpit?.();
    this.unmountCockpit = null;
  }

  /** Reset conversation-scoped graph/star transient state (session switch). */
  resetTransient(): void {
    this.orchestrationOptimistic = null;
    this.orchestrationOptimisticConversationId = "";
    this.clearCapsuleRevealTimer();
    this.capsuleRevealPending = false;
    this.capsuleRevealing = false;
    this.lastModeConversationId = "";
    this.lastModeEnabled = null;
    this.cockpitResetNonce += 1;
    this.renderCockpit();
  }

  update(view: SidePanelView): void {
    const incomingConvId = view.cockpitState?.session.conversationId?.trim() || "";
    if (
      !this.orchestrationBusy &&
      this.orchestrationOptimisticConversationId &&
      incomingConvId !== this.orchestrationOptimisticConversationId
    ) {
      this.orchestrationOptimistic = null;
      this.orchestrationOptimisticConversationId = "";
    }
    this.lastView = view;
    this.onReconnect = view.onReconnect;
    const hostMode: UiMode = view.hostMode === "sidecar" ? "sidecar" : "standalone";
    const isSidecar = hostMode === "sidecar";
    this.shell.dataset.hostMode = hostMode;
    this.shell.classList.toggle("is-sidecar", isSidecar);
    this.topbar.hidden = isSidecar;
    this.sessionSwitcherRoot.hidden = isSidecar;
    this.syncMessages(view);
    this.syncCockpit(view);
    this.syncTopbar(view);
    this.syncFooter(view);
    this.syncUpdates(view);
    this.applyCockpitVisibility();
  }

  /* ---------------------------- updates & migration ---------------------------- */

  private syncUpdates(view: SidePanelView): void {
    const update: CockpitUpdate | null = view.cockpitState?.update ?? null;
    const isCritical = Boolean(
      update && update.available && update.urgency === "critical" && update.latestVersion,
    );
    const isNormalAvailable = Boolean(
      update &&
        update.available &&
        update.urgency !== "critical" &&
        !update.dismissed &&
        update.latestVersion,
    );
    const showMigration =
      !this.migrationDismissed &&
      Boolean(
        (update &&
          update.installSource === "github" &&
          (update.marketplaceId || update.marketplaceUrl)) ||
          this.migrationStep === "ready",
      );

    if ((isCritical && Boolean(update?.latestVersion)) || showMigration) {
      this.updateBanners.hidden = false;
      this.unmountUpdateBanners = mountPreact(
        h(SidePanelUpdateBanners, {
          update,
          isCritical,
          showMigration,
          upgradedVersion: this.upgradedVersion,
          upgradeBusy: this.upgradeBusy,
          migrationStep: this.migrationStep,
          migrationResult: this.migrationResult,
          onUpgrade: () => void this.handleUpgrade(),
          onCopyCommand: () => void this.handleCopyUpdateCommand(),
          onMigrationDismiss: () => this.handleMigrationDismiss(),
          onMigrationStart: () => this.handleMigrationStart(),
          onMigrationConfirm: () => void this.handleMigrationConfirm(),
          onMigrationCancel: () => this.handleMigrationCancel(),
          onMigrationCopyCli: () => void this.handleMigrationCopyCli(),
        }),
        this.updateBanners,
      );
    } else {
      this.unmountUpdateBanners?.();
      this.unmountUpdateBanners = null;
      this.updateBanners.hidden = true;
    }

    // Quiet footer pill for normal updates (non-critical, non-dismissed).
    const showPill = isNormalAvailable && Boolean(update?.latestVersion);
    this.updatePill.hidden = !showPill;
    if (showPill && update?.latestVersion) {
      const label = t("update.pill", { version: update.latestVersion });
      const title = t("update.pillTitle", { version: update.latestVersion });
      if (this.updatePill.textContent !== label) this.updatePill.textContent = label;
      this.updatePill.title = title;
      this.updatePill.setAttribute("aria-label", title);
      this.updatePill.setAttribute("aria-expanded", String(this.updatePanelOpen));
      this.updatePill.classList.toggle("is-open", this.updatePanelOpen);
    } else if (!this.upgradedVersion) {
      this.updatePanelOpen = false;
    }

    const showInlinePanel =
      this.updatePanelOpen &&
      ((isNormalAvailable && Boolean(update?.latestVersion)) ||
        (!isCritical && Boolean(this.upgradedVersion)));
    if (showInlinePanel && update) {
      this.updatePanel.hidden = false;
      this.unmountUpdatePanel = mountPreact(
        h(SidePanelUpdatePanel, {
          update,
          upgradedVersion: this.upgradedVersion,
          upgradeBusy: this.upgradeBusy,
          onClose: () => {
            this.updatePanelOpen = false;
            if (this.lastView) this.syncUpdates(this.lastView);
          },
          onUpgrade: () => void this.handleUpgrade(),
          onCopyCommand: () => void this.handleCopyUpdateCommand(),
          onDismiss: () => void this.handleDismissUpdate(),
        }),
        this.updatePanel,
      );
    } else {
      this.unmountUpdatePanel?.();
      this.unmountUpdatePanel = null;
      this.updatePanel.hidden = true;
    }
  }

  private async handleCopyUpdateCommand(): Promise<void> {
    const update = this.lastView?.cockpitState?.update ?? null;
    const command = update?.upgradeCommand?.trim() || "";
    if (!command) return;
    const copied = await copyText(command);
    this.showToast(
      copied ? t("update.commandCopied") : t("update.copyFailed"),
      copied ? "success" : "info",
    );
  }

  private async handleDismissUpdate(): Promise<void> {
    const update = this.lastView?.cockpitState?.update ?? null;
    const version = update?.latestVersion?.trim() || "";
    if (!version || typeof this.cockpitAdapter?.dismissUpdate !== "function") return;
    try {
      await this.cockpitAdapter.dismissUpdate(version);
      this.updatePanelOpen = false;
      this.showToast(t("update.skippedToast", { version }), "info");
      if (this.lastView) this.syncUpdates(this.lastView);
    } catch {
      this.showToast(t("main.requestFailed"), "danger");
    }
  }

  private async handleUpgrade(): Promise<void> {
    const update = this.lastView?.cockpitState?.update ?? null;
    if (this.upgradeBusy || typeof this.cockpitAdapter?.selfUpgrade !== "function") return;
    this.upgradeBusy = true;
    if (this.lastView) this.syncUpdates(this.lastView);
    try {
      const result = await this.cockpitAdapter.selfUpgrade();
      if (result.ok) {
        this.upgradedVersion = result.version || update?.latestVersion || "";
      }
    } finally {
      this.upgradeBusy = false;
      if (this.lastView) this.syncUpdates(this.lastView);
    }
  }

  private handleMigrationDismiss(): void {
    this.migrationDismissed = true;
    this.migrationStep = "idle";
    writeMigrationDismissed();
    if (this.lastView) this.syncUpdates(this.lastView);
  }

  private handleMigrationStart(): void {
    this.migrationStep = "confirm";
    if (this.lastView) this.syncUpdates(this.lastView);
  }

  private handleMigrationCancel(): void {
    this.migrationStep = "idle";
    if (this.lastView) this.syncUpdates(this.lastView);
  }

  private async handleMigrationConfirm(): Promise<void> {
    const update = this.lastView?.cockpitState?.update ?? null;
    if (
      this.migrationStep === "busy" ||
      typeof this.cockpitAdapter?.prepareMarketplaceMigration !== "function"
    ) {
      return;
    }
    this.migrationStep = "busy";
    if (this.lastView) this.syncUpdates(this.lastView);
    try {
      const result = await this.cockpitAdapter.prepareMarketplaceMigration(
        update?.marketplaceId ?? null,
      );
      if (result.ok && result.deepLink && result.cliCommand) {
        this.migrationStep = "ready";
        this.migrationResult = {
          deepLink: result.deepLink,
          cliCommand: result.cliCommand,
        };
      } else {
        this.migrationStep = "idle";
      }
    } catch {
      this.migrationStep = "idle";
    }
    if (this.lastView) this.syncUpdates(this.lastView);
  }

  private async handleMigrationCopyCli(): Promise<void> {
    const cli = this.migrationResult?.cliCommand ?? "";
    if (!cli) return;
    const copied = await copyText(cli);
    this.showToast(
      copied ? t("update.migration.cliCopied") : t("update.copyFailed"),
      copied ? "success" : "info",
    );
  }

  /* ---------------------------- top bar ---------------------------- */

  private syncTopbar(view: SidePanelView): void {
    this.sessionSelectHandler = view.onSelectConversation;
    const state = view.cockpitState;
    this.unmountSessionSwitcher = mountPreact(
      h(SessionSwitcher, {
        title: state?.session.title?.trim() || t("app.session"),
        activeConversationId: view.activeConversationId ?? "",
        recentSessions: enrichRecentSessions(state?.session.recentSessions ?? [], state),
        currentProjectRoot:
          state?.projectRoot ?? view.projectRoot ?? view.activeProject.projectRoot ?? null,
        unbound: state?.session.unbound === true,
        onSelect: (conversationId, projectRoot) =>
          this.sessionSelectHandler?.(conversationId, projectRoot),
      }),
      this.sessionSwitcherRoot,
    );
  }

  private syncCapsuleReveal(
    conversationId: string,
    modeVisible: boolean,
    modeEnabled: boolean,
  ): void {
    if (!modeVisible || !conversationId) {
      this.clearCapsuleRevealTimer();
      this.capsuleRevealPending = false;
      this.capsuleRevealing = false;
      this.capsuleStandbyHoverSuppressed = false;
      this.lastModeConversationId = "";
      this.lastModeEnabled = null;
      return;
    }

    const sameSession = this.lastModeConversationId === conversationId;
    const prevEnabled = sameSession ? this.lastModeEnabled : null;
    this.lastModeConversationId = conversationId;
    this.lastModeEnabled = modeEnabled;

    if (!modeEnabled) {
      this.clearCapsuleRevealTimer();
      this.capsuleRevealPending = false;
      this.capsuleRevealing = false;
      if (!sameSession) {
        this.capsuleStandbyHoverSuppressed = false;
      }
      return;
    }

    this.capsuleStandbyHoverSuppressed = false;

    if (sameSession && prevEnabled === false) {
      // Live Standby -> Active transition within the same session:
      // delay fading in the centered Active capsule until Brain Orb boot finishes.
      this.clearCapsuleRevealTimer();
      this.capsuleRevealPending = true;
      this.capsuleRevealing = false;
      const delayMs = Math.round(
        (prefersReducedMotion()
          ? BRAIN_REDUCED_TRANSITION_SEC
          : BRAIN_BOOT_DURATION_SEC) * 1000,
      );
      this.capsuleRevealTimer = setTimeout(() => {
        this.capsuleRevealTimer = undefined;
        this.capsuleRevealPending = false;
        this.capsuleRevealing = true;
        if (this.lastView) this.syncFooter(this.lastView);
      }, delayMs);
    } else if (!sameSession) {
      // Opening/refreshing or switching into an already-Active session: reveal immediately.
      this.clearCapsuleRevealTimer();
      this.capsuleRevealPending = false;
      this.capsuleRevealing = false;
    }
  }

  private syncFooter(view: SidePanelView): void {
    const status: EventStreamStatus = view.connectionStatus ?? "connected";
    const state = view.cockpitState;
    const adapter = view.cockpitAdapter ?? this.cockpitAdapter;
    const conversationId = state?.session.conversationId?.trim() || "";
    const unbound = state?.session.unbound === true || !conversationId;
    const modeVisible =
      Boolean(state) &&
      !unbound &&
      typeof adapter?.setSessionOrchestrationMode === "function";
    const modeEnabled =
      this.orchestrationOptimistic !== null &&
      conversationId !== "" &&
      conversationId === this.orchestrationOptimisticConversationId
        ? this.orchestrationOptimistic
        : state?.session.orchestrationEnabled === true;

    this.syncCapsuleReveal(conversationId, modeVisible, modeEnabled);

    this.unmountFooterLeft = mountPreact(
      h(SidePanelReconnectButton, {
        status,
        onReconnect: () => this.onReconnect?.(),
      }),
      this.footerLeft,
    );
    this.unmountFooterCenter = mountPreact(
      h(SidePanelSessionModeToggle, {
        visible: modeVisible,
        enabled: modeEnabled,
        busy: this.orchestrationBusy,
        revealPending: this.capsuleRevealPending,
        revealing: this.capsuleRevealing,
        suppressStandbyHover: this.capsuleStandbyHoverSuppressed,
        onClearStandbyHoverSuppress: () => {
          if (!this.capsuleStandbyHoverSuppressed) return;
          this.capsuleStandbyHoverSuppressed = false;
          if (this.lastView) this.syncFooter(this.lastView);
        },
        onToggle: () => void this.handleSessionModeToggle(undefined, true),
      }),
      this.footerCenter,
    );
  }

  private async handleSessionModeToggle(
    desiredEnabled?: boolean,
    fromCapsule = false,
  ): Promise<void> {
    const view = this.lastView;
    const state = view?.cockpitState;
    const adapter = view?.cockpitAdapter ?? this.cockpitAdapter;
    const conversationId = state?.session.conversationId?.trim() || "";
    if (
      this.orchestrationBusy ||
      this.capsuleRevealPending ||
      !state ||
      state.session.unbound === true ||
      !conversationId ||
      typeof adapter?.setSessionOrchestrationMode !== "function"
    ) {
      return;
    }
    const currentEnabled =
      this.orchestrationOptimistic !== null &&
      this.orchestrationOptimisticConversationId === conversationId
        ? this.orchestrationOptimistic
        : state.session.orchestrationEnabled === true;
    const nextEnabled = desiredEnabled ?? !currentEnabled;
    if (nextEnabled === currentEnabled) return;
    if (nextEnabled && !hasEnabledAvailableAgent(state)) {
      this.showToast(t("session.mode.noEnabledAgentsToast"), "info");
      return;
    }
    this.orchestrationBusy = true;
    this.orchestrationOptimistic = nextEnabled;
    this.orchestrationOptimisticConversationId = conversationId;
    this.capsuleStandbyHoverSuppressed = fromCapsule && !nextEnabled;
    const optimisticState: CockpitState = {
      ...state,
      session: { ...state.session, orchestrationEnabled: nextEnabled },
    };
    this.cockpitState = optimisticState;
    this.renderCockpit();
    if (this.lastView) this.syncFooter(this.lastView);
    try {
      await adapter.setSessionOrchestrationMode(conversationId, nextEnabled);
      if (
        this.lastView?.cockpitState &&
        this.lastView.cockpitState.session.conversationId?.trim() === conversationId
      ) {
        const committed: CockpitState = {
          ...this.lastView.cockpitState,
          session: {
            ...this.lastView.cockpitState.session,
            orchestrationEnabled: nextEnabled,
          },
        };
        this.lastView = { ...this.lastView, cockpitState: committed };
        this.cockpitState = committed;
        this.renderCockpit();
      }
    } catch (error) {
      const rollback = !nextEnabled;
      this.orchestrationOptimistic = null;
      this.orchestrationOptimisticConversationId = "";
      if (
        this.lastView?.cockpitState &&
        this.lastView.cockpitState.session.conversationId?.trim() === conversationId
      ) {
        const rolledBack: CockpitState = {
          ...this.lastView.cockpitState,
          session: {
            ...this.lastView.cockpitState.session,
            orchestrationEnabled: rollback,
          },
        };
        this.lastView = { ...this.lastView, cockpitState: rolledBack };
        this.cockpitState = rolledBack;
        this.renderCockpit();
      }
      const errObj = error as {
        notified?: boolean;
        code?: string;
        message?: string;
      } | null;
      if (
        nextEnabled &&
        errObj?.notified !== true &&
        (errObj?.code === "no_enabled_agents" ||
          String(errObj?.message ?? error ?? "").includes("no_enabled_agents"))
      ) {
        this.showToast(t("session.mode.noEnabledAgentsToast"), "info");
      }
    } finally {
      this.orchestrationBusy = false;
      this.orchestrationOptimistic = null;
      this.orchestrationOptimisticConversationId = "";
      if (this.lastView) this.syncFooter(this.lastView);
    }
  }

  private syncMessages(view: SidePanelView): void {
    if (view.notice) {
      if (view.notice !== this.lastNotice) {
        this.lastNotice = view.notice;
        this.showToast(view.notice, view.noticeKind);
      }
    } else {
      this.lastNotice = "";
    }
    if (view.toolError) {
      this.messages.hidden = false;
      this.unmountMessages = mountPreact(
        h(SidePanelErrorBanner, {
          toolError: view.toolError,
          onRetry: view.onRetry,
        }),
        this.messages,
      );
    } else {
      this.unmountMessages?.();
      this.unmountMessages = null;
      this.messages.hidden = true;
    }
  }
}
