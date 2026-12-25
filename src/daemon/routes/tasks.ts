// Task lifecycle routes (/api/tasks and /api/tasks/:id/*).

import * as path from "node:path";
import * as z from "zod/mini";

import { ALL_PROJECTS_ROOT, DISPATCH_LIMITS } from "../../jobs/types";
import { DispatchAbortedError } from "../../jobs/dispatch";
import { isTerminalFailureStatus } from "../../jobs/resolution";
import { ACTIVE_TASK_STATUSES, statusText } from "../../jobs/status";
import { connectedPanelClientCount } from "../../shared/panel_pill";
import { NativeOpenError, openTaskNative } from "../native_open";
import { autoOpenPanelEnabled, panelPillMetadata } from "./static";
import {
  HttpError,
  aliasSchema,
  asString,
  assertMutationScope,
  clampInt,
  conversationIdFrom,
  delay,
  findTask,
  isRecord,
  numberFrom,
  parseBody,
  pickString,
  publish,
  publishTask,
  readJsonBody,
  reconciledMeta,
  resyncSidebarTitle,
  rethrowTaskDomainError,
  sendJson,
  zBoundedReason,
  zConversationId,
  zFlag,
  zOptionalInt,
  zStringList,
  zTrimmed,
  type Dict,
  type RouteContext,
} from "./shared";

const zPrompt = z.pipe(
  z.transform((v) => String(v ?? "")),
  z.string().check(z.refine((s) => s.trim().length > 0, { error: "prompt is required" })),
);
const zOptionalTimeout = z.pipe(
  z.transform((v) => {
    if (v === undefined || v === null || v === "") return undefined;
    const parsed = typeof v === "number" ? v : Number(v);
    return Number.isFinite(parsed) ? parsed : undefined;
  }),
  z.optional(z.number()),
);
const zSupersedes = z.pipe(
  z.transform((v) => (v === undefined || v === null ? null : v)),
  z.nullable(
    z.pipe(
      z.array(z.unknown(), { error: "supersedes must be an array of task ids" }).check(
        z.maxLength(DISPATCH_LIMITS.supersedesMax, {
          error: `supersedes accepts at most ${DISPATCH_LIMITS.supersedesMax} task ids`,
        }),
      ),
      z.transform((arr) => arr.map(String)),
    ),
  ),
);

const runLimitAliases = {
  timeoutSec: ["timeout_sec", "timeoutSec"],
  idleTimeoutSec: ["idle_timeout_sec", "idleTimeoutSec"],
  taskTitle: ["task_title", "taskTitle"],
  batchId: ["batch_id", "batchId"],
  maxConsecutiveErrors: ["max_consecutive_errors", "maxConsecutiveErrors"],
  maxTurns: ["max_turns", "maxTurns"],
  allowedPaths: ["allowed_paths", "allowedPaths"],
} as const;

const runLimitShape = {
  timeoutSec: zOptionalTimeout,
  taskTitle: zTrimmed,
  batchId: zTrimmed,
  phase: zTrimmed,
  idleTimeoutSec: zOptionalTimeout,
  maxConsecutiveErrors: zOptionalInt,
  maxTurns: zOptionalInt,
  allowedPaths: zStringList,
};

const resumeBodySchema = aliasSchema(runLimitAliases, z.object({ prompt: zPrompt, ...runLimitShape }));
const dispatchBodySchema = z.pipe(
  z.transform((raw): any => {
    const body = isRecord(raw) ? raw : {};
    return { ...body, cwd: pickString(body, "cwd", "project_root", "projectRoot"), useWorktree: body.use_worktree === true || body.useWorktree === true };
  }),
  aliasSchema(
    { ...runLimitAliases, originConversationId: ["conversation_id", "origin_conversation_id"], reasoningEffort: ["reasoning_effort", "reasoningEffort"], dependsOn: ["depends_on", "dependsOn"], assignmentReason: ["assignment_reason", "assignmentReason"] },
    z.object({
      prompt: zPrompt,
      cwd: z.pipe(
        z
          .string({ error: "cwd is required and must be an absolute path" })
          .check(
            z.minLength(1, { error: "cwd is required and must be an absolute path" }),
            z.refine((v) => path.isAbsolute(v), { error: "cwd must be an absolute path" }),
          ),
        z.transform((v) => path.resolve(v)),
      ),
      supersedes: zSupersedes,
      originConversationId: zConversationId,
      executor: z.pipe(zTrimmed, z.transform((v) => v ?? undefined)),
      profile: zTrimmed,
      role: z.pipe(zTrimmed, z.transform((v) => v ?? "implementer")),
      mode: zTrimmed,
      model: zTrimmed,
      reasoningEffort: zTrimmed,
      dependsOn: zStringList,
      assignmentReason: zTrimmed,
      useWorktree: zFlag,
      ...runLimitShape,
    }),
  ),
);

