/**
 * Session scope, deferred completions and the session scorecard.
 */

import { t } from "../../i18n";
import { readComparisonMain, readComparisonSubagents } from "./context";
import type { JobView } from "./jobs";
import { isDone, isFailed, isRunning } from "./lifecycle";
import {
  CANONICAL_EXECUTORS, clamp, getBool, getNum, getPct, getPct100, getStamp,
  hasKeys, mapList, nn, oneOf, oneOfNull, pick, rec, text,
} from "./schemas";
import type { Json } from "./schemas";
import type {
  CockpitContext, CockpitPendingAutoReturnStatus, CockpitPendingCompletion,
  CockpitRecentSession, CockpitSession, CockpitSessionScorecard,
  CockpitSessionScorecardExecutor, CockpitSessionSource, ExecutorName,
} from "./types";

const SESSION_SOURCES: readonly CockpitSessionSource[] = ["explicit", "host", "hook_active", "monitor", "bound", "unbound"];
const AUTO_RETURN_STATUSES: readonly CockpitPendingAutoReturnStatus[] = [
  "counting_down", "waiting_idle", "manual_held", "manual_mode", "manual_topic_switched", "manual_paused",
];
const HOLD_REASONS = ["user_held", "topic_switched", "manual_mode", "orchestration_paused"] as const;

export function normalizeSession(source: Json, context: CockpitContext): CockpitSession {
  const session = rec(source.session);
  const resolvedSource = oneOf(session.source, SESSION_SOURCES, "none");
  const unbound = getBool(session, "unbound") || resolvedSource === "unbound";
  const recentSessions = mapList(pick(session, "recent_sessions"), (entry): CockpitRecentSession | null => {
    const item = rec(entry);
    const id = text(item, "conversation_id", "id");
    if (!id) return null;
    return {
      conversationId: id,
      title: text(item, "title") || id.slice(0, 8),
      updatedAt: getStamp(item, "updated_at") ?? 0,
      jobCount: nn(item, "job_count"),
      active: getBool(item, "active"),
      projectRoot: text(item, "project_root"),
      projectName: text(item, "project_name"),
      runningCount: nn(item, "running_count"),
      attentionCount: nn(item, "attention_count"),
    };
  }).slice(0, 10);
  const rawOrchEnabled = pick(session, "orchestration_enabled");
  const rawOrchExplicit = pick(session, "orchestration_explicit");
  return {
    conversationId: unbound ? "" : text(session, "conversation_id") || context.conversationId,
    title: unbound ? "" : text(session, "title") || text(rec(source.context), "title"),
    scoped: session.scoped === true,
    source: resolvedSource,
    pinned: !unbound && getBool(session, "pinned"),
    unbound,
    openedAt: unbound ? getStamp(session, "opened_at") : null,
    ...(typeof rawOrchEnabled === "boolean" ? { orchestrationEnabled: rawOrchEnabled } : {}),
    ...(typeof rawOrchExplicit === "boolean" || rawOrchExplicit === null ? { orchestrationExplicit: rawOrchExplicit } : {}),
    recentSessions,
  };
}

export function normalizePendingCompletions(source: Json): CockpitPendingCompletion[] {
  return mapList(pick(source, "pending_completions"), (entry): CockpitPendingCompletion | null => {
    const item = rec(entry);
    const jobId = text(item, "job_id", "id");
    if (!jobId) return null;
    const holdManual = pick(item, "hold_manual") === true;
    const holdReason = oneOfNull(pick(item, "hold_reason"), HOLD_REASONS);
    const autoReturnStatus: CockpitPendingAutoReturnStatus =
      oneOfNull(pick(item, "auto_return_status"), AUTO_RETURN_STATUSES) ??
      (holdManual
        ? holdReason === "topic_switched" ? "manual_topic_switched" : holdReason === "orchestration_paused" ? "manual_paused" : "manual_held"
        : "manual_held");
    const autoReturnAt = getNum(item, "auto_return_at");
    return {
      id: text(item, "id") || jobId,
      jobId,
      title: text(item, "task_title", "title") || t("cockpit.completedTask"),
      executor: text(item, "executor", "agent"),
      completedAt: getNum(item, "completed_at", "finished_at"),
      wakeDeferredAt: getNum(item, "wake_deferred_at"),
      autoReturnStatus,
      autoReturnAt: autoReturnStatus === "counting_down" && autoReturnAt !== null ? autoReturnAt : null,
      graceSec: Math.round(clamp(getNum(item, "grace_sec") ?? 15, 0, 300)),
      holdManual,
      holdReason,
    };
  });
}

