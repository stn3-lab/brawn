// Cockpit state and delegation benchmark read endpoints.

import { getHostCapabilities } from "../../adapters/types";
import { buildCockpitState } from "../../cockpit/bridge/state_builder";
import { getDoctorSnapshotAsync } from "../../cockpit/doctor";
import { probeEnvironmentCapabilities } from "../../jobs/capabilities";
import { isTerminalFailureStatus } from "../../jobs/resolution";
import { ALL_PROJECTS_ROOT } from "../../jobs/types";
import { getBackendBuildInfo } from "../../shared/build_info";
import { readConversationState } from "../../shared/conversation_state";
import type { PanelConversationScope } from "../../shared/panel_session";
import { isDict, readBoundedTail } from "../../shared/utils";
import { browserOpenSuppressed, daemonPanelUrl, openBrowser } from "../browser";
import {
  formatDiagnosticsBundle,
  logsDirPath,
  readDiagnosticsLogTail,
  type DiagnosticJobFailure,
  type DiagnosticWakeAudit,
} from "../diagnostics_log";
import { maybeLazyReconcileConversationTitle } from "../sidebar_titles";
import {
  asString,
  conversationIdFrom,
  daemonPort,
  hostIdFromRequest,
  numberFrom,
  pickBody,
  readJsonBody,
  requireMethod,
  resolveRequestAdapter,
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
  const requestedHost =
    asString(url.searchParams.get("host") ?? url.searchParams.get("host_id")).toLowerCase() ||
    (requested
      ? asString(readConversationState(requested, deps.manager.stateDir).host_id).toLowerCase()
      : "") ||
    null;
  const effectiveAdapter = resolveRequestAdapter(deps, requestedHost);
  const unbound =
    !requested && (url.searchParams.get("unbound") === "true" || !project);
  if (!unbound && requested && getHostCapabilities(effectiveAdapter).supportsSidebarTitle) {
    maybeLazyReconcileConversationTitle(deps.manager, effectiveAdapter, requested);
  }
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
    hostAdapter: effectiveAdapter,
    hostRegistry: deps.registry,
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
              hostAdapter: effectiveAdapter,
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
      const brain = await effectiveAdapter.getBrainState(requested);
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

/** Build the authenticated browser Cockpit URL and optionally launch it. */
export async function handleOpenCockpit(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  requireMethod(ctx, "POST");
  const body = await readJsonBody(req);
  const conversationId = conversationIdFrom(
    pickBody(body, "conversation_id", "conversationId", "session_id", "sessionId"),
  );
  const hostId = hostIdFromRequest(req, body) ?? deps.adapter.name;
  const shouldOpen = body.open_browser !== false && body.openBrowser !== false;
  const port = daemonPort(req);
  const url =
    port > 0
      ? daemonPanelUrl(port, deps.token, {
          conversationId,
          host: hostId,
        })
      : "";
  let opened = false;
  if (shouldOpen && url) {
    if (deps.openBrowser) {
      try {
        deps.openBrowser(url);
        opened = true;
      } catch {
        opened = false;
      }
    } else if (!browserOpenSuppressed()) {
      opened = openBrowser(url);
    }
  }
  sendJson(res, 200, {
    ok: true,
    url,
    opened,
    conversation_id: conversationId,
    host_id: hostId,
  });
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

function collectDiagnosticJobSnapshots(metas: readonly Dict[]): {
  recentFailures: DiagnosticJobFailure[];
  recentWakeAudits: DiagnosticWakeAudit[];
} {
  const byRecency = [...metas].sort(
    (a, b) =>
      numberFrom(b.finished_at ?? b.created_at, 0) -
      numberFrom(a.finished_at ?? a.created_at, 0),
  );
  const recentFailures: DiagnosticJobFailure[] = [];
  const recentWakeAudits: DiagnosticWakeAudit[] = [];

  for (const meta of byRecency) {
    const jobId = asString(meta.job_id);
    if (!jobId) continue;
    const status = asString(meta.status).toLowerCase();

    if (recentFailures.length < 5 && isTerminalFailureStatus(status)) {
      const stderrPath = asString(meta.stderr_path);
      const stdoutPath = asString(meta.stdout_path);
      const finishedSec = Number(meta.finished_at ?? 0);
      const reason =
        asString(meta.failure_reason) ||
        asString(meta.loop_warning_reason) ||
        asString(meta.timeout_reason) ||
        null;
      recentFailures.push({
        job_id: jobId,
        executor: asString(meta.executor) || "unknown",
        status,
        exit_code: Number.isInteger(meta.exit_code) ? Number(meta.exit_code) : null,
        reason,
        finished_at:
          Number.isFinite(finishedSec) && finishedSec > 0
            ? new Date(finishedSec * 1000).toISOString()
            : null,
        stderr_tail: stderrPath ? readBoundedTail(stderrPath, 1024).trim() || null : null,
        stdout_tail: stdoutPath ? readBoundedTail(stdoutPath, 1024).trim() || null : null,
      });
    }

    if (recentWakeAudits.length < 5 && isDict(meta.wake_delivery)) {
      const wd = meta.wake_delivery;
      recentWakeAudits.push({
        job_id: jobId,
        status: status || "unknown",
        verified: wd.verified === true,
        verification: asString(wd.verification) || "unknown",
        attempts: Math.max(0, Math.trunc(numberFrom(wd.attempts, 0))),
        resolution_reason: asString(wd.resolution_reason) || null,
        last_error: asString(wd.last_error) || null,
        exhausted: wd.exhausted === true,
      });
    }

    if (recentFailures.length >= 5 && recentWakeAudits.length >= 5) {
      break;
    }
  }
  return { recentFailures, recentWakeAudits };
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
  let recentFailures: DiagnosticJobFailure[] = [];
  let recentWakeAudits: DiagnosticWakeAudit[] = [];
  try {
    const snapshots = collectDiagnosticJobSnapshots(manager.loadAllMetas());
    recentFailures = snapshots.recentFailures;
    recentWakeAudits = snapshots.recentWakeAudits;
  } catch {
    // Best-effort snapshot collection; diagnostics endpoint must still return doctor + logs.
  }
  const text = formatDiagnosticsBundle({
    doctor,
    buildInfo,
    abnormalExits,
    tailLines,
    recentFailures,
    recentWakeAudits,
  });
  sendJson(res, 200, {
    ok: true,
    text,
    log_dir: logDir,
    abnormal_exits: abnormalExits,
  });
}
