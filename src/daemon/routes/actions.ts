// Action endpoints (/api/actions/*), host hook-event ingestion, and daemon shutdown.

import * as path from "node:path";

import { probeEnvironmentCapabilities } from "../../jobs/capabilities";
import { isTerminalFailureStatus } from "../../jobs/resolution";
import { statusText } from "../../jobs/status";
import { markOnboardingCompleted } from "../../shared/onboarding";
import {
  readSessionOrchestrationState,
  setSessionOrchestrationMode,
} from "../../shared/session_orchestration";
import {
  checkForUpdate,
  dismissUpdateVersion,
  getUpdateSnapshot,
  performSelfUpgrade,
  prepareMarketplaceMigration,
  readUpdateCache,
} from "../../shared/updater";
import { dismissAttention } from "../../wake/attention";
import { reportPendingCompletions } from "../../wake/notifier";
import {
  confirmPendingCompletions,
  holdPendingCompletions,
  listPendingCompletions,
  patchPendingCompletions,
  pendingCompletionSummary,
} from "../../wake/pending_completions";
import type { HostHookEvent } from "../../adapters/types";
import { browserOpenSuppressed } from "../browser";
import { ensureLogsDir, openDirectoryInFileManager } from "../diagnostics_log";
import { usableExecutorsForManager } from "./settings";
import {
  HttpError,
  asString,
  boundedReason,
  buildUpdaterOptions,
  conversationIdFrom,
  findTask,
  inputRecord,
  isRecord,
  normalizeHookTimestamp,
  nowSeconds,
  numberFrom,
  pickBody,
  pickFlag,
  pickString,
  pickStringList,
  publish,
  publishTask,
  readJsonBody,
  reconciledActiveJobs,
  requireMethod,
  resyncSidebarTitle,
  sendJson,
  type RouteContext,
} from "./shared";

const SESSION_MODE_ACTIVE_STATUSES = new Set(["running", "starting", "queued", "dispatched"]);
const ALLOWED_HOOK_EVENTS = new Set(["stop", "pre_invocation", "session_start", "tool_use"]);

