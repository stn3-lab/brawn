/**
 * Boot sequence: connect the HTTP client, bind the active conversation, paint,
 * and start real-time refreshes.
 */

import {
  applyWorkspaceProjectRoot,
  installCockpitVisibilityRefresh,
  refreshTelemetryAndDashboard,
  scheduleCockpitPolling,
  sidePanelView,
  subscribeEventStream,
  syncEventStream,
} from "./session";
import {
  client,
  requestFullRender,
  requestRefresh,
  setPainter,
  state,
} from "./state";
import { applyStoredLanguageOnBoot } from "../cockpit/firstPaint";
import { renderSidePanelRoot } from "../components/SidePanel";
import { t } from "../i18n";

let painterRegistered = false;

export function registerPainter(): void {
  if (painterRegistered) return;
  painterRegistered = true;
  setPainter(() => {
    renderSidePanelRoot(sidePanelView(), state.transientResetNonce);
  });
}

let bootPromise: Promise<void> | null = null;

/** Adopt the host's active conversation before the first state fetch. */
export function adoptHostConversation(): void {
  const conversationId = client.conversationId;
  if (!conversationId) return;
  state.activeConversationId = conversationId;
  state.displayedConversationId = conversationId;
}

function connectErrorMessage(error: unknown): string {
  return t("main.hostConnectFailed", {
    error: error instanceof Error ? error.message : String(error),
  });
}

async function runBoot(): Promise<void> {
  registerPainter();
  installCockpitVisibilityRefresh();
  applyStoredLanguageOnBoot();
  adoptHostConversation();
  requestFullRender();

  if (client.hostBridgeError) {
    // Antigravity injected sidecar bootstrap globals but preload.js did not
    // install window.sidecar. Fail loudly instead of quietly booting in
    // standalone mode without host authentication.
    state.toolError = client.hostBridgeError;
    requestFullRender();
    return;
  }

  // Subscribe before the first await: a host may push `workspace-change`
  // before the session bootstrap resolves, and the sidecar SDK replays the
  // current workspace on subscription.
  client.onWorkspaceChange((projectRoot) => {
    applyWorkspaceProjectRoot(projectRoot);
    adoptHostConversation();
    syncEventStream();
    void refreshTelemetryAndDashboard();
  });

  try {
    await client.connect();
  } catch (error) {
    // Do NOT abort boot. Sidecar REST calls authenticate with
    // X-Sidecar-Token even when the cookie bootstrap is unavailable, so a
    // failed session exchange must still attempt the first state read and must
    // always paint an actionable error instead of an eternal spinner.
    state.toolError = connectErrorMessage(error);
    requestFullRender();
  }

  state.connected = true;
  state.hostCapabilities = client.capabilities;
  adoptHostConversation();

  // Bounded probe: `window.sidecar.getWorkspaceUris()` has no timeout of its
  // own and can stay pending forever when the host misses its first push.
  // Fire-and-forget it; `onWorkspaceChange` remains the reliable path.
  void client.refreshWorkspaceFromHost();

  await refreshTelemetryAndDashboard();
  subscribeEventStream();
  syncEventStream();
  scheduleCockpitPolling();
  requestRefresh();
}

/**
 * Idempotent boot entry. `main.tsx` calls it once; a retry from the error banner
 * goes through `retryPanel()` in `session.ts` instead of mounting twice.
 */
export function boot(): Promise<void> {
  bootPromise ??= runBoot();
  return bootPromise;
}
