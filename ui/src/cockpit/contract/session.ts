/**
 * Session scope, deferred completions and the session scorecard.
 *
 * `pinned` is backend provenance: only an authoritative response may carry
 * it, and the panel never echoes an inferred id back. The scorecard is
 * objective accounting; a missing comparison block degrades to zeros.
 */

import { emptyComparisonMain, readComparisonMain, readComparisonSubagents } from "./context";
import type { JobView } from "./jobs";
import { isDone, isFailed, isRunning } from "./lifecycle";
import { arr, bool, firstText, num, pct, pct100, pick, rec, stamp, str } from "./schemas";
import type { Json } from "./schemas";
import type { CockpitContext, CockpitPendingAutoReturnStatus, CockpitPendingCompletion, CockpitRecentSession, CockpitSession, CockpitSessionScorecard, CockpitSessionScorecardExecutor } from "./types";
import { t } from "../../i18n";

export function normalizeSession(source: Json, context: CockpitContext): CockpitSession {
  const session = rec(pick(source, "session"));
  const conversationId = firstText(
    pick(session, "conversation_id", "conversationId"),
    context.conversationId,
  );
  const title = firstText(
    pick(session, "title"),
    pick(rec(pick(source, "context")), "title"),
  );
  const rawSource = str(pick(session, "source")).toLowerCase();
  const resolvedSource: CockpitSession["source"] =
    rawSource === "explicit" ||
    rawSource === "host" ||
    rawSource === "hook_active" ||
    rawSource === "monitor" ||
    rawSource === "bound" ||
    rawSource === "unbound"
      ? rawSource
      : "none";
  const unbound =
    bool(pick(session, "unbound")) || resolvedSource === "unbound";
  const recentSessions = arr(pick(session, "recent_sessions", "recentSessions"))
    .map((entry): CockpitRecentSession | null => {
      const item = rec(entry);
      const id = firstText(pick(item, "conversation_id", "conversationId", "id"));
      if (!id) return null;
      return {
        conversationId: id,
        title: firstText(pick(item, "title"), id.slice(0, 8)),
        updatedAt: stamp(pick(item, "updated_at", "updatedAt")) ?? 0,
        jobCount: Math.max(0, num(pick(item, "job_count", "jobCount")) ?? 0),
        active: bool(pick(item, "active")),
        projectRoot: firstText(pick(item, "project_root", "projectRoot")),
        projectName: firstText(pick(item, "project_name", "projectName")),
        runningCount: Math.max(0, num(pick(item, "running_count", "runningCount")) ?? 0),
        attentionCount: Math.max(0, num(pick(item, "attention_count", "attentionCount")) ?? 0),
      };
    })
    .filter((entry): entry is CockpitRecentSession => entry !== null)
    .slice(0, 10);
  const rawOrchestrationEnabled = pick(
    session,
    "orchestration_enabled",
    "orchestrationEnabled",
  );
  const rawOrchestrationExplicit = pick(
    session,
    "orchestration_explicit",
    "orchestrationExplicit",
  );
  return {
    conversationId: unbound ? "" : conversationId,
    title: unbound ? "" : title,
    scoped: session.scoped === true,
    source: resolvedSource,
    // Read-only backend provenance; never used to lock the UI session.
    pinned: !unbound && bool(pick(session, "pinned")),
    unbound,
    openedAt: unbound ? stamp(pick(session, "opened_at", "openedAt")) : null,
    ...(typeof rawOrchestrationEnabled === "boolean"
      ? { orchestrationEnabled: rawOrchestrationEnabled }
      : {}),
    ...(typeof rawOrchestrationExplicit === "boolean" ||
    rawOrchestrationExplicit === null
      ? { orchestrationExplicit: rawOrchestrationExplicit }
      : {}),
    recentSessions,
  };
}

