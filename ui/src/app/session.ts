/**
 * Cockpit session state, HTTP reads, and the real-time WebSocket subscription.
 *
 * The Daemon owns every payload. This module decides which conversation the
 * panel follows, coalesces event bursts into one refresh, and keeps a slow
 * reconciliation poll as a safety net when the stream is interrupted.
 */

import {
  POLL_MS,
  REALTIME_DEBOUNCE_MS,
  asRecord,
  client,
  describeError,
  first,
  requestFullRender,
  requestRefresh,
} from "./shell";
import type { Json } from "./shell";
import {
  resetTransientPanelUi,
  setNotice,
  state,
  ui,
} from "./state";
import { normalizeCockpitState } from "../cockpit/cockpitContract";
import type { CockpitState } from "../cockpit/cockpitContract";
import { createFetchCoordinator } from "../cockpit/fetchCoordinator";
import { sanitizeCachedCockpit } from "../cockpit/firstPaint";
import {
  applySessionResponse,
  captureSessionRequest,
  conversationRequestId,
  isSessionRequestCurrent,
} from "../cockpit/sessionState";
import type { SessionRequestToken } from "../cockpit/sessionState";
import { DEFAULT_WS_STALE_MS, type EventStream } from "../cockpit/httpClient";
import { HttpCockpitAdapter } from "../cockpit/httpAdapter";
import { errorTabTitle, runningTabTitle } from "../cockpit/tabTitle";
import { t } from "../i18n";
import type { SidePanelView } from "../sidePanel";

export function cockpitAdapter(): HttpCockpitAdapter {
  if (!ui.sidePanelCockpit) {
    ui.sidePanelCockpit = new HttpCockpitAdapter({
      client,
      scope: () => ({
        projectRoot: state.activeProject.projectRoot,
        conversationId: conversationRequestId(state.activeConversationId),
        window: "5h",
        limit: 40,
        scope: "session",
      }),
      cockpitState: () => state.cockpitState,
      applyCockpitState: (next, token) => applyCockpitSession(next, token),
      sessionRequestToken: () => captureSessionRequest(currentSessionSelection()),
      refresh: () => refreshTelemetryAndDashboard(),
      notify: (message, kind) => setNotice(message, kind ?? "info"),
      openFullPanel: () => {
        requestRefresh();
      },
      refreshDashboard: () => refreshTelemetryAndDashboard(),
    });
  }
  return ui.sidePanelCockpit;
}

/** Snapshot of the user's current selection for request generation checks. */
export function currentSessionSelection(): {
  generation: number;
  activeConversationId: string;
  projectRoot: string;
} {
  return {
    generation: state.sessionGeneration,
    activeConversationId: state.activeConversationId,
    projectRoot: state.sessionProjectRoot,
  };
}

function adoptSessionConversation(next: CockpitState): void {
  const conversationId = next.session.conversationId || next.context.conversationId;
  if (!conversationId) return;
  if (state.activeConversationId.trim()) return;
  state.activeConversationId = conversationId;
  state.displayedConversationId = conversationId;
  state.sessionProjectRoot = next.projectRoot || state.activeProject.projectRoot || "";
  if (state.sessionProjectRoot) {
    state.activeProject = {
      projectRoot: state.sessionProjectRoot,
      projectName: state.activeProject.projectName,
    };
  }
  client.setConversation(conversationId);
}

export function applyCockpitSession(
  next: CockpitState,
  token?: SessionRequestToken,
): boolean {
  if (token && !isSessionRequestCurrent(token, currentSessionSelection())) {
    return false;
  }
  // Any committed snapshot proves the transport recovered.
  state.toolError = "";
  const response = applySessionResponse(
    {
      activeConversationId: state.activeConversationId,
      displayedConversationId: state.displayedConversationId,
    },
    {
      conversationId: next.session.conversationId || next.context.conversationId,
    },
  );
  if (response.changed) {
    ui.sidePanel?.resetTransient();
  }
  state.displayedConversationId = response.displayedConversationId;
  const previousConversation = state.activeConversationId;
  const previousProject = state.sessionProjectRoot || state.activeProject.projectRoot;
  if (next.projectRoot && (!state.projectPinned || !state.activeProject.projectRoot)) {
    state.activeProject = {
      projectRoot: next.projectRoot,
      projectName:
        next.projectName ||
        next.projectRoot.split(/[\\/]/).filter(Boolean).pop() ||
        state.activeProject.projectName,
    };
  }
  state.cockpitState = next;
  adoptSessionConversation(next);
  writeCachedCockpit(next);
  if (
    previousConversation !== state.activeConversationId ||
    previousProject !== (state.sessionProjectRoot || state.activeProject.projectRoot)
  ) {
    syncEventStream();
  }
  updateTabTitle(next);
  return true;
}

