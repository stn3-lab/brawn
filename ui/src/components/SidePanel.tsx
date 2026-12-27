/** @jsxImportSource preact */
/**
 * Pure Preact single-root Side Panel (`<SidePanel />`).
 *
 * Owns the topbar session switcher, `<CockpitView />`, overlay banners & inline
 * update panel, 3-zone bottom footer (Reconnect / Session Mode capsule / Update
 * pill + Settings gear), unified fixed-position toast, and live reactive
 * language updates via `useLanguage()`.
 */

import { render, type VNode } from "preact";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  resolveHostCapabilities,
  resolveHostId,
  type CockpitAdapter,
  type CockpitRecentSession,
  type CockpitState,
  type CockpitUpdate,
} from "../cockpit/cockpitContract";
import {
  copyText,
  type EventStreamStatus,
  type UiMode,
} from "../cockpit/httpClient";
import { t } from "../i18n";
import {
  BRAIN_BOOT_DURATION_SEC,
  BRAIN_REDUCED_TRANSITION_SEC,
} from "../orbFamily";
import { SessionSwitcher } from "./CockpitChrome";
import { CockpitView } from "./CockpitView";
import {
  SidePanelErrorBanner,
  SidePanelReconnectButton,
  SidePanelSessionModeToggle,
  SidePanelUpdateBanners,
  SidePanelUpdatePanel,
  type MigrationResult,
  type MigrationStep,
} from "./SidePanelOverlays";
import { useLanguage } from "./useLanguage";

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

export interface SidePanelProps {
  view: SidePanelView;
  /** Increment to reset conversation-scoped transient state across session switches. */
  resetNonce?: number;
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
    return (
      typeof window !== "undefined" &&
      window.sessionStorage?.getItem(MIGRATION_DISMISS_STORAGE_KEY) === "1"
    );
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
    (node) =>
      node.id !== "brain" && (node.tone === "run" || node.tone === "verify"),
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
  return !(["dsh", "claude", "codex", "agy"] as const).every((name) =>
    disabled.has(name),
  );
}

const adapterIds = new WeakMap<CockpitAdapter, number>();
let nextAdapterId = 1;
function adapterKeyOf(adapter: CockpitAdapter | undefined): number {
  if (!adapter) return 0;
  let id = adapterIds.get(adapter);
  if (id === undefined) {
    id = nextAdapterId++;
    adapterIds.set(adapter, id);
  }
  return id;
}

