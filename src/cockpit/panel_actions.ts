// App-only tool handlers: dashboard state, context monitor, and trajectory.

import { ALL_PROJECTS_ROOT } from "../jobs/types";
import { resetUnifiedSettings } from "../shared/settings";
import {
  UNBOUND_CONVERSATION_SENTINEL,
  readPanelActiveSessions,
} from "../shared/panel_session";
import {
  conversationJobCounts,
  recentSessionsFor,
} from "./bridge/session_view";
import {
  contextMonitorPayload,
  isRecord,
  panelOpenWire,
  syncSidebarTitlesIfPatched,
  trajectoryPayload,
  trustedRequestedConversationId,
  type Dict,
  type ToolCallContext,
  type ToolHost,
} from "./panel_payloads";
import { runAppJobAction } from "./panel_job_actions";

/**
 * Conversation/project a context or trajectory payload must show.
 *
 * An explicit `conversation_id` is exact. With no id the panel is honestly
 * unbound: the payload points at the no-match sentinel so it can never fall
 * back to another window's newest transcript.
 */
function scopedPayloadFocus(
  host: ToolHost,
  args: Dict,
  context: ToolCallContext,
): { conversationId: string | null; projectRoot: string | null; unbound: boolean } {
  const requested = trustedRequestedConversationId(host.manager, context);
  if (requested) {
    return {
      conversationId: requested,
      projectRoot: args.project_root ?? null,
      unbound: false,
    };
  }
  return {
    conversationId: UNBOUND_CONVERSATION_SENTINEL,
    projectRoot: UNBOUND_CONVERSATION_SENTINEL,
    unbound: true,
  };
}

/** Populate the switcher/picker list for a bound or unbound read. */
function attachRecentSessions(
  host: ToolHost,
  state: Dict,
  conversationId: string | null,
  projectRoot: string | null,
  unbound: boolean,
): void {
  if (!isRecord(state.session)) return;
  try {
    const snapshot = host.monitor.snapshotWithWindows(
      unbound ? null : conversationId,
      null,
      null,
    ) as Dict;
    const conversations = Array.isArray(snapshot.primary?.conversations)
      ? (snapshot.primary.conversations as Dict[])
      : [];
    state.session.recent_sessions = recentSessionsFor(
      conversations,
      unbound ? null : conversationId,
      unbound ? null : projectRoot,
      conversationJobCounts(host.manager),
      {
        allProjects: unbound || !projectRoot,
        panelState: readPanelActiveSessions(host.manager.stateDir),
        jobManager: host.manager,
      },
    );
  } catch {
    // The picker enrichment is best effort.
  }
  if (!Array.isArray(state.session.recent_sessions)) {
    state.session.recent_sessions = [];
  }
}

