/** @jsxImportSource preact */
/**
 * Pure Preact CockpitView component.
 *
 * Composes:
 *   1. DualBarScorecard (equal-scale dual-bar scorecard)
 *   2. Star Map (MiniTopology mounted inside a clean Preact ref host until Track 2B)
 *   3. Inline collapsible GitGraphView accordion
 *   4. Slide-over SettingsView overlay
 */

import type { VNode } from "preact";
export { h, render, type ComponentChild } from "preact";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  getLanguage,
  onLanguageChange,
  setLanguage,
  storeLanguage,
  t,
  type UiLanguage,
} from "../i18n";
import { mountOrbs } from "../orbs";
import {
  emptyState,
  type CockpitAdapter,
  type CockpitState,
} from "../cockpit/cockpitContract";
import { MiniTopology } from "../cockpit/miniTopo";
import { CockpitShell } from "./CockpitChrome";
import { DualBarScorecard } from "./DualBarScorecard";
import {
  GitGraphView,
  type GitGraphRevealRequest,
} from "./GitGraphView";
import { SettingsGuard, SettingsView } from "./settings/SettingsView";

export { emptyState };

export type CockpitMode = "drawer" | "embedded";
export type CockpitPageView = "star" | "graph";

export const CONTEXT_DRAWER_DEFAULT_OPEN = false;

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

export interface CockpitViewProps {
  mode: CockpitMode;
  adapter: CockpitAdapter;
  state?: CockpitState | null;
  projectRoot?: string | null;
  settingsOpen?: boolean;
  onSettingsOpenChange?: (open: boolean) => void;
  /** Increment to reset conversation-scoped transient state (Star Map & Graph). */
  resetNonce?: number;
  pollMs?: number;
  manualPolling?: boolean;
  notify?: (message: string) => void;
  onSettingsChanged?: (patch: Record<string, unknown>) => void;
  onOpenSettings?: () => void;
  onActivateOrchestration?: () => void;
  onSelectConversation?: (
    conversationId: string | null,
    projectRoot?: string | null,
  ) => void;
}

