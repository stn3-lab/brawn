/**
 * Dashboard transport: tool requests, commit, and running-job polling.
 *
 * An unbound side panel is polled by `session.ts` so it can bind from
 * `panel_open.seq` even when this window has zero running jobs.
 */

import { deriveIdleState } from "./normalize";
import { collectJobCandidates, deriveProjects, normalizeDashboard } from "./normalizeDashboard";
import { ALL_BATCHES, POLL_MS, app, asArray, asNumber, asRecord, asString, describeError, first, parseToolResult, requestFullRender, requestRefresh, toolResultMessage } from "./shell";
import type { AppSurface, DashboardToolName } from "./shell";
import { applyActiveProject, mergeProjects, scopedBatches, setNotice, state, visibleJobs } from "./state";
import { conversationRequestId } from "../cockpit/sessionState";
import { followPanelOpen, readPanelOpen } from "./panelBinding";
import { commitDashboardSurface, fallbackDashboardTool } from "./surfacePolicy";
import { t } from "../i18n";
import { statusKind } from "../labels";
import type { Json } from "../model";

let panelOpenRebindHandler: (() => void) | null = null;

/**
 * Register the session-layer refresh that must run when a dashboard payload
 * carries a newer `panel_open.seq`.
 *
 * `session.ts` owns the cockpit/telemetry timers, so transport cannot import it
 * directly (session already imports this module). The hook keeps the rebind
 * synchronous from the payload's point of view without a circular import.
 */
export function setPanelOpenRebindHandler(handler: (() => void) | null): void {
  panelOpenRebindHandler = handler;
}

export function dashboardSignature(value: unknown): string {
  const data = asRecord(value);
  const nested = asRecord(first(data.dashboard, data.state, data.data));
  const joined = Object.keys(nested).length ? { ...data, ...nested } : data;
  const jobs = collectJobCandidates(joined).map((entry) => {
    const job = asRecord(entry);
    return {
      job_id: job.job_id,
      root_job_id: job.root_job_id,
      parent_job_id: job.parent_job_id,
      attempt_count: job.attempt_count,
      task_title: job.task_title,
      project_root: job.project_root,
      project_name: job.project_name,
      batch_id: job.batch_id,
      phase: job.phase,
      depends_on: job.depends_on,
      executor: job.executor,
      role: job.role,
      status: job.status,
      stage: job.stage,
      orb_state: job.orb_state,
      orb_status_text: job.orb_status_text,
      vendor: job.vendor,
      resolved_model: job.resolved_model,
      model_provider: job.model_provider,
      activity_label: job.activity_label,
      stage_progress: job.stage_progress,
      idle_sec: job.idle_sec,
      idle_state: job.idle_state,
      timeout_reason: job.timeout_reason,
      idle_level: deriveIdleState(asString(job.status), asNumber(job.idle_sec) ?? 0, job.idle_state),
      created_at: job.created_at,
      finished_at: job.finished_at,
      changed_files: job.changed_files,
      steps: job.steps,
      current_step: job.current_step,
      summary: first(job.summary, job.last_message, job.message, job.summary_preview),
      telemetry: job.telemetry,
      loop_health: job.loop_health,
      loop_warning_reason: job.loop_warning_reason,
      verification: job.verification,
      stdout_tail: job.stdout_tail,
      stderr_tail: job.stderr_tail,
      logs: job.logs,
    };
  });
  const batches = asArray(joined.batches).map((entry) => {
    const batch = asRecord(entry);
    return {
      batch_id: batch.batch_id,
      title: batch.title,
      project_root: batch.project_root,
      running: batch.running,
      completed: batch.completed,
      failed: batch.failed,
      created_at: batch.created_at,
      updated_at: batch.updated_at,
    };
  });
  try {
    return JSON.stringify({
      jobs,
      batches,
      projects: joined.projects,
      active_project: joined.active_project,
      capabilities: joined.capabilities,
      focus_batch_id: joined.focus_batch_id,
      focus_job_id: joined.focus_job_id,
      selected_job_id: joined.selected_job_id,
      selected_job_detail: first(joined.selected_job_detail, joined.selected_details),
      health_summary: joined.health_summary,
      project_health_summary: joined.project_health_summary,
      delegation_granularity: joined.delegation_granularity,
      surface: joined.surface,
    });
  } catch {
    return "";
  }
}