export async function handleActions(ctx: RouteContext, action: string): Promise<void> {
  const { deps, req, res } = ctx;
  requireMethod(ctx, "POST");
  const body = await readJsonBody(req);
  const { manager } = deps;

  if (action === "probe-executors") {
    let logged = false;
    const capabilities = await probeEnvironmentCapabilities({
      forceRefresh: body.force_refresh !== false,
      env: manager.environment(),
      stateDir: manager.stateDir,
      pluginRoot: manager.pluginRoot,
      defaultExecutor: manager.getDefaultExecutor(),
      onProbe: deps.diagnosticsLog
        ? (summary) => {
            logged = true;
            deps.diagnosticsLog?.log("capabilities", summary);
          }
        : undefined,
    });
    if (!logged && deps.diagnosticsLog) {
      const summary = (capabilities.executors ?? [])
        .map((item) => `${item.name}=${item.available ? "ok" : "unavailable"}`)
        .join(" ");
      deps.diagnosticsLog.log("capabilities", `probe_cached ${summary}`.trim());
    }
    sendJson(res, 200, { ok: true, executors: capabilities.executors, capabilities });
    return;
  }

  if (action === "open-logs") {
    const logDir = ensureLogsDir(manager.stateDir || deps.dataDir || "");
    const opener = deps.openLogsDir ?? (browserOpenSuppressed() ? () => false : openDirectoryInFileManager);
    let opened = false;
    try {
      opened = opener(logDir) !== false;
    } catch {
      opened = false;
    }
    sendJson(res, 200, { ok: true, opened, log_dir: logDir });
    return;
  }

  if (action === "onboarding-dismiss") {
    const rawKind = asString(body.kind) || "onboarding";
    if (rawKind !== "onboarding") throw new HttpError(400, 'kind must be "onboarding"');
    const onboarding = markOnboardingCompleted(manager.stateDir);
    publish(deps, "settings", { onboarding_dismissed: rawKind, onboarding });
    sendJson(res, 200, { ok: true, kind: rawKind, onboarding });
    return;
  }

  const updaterOpts = () =>
    buildUpdaterOptions(
      manager.stateDir,
      manager.pluginRoot,
      deps.version,
      deps.updater,
      manager.environment?.() ?? process.env,
    );

  if (action === "check-update") {
    const update = await checkForUpdate({ ...updaterOpts(), force: body.force !== false });
    publish(deps, "settings", { update });
    sendJson(res, 200, { ok: true, update });
    return;
  }

  if (action === "self-upgrade") {
    const result = await performSelfUpgrade(updaterOpts());
    if (!result.ok) {
      sendJson(res, 400, result);
      return;
    }
    publish(deps, "settings", { upgraded_version: result.version, requires_reload: result.requires_reload });
    sendJson(res, 200, result);
    return;
  }

  if (action === "dismiss-update") {
    const requestedVersion = asString(body.version) || readUpdateCache(manager.stateDir).latest_version || "";
    if (!requestedVersion) throw new HttpError(400, "version is required");
    dismissUpdateVersion(manager.stateDir, requestedVersion);
    const update = getUpdateSnapshot(updaterOpts());
    publish(deps, "settings", { update });
    sendJson(res, 200, { ok: true, update });
    return;
  }

  if (action === "prepare-marketplace-migration") {
    const cache = readUpdateCache(manager.stateDir);
    const result = prepareMarketplaceMigration({
      ...updaterOpts(),
      marketplaceId: asString(body.marketplace_id) || cache.marketplace_id || undefined,
    });
    if (!result.ok) {
      sendJson(res, 400, result);
      return;
    }
    publish(deps, "settings", { marketplace_migration_prepared: true });
    sendJson(res, 200, result);
    return;
  }

  if (action === "cleanup-storage") {
    if (!pickFlag(body, "confirm_cleanup", "confirm")) {
      throw new HttpError(400, "cleanup-storage requires confirm_cleanup: true");
    }
    const result = await manager.appJobAction({
      action: "cleanup_storage",
      confirmCleanup: true,
      limit: numberFrom(body.limit, 40),
    });
    publish(deps, "settings", { cleanup_storage: true });
    sendJson(res, 200, result);
    return;
  }

  const conversationId = conversationIdFrom(pickBody(body, "conversation_id", "conversationId"));

  if (action === "session-mode") {
    if (!conversationId) throw new HttpError(400, "conversation_id is required");
    const rawEnabled = body.enabled;
    if (typeof rawEnabled !== "boolean" && rawEnabled !== null) {
      throw new HttpError(400, "enabled must be a boolean or null");
    }
    if (rawEnabled === true && (await usableExecutorsForManager(manager)).length === 0) {
      sendJson(res, 400, {
        ok: false,
        error: "no_enabled_agents",
        message: "No enabled local agents are available. Enable at least one local agent in Settings first.",
      });
      return;
    }
    if (!setSessionOrchestrationMode(conversationId, manager.stateDir, rawEnabled)) {
      throw new HttpError(503, "failed to persist session orchestration mode");
    }
    if (rawEnabled === true) {
      try {
        markOnboardingCompleted(manager.stateDir);
      } catch {
        // Best-effort onboarding completion stamp.
      }
    }
    const state = readSessionOrchestrationState(conversationId, manager.stateDir, manager.environment());
    let activeJobsCount: number | null = null;
    let activeSameCwdCount: number | null = null;
    if (rawEnabled === false) {
      // Soft drain: keep running work alive, but pause auto-return into standby sessions.
      for (const item of listPendingCompletions(manager.stateDir, conversationId)) {
        patchPendingCompletions(
          manager.stateDir,
          { conversationId, ids: [item.id] },
          {
            hold_manual: true,
            hold_reason: item.hold_reason ?? "orchestration_paused",
            auto_return_at: null,
            auto_return_retry_after: null,
          },
        );
      }
      activeJobsCount = 0;
      activeSameCwdCount = 0;
      for (const meta of manager.loadAllMetas()) {
        if (asString(meta.origin_conversation_id) !== conversationId) continue;
        if (!SESSION_MODE_ACTIVE_STATUSES.has(statusText(meta.status))) continue;
        activeJobsCount += 1;
        const hasWorktree = isRecord(meta.worktree) && Object.keys(meta.worktree).length > 0;
        const root = asString(meta.project_root);
        const effectiveCwd = asString(meta.effective_cwd) || root;
        if (!hasWorktree || (root !== "" && effectiveCwd !== "" && path.resolve(effectiveCwd) === path.resolve(root))) {
          activeSameCwdCount += 1;
        }
      }
    } else if (rawEnabled === true) {
      for (const item of listPendingCompletions(manager.stateDir, conversationId)) {
        if (item.hold_reason !== "orchestration_paused") continue;
        patchPendingCompletions(
          manager.stateDir,
          { conversationId, ids: [item.id] },
          { hold_manual: false, hold_reason: null, auto_return_at: null, auto_return_retry_after: null },
        );
      }
    }
    const modePayload = {
      conversation_id: conversationId,
      orchestration_enabled: state.active,
      orchestration_explicit: state.explicit,
    };
    publish(deps, "settings", modePayload, conversationId);
    sendJson(res, 200, {
      ok: true,
      ...modePayload,
      ...(activeJobsCount !== null
        ? { active_jobs_count: activeJobsCount, active_same_cwd_count: activeSameCwdCount ?? 0 }
        : {}),
    });
    return;
  }

  if (action === "dismiss-attention") {
    const jobId = pickString(body, "job_id", "jobId");
    if (!jobId) throw new HttpError(400, "job_id is required");
    const dismissed = dismissAttention(manager.stateDir, {
      jobId,
      nodeId: pickString(body, "node_id", "nodeId"),
      conversationId,
      dismissedAt: nowSeconds(deps),
    });
    const target = findTask(manager, jobId);
    const manageAction = target !== null && isTerminalFailureStatus(target.status) ? "cancel" : "resolve";
    try {
      await manager.manageJob(manageAction, jobId, 20, {
        reason: boundedReason(body.reason) || "dismissed in cockpit",
      });
    } catch {
      // Folded/older nodes may not be resolvable individually; dismissal store still clears alert.
    }
    const updated = findTask(manager, jobId);
    if (updated !== null) publishTask(deps, updated);
    resyncSidebarTitle(deps, conversationId ?? asString(updated?.origin_conversation_id) ?? null);
    publish(deps, "brain", await deps.adapter.getBrainState(conversationId ?? ""), conversationId);
    sendJson(res, 200, { ok: true, dismissed });
    return;
  }

  const pendingId = pickString(body, "pending_id", "pendingId", "job_id");
  const pendingIds = (pickStringList(body, "pending_ids", "pendingIds") ?? []).filter(Boolean);

  if (action === "report-pending") {
    const result = await reportPendingCompletions({
      stateDir: manager.stateDir,
      conversationId,
      id: pendingId,
      ids: pendingIds,
      env: manager.environment(),
      adapter: deps.adapter,
    });
    const reported = pendingCompletionSummary(result.reported);
    publish(deps, "pending", reported, conversationId);
    sendJson(res, 200, { ok: result.ok, reported, detail: result.detail });
    return;
  }

  if (action === "dismiss-pending" || action === "hold-pending") {
    if (!conversationId && !pendingId && pendingIds.length === 0) {
      throw new HttpError(400, "conversation_id or pending_id is required");
    }
    const filter = { conversationId, id: pendingId, ids: pendingIds };
    const items =
      action === "dismiss-pending"
        ? confirmPendingCompletions(manager.stateDir, { ...filter, confirmedBy: "dismissed" })
        : holdPendingCompletions(manager.stateDir, filter);
    const entries = pendingCompletionSummary(items);
    publish(deps, "pending", entries, conversationId);
    sendJson(res, 200, action === "dismiss-pending" ? { ok: true, confirmed: entries } : { ok: true, held: entries });
    return;
  }

  throw new HttpError(404, "not found");
}