export function CockpitView({
  mode,
  adapter,
  state: stateProp,
  projectRoot = null,
  settingsOpen: settingsOpenProp,
  onSettingsOpenChange,
  resetNonce = 0,
  pollMs = 45_000,
  manualPolling = false,
  notify,
  onSettingsChanged,
  onOpenSettings,
  onActivateOrchestration,
  onSelectConversation,
}: CockpitViewProps): VNode {
  const rootRef = useRef<HTMLDivElement>(null);
  const starHostRef = useRef<HTMLDivElement>(null);
  const starRef = useRef<MiniTopology | null>(null);
  const guardRef = useRef<SettingsGuard | null>(null);
  if (!guardRef.current) guardRef.current = new SettingsGuard();
  const guard = guardRef.current;

  const mountedRef = useRef(true);
  const pollingRef = useRef(false);
  const lastStatePropRef = useRef<CockpitState | null | undefined>(undefined);
  const localStateRef = useRef<CockpitState | null>(null);
  const lastLangSettingRef = useRef<UiLanguage | "">("");
  const displayedConvIdRef = useRef("");
  const sessionResetSeqRef = useRef(0);
  const prevStarResetKeyRef = useRef("");
  const revealNonceRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const [rev, setRev] = useState(0);
  const [polledState, setPolledState] = useState<CockpitState | null>(null);
  const [degraded, setDegraded] = useState(false);
  const [isNarrow, setIsNarrow] = useState(false);
  const [internalSettingsOpen, setInternalSettingsOpen] = useState(false);
  const [graphOpenState, setGraphOpenState] = useState<{
    open: boolean;
    token: string;
  }>({ open: true, token: "0:0" });
  const [revealRequest, setRevealRequest] =
    useState<GitGraphRevealRequest | null>(null);
  const [toastMessage, setToastMessage] = useState("");
  const [toastVisible, setToastVisible] = useState(false);

  const bump = useCallback(() => {
    if (mountedRef.current) setRev((n) => n + 1);
  }, []);

  // Reconcile incoming state prop synchronously so poll updates prune echoed optimistic fields.
  if (stateProp !== lastStatePropRef.current) {
    lastStatePropRef.current = stateProp;
    localStateRef.current = null;
    if (stateProp) {
      guard.guardState(stateProp);
    }
  }

  const rawState =
    localStateRef.current ?? stateProp ?? polledState ?? emptyState();
  const guardedState = guard.applyOnly(rawState) ?? rawState;
  const guardedStateRef = useRef(guardedState);
  guardedStateRef.current = guardedState;

  // Detect conversation transition synchronously so Execution Graph returns to expanded default.
  const nextConvId =
    guardedState.session.conversationId || guardedState.context.conversationId;
  if (
    displayedConvIdRef.current !== "" &&
    nextConvId !== "" &&
    nextConvId !== displayedConvIdRef.current
  ) {
    sessionResetSeqRef.current += 1;
  }
  if (nextConvId) displayedConvIdRef.current = nextConvId;

  const resetToken = `${sessionResetSeqRef.current}:${resetNonce}`;
  const graphOpen =
    graphOpenState.token === resetToken ? graphOpenState.open : true;
  const graphResetKey = sessionResetSeqRef.current * 100_000 + resetNonce;

  const resolvedLang = getLanguage();

  const settingsOpen =
    settingsOpenProp !== undefined ? settingsOpenProp : internalSettingsOpen;
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;

  const setSettingsOpen = useCallback(
    (open: boolean) => {
      if (settingsOpenProp === undefined) {
        setInternalSettingsOpen(open);
      }
      onSettingsOpenChange?.(open);
    },
    [settingsOpenProp, onSettingsOpenChange],
  );

  const showToast = useCallback(
    (message: string) => {
      if (!message) return;
      if (notify) {
        notify(message);
        return;
      }
      if (!mountedRef.current) return;
      setToastMessage(message);
      setToastVisible(true);
      if (toastTimerRef.current !== undefined) {
        clearTimeout(toastTimerRef.current);
      }
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = undefined;
        if (mountedRef.current) setToastVisible(false);
      }, 2400);
    },
    [notify],
  );

  const setGraphOpen = useCallback(
    (open: boolean) => {
      setGraphOpenState({ open, token: resetToken });
    },
    [resetToken],
  );

  const openGraph = useCallback(
    (nodeId?: string) => {
      if (!nodeId) {
        setGraphOpenState((prev) => {
          const currentOpen = prev.token === resetToken ? prev.open : true;
          return { open: !currentOpen, token: resetToken };
        });
        return;
      }
      setGraphOpenState({ open: true, token: resetToken });
      revealNonceRef.current += 1;
      setRevealRequest({ nodeId, nonce: revealNonceRef.current });
    },
    [resetToken],
  );

  const applyPendingAction = useCallback(
    async (action: "report" | "dismiss" | "hold", ids: readonly string[]) => {
      if (ids.length === 0) return;
      const method =
        action === "report"
          ? adapter.reportPending
          : action === "hold"
            ? adapter.holdPending
            : adapter.dismissPending;
      if (!method) throw new Error("pending action unavailable");
      await method.call(adapter, ids);
      const next = await adapter.fetchState();
      if (!mountedRef.current) return;
      if (next) {
        guard.guardState(next);
        localStateRef.current = next;
        bump();
      }
    },
    [adapter, guard, bump],
  );

  const handleSettingsChange = useCallback(
    (patch: Record<string, unknown>) => {
      const current = guardedStateRef.current;
      let nextSettings = current.settings;
      if ("sidebar_title_status" in patch) {
        nextSettings = {
          ...nextSettings,
          sidebarTitleStatus: patch.sidebar_title_status === true,
        };
      }
      if ("sidebar_title_style" in patch) {
        nextSettings = {
          ...nextSettings,
          sidebarTitleStyle:
            patch.sidebar_title_style === "symbols" ? "symbols" : "emoji",
        };
      }
      if ("auto_open_panel" in patch) {
        nextSettings = {
          ...nextSettings,
          autoOpenPanel: patch.auto_open_panel === true,
        };
      }
      if ("update_check_enabled" in patch) {
        nextSettings = {
          ...nextSettings,
          updateCheckEnabled: patch.update_check_enabled === true,
        };
      }
      if (
        "disabled_executors" in patch &&
        Array.isArray(patch.disabled_executors)
      ) {
        const disabled = patch.disabled_executors.filter(
          (name): name is "dsh" | "claude" | "codex" | "agy" =>
            name === "dsh" ||
            name === "claude" ||
            name === "codex" ||
            name === "agy",
        );
        nextSettings = { ...nextSettings, disabledExecutors: disabled };
      }
      localStateRef.current = { ...current, settings: nextSettings };
      bump();
      onSettingsChanged?.(patch);
    },
    [bump, onSettingsChanged],
  );

  // Keep fresh callback refs so MiniTopology mounts once per (adapter, mode).
  const callbacksRef = useRef({
    showToast,
    openGraph,
    applyPendingAction,
    onOpenSettings,
    onActivateOrchestration,
    setSettingsOpen,
  });
  callbacksRef.current = {
    showToast,
    openGraph,
    applyPendingAction,
    onOpenSettings,
    onActivateOrchestration,
    setSettingsOpen,
  };

  // Unmount-only lifecycle: language subscription and toast auto-hide timer.
  useLayoutEffect(() => {
    mountedRef.current = true;
    const unsubscribeLang = onLanguageChange(() => {
      if (mountedRef.current) setRev((n) => n + 1);
    });
    return () => {
      mountedRef.current = false;
      unsubscribeLang();
      if (toastTimerRef.current !== undefined) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = undefined;
      }
    };
  }, []);

  // Mount Star Map (MiniTopology) in a clean ref host & wire orbs.
  const hasActivateOrchestration = typeof onActivateOrchestration === "function";
  useLayoutEffect(() => {
    const starHost = starHostRef.current;
    const root = rootRef.current;
    if (starHost) {
      const star = new MiniTopology(starHost, {
        adapter,
        compact: mode === "embedded",
        showFooter: false,
        autoFocusHotspot: false,
        onNotify: (message) => callbacksRef.current.showToast(message),
        onOpenFull: (nodeId) => callbacksRef.current.openGraph(nodeId),
        onReportPending: (ids) =>
          callbacksRef.current.applyPendingAction("report", ids),
        onDismissPending: (ids) =>
          callbacksRef.current.applyPendingAction("dismiss", ids),
        onHoldPending: (ids) =>
          callbacksRef.current.applyPendingAction("hold", ids),
        onOpenSettings: () =>
          callbacksRef.current.onOpenSettings
            ? callbacksRef.current.onOpenSettings()
            : callbacksRef.current.setSettingsOpen(true),
        onActivateOrchestration: hasActivateOrchestration
          ? () => callbacksRef.current.onActivateOrchestration?.()
          : undefined,
      });
      starRef.current = star;
    }
    if (root) mountOrbs(root);
    return () => {
      starRef.current?.dispose();
      starRef.current = null;
    };
  }, [adapter, mode, hasActivateOrchestration]);

  // Apply authoritative/guarded language outside render so external listeners
  // (like SidePanel chrome sync) never re-enter Preact mid-render.
  useLayoutEffect(() => {
    const langSetting = guardedState.settings.language;
    setLanguage(langSetting);
    if (langSetting !== lastLangSettingRef.current) {
      lastLangSettingRef.current = langSetting;
      storeLanguage(langSetting);
    }
  }, [guardedState.settings.language]);

  // Keep Star Map synchronized synchronously on state/language/reset updates.
  useLayoutEffect(() => {
    if (prevStarResetKeyRef.current && prevStarResetKeyRef.current !== resetToken) {
      starRef.current?.resetTransient();
    }
    prevStarResetKeyRef.current = resetToken;
    if (guardedState.session.unbound !== true) {
      starRef.current?.update(guardedState);
    }
  }, [guardedState, resetToken, rev]);

  // Responsive narrow-viewport class (`width < 560`).
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const syncNarrow = (): void => {
      const width = root.getBoundingClientRect().width || window.innerWidth;
      setIsNarrow(width < 560);
    };
    syncNarrow();
    window.addEventListener("resize", syncNarrow);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(syncNarrow);
      observer.observe(root);
    }
    return () => {
      window.removeEventListener("resize", syncNarrow);
      observer?.disconnect();
    };
  }, []);

  // Optional self-polling when not driven by parent (`manualPolling: false`).
  useLayoutEffect(() => {
    if (manualPolling) return;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    const schedule = (): void => {
      if (disposed) return;
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      const delay = document.hidden ? Math.max(pollMs, 30_000) : pollMs;
      pollTimer = setTimeout(() => void refresh(), delay);
    };

    const refresh = async (): Promise<void> => {
      if (disposed || pollingRef.current) return;
      pollingRef.current = true;
      try {
        const next = await adapter.fetchState();
        if (!disposed) {
          setDegraded(false);
          const resolved = next ?? emptyState();
          guard.guardState(resolved);
          setPolledState(resolved);
        }
      } catch {
        if (!disposed) {
          setDegraded(true);
          callbacksRef.current.showToast(t("common.loading"));
        }
      } finally {
        pollingRef.current = false;
        schedule();
      }
    };

    const onVisibility = (): void => schedule();
    document.addEventListener("visibilitychange", onVisibility);
    void refresh();
    schedule();
    return () => {
      disposed = true;
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [manualPolling, pollMs, adapter, guard]);

  const unbound = guardedState.session.unbound === true;
  const taskCount = guardedState.nodes.filter(
    (node) => node.id !== "brain",
  ).length;
  const rootClasses = [
    "gi-cockpit",
    `is-${mode}`,
    isNarrow ? "is-narrow" : "",
    unbound ? "is-unbound" : "",
    settingsOpen ? "is-settings-open" : "",
    degraded ? "is-degraded" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      ref={rootRef}
      class={rootClasses}
      data-project-root={projectRoot || undefined}
      data-ui-language={resolvedLang}
      data-view={graphOpen ? "graph" : "star"}
      onKeyDown={(event) => {
        if (event.key === "Escape" && settingsOpenRef.current) {
          event.preventDefault();
          setSettingsOpen(false);
        }
      }}
    >
      <CockpitShell
        mode={mode}
        unbound={unbound}
        recentSessions={guardedState.session.recentSessions}
        currentProjectRoot={projectRoot}
        graphOpen={graphOpen}
        taskCount={taskCount}
        toastMessage={toastMessage}
        toastVisible={toastVisible}
        settingsOpen={settingsOpen}
        starHostRef={starHostRef}
        onToggleGraph={() => setGraphOpen(!graphOpen)}
        onSelectUnboundSession={(conversationId, root) => {
          onSelectConversation?.(conversationId, root);
        }}
        scorecard={
          <DualBarScorecard comparison={guardedState.scorecard.comparison} />
        }
        graph={
          <GitGraphView
            state={guardedState}
            adapter={adapter}
            onNotify={showToast}
            resetKey={graphResetKey}
            revealRequest={revealRequest}
          />
        }
        settings={
          <SettingsView
            open={settingsOpen}
            state={rawState}
            guard={guard}
            onOptimisticUpdate={bump}
            updateSettings={
              adapter.updateSettings
                ? (patch) => adapter.updateSettings!(patch)
                : undefined
            }
            resetSettings={
              adapter.resetSettings ? () => adapter.resetSettings!() : undefined
            }
            probeExecutors={
              adapter.probeExecutors
                ? async () => {
                    const executors = await adapter.probeExecutors!();
                    localStateRef.current = {
                      ...guardedStateRef.current,
                      executors,
                    };
                    bump();
                    return executors;
                  }
                : undefined
            }
            cleanupStorage={
              adapter.cleanupStorage
                ? () => adapter.cleanupStorage!()
                : undefined
            }
            fetchDiagnostics={
              adapter.fetchDiagnostics
                ? () => adapter.fetchDiagnostics!()
                : undefined
            }
            openLogs={adapter.openLogs ? () => adapter.openLogs!() : undefined}
            checkUpdate={
              adapter.checkUpdate
                ? (force) => adapter.checkUpdate!(force)
                : undefined
            }
            selfUpgrade={
              adapter.selfUpgrade ? () => adapter.selfUpgrade!() : undefined
            }
            notify={showToast}
            onBack={() => setSettingsOpen(false)}
            onSettingChange={handleSettingsChange}
          />
        }
      />
    </div>
  );
}