/** Route one app-only tool call to its handler. */
export async function dispatchAppTool(
  host: ToolHost,
  name: string,
  args: Dict,
  context: ToolCallContext,
): Promise<any> {
  const { explicitConversationId } = context;
  const requestedConversationId = trustedRequestedConversationId(
    host.manager,
    context,
  );
  if (name === "app_job_action") {
    return runAppJobAction(host, args, context);
  }
  if (name === "app_get_dashboard_state") {
    const exact = requestedConversationId;
    // A project/batch hint with no conversation is a project dashboard read,
    // not an unbound side panel (the side panel sends neither hint).
    const projectView = exact === null && Boolean(args.project_root || args.batch_id);
    const unbound = exact === null && !projectView;
    const panelOpen = host.manager.panelOpenState();
    const state = host.manager.getDashboardState({
      limit: Number(args.limit ?? 40),
      selectedJobId: args.selected_job_id ?? null,
      batchId: args.batch_id ?? null,
      projectRoot: unbound ? ALL_PROJECTS_ROOT : args.project_root ?? null,
      // An unbound manual panel shows an empty, explicitly session-scoped
      // dashboard; it never falls back to a project's or another chat's jobs.
      scope: args.scope ?? (unbound ? "session" : exact ? "session" : null),
      conversationId: unbound ? UNBOUND_CONVERSATION_SENTINEL : exact,
    });
    if (state.session && typeof state.session === "object") {
      state.session.conversation_id = unbound ? null : exact;
      state.session.title = unbound ? null : state.session.title ?? null;
      state.session.source = unbound
        ? "unbound"
        : explicitConversationId
          ? "explicit"
          : exact
            ? "host"
            : "none";
      state.session.pinned = false;
      state.session.unbound = unbound;
      state.session.opened_at = null;
      state.session.project_root = unbound ? null : args.project_root ?? null;
    }
    state.unbound = unbound;
    state.panel_open = panelOpenWire(panelOpen);
    attachRecentSessions(host, state, exact, args.project_root ?? null, unbound);
    const summary = {
      generated_at: state.generated_at,
      active_project: state.active_project ?? null,
      jobs: state.summary.total,
      running: state.summary.running,
      unbound,
      panel_open: panelOpenWire(panelOpen),
    };
    return { _content: summary, _structured: state };
  }
  if (name === "app_context_monitor_action") {
    const action = args.action;
    if (action === "update_settings") {
      if (
        args.reset === true ||
        (isRecord(args.settings) && args.settings.reset === true)
      ) {
        resetUnifiedSettings(host.manager.stateDir, {
          env: host.manager.environment(),
          pluginRoot: host.manager.pluginRoot,
        });
        syncSidebarTitlesIfPatched(host.manager, { reset: true });
      } else {
        host.monitor.updateSettings(args.settings ?? {});
        syncSidebarTitlesIfPatched(host.manager, args.settings);
      }
    } else if (action === "reset_settings") {
      resetUnifiedSettings(host.manager.stateDir, {
        env: host.manager.environment(),
        pluginRoot: host.manager.pluginRoot,
      });
      syncSidebarTitlesIfPatched(host.manager, { reset: true });
    } else if (action !== "refresh") {
      throw new Error(`Unknown context monitor action: ${action}`);
    }
    const focus = scopedPayloadFocus(host, args, context);
    return contextMonitorPayload(host.monitor, {
      conversationId: focus.conversationId,
      window: args.window ?? null,
      projectRoot: focus.projectRoot,
      unbound: focus.unbound,
      panelOpen: host.manager.panelOpenState(),
    });
  }
  if (name === "app_trajectory_action") {
    const action = args.action;
    if (action === "refresh") {
      const focus = scopedPayloadFocus(host, args, context);
      return trajectoryPayload(host.monitor, {
        conversationId: focus.conversationId,
        projectRoot: focus.projectRoot,
        limit: Number(args.limit ?? 160),
        beforeStep:
          args.before_step === null || args.before_step === undefined
            ? null
            : Number(args.before_step),
        unbound: focus.unbound,
        panelOpen: host.manager.panelOpenState(),
      });
    }
    if (action === "step_detail") {
      const conversationId = String(requestedConversationId ?? "");
      const stepIndex = Number(args.step_index);
      if (!conversationId) {
        throw new Error("step_detail requires conversation_id");
      }
      if (!Number.isFinite(stepIndex)) {
        throw new Error("step_detail requires step_index");
      }
      const detail = host.monitor.trajectoryStepDetail(conversationId, Math.trunc(stepIndex));
      if (detail === null) {
        throw new Error(`Unknown trajectory step: ${conversationId}#${stepIndex}`);
      }
      return {
        _content: {
          surface: detail.surface,
          conversation_id: detail.conversation_id,
          step_index: detail.step_index,
          kind: detail.kind,
          label: detail.label,
          text_len: detail.text.length,
          thinking_len: detail.thinking.length,
          tool_calls: detail.tool_calls.length,
        },
        _structured: detail as unknown as Dict,
      };
    }
    if (action === "executor_detail") {
      const jobId = String(args.job_id ?? "");
      if (!jobId) {
        throw new Error("executor_detail requires job_id");
      }
      const detail = host.monitor.trajectoryExecutorDetail(jobId);
      if (detail === null) {
        throw new Error(`Unknown executor job: ${jobId}`);
      }
      return {
        _content: {
          surface: detail.surface,
          job_id: detail.job_id,
          stdout_len: detail.stdout.length,
          stderr_len: detail.stderr.length,
          truncated: detail.truncated,
        },
        _structured: detail as unknown as Dict,
      };
    }
    throw new Error(`Unknown trajectory action: ${action}`);
  }
  throw new Error(`Unknown tool: ${name}`);
}
