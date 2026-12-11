// Host-neutral cockpit service used by the Daemon, the UI workbench, and tests.
//
// It owns the dashboard/trajectory/settings/panel payloads but has no transport
// of its own: the Daemon exposes them over HTTP and the test harness calls the
// same methods directly.

import { buildCockpitState } from "./cockpit_bridge";
import { ContextMonitor } from "./context_monitor";
import { JobManager } from "../jobs/jobs";
import { dispatchModelTool as dispatchModelAction } from "./panel_model_actions";
import { dispatchAppTool as dispatchPanelAction } from "./panel_actions";
import {
  resolvePanelSession,
  type Dict,
  type ToolCallContext,
} from "./panel_payloads";

export {
  DASHBOARD_FALLBACK_HTML,
  DASHBOARD_MIME_TYPE,
  SIDE_PANEL_META,
  SIDE_PANEL_URI,
  loadDashboardHtml,
  resourceDefinitions,
} from "./ui_bundle";

const MODEL_ACTIONS = new Set([
  "dispatch_task",
  "resume_task",
  "manage_job",
  "open_side_panel",
]);

const PANEL_ACTIONS = new Set([
  "app_get_dashboard_state",
  "app_job_action",
  "app_context_monitor_action",
  "app_trajectory_action",
]);

export type { Dict } from "./panel_payloads";

function toolCallContext(args: Dict, meta: Dict): ToolCallContext {
  const { explicit: explicitConversationId, host: hostConversationId } =
    resolvePanelSession(args, meta);
  return {
    explicitConversationId,
    hostConversationId,
    requestedConversationId: explicitConversationId ?? hostConversationId,
  };
}

/**
 * Calls one cockpit action against an in-process manager/monitor pair.
 *
 * The action names are the internal UI/domain vocabulary. The model-facing
 * HTTP bridge never exposes them; its six-tool contract lives in `src/mcp/`.
 */
export class CockpitService {
  readonly manager: JobManager;
  readonly monitor: ContextMonitor;

  constructor(manager: JobManager, monitor?: ContextMonitor | null) {
    this.manager = manager;
    this.monitor = monitor ?? new ContextMonitor({ stateDir: manager.stateDir });
    this.manager.setCockpitStateBuilder((options) =>
      buildCockpitState(this.manager, this.monitor, options),
    );
  }

  async callTool(name: string, args: Dict = {}, meta: Dict = {}): Promise<any> {
    const context = toolCallContext(args, meta);
    if (MODEL_ACTIONS.has(name)) {
      return dispatchModelAction(this, name, args, context);
    }
    if (PANEL_ACTIONS.has(name)) {
      return dispatchPanelAction(this, name, args, context);
    }
    throw new Error(`Unknown cockpit action: ${name}`);
  }
}
