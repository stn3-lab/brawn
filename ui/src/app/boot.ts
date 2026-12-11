/**
 * Boot sequence: connect the HTTP client, bind the active conversation, paint,
 * and start real-time refreshes.
 */

import { installRootEventHandlers } from "./actions";
import { registerPainter } from "./render";
import {
  applyWorkspaceProjectRoot,
  installCockpitVisibilityRefresh,
  refreshTelemetryAndDashboard,
  scheduleCockpitPolling,
  subscribeEventStream,
  syncEventStream,
} from "./session";
import { client, nodeElapsed, requestFullRender, requestRefresh, root } from "./shell";
import { graph, state } from "./state";
import { applyStoredLanguageOnBoot } from "../cockpit/firstPaint";
import { formatElapsed } from "../format";
import { t } from "../i18n";

export function tick(): void {
  if (document.hidden) return;
  for (const node of graph().nodes) {
    const element = root.querySelector<HTMLElement>(
      `[data-live-elapsed="node:${CSS.escape(node.id)}"]`,
    );
    if (element) element.textContent = formatElapsed(nodeElapsed(node));
  }
}

/** Adopt the host's active conversation before the first state fetch. */
export function adoptHostConversation(): void {
  const conversationId = client.conversationId;
  if (!conversationId) return;
  state.activeConversationId = conversationId;
  state.displayedConversationId = conversationId;
}

export async function boot(): Promise<void> {
  registerPainter();
  installRootEventHandlers();
  installCockpitVisibilityRefresh();
  applyStoredLanguageOnBoot();
  requestFullRender();
  try {
    await client.connect();
  } catch (error) {
    state.toolError = t("main.hostConnectFailed", {
      error: error instanceof Error ? error.message : String(error),
    });
    requestFullRender();
    return;
  }
  state.connected = true;
  state.hostCapabilities = client.capabilities;
  adoptHostConversation();
  client.onWorkspaceChange((projectRoot) => {
    applyWorkspaceProjectRoot(projectRoot);
    adoptHostConversation();
    syncEventStream();
    void refreshTelemetryAndDashboard();
  });
  await refreshTelemetryAndDashboard();
  subscribeEventStream();
  syncEventStream();
  scheduleCockpitPolling();
  requestRefresh();
  window.setInterval(tick, 1000);
}
