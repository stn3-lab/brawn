// buildCockpitState aggregation (jobs, context monitor, scorecard, alerts,
// settings, brain state and topology).
import {
  executorStatusesFromCapabilities,
  getCachedEnvironmentCapabilities,
  type EnvironmentCapabilities,
} from "../../jobs/capabilities";
import { hasDshTuiProfile } from "../../jobs/dsh";
import type { JobManager } from "../../jobs/jobs";
import {
  GLOBAL_ROLLUP_KEY,
  readRetentionRollups,
  type PrunedConversationRollup,
} from "../../jobs/retention";
import { ALL_PROJECTS_ROOT } from "../../jobs/types";
import { getBackendBuildInfo } from "../../shared/build_info";
import { SERVER_VERSION } from "../../shared/constants";
import { roundHalfEven } from "../../shared/utils";
import { getCachedDoctor } from "../doctor";
import { normalizeConversationId } from "../../shared/conversation_id";
import {
  hasAnyHistoricalJobs,
  isOnboardingNeeded,
  readOnboardingState,
} from "../../shared/onboarding";
import type { PanelConversationScope } from "../../shared/panel_session";
import { readSessionOrchestrationState } from "../../shared/session_orchestration";
import {
  DEFAULT_CONTEXT_CRITICAL_PCT,
  DEFAULT_CONTEXT_WARN_PCT,
  DEFAULT_INTERJECTED_WAKE_MODE,
  DEFAULT_TTL_WARNING_ENABLED,
  readUnifiedSettings,
  resolveGranularity,
  resolveInterjectedWakeGraceSec,
} from "../../shared/settings";
import { getUpdateSnapshot } from "../../shared/updater";
import {
  listPendingCompletions,
  pendingCompletionSummary,
  pruneStalePendingCompletions,
  type PendingCompletion,
} from "../../wake/pending_completions";
import {
  detectBrainActivitySync,
  type BrainActivityResult,
} from "../brain_state";
import type { ContextMonitor } from "../context_monitor";
import { attentionForJobs } from "./attention";
import { cockpitContext, sessionScorecardFor } from "./context_view";
import { priorityFor, pulseFor } from "./jobs_view";
import {
  conversationJobCounts,
  projectRootForConversation,
  recentSessionsFor,
} from "./session_view";
import { asInt, asNumber, asString, isDict, percent, statusText } from "./shared";
import { topologyFor } from "./topology";
import type {
  BuildCockpitStateOptions,
  CockpitBrain,
  CockpitBrainHealthSummary,
  CockpitPulse,
  CockpitSession,
  CockpitSessionScorecard,
  CockpitSessionSource,
  CockpitSettingsWire,
  CockpitState,
  Dict,
} from "./types";

export interface BrainStateInput {
  activity: BrainActivityResult;
  active_subagents: number;
  attention_open_count: number;
  context_used_pct: number;
  context_warn_pct: number;
  /** Defaults to 80 when older callers omit it. */
  context_critical_pct?: number;
  ttl_risk: boolean;
  ttl_warning_enabled: boolean;
  pending_completions_count: number;
  /** Explicit main-brain fault (never derived from a subagent failure). */
  main_brain_fault?: boolean;
}

/**
 * Collapse the live main-brain signal into the cockpit's orb state.
 *
 * The Brain Orb reflects ONLY the Main Brain itself. Subagent failures,
 * timeouts, attention items and pending completions stay visible on their own
 * nodes / badges, but must never turn the orb crimson. A low cache TTL is a
 * separate `cache_ttl_alert` hint and must never turn it yellow either.
 *
 * Precedence: context critical (`error`) > context warning (`warning`) >
 * actively thinking (`working`) > calm `idle`.
 */
