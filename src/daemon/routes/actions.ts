// Action endpoints (/api/actions/*), host hook-event ingestion, and daemon shutdown.

import * as path from "node:path";
import * as z from "zod/mini";

import { clearCapabilityCache, probeEnvironmentCapabilities } from "../../jobs/capabilities";
import { invalidateExecutorAuthReadiness } from "../../jobs/executors/auth_readiness";
import { isTerminalFailureStatus } from "../../jobs/resolution";
import { statusText } from "../../jobs/status";
import { markOnboardingCompleted } from "../../shared/onboarding";
import { readSessionOrchestrationState, setSessionOrchestrationMode } from "../../shared/session_orchestration";
import {
  checkForUpdate,
  dismissUpdateVersion,
  getUpdateSnapshot,
  performSelfUpgrade,
  prepareMarketplaceMigration,
  readUpdateCache,
} from "../../shared/updater";
import { dismissAttention } from "../../wake/attention";
import { reportPendingCompletions } from "../../wake/tick";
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
import { NativeOpenError, openExecutorLogin } from "../native_open";
import { usableExecutorsForManager } from "./settings";
import {
  HttpError,
  aliasSchema,
  asString,
  buildUpdaterOptions,
  conversationIdFrom,
  findTask,
  isRecord,
  normalizeHookTimestamp,
  nowSeconds,
  parseBody,
  publish,
  publishTask,
  readJsonBody,
  reconciledActiveJobs,
  requireMethod,
  resyncSidebarTitle,
  sendJson,
  zBoundedReason,
  zConversationId,
  zFlag,
  zNumberOr,
  zOptionalInt,
  zStringList,
  zTrimmed,
  type RouteContext,
} from "./shared";

const SESSION_MODE_ACTIVE_STATUSES = new Set(["running", "starting", "queued", "dispatched"]);

const executorLoginSchema = z.object({
  executor: z.pipe(
    z.transform((v) => statusText(v)),
    z.enum(["dsh", "claude", "codex", "agy"], {
      error: "executor must be one of dsh, claude, codex, agy",
    }),
  ),
  mode: z.pipe(
    z.transform((v) => asString(v) || "open"),
    z.enum(["open", "command"], { error: 'mode must be "open" or "command"' }),
  ),
});