export function SidePanel({ view, resetNonce = 0 }: SidePanelProps): VNode {
  const lang = useLanguage();

  const mountedRef = useRef(true);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const capsuleRevealTimerRef = useRef<
    ReturnType<typeof setTimeout> | undefined
  >(undefined);
  const lastModeRef = useRef<{ convId: string; enabled: boolean | null }>({
    convId: "",
    enabled: null,
  });
  const prevResetNonceRef = useRef(resetNonce);
  const lastNoticeRef = useRef("");
  const pendingNoticeRef = useRef<{
    message: string;
    kind: "info" | "success" | "danger";
  } | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [orchestrationBusy, setOrchestrationBusy] = useState(false);
  const [orchestrationOptimistic, setOrchestrationOptimistic] = useState<{
    convId: string;
    enabled: boolean;
  } | null>(null);
  const [committedMode, setCommittedMode] = useState<{
    convId: string;
    enabled: boolean;
    forState: CockpitState;
  } | null>(null);
  const [capsuleRevealPending, setCapsuleRevealPending] = useState(false);
  const [capsuleRevealing, setCapsuleRevealing] = useState(false);
  const [capsuleStandbyHoverSuppressed, setCapsuleStandbyHoverSuppressed] =
    useState(false);
  const [updatePanelOpen, setUpdatePanelOpen] = useState(false);
  const [upgradeBusy, setUpgradeBusy] = useState(false);
  const [upgradedVersion, setUpgradedVersion] = useState("");
  const [migrationDismissed, setMigrationDismissed] = useState(() =>
    readMigrationDismissed(),
  );
  const [migrationStep, setMigrationStep] = useState<MigrationStep>("idle");
  const [migrationResult, setMigrationResult] =
    useState<MigrationResult | null>(null);
  const [toast, setToast] = useState<{
    message: string;
    kind: "info" | "success" | "danger";
    visible: boolean;
  }>({
    message: "",
    kind: "info",
    visible: false,
  });

  const clearCapsuleRevealTimer = useCallback(() => {
    if (capsuleRevealTimerRef.current !== undefined) {
      clearTimeout(capsuleRevealTimerRef.current);
      capsuleRevealTimerRef.current = undefined;
    }
  }, []);

  const showToast = useCallback(
    (message: string, kind: "info" | "success" | "danger" = "info") => {
      if (!message || !mountedRef.current) return;
      pendingNoticeRef.current = null;
      setToast({ message, kind, visible: true });
      if (toastTimerRef.current !== undefined) {
        clearTimeout(toastTimerRef.current);
      }
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = undefined;
        if (mountedRef.current) {
          setToast((prev) => ({ ...prev, visible: false }));
        }
      }, 2600);
    },
    [],
  );

  // Detect new `view.notice` synchronously so toast renders on the same commit.
  if (view.notice) {
    if (view.notice !== lastNoticeRef.current) {
      lastNoticeRef.current = view.notice;
      pendingNoticeRef.current = {
        message: view.notice,
        kind: view.noticeKind,
      };
    }
  } else {
    lastNoticeRef.current = "";
  }

  const activeToast = pendingNoticeRef.current
    ? {
        message: pendingNoticeRef.current.message,
        kind: pendingNoticeRef.current.kind,
        visible: true,
      }
    : toast;

  // Flush pending `view.notice` into state + start its 2600ms auto-hide timer.
  useLayoutEffect(() => {
    const pending = pendingNoticeRef.current;
    if (!pending) return;
    showToast(pending.message, pending.kind);
  }, [view.notice, view.noticeKind, showToast]);

  // Unmount cleanup.
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current !== undefined) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = undefined;
      }
      clearCapsuleRevealTimer();
    };
  }, [clearCapsuleRevealTimer]);

  // Reset transient state on explicit session switch (`resetNonce`).
  useLayoutEffect(() => {
    if (prevResetNonceRef.current === resetNonce) return;
    prevResetNonceRef.current = resetNonce;
    clearCapsuleRevealTimer();
    setOrchestrationOptimistic(null);
    setCommittedMode(null);
    setCapsuleRevealPending(false);
    setCapsuleRevealing(false);
    setCapsuleStandbyHoverSuppressed(false);
    lastModeRef.current = { convId: "", enabled: null };
  }, [resetNonce, clearCapsuleRevealTimer]);

  const rawState = view.cockpitState ?? null;
  const adapter = view.cockpitAdapter;
  const hasCockpit = Boolean(adapter && rawState);
  const incomingConvId = rawState?.session.conversationId?.trim() || "";

  // Drop stale optimistic/committed overrides when conversation changes.
  const activeOptimistic =
    orchestrationOptimistic &&
    incomingConvId !== "" &&
    orchestrationOptimistic.convId === incomingConvId
      ? orchestrationOptimistic
      : null;
  const activeCommitted =
    committedMode &&
    rawState !== null &&
    committedMode.forState === rawState &&
    committedMode.convId === incomingConvId
      ? committedMode
      : null;

  const effectiveOrchestrationEnabled =
    activeOptimistic !== null
      ? activeOptimistic.enabled
      : activeCommitted !== null
        ? activeCommitted.enabled
        : rawState?.session.orchestrationEnabled;

  const effectiveCockpitState: CockpitState | null =
    rawState &&
    effectiveOrchestrationEnabled !== undefined &&
    effectiveOrchestrationEnabled !== rawState.session.orchestrationEnabled
      ? {
          ...rawState,
          session: {
            ...rawState.session,
            orchestrationEnabled: effectiveOrchestrationEnabled,
          },
        }
      : rawState;

  const unbound =
    effectiveCockpitState?.session.unbound === true || !incomingConvId;
  const modeVisible =
    Boolean(effectiveCockpitState) &&
    !unbound &&
    typeof adapter?.setSessionOrchestrationMode === "function";
  const modeEnabled = effectiveOrchestrationEnabled === true;

  const scheduleCapsuleReveal = useCallback(() => {
    clearCapsuleRevealTimer();
    setCapsuleRevealPending(true);
    setCapsuleRevealing(false);
    const delayMs = Math.round(
      (prefersReducedMotion()
        ? BRAIN_REDUCED_TRANSITION_SEC
        : BRAIN_BOOT_DURATION_SEC) * 1000,
    );
    capsuleRevealTimerRef.current = setTimeout(() => {
      capsuleRevealTimerRef.current = undefined;
      if (!mountedRef.current) return;
      setCapsuleRevealPending(false);
      setCapsuleRevealing(true);
    }, delayMs);
  }, [clearCapsuleRevealTimer]);

  // Synchronize choreographed reveal state across session switches and external polls.
  useLayoutEffect(() => {
    if (!modeVisible || !incomingConvId) {
      clearCapsuleRevealTimer();
      setCapsuleRevealPending(false);
      setCapsuleRevealing(false);
      setCapsuleStandbyHoverSuppressed(false);
      lastModeRef.current = { convId: "", enabled: null };
      return;
    }

    const sameSession = lastModeRef.current.convId === incomingConvId;
    const prevEnabled = sameSession ? lastModeRef.current.enabled : null;
    lastModeRef.current = { convId: incomingConvId, enabled: modeEnabled };

    if (!modeEnabled) {
      clearCapsuleRevealTimer();
      setCapsuleRevealPending(false);
      setCapsuleRevealing(false);
      if (!sameSession) {
        setCapsuleStandbyHoverSuppressed(false);
      }
      return;
    }

    setCapsuleStandbyHoverSuppressed(false);

    if (sameSession && prevEnabled === false) {
      scheduleCapsuleReveal();
    } else if (!sameSession) {
      clearCapsuleRevealTimer();
      setCapsuleRevealPending(false);
      setCapsuleRevealing(false);
    }
  }, [
    incomingConvId,
    modeVisible,
    modeEnabled,
    clearCapsuleRevealTimer,
    scheduleCapsuleReveal,
  ]);

  const busyRef = useRef({
    orchestrationBusy,
    capsuleRevealPending,
    effectiveOrchestrationEnabled,
  });
  busyRef.current = {
    orchestrationBusy,
    capsuleRevealPending,
    effectiveOrchestrationEnabled,
  };

  const handleSessionModeToggle = useCallback(
    async (desiredEnabled?: boolean, fromCapsule = false): Promise<void> => {
      const currentView = viewRef.current;
      const state = currentView.cockpitState;
      const currentAdapter = currentView.cockpitAdapter;
      const conversationId = state?.session.conversationId?.trim() || "";
      if (
        busyRef.current.orchestrationBusy ||
        busyRef.current.capsuleRevealPending ||
        !state ||
        state.session.unbound === true ||
        !conversationId ||
        typeof currentAdapter?.setSessionOrchestrationMode !== "function"
      ) {
        return;
      }
      const currentEnabled =
        busyRef.current.effectiveOrchestrationEnabled === true;
      const nextEnabled = desiredEnabled ?? !currentEnabled;
      if (nextEnabled === currentEnabled) return;
      if (nextEnabled && !hasEnabledAvailableAgent(state)) {
        showToast(t("session.mode.noEnabledAgentsToast"), "info");
        return;
      }

      setOrchestrationBusy(true);
      setOrchestrationOptimistic({
        convId: conversationId,
        enabled: nextEnabled,
      });
      setCapsuleStandbyHoverSuppressed(fromCapsule && !nextEnabled);

      if (nextEnabled) {
        lastModeRef.current = { convId: conversationId, enabled: true };
        scheduleCapsuleReveal();
      } else {
        lastModeRef.current = { convId: conversationId, enabled: false };
        clearCapsuleRevealTimer();
        setCapsuleRevealPending(false);
        setCapsuleRevealing(false);
      }

      try {
        await currentAdapter.setSessionOrchestrationMode(
          conversationId,
          nextEnabled,
        );
        if (!mountedRef.current) return;
        const latestState = viewRef.current.cockpitState;
        if (
          latestState &&
          latestState.session.conversationId?.trim() === conversationId
        ) {
          setCommittedMode({
            convId: conversationId,
            enabled: nextEnabled,
            forState: latestState,
          });
        }
      } catch (error) {
        if (!mountedRef.current) return;
        clearCapsuleRevealTimer();
        setCapsuleRevealPending(false);
        setCapsuleRevealing(false);
        setOrchestrationOptimistic(null);
        lastModeRef.current = { convId: conversationId, enabled: !nextEnabled };
        const latestState = viewRef.current.cockpitState;
        if (
          latestState &&
          latestState.session.conversationId?.trim() === conversationId
        ) {
          setCommittedMode({
            convId: conversationId,
            enabled: !nextEnabled,
            forState: latestState,
          });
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
          showToast(t("session.mode.noEnabledAgentsToast"), "info");
        }
      } finally {
        if (mountedRef.current) {
          setOrchestrationBusy(false);
          setOrchestrationOptimistic(null);
        }
      }
    },
    [clearCapsuleRevealTimer, scheduleCapsuleReveal, showToast],
  );

  // Updates & Marketplace migration
  const hostId = resolveHostId(effectiveCockpitState);
  const hostCaps = resolveHostCapabilities(
    effectiveCockpitState?.hostCapabilities,
    hostId,
  );
  const update: CockpitUpdate | null = effectiveCockpitState?.update ?? null;
  const isCritical = Boolean(
    update &&
      update.available &&
      update.urgency === "critical" &&
      update.latestVersion,
  );
  const isNormalAvailable = Boolean(
    update &&
      update.available &&
      update.urgency !== "critical" &&
      !update.dismissed &&
      update.latestVersion,
  );
  const migrationAllowed = hostId === "agy" && hostCaps.supportsSidecar;
  const showMigration =
    migrationAllowed &&
    !migrationDismissed &&
    Boolean(
      (update &&
        update.installSource === "github" &&
        (update.marketplaceId || update.marketplaceUrl)) ||
        migrationStep === "ready",
    );
  const showUpdateBanners =
    (isCritical && Boolean(update?.latestVersion)) || showMigration;
  const showPill = isNormalAvailable && Boolean(update?.latestVersion);
  const effectiveUpdatePanelOpen =
    updatePanelOpen &&
    ((isNormalAvailable && Boolean(update?.latestVersion)) ||
      (!isCritical && Boolean(upgradedVersion)));
  const showInlinePanel = effectiveUpdatePanelOpen && Boolean(update);

  useLayoutEffect(() => {
    if (!showPill && !upgradedVersion && updatePanelOpen) {
      setUpdatePanelOpen(false);
    }
  }, [showPill, upgradedVersion, updatePanelOpen]);

  const handleCopyUpdateCommand = async (): Promise<void> => {
    const command = update?.upgradeCommand?.trim() || "";
    if (!command) return;
    const copied = await copyText(command);
    showToast(
      copied ? t("update.commandCopied") : t("update.copyFailed"),
      copied ? "success" : "info",
    );
  };

  const handleDismissUpdate = async (): Promise<void> => {
    const version = update?.latestVersion?.trim() || "";
    if (!version || typeof adapter?.dismissUpdate !== "function") return;
    try {
      await adapter.dismissUpdate(version);
      if (!mountedRef.current) return;
      setUpdatePanelOpen(false);
      showToast(t("update.skippedToast", { version }), "info");
    } catch {
      showToast(t("main.requestFailed"), "danger");
    }
  };

  const handleUpgrade = async (): Promise<void> => {
    if (upgradeBusy || typeof adapter?.selfUpgrade !== "function") return;
    setUpgradeBusy(true);
    try {
      const result = await adapter.selfUpgrade();
      if (mountedRef.current && result.ok) {
        setUpgradedVersion(result.version || update?.latestVersion || "");
      }
    } finally {
      if (mountedRef.current) setUpgradeBusy(false);
    }
  };

  const handleMigrationDismiss = (): void => {
    setMigrationDismissed(true);
    setMigrationStep("idle");
    writeMigrationDismissed();
  };

  const handleMigrationConfirm = async (): Promise<void> => {
    if (
      migrationStep === "busy" ||
      typeof adapter?.prepareMarketplaceMigration !== "function"
    ) {
      return;
    }
    setMigrationStep("busy");
    try {
      const result = await adapter.prepareMarketplaceMigration(
        update?.marketplaceId ?? null,
      );
      if (!mountedRef.current) return;
      if (result.ok && result.deepLink && result.cliCommand) {
        setMigrationStep("ready");
        setMigrationResult({
          deepLink: result.deepLink,
          cliCommand: result.cliCommand,
        });
      } else {
        setMigrationStep("idle");
      }
    } catch {
      if (mountedRef.current) setMigrationStep("idle");
    }
  };

  const handleMigrationCopyCli = async (): Promise<void> => {
    const cli = migrationResult?.cliCommand ?? "";
    if (!cli) return;
    const copied = await copyText(cli);
    showToast(
      copied ? t("update.migration.cliCopied") : t("update.copyFailed"),
      copied ? "success" : "info",
    );
  };

  const hostMode: UiMode =
    view.hostMode === "sidecar" ? "sidecar" : "standalone";
  const isSidecar = hostMode === "sidecar";
  const panelRoot = view.projectRoot ?? view.activeProject.projectRoot ?? null;
  const pillLabel =
    showPill && update?.latestVersion
      ? t("update.pill", { version: update.latestVersion })
      : "";
  const pillTitle =
    showPill && update?.latestVersion
      ? t("update.pillTitle", { version: update.latestVersion })
      : undefined;

  return (
    <div
      class={`side-shell${isSidecar ? " is-sidecar" : ""}${hasCockpit ? " is-cockpit-only" : ""}${showInlinePanel ? " is-update-panel-open" : ""}`}
      data-side-view="overview"
      data-top-tab="flow"
      data-host-mode={hostMode}
      data-ui-language={lang}
    >
      <header class="side-topbar" data-side-topbar="" hidden={isSidecar}>
        <div
          class="side-session"
          data-session-switcher=""
          data-session-title=""
          hidden={isSidecar}
        >
          <SessionSwitcher
            title={
              effectiveCockpitState?.session.title?.trim() || t("app.session")
            }
            activeConversationId={view.activeConversationId ?? ""}
            recentSessions={enrichRecentSessions(
              effectiveCockpitState?.session.recentSessions ?? [],
              effectiveCockpitState,
            )}
            currentProjectRoot={
              effectiveCockpitState?.projectRoot ??
              view.projectRoot ??
              view.activeProject.projectRoot ??
              null
            }
            unbound={effectiveCockpitState?.session.unbound === true}
            onSelect={(conversationId, projectRoot) =>
              view.onSelectConversation?.(conversationId, projectRoot)
            }
          />
        </div>
      </header>

      <div class="side-body" data-side-body="" data-tab="flow">
        <div
          class="side-error-slot"
          data-side-messages=""
          hidden={!view.toolError}
        >
          {view.toolError ? (
            <SidePanelErrorBanner
              toolError={view.toolError}
              onRetry={view.onRetry}
            />
          ) : null}
        </div>

        <div
          class="side-update-banners"
          data-side-update-banners=""
          hidden={!showUpdateBanners}
        >
          {showUpdateBanners ? (
            <SidePanelUpdateBanners
              update={update}
              hostId={hostId}
              supportsSidecar={hostCaps.supportsSidecar}
              isCritical={isCritical}
              showMigration={showMigration}
              upgradedVersion={upgradedVersion}
              upgradeBusy={upgradeBusy}
              migrationStep={migrationStep}
              migrationResult={migrationResult}
              onUpgrade={() => void handleUpgrade()}
              onCopyCommand={() => void handleCopyUpdateCommand()}
              onMigrationDismiss={handleMigrationDismiss}
              onMigrationStart={() => setMigrationStep("confirm")}
              onMigrationConfirm={() => void handleMigrationConfirm()}
              onMigrationCancel={() => setMigrationStep("idle")}
              onMigrationCopyCli={() => void handleMigrationCopyCli()}
            />
          ) : null}
        </div>

        <section
          class="side-cockpit"
          data-side-cockpit=""
          aria-label={t("side.detail.cockpitAria")}
          hidden={!hasCockpit}
        >
          {hasCockpit && adapter && effectiveCockpitState ? (
            <CockpitView
              key={adapterKeyOf(adapter)}
              mode="embedded"
              adapter={adapter}
              state={effectiveCockpitState}
              manualPolling={true}
              pollMs={45_000}
              projectRoot={panelRoot}
              settingsOpen={settingsOpen}
              resetNonce={resetNonce}
              hostCanMessage={view.hostCanMessage}
              onSettingsOpenChange={setSettingsOpen}
              notify={(message) => showToast(message)}
              onSelectConversation={(conversationId, root) =>
                view.onSelectConversation?.(conversationId, root)
              }
              onOpenSettings={() => setSettingsOpen(true)}
              onActivateOrchestration={
                typeof adapter.setSessionOrchestrationMode === "function"
                  ? () => void handleSessionModeToggle(true)
                  : undefined
              }
            />
          ) : null}
        </section>

        <div
          class="side-loading"
          data-side-loading=""
          hidden={hasCockpit || Boolean(view.toolError)}
        >
          {t("common.loading")}
        </div>
      </div>

      <div
        class="side-update-panel"
        data-update-panel=""
        hidden={!showInlinePanel}
      >
        {showInlinePanel && update ? (
          <SidePanelUpdatePanel
            update={update}
            hostId={hostId}
            supportsSidecar={hostCaps.supportsSidecar}
            upgradedVersion={upgradedVersion}
            upgradeBusy={upgradeBusy}
            onClose={() => setUpdatePanelOpen(false)}
            onUpgrade={() => void handleUpgrade()}
            onCopyCommand={() => void handleCopyUpdateCommand()}
            onDismiss={() => void handleDismissUpdate()}
          />
        ) : null}
      </div>

      <footer class="side-footer" data-side-footer="">
        <div class="side-footer-left" data-side-footer-left="">
          <SidePanelReconnectButton
            status={view.connectionStatus ?? "connected"}
            onReconnect={() => view.onReconnect?.()}
          />
        </div>
        <div class="side-footer-center" data-side-footer-center="">
          <SidePanelSessionModeToggle
            visible={modeVisible}
            enabled={modeEnabled}
            busy={orchestrationBusy}
            hostId={hostId}
            revealPending={capsuleRevealPending}
            revealing={capsuleRevealing}
            suppressStandbyHover={capsuleStandbyHoverSuppressed}
            onClearStandbyHoverSuppress={() =>
              setCapsuleStandbyHoverSuppressed(false)
            }
            onToggle={() => void handleSessionModeToggle(undefined, true)}
          />
        </div>
        <div class="side-footer-right" data-side-footer-right="">
          <button
            class={`side-update-pill mono${effectiveUpdatePanelOpen ? " is-open" : ""}`}
            type="button"
            data-update-pill=""
            hidden={!showPill}
            title={pillTitle}
            aria-label={pillTitle}
            aria-expanded={
              showPill ? (effectiveUpdatePanelOpen ? "true" : "false") : undefined
            }
            onClick={() => setUpdatePanelOpen((open) => !open)}
          >
            {pillLabel}
          </button>
          <button
            class={`side-gear${settingsOpen ? " is-open" : ""}`}
            type="button"
            data-side-settings=""
            hidden={!hasCockpit}
            aria-label={t("view.settings")}
            title={t("view.settings")}
            aria-expanded={settingsOpen ? "true" : "false"}
            onClick={() => {
              if (!adapter) return;
              setSettingsOpen((open) => !open);
            }}
          >
            <svg
              class="side-gear-icon"
              viewBox="0 0 24 24"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M4 6h4M14 6h6M4 12h9M18 12h2M4 18h2M12 18h8" />
              <circle cx="11" cy="6" r="2" />
              <circle cx="15.5" cy="12" r="2" />
              <circle cx="9" cy="18" r="2" />
            </svg>
          </button>
        </div>
      </footer>

      <div
        class="gi-toast"
        data-side-toast=""
        data-kind={activeToast.kind}
        data-toast-position={showInlinePanel ? "top" : "bottom"}
        role="status"
        aria-live="polite"
        hidden={!activeToast.visible}
      >
        {activeToast.message}
      </div>
    </div>
  );
}

/** Single-root Preact mount helper for `#app`. */
export function renderSidePanelRoot(
  view: SidePanelView,
  resetNonce: number,
  container?: HTMLElement | null,
): void {
  const target =
    container ??
    (typeof document !== "undefined"
      ? document.getElementById("app")
      : null);
  if (!target) {
    throw new Error("Missing #app root");
  }
  render(<SidePanel view={view} resetNonce={resetNonce} />, target);
}
