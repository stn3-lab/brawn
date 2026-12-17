// Action endpoints (/api/actions/*), host hook-event ingestion, and daemon shutdown.

import * as os from "node:os";
import * as path from "node:path";

import { probeEnvironmentCapabilities } from "../../jobs/capabilities";
import { isTerminalFailureStatus } from "../../jobs/resolution";
import { statusText } from "../../jobs/status";
import { SERVER_VERSION } from "../../shared/constants";
import { markOnboardingCompleted } from "../../shared/onboarding";
import {
  pauseAllActiveOrchestrationSessions,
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
  clampInt,
  conversationIdFrom,
  delay,
  findTask,
  inputRecord,
  isRecord,
  normalizeHookTimestamp,
  nowSeconds,
  numberFrom,
  publish,
  publishTask,
  readJsonBody,
  reconciledActiveJobs,
  requireMethod,
  resyncSidebarTitle,
  sendJson,
  type Dict,
  type RouteContext,
} from "./shared";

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
    sendJson(res, 200, {
      ok: true,
      executors: capabilities.executors,
      capabilities,
    });
    return;
  }

  if (action === "open-logs") {
    const stateDir = manager.stateDir || deps.dataDir || "";
    const logDir = ensureLogsDir(stateDir);
    const opener =
      deps.openLogsDir ??
      (browserOpenSuppressed() ? () => false : openDirectoryInFileManager);
    let opened = false;
    try {
      opened = opener(logDir) !== false;
    } catch {
      opened = false;
    }
    sendJson(res, 200, {
      ok: true,
      opened,
      log_dir: logDir,
    });
    return;
  }

  if (action === "onboarding-dismiss") {
    const rawKind = asString(body.kind) || "onboarding";
    if (rawKind !== "onboarding") {
      throw new HttpError(400, 'kind must be "onboarding"');
    }
    const onboarding = markOnboardingCompleted(manager.stateDir);
    publish(deps, "settings", {
      onboarding_dismissed: rawKind,
      onboarding,
    });
    sendJson(res, 200, { ok: true, kind: rawKind, onboarding });
    return;
  }

  if (action === "check-update") {
    const env = manager.environment?.() ?? process.env;
    const hooks = deps.updater ?? {};
    const update = await checkForUpdate({
      stateDir: manager.stateDir,
      pluginRoot: hooks.pluginRoot ?? manager.pluginRoot,
      currentVersion: hooks.currentVersion ?? deps.version ?? SERVER_VERSION,
      platform: hooks.platform,
      homeDir: hooks.homeDir ?? env.HOME ?? env.USERPROFILE ?? undefined,
      configPath: hooks.configPath,
      now: hooks.now,
      fetchImpl: hooks.fetchImpl,
      releaseApiUrl: hooks.releaseApiUrl,
      env,
      force: body.force !== false,
    });
    publish(deps, "settings", { update });
    sendJson(res, 200, { ok: true, update });
    return;
  }

  if (action === "self-upgrade") {
    const env = manager.environment?.() ?? process.env;
    const hooks = deps.updater ?? {};
    const result = await performSelfUpgrade({
      stateDir: manager.stateDir,
      pluginRoot: hooks.pluginRoot ?? manager.pluginRoot,
      currentVersion: hooks.currentVersion ?? deps.version ?? SERVER_VERSION,
      platform: hooks.platform,
      homeDir: hooks.homeDir ?? env.HOME ?? env.USERPROFILE ?? undefined,
      configPath: hooks.configPath,
      now: hooks.now,
      fetchImpl: hooks.fetchImpl,
      releaseApiUrl: hooks.releaseApiUrl,
      env,
    });
    if (!result.ok) {
      sendJson(res, 400, result);
      return;
    }
    publish(deps, "settings", {
      upgraded_version: result.version,
      requires_reload: result.requires_reload,
    });
    sendJson(res, 200, result);
    return;
  }

  if (action === "dismiss-update") {
    const env = manager.environment?.() ?? process.env;
    const hooks = deps.updater ?? {};
    const requestedVersion =
      asString(body.version) || readUpdateCache(manager.stateDir).latest_version || "";
    if (!requestedVersion) {
      throw new HttpError(400, "version is required");
    }
    dismissUpdateVersion(manager.stateDir, requestedVersion);
    const update = getUpdateSnapshot({
      stateDir: manager.stateDir,
      pluginRoot: hooks.pluginRoot ?? manager.pluginRoot,
      currentVersion: hooks.currentVersion ?? deps.version ?? SERVER_VERSION,
      platform: hooks.platform,
      homeDir: hooks.homeDir ?? env.HOME ?? env.USERPROFILE ?? undefined,
      configPath: hooks.configPath,
      env,
    });
    publish(deps, "settings", { update });
    sendJson(res, 200, { ok: true, update });
    return;
  }

  if (action === "prepare-marketplace-migration") {
    const env = manager.environment?.() ?? process.env;
    const hooks = deps.updater ?? {};
    const cache = readUpdateCache(manager.stateDir);
    const result = prepareMarketplaceMigration({
      stateDir: manager.stateDir,
      pluginRoot: hooks.pluginRoot ?? manager.pluginRoot,
      marketplaceId: asString(body.marketplace_id) || cache.marketplace_id || undefined,
      homeDir: hooks.homeDir ?? env.HOME ?? env.USERPROFILE ?? undefined,
      configPath: hooks.configPath,
      env,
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
    if (body.confirm_cleanup !== true && body.confirm !== true) {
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

  if (action === "session-mode") {
    const conversationId = conversationIdFrom(
      body.conversation_id ?? body.conversationId,
    );
    if (!conversationId) {
      throw new HttpError(400, "conversation_id is required");
    }
    const rawEnabled = body.enabled;
    if (typeof rawEnabled !== "boolean" && rawEnabled !== null) {
      throw new HttpError(400, "enabled must be a boolean or null");
    }
    if (rawEnabled === true) {
      const usable = await usableExecutorsForManager(manager);
      if (usable.length === 0) {
        sendJson(res, 400, {
          ok: false,
          error: "no_enabled_agents",
          message:
            "No enabled local agents are available. Enable at least one local agent in Settings first.",
        });
        return;
      }
    }
    const saved = setSessionOrchestrationMode(
      conversationId,
      manager.stateDir,
      rawEnabled,
    );
    if (!saved) {
      throw new HttpError(503, "failed to persist session orchestration mode");
    }
    if (rawEnabled === true) {
      try {
        markOnboardingCompleted(manager.stateDir);
      } catch {
        // Best-effort onboarding completion stamp.
      }
    }
    const state = readSessionOrchestrationState(
      conversationId,
      manager.stateDir,
      manager.environment(),
    );
    let activeJobsCount: number | null = null;
    let activeSameCwdCount: number | null = null;
    if (rawEnabled === false) {
      // Soft drain: keep running work alive, but stop auto-returning deferred
      // completions into a session the user just put on standby.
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
      const activeStatuses = new Set([
        "running",
        "starting",
        "queued",
        "dispatched",
      ]);
      activeJobsCount = 0;
      activeSameCwdCount = 0;
      for (const meta of manager.loadAllMetas()) {
        if (asString(meta.origin_conversation_id) !== conversationId) continue;
        if (!activeStatuses.has(statusText(meta.status))) continue;
        activeJobsCount += 1;
        const worktree =
          meta.worktree !== null &&
          typeof meta.worktree === "object" &&
          !Array.isArray(meta.worktree)
            ? (meta.worktree as Dict)
            : null;
        const hasWorktree = worktree !== null && Object.keys(worktree).length > 0;
        const root = asString(meta.project_root);
        const effectiveCwd = asString(meta.effective_cwd) || root;
        if (
          !hasWorktree ||
          (root !== "" &&
            effectiveCwd !== "" &&
            path.resolve(effectiveCwd) === path.resolve(root))
        ) {
          activeSameCwdCount += 1;
        }
      }
    } else if (rawEnabled === true) {
      // Re-enabling resumes only the soft-drain holds; manual user holds and
      // topic switches stay untouched.
      for (const item of listPendingCompletions(manager.stateDir, conversationId)) {
        if (item.hold_reason !== "orchestration_paused") continue;
        patchPendingCompletions(
          manager.stateDir,
          { conversationId, ids: [item.id] },
          {
            hold_manual: false,
            hold_reason: null,
            auto_return_at: null,
            auto_return_retry_after: null,
          },
        );
      }
    }
    publish(
      deps,
      "settings",
      {
        conversation_id: conversationId,
        orchestration_enabled: state.active,
        orchestration_explicit: state.explicit,
      },
      conversationId,
    );
    sendJson(res, 200, {
      ok: true,
      conversation_id: conversationId,
      orchestration_enabled: state.active,
      orchestration_explicit: state.explicit,
      ...(activeJobsCount !== null
        ? {
            active_jobs_count: activeJobsCount,
            active_same_cwd_count: activeSameCwdCount ?? 0,
          }
        : {}),
    });
    return;
  }

  if (action === "dismiss-attention") {
    const jobId = asString(body.job_id ?? body.jobId);
    if (!jobId) throw new HttpError(400, "job_id is required");
    const conversationId = conversationIdFrom(
      body.conversation_id ?? body.conversationId,
    );
    const dismissed = dismissAttention(manager.stateDir, {
      jobId,
      nodeId: asString(body.node_id ?? body.nodeId) || null,
      conversationId,
      dismissedAt: nowSeconds(deps),
    });
    // Persist the same intent on the task itself so every surface (MCP
    // list/inspect, sidebar badges, scorecards) sees it as dismissed. A
    // terminal failure uses cancel's dismiss semantics; anything else falls
    // back to the explicit resolve action.
    const target = findTask(manager, jobId);
    try {
      if (target !== null && isTerminalFailureStatus(target.status)) {
        await manager.manageJob("cancel", jobId, 20, {
          reason: boundedReason(body.reason) || "dismissed in cockpit",
        });
      } else {
        await manager.manageJob("resolve", jobId, 20, {
          reason: boundedReason(body.reason) || "dismissed in cockpit",
        });
      }
    } catch {
      // Folded/older nodes may not be resolvable individually; the dismissal
      // store above still clears the cockpit alert.
    }
    const updated = findTask(manager, jobId);
    if (updated !== null) publishTask(deps, updated);
    resyncSidebarTitle(
      deps,
      conversationId ?? asString(updated?.origin_conversation_id) ?? null,
    );
    publish(deps, "brain", await deps.adapter.getBrainState(conversationId ?? ""), conversationId);
    sendJson(res, 200, { ok: true, dismissed });
    return;
  }

  const conversationId = conversationIdFrom(
    body.conversation_id ?? body.conversationId,
  );
  const pendingId = asString(body.pending_id ?? body.pendingId ?? body.job_id) || null;
  const rawPendingIds = Array.isArray(body.pending_ids)
    ? body.pending_ids
    : Array.isArray(body.pendingIds)
      ? body.pendingIds
      : [];
  const pendingIds = rawPendingIds.map(String).filter(Boolean);

  if (action === "report-pending") {
    const result = await reportPendingCompletions({
      stateDir: manager.stateDir,
      conversationId,
      id: pendingId,
      ids: pendingIds,
    });
    const reported = pendingCompletionSummary(result.reported);
    publish(deps, "pending", reported, conversationId);
    sendJson(res, 200, { ok: result.ok, reported, detail: result.detail });
    return;
  }

  if (action === "dismiss-pending") {
    if (!conversationId && !pendingId && pendingIds.length === 0) {
      throw new HttpError(400, "conversation_id or pending_id is required");
    }
    const confirmed = confirmPendingCompletions(manager.stateDir, {
      conversationId,
      id: pendingId,
      ids: pendingIds,
      confirmedBy: "dismissed",
    });
    const entries = pendingCompletionSummary(confirmed);
    publish(deps, "pending", entries, conversationId);
    sendJson(res, 200, { ok: true, confirmed: entries });
    return;
  }

  if (action === "hold-pending") {
    if (!conversationId && !pendingId && pendingIds.length === 0) {
      throw new HttpError(400, "conversation_id or pending_id is required");
    }
    const held = holdPendingCompletions(manager.stateDir, {
      conversationId,
      id: pendingId,
      ids: pendingIds,
    });
    const entries = pendingCompletionSummary(held);
    publish(deps, "pending", entries, conversationId);
    sendJson(res, 200, { ok: true, held: entries });
    return;
  }

  throw new HttpError(404, "not found");
}

export async function handleHookEvent(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  requireMethod(ctx, "POST");
  const body = await readJsonBody(req);
  const eventName = asString(body.event);
  const allowed = new Set(["stop", "pre_invocation", "session_start", "tool_use"]);
  if (!allowed.has(eventName)) {
    throw new HttpError(400, "event must be stop, pre_invocation, session_start, or tool_use");
  }
  const conversationId =
    conversationIdFrom(body.conversationId ?? body.conversation_id) ?? undefined;
  const projectRoot =
    asString(body.projectRoot ?? body.project_root) || undefined;
  const event: HostHookEvent = {
    event: eventName as HostHookEvent["event"],
    conversationId,
    projectRoot,
    payload: inputRecord(body.payload),
    timestamp: normalizeHookTimestamp(body.timestamp),
  };
  if (event.timestamp === undefined) delete event.timestamp;
  await deps.adapter.handleHookEvent(event);
  const brain = conversationId
    ? await deps.adapter.getBrainState(conversationId)
    : null;
  publish(deps, "brain", brain, conversationId ?? null, projectRoot ?? null);
  const pending = conversationId
    ? pendingCompletionSummary(
        listPendingCompletions(deps.manager.stateDir, conversationId),
      )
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
    sendJson(res, 409, {
      ok: false,
      error: "active jobs are still running",
      active_jobs: activeJobs.length,
    });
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
        // A record that vanished between the scan and cancellation is done.
      }
    }
  }
  sendJson(res, 200, {
    ok: true,
    shutting_down: true,
    canceled_jobs: canceled,
  });
  setTimeout(() => {
    deps.onShutdown?.();
  }, 10);
}