export function computeBrainState(input: BrainStateInput): CockpitBrain {
  const brainActive = input.activity.brain_active === true;
  const activeSubagents = Math.max(0, asInt(input.active_subagents));
  const attentionCount = Math.max(0, asInt(input.attention_open_count));
  const pendingCount = Math.max(0, asInt(input.pending_completions_count));
  const usedPct = Math.max(0, asNumber(input.context_used_pct));
  const warnPct = Math.max(0, asNumber(input.context_warn_pct, 60));
  const criticalPct = Math.max(
    warnPct,
    asNumber(input.context_critical_pct, 80),
  );
  const cacheTtlAlert =
    input.ttl_warning_enabled !== false && input.ttl_risk === true;
  const source: CockpitBrain["source"] = brainActive
    ? input.activity.source
    : activeSubagents > 0
      ? "subagents"
      : input.activity.source;
  const healthSummary: CockpitBrainHealthSummary = {
    context_used_pct: usedPct,
    context_warn_pct: warnPct,
    context_critical_pct: criticalPct,
    cache_ttl_alert: cacheTtlAlert,
    cache_ttl_warning_enabled: input.ttl_warning_enabled !== false,
    active_subagents: activeSubagents,
    attention_open_count: attentionCount,
    pending_completions_count: pendingCount,
  };

  if (input.main_brain_fault === true) {
    return {
      state: "error",
      brain_active: brainActive,
      subagent_active: !brainActive && activeSubagents > 0,
      active_subagents: activeSubagents,
      source,
      reason: "main_brain_fault",
      cache_ttl_alert: cacheTtlAlert,
      health_summary: healthSummary,
    };
  }
  if (usedPct >= criticalPct) {
    return {
      state: "error",
      brain_active: brainActive,
      subagent_active: !brainActive && activeSubagents > 0,
      active_subagents: activeSubagents,
      source,
      reason: `context:${usedPct}%>=${criticalPct}%`,
      cache_ttl_alert: cacheTtlAlert,
      health_summary: healthSummary,
    };
  }
  if (usedPct >= warnPct) {
    return {
      state: "warning",
      brain_active: brainActive,
      subagent_active: !brainActive && activeSubagents > 0,
      active_subagents: activeSubagents,
      source,
      reason: `context:${usedPct}%>=${warnPct}%`,
      cache_ttl_alert: cacheTtlAlert,
      health_summary: healthSummary,
    };
  }
  if (brainActive) {
    return {
      state: "working",
      brain_active: true,
      subagent_active: false,
      active_subagents: activeSubagents,
      source,
      reason: input.activity.reason ?? "brain_active",
      cache_ttl_alert: cacheTtlAlert,
      health_summary: healthSummary,
    };
  }
  return {
    state: "idle",
    brain_active: false,
    subagent_active: activeSubagents > 0,
    active_subagents: activeSubagents,
    source,
    reason: null,
    cache_ttl_alert: cacheTtlAlert,
    health_summary: healthSummary,
  };
}

/**
 * Slim one dashboard job row for the cockpit snapshot once `topology.nodes`,
 * `session_scorecard`, `attention`, and `pulse` have already been computed.
 *
 * Strips fields already duplicated on `topology.nodes` (changed_files,
 * changed_file_stats, diff_stat, summary_preview, cwd/paths) and bulky
 * internal fields while preserving every identifier, status, failure diagnostic,
 * compact telemetry counter, and active review fact consumed by UI/tests.
 */
function slimCockpitDashboardJob(job: Dict): Dict {
  const tele = isDict(job.telemetry) ? job.telemetry : null;
  const compactTelemetry = tele
    ? {
        total_tokens: asInt(tele.total_tokens),
        input_tokens: asInt(tele.input_tokens),
        output_tokens: asInt(tele.output_tokens),
        cached_input_tokens: asInt(tele.cached_input_tokens),
        net_new_input_tokens: asInt(tele.net_new_input_tokens),
        tool_calls: asInt(tele.tool_calls),
        turns: asInt(tele.turns),
        ...(tele.cost_usd !== undefined ? { cost_usd: tele.cost_usd } : {}),
        ...(tele.cache_hit_rate !== undefined ? { cache_hit_rate: tele.cache_hit_rate } : {}),
      }
    : undefined;
  const verification = isDict(job.verification) ? job.verification : null;
  const review = verification && isDict(verification.review) ? verification.review : null;
  const reviewStatus = review ? statusText(review.status) : "";
  const hasReview = Boolean(review && reviewStatus && reviewStatus !== "not_required" && reviewStatus !== "none");
  const diffScope = verification && isDict(verification.diff_scope) ? verification.diff_scope : null;
  const outside = Array.isArray(diffScope?.outside_allowed_paths)
    ? diffScope.outside_allowed_paths.filter(Boolean)
    : [];
  const compactVerification =
    hasReview || outside.length > 0
      ? {
          ...(outside.length > 0 ? { diff_scope: { outside_allowed_paths: outside } } : {}),
          ...(hasReview ? { review } : {}),
        }
      : undefined;

  return {
    job_id: job.job_id,
    task_title: job.task_title ?? "",
    parent_job_id: job.parent_job_id ?? null,
    root_job_id: job.root_job_id ?? job.job_id,
    attempt_index: job.attempt_index ?? 0,
    attempt_count: job.attempt_count ?? 1,
    batch_id: job.batch_id ?? null,
    origin_conversation_id: job.origin_conversation_id ?? null,
    executor: job.executor ?? null,
    role: job.role ?? null,
    vendor: job.vendor ?? null,
    model: job.model ?? null,
    resolved_model: job.resolved_model ?? null,
    model_provider: job.model_provider ?? "",
    status: job.status ?? null,
    stage: job.stage ?? null,
    orb_state: job.orb_state ?? null,
    loop_health: job.loop_health ?? "ok",
    idle_sec: job.idle_sec ?? 0,
    idle_state: job.idle_state ?? "active",
    created_at: job.created_at ?? null,
    started_at: job.started_at ?? null,
    finished_at: job.finished_at ?? null,
    elapsed_sec: job.elapsed_sec ?? 0,
    failure_code: job.failure_code ?? null,
    failure_duration_sec: job.failure_duration_sec ?? null,
    failure_touched_files: job.failure_touched_files === true,
    failure_detail: job.failure_detail ?? null,
    ...(compactTelemetry ? { telemetry: compactTelemetry } : {}),
    ...(compactVerification ? { verification: compactVerification } : {}),
  };
}

