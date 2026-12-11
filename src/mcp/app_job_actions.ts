// `app_job_action`: the side-panel/dashboard action multiplexer.

import { buildCockpitState } from "../cockpit/cockpit_bridge";
import { getDoctorSnapshotAsync } from "../cockpit/doctor";
import { ALL_PROJECTS_ROOT } from "../jobs/types";
import { probeEnvironmentCapabilitiesAsync } from "../jobs/capabilities";
import { dismissAttention } from "../wake/attention";
import { resetUnifiedSettings } from "../shared/settings";
import { syncSidebarTitleForConversation } from "../cockpit/sidebar_title";
import { reportPendingCompletions } from "../wake/notifier";
import {
  confirmPendingCompletions,
  holdPendingCompletions,
  pendingCompletionSummary,
} from "../wake/pending_completions";
import { UNBOUND_CONVERSATION_SENTINEL } from "../shared/panel_session";
import {
  errorMessage,
  isRecord,
  panelOpenWire,
  settingsSummary,
  syncSidebarTitlesIfPatched,
  trustedRequestedConversationId,
  type Dict,
  type ToolCallContext,
  type ToolHost,
} from "./payloads";

/** Execute one `app_job_action` request and return its wrapped result. */
export async function runAppJobAction(
  host: ToolHost,
  args: Dict,
  context: ToolCallContext,
): Promise<any> {
  const { explicitConversationId, hostConversationId } = context;
  const requestedConversationId = trustedRequestedConversationId(
    host.manager,
    context,
  );
  const ownHostConversationId = explicitConversationId
    ? null
    : requestedConversationId;
  if (
    args.action === "report_pending" ||
    args.action === "dismiss_pending" ||
    args.action === "hold_pending"
  ) {
    const rawConversationId =
      requestedConversationId ?? host.manager.currentConversationId();
    const conversationId =
      typeof rawConversationId === "string" && rawConversationId.trim()
        ? rawConversationId.trim()
        : null;
    const rawPendingId = args.pending_id ?? args.pendingId ?? args.job_id ?? null;
    const pendingId =
      typeof rawPendingId === "string" && rawPendingId.trim()
        ? rawPendingId.trim()
        : null;
    const rawPendingIds = args.pending_ids ?? args.pendingIds;
    const pendingIds = Array.isArray(rawPendingIds)
      ? rawPendingIds
          .map((value) => String(value ?? "").trim())
          .filter(Boolean)
      : [];
    let outcome: {
      ok: boolean;
      reported?: Array<Record<string, any>>;
      confirmed?: Array<Record<string, any>>;
      held?: Array<Record<string, any>>;
      detail?: string;
    };
    try {
      if (args.action === "report_pending") {
        const reported = await reportPendingCompletions({
          stateDir: host.manager.stateDir,
          conversationId,
          id: pendingId,
          ids: pendingIds,
        });
        outcome = {
          ok: reported.ok,
          reported: pendingCompletionSummary(reported.reported),
          detail: reported.detail,
        };
      } else if (args.action === "hold_pending") {
        // Pausing auto-return keeps every entry in the inbox; it only flips
        // it to manual confirmation (Report/Dismiss still available later).
        if (!conversationId && !pendingId && pendingIds.length === 0) {
          outcome = {
            ok: false,
            held: [],
            detail:
              "conversation_id or pending_id/pending_ids is required to hold pending completions",
          };
        } else {
          const held = holdPendingCompletions(host.manager.stateDir, {
            conversationId,
            id: pendingId,
            ids: pendingIds,
          });
          outcome = {
            ok: true,
            held: pendingCompletionSummary(held),
            detail: held.length ? "held" : "no pending completions",
          };
        }
      } else {
        // Never clear every conversation's inbox: without a conversation
        // the caller must name explicit ids.
        if (!conversationId && !pendingId && pendingIds.length === 0) {
          outcome = {
            ok: false,
            confirmed: [],
            detail:
              "conversation_id or pending_id/pending_ids is required to dismiss pending completions",
          };
        } else {
          const confirmed = confirmPendingCompletions(host.manager.stateDir, {
            conversationId,
            id: pendingId,
            ids: pendingIds,
            confirmedBy: "dismissed",
          });
          if (confirmed.length > 0) {
            void syncSidebarTitleForConversation(
              host.manager.stateDir,
              conversationId,
              { env: host.manager.environment() },
            );
          }
          outcome = {
            ok: true,
            confirmed: pendingCompletionSummary(confirmed),
            detail: confirmed.length ? "dismissed" : "no pending completions",
          };
        }
      }
    } catch (error) {
      outcome = { ok: false, detail: errorMessage(error) };
    }
    const cockpitState = buildCockpitState(host.manager, host.monitor, {
      projectRoot: args.project_root ?? null,
      batchId: args.batch_id ?? null,
      window: args.window ?? null,
      conversationId: explicitConversationId,
      hostConversationId,
      limit: Number(args.limit ?? 40),
      selectedJobId: args.selected_job_id ?? null,
    });
    return {
      _content: {
        ...outcome,
        ok: outcome.ok,
        action: args.action,
        conversation_id: conversationId,
        pending_ids: pendingIds,
      },
      _structured: cockpitState,
      _isError: outcome.ok !== true,
    };
  }
  if (args.action === "get_cockpit_state") {
    const exact = requestedConversationId;
    const projectView =
      exact === null && Boolean(args.project_root || args.batch_id);
    const unbound = exact === null && !projectView;
    const cockpitState = buildCockpitState(host.manager, host.monitor, {
      projectRoot: unbound ? ALL_PROJECTS_ROOT : args.project_root ?? null,
      batchId: args.batch_id ?? null,
      window: args.window ?? null,
      conversationId: exact,
      scope: args.scope ?? (projectView ? null : "session"),
      limit: Number(args.limit ?? 40),
      selectedJobId: args.selected_job_id ?? null,
      unbound,
    });
    cockpitState.panel_open = panelOpenWire(host.manager.panelOpenState());
    return {
      _content: {
        ok: true,
        unbound,
        priority_state: cockpitState.priority_state,
        jobs: cockpitState.dashboard.summary.total,
        panel_open: cockpitState.panel_open,
      },
      _structured: cockpitState,
    };
  }
  if (
    args.action === "update_settings" ||
    args.action === "update_monitor_settings" ||
    args.action === "reset_settings"
  ) {
    const settingsPatch = args.settings;
    const wantsReset =
      args.reset === true ||
      args.action === "reset_settings" ||
      (isRecord(settingsPatch) && settingsPatch.reset === true);
    if (
      !wantsReset &&
      (typeof settingsPatch !== "object" ||
        settingsPatch === null ||
        Array.isArray(settingsPatch))
    ) {
      return {
        ok: false,
        action: args.action,
        error: "settings must be an object.",
        _isError: true,
      };
    }
    try {
      const effectivePatch: Dict = isRecord(settingsPatch) ? settingsPatch : {};
      let savedSettings;
      if (wantsReset) {
        resetUnifiedSettings(host.manager.stateDir, {
          env: host.manager.environment(),
          pluginRoot: host.manager.pluginRoot,
        });
        savedSettings = host.monitor.loadSettings({
          env: host.manager.environment(),
          pluginRoot: host.manager.pluginRoot,
        });
      } else {
        savedSettings = host.monitor.updateSettings(effectivePatch);
      }
      syncSidebarTitlesIfPatched(host.manager,
        wantsReset ? { ...effectivePatch, reset: true } : effectivePatch,
      );
      const cockpitState = buildCockpitState(host.manager, host.monitor, {
        projectRoot: args.project_root ?? null,
        batchId: args.batch_id ?? null,
        window: args.window ?? null,
        conversationId: explicitConversationId,
        hostConversationId: ownHostConversationId,
        scope: args.scope ?? null,
        limit: Number(args.limit ?? 40),
        selectedJobId: args.selected_job_id ?? null,
      });
      // Re-read through the same precedence the cockpit uses. The snapshot
      // is authoritative (it already applies env overrides); only fill in a
      // patched key that the monitor persisted but the snapshot omitted.
      const settings = { ...cockpitState.settings };
      for (const key of Object.keys(effectivePatch)) {
        if (!(key in settings) && key in savedSettings) {
          settings[key] = (savedSettings as Dict)[key];
        }
      }
      cockpitState.settings = settings;
      if (cockpitState.context && typeof cockpitState.context === "object") {
        cockpitState.context.settings = {
          ...(cockpitState.context.settings ?? {}),
          ...settings,
        };
      }
      cockpitState.default_executor = String(settings.default_executor ?? "dsh");
      cockpitState.delegation_granularity = String(
        settings.delegation_granularity ?? "balanced",
      );
      const settingsSummaryResult = settingsSummary(settings);
      return {
        ok: true,
        action: args.action,
        reset: wantsReset,
        settings,
        settings_summary: settingsSummaryResult,
        _content: {
          ok: true,
          action: args.action,
          reset: wantsReset,
          settings,
          settings_summary: settingsSummaryResult,
          default_executor: cockpitState.default_executor,
          delegation_granularity: cockpitState.delegation_granularity,
          priority_state: cockpitState.priority_state,
          jobs: cockpitState.dashboard.summary.total,
        },
        _structured: cockpitState,
      };
    } catch (error) {
      return {
        ok: false,
        action: args.action,
        error: errorMessage(error),
        _isError: true,
      };
    }
  }
  if (args.action === "probe_executors") {
    try {
      const capabilities = await probeEnvironmentCapabilitiesAsync({
        forceRefresh: args.force_refresh !== false,
        env: host.manager.environment(),
        stateDir: host.manager.stateDir,
        pluginRoot: host.manager.pluginRoot,
        defaultExecutor: host.manager.getDefaultExecutor(),
      });
      const cockpitState = buildCockpitState(host.manager, host.monitor, {
        projectRoot: args.project_root ?? null,
        batchId: args.batch_id ?? null,
        window: args.window ?? null,
        conversationId: explicitConversationId,
        hostConversationId: ownHostConversationId,
        scope: args.scope ?? null,
        limit: Number(args.limit ?? 40),
        selectedJobId: args.selected_job_id ?? null,
      });
      cockpitState.executors = capabilities.executors ?? [];
      cockpitState.capabilities = capabilities;
      return {
        ok: true,
        action: "probe_executors",
        executors: capabilities.executors ?? [],
        capabilities,
        _content: {
          ok: true,
          action: "probe_executors",
          executors: capabilities.executors ?? [],
          capabilities,
        },
        _structured: cockpitState,
      };
    } catch (error) {
      return {
        ok: false,
        action: "probe_executors",
        error: errorMessage(error),
        _isError: true,
      };
    }
  }
  if (args.action === "dismiss_attention") {
    const jobId = String(args.job_id ?? "").trim();
    if (!jobId) {
      return {
        ok: false,
        action: "dismiss_attention",
        error: "job_id is required for dismiss_attention.",
        _isError: true,
      };
    }
    try {
      // Dismiss strictly in the caller's exact session; when omitted, use the
      // job's own recorded origin rather than guessing from another window.
      const jobMeta = host.manager.loadMeta(jobId);
      const conversationId =
        requestedConversationId ?? jobMeta.origin_conversation_id ?? null;
      const dismissed = dismissAttention(host.manager.stateDir, {
        jobId,
        nodeId: args.node_id ?? null,
        conversationId,
        dismissedAt: host.manager.now(),
      });
      const cockpitState = buildCockpitState(host.manager, host.monitor, {
        projectRoot: args.project_root ?? jobMeta.project_root ?? null,
        batchId: args.batch_id ?? null,
        window: args.window ?? null,
        conversationId,
        scope: args.scope ?? null,
        limit: Number(args.limit ?? 40),
        selectedJobId: args.selected_job_id ?? null,
      });
      return {
        ok: true,
        action: "dismiss_attention",
        dismissed,
        attention_open_count: cockpitState.attention_open_count,
        _content: {
          ok: true,
          action: "dismiss_attention",
          dismissed,
          attention_open_count: cockpitState.attention_open_count,
        },
        _structured: cockpitState,
      };
    } catch (error) {
      return {
        ok: false,
        action: "dismiss_attention",
        error: errorMessage(error),
        _isError: true,
      };
    }
  }
  // `refresh` is the side panel's dashboard poll. With an explicit
  // conversation id it is exact; with no id AND no project/batch hint it is an
  // unbound manual panel. A project/batch refresh stays a project view.
  const projectView =
    args.scope !== "session" && Boolean(args.project_root || args.batch_id);
  const unbound = requestedConversationId === null && !projectView;
  const result = host.manager.appJobAction({
    action: args.action,
    jobId: args.job_id ?? null,
    granularity: args.granularity ?? null,
    includeDiff: Boolean(args.include_diff ?? true),
    cleanup: Boolean(args.cleanup ?? false),
    confirmCleanup: args.confirm_cleanup === true || args.confirmCleanup === true,
    diffMaxLines: Number(args.diff_max_lines ?? 250),
    logTailLines: Number(args.log_tail_lines ?? 80),
    surface: args.surface ?? "side_panel",
    projectRoot: unbound ? ALL_PROJECTS_ROOT : args.project_root ?? null,
    batchId: args.batch_id ?? null,
    selectedJobId: args.selected_job_id ?? null,
    limit: Number(args.limit ?? 40),
    window: args.window ?? null,
    conversationId: unbound
      ? UNBOUND_CONVERSATION_SENTINEL
      : requestedConversationId,
    scope: args.scope ?? (unbound ? "session" : null),
    settings: args.settings ?? null,
    nodeId: args.node_id ?? null,
    forceRefresh: args.force_refresh !== false,
  });
  if (args.action === "cleanup_storage" && isRecord(result?._structured)) {
    // `cleanup_storage` invalidated the cache inside the manager; rebuild the
    // doctor now so the Settings card gets fresh byte totals immediately.
    try {
      const doctor = await getDoctorSnapshotAsync({
        stateDir: host.manager.stateDir,
        jobsDir: host.manager.jobsDir,
        worktreesDir: host.manager.worktreesDir,
        appDataDir: host.manager.appDataDir,
        env: host.manager.environment(),
        defaultExecutor: host.manager.getDefaultExecutor(),
        forceRefresh: true,
      });
      (result._structured as Dict).doctor = doctor;
      if (isRecord(result.storage)) result.storage = doctor.storage;
      if (isRecord(result._content) && isRecord(result._content.storage)) {
        result._content.storage = doctor.storage;
      }
    } catch {
      // The cleanup itself already succeeded; a doctor refresh is best-effort.
    }
  }
  if (isRecord(result?._structured)) {
    const dashboardState = result._structured as Dict;
    dashboardState.panel_open = panelOpenWire(host.manager.panelOpenState());
    if (isRecord(dashboardState.session)) {
      dashboardState.session.conversation_id = unbound
        ? null
        : requestedConversationId;
      dashboardState.session.unbound = unbound;
      dashboardState.session.source = unbound
        ? "unbound"
        : explicitConversationId
          ? "explicit"
          : requestedConversationId
            ? "host"
            : "none";
      dashboardState.session.pinned = false;
      dashboardState.session.opened_at = null;
    }
  }
  return result;
}
