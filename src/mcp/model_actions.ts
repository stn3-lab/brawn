// Model-facing tool handlers: dispatch, polling, resume, details, merge,
// manage, and opening either GeminIron surface.

import {
  listPendingCompletions,
  pendingCompletionSummary,
} from "../wake/pending_completions";
import {
  hasRecentWakeActivity,
  hasWakeInflight,
} from "../shared/panel_session";
import { normalizeConversationId } from "../shared/conversation_id";
import {
  dashboardPayload,
  resolveOpenPanelOwner,
  type Dict,
  type ToolCallContext,
  type ToolHost,
} from "./payloads";

/** Route one model-facing tool call to its handler. */
export async function dispatchModelTool(
  host: ToolHost,
  name: string,
  args: Dict,
  context: ToolCallContext,
): Promise<any> {
  const { explicitConversationId, hostConversationId } = context;
  if (name === "dispatch_task") {
    // Fail closed BEFORE any job directory or worktree exists. Guessing another
    // window's conversation silently misroutes completion wakes, so a missing,
    // blank, or malformed argument is a hard, actionable error.
    const dispatchConversationId = normalizeConversationId(args.conversation_id);
    if (!dispatchConversationId) {
      throw new Error(
        "dispatch_task requires a valid conversation_id: pass the calling conversation's own id " +
          "from <user_information>. Missing, blank, auto-follow sentinel, and malformed ids are " +
          "rejected so a job can never inherit another window's session.",
      );
    }
    // The hook and this guard make the explicit id authoritative.
    const originConversationId = host.manager.resolveDispatchOriginConversationId(
      dispatchConversationId,
      hostConversationId,
    );
    const result = host.manager.dispatchTask({
      executor: args.executor,
      prompt: args.prompt,
      cwd: args.cwd,
      role: args.role ?? "implementer",
      mode: args.mode ?? null,
      useWorktree: Boolean(args.use_worktree ?? false),
      timeoutSec: Number(args.timeout_sec ?? 14400),
      model: args.model ?? null,
      taskTitle: args.task_title ?? null,
      batchId: args.batch_id ?? null,
      phase: args.phase ?? null,
      dependsOn: args.depends_on ?? null,
      assignmentReason: args.assignment_reason ?? null,
      idleTimeoutSec: args.idle_timeout_sec !== null && args.idle_timeout_sec !== undefined
        ? Number(args.idle_timeout_sec)
        : null,
      maxConsecutiveErrors: args.max_consecutive_errors ?? null,
      maxTurns: args.max_turns ?? null,
      allowedPaths: args.allowed_paths ?? null,
      originConversationId,
    });
    const pending = pendingCompletionSummary(
      listPendingCompletions(host.manager.stateDir, originConversationId),
    );
    if (pending.length > 0) {
      result.pending_completions = pending;
    }
    return result;
  }
  if (name === "wait_or_poll") {
    const jobs = await host.manager.waitOrPoll(args.job_ids, args.wait_seconds ?? 20);
    return { jobs };
  }
  if (name === "resume_task") {
    const rawResumeConversation =
      typeof args.conversation_id === "string" ? args.conversation_id.trim() : "";
    const resumeConversationId = rawResumeConversation
      ? normalizeConversationId(rawResumeConversation)
      : null;
    if (rawResumeConversation && !resumeConversationId) {
      throw new Error(
        "resume_task conversation_id is malformed: omit it to inherit the parent job's " +
          "conversation, or pass the calling conversation's own id.",
      );
    }
    return host.manager.resumeTask({
      jobId: args.job_id,
      prompt: args.prompt,
      timeoutSec: Number(args.timeout_sec ?? 14400),
      taskTitle: args.task_title ?? null,
      batchId: args.batch_id ?? null,
      phase: args.phase ?? null,
      idleTimeoutSec: args.idle_timeout_sec !== null && args.idle_timeout_sec !== undefined
        ? Number(args.idle_timeout_sec)
        : null,
      maxConsecutiveErrors: args.max_consecutive_errors ?? null,
      maxTurns: args.max_turns ?? null,
      allowedPaths: args.allowed_paths ?? null,
      // Only a valid explicit argument may override the parent; without it the
      // resume inherits the parent job's `origin_conversation_id`.
      originConversationId: resumeConversationId,
    });
  }
  if (name === "get_task_details") {
    return host.manager.get_task_details(args.job_id, {
      includeDiff: Boolean(args.include_diff ?? false),
      diffMaxLines: Number(args.diff_max_lines ?? 250),
      includeLogs: Boolean(args.include_logs ?? false),
      logTailLines:
        args.log_tail_lines !== undefined && args.log_tail_lines !== null
          ? Number(args.log_tail_lines)
          : undefined,
    });
  }
  if (name === "merge_worktree") {
    return host.manager.mergeWorktree(args.job_id, Boolean(args.cleanup ?? false));
  }
  if (name === "manage_job") {
    return host.manager.manageJob(
      args.action,
      args.job_id ?? null,
      Number(args.limit ?? 20),
      { reason: args.reason ?? null },
    );
  }
  if (name === "open_side_panel") {
    // The side panel must bind only to a conversation that provably owns it:
    // explicit argument, this call's `_meta`, or this window's scoped binding.
    // A bare `+`-menu open gets no owner and stays honestly `unbound`.
    const owner = resolveOpenPanelOwner(
      host.manager,
      args,
      explicitConversationId,
      hostConversationId,
    );
    const unbound = owner.conversationId === null;
    const wakeTurn =
      owner.conversationId !== null &&
      (hasWakeInflight(host.manager.stateDir, owner.conversationId, host.manager.now()) ||
        hasRecentWakeActivity(
          host.manager.stateDir,
          owner.conversationId,
          host.manager.now(),
        ));
    let panelOpenUpdated = false;
    if (owner.conversationId && !wakeTurn) {
      // Pure process-memory binding: this MCP server belongs to exactly one
      // window, so no disk anchor, TTL, or cross-window lookup is involved.
      panelOpenUpdated =
        host.manager.recordActivePanelOpen(
          owner.conversationId,
          args.project_root ?? args.projectRoot ?? args.cwd ?? null,
        ) !== null;
    }
    return dashboardPayload(host.manager, {
      projectRoot: args.project_root ?? null,
      cwd: args.cwd ?? null,
      batchId: args.batch_id ?? null,
      jobId: args.job_id ?? null,
      scope: "session",
      conversationId: owner.conversationId,
      conversationSource: owner.source,
      unbound,
      panelOpen: host.manager.panelOpenState(),
      wakeTurn,
      panelOpenUpdated,
      monitor: host.monitor,
      limit: Number(args.limit ?? 40),
    });
  }
  throw new Error(`Unknown tool: ${name}`);
}