const mergeBodySchema = z.pipe(
  z.looseObject({}),
  z.transform((b) => ({
    cleanup: b.cleanup === true || b.cleanup_worktree === true,
    allowOutsidePaths: b.allow_outside_paths === true || b.allowOutsidePaths === true,
  })),
);

const mergeBatchBodySchema = z.pipe(
  z.pipe(
    z.looseObject({}),
    z.transform((raw): any => {
      const body = isRecord(raw) ? raw : {};
      const ids = Array.isArray(body.task_ids)
        ? body.task_ids
        : Array.isArray(body.taskIds)
          ? body.taskIds
          : null;
      return {
        taskIds: ids,
        cleanup: body.cleanup === true || body.cleanup_worktree === true,
        allowOutsidePaths: body.allow_outside_paths === true || body.allowOutsidePaths === true,
      };
    }),
  ),
  z.object({
    taskIds: z
      .array(
        z
          .string({ error: "task_ids must be an array of non-empty task ids" })
          .check(z.minLength(1, { error: "task_ids must be an array of non-empty task ids" })),
        { error: "task_ids must be a non-empty array of task ids" },
      )
      .check(
        z.minLength(1, { error: "task_ids must contain at least one task id" }),
        z.maxLength(50, { error: "task_ids accepts at most 50 task ids" }),
      ),
    cleanup: zFlag,
    allowOutsidePaths: zFlag,
  }),
);

export function attachClientDisconnectAbort(res: RouteContext["res"]): {
  signal: AbortSignal;
  detach: () => void;
} {
  const controller = new AbortController();
  const abort = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(new Error("Client closed connection before dispatch completed"));
    }
  };
  if (res.destroyed || res.closed || res.socket?.destroyed) {
    abort();
    return { signal: controller.signal, detach: () => {} };
  }
  const onClose = (): void => {
    if (!res.writableEnded) {
      abort();
    }
  };
  res.on("close", onClose);
  return {
    signal: controller.signal,
    detach: () => res.off("close", onClose),
  };
}
const cancelBodySchema = z.pipe(
  z.looseObject({ reason: zBoundedReason }),
  z.transform((b) => ({ reason: b.reason, cleanup: b.cleanup === true || b.cleanup_worktree === true })),
);
const resolveBodySchema = z.object({ reason: zBoundedReason, dismiss: zFlag, conversation_id: zConversationId });
const openNativeBodySchema = z.object({
  mode: z.pipe(z.transform((v) => asString(v) || "open"), z.enum(["open", "command"], { error: 'mode must be "open" or "command"' })),
});