export function commitDashboard(
  value: unknown,
  fromHost = false,
  generation?: number,
): void {
  // A poll captured before a focus mutation must never paint or re-arm the
  // manual panel after the newer selection has already committed.
  if (generation !== undefined && generation !== state.sessionGeneration) return;
  // This window's main session may have opened the panel after this dashboard
  // request started. Bind first; the next poll will paint that exact session.
  const panelOpen = readPanelOpen(panelOpenIn(value));
  if (followPanelOpen(panelOpen)) {
    // This payload belongs to the previous session. Discard it and refresh the
    // exact new binding from the session layer, which also restores the idle
    // cockpit cadence immediately. The dashboard fallback keeps transport
    // usable in isolation (unit tests, non-boot callers).
    requestRefresh();
    if (panelOpenRebindHandler) panelOpenRebindHandler();
    else void fetchDashboard({ manual: true, force: true });
    return;
  }
  const signature = dashboardSignature(value);
  const dashboard = normalizeDashboard(value);
  const changed =
    state.dashboard === null || signature !== state.lastDashboardSignature;
  // Never accept an `inline` surface from a side-panel refresh: that would
  // destroy the mounted Cockpit.
  const nextSurface = commitDashboardSurface(
    state.surface,
    dashboard.surface as AppSurface | null,
  );
  const surface = nextSurface !== state.surface ? nextSurface : null;
  if (surface) {
    state.surface = surface;
    document.body.dataset.surface = surface;
  }
  state.dashboard = dashboard;
  state.lastDashboardSignature = signature;
  if (dashboard.activeProject.projectRoot && (!state.projectPinned || fromHost)) {
    applyActiveProject(dashboard.activeProject, {
      preserveConversation: state.activeConversationId !== "",
    });
  }
  mergeProjects([...dashboard.projects, ...deriveProjects(dashboard.jobs)]);

  if (fromHost && dashboard.focusBatchId) {
    state.batchScope = "current";
    state.activeBatchId = dashboard.focusBatchId;
    state.batchPinned = true;
  } else if (fromHost && dashboard.batchScope === "all") {
    state.batchScope = "all";
    state.activeBatchId = "";
    state.batchPinned = false;
  } else if (!state.batchPinned && dashboard.focusBatchId) {
    // Follow the scheduler's default (most recent batch) until the user pins one.
    state.batchScope = "current";
    state.activeBatchId = dashboard.focusBatchId;
  }

  const batches = scopedBatches();
  if (state.batchScope === "all") {
    state.activeBatchId = "";
  } else if (!batches.some((batch) => batch.id === state.activeBatchId)) {
    // Default to the most recent batch, not an arbitrary historical one.
    state.activeBatchId =
      batches.find((batch) => batch.running > 0)?.id ?? batches[0]?.id ?? "";
  }
  if (!dashboard.jobs.some((job) => job.id === state.selectedJobId)) {
    state.selectedJobId = dashboard.selectedJobId || "";
    state.drawerOpen = false;
  }
  // The Side Panel starts on the batch overview (View A); drilling into a job is
  // always an explicit user action and must survive background polling.
  if (surface) {
    requestFullRender();
  } else if (changed) {
    requestRefresh();
  }
  schedulePolling();
}

export async function requestDashboard(tool: DashboardToolName): Promise<{ ok: boolean; payload: unknown; message: string }> {
  try {
    const args: Json = { limit: 80 };
    // The side panel is a conversation view: never send batch/project hints,
    // otherwise the first session-scoped paint would later flip to a single
    // batch (and a different scorecard) once the 2.5s poll fires.
      if (state.surface === "side_panel") {
        args.scope = "session";
        const active = conversationRequestId(state.activeConversationId);
        if (active) {
          if (state.activeProject.projectRoot) args.project_root = state.activeProject.projectRoot;
          args.conversation_id = active;
        }
        // Unbound: no conversation id, so the backend never guesses one.
      } else {
        if (state.batchScope === "all") args.batch_id = ALL_BATCHES;
        else if (state.activeBatchId) args.batch_id = state.activeBatchId;
        if (state.activeProject.projectRoot) args.project_root = state.activeProject.projectRoot;
      }
    if (tool === "app_job_action_refresh") {
      args.action = "refresh";
      args.surface = state.surface;
      if (state.selectedJobId) {
        args.selected_job_id = state.selectedJobId;
        args.job_id = state.selectedJobId;
      }
      const result = await app.callServerTool({ name: "app_job_action", arguments: args });
      if (result.isError) return { ok: false, payload: null, message: toolResultMessage(result) };
      return { ok: true, payload: parseToolResult(result), message: "" };
    }
    if (tool === "app_get_dashboard_state" && state.selectedJobId) {
      args.selected_job_id = state.selectedJobId;
    }
    const result = await app.callServerTool({ name: tool, arguments: args });
    if (result.isError) return { ok: false, payload: null, message: toolResultMessage(result) };
    return { ok: true, payload: parseToolResult(result), message: "" };
  } catch (error) {
    return { ok: false, payload: null, message: describeError(error) };
  }
}