export function normalizePendingCompletions(source: Json): CockpitPendingCompletion[] {
  return arr(pick(source, "pending_completions", "pendingCompletions"))
    .map((entry): CockpitPendingCompletion | null => {
      const item = rec(entry);
      const jobId = firstText(pick(item, "job_id", "jobId", "id"));
      if (!jobId) return null;
      const rawStatus = str(
        pick(item, "auto_return_status", "autoReturnStatus"),
      ).toLowerCase();
      const holdManual = pick(item, "hold_manual", "holdManual") === true;
      const holdReasonRaw = str(pick(item, "hold_reason", "holdReason"));
      const autoReturnAt = num(pick(item, "auto_return_at", "autoReturnAt"));
      const autoReturnStatus: CockpitPendingAutoReturnStatus =
        rawStatus === "counting_down" ||
        rawStatus === "waiting_idle" ||
        rawStatus === "manual_held" ||
        rawStatus === "manual_mode" ||
        rawStatus === "manual_topic_switched" ||
        rawStatus === "manual_paused"
          ? rawStatus
          : holdManual
            ? holdReasonRaw === "topic_switched"
              ? "manual_topic_switched"
              : holdReasonRaw === "orchestration_paused"
                ? "manual_paused"
                : "manual_held"
            : // Older payloads had no auto-return state: preserve the old
              // strict manual-confirmation capsule.
              "manual_held";
      return {
        id: firstText(pick(item, "id"), jobId),
        jobId,
        title: firstText(
          pick(item, "task_title", "taskTitle", "title"),
          t("cockpit.completedTask"),
        ),
        executor: firstText(pick(item, "executor", "agent")),
        completedAt: num(pick(item, "completed_at", "completedAt", "finished_at", "finishedAt")),
        wakeDeferredAt: num(pick(item, "wake_deferred_at", "wakeDeferredAt")),
        autoReturnStatus,
        autoReturnAt:
          autoReturnStatus === "counting_down" &&
          autoReturnAt !== null &&
          Number.isFinite(autoReturnAt)
            ? autoReturnAt
            : null,
        graceSec: Math.round(
          Math.min(
            300,
            Math.max(0, num(pick(item, "grace_sec", "graceSec")) ?? 15),
          ),
        ),
        holdManual,
        holdReason:
          holdReasonRaw === "user_held" ||
          holdReasonRaw === "topic_switched" ||
          holdReasonRaw === "manual_mode" ||
          holdReasonRaw === "orchestration_paused"
            ? holdReasonRaw
            : null,
      };
    })
    .filter((item): item is CockpitPendingCompletion => item !== null);
}

export function scorecardExecutor(value: unknown): CockpitSessionScorecardExecutor {
  const entry = rec(value);
  return {
    tasks: Math.max(0, num(pick(entry, "tasks", "count")) ?? 0),
    tokens: Math.max(0, num(pick(entry, "tokens", "tok")) ?? 0),
    tokenShare: pct(pick(entry, "token_share", "tokenShare", "share")) ?? 0,
  };
}