export async function handleTasks(
  ctx: RouteContext,
  task: { jobId: string; action: string | null },
): Promise<void> {
  const { deps, req, res, url } = ctx;
  const { manager } = deps;
  const meta = findTask(manager, task.jobId);
  if (meta === null) throw new HttpError(404, "task not found");

  if (req.method === "GET" && task.action === null) {
    sendJson(res, 200, { ok: true, task: meta });
    return;
  }
  if (req.method === "GET" && task.action === "details") {
    const details = await manager.getTaskDetails(task.jobId, {
      includeDiff: url.searchParams.get("include_diff") === "true",
      includeLogs: url.searchParams.get("include_logs") === "true",
      diffMaxLines: clampInt(url.searchParams.get("diff_max_lines"), 1, 2000, 250),
      logTailLines: clampInt(url.searchParams.get("log_tail_lines"), 0, 500, 80),
    });
    sendJson(res, 200, { ok: true, details });
    return;
  }
  if (req.method !== "POST") throw new HttpError(405, "method not allowed");
  const body = await readJsonBody(req);

  if (task.action === "resume") {
    const parsed = parseBody(resumeBodySchema, body);
    const requestedConversation = assertMutationScope(meta, body);
    const parentConversation = asString(meta.origin_conversation_id) || null;
    const { signal, detach } = attachClientDisconnectAbort(res);
    let result: Dict;
    try {
      result = await manager.resumeTask({
        jobId: task.jobId,
        ...parsed,
        originConversationId: parentConversation ?? requestedConversation,
        signal,
      });
    } catch (error) {
      if (error instanceof DispatchAbortedError || signal.aborted) {
        return;
      }
      rethrowTaskDomainError(error);
    } finally {
      detach();
    }
    const parent = findTask(manager, task.jobId);
    if (parent !== null && result.parent_resolution) publishTask(deps, parent);
    const child = result.job_id ? findTask(manager, String(result.job_id)) : null;
    publishTask(deps, child ?? result);
    resyncSidebarTitle(
      deps,
      parentConversation ||
        asString(parent?.origin_conversation_id) ||
        asString(child?.origin_conversation_id) ||
        requestedConversation ||
        null,
    );
    sendJson(res, 200, { ok: true, ...result, task: result });
    return;
  }

  if (task.action === "merge") {
    const { cleanup, allowOutsidePaths } = parseBody(mergeBodySchema, body);
    const result = allowOutsidePaths
      ? await manager.mergeWorktree(task.jobId, cleanup, { allowOutsidePaths: true })
      : await manager.mergeWorktree(task.jobId, cleanup);
    publishTask(deps, result);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (task.action === "cancel") {
    assertMutationScope(meta, body);
    const { reason, cleanup: shouldCleanup } = parseBody(cancelBodySchema, body);
    const wasActive = ACTIVE_TASK_STATUSES.has(statusText(meta.status));
    const result = await manager.manageJob("cancel", task.jobId, 20, { reason });
    let cleanup: Dict | null = null;
    let cleanupError: string | null = null;
    if (shouldCleanup) {
      if (wasActive) await delay(120);
      try {
        cleanup = await manager.manageJob("cleanup_worktree", task.jobId);
      } catch (error) {
        cleanupError = error instanceof Error ? error.message : String(error);
      }
    }
    const updated = findTask(manager, task.jobId);
    publishTask(deps, updated ?? result);
    resyncSidebarTitle(deps, asString(updated?.origin_conversation_id) || asString(meta.origin_conversation_id) || null);
    sendJson(res, 200, { ok: true, ...result, cleanup, cleanup_error: cleanupError });
    return;
  }

  if (task.action === "resolve") {
    assertMutationScope(meta, body);
    const { reason, dismiss, conversation_id: requestedConversation } = parseBody(resolveBodySchema, body);
    const op = dismiss && isTerminalFailureStatus(meta.status) ? "cancel" : "resolve";
    const result = await manager.manageJob(op, task.jobId, 20, { reason });
    const updated = findTask(manager, task.jobId);
    publishTask(deps, updated ?? result);
    const resolvedConversation =
      asString(updated?.origin_conversation_id) ||
      asString(meta.origin_conversation_id) ||
      requestedConversation ||
      null;
    publish(deps, "brain", await deps.adapter.getBrainState(resolvedConversation ?? ""), resolvedConversation);
    resyncSidebarTitle(deps, resolvedConversation);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (task.action === "cleanup") {
    const result = await manager.manageJob("cleanup_worktree", task.jobId);
    publishTask(deps, result);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (task.action === "open-native") {
    const { mode } = parseBody(openNativeBodySchema, body);
    try {
      const result = await openTaskNative(reconciledMeta(manager, meta), {
        mode,
        env: manager.environment?.() ?? process.env,
        launcher: deps.nativeOpenLauncher,
      });
      sendJson(res, 200, result);
    } catch (error) {
      if (error instanceof NativeOpenError) throw new HttpError(error.status, error.message);
      throw error;
    }
    return;
  }

  throw new HttpError(404, "not found");
}

export async function handleMergeBatch(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  const { manager } = deps;
  if (req.method !== "POST") throw new HttpError(405, "method not allowed");
  const body = await readJsonBody(req);
  const { taskIds, cleanup, allowOutsidePaths } = parseBody(mergeBatchBodySchema, body);

  let result: { ok: boolean; merged: Dict[]; failed: Dict[] };
  if (typeof manager.mergeWorktrees === "function") {
    result = await manager.mergeWorktrees(taskIds, { cleanup, allowOutsidePaths });
  } else {
    const merged: Dict[] = [];
    const failed: Dict[] = [];
    const seen = new Set<string>();
    for (const rawId of taskIds) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      try {
        const one = allowOutsidePaths
          ? await manager.mergeWorktree(id, cleanup, { allowOutsidePaths: true })
          : await manager.mergeWorktree(id, cleanup);
        if (one.applied !== false) {
          merged.push({ task_id: id, job_id: id, ...one });
        } else {
          failed.push({
            task_id: id,
            job_id: id,
            error: asString(one.error) || asString(one.message) || "Worktree merge did not apply.",
            ...one,
          });
        }
      } catch (error) {
        failed.push({
          task_id: id,
          job_id: id,
          applied: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    result = { ok: failed.length === 0, merged, failed };
  }

  for (const item of result.merged) {
    const id = asString(item.job_id) || asString(item.task_id);
    const updated = id ? findTask(manager, id) : null;
    publishTask(deps, updated ?? item);
  }
  sendJson(res, 200, result);
}

const COMPACT_TASK_LIST_FIELDS = [
  "job_id",
  "task_title",
  "status",
  "executor",
  "role",
  "mode",
  "batch_id",
  "phase",
  "parent_job_id",
  "origin_conversation_id",
  "project_root",
  "exit_code",
  "created_at",
  "finished_at",
  "worktree_status",
  "timeout_reason",
] as const;

function compactTaskSummary(meta: Dict): Dict {
  const summary: Dict = {};
  for (const key of COMPACT_TASK_LIST_FIELDS) {
    const value = meta[key];
    if (value !== undefined && value !== null && value !== "") {
      summary[key] = value;
    }
  }
  const worktreeBranch =
    (typeof meta.worktree_branch === "string" && meta.worktree_branch) ||
    (isRecord(meta.worktree) && typeof meta.worktree.branch === "string" && meta.worktree.branch) ||
    "";
  if (worktreeBranch) summary.worktree_branch = worktreeBranch;
  if (Array.isArray(meta.depends_on) && meta.depends_on.length > 0) {
    summary.depends_on = meta.depends_on;
  }
  if (typeof meta.failure_reason === "string" && meta.failure_reason.trim()) {
    const trimmed = meta.failure_reason.trim();
    summary.failure_reason = trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
  }
  if (isRecord(meta.resolution) && typeof meta.resolution.kind === "string" && meta.resolution.kind) {
    summary.resolved = true;
  }
  return summary;
}

export async function handleTasksCollection(ctx: RouteContext): Promise<void> {
  const { deps, req, res, url } = ctx;
  const { manager } = deps;

  if (req.method === "GET") {
    const conversation =
      conversationIdFrom(url.searchParams.get("conversation_id") ?? url.searchParams.get("conversationId")) ?? "";
    const project = asString(url.searchParams.get("project_root"));
    const batch = asString(url.searchParams.get("batch_id"));
    const status = statusText(url.searchParams.get("status"));
    const compact = url.searchParams.get("compact") === "true";
    const limit = clampInt(url.searchParams.get("limit"), 1, 200, compact ? 15 : 50);

    const matching = manager
      .loadAllMetas()
      .filter((meta) => {
        if (conversation && meta.origin_conversation_id !== conversation && meta.conversation_id !== conversation) {
          return false;
        }
        if (project && project !== ALL_PROJECTS_ROOT && meta.project_root !== project) return false;
        if (batch && meta.batch_id !== batch) return false;
        if (status && statusText(meta.status) !== status) return false;
        return true;
      })
      .sort((a, b) => numberFrom(b.created_at, 0) - numberFrom(a.created_at, 0));
    const sliced = matching.slice(0, limit);
    const tasks = compact ? sliced.map(compactTaskSummary) : sliced;
    const response: Dict = { ok: true, tasks, total: tasks.length };
    if (compact && matching.length > sliced.length) {
      response.truncated = true;
      response.total_matching = matching.length;
    }
    sendJson(res, 200, response);
    return;
  }

  if (req.method === "POST") {
    const { signal, detach } = attachClientDisconnectAbort(res);
    let parsed: z.infer<typeof dispatchBodySchema> | null = null;
    let result: Dict;
    try {
      if (signal.aborted) return;
      const body = await readJsonBody(req);
      if (signal.aborted) return;
      parsed = parseBody(dispatchBodySchema, body);
      result = await manager.dispatchTask({ ...parsed, signal });
    } catch (error) {
      if (error instanceof DispatchAbortedError || signal.aborted) {
        return;
      }
      rethrowTaskDomainError(error);
    } finally {
      detach();
    }
    if (parsed === null) return;

    const saved = findTask(manager, String(result.job_id ?? ""));
    publishTask(deps, saved ?? result);
    const superseded = isRecord(result.superseded) ? result.superseded : null;
    if (Array.isArray(superseded?.resolved)) {
      for (const entry of superseded.resolved as Dict[]) {
        const id = asString(entry.task_id);
        const resolvedMeta = id ? findTask(manager, id) : null;
        if (resolvedMeta !== null) publishTask(deps, resolvedMeta);
      }
    }
    const savedConversation = asString(saved?.origin_conversation_id) || asString(result.origin_conversation_id);
    resyncSidebarTitle(deps, savedConversation || null);

    const autoOpenPanel = autoOpenPanelEnabled(deps);
    const dispatchedConversation = parsed.originConversationId ?? savedConversation;
    const hasConnectedPanel =
      (deps.eventBus?.hasConnectedClients() ?? false) ||
      connectedPanelClientCount(deps.manager.stateDir) > 0;
    if (autoOpenPanel && deps.mode === "standalone" && deps.openPanelOnce !== undefined && !hasConnectedPanel) {
      deps.openPanelOnce(dispatchedConversation);
    }
    sendJson(res, 201, {
      ok: true,
      ...result,
      task: result,
      auto_open_panel: autoOpenPanel,
      panel_pill: panelPillMetadata(deps, dispatchedConversation),
    });
    return;
  }

  throw new HttpError(405, "method not allowed");
}