/** Read the panel-open block from a dashboard/open payload, tolerating wrappers. */
function panelOpenIn(value: unknown): unknown {
  const data = asRecord(value);
  const nested = asRecord(first(data.dashboard, data.state, data.data));
  const source = Object.keys(nested).length ? { ...data, ...nested } : data;
  return first(source.panel_open, source.panelOpen, data.panel_open, data.panelOpen);
}

export async function fetchDashboard(options: { manual?: boolean; force?: boolean } = {}): Promise<void> {
  if (!state.connected || !state.hostCapabilities?.serverTools) return;
  const manual = Boolean(options.manual);
  const force = Boolean(options.force || manual);
  if (force) {
    state.dashboardSeq += 1;
    if (state.polling) {
      state.pendingDashboardOptions = {
        force: true,
        manual: Boolean(state.pendingDashboardOptions?.manual || manual),
      };
      return;
    }
  } else if (state.polling) {
    return;
  }
  const reqSeq = state.dashboardSeq;
  // Capture the session generation too: a hidden→visible return bumps it so a
  // stale dashboard response from before the return is discarded.
  const reqGeneration = state.sessionGeneration;
  const stale = (): boolean =>
    reqSeq !== state.dashboardSeq || reqGeneration !== state.sessionGeneration;
  state.polling = true;
  try {
    const primaryTool = state.pollTool;
    const primary = await requestDashboard(primaryTool);
    if (stale()) return;
    if (primary.ok && looksLikeDashboard(primary.payload)) {
      if (primaryTool !== state.pollTool) state.pollTool = primaryTool;
      state.toolError = "";
      commitDashboard(primary.payload, false, reqGeneration);
      return;
    }
    const fallbackTool = fallbackDashboardTool(primaryTool);
    const fallback = await requestDashboard(fallbackTool);
    if (stale()) return;
    if (fallback.ok && looksLikeDashboard(fallback.payload)) {
      state.pollTool = fallbackTool;
      state.toolError = "";
      commitDashboard(fallback.payload, false, reqGeneration);
      return;
    }
    // A side-panel failure must leave the mounted Cockpit in place. Keep the
    // safe poll tool and let the next tick retry.
    if (state.surface !== "side_panel") state.pollTool = primaryTool;
    if (manual) setNotice(t("main.schedulerUnavailable"), "danger");
  } finally {
    state.polling = false;
    if (state.pendingDashboardOptions) {
      const nextOpts = state.pendingDashboardOptions;
      state.pendingDashboardOptions = null;
      void fetchDashboard(nextOpts);
    }
  }
}

export function schedulePolling(): void {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  // Terminal/idle batches have no dashboard work to poll; the unbound side
  // panel keeps its own fast cockpit cadence in `session.ts`.
  const shouldPoll =
    state.autoRefresh && visibleJobs().some((job) => statusKind(job.status) === "running");
  state.pollTimer = shouldPoll ? window.setInterval(() => void pollTick(), POLL_MS) : undefined;
}

/** Poll only while the focused batch still has work; terminal batches stop the timer. */
export async function pollTick(): Promise<void> {
  if (!state.autoRefresh || visibleJobs().every((job) => statusKind(job.status) !== "running")) {
    schedulePolling();
    return;
  }
  await fetchDashboard();
  schedulePolling();
}

export function looksLikeDashboard(value: unknown): boolean {
  const data = asRecord(value);
  // Only commit payloads that actually carry job/batch collections. A compact
  // summary shares `active_project` but has no `jobs` array; committing it
  // would wipe task titles and leave a blank stage.
  const nested = asRecord(first(data.dashboard, data.state, data.data));
  const source = Object.keys(nested).length ? { ...data, ...nested } : data;
  return Array.isArray(source.jobs) || Array.isArray(source.batches) || Array.isArray(source.projects);
}