function deriveScorecard(jobs: readonly JobView[], context: CockpitContext, pendingCount: number): CockpitSessionScorecard {
  let completed = 0, running = 0, failed = 0, tokens = 0, cached = 0, input = 0, toolCalls = 0, wallMs = 0, netNew = 0;
  const byExecutor: Record<ExecutorName, CockpitSessionScorecardExecutor> = {
    dsh: { tasks: 0, tokens: 0, tokenShare: 0 },
    claude: { tasks: 0, tokens: 0, tokenShare: 0 },
    codex: { tasks: 0, tokens: 0, tokenShare: 0 },
    agy: { tasks: 0, tokens: 0, tokenShare: 0 },
  };
  for (const job of jobs) {
    if (isDone(job)) completed += 1;
    else if (isRunning(job)) running += 1;
    else if (isFailed(job)) failed += 1;
    tokens += job.tokens;
    cached += job.cachedTokens;
    input += job.inputTokens;
    toolCalls += job.toolCalls;
    wallMs += Math.round(job.elapsedSec * 1000);
    netNew += job.netNewInput;
    const exec = oneOfNull(job.executor, CANONICAL_EXECUTORS);
    if (exec) { byExecutor[exec].tasks += 1; byExecutor[exec].tokens += job.tokens; }
  }
  for (const key of CANONICAL_EXECUTORS) {
    byExecutor[key].tokenShare = tokens > 0 ? Math.round((byExecutor[key].tokens / tokens) * 1000) / 10 : 0;
  }
  const combined = tokens + context.tokens;
  const hitRate = input > 0 ? Math.round((cached / input) * 10_000) / 100 : null;
  return {
    tasksTotal: jobs.length, tasksCompleted: completed, tasksRunning: running, tasksFailed: failed,
    subagentTokensTotal: tokens, subagentCachedTokens: cached, subagentCacheHitRate: hitRate ?? 0,
    subagentToolCalls: toolCalls, subagentWallMs: wallMs, byExecutor,
    brainContextTokens: context.tokens, brainContextLimit: context.windowLimit, brainUsedPct: context.usedPct,
    offloadRatio: combined > 0 ? Math.round((tokens / combined) * 1000) / 10 : 0,
    offloadRatioBasis: t("cockpit.savedBasisShare"),
    estimatedBrainTokensSaved: netNew,
    estimatedBrainTokensSavedBasis: t("cockpit.savedBasisNet"),
    pendingCompletionsCount: pendingCount,
    comparison: {
      // Never fabricate a main-session row from subagent telemetry.
      main: context.mainSessionUsage.hasData ? { ...context.mainSessionUsage } : readComparisonMain(null),
      subagents: {
        totalTokens: tokens, cachedTokens: cached,
        uncachedInputTokens: Math.max(0, input - cached), outputTokens: Math.max(0, tokens - input),
        cacheHitRate: hitRate, jobCount: jobs.length, toolCalls, hasData: jobs.length > 0 && tokens > 0,
      },
    },
  };
}

export function normalizeScorecard(
  source: Json,
  jobs: readonly JobView[],
  context: CockpitContext,
  pendingCount: number,
): CockpitSessionScorecard {
  const fb = deriveScorecard(jobs, context, pendingCount);
  const raw = rec(pick(source, "session_scorecard", "scorecard"));
  if (!hasKeys(raw)) return fb;
  const byExecRaw = rec(pick(raw, "by_executor"));
  const pickExec = (name: ExecutorName): CockpitSessionScorecardExecutor => {
    const e = rec(byExecRaw[name]);
    return hasKeys(e)
      ? { tasks: nn(e, "tasks", "count"), tokens: nn(e, "tokens", "tok"), tokenShare: getPct(e, "token_share", "share") ?? 0 }
      : (fb.byExecutor[name] ?? { tasks: 0, tokens: 0, tokenShare: 0 });
  };
  const comp = rec(raw.comparison);
  return {
    tasksTotal: Math.max(0, getNum(raw, "tasks_total") ?? fb.tasksTotal),
    tasksCompleted: Math.max(0, getNum(raw, "tasks_completed") ?? fb.tasksCompleted),
    tasksRunning: Math.max(0, getNum(raw, "tasks_running") ?? fb.tasksRunning),
    tasksFailed: Math.max(0, getNum(raw, "tasks_failed") ?? fb.tasksFailed),
    subagentTokensTotal: getNum(raw, "subagent_tokens_total") ?? fb.subagentTokensTotal,
    subagentCachedTokens: getNum(raw, "subagent_cached_tokens") ?? fb.subagentCachedTokens,
    subagentCacheHitRate: getPct(raw, "subagent_cache_hit_rate") ?? fb.subagentCacheHitRate,
    subagentToolCalls: getNum(raw, "subagent_tool_calls") ?? fb.subagentToolCalls,
    subagentWallMs: getNum(raw, "subagent_wall_ms") ?? fb.subagentWallMs,
    byExecutor: { dsh: pickExec("dsh"), claude: pickExec("claude"), codex: pickExec("codex"), agy: pickExec("agy") },
    brainContextTokens: getNum(raw, "brain_context_tokens") ?? fb.brainContextTokens,
    brainContextLimit: getNum(raw, "brain_context_limit") ?? fb.brainContextLimit,
    brainUsedPct: getPct100(raw, "brain_used_pct") ?? fb.brainUsedPct,
    offloadRatio: getPct100(raw, "offload_ratio") ?? fb.offloadRatio,
    offloadRatioBasis: text(raw, "offload_ratio_basis") || fb.offloadRatioBasis,
    estimatedBrainTokensSaved: getNum(raw, "estimated_brain_tokens_saved") ?? fb.estimatedBrainTokensSaved,
    estimatedBrainTokensSavedBasis: text(raw, "estimated_brain_tokens_saved_basis") || fb.estimatedBrainTokensSavedBasis,
    pendingCompletionsCount: getNum(raw, "pending_completions_count") ?? pendingCount,
    comparison: hasKeys(comp)
      ? {
          main: hasKeys(rec(comp.main)) ? readComparisonMain(comp.main) : fb.comparison.main,
          subagents: hasKeys(rec(comp.subagents)) ? readComparisonSubagents(comp.subagents) : fb.comparison.subagents,
        }
      : fb.comparison,
  };
}
