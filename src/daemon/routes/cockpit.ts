// Cockpit state and delegation benchmark read endpoints.

import { buildCockpitState } from "../../cockpit/bridge/state_builder";
import { getDoctorSnapshotAsync } from "../../cockpit/doctor";
import { probeEnvironmentCapabilities } from "../../jobs/capabilities";
import { ALL_PROJECTS_ROOT } from "../../jobs/types";
import { getBackendBuildInfo } from "../../shared/build_info";
import type { PanelConversationScope } from "../../shared/panel_session";
import {
  formatDiagnosticsBundle,
  logsDirPath,
  readDiagnosticsLogTail,
} from "../diagnostics_log";
import {
  asString,
  conversationIdFrom,
  numberFrom,
  requireMethod,
  sendJson,
  type Dict,
  type RouteContext,
} from "./shared";

export async function handleCockpitState(ctx: RouteContext): Promise<void> {
  const { deps, res, url } = ctx;
  requireMethod(ctx, "GET");
  const requested =
    conversationIdFrom(
      url.searchParams.get("conversation_id") ??
        url.searchParams.get("conversationId"),
    ) ?? "";
  deps.eventBus?.recordHttpPresence(requested || null);
  const project = asString(url.searchParams.get("project_root"));
  const unbound =
    !requested && (url.searchParams.get("unbound") === "true" || !project);
  const conversationScope: PanelConversationScope = unbound
    ? { mode: "unbound" }
    : requested
      ? { mode: "session", conversationId: requested }
      : { mode: "auto" };
  const options: Dict = {
    projectRoot: unbound ? ALL_PROJECTS_ROOT : project || null,
    batchId: asString(url.searchParams.get("batch_id")) || null,
    window: asString(url.searchParams.get("window")) || null,
    conversationId: requested || null,
    conversationScope,
    scope:
      asString(url.searchParams.get("scope")) || (unbound ? "session" : null),
    limit: numberFrom(url.searchParams.get("limit"), 40),
    selectedJobId: asString(url.searchParams.get("selected_job_id")) || null,
    hostAdapter: deps.adapter,
    unbound,
  };
  if (!deps.cockpitStateBuilder) {
    try {
      options.capabilities =
        typeof deps.manager.capabilities === "function"
          ? await deps.manager.capabilities()
          : await probeEnvironmentCapabilities({
              env: deps.manager.environment?.() ?? process.env,
              stateDir: deps.manager.stateDir,
              pluginRoot: deps.manager.pluginRoot,
              defaultExecutor: deps.manager.getDefaultExecutor?.() ?? "dsh",
              hostAdapter: deps.adapter,
              onProbe: deps.diagnosticsLog
                ? (summary) => deps.diagnosticsLog?.log("capabilities", summary)
                : undefined,
            });
    } catch {
      // Best-effort: buildCockpitState falls back to cached/default capabilities.
    }
  }
  if (!unbound && requested) {
    try {
      const brain = await deps.adapter.getBrainState(requested);
      // Only an authoritative Language Server RPC verdict may override
      // fresher local signals (`brawn.db` / `transcript.jsonl`).
      options.rpcBrainActive =
        brain && brain.source === "ls_rpc" ? brain.brain_active : null;
    } catch {
      options.rpcBrainActive = null;
    }
  }
  const state = deps.cockpitStateBuilder
    ? deps.cockpitStateBuilder(options)
    : (buildCockpitState(deps.manager, deps.monitor, options) as unknown as Dict);
  // `dashboard.all_jobs` is an internal bridge aggregate already reflected in
  // `summary` and `session_scorecard`; never double-serialize it over HTTP.
  const rawDashboard = state.dashboard;
  const wireState =
    rawDashboard &&
    typeof rawDashboard === "object" &&
    !Array.isArray(rawDashboard) &&
    "all_jobs" in rawDashboard
      ? {
          ...state,
          dashboard: (() => {
            const { all_jobs: _omit, ...rest } = rawDashboard as Dict;
            return rest;
          })(),
        }
      : state;
  sendJson(res, 200, { ...wireState, ok: true });
}

export function handleBenchmark(ctx: RouteContext): void {
  const { deps, res, url } = ctx;
  requireMethod(ctx, "GET");
  if (typeof deps.manager.summarizeDelegationBenchmark !== "function") {
    sendJson(res, 200, {
      ok: true,
      totals: {
        scanned_jobs: 0,
        included_jobs: 0,
        excluded_jobs: 0,
        task_chains: 0,
        strategy_count: 0,
        frontier_count: 0,
        dominated_count: 0,
        insufficient_data_count: 0,
      },
      latency_metric: "median",
      min_samples: 1,
      strategies: [],
      frontier: [],
      dominated: [],
      granularity_curve: [],
    });
    return;
  }
  const project = asString(url.searchParams.get("project_root"));
  const rawSinceDays = url.searchParams.get("since_days");
  const parsedSinceDays =
    rawSinceDays !== null && rawSinceDays.trim() !== ""
      ? numberFrom(rawSinceDays, Number.NaN)
      : Number.NaN;
  const sinceDays =
    Number.isFinite(parsedSinceDays) && parsedSinceDays > 0
      ? parsedSinceDays
      : null;
  const report = deps.manager.summarizeDelegationBenchmark({
    projectRoot: project && project !== ALL_PROJECTS_ROOT ? project : null,
    sinceDays,
  });
  sendJson(res, 200, { ok: true, ...report });
}

export async function handleDiagnostics(ctx: RouteContext): Promise<void> {
  const { deps, res } = ctx;
  requireMethod(ctx, "GET");
  const manager = deps.manager;
  const stateDir = manager.stateDir || deps.dataDir || "";
  const env = manager.environment?.() ?? process.env;
  const defaultExecutor = manager.getDefaultExecutor?.() ?? null;
  const doctor = await getDoctorSnapshotAsync({
    stateDir,
    jobsDir: manager.jobsDir,
    worktreesDir: manager.worktreesDir,
    appDataDir: manager.appDataDir,
    hostAdapter: deps.adapter,
    pluginRoot: manager.pluginRoot,
    env,
    defaultExecutor,
  });
  const buildInfo = getBackendBuildInfo();
  const logDir = deps.diagnosticsLog?.logDir ?? logsDirPath(stateDir);
  const abnormalExits = deps.diagnosticsLog
    ? [...deps.diagnosticsLog.abnormalExits]
    : [];
  const tailLines = deps.diagnosticsLog
    ? deps.diagnosticsLog.readTail()
    : readDiagnosticsLogTail(stateDir);
  const text = formatDiagnosticsBundle({
    doctor,
    buildInfo,
    abnormalExits,
    tailLines,
  });
  sendJson(res, 200, {
    ok: true,
    text,
    log_dir: logDir,
    abnormal_exits: abnormalExits,
  });
}