let lastTabTitle = "";

function updateTabTitle(next: CockpitState): void {
  const running = next.nodes.filter((node) => node.tone === "run").length;
  const failed = next.nodes.filter((node) => node.tone === "fail").length;
  const nextTitle =
    failed > 0
      ? errorTabTitle(failed, next.session.title)
      : runningTabTitle(running, next.session.title);
  // Periodic cockpit refreshes reuse the same snapshot; don't postMessage the
  // host on every poll when the title cannot have changed.
  if (nextTitle === lastTabTitle) return;
  lastTabTitle = nextTitle;
  void client.setTabTitle(nextTitle);
}

/** Reconcile the host workspace root even when a session was already shown. */
export function applyWorkspaceProjectRoot(projectRoot: string): void {
  const root = typeof projectRoot === "string" ? projectRoot.trim() : "";
  if (!root || root === state.sessionProjectRoot) return;
  state.sessionProjectRoot = root;
  state.activeProject = {
    projectRoot: root,
    projectName: root.split(/[\\/]/).filter(Boolean).pop() ?? state.activeProject.projectName,
  };
  state.sessionGeneration += 1;
  state.cockpitState = null;
  syncEventStream();
}

/**
 * Bind one conversation from the picker or the top SessionSwitcher.
 *
 * This is local state only: every later read names the exact id.
 */
export function focusPanelSession(
  conversationId: string | null,
  projectRoot?: string | null,
): void {
  if (conversationId && conversationId.trim()) {
    state.activeConversationId = conversationId.trim();
    state.sessionProjectRoot = (projectRoot ?? "").trim();
    state.sessionGeneration += 1;
    state.displayedConversationId = conversationId.trim();
    client.setConversation(conversationId.trim());
    if (state.sessionProjectRoot) {
      state.activeProject = {
        projectRoot: state.sessionProjectRoot,
        projectName: state.activeProject.projectName,
      };
    }
  } else {
    state.activeConversationId = "";
    state.sessionProjectRoot = "";
    state.sessionGeneration += 1;
    state.displayedConversationId = "";
    client.setConversation("");
  }
  state.cockpitState = null;
  resetTransientPanelUi();
  requestFullRender();
  syncEventStream();
  void refreshTelemetryAndDashboard();
}

export function sidePanelView(): SidePanelView {
  return {
    activeProject: state.activeProject,
    projectRoot: state.activeProject.projectRoot,
    projectPinned: state.projectPinned,
    hostCanMessage: Boolean(state.hostCapabilities?.message),
    hostMode: client.mode,
    connectionStatus: state.streamStatus,
    onReconnect: () => {
      reconnectEventStream();
    },
    notice: state.notice,
    noticeKind: state.noticeKind,
    toolError: state.toolError,
    cockpitState: state.cockpitState,
    cockpitAdapter: cockpitAdapter(),
    activeConversationId: state.activeConversationId,
    onSelectConversation: (conversationId, projectRoot) =>
      focusPanelSession(conversationId, projectRoot),
    onRetry: () => {
      void retryPanel();
    },
  };
}

