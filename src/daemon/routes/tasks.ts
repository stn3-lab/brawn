// Task lifecycle routes (/api/tasks and /api/tasks/:id/*).

import * as fs from "node:fs";
import * as path from "node:path";
import * as z from "zod/mini";

import { getHostCapabilities } from "../../adapters/types";
import { clearCapabilityCache } from "../../jobs/capabilities";
import { invalidateExecutorAuthReadiness } from "../../jobs/executors/auth_readiness";
import { ALL_PROJECTS_ROOT, DISPATCH_LIMITS } from "../../jobs/types";
import { DispatchAbortedError } from "../../jobs/dispatch";
import { isTerminalFailureStatus } from "../../jobs/resolution";
import {
  ABNORMAL_FAILURE_STATUSES,
  ACTIVE_TASK_STATUSES,
  TERMINAL_JOB_STATUSES,
  statusText,
} from "../../jobs/status";
import { connectedPanelClientCount } from "../../shared/panel_pill";
import { formatVerificationDigest } from "../../wake/notification_builder";
import { autoConfirmPendingForJob } from "../../wake/pending_completions";
import { deriveVerificationDigest, readSummary } from "../../wake/snapshot";
import { daemonPanelUrl } from "../browser";
import { NativeOpenError, openTaskNative } from "../native_open";
import { autoOpenPanelEnabled, panelPillMetadata } from "./static";
import {
  HttpError,
  aliasSchema,
  asString,
  assertMutationScope,
  clampInt,
  conversationIdFrom,
  daemonPort,
  delay,
  findTask,
  hostIdFromRequest,
  isRecord,
  numberFrom,
  parseBody,
  pickString,
  publish,
  publishTask,
  readJsonBody,
  reconciledMeta,
  resolveRequestAdapter,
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
const retryBodySchema = z.object({
  executor: z.optional(zTrimmed),
});

function readOriginalPromptForRetry(
  manager: RouteContext["deps"]["manager"],
  meta: Dict,
): string {
  if (typeof meta.prompt === "string" && meta.prompt.trim()) {
    return meta.prompt;
  }
  const jobId = asString(meta.job_id);
  const candidates: string[] = [];
  const stdoutPath = asString(meta.stdout_path);
  if (stdoutPath) {
    candidates.push(path.join(path.dirname(stdoutPath), "prompt.txt"));
  }
  if (jobId) {
    candidates.push(path.join(manager.jobsDir, jobId, "prompt.txt"));
  }
  let raw = "";
  for (const candidate of candidates) {
    try {
      const content = fs.readFileSync(candidate, "utf8");
      if (content.trim()) {
        raw = content;
        break;
      }
    } catch {
      // try next candidate
    }
  }
  if (!raw.trim()) return "";
  const trimmedStart = raw.replace(/^\s+/, "");
  if (trimmedStart.startsWith("[Role:") || trimmedStart.startsWith("[Execution Efficiency]")) {
    const sep = trimmedStart.indexOf("\n\n");
    if (sep >= 0) {
      const body = trimmedStart.slice(sep + 2).trim();
      if (body) return body;
    }
  }
  return raw.trim();
}

function publishTaskAndAncestors(
  deps: RouteContext["deps"],
  jobId: string,
  fallback: Dict,
): void {
  const updated = findTask(deps.manager, jobId);
  publishTask(deps, updated ?? fallback);
  const visited = new Set<string>([jobId]);
  let parentId = asString(updated?.parent_job_id);
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const ancestor = findTask(deps.manager, parentId);
    if (!ancestor) break;
    publishTask(deps, ancestor);
    parentId = asString(ancestor.parent_job_id);
  }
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
    const parsed = parseBody(resumeBodySchema, body);
    const requestedConversation = assertMutationScope(meta, body);
    const parentConversation = asString(meta.origin_conversation_id) || null;
    const originHost = hostIdFromRequest(req, body);
    const { signal, detach } = attachClientDisconnectAbort(res);
    let result: Dict;
    try {
      result = await manager.resumeTask({
        jobId: task.jobId,
        ...parsed,
        originConversationId: parentConversation ?? requestedConversation,
        ...(originHost ? { originHost } : {}),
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
    publishTaskAndAncestors(deps, task.jobId, result);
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
    publishTaskAndAncestors(deps, task.jobId, result);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (task.action === "retry") {
    const current = reconciledMeta(manager, meta);
    const requestedConversation = assertMutationScope(current, body);
    const parsed = parseBody(retryBodySchema, body);
    const currentStatus = statusText(current.status);
    if (ACTIVE_TASK_STATUSES.has(currentStatus)) {
      throw new HttpError(409, "cannot retry a task that is still active");
    }
    if (!ABNORMAL_FAILURE_STATUSES.has(currentStatus)) {
      throw new HttpError(409, "only failed, timed_out, or interrupted tasks can be retried");
    }
    const prompt = readOriginalPromptForRetry(manager, current);
    if (!prompt) {
      throw new HttpError(400, "original task prompt is unavailable");
    }
    const cwd =
      asString(current.original_cwd) ||
      asString(current.project_root) ||
      asString(current.effective_cwd);
    if (!cwd || !path.isAbsolute(cwd)) {
      throw new HttpError(400, "original task cwd is unavailable");
    }
    const targetExecutor =
      asString(parsed.executor) ||
      asString(current.executor_requested) ||
      asString(current.executor) ||
      undefined;
    if (targetExecutor) {
      invalidateExecutorAuthReadiness(targetExecutor);
      clearCapabilityCache();
    }
    const useWorktree =
      (isRecord(current.worktree) && Object.keys(current.worktree).length > 0) ||
      current.use_worktree === true ||
      (asString(current.worktree_status) !== "" && asString(current.worktree_status) !== "none");
    const allowedPaths =
      Array.isArray(current.allowed_paths) && current.allowed_paths.length > 0
        ? current.allowed_paths.map(String).filter(Boolean)
        : undefined;
    const dependsOn =
      Array.isArray(current.depends_on) && current.depends_on.length > 0
        ? current.depends_on.map(String).filter(Boolean)
        : undefined;
    const explicitModel =
      current.model_from_config === true ? undefined : asString(current.model) || undefined;
    const originConversationId =
      asString(current.origin_conversation_id) || requestedConversation || null;
    const originHost =
      asString(current.origin_host) || hostIdFromRequest(req, body) || undefined;
    const { signal, detach } = attachClientDisconnectAbort(res);
    let result: Dict;
    try {
      result = await manager.dispatchTask({
        prompt,
        cwd: path.resolve(cwd),
        ...(targetExecutor ? { executor: targetExecutor } : {}),
        ...(asString(current.profile) ? { profile: asString(current.profile) } : {}),
        role: asString(current.role) || "implementer",
        ...(asString(current.mode) ? { mode: asString(current.mode) } : {}),
        ...(explicitModel ? { model: explicitModel } : {}),
        ...(asString(current.reasoning_effort)
          ? { reasoningEffort: asString(current.reasoning_effort) }
          : {}),
        ...(asString(current.task_title) ? { taskTitle: asString(current.task_title) } : {}),
        ...(asString(current.batch_id) ? { batchId: asString(current.batch_id) } : {}),
        ...(asString(current.phase) ? { phase: asString(current.phase) } : {}),
        ...(allowedPaths ? { allowedPaths } : {}),
        ...(dependsOn ? { dependsOn } : {}),
        ...(asString(current.assignment_reason)
          ? { assignmentReason: asString(current.assignment_reason) }
          : {}),
        ...(typeof current.timeout_sec === "number" ? { timeoutSec: current.timeout_sec } : {}),
        ...(typeof current.idle_timeout_sec === "number"
          ? { idleTimeoutSec: current.idle_timeout_sec }
          : {}),
        ...(typeof current.max_consecutive_errors === "number"
          ? { maxConsecutiveErrors: current.max_consecutive_errors }
          : {}),
        ...(typeof current.max_turns === "number" ? { maxTurns: current.max_turns } : {}),
        useWorktree,
        originConversationId,
        ...(originHost ? { originHost } : {}),
        supersedes: [task.jobId],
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
    const saved = findTask(manager, String(result.job_id ?? ""));
    publishTask(deps, saved ?? result);
    const oldUpdated = findTask(manager, task.jobId);
    if (oldUpdated !== null) publishTask(deps, oldUpdated);
    const savedConversation =
      asString(saved?.origin_conversation_id) ||
      asString(result.origin_conversation_id) ||
      originConversationId;
    const effectiveHostId =
      asString(saved?.origin_host) ||
      asString(result.origin_host) ||
      originHost ||
      deps.adapter.name;
    const taskAdapter = resolveRequestAdapter(deps, effectiveHostId);
    if (getHostCapabilities(taskAdapter).supportsSidebarTitle) {
      resyncSidebarTitle(deps, savedConversation || null);
    }
    sendJson(res, 200, { ok: true, ...result, task: result, retried_from: task.jobId });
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
    if (id) {
      publishTaskAndAncestors(deps, id, item);
    } else {
      publishTask(deps, item);
    }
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
    let originHost: string | null = null;
    let result: Dict;
    try {
      if (signal.aborted) return;
      const body = await readJsonBody(req);
      if (signal.aborted) return;
      originHost = hostIdFromRequest(req, body);
      parsed = parseBody(dispatchBodySchema, body);
      result = await manager.dispatchTask({
        ...parsed,
        ...(originHost ? { originHost } : {}),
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
    const effectiveHostId =
      asString(saved?.origin_host) || asString(result.origin_host) || originHost || deps.adapter.name;
    const taskAdapter = resolveRequestAdapter(deps, effectiveHostId);
    const taskCaps = getHostCapabilities(taskAdapter);
    if (taskCaps.supportsSidebarTitle) {
      resyncSidebarTitle(deps, savedConversation || null);
    }

    const autoOpenPanel = autoOpenPanelEnabled(deps);
    const dispatchedConversation = savedConversation || parsed.originConversationId || "";
    const hasConnectedPanel =
      (deps.eventBus?.hasConnectedClients() ?? false) ||
      connectedPanelClientCount(deps.manager.stateDir) > 0;
    if (autoOpenPanel && deps.mode === "standalone" && deps.openPanelOnce !== undefined && !hasConnectedPanel) {
      deps.openPanelOnce(dispatchedConversation);
    }
    const port = daemonPort(req);
    const cockpitUrl =
      !taskCaps.supportsSidecar && port > 0
        ? daemonPanelUrl(port, deps.token, {
            conversationId: dispatchedConversation || null,
            host: taskAdapter.name,
          })
        : null;
    sendJson(res, 201, {
      ok: true,
      ...result,
      task: result,
      auto_open_panel: autoOpenPanel,
      panel_pill: panelPillMetadata(deps, dispatchedConversation),
      ...(cockpitUrl ? { cockpit_url: cockpitUrl } : {}),
    });
    return;
  }

  throw new HttpError(405, "method not allowed");
}

const waitBodySchema = aliasSchema(
  {
    taskIds: ["task_ids", "taskIds"],
    batchId: ["batch_id", "batchId"],
    conversationId: ["conversation_id", "conversationId", "origin_conversation_id", "session_id"],
    timeoutSec: ["timeout_sec", "timeoutSec"],
  },
  z.object({
    taskIds: zStringList,
    batchId: zTrimmed,
    conversationId: zConversationId,
    mode: z.pipe(
      z.transform((v) => asString(v).toLowerCase() || "all"),
      z.enum(["all", "any"], { error: 'mode must be "all" or "any"' }),
    ),
    timeoutSec: z.pipe(
      z.transform((v) => {
        if (v === undefined || v === null || v === "") return 600;
        const parsed = typeof v === "number" ? v : Number(v);
        if (!Number.isFinite(parsed)) return 600;
        return Math.min(3600, Math.max(0.05, parsed));
      }),
      z.number(),
    ),
  }),
);

function buildWaitTaskReceipt(manager: RouteContext["deps"]["manager"], meta: Dict): Dict {
  const jobId = asString(meta.job_id);
  const jobDir = path.join(manager.jobsDir, jobId);
  const status = statusText(meta.status) || "unknown";
  const digest = deriveVerificationDigest(meta, jobDir);
  const verifyLine = digest ? formatVerificationDigest(digest) : null;
  const fastPath = Boolean(
    digest &&
      digest.fast_path_eligible !== false &&
      digest.risk_level !== "high" &&
      digest.commands_failed === 0 &&
      digest.outside_allowed_paths === 0 &&
      digest.commands_passed >= 1,
  );
  const finalDiff = isRecord(meta.final_diff_summary) ? meta.final_diff_summary : null;
  const telemetry = isRecord(meta.telemetry) ? meta.telemetry : null;
  const worktree = isRecord(meta.worktree) ? meta.worktree : null;
  const costUsd =
    typeof telemetry?.cost_usd === "number" && Number.isFinite(telemetry.cost_usd)
      ? telemetry.cost_usd
      : null;
  const lastMessage = readSummary(jobDir) ?? (asString(meta.last_message) || null);
  const diffStat =
    typeof finalDiff?.diff_stat === "string" && finalDiff.diff_stat.trim()
      ? finalDiff.diff_stat.trim()
      : null;
  const worktreeBranch =
    typeof worktree?.branch === "string" && worktree.branch.trim()
      ? worktree.branch.trim()
      : typeof meta.worktree_branch === "string" && meta.worktree_branch.trim()
        ? meta.worktree_branch.trim()
        : null;
  const failureReason =
    asString(meta.failure_reason) ||
    asString(meta.loop_warning_reason) ||
    asString(meta.timeout_reason) ||
    null;
  return {
    job_id: jobId,
    task_title: asString(meta.task_title) || null,
    status,
    executor: asString(meta.executor) || null,
    role: asString(meta.role) || null,
    exit_code: typeof meta.exit_code === "number" ? meta.exit_code : null,
    verify_line: verifyLine,
    fast_path: fastPath,
    risk_level: digest?.risk_level ?? null,
    diff_stat: diffStat,
    cost_usd: costUsd,
    last_message: lastMessage,
    worktree_branch: worktreeBranch,
    ...(failureReason ? { failure_reason: failureReason } : {}),
  };
}

function buildStillRunningEntry(meta: Dict, nowSec: number): Dict {
  const started = numberFrom(meta.started_at ?? meta.created_at, 0);
  const elapsedSec = started > 0 ? Math.max(0, Math.round(nowSec - started)) : 0;
  return {
    job_id: asString(meta.job_id),
    task_title: asString(meta.task_title) || null,
    status: statusText(meta.status) || "running",
    executor: asString(meta.executor) || null,
    role: asString(meta.role) || null,
    elapsed_sec: elapsedSec,
  };
}

const WAIT_SAFETY_POLL_MS = 500;

/**
 * Event-driven task waiter (`POST /api/tasks/wait`).
 *
 * Subscribes to `manager.doneEvents` and `deps.eventBus` (with a 500ms safety
 * fallback, client disconnect AbortSignal, and explicit deadline) for <50ms
 * wakeup on task completion without busy-spinning.
 */
export async function handleWaitTasks(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  const { manager } = deps;
  if (req.method !== "POST") throw new HttpError(405, "method not allowed");

  const body = await readJsonBody(req);
  const parsed = parseBody(waitBodySchema, body);
  const explicitIds = (parsed.taskIds ?? []).map((id) => id.trim()).filter(Boolean);
  if (explicitIds.length === 0 && !parsed.batchId && !parsed.conversationId) {
    throw new HttpError(400, "Provide task_ids, batch_id, or conversation_id");
  }

  // Prevent Node's idle socket timeout from dropping long-lived waits.
  req.socket?.setTimeout(0);

  const loadAll = (): Dict[] =>
    manager.loadAllMetas().map((meta) => reconciledMeta(manager, meta));

  let targetIds: string[] = [];
  if (explicitIds.length > 0) {
    targetIds = [...new Set(explicitIds)];
  } else {
    const all = loadAll().sort(
      (a, b) => numberFrom(b.created_at, 0) - numberFrom(a.created_at, 0),
    );
    if (parsed.batchId) {
      targetIds = all
        .filter((meta) => {
          if (meta.batch_id !== parsed.batchId) return false;
          if (
            parsed.conversationId &&
            meta.origin_conversation_id !== parsed.conversationId &&
            meta.conversation_id !== parsed.conversationId
          ) {
            return false;
          }
          return true;
        })
        .map((meta) => asString(meta.job_id))
        .filter(Boolean);
    } else if (parsed.conversationId) {
      const convJobs = all.filter(
        (meta) =>
          meta.origin_conversation_id === parsed.conversationId ||
          meta.conversation_id === parsed.conversationId,
      );
      const active = convJobs.filter((meta) => ACTIVE_TASK_STATUSES.has(statusText(meta.status)));
      if (active.length > 0) {
        targetIds = active.map((meta) => asString(meta.job_id)).filter(Boolean);
      } else if (convJobs.length > 0) {
        const latestBatch = asString(convJobs[0]?.batch_id);
        const recent = latestBatch
          ? convJobs.filter((meta) => asString(meta.batch_id) === latestBatch)
          : [convJobs[0]];
        targetIds = recent.map((meta) => asString(meta.job_id)).filter(Boolean);
      }
    }
  }

  if (targetIds.length === 0) {
    sendJson(res, 200, {
      ok: true,
      mode: parsed.mode,
      timed_out: false,
      completed: [],
      still_running: [],
    });
    return;
  }

  const partition = (): {
    completedMetas: Dict[];
    runningMetas: Dict[];
    satisfied: boolean;
  } => {
    const byId = new Map<string, Dict>();
    for (const meta of loadAll()) {
      const id = asString(meta.job_id);
      if (id) byId.set(id, meta);
    }
    const completedMetas: Dict[] = [];
    const runningMetas: Dict[] = [];
    for (const id of targetIds) {
      const meta = byId.get(id);
      if (!meta) continue;
      const st = statusText(meta.status);
      if (TERMINAL_JOB_STATUSES.has(st)) {
        completedMetas.push(meta);
      } else {
        runningMetas.push(meta);
      }
    }
    const satisfied =
      parsed.mode === "any"
        ? completedMetas.length > 0 || runningMetas.length === 0
        : runningMetas.length === 0;
    return { completedMetas, runningMetas, satisfied };
  };

  const { signal, detach } = attachClientDisconnectAbort(res);
  let timedOut = false;
  let state = partition();

  if (!state.satisfied && !signal.aborted) {
    await new Promise<void>((resolve) => {
      let settled = false;
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
      let safetyTimer: ReturnType<typeof setInterval> | null = null;
      let unsubBus: (() => void) | null = null;

      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (deadlineTimer !== null) clearTimeout(deadlineTimer);
        if (safetyTimer !== null) clearInterval(safetyTimer);
        unsubBus?.();
        signal.removeEventListener("abort", onAbort);
        resolve();
      };

      const check = (): void => {
        if (settled) return;
        state = partition();
        if (state.satisfied) finish();
      };

      const onAbort = (): void => {
        finish();
      };

      signal.addEventListener("abort", onAbort, { once: true });

      const doneEvents = manager.doneEvents;
      if (doneEvents) {
        for (const meta of state.runningMetas) {
          const id = asString(meta.job_id);
          const ev = id ? doneEvents.get(id) : undefined;
          if (ev) {
            void ev.promise.then(() => {
              check();
            });
          }
        }
      }

      if (deps.eventBus) {
        unsubBus = deps.eventBus.subscribe((event) => {
          if (event.type === "task") {
            check();
          }
        });
      }

      safetyTimer = setInterval(check, WAIT_SAFETY_POLL_MS);
      safetyTimer.unref?.();

      deadlineTimer = setTimeout(() => {
        state = partition();
        if (!state.satisfied) {
          timedOut = true;
        }
        finish();
      }, Math.max(50, Math.round(parsed.timeoutSec * 1000)));
      deadlineTimer.unref?.();

      // Re-check once after attaching listeners to eliminate any race window.
      check();
    });
  }
  detach();
  if (signal.aborted) return;

  const nowSec = typeof manager.now === "function" ? manager.now() : Date.now() / 1000;
  const completed = state.completedMetas.map((meta) => {
    const jobId = asString(meta.job_id);
    if (jobId) {
      try {
        autoConfirmPendingForJob(manager.stateDir, jobId);
      } catch {
        // Best-effort inbox hygiene.
      }
    }
    return buildWaitTaskReceipt(manager, meta);
  });
  const stillRunning = state.runningMetas.map((meta) => buildStillRunningEntry(meta, nowSec));

  sendJson(res, 200, {
    ok: true,
    mode: parsed.mode,
    timed_out: timedOut,
    completed,
    still_running: stillRunning,
  });
}