export function deriveScorecard(
  jobs: readonly JobView[],
  context: CockpitContext,
  pendingCount: number,
): CockpitSessionScorecard {
  let completed = 0;
  let running = 0;
  let failed = 0;
  let tokens = 0;
  let cached = 0;
  let input = 0;
  let toolCalls = 0;
  let wallMs = 0;
  let netNew = 0;
  const byExecutor = {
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
    if (job.executor === "dsh" || job.executor === "claude" || job.executor === "codex" || job.executor === "agy") {
      byExecutor[job.executor].tasks += 1;
      byExecutor[job.executor].tokens += job.tokens;
    }
  }
  for (const key of Object.keys(byExecutor) as Array<keyof typeof byExecutor>) {
    byExecutor[key].tokenShare = tokens > 0 ? Math.round((byExecutor[key].tokens / tokens) * 1000) / 10 : 0;
  }
  const combined = tokens + context.tokens;
  return {
    tasksTotal: jobs.length,
    tasksCompleted: completed,
    tasksRunning: running,
    tasksFailed: failed,
    subagentTokensTotal: tokens,
    subagentCachedTokens: cached,
    subagentCacheHitRate: input > 0 ? Math.round((cached / input) * 10_000) / 100 : 0,
    subagentToolCalls: toolCalls,
    subagentWallMs: wallMs,
    byExecutor,
    brainContextTokens: context.tokens,
    brainContextLimit: context.windowLimit,
    brainUsedPct: context.usedPct,
    offloadRatio: combined > 0 ? Math.round((tokens / combined) * 1000) / 10 : 0,
    offloadRatioBasis:
      t("cockpit.savedBasisShare"),
    estimatedBrainTokensSaved: netNew,
    estimatedBrainTokensSavedBasis:
      t("cockpit.savedBasisNet"),
    pendingCompletionsCount: pendingCount,
    comparison: {
      // Never fabricate a main-session row from subagent telemetry. When the
      // backend has no main-session usage, render an explicit empty brain row
      // (zeros / null cache rate) instead of mixing subagent cached tokens in.
      main: context.mainSessionUsage.hasData
        ? { ...context.mainSessionUsage }
        : emptyComparisonMain(),
      subagents: {
        totalTokens: tokens,
        cachedTokens: cached,
        uncachedInputTokens: Math.max(0, input - cached),
        outputTokens: Math.max(0, tokens - input),
        cacheHitRate: input > 0 ? Math.round((cached / input) * 10_000) / 100 : null,
        jobCount: jobs.length,
        toolCalls,
        hasData: jobs.length > 0 && tokens > 0,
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
  const fallback = deriveScorecard(jobs, context, pendingCount);
  const raw = rec(pick(source, "session_scorecard", "sessionScorecard", "scorecard"));
  if (Object.keys(raw).length === 0) return fallback;
  const byExecutorRaw = rec(pick(raw, "by_executor", "byExecutor"));
  return {
    tasksTotal: Math.max(0, num(pick(raw, "tasks_total", "tasksTotal")) ?? fallback.tasksTotal),
    tasksCompleted: Math.max(0, num(pick(raw, "tasks_completed", "tasksCompleted")) ?? fallback.tasksCompleted),
    tasksRunning: Math.max(0, num(pick(raw, "tasks_running", "tasksRunning")) ?? fallback.tasksRunning),
    tasksFailed: Math.max(0, num(pick(raw, "tasks_failed", "tasksFailed")) ?? fallback.tasksFailed),
    subagentTokensTotal:
      num(pick(raw, "subagent_tokens_total", "subagentTokensTotal")) ?? fallback.subagentTokensTotal,
    subagentCachedTokens:
      num(pick(raw, "subagent_cached_tokens", "subagentCachedTokens")) ?? fallback.subagentCachedTokens,
    subagentCacheHitRate:
      pct(pick(raw, "subagent_cache_hit_rate", "subagentCacheHitRate")) ?? fallback.subagentCacheHitRate,
    subagentToolCalls:
      num(pick(raw, "subagent_tool_calls", "subagentToolCalls")) ?? fallback.subagentToolCalls,
    subagentWallMs: num(pick(raw, "subagent_wall_ms", "subagentWallMs")) ?? fallback.subagentWallMs,
    byExecutor: {
      dsh: Object.keys(rec(pick(byExecutorRaw, "dsh"))).length
        ? scorecardExecutor(pick(byExecutorRaw, "dsh"))
        : fallback.byExecutor.dsh,
      claude: Object.keys(rec(pick(byExecutorRaw, "claude"))).length
        ? scorecardExecutor(pick(byExecutorRaw, "claude"))
        : fallback.byExecutor.claude,
      codex: Object.keys(rec(pick(byExecutorRaw, "codex"))).length
        ? scorecardExecutor(pick(byExecutorRaw, "codex"))
        : fallback.byExecutor.codex,
      agy: Object.keys(rec(pick(byExecutorRaw, "agy"))).length
        ? scorecardExecutor(pick(byExecutorRaw, "agy"))
        : fallback.byExecutor.agy,
    },
    brainContextTokens:
      num(pick(raw, "brain_context_tokens", "brainContextTokens")) ?? fallback.brainContextTokens,
    brainContextLimit:
      num(pick(raw, "brain_context_limit", "brainContextLimit")) ?? fallback.brainContextLimit,
    brainUsedPct: pct100(pick(raw, "brain_used_pct", "brainUsedPct")) ?? fallback.brainUsedPct,
    offloadRatio: pct100(pick(raw, "offload_ratio", "offloadRatio")) ?? fallback.offloadRatio,
    offloadRatioBasis:
      firstText(pick(raw, "offload_ratio_basis", "offloadRatioBasis")) || fallback.offloadRatioBasis,
    estimatedBrainTokensSaved:
      num(pick(raw, "estimated_brain_tokens_saved", "estimatedBrainTokensSaved")) ??
      fallback.estimatedBrainTokensSaved,
    estimatedBrainTokensSavedBasis:
      firstText(pick(raw, "estimated_brain_tokens_saved_basis", "estimatedBrainTokensSavedBasis")) ||
      fallback.estimatedBrainTokensSavedBasis,
    pendingCompletionsCount:
      num(pick(raw, "pending_completions_count", "pendingCompletionsCount")) ?? pendingCount,
    comparison: (() => {
      const comparison = rec(pick(raw, "comparison"));
      if (Object.keys(comparison).length === 0) return fallback.comparison;
      return {
        main: Object.keys(rec(pick(comparison, "main"))).length
          ? readComparisonMain(pick(comparison, "main"))
          : fallback.comparison.main,
        subagents: Object.keys(rec(pick(comparison, "subagents"))).length
          ? readComparisonSubagents(pick(comparison, "subagents"))
          : fallback.comparison.subagents,
      };
    })(),
  };
}