const onboardingDismissSchema = z.object({
  kind: z.pipe(z.transform((v) => asString(v) || "onboarding"), z.literal("onboarding", { error: 'kind must be "onboarding"' })),
});
const cleanupStorageSchema = z.looseObject({ limit: zNumberOr(40) }).check(
  z.refine((b) => b.confirm_cleanup === true || b.confirm === true, {
    error: "cleanup-storage requires confirm_cleanup: true",
  }),
);
const sessionModeSchema = aliasSchema(
  { conversation_id: ["conversation_id", "conversationId"] },
  z.object({
    conversation_id: z.pipe(z.transform((v) => conversationIdFrom(v)), z.string({ error: "conversation_id is required" })),
    enabled: z.nullable(z.boolean({ error: "enabled must be a boolean or null" })),
  }),
);
const dismissAttentionSchema = aliasSchema(
  { conversation_id: ["conversation_id", "conversationId"], job_id: ["job_id", "jobId"], node_id: ["node_id", "nodeId"] },
  z.object({
    conversation_id: zConversationId,
    job_id: z.pipe(z.transform((v) => asString(v) || null), z.string({ error: "job_id is required" })),
    node_id: zTrimmed,
    reason: zBoundedReason,
  }),
);
const pendingActionSchema = z.pipe(
  aliasSchema(
    {
      conversation_id: ["conversation_id", "conversationId"],
      pending_id: ["pending_id", "pendingId", "job_id"],
      pending_ids: ["pending_ids", "pendingIds"],
    },
    z.object({
      conversation_id: zConversationId,
      pending_id: zTrimmed,
      pending_ids: zStringList,
    }),
  ),
  z.transform((p) => ({ ...p, pending_ids: (p.pending_ids ?? []).filter(Boolean) })),
);
const hookEventSchema = aliasSchema(
  { conversationId: ["conversationId", "conversation_id"], projectRoot: ["projectRoot", "project_root"] },
  z.object({
    event: z.pipe(
      z.transform((v) => asString(v)),
      z.enum(["stop", "pre_invocation", "session_start", "tool_use"], {
        error: "event must be stop, pre_invocation, session_start, or tool_use",
      }),
    ),
    conversationId: z.pipe(zConversationId, z.transform((v) => v ?? undefined)),
    projectRoot: z.pipe(zTrimmed, z.transform((v) => v ?? undefined)),
    timestamp: z.pipe(z.transform((v) => normalizeHookTimestamp(v)), z.optional(z.number())),
    payload: z.catch(z.record(z.string(), z.unknown()), {}),
  }),
);
const shutdownSchema = z.object({
  force: zFlag,
  drain_when_idle: z.optional(z.boolean()),
});
const mcpReadySchema = aliasSchema(
  {
    client_name: ["client_name", "clientName"],
    client_version: ["client_version", "clientVersion"],
  },
  z.object({
    pid: z.optional(zOptionalInt),
    source: z.optional(zTrimmed),
    client_name: z.optional(zTrimmed),
    client_version: z.optional(zTrimmed),
  }),
);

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

  if (action === "executor-login") {
    const { executor, mode } = parseBody(executorLoginSchema, body);
    invalidateExecutorAuthReadiness(executor);
    clearCapabilityCache();
    let result: Awaited<ReturnType<typeof openExecutorLogin>>;
    try {
      result = await openExecutorLogin(executor, {
        mode,
        env: manager.environment?.() ?? process.env,
        launcher: deps.nativeOpenLauncher,
      });
    } catch (error) {
      if (error instanceof NativeOpenError) throw new HttpError(error.status, error.message);
      throw error;
    }
    publish(deps, "settings", { executor_login: executor });
    sendJson(res, 200, result);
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
    const { kind } = parseBody(onboardingDismissSchema, body);
    const onboarding = markOnboardingCompleted(manager.stateDir);
    publish(deps, "settings", { onboarding_dismissed: kind, onboarding });
    sendJson(res, 200, { ok: true, kind, onboarding });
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
    const { limit } = parseBody(cleanupStorageSchema, body);
    const result = await manager.appJobAction({ action: "cleanup_storage", confirmCleanup: true, limit });
    publish(deps, "settings", { cleanup_storage: true });
    sendJson(res, 200, result);
    return;
  }

  if (action === "session-mode") {
    const { conversation_id: conversationId, enabled: rawEnabled } = parseBody(sessionModeSchema, body);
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
    const { conversation_id: conversationId, job_id: jobId, node_id: nodeId, reason } = parseBody(
      dismissAttentionSchema,
      body,
    );
    const dismissed = dismissAttention(manager.stateDir, {
      jobId,
      nodeId,
      conversationId,
      dismissedAt: nowSeconds(deps),
    });
    const target = findTask(manager, jobId);
    const manageAction = target !== null && isTerminalFailureStatus(target.status) ? "cancel" : "resolve";
    try {
      await manager.manageJob(manageAction, jobId, 20, { reason: reason || "dismissed in cockpit" });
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

  if (action === "report-pending" || action === "dismiss-pending" || action === "hold-pending") {
    const { conversation_id: conversationId, pending_id: pendingId, pending_ids: pendingIds } = parseBody(
      pendingActionSchema,
      body,
    );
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
  const parsed = parseBody(hookEventSchema, await readJsonBody(req));
  const event: HostHookEvent = {
    event: parsed.event,
    conversationId: parsed.conversationId,
    projectRoot: parsed.projectRoot,
    payload: parsed.payload,
    ...(parsed.timestamp !== undefined ? { timestamp: parsed.timestamp } : {}),
  };
  await deps.adapter.handleHookEvent(event);
  const brain = parsed.conversationId ? await deps.adapter.getBrainState(parsed.conversationId) : null;
  publish(deps, "brain", brain, parsed.conversationId ?? null, parsed.projectRoot ?? null);
  const pending = parsed.conversationId
    ? pendingCompletionSummary(listPendingCompletions(deps.manager.stateDir, parsed.conversationId))
    : [];
  publish(deps, "pending", pending, parsed.conversationId ?? null, parsed.projectRoot ?? null);
  sendJson(res, 200, { ok: true, brain, pending });
}

export async function handleMcpReady(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  requireMethod(ctx, "POST");
  const parsed = parseBody(mcpReadySchema, await readJsonBody(req));
  const state = deps.onMcpReady?.({
    ...(parsed.pid != null ? { pid: parsed.pid } : {}),
    ...(parsed.source ? { source: parsed.source } : {}),
    ...(parsed.client_name ? { clientName: parsed.client_name } : {}),
    ...(parsed.client_version ? { clientVersion: parsed.client_version } : {}),
  });
  sendJson(res, 200, {
    ok: true,
    ...(state ?? { ready_at: nowSeconds(deps), settle_sec: 0, startup_grace_sec: 0 }),
  });
}

export async function handleShutdown(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  requireMethod(ctx, "POST");
  const { force, drain_when_idle: drainWhenIdle } = parseBody(shutdownSchema, await readJsonBody(req));
  const activeJobs = reconciledActiveJobs(deps.manager);
  if (activeJobs.length > 0 && !force) {
    if (drainWhenIdle === true) {
      deps.requestIdleDrain?.();
      sendJson(res, 409, {
        ok: false,
        error: "active jobs are still running",
        active_jobs: activeJobs.length,
        draining: true,
      });
      return;
    }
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
