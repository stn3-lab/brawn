// Task lifecycle routes (/api/tasks and /api/tasks/:id/*).

import * as path from "node:path";

import {
  ALL_PROJECTS_ROOT,
  type ResumeTaskOptions,
  type TaskDetailsOptions,
} from "../../jobs/types";
import { isTerminalFailureStatus } from "../../jobs/resolution";
import type { JobManager } from "../../jobs/jobs";
import {
  NativeOpenError,
  openTaskNative,
  type NativeOpenMode,
} from "../native_open";
import { autoOpenPanelEnabled, panelPillMetadata } from "./static";
import {
  ACTIVE_STATUSES,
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
  publish,
  publishTask,
  readJsonBody,
  reconciledMeta,
  requireMethod,
  resyncSidebarTitle,
  rethrowTaskDomainError,
  sendJson,
  type Dict,
  type RouteContext,
} from "./shared";

interface AsyncTaskManager {
  resumeTaskAsync?: (options: ResumeTaskOptions) => Promise<Dict> | Dict;
  getTaskDetailsAsync?: (
    jobId: string,
    options: TaskDetailsOptions,
  ) => Promise<Dict> | Dict;
  manageJobAsync?: (
    action: string,
    jobId?: string | null,
    limit?: number,
    options?: { reason?: string | null },
  ) => Promise<Dict> | Dict;
}

async function resumeTask(
  manager: JobManager,
  options: ResumeTaskOptions,
): Promise<Dict> {
  const asyncResume = (manager as unknown as AsyncTaskManager).resumeTaskAsync;
  return typeof asyncResume === "function"
    ? await asyncResume.call(manager, options)
    : manager.resumeTask(options);
}

async function getTaskDetails(
  manager: JobManager,
  jobId: string,
  options: TaskDetailsOptions,
): Promise<Dict> {
  const asyncDetails = (manager as unknown as AsyncTaskManager).getTaskDetailsAsync;
  return typeof asyncDetails === "function"
    ? await asyncDetails.call(manager, jobId, options)
    : manager.getTaskDetails(jobId, options);
}

async function manageJob(
  manager: JobManager,
  action: string,
  jobId: string,
  limit?: number,
  options?: { reason?: string | null },
): Promise<Dict> {
  const asyncManage = (manager as unknown as AsyncTaskManager).manageJobAsync;
  return typeof asyncManage === "function"
    ? await asyncManage.call(manager, action, jobId, limit, options)
    : manager.manageJob(action, jobId, limit, options);
}

