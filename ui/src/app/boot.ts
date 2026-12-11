/**
 * Host theme/palette application, root event routing and the boot sequence.
 */

import { adoptOpenResultSession, installRootEventHandlers } from "./actions";
import { registerPainter } from "./render";
import {
  fetchCockpitState,
  installCockpitVisibilityRefresh,
  installPanelOpenRebindHandler,
  scheduleCockpitPolling,
} from "./session";
import { app, asString, nodeElapsed, parseToolResult, requestFullRender, requestRefresh, root } from "./shell";
import { graph, state } from "./state";
import { commitDashboard, fetchDashboard, looksLikeDashboard, schedulePolling } from "./transport";
import { applyStoredLanguageOnBoot } from "../cockpit/firstPaint";
import { formatElapsed } from "../format";
import { i18n, t } from "../i18n";
import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import type { McpUiToolResultNotification } from "@modelcontextprotocol/ext-apps";

export function applyHostAppearance(context?: ReturnType<App["getHostContext"]>): void {
  const current = context ?? app.getHostContext();
  // Host context identifies the conversation that opened the pane, but an
  // automatic/host open must stay in follow mode: binding here would keep
  // polling the previous conversation after the user switches chats in this window.
  const theme = asString(current?.theme).trim().toLowerCase();
  if (theme === "light" || theme === "dark") {
    applyDocumentTheme(theme);
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
  const variables = current?.styles?.variables;
  if (variables && typeof variables === "object") {
    applyHostStyleVariables(variables as Parameters<typeof applyHostStyleVariables>[0]);
  }
  if (typeof current?.locale === "string") i18n.setHostLocale(current.locale);
}

export function tick(): void {
  if (document.hidden) return;
  for (const node of graph().nodes) {
    const element = root.querySelector<HTMLElement>(`[data-live-elapsed="node:${CSS.escape(node.id)}"]`);
    if (element) element.textContent = formatElapsed(nodeElapsed(node));
  }
}

export async function boot(): Promise<void> {
  // Wire the repaint channel and the single delegated root click/keydown router
  // before the first paint. Both installs are idempotent, so a defensive second
  // boot (hot reload) cannot duplicate listeners or destructive-action routing.
  registerPainter();
  installRootEventHandlers();
  installCockpitVisibilityRefresh();
  installPanelOpenRebindHandler();
  // First paint must use the stored language immediately: waiting for the
  // host/tool snapshot would flash the default locale (and a `zh` <-> `en`
  // repaint) on every open. The backend snapshot then re-applies the
  // authoritative setting through the cockpit controller.
  applyStoredLanguageOnBoot();
  // Auto-follow must never flash a cached session's Star Map; the first
  // authoritative payload resolves this window's current conversation.
  requestFullRender();
  app.ontoolinput = () => {
    state.toolError = "";
    // Remember the selection when the call started. A later result must not
    // overwrite a session the user picked while it was in flight.
    state.pendingOpenGeneration = state.sessionGeneration;
  };
  app.ontoolresult = (params: McpUiToolResultNotification["params"]) => {
    const openGeneration = state.pendingOpenGeneration;
    state.pendingOpenGeneration = null;
    if (params.isError) return;
    const payload = parseToolResult(params);
    const isDashboard = looksLikeDashboard(payload);
    // Only an explicit `open_side_panel` may (re)bind this pane.
    if (params.name === "open_side_panel") {
      adoptOpenResultSession(payload, {
        refresh: !isDashboard,
        generation: openGeneration,
      });
    }
    if (isDashboard) commitDashboard(payload, true);
  };
  app.ontoolcancelled = () => {
    state.toolError = "";
  };
  app.onhostcontextchanged = (context) => applyHostAppearance(context);
  try {
    await app.connect();
  } catch (error) {
    state.toolError = t("main.hostConnectFailed", {
      error: error instanceof Error ? error.message : String(error),
    });
    requestFullRender();
    return;
  }
  state.connected = true;
  state.hostCapabilities = app.getHostCapabilities();
  applyHostAppearance();
  requestFullRender();
  if (state.hostCapabilities?.serverTools) {
    await Promise.all([fetchDashboard(), fetchCockpitState()]);
    requestRefresh();
    schedulePolling();
    scheduleCockpitPolling();
  }
  window.setInterval(tick, 1000);
}