/**
 * Fold persisted pruned-job rollups for a conversation into its live session
 * scorecard so disk retention never shrinks cumulative subagent counts or
 * token/tool totals.
 */
function mergePrunedRollupIntoScorecard(
  scorecard: CockpitSessionScorecard,
  pruned: PrunedConversationRollup,
): CockpitSessionScorecard {
  const prunedTokensTotal = pruned.input_tokens + pruned.output_tokens;
  const tasksTotal = scorecard.tasks_total + pruned.job_count;
  const tasksCompleted = scorecard.tasks_completed + pruned.completed_count;
  const unresolvedPrunedFailed = Math.max(
    0,
    pruned.failed_count + pruned.canceled_count - (pruned.resolved_failed_count ?? 0),
  );
  const tasksFailed = scorecard.tasks_failed + unresolvedPrunedFailed;

  const liveSubagents = scorecard.comparison.subagents;
  const liveOutput = Math.max(0, liveSubagents.output_tokens);
  const liveInput = Math.max(0, liveSubagents.total_tokens - liveOutput);
  const inputTokens = liveInput + pruned.input_tokens;
  const cachedTokens = scorecard.subagent_cached_tokens + pruned.cached_input_tokens;
  const outputTokens = liveOutput + pruned.output_tokens;
  const netNewInput = liveSubagents.uncached_input_tokens + pruned.net_new_input_tokens;
  const tokensTotal = scorecard.subagent_tokens_total + prunedTokensTotal;
  const subagentTotal = inputTokens + outputTokens;
  const toolCalls = scorecard.subagent_tool_calls + pruned.tool_calls;
  const wallMs = scorecard.subagent_wall_ms + (pruned.wall_ms ?? 0);

  const mergeExec = (name: "dsh" | "claude" | "codex" | "agy") => {
    const live = scorecard.by_executor[name] ?? { tasks: 0, tokens: 0, token_share: 0 };
    const extra = pruned.by_executor?.[name];
    const tasks = live.tasks + (extra?.tasks ?? 0);
    const tokens = live.tokens + (extra?.tokens ?? 0);
    return {
      tasks,
      tokens,
      token_share: percent(tokens, tokensTotal),
    };
  };

  const combined = tokensTotal + scorecard.brain_context_tokens;
  return {
    ...scorecard,
    tasks_total: tasksTotal,
    tasks_completed: tasksCompleted,
    tasks_failed: tasksFailed,
    subagent_tokens_total: tokensTotal,
    subagent_cached_tokens: cachedTokens,
    subagent_cache_hit_rate:
      inputTokens > 0 ? roundHalfEven(cachedTokens / inputTokens, 4) : 0,
    subagent_tool_calls: toolCalls,
    subagent_wall_ms: wallMs,
    by_executor: {
      dsh: mergeExec("dsh"),
      claude: mergeExec("claude"),
      codex: mergeExec("codex"),
      agy: mergeExec("agy"),
    },
    offload_ratio: percent(tokensTotal, combined),
    estimated_brain_tokens_saved: netNewInput,
    comparison: {
      ...scorecard.comparison,
      subagents: {
        uncached_input_tokens: netNewInput,
        cached_tokens: cachedTokens,
        output_tokens: outputTokens,
        total_tokens: subagentTotal,
        cache_hit_rate:
          inputTokens > 0 ? roundHalfEven(cachedTokens / inputTokens, 4) : null,
        job_count: tasksTotal,
        tool_calls: toolCalls,
        has_data: tasksTotal > 0 && subagentTotal > 0,
      },
    },
    inputs: {
      ...scorecard.inputs,
      subagent_net_new_input_tokens: netNewInput,
    },
  };
}