export async function handleTasks(ctx: RouteContext, task: { jobId: string; action: string | null }): Promise<void> {
  const { deps, req, res, url } = ctx;
  const { manager } = deps;
  const meta = findTask(manager, task.jobId);
  if (meta === null) throw new HttpError(404, "task not found");
  if (req.method === "GET" && task.action === null) {
    sendJson(res, 200, { ok: true, task: meta });
    return;
  }
  if (req.method === "GET" && task.action === "details") {
    const details = await getTaskDetails(manager, task.jobId, {
      includeDiff: url.searchParams.get("include_diff") === "true",
      includeLogs: url.searchParams.get("include_logs") === "true",
      diffMaxLines: clampInt(
        url.searchParams.get("diff_max_lines"),
        1,
        2000,
        250,
      ),
      logTailLines: clampInt(
        url.searchParams.get("log_tail_lines"),
        0,
        500,
        80,
      ),
    });
    sendJson(res, 200, { ok: true, details });
    return;
  }
  if (req.method !== "POST") {
    throw new HttpError(405, "method not allowed");
  }
  const body = await readJsonBody(req);

  if (task.action === "resume") {
    const prompt = String(body.prompt ?? "");
    if (!prompt.trim()) throw new HttpError(400, "prompt is required");
    const requestedConversation = assertMutationScope(meta, body);
    const parentConversation = asString(meta.origin_conversation_id) || null;
    let result: Dict;
    try {
      result = await resumeTask(manager, {
        jobId: task.jobId,
        prompt,
        timeoutSec: numberFrom(body.timeout_sec ?? body.timeoutSec, 14400),
        taskTitle: asString(body.task_title ?? body.taskTitle) || null,
        batchId: asString(body.batch_id ?? body.batchId) || null,
        phase: asString(body.phase) || null,
        idleTimeoutSec:
          body.idle_timeout_sec === undefined && body.idleTimeoutSec === undefined
            ? null
            : numberFrom(body.idle_timeout_sec ?? body.idleTimeoutSec, 0),
        maxConsecutiveErrors: optionalInt(
          body.max_consecutive_errors ?? body.maxConsecutiveErrors,
        ),
        maxTurns: optionalInt(body.max_turns ?? body.maxTurns),
        allowedPaths: Array.isArray(body.allowed_paths)
          ? body.allowed_paths.map(String)
          : Array.isArray(body.allowedPaths)
            ? body.allowedPaths.map(String)
            : null,
        // A parent with an authoritative origin keeps it; a body-supplied
        // conversation can only fill in a parent that has none.
        originConversationId: parentConversation ?? requestedConversation,
      });
    } catch (error) {
      rethrowTaskDomainError(error);
    }
    const parent = findTask(manager, task.jobId);
    if (parent !== null && result.parent_resolution) {
      publishTask(deps, parent);
    }
    const child = result.job_id
      ? findTask(manager, String(result.job_id))
      : null;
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
    const cleanup = body.cleanup === true || body.cleanup_worktree === true;
    const result =
      typeof manager.mergeWorktreeAsync === "function"
        ? await manager.mergeWorktreeAsync(task.jobId, cleanup)
        : manager.mergeWorktree(task.jobId, cleanup);
    publishTask(deps, result);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (task.action === "cancel") {
    assertMutationScope(meta, body);
    const reason = boundedReason(body.reason);
    const wasActive = ACTIVE_STATUSES.has(asString(meta.status).toLowerCase());
    const result = await manageJob(manager, "cancel", task.jobId, 20, { reason });
    let cleanup: Dict | null = null;
    let cleanupError: string | null = null;
    if (body.cleanup_worktree === true || body.cleanup === true) {
      // A just-canceled process may still be releasing its worktree; give the
      // process-group termination a brief head start instead of racing it.
      if (wasActive) await delay(120);
      try {
        cleanup = await manageJob(manager, "cleanup_worktree", task.jobId);
      } catch (error) {
        cleanupError =
          error instanceof Error ? error.message : String(error);
      }
    }
    const updated = findTask(manager, task.jobId);
    publishTask(deps, updated ?? result);
    resyncSidebarTitle(
      deps,
      asString(updated?.origin_conversation_id) ||
        asString(meta.origin_conversation_id) ||
        null,
    );
    sendJson(res, 200, {
      ok: true,
      ...result,
      cleanup,
      cleanup_error: cleanupError,
    });
    return;
  }

  if (task.action === "resolve") {
    assertMutationScope(meta, body);
    const reason = boundedReason(body.reason);
    const result =
      body.dismiss === true && isTerminalFailureStatus(meta.status)
        ? await manageJob(manager, "cancel", task.jobId, 20, { reason })
        : await manageJob(manager, "resolve", task.jobId, 20, { reason });
    const updated = findTask(manager, task.jobId);
    publishTask(deps, updated ?? result);
    const resolvedConversation =
      asString(updated?.origin_conversation_id) ||
      asString(meta.origin_conversation_id) ||
      conversationIdFrom(body.conversation_id) ||
      null;
    publish(
      deps,
      "brain",
      await deps.adapter.getBrainState(resolvedConversation ?? ""),
      resolvedConversation,
    );
    resyncSidebarTitle(deps, resolvedConversation);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (task.action === "cleanup") {
    const result = await manageJob(manager, "cleanup_worktree", task.jobId);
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
    const latestMeta = reconciledMeta(manager, meta);
    try {
      const result = await openTaskNative(latestMeta, {
        mode,
        env: manager.environment?.() ?? process.env,
        launcher: deps.nativeOpenLauncher,
      });
      sendJson(res, 200, result);
    } catch (error) {
      if (error instanceof NativeOpenError) {
        throw new HttpError(error.status, error.message);
      }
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
      const conversation = conversationIdFrom(
        url.searchParams.get("conversation_id") ?? url.searchParams.get("conversationId"),
      ) ?? "";
      const project = asString(url.searchParams.get("project_root"));
      const batch = asString(url.searchParams.get("batch_id"));
      const status = asString(url.searchParams.get("status")).toLowerCase();
      const limit = Math.max(
        1,
        Math.min(200, Math.trunc(numberFrom(url.searchParams.get("limit"), 50))),
      );
      let tasks = manager.loadAllMetas();
      if (conversation) {
        tasks = tasks.filter(
          (meta) =>
            meta.origin_conversation_id === conversation ||
            meta.conversation_id === conversation,
        );
      }
      if (project && project !== ALL_PROJECTS_ROOT) {
        tasks = tasks.filter((meta) => meta.project_root === project);
      }
      if (batch) {
        tasks = tasks.filter((meta) => meta.batch_id === batch);
      }
      if (status) {
        tasks = tasks.filter(
          (meta) => String(meta.status ?? "").toLowerCase() === status,
        );
      }
      tasks = tasks
        .slice()
        .sort(
          (left, right) =>
            numberFrom(right.created_at, 0) - numberFrom(left.created_at, 0),
        )
        .slice(0, limit);
      sendJson(res, 200, {
        ok: true,
        tasks,
        jobs: tasks,
        total: tasks.length,
      });
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const prompt = String(body.prompt ?? "");
      if (!prompt.trim()) throw new HttpError(400, "prompt is required");
      const cwd =
        asString(body.cwd) ||
        asString(body.project_root) ||
        asString(body.projectRoot);
      if (!cwd) {
        throw new HttpError(400, "cwd is required and must be an absolute path");
      }
      if (!path.isAbsolute(cwd)) {
        throw new HttpError(400, "cwd must be an absolute path");
      }
      const supersedesRaw = body.supersedes;
      let supersedes: string[] | null = null;
      if (supersedesRaw !== undefined && supersedesRaw !== null) {
        if (!Array.isArray(supersedesRaw)) {
          throw new HttpError(400, "supersedes must be an array of task ids");
        }
        if (supersedesRaw.length > 20) {
          throw new HttpError(400, "supersedes accepts at most 20 task ids");
        }
        supersedes = supersedesRaw.map(String);
      }
      let result: Dict;
      try {
        const dispatchOpts = {
          executor: asString(body.executor) || undefined,
          profile: asString(body.profile) || null,
          prompt,
          cwd: path.resolve(cwd),
          role: asString(body.role) || "implementer",
          mode: asString(body.mode) || null,
          useWorktree: body.use_worktree === true || body.useWorktree === true,
          timeoutSec: numberFrom(body.timeout_sec ?? body.timeoutSec, 14400),
          model: asString(body.model) || null,
          reasoningEffort: asString(body.reasoning_effort ?? body.reasoningEffort) || null,
          taskTitle: asString(body.task_title ?? body.taskTitle) || null,
          batchId: asString(body.batch_id ?? body.batchId) || null,
          phase: asString(body.phase) || null,
          dependsOn: Array.isArray(body.depends_on)
            ? body.depends_on.map(String)
            : Array.isArray(body.dependsOn)
              ? body.dependsOn.map(String)
              : null,
          supersedes,
          assignmentReason:
            asString(body.assignment_reason ?? body.assignmentReason) || null,
          idleTimeoutSec:
            body.idle_timeout_sec === undefined && body.idleTimeoutSec === undefined
              ? null
              : numberFrom(body.idle_timeout_sec ?? body.idleTimeoutSec, 0),
          maxConsecutiveErrors: optionalInt(
            body.max_consecutive_errors ?? body.maxConsecutiveErrors,
          ),
          maxTurns: optionalInt(body.max_turns ?? body.maxTurns),
          allowedPaths: Array.isArray(body.allowed_paths)
            ? body.allowed_paths.map(String)
            : null,
          originConversationId: conversationIdFrom(
            body.conversation_id ?? body.origin_conversation_id,
          ),
        };
        result =
          typeof manager.dispatchTaskAsync === "function"
            ? await manager.dispatchTaskAsync(dispatchOpts)
            : manager.dispatchTask(dispatchOpts);
      } catch (error) {
        rethrowTaskDomainError(error);
      }
      const saved = findTask(manager, String(result.job_id ?? ""));
      publishTask(deps, saved ?? result);
      const superseded = isRecord((result as Dict).superseded)
        ? ((result as Dict).superseded as Dict)
        : null;
      const resolvedIds = Array.isArray(superseded?.resolved)
        ? (superseded?.resolved as Dict[]).map((entry) => asString(entry.task_id))
        : [];
      for (const id of resolvedIds) {
        const resolvedMeta = id ? findTask(manager, id) : null;
        if (resolvedMeta !== null) publishTask(deps, resolvedMeta);
      }
      resyncSidebarTitle(
        deps,
        asString(saved?.origin_conversation_id) ||
          asString((result as Dict).origin_conversation_id) ||
          null,
      );
      const autoOpenPanel = autoOpenPanelEnabled(deps);
      const dispatchedConversation =
        conversationIdFrom(body.conversation_id ?? body.origin_conversation_id) ??
        (asString(saved?.origin_conversation_id) || "");
      // Standalone hosts open the authenticated local cockpit once per
      // conversation; sidecar hosts get a PreInvocation pill instead.
      if (
        autoOpenPanel &&
        deps.mode === "standalone" &&
        deps.openPanelOnce !== undefined
      ) {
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
