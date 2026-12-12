/**
 * Dashboard transport: state commit, server reconciliation and slow polling.
 *
 * The Daemon is the source of truth. WebSocket invalidation is handled by
 * `session.ts`; this module only owns the dashboard projection and the slow
 * safety poll used when the stream is the primary signal.
 */

import { deriveIdleState } from "./normalize";
import { collectJobCandidates, deriveProjects, normalizeDashboard } from "./normalizeDashboard";
import {
  POLL_MS,
  asArray,
  asNumber,
  asRecord,
  asString,
  client,
  first,
  requestFullRender,
  requestRefresh,
} from "./shell";
import type { AppSurface } from "./shell";
import {
  applyActiveProject,
  mergeProjects,
  scopedBatches,
  setNotice,
  state,
  visibleJobs,
} from "./state";
import { conversationRequestId } from "../cockpit/sessionState";
import { t } from "../i18n";
import { statusKind } from "../labels";

let dashboardInFlight = false;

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
  if (generation !== undefined && generation !== state.sessionGeneration) return;
  const signature = dashboardSignature(value);
  const dashboard = normalizeDashboard(value);
  const changed = state.dashboard === null || signature !== state.lastDashboardSignature;
  const surface: AppSurface = "side_panel";
  if (state.surface !== surface) {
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
    state.batchScope = "current";
    state.activeBatchId = dashboard.focusBatchId;
  }

  const batches = scopedBatches();
  if (state.batchScope === "all") {
    state.activeBatchId = "";
  } else if (!batches.some((batch) => batch.id === state.activeBatchId)) {
    state.activeBatchId =
      batches.find((batch) => batch.running > 0)?.id ?? batches[0]?.id ?? "";
  }
  if (!dashboard.jobs.some((job) => job.id === state.selectedJobId)) {
    state.selectedJobId = dashboard.selectedJobId || "";
    state.drawerOpen = false;
  }
  if (changed) requestRefresh();
  schedulePolling();
}

/** Arguments shared by the dashboard and cockpit reads. */
export function dashboardRequestArgs(): Record<string, unknown> {
  const args: Record<string, unknown> = { limit: 80, scope: "session" };
  const active = conversationRequestId(state.activeConversationId);
  if (active) {
    args.conversation_id = active;
    if (state.activeProject.projectRoot) args.project_root = state.activeProject.projectRoot;
  }
  if (state.selectedJobId) args.selected_job_id = state.selectedJobId;
  return args;
}

export async function fetchDashboard(
  options: { manual?: boolean; force?: boolean } = {},
): Promise<void> {
  if (!state.connected) return;
  const force = Boolean(options.force || options.manual);
  if (dashboardInFlight && !force) return;
  const reqGeneration = state.sessionGeneration;
  dashboardInFlight = true;
  try {
    const payload = await client.state(dashboardRequestArgs());
    if (reqGeneration !== state.sessionGeneration) return;
    const dashboard = first(
      asRecord(payload.dashboard),
      asRecord(asRecord(payload.state).dashboard),
    );
    if (Object.keys(asRecord(dashboard)).length > 0) {
      state.toolError = "";
      commitDashboard(dashboard, true, reqGeneration);
      return;
    }
    if (options.manual) setNotice(t("main.schedulerUnavailable"), "danger");
  } catch {
    if (options.manual) setNotice(t("main.schedulerUnavailable"), "danger");
  } finally {
    dashboardInFlight = false;
  }
}

export function schedulePolling(): void {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  // WebSocket events drive live updates. A slow reconciliation poll only covers a dropped
  // stream or a browser that reconnected while hidden.
  const shouldPoll =
    state.autoRefresh && visibleJobs().some((job) => statusKind(job.status) === "running");
  state.pollTimer = shouldPoll
    ? window.setInterval(() => void pollTick(), POLL_MS)
    : undefined;
}

export async function pollTick(): Promise<void> {
  if (document.hidden) return;
  if (!state.autoRefresh || visibleJobs().every((job) => statusKind(job.status) !== "running")) {
    schedulePolling();
    return;
  }
  await fetchDashboard();
  schedulePolling();
}

export function looksLikeDashboard(value: unknown): boolean {
  const data = asRecord(value);
  const nested = asRecord(first(data.dashboard, data.state, data.data));
  const source = Object.keys(nested).length ? { ...data, ...nested } : data;
  return (
    Array.isArray(source.jobs) ||
    Array.isArray(source.batches) ||
    Array.isArray(source.projects)
  );
}

export function scheduleFullRender(): void {
  requestFullRender();
}