export function readCachedCockpit(): CockpitState | null {
  try {
    const raw = window.localStorage?.getItem("brawn:cockpit:v1");
    if (!raw) return null;
    return sanitizeCachedCockpit(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeCachedCockpit(cockpitState: CockpitState): void {
  try {
    window.localStorage?.setItem("brawn:cockpit:v1", JSON.stringify(cockpitState));
  } catch {
    /* ignore sandboxed storage errors */
  }
}

export function cockpitRequestArgs(selection?: { activeConversationId: string }): Json {
  const args: Json = { window: "5h", limit: 40, scope: "session" };
  const active = conversationRequestId(
    selection?.activeConversationId ?? state.activeConversationId,
  );
  if (active) {
    args.conversation_id = active;
    if (state.activeProject.projectRoot) args.project_root = state.activeProject.projectRoot;
  } else if (state.projectPinned && state.activeProject.projectRoot) {
    args.project_root = state.activeProject.projectRoot;
  }
  return args;
}

export const cockpitFetcher = createFetchCoordinator<CockpitState>({
  current: () => state.cockpitState,
  run: async (context) => {
    const token = captureSessionRequest(currentSessionSelection());
    try {
      const payload = await client.state(cockpitRequestArgs(token), {
        signal: context.signal,
      });
      if (context.superseded() || !isSessionRequestCurrent(token, currentSessionSelection())) {
        return state.cockpitState;
      }
      state.toolError = "";
      const raw = asRecord(first(payload.cockpit_state, payload.cockpit, payload.state, payload));
      if (Object.keys(raw).length === 0) return state.cockpitState;
      const normalized = normalizeCockpitState(raw);
      const withHostCaps =
        !normalized.hostCapabilities && client.hostCapabilities
          ? { ...normalized, hostCapabilities: client.hostCapabilities }
          : normalized;
      applyCockpitSession(withHostCaps, token);
      return state.cockpitState;
    } catch (error) {
      // An aborted request was intentionally superseded (newer refresh, hidden
      // tab, or page unload) — never flash a scary transport error for it.
      if (context.signal.aborted || context.superseded()) {
        return state.cockpitState;
      }
      // Surface a retryable error instead of leaving the panel spinning.
      state.toolError = t("main.hostConnectFailed", { error: describeError(error) });
      throw error;
    }
  },
});

/** Fetch and cache the real cockpit snapshot directly from `/api/state/cockpit`. */
export async function fetchCockpitState(
  options: { force?: boolean } = {},
): Promise<CockpitState | null> {
  if (!state.connected) return state.cockpitState;
  return cockpitFetcher.fetch(options);
}

export async function refreshTelemetryAndDashboard(): Promise<void> {
  try {
    await fetchCockpitState({ force: true });
  } catch {
    // `cockpitFetcher` already recorded the actionable error; refresh anyway so
    // the banner/Retry button paints over the spinner.
  } finally {
    requestRefresh();
    scheduleCockpitPolling();
  }
}

/**
 * Retry from the panel's error banner. Re-attempts the cookie bootstrap (the
 * sidecar header path still works if it fails) and always re-runs one state
 * read so the loading state is resolved in either direction.
 */
export async function retryPanel(): Promise<void> {
  state.toolError = "";
  requestFullRender();
  if (client.hostBridgeError) {
    state.toolError = client.hostBridgeError;
    requestFullRender();
    return;
  }
  try {
    await client.connect();
  } catch (error) {
    state.toolError = t("main.hostConnectFailed", { error: describeError(error) });
  }
  state.connected = true;
  state.hostCapabilities = client.capabilities;
  void client.refreshWorkspaceFromHost();
  await refreshTelemetryAndDashboard();
  subscribeEventStream();
  requestRefresh();
}

export function scheduleCockpitPolling(): void {
  if (state.cockpitPollTimer) window.clearInterval(state.cockpitPollTimer);
  state.cockpitPollTimer = state.autoRefresh
    ? window.setInterval(
        () => void cockpitPollTick(),
        state.streamStatus === "connected" ? POLL_MS : 2_500,
      )
    : undefined;
}

let realtimeTimer: number | undefined;
let pendingHiddenRefresh = false;

/** Coalesce a burst of WebSocket invalidations into one state read. */
export function scheduleRealtimeRefresh(): void {
  if (typeof document !== "undefined" && document.hidden) {
    pendingHiddenRefresh = true;
    return;
  }
  if (realtimeTimer !== undefined) return;
  realtimeTimer = window.setTimeout(() => {
    realtimeTimer = undefined;
    if (typeof document !== "undefined" && document.hidden) {
      pendingHiddenRefresh = true;
      return;
    }
    void fetchCockpitState({ force: true })
      .then(() => requestRefresh())
      .catch(() => requestRefresh());
  }, REALTIME_DEBOUNCE_MS);
}

let eventStream: EventStream | null = null;
let lastPollWallMs = 0;

function clearRealtimeTimer(): void {
  if (realtimeTimer !== undefined) {
    window.clearTimeout(realtimeTimer);
    realtimeTimer = undefined;
  }
}

/** Close the live stream while the tab is hidden (zero idle connections). */
export function pauseEventStream(): void {
  eventStream?.close();
  eventStream = null;
}

/** Open or refresh the stream after a hidden -> visible transition. */
export function resumeEventStream(): void {
  syncEventStream();
}

/** Force-reopen the WebSocket stream and trigger an immediate state refresh. */
export function reconnectEventStream(): void {
  eventStream?.close();
  eventStream = null;
  syncEventStream();
  void refreshTelemetryAndDashboard();
}

/** (Re)open the WebSocket stream when the active conversation or project changes. */
export function syncEventStream(): void {
  if (!state.connected) return;
  const filter = {
    conversationId: conversationRequestId(state.activeConversationId),
    projectRoot: state.sessionProjectRoot || state.activeProject.projectRoot,
  };
  const key = `${filter.conversationId ?? ""}|${filter.projectRoot ?? ""}`;
  if (eventStream?.key === key) return;
  eventStream?.close();
  eventStream = client.subscribeEvents(filter, {
    onEvent: () => scheduleRealtimeRefresh(),
    onOpen: () => scheduleRealtimeRefresh(),
    onError: () => undefined,
    onStatusChange: (status) => {
      if (state.streamStatus === status) return;
      state.streamStatus = status;
      scheduleCockpitPolling();
      requestRefresh();
    },
  });
}

/** Test/inspection seam for the currently open stream scope. */
export function activeEventStreamKey(): string | null {
  return eventStream?.key ?? null;
}

/** Open the initial stream after the session cookie exists. */
export function subscribeEventStream(): void {
  syncEventStream();
}

export async function cockpitPollTick(): Promise<void> {
  if (!state.autoRefresh || document.hidden) return;
  const now = Date.now();
  const expectedInterval = state.streamStatus === "connected" ? POLL_MS : 2_500;
  // Detect macOS sleep/wake while the panel stayed visible (no visibilitychange).
  if (lastPollWallMs > 0 && now - lastPollWallMs > expectedInterval + 15_000) {
    eventStream?.checkHealth?.({ force: true });
  }
  lastPollWallMs = now;
  try {
    const next = await fetchCockpitState({ force: true });
    if (next) requestRefresh();
  } catch {
    // The fetcher records the error; never leave an unhandled rejection.
    requestRefresh();
  }
}

let cockpitVisibilityDocument: Document | null = null;
let hiddenAtMs = 0;

/** Refresh immediately when the tab becomes visible again or wakes from OS sleep. */
export function installCockpitVisibilityRefresh(): void {
  if (typeof document === "undefined" || cockpitVisibilityDocument === document) return;
  cockpitVisibilityDocument = document;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      // Keep the lightweight idle WS alive while hidden/occluded so
      // `panel_presence.json` does not falsely treat an open panel as closed,
      // but abort any in-flight cockpit HTTP poll so sockets never linger.
      hiddenAtMs = Date.now();
      clearRealtimeTimer();
      cockpitFetcher.abort();
      client.abortStateRequests();
      return;
    }
    const hiddenDurationMs = hiddenAtMs > 0 ? Date.now() - hiddenAtMs : 0;
    hiddenAtMs = 0;
    const hadPendingRefresh = pendingHiddenRefresh;
    pendingHiddenRefresh = false;
    if (eventStream) {
      eventStream.checkHealth?.({ force: hiddenDurationMs >= DEFAULT_WS_STALE_MS });
    } else {
      resumeEventStream();
    }
    if (state.autoRefresh) {
      scheduleCockpitPolling();
    }
    if (state.connected && (state.autoRefresh || hadPendingRefresh)) {
      void refreshTelemetryAndDashboard().catch(() => requestRefresh());
    }
  });
  if (typeof window !== "undefined") {
    window.addEventListener("online", () => {
      if (eventStream) {
        eventStream.checkHealth?.({ force: true });
      } else {
        resumeEventStream();
      }
      if (state.connected && (typeof document === "undefined" || !document.hidden)) {
        void refreshTelemetryAndDashboard().catch(() => requestRefresh());
      }
    });
    const abortOnUnload = (): void => {
      clearRealtimeTimer();
      cockpitFetcher.abort();
      client.abortInFlight();
    };
    window.addEventListener("pagehide", abortOnUnload);
    window.addEventListener("beforeunload", abortOnUnload);
  }
}
