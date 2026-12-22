// Task lifecycle routes (/api/tasks and /api/tasks/:id/*).

import * as path from "node:path";

import { ALL_PROJECTS_ROOT } from "../../jobs/types";
import { isTerminalFailureStatus } from "../../jobs/resolution";
import { ACTIVE_TASK_STATUSES, statusText } from "../../jobs/status";
import { connectedPanelClientCount } from "../../shared/panel_pill";
import { NativeOpenError, openTaskNative, type NativeOpenMode } from "../native_open";
import { autoOpenPanelEnabled, panelPillMetadata } from "./static";
import {
  HttpError,
  asString,
  assertMutationScope,
  boundedReason,
  clampInt,
  conversationIdFrom,
  delay,
  findTask,
  isRecord,
  numberFrom,
  optionalInt,
  pickBody,
  pickFlag,
  pickString,
  pickStringList,
  publish,
  publishTask,
  readJsonBody,
  reconciledMeta,
  resyncSidebarTitle,
  rethrowTaskDomainError,
  sendJson,
  type Dict,
  type RouteContext,
} from "./shared";

function parseOptionalIdleTimeout(body: Dict): number | null {
  const raw = pickBody(body, "idle_timeout_sec", "idleTimeoutSec");
  return raw === undefined ? null : numberFrom(raw, 0);
}

function parseSharedRunLimits(body: Dict) {
  return {
    timeoutSec: numberFrom(pickBody(body, "timeout_sec", "timeoutSec"), 14400),
    taskTitle: pickString(body, "task_title", "taskTitle"),
    batchId: pickString(body, "batch_id", "batchId"),
    phase: pickString(body, "phase"),
    idleTimeoutSec: parseOptionalIdleTimeout(body),
    maxConsecutiveErrors: optionalInt(pickBody(body, "max_consecutive_errors", "maxConsecutiveErrors")),
    maxTurns: optionalInt(pickBody(body, "max_turns", "maxTurns")),
  };
}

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
    const prompt = String(body.prompt ?? "");
    if (!prompt.trim()) throw new HttpError(400, "prompt is required");
    const requestedConversation = assertMutationScope(meta, body);
    const parentConversation = asString(meta.origin_conversation_id) || null;
    let result: Dict;
    try {
      result = await manager.resumeTask({
        jobId: task.jobId,
        prompt,
        ...parseSharedRunLimits(body),
        allowedPaths: pickStringList(body, "allowed_paths", "allowedPaths"),
        originConversationId: parentConversation ?? requestedConversation,
      });
    } catch (error) {
      rethrowTaskDomainError(error);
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
    const result = await manager.mergeWorktree(task.jobId, pickFlag(body, "cleanup", "cleanup_worktree"));
    publishTask(deps, result);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (task.action === "cancel") {
    assertMutationScope(meta, body);
    const reason = boundedReason(body.reason);
    const wasActive = ACTIVE_TASK_STATUSES.has(statusText(meta.status));
    const result = await manager.manageJob("cancel", task.jobId, 20, { reason });
    let cleanup: Dict | null = null;
    let cleanupError: string | null = null;
    if (pickFlag(body, "cleanup_worktree", "cleanup")) {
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
    const reason = boundedReason(body.reason);
    const op = body.dismiss === true && isTerminalFailureStatus(meta.status) ? "cancel" : "resolve";
    const result = await manager.manageJob(op, task.jobId, 20, { reason });
    const updated = findTask(manager, task.jobId);
    publishTask(deps, updated ?? result);
    const resolvedConversation =
      asString(updated?.origin_conversation_id) ||
      asString(meta.origin_conversation_id) ||
      conversationIdFrom(body.conversation_id) ||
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
    const rawMode = asString(body.mode);
    if (rawMode && rawMode !== "open" && rawMode !== "command") {
      throw new HttpError(400, 'mode must be "open" or "command"');
    }
    const mode: NativeOpenMode = rawMode === "command" ? "command" : "open";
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

export async function handleTasksCollection(ctx: RouteContext): Promise<void> {
  const { deps, req, res, url } = ctx;
  const { manager } = deps;

  if (req.method === "GET") {
    const conversation =
      conversationIdFrom(url.searchParams.get("conversation_id") ?? url.searchParams.get("conversationId")) ?? "";
    const project = asString(url.searchParams.get("project_root"));
    const batch = asString(url.searchParams.get("batch_id"));
    const status = statusText(url.searchParams.get("status"));
    const limit = clampInt(url.searchParams.get("limit"), 1, 200, 50);

    const tasks = manager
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
      .sort((a, b) => numberFrom(b.created_at, 0) - numberFrom(a.created_at, 0))
      .slice(0, limit);
    sendJson(res, 200, { ok: true, tasks, total: tasks.length });
    return;
  }

  if (req.method === "POST") {
    const body = await readJsonBody(req);
    const prompt = String(body.prompt ?? "");
    if (!prompt.trim()) throw new HttpError(400, "prompt is required");
    const cwd = pickString(body, "cwd", "project_root", "projectRoot");
    if (!cwd) throw new HttpError(400, "cwd is required and must be an absolute path");
    if (!path.isAbsolute(cwd)) throw new HttpError(400, "cwd must be an absolute path");

    let supersedes: string[] | null = null;
    if (body.supersedes !== undefined && body.supersedes !== null) {
      if (!Array.isArray(body.supersedes)) throw new HttpError(400, "supersedes must be an array of task ids");
      if (body.supersedes.length > 20) throw new HttpError(400, "supersedes accepts at most 20 task ids");
      supersedes = body.supersedes.map(String);
    }

    const originConversationId = conversationIdFrom(pickBody(body, "conversation_id", "origin_conversation_id"));
    let result: Dict;
    try {
      result = await manager.dispatchTask({
        executor: asString(body.executor) || undefined,
        profile: pickString(body, "profile"),
        prompt,
        cwd: path.resolve(cwd),
        role: asString(body.role) || "implementer",
        mode: pickString(body, "mode"),
        useWorktree: pickFlag(body, "use_worktree", "useWorktree"),
        model: pickString(body, "model"),
        reasoningEffort: pickString(body, "reasoning_effort", "reasoningEffort"),
        dependsOn: pickStringList(body, "depends_on", "dependsOn"),
        supersedes,
        assignmentReason: pickString(body, "assignment_reason", "assignmentReason"),
        allowedPaths: pickStringList(body, "allowed_paths"),
        originConversationId,
        ...parseSharedRunLimits(body),
      });
    } catch (error) {
      rethrowTaskDomainError(error);
    }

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
    const dispatchedConversation = originConversationId ?? savedConversation;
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