function mergePrunedRollupIntoPulse(
  pulse: CockpitPulse,
  pruned: PrunedConversationRollup,
): CockpitPulse {
  const totalCount = pulse.total_count + pruned.job_count;
  const completedCount = pulse.completed_count + pruned.completed_count;
  const label =
    pulse.tone === "done" ? `本轮 ${completedCount} 项已完成` : pulse.label;
  return {
    ...pulse,
    label,
    completed_count: completedCount,
    total_count: totalCount,
  };
}

/** Build the unified, snake_case Native Cockpit snapshot. */
export function buildCockpitState(
  jobManager: JobManager,
  contextMonitor: ContextMonitor,
  options: BuildCockpitStateOptions = {},
): CockpitState {
  const projectRoot = options.projectRoot ?? options.project_root ?? null;
  const batchId = options.batchId ?? options.batch_id ?? null;
  const window = options.window ?? null;
  const explicitConversationId = normalizeConversationId(
    options.conversationId ?? options.conversation_id ?? null,
  );
  const rawHostConversationId = normalizeConversationId(
    options.hostConversationId ?? options.host_conversation_id ?? null,
  );
  // Host `_meta` is trusted only when its presence lock (when available)
  // proves it belongs to this window.
  const hostConversationId =
    rawHostConversationId &&
    !jobManager.conversationOwnedByThisWindow(rawHostConversationId)
      ? null
      : rawHostConversationId;
  const requestedConversationId = explicitConversationId ?? hostConversationId;
  const requestedScope = options.scope ?? null;
  // A batch/project cockpit read with an explicit project scope is a project
  // view, not an unbound side panel. A side-panel poll
  // with no conversation id stays honestly unbound.
  const explicitScope = options.conversationScope ?? null;
  const projectScoped =
    explicitScope?.mode !== "unbound" &&
    options.unbound !== true &&
    requestedConversationId === null &&
    (requestedScope === "project" ||
      (requestedScope === null && (projectRoot !== null || batchId !== null)));
  const unbound =
    explicitScope?.mode === "unbound" ||
    options.unbound === true ||
    (requestedConversationId === null && !projectScoped);
  const resolvedScope: PanelConversationScope = unbound
    ? { mode: "unbound" }
    : requestedConversationId
      ? { mode: "session", conversationId: requestedConversationId }
      : { mode: "auto" };
  const jobProject = unbound
    ? { root: null, name: null, updatedAt: 0 }
    : projectRootForConversation(jobManager, requestedConversationId as string);
  const supportsContextTelemetry =
    options.supportsContextTelemetry ??
    (contextMonitor.supportsContextTelemetry !== false);

  const discoverySnapshot = contextMonitor.snapshotWithWindows(
    resolvedScope,
    window,
    // An explicit conversation is read by id alone; a stale project hint must
    // never filter its transcript away. Unbound reads pass null projectRoot.
    unbound || requestedConversationId ? null : projectRoot,
    supportsContextTelemetry,
  );
  const primary = discoverySnapshot.primary as Dict;
  const conversations = Array.isArray(primary.conversations)
    ? (primary.conversations as Dict[])
    : [];
  const primaryContext = isDict(primary.context) ? primary.context : {};
  const conversationTitle =
    !unbound &&
    typeof primaryContext.title === "string" &&
    primaryContext.title.trim()
      ? primaryContext.title.trim()
      : null;
  const resolvedProjectRoot = unbound
    ? null
    : projectRoot ??
      jobProject.root ??
      (typeof primaryContext.active_project_root === "string" &&
      primaryContext.active_project_root.trim()
        ? primaryContext.active_project_root.trim()
        : null);
  const scope: "session" | "project" =
    unbound || requestedScope === "session"
      ? "session"
      : requestedScope === "project"
        ? "project"
        : projectRoot || batchId
          ? "project"
          : "session";

  const dashboard = jobManager.getDashboardState({
    limit: options.limit ?? 40,
    selectedJobId: options.selectedJobId ?? options.selected_job_id ?? null,
    batchId: scope === "session" ? null : batchId,
    projectRoot: unbound ? ALL_PROJECTS_ROOT : resolvedProjectRoot,
    scope,
    conversationScope: resolvedScope,
    unbound,
    conversationId: unbound ? null : requestedConversationId,
    conversationTitle,
    capabilities: options.capabilities ?? null,
  });
  if (unbound && isDict(dashboard.session)) {
    dashboard.session.conversation_id = null;
    dashboard.session.scoped = true;
    dashboard.session.title = null;
  }
  const jobs: Dict[] = Array.isArray(dashboard.jobs) ? dashboard.jobs : [];
  const allJobs: Dict[] = Array.isArray(dashboard.all_jobs)
    ? dashboard.all_jobs
    : jobs;
  const activeCount = allJobs.filter(
    (job) => statusText(job.status) === "running",
  ).length;
  const attention = attentionForJobs(allJobs, {
    stateDir: jobManager.stateDir,
    conversationId: unbound ? null : requestedConversationId,
    now: asNumber(dashboard.generated_at, jobManager.now()),
  });
  const attentionOpenCount = [...attention.values()].filter(
    (entry) => entry.active,
  ).length;
  const priority = priorityFor(allJobs, activeCount, attention);
  const pulse = pulseFor(allJobs, priority, attention);
  const activeProject = isDict(dashboard.active_project)
    ? dashboard.active_project
    : {};
  const resolvedRoot =
    typeof activeProject.project_root === "string"
      ? activeProject.project_root
      : null;
  const resolvedName =
    typeof activeProject.project_name === "string"
      ? activeProject.project_name
      : null;
  const focusBatchId =
    typeof dashboard.focus_batch_id === "string"
      ? dashboard.focus_batch_id
      : null;
  const rawCapabilities = isDict(options.capabilities)
    ? options.capabilities
    : isDict(dashboard.capabilities)
      ? dashboard.capabilities
      : getCachedEnvironmentCapabilities({
          stateDir: jobManager.stateDir,
          pluginRoot: jobManager.pluginRoot,
          env: jobManager.environment(),
        });
  const env = jobManager.environment();
  const dshTuiAvailable =
    typeof rawCapabilities.dsh_tui_available === "boolean"
      ? rawCapabilities.dsh_tui_available
      : hasDshTuiProfile({ env });
  const dashboardCapabilities: EnvironmentCapabilities = {
    dsh: rawCapabilities.dsh === true,
    claude: rawCapabilities.claude === true,
    codex: rawCapabilities.codex === true,
    agy: rawCapabilities.agy === true,
    agentapi: rawCapabilities.agentapi === true,
    dsh_tui_available: dshTuiAvailable,
    ...(Array.isArray(rawCapabilities.executors)
      ? { executors: rawCapabilities.executors }
      : {}),
  };
  const unifiedSettings = readUnifiedSettings(jobManager.stateDir, {
    pluginRoot: jobManager.pluginRoot,
    env: jobManager.environment(),
  });
  const settings: CockpitSettingsWire = { ...unifiedSettings };
  const defaultExecutor = asString(settings.default_executor, "dsh");
  const delegationGranularity = resolveGranularity(jobManager.stateDir, {
    env,
  });
  dashboard.default_executor = defaultExecutor;
  dashboard.delegation_granularity = delegationGranularity;
  if (isDict(dashboard.settings)) {
    dashboard.settings = {
      ...dashboard.settings,
      default_executor: defaultExecutor,
      delegation_granularity: delegationGranularity,
    };
  }
  const executors = executorStatusesFromCapabilities(
    rawCapabilities,
    defaultExecutor,
  );
  const sessionInfo = isDict(dashboard.session) ? dashboard.session : {};
  const scopedConversationId = unbound
    ? null
    : requestedConversationId ?? (asString(sessionInfo.conversation_id) || null);
  const allRollups = readRetentionRollups(jobManager.stateDir).conversations;
  const prunedRollup: PrunedConversationRollup | null =
    !unbound &&
    scope === "session" &&
    scopedConversationId &&
    Object.prototype.hasOwnProperty.call(allRollups, scopedConversationId)
      ? allRollups[scopedConversationId]
      : null;
  const effectivePulse =
    prunedRollup && prunedRollup.job_count > 0
      ? mergePrunedRollupIntoPulse(pulse, prunedRollup)
      : pulse;
  const context = cockpitContext(
    contextMonitor,
    resolvedRoot,
    window,
    scopedConversationId,
    jobs,
    discoverySnapshot,
  );
  pruneStalePendingCompletions(jobManager.stateDir, scopedConversationId);
  const pending: PendingCompletion[] = listPendingCompletions(
    jobManager.stateDir,
    scopedConversationId,
  );
  const mergedJobCounts = conversationJobCounts(jobManager);
  for (const [convId, rollup] of Object.entries(allRollups)) {
    if (convId === GLOBAL_ROLLUP_KEY || rollup.job_count <= 0) continue;
    mergedJobCounts.set(convId, (mergedJobCounts.get(convId) ?? 0) + rollup.job_count);
  }
  const recentSessions = recentSessionsFor(
    conversations,
    scopedConversationId,
    resolvedProjectRoot,
    mergedJobCounts,
    {
      allProjects: unbound || !resolvedProjectRoot,
      jobManager,
    },
  );
  const source: CockpitSessionSource = unbound
    ? "unbound"
    : explicitConversationId
      ? "explicit"
      : requestedConversationId
        ? "host"
        : scopedConversationId
          ? "monitor"
          : "none";
  const orchestrationState = readSessionOrchestrationState(
    scopedConversationId ?? "",
    jobManager.stateDir,
    jobManager.environment(),
  );
  const disabledSet = new Set<string>(settings.disabled_executors ?? []);
  const hasUsableExecutor = executors.some(
    (executor) => executor.available && !disabledSet.has(executor.name),
  );
  const orchestrationEnabled =
    disabledSet.size > 0 && !hasUsableExecutor
      ? false
      : orchestrationState.active;
  const session: CockpitSession = {
    conversation_id: scopedConversationId,
    title: unbound ? null : conversationTitle ?? (asString(sessionInfo.title) || null),
    scoped: true,
    source,
    // The side panel owns the user's explicit pin; backend `pinned` is
    // provenance only and never overrides the local toggle.
    pinned: false,
    unbound,
    opened_at: null,
    orchestration_enabled: orchestrationEnabled,
    orchestration_explicit: orchestrationState.explicit,
    recent_sessions: recentSessions,
  };
  if (isDict(context.settings)) {
    context.settings = { ...context.settings, ...settings };
  }
  const brainActivity: BrainActivityResult = supportsContextTelemetry
    ? detectBrainActivitySync({
        rpcResult: options.rpcBrainActive ?? null,
        stateDir: jobManager.stateDir,
        conversationId: scopedConversationId,
        antigravityDir: contextMonitor.antigravityDir,
        env: jobManager.environment(),
        now: asNumber(dashboard.generated_at, jobManager.now()),
      })
    : {
        brain_active: false,
        source: "none",
        reason: "context_telemetry_disabled",
      };
  const brain = computeBrainState({
    activity: brainActivity,
    active_subagents: activeCount,
    attention_open_count: attentionOpenCount,
    context_used_pct: asNumber(context.used_pct),
    context_warn_pct: DEFAULT_CONTEXT_WARN_PCT,
    context_critical_pct: DEFAULT_CONTEXT_CRITICAL_PCT,
    ttl_risk: context.ttl_risk === true,
    ttl_warning_enabled: DEFAULT_TTL_WARNING_ENABLED,
    pending_completions_count: pending.length,
  });
  const preserveNodeIds = new Set<string>();
  const selectedJobId = asString(options.selectedJobId ?? options.selected_job_id);
  if (selectedJobId) preserveNodeIds.add(selectedJobId);
  for (const item of pending) {
    if (typeof item.job_id === "string" && item.job_id.trim()) {
      preserveNodeIds.add(item.job_id.trim());
    }
  }
  const topology = topologyFor(
    jobs,
    focusBatchId,
    priority,
    effectivePulse,
    attention,
    brain,
    { dshTuiAvailable, preserveNodeIds },
  );
  const liveScorecard = sessionScorecardFor(
    allJobs,
    context,
    pending.length,
    asNumber(dashboard.generated_at, jobManager.now()),
  );
  const scorecard =
    prunedRollup && prunedRollup.job_count > 0
      ? mergePrunedRollupIntoScorecard(liveScorecard, prunedRollup)
      : liveScorecard;
  // Keep `dashboard.jobs` lean: every heavy field (files, diffs, excerpts,
  // steps) either already lives on `topology.nodes` or is fetched on demand via
  // `/api/tasks/:id/details`. In large session-scoped snapshots where older
  // settled topology nodes were compacted (attempts stripped), align
  // `dashboard.jobs` to the detailed (pinned + recent) chains while keeping
  // summary/scorecard totals across the full session and compact nodes in
  // `topology.nodes` for the Execution Graph.
  const detailedTopologyJobIds = new Set<string>();
  for (const node of topology.nodes) {
    if (node.id === "brain") continue;
    if (node.attempts.length === 0) continue;
    detailedTopologyJobIds.add(node.id);
    if (node.job_id) detailedTopologyJobIds.add(node.job_id);
    for (const attempt of node.attempts) {
      if (attempt.job_id) detailedTopologyJobIds.add(attempt.job_id);
    }
  }
  const hasSeparateAllJobs = Array.isArray(dashboard.all_jobs);
  const visibleDashboardJobs =
    !hasSeparateAllJobs && jobs.length > detailedTopologyJobIds.size && detailedTopologyJobIds.size > 0
      ? jobs.filter((job) => {
          const id = asString(job.job_id);
          const root = asString(job.root_job_id);
          return detailedTopologyJobIds.has(id) || (root !== "" && detailedTopologyJobIds.has(root));
        })
      : jobs;
  const slimDashboard: Dict = {
    ...dashboard,
    jobs: visibleDashboardJobs.map(slimCockpitDashboardJob),
    ...(hasSeparateAllJobs ? { all_jobs: allJobs.map(slimCockpitDashboardJob) } : {}),
  };
  let hasAnyJobs = allJobs.length > 0;
  if (!hasAnyJobs && typeof jobManager.loadAllMetas === "function") {
    try {
      hasAnyJobs = jobManager.loadAllMetas().length > 0;
    } catch {
      hasAnyJobs = false;
    }
  }
  if (!hasAnyJobs) {
    hasAnyJobs =
      hasAnyHistoricalJobs(jobManager.stateDir) ||
      Object.values(allRollups).some((entry) => entry.job_count > 0);
  }
  const onboardingState = readOnboardingState(jobManager.stateDir);
  const onboarding = {
    needed: isOnboardingNeeded(jobManager.stateDir, hasAnyJobs),
    completed_at: onboardingState.completed_at,
  };
  const update = getUpdateSnapshot({
    stateDir: jobManager.stateDir,
    pluginRoot: jobManager.pluginRoot,
    currentVersion: SERVER_VERSION,
    env,
    homeDir: env.HOME || env.USERPROFILE || undefined,
  });

  return {
    generated_at: asNumber(dashboard.generated_at, jobManager.now()),
    project_root: resolvedRoot,
    project_name: resolvedName,
    build_info: getBackendBuildInfo(),
    doctor: getCachedDoctor({
      stateDir: jobManager.stateDir,
      jobsDir: jobManager.jobsDir,
      worktreesDir: jobManager.worktreesDir,
      appDataDir: jobManager.appDataDir,
      env: jobManager.environment(),
      defaultExecutor,
    }),
    onboarding,
    update,
    capabilities: dashboardCapabilities,
    executors,
    settings,
    default_executor: defaultExecutor,
    delegation_granularity: delegationGranularity,
    lifecycle: priority,
    attention_open_count: attentionOpenCount,
    priority_state: priority,
    brain,
    pulse: effectivePulse,
    topology,
    context,
    dashboard: slimDashboard,
    session,
    pending_completions: pendingCompletionSummary(pending, {
      mode: DEFAULT_INTERJECTED_WAKE_MODE,
      graceSec: resolveInterjectedWakeGraceSec(env),
    }),
    pending_completions_count: pending.length,
    session_scorecard: scorecard,
  };
}