export async function handleHookEvent(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  requireMethod(ctx, "POST");
  const body = await readJsonBody(req);
  const eventName = asString(body.event);
  if (!ALLOWED_HOOK_EVENTS.has(eventName)) {
    throw new HttpError(400, "event must be stop, pre_invocation, session_start, or tool_use");
  }
  const conversationId = conversationIdFrom(pickBody(body, "conversationId", "conversation_id")) ?? undefined;
  const projectRoot = pickString(body, "projectRoot", "project_root") ?? undefined;
  const timestamp = normalizeHookTimestamp(body.timestamp);
  const event: HostHookEvent = {
    event: eventName as HostHookEvent["event"],
    conversationId,
    projectRoot,
    payload: inputRecord(body.payload),
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
  await deps.adapter.handleHookEvent(event);
  const brain = conversationId ? await deps.adapter.getBrainState(conversationId) : null;
  publish(deps, "brain", brain, conversationId ?? null, projectRoot ?? null);
  const pending = conversationId
    ? pendingCompletionSummary(listPendingCompletions(deps.manager.stateDir, conversationId))
    : [];
  publish(deps, "pending", pending, conversationId ?? null, projectRoot ?? null);
  sendJson(res, 200, { ok: true, brain, pending });
}

export async function handleShutdown(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  requireMethod(ctx, "POST");
  const body = await readJsonBody(req);
  const activeJobs = reconciledActiveJobs(deps.manager);
  const force = body.force === true;
  if (activeJobs.length > 0 && !force) {
    sendJson(res, 409, { ok: false, error: "active jobs are still running", active_jobs: activeJobs.length });
    return;
  }
  const canceled: string[] = [];
  if (force) {
    for (const meta of activeJobs) {
      const jobId = asString(meta.job_id);
      if (!jobId) continue;
      try {
        await deps.manager.manageJob("cancel", jobId);
        canceled.push(jobId);
      } catch {
        // Record vanished between scan and cancellation.
      }
    }
  }
  sendJson(res, 200, { ok: true, shutting_down: true, canceled_jobs: canceled });
  setTimeout(() => {
    deps.onShutdown?.();
  }, 10);
}
