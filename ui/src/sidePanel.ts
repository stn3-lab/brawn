import type { Granularity } from "./contract";
import { escapeHtml } from "./format";
import type { ActiveProject, Job } from "./model";
import { CockpitController, SessionSwitcher } from "./cockpit/cockpitView";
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
import { onLanguageChange, t } from "./i18n";
import { SIDE_SETTINGS_ICON } from "./sidePanelIcons";

export type InspectorTab = "overview" | "files" | "logs";

export interface SidePanelView {
  jobs: Job[];
  visibleJobs: Job[];
  activeProject: ActiveProject;
  projectRoot?: string | null;
  projectPinned?: boolean;
  granularity: Granularity;
  selectedJob?: Job | null;
  selectedTab?: InspectorTab;
  hostCanMessage: boolean;
  /** Hosting mode: `sidecar` uses a frameless layout without the top bar. */
  hostMode?: UiMode;
  /** Live WebSocket connection status; polling is healthy HTTP fallback. */
  connectionStatus?: EventStreamStatus;
  /** Manual reconnect/refresh trigger shown when WS is disconnected/reconnecting. */
  onReconnect?: () => void;
  busyActions: ReadonlySet<string>;
  armedAction: string | null;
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
        <div class="side-topbar-right">
          <button class="side-session-mode" type="button" role="switch" aria-checked="false" data-session-mode hidden></button>
        </div>
      </header>
      <div class="side-body" data-side-body>
        <div class="side-error-slot" data-side-messages hidden></div>
        <div class="side-update-banners" data-side-update-banners hidden></div>
        <section class="side-cockpit" data-side-cockpit aria-label="${escapeHtml(t("side.detail.cockpitAria"))}"></section>
        <div class="side-loading" data-side-loading>${t("common.loading")}</div>
      </div>
      <div class="side-update-panel" data-update-panel hidden></div>
      <footer class="side-footer" data-side-footer>
        <div class="side-footer-left">
          <button class="side-conn-btn" type="button" data-side-reconnect hidden></button>
        </div>
        <div class="side-footer-right">
          <button class="side-update-pill mono" type="button" data-update-pill hidden></button>
          <button class="side-gear" type="button" data-side-settings aria-label="${t("view.settings")}" title="${t("view.settings")}">${SIDE_SETTINGS_ICON}</button>
        </div>
      </footer>
      <div class="gi-toast" data-side-toast role="status" aria-live="polite" hidden></div>
    </div>`;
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

export class SidePanel {
  private readonly shell: HTMLElement;
  private readonly topbar: HTMLElement;
  private readonly body: HTMLElement;
  private readonly sessionSwitcher: SessionSwitcher;
  private readonly loading: HTMLElement;
  private sessionSelectHandler:
    | ((conversationId: string | null, projectRoot?: string | null) => void)
    | undefined;
  private readonly messages: HTMLElement;
  private readonly updateBanners: HTMLElement;
  private readonly updatePanel: HTMLElement;
  private readonly updatePill: HTMLButtonElement;
  private readonly cockpitSlot: HTMLElement;
  private readonly sessionModeBtn: HTMLButtonElement;
  private readonly reconnectBtn: HTMLButtonElement;
  private readonly settingsBtn: HTMLButtonElement;
  private readonly toast: HTMLElement;
  private sessionModeBusy = false;
  private updatePanelOpen = false;
  private upgradeBusy = false;
  private upgradedVersion = "";
  private migrationStep: "idle" | "confirm" | "busy" | "ready" = "idle";
  private migrationResult: { deepLink: string; cliCommand: string } | null = null;
  private cockpit: CockpitController | null = null;
  private cockpitAdapter: CockpitAdapter | null = null;
  private panelRoot: string | null = null;
  private panelProjectPinned = false;
  private onRetry: (() => void) | undefined;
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
    const sessionSwitcherRoot = root.querySelector<HTMLElement>("[data-session-switcher]");
    const loading = root.querySelector<HTMLElement>("[data-side-loading]");
    const messages = root.querySelector<HTMLElement>("[data-side-messages]");
    const updateBanners = root.querySelector<HTMLElement>("[data-side-update-banners]");
    const updatePanel = root.querySelector<HTMLElement>("[data-update-panel]");
    const updatePill = root.querySelector<HTMLButtonElement>("[data-update-pill]");
    const cockpitSlot = root.querySelector<HTMLElement>("[data-side-cockpit]");
    const sessionModeBtn = root.querySelector<HTMLButtonElement>("[data-session-mode]");
    const reconnectBtn = root.querySelector<HTMLButtonElement>("[data-side-reconnect]");
    const settingsBtn = root.querySelector<HTMLButtonElement>("[data-side-settings]");
    const toast = root.querySelector<HTMLElement>("[data-side-toast]");
    if (
      !shell ||
      !topbar ||
      !body ||
      !sessionSwitcherRoot ||
      !loading ||
      !messages ||
      !updateBanners ||
      !updatePanel ||
      !updatePill ||
      !cockpitSlot ||
      !sessionModeBtn ||
      !reconnectBtn ||
      !settingsBtn ||
      !toast
    ) {
      throw new Error("Side panel shell could not be mounted");
    }
    this.shell = shell;
    this.topbar = topbar;
    this.body = body;
    this.sessionSwitcher = new SessionSwitcher(
      sessionSwitcherRoot,
      (conversationId, projectRoot) =>
        this.sessionSelectHandler?.(conversationId, projectRoot),
    );
    this.loading = loading;
    this.messages = messages;
    this.updateBanners = updateBanners;
    this.updatePanel = updatePanel;
    this.updatePill = updatePill;
    this.cockpitSlot = cockpitSlot;
    this.sessionModeBtn = sessionModeBtn;
    this.reconnectBtn = reconnectBtn;
    this.settingsBtn = settingsBtn;
    this.toast = toast;
    sessionModeBtn.addEventListener("click", () => void this.toggleSessionMode());
    reconnectBtn.addEventListener("click", () => this.onReconnect?.());
    updatePill.addEventListener("click", () => {
      this.updatePanelOpen = !this.updatePanelOpen;
      if (this.lastView) this.syncUpdates(this.lastView);
    });
    updateBanners.addEventListener("click", (event) => void this.onUpdateActionClick(event));
    updatePanel.addEventListener("click", (event) => void this.onUpdateActionClick(event));
    settingsBtn.addEventListener("click", () => this.cockpit?.toggleSettings());
    messages.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (!target.closest("[data-side-retry]")) return;
      event.preventDefault?.();
      this.onRetry?.();
    });
    this.unsubscribeLanguage = onLanguageChange(() => this.syncChromeLanguage());
  }

  /* --------------------------- cockpit ----------------------------- */

  private syncCockpit(view: SidePanelView): void {
    const projectRoot = view.projectRoot ?? view.activeProject.projectRoot ?? null;
    const projectPinned = Boolean(view.projectPinned);
    if (projectRoot !== this.panelRoot || projectPinned !== this.panelProjectPinned) {
      this.panelRoot = projectRoot;
      this.panelProjectPinned = projectPinned;
      this.cockpit?.setProjectRoot(projectRoot);
    }
    if (view.cockpitAdapter && view.cockpitState) {
      this.loading.hidden = true;
      if (!this.cockpit || this.cockpitAdapter !== view.cockpitAdapter) {
        this.cockpit?.dispose();
        this.cockpitAdapter = view.cockpitAdapter;
        this.cockpitSlot.replaceChildren();
        this.cockpitSlot.hidden = false;
        this.cockpit = new CockpitController(this.cockpitSlot, {
          mode: "embedded",
          adapter: view.cockpitAdapter,
          manualPolling: true,
          pollMs: 45_000,
          projectRoot: this.panelRoot,
          notify: (message) => this.showToast(message),
          onSelectConversation: (conversationId, root) =>
            this.sessionSelectHandler?.(conversationId, root),
          onOpenSettings: () => this.cockpit?.toggleSettings(true),
        });
      }
      this.cockpit.update(view.cockpitState);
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
    this.settingsBtn.title = t("view.settings");
    this.settingsBtn.setAttribute("aria-label", t("view.settings"));
    if (this.lastView) {
      this.syncTopbar(this.lastView);
      this.syncFooterConnection(this.lastView);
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

  dispose(): void {
    if (this.toastTimer !== undefined) {
      clearTimeout(this.toastTimer);
      this.toastTimer = undefined;
    }
    this.unsubscribeLanguage();
    this.sessionSwitcher.dispose();
    this.cockpit?.dispose();
    this.cockpit = null;
  }

  /** Reset conversation-scoped graph/star transient state (session switch). */
  resetTransient(): void {
    this.cockpit?.resetTransient();
  }

  update(view: SidePanelView): void {
    this.lastView = view;
    this.onRetry = view.onRetry;
    this.onReconnect = view.onReconnect;
    const hostMode: UiMode = view.hostMode === "sidecar" ? "sidecar" : "standalone";
    const isSidecar = hostMode === "sidecar";
    this.shell.dataset.hostMode = hostMode;
    this.shell.classList.toggle("is-sidecar", isSidecar);
    this.topbar.hidden = isSidecar;
    this.syncMessages(view);
    this.syncCockpit(view);
    this.syncTopbar(view);
    this.syncFooterConnection(view);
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
    const showMigration = Boolean(
      (update &&
        update.installSource === "github" &&
        (update.marketplaceId || update.marketplaceUrl)) ||
        this.migrationStep === "ready",
    );

    const bannerParts: string[] = [];
    if (isCritical && update?.latestVersion) {
      const version = update.latestVersion;
      const summary = update.summary || t("update.defaultSummary");
      const upgradeBody = this.upgradedVersion
        ? `<div class="side-update-reload" data-update-reload>${escapeHtml(t("update.reloadRequired", { version: this.upgradedVersion }))}</div>`
        : `<div class="side-update-actions">
            ${
              update.canSelfUpgrade
                ? `<button class="gi-btn side-update-primary" type="button" data-update-upgrade${this.upgradeBusy ? " disabled" : ""}>${escapeHtml(this.upgradeBusy ? t("update.upgrading") : t("update.upgradeNow"))}</button>`
                : ""
            }
            <button class="gi-btn quiet" type="button" data-update-copy>${escapeHtml(t("update.copyCommand"))}</button>
          </div>`;
      bannerParts.push(
        `<section class="side-update-critical" data-update-critical-banner role="alert">
          <div class="side-update-critical-head">
            <strong class="side-update-critical-title">${escapeHtml(t("update.criticalTitle", { version }))}</strong>
          </div>
          <p class="side-update-summary">${escapeHtml(summary)}</p>
          ${upgradeBody}
        </section>`,
      );
    }

    if (showMigration) {
      let migrationBody = "";
      if (this.migrationStep === "ready" && this.migrationResult) {
        migrationBody = `
          <p class="side-update-summary">${escapeHtml(t("update.migration.readyTitle"))}</p>
          <div class="side-update-actions">
            <a class="gi-btn side-update-primary" data-migration-deeplink href="${escapeHtml(this.migrationResult.deepLink)}">${escapeHtml(t("update.migration.openLink"))}</a>
            <button class="gi-btn quiet" type="button" data-migration-copy-cli>${escapeHtml(t("update.migration.copyCli"))}</button>
          </div>
          <code class="side-update-cmd mono" data-migration-cli>${escapeHtml(this.migrationResult.cliCommand)}</code>`;
      } else if (this.migrationStep === "confirm" || this.migrationStep === "busy") {
        const busy = this.migrationStep === "busy";
        migrationBody = `
          <p class="side-update-summary">${escapeHtml(t("update.migration.confirmHint"))}</p>
          <div class="side-update-actions">
            <button class="gi-btn side-update-primary" type="button" data-migration-confirm${busy ? " disabled" : ""}>${escapeHtml(busy ? t("update.migration.working") : t("update.migration.confirm"))}</button>
            <button class="gi-btn quiet" type="button" data-migration-cancel${busy ? " disabled" : ""}>${escapeHtml(t("common.cancel"))}</button>
          </div>`;
      } else {
        migrationBody = `
          <p class="side-update-summary">${escapeHtml(t("update.migration.body"))}</p>
          <div class="side-update-actions">
            <button class="gi-btn quiet" type="button" data-migration-start>${escapeHtml(t("update.migration.start"))}</button>
          </div>`;
      }
      bannerParts.push(
        `<section class="side-migration-card" data-marketplace-migration>
          <strong class="side-migration-title">${escapeHtml(t("update.migration.title"))}</strong>
          ${migrationBody}
        </section>`,
      );
    }

    const bannersHtml = bannerParts.join("");
    if (this.updateBanners.innerHTML !== bannersHtml) {
      this.updateBanners.innerHTML = bannersHtml;
    }
    this.updateBanners.hidden = bannerParts.length === 0;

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
      const version = update.latestVersion || this.upgradedVersion;
      const summary = update.summary || t("update.defaultSummary");
      const panelHtml = `<div class="side-update-panel-head">
          <strong class="side-update-panel-title">${escapeHtml(t("update.title", { version }))}</strong>
          <button class="side-update-panel-close" type="button" data-update-panel-close aria-label="${escapeHtml(t("common.close"))}">×</button>
        </div>
        <p class="side-update-summary">${escapeHtml(summary)}</p>
        ${
          this.upgradedVersion
            ? `<div class="side-update-reload" data-update-reload>${escapeHtml(t("update.reloadRequired", { version: this.upgradedVersion }))}</div>`
            : `<div class="side-update-actions">
                ${
                  update.canSelfUpgrade
                    ? `<button class="gi-btn side-update-primary" type="button" data-update-upgrade${this.upgradeBusy ? " disabled" : ""}>${escapeHtml(this.upgradeBusy ? t("update.upgrading") : t("update.upgradeNow"))}</button>`
                    : ""
                }
                <button class="gi-btn quiet" type="button" data-update-copy>${escapeHtml(t("update.copyCommand"))}</button>
                <button class="gi-btn quiet" type="button" data-update-dismiss>${escapeHtml(t("update.skipVersion"))}</button>
              </div>`
        }`;
      if (this.updatePanel.innerHTML !== panelHtml) {
        this.updatePanel.innerHTML = panelHtml;
      }
      this.updatePanel.hidden = false;
    } else {
      if (this.updatePanel.innerHTML !== "") this.updatePanel.innerHTML = "";
      this.updatePanel.hidden = true;
    }
  }

  private async onUpdateActionClick(event: Event): Promise<void> {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const update = this.lastView?.cockpitState?.update ?? null;

    if (target.closest("[data-update-panel-close]")) {
      this.updatePanelOpen = false;
      if (this.lastView) this.syncUpdates(this.lastView);
      return;
    }

    if (target.closest("[data-update-copy]")) {
      const command = update?.upgradeCommand?.trim() || "";
      if (!command) return;
      const copied = await copyText(command);
      this.showToast(
        copied ? t("update.commandCopied") : t("update.copyFailed"),
        copied ? "success" : "info",
      );
      return;
    }

    if (target.closest("[data-update-dismiss]")) {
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
      return;
    }

    if (target.closest("[data-update-upgrade]")) {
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
      return;
    }

    if (target.closest("[data-migration-start]")) {
      this.migrationStep = "confirm";
      if (this.lastView) this.syncUpdates(this.lastView);
      return;
    }

    if (target.closest("[data-migration-cancel]")) {
      this.migrationStep = "idle";
      if (this.lastView) this.syncUpdates(this.lastView);
      return;
    }

    if (target.closest("[data-migration-confirm]")) {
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
      return;
    }

    if (target.closest("[data-migration-copy-cli]")) {
      const cli = this.migrationResult?.cliCommand ?? "";
      if (!cli) return;
      const copied = await copyText(cli);
      this.showToast(
        copied ? t("update.migration.cliCopied") : t("update.copyFailed"),
        copied ? "success" : "info",
      );
    }
  }

  /* ---------------------------- top bar & footer ---------------------------- */

  private syncTopbar(view: SidePanelView): void {
    this.sessionSelectHandler = view.onSelectConversation;
    const state = view.cockpitState;
    const conversationId = state?.session.conversationId?.trim() || "";
    const unbound = state?.session.unbound === true || !conversationId;
    this.sessionSwitcher.update({
      title: state?.session.title?.trim() || t("app.session"),
      activeConversationId: view.activeConversationId ?? "",
      recentSessions: enrichRecentSessions(state?.session.recentSessions ?? [], state),
      currentProjectRoot:
        state?.projectRoot ?? view.projectRoot ?? view.activeProject.projectRoot ?? null,
      unbound: state?.session.unbound === true,
    });
    const canToggle =
      !unbound &&
      typeof this.cockpitAdapter?.setSessionOrchestrationMode === "function";
    this.sessionModeBtn.hidden = !canToggle;
    if (canToggle) {
      const enabled = state?.session.orchestrationEnabled === true;
      this.sessionModeBtn.classList.toggle("is-active", enabled);
      this.sessionModeBtn.setAttribute("aria-checked", String(enabled));
      this.sessionModeBtn.disabled = this.sessionModeBusy;
      const label = enabled ? t("session.mode.active") : t("session.mode.standby");
      if (this.sessionModeBtn.textContent !== label) {
        this.sessionModeBtn.textContent = label;
      }
      const tip = enabled
        ? t("session.mode.activeHint")
        : t("session.mode.standbyHint");
      this.sessionModeBtn.title = tip;
      this.sessionModeBtn.setAttribute("aria-label", tip);
    }
  }

  private syncFooterConnection(view: SidePanelView): void {
    const status: EventStreamStatus = view.connectionStatus ?? "connected";
    const degraded =
      status === "reconnecting" || status === "disconnected";
    this.reconnectBtn.hidden = !degraded;
    if (!degraded) return;
    this.reconnectBtn.dataset.connStatus = status;
    this.reconnectBtn.classList.toggle("is-reconnecting", status === "reconnecting");
    this.reconnectBtn.classList.toggle("is-disconnected", status === "disconnected");
    const tip =
      status === "reconnecting"
        ? t("connection.reconnecting")
        : t("connection.disconnected");
    this.reconnectBtn.title = tip;
    this.reconnectBtn.setAttribute("aria-label", `${tip} · ${t("connection.refreshNow")}`);
    const html = `<span class="side-conn-dot" aria-hidden="true"></span><span>${escapeHtml(t("connection.refreshNow"))}</span>`;
    if (this.reconnectBtn.innerHTML !== html) this.reconnectBtn.innerHTML = html;
  }

  private async toggleSessionMode(): Promise<void> {
    const adapter = this.cockpitAdapter;
    const state = this.lastView?.cockpitState;
    const conversationId = state?.session.conversationId?.trim() || "";
    if (
      this.sessionModeBusy ||
      !conversationId ||
      state?.session.unbound === true ||
      typeof adapter?.setSessionOrchestrationMode !== "function"
    ) {
      return;
    }
    const nextEnabled = state?.session.orchestrationEnabled !== true;
    this.sessionModeBusy = true;
    this.sessionModeBtn.disabled = true;
    this.sessionModeBtn.classList.toggle("is-active", nextEnabled);
    this.sessionModeBtn.setAttribute("aria-checked", String(nextEnabled));
    this.sessionModeBtn.textContent = nextEnabled
      ? t("session.mode.active")
      : t("session.mode.standby");
    try {
      await adapter.setSessionOrchestrationMode(conversationId, nextEnabled);
    } catch {
      // Refresh will restore authoritative state if the call fails.
    } finally {
      this.sessionModeBusy = false;
      this.sessionModeBtn.disabled = false;
      if (this.lastView) this.syncTopbar(this.lastView);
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
    const retry = view.toolError && view.onRetry
      ? ` <button class="canvas-retry" type="button" data-side-retry>${escapeHtml(t("common.retry"))}</button>`
      : "";
    const html = view.toolError
      ? `<div class="canvas-banner danger" role="alert">${escapeHtml(view.toolError)}${retry}</div>`
      : "";
    if (this.messages.innerHTML !== html) this.messages.innerHTML = html;
    this.messages.hidden = !view.toolError;
  }
}
