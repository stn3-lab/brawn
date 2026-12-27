/**
 * Top-level cockpit payload hydration and empty first-paint defaults.
 */

import { t } from "../../i18n";
import { emptyScorecard } from "../scorecardMath";
import {
  arr, camelObj, clamp, clampContextThresholds, CONTEXT_WARN_MAX, CONTEXT_WARN_MIN,
  nn, num, obj, str, toPct, toStamp, type Dict,
} from "./lifecycle";
import {
  normalizeBrain,
  normalizeExecutorStatuses,
  normalizeHostCapabilities,
  normalizeHostId,
  normalizeSettings,
} from "./settings";
import { deriveLifecycleFromJobs, normalizeTopology } from "./topology";
import type {
  CockpitBuildInfo, CockpitCapabilities, CockpitComparisonMain, CockpitComparisonSubagents,
  CockpitContext, CockpitContextBucket, CockpitDoctorWire, CockpitGranularity, CockpitLifecycle,
  CockpitPendingAutoReturnStatus, CockpitPendingCompletion, CockpitRecentSession, CockpitSession,
  CockpitSessionScorecard, CockpitSessionScorecardExecutor, CockpitSessionSource, CockpitState,
  CockpitUpdate, ExecutorName,
} from "./types";

const LIFECYCLES = new Set<CockpitLifecycle>(["tripped", "warn", "running", "done", "idle"]);
const SESSION_SOURCES = new Set<CockpitSessionSource>(["explicit", "host", "hook_active", "monitor", "bound", "unbound", "none"]);
const AUTO_RETURN = new Set<CockpitPendingAutoReturnStatus>(["counting_down", "waiting_idle", "manual_held", "manual_mode", "manual_topic_switched", "manual_paused"]);
const HOLD_REASONS = new Set(["user_held", "topic_switched", "manual_mode", "orchestration_paused"] as const);
const EMPTY_MAIN: CockpitComparisonMain = {
  totalTokens: 0, cachedTokens: 0, uncachedInputTokens: 0, outputTokens: 0, cacheHitRate: null, calls: 0, hasData: false,
};

function isNormalizedState(raw: unknown): raw is CockpitState {
  const r = obj(raw);
  return typeof r.lifecycle === "string" && Array.isArray(r.nodes) && "brainActive" in obj(r.brain) && "tasksTotal" in obj(r.scorecard);
}

export function normalizeUpdate(value: unknown): CockpitUpdate | null {
  const u = camelObj<CockpitUpdate>(value);
  if (Object.keys(u).length === 0) return null;
  const checkedAt = num(u.checkedAt);
  return {
    currentVersion: str(u.currentVersion), latestVersion: str(u.latestVersion) || null,
    available: u.available === true, urgency: u.urgency === "critical" ? "critical" : "normal",
    summary: str(u.summary) || null, releaseUrl: str(u.releaseUrl) || null,
    checkedAt: checkedAt !== null && checkedAt > 0 ? Math.trunc(checkedAt) : null,
    installSource: u.installSource === "marketplace" || u.installSource === "dev_repo" ? u.installSource : "github",
    canSelfUpgrade: u.canSelfUpgrade === true, dismissed: u.dismissed === true,
    marketplaceId: str(u.marketplaceId) || null, marketplaceUrl: str(u.marketplaceUrl) || null,
    upgradeCommand: str(u.upgradeCommand),
  };
}

function readComparison(value: unknown) {
  const c = camelObj<CockpitComparisonMain & CockpitComparisonSubagents>(value);
  const total = nn(c.totalTokens), cached = nn(c.cachedTokens);
  const uncached = Math.max(0, num(c.uncachedInputTokens) ?? Math.max(0, total - cached));
  const output = Math.max(0, num(c.outputTokens) ?? Math.max(0, total - cached - uncached));
  const inputTotal = cached + uncached;
  return {
    totalTokens: total || cached + uncached + output, cachedTokens: cached,
    uncachedInputTokens: uncached, outputTokens: output,
    cacheHitRate: toPct(c.cacheHitRate) ?? (inputTotal > 0 ? (cached / inputTotal) * 100 : null),
    calls: nn(c.calls), jobCount: nn(c.jobCount), toolCalls: nn(c.toolCalls),
    hasData: c.hasData === true || total > 0,
  };
}

const readMain = (v: unknown): CockpitComparisonMain => {
  const { jobCount: _, toolCalls: __, ...main } = readComparison(v);
  return { ...main, hasData: main.hasData || main.calls > 0 };
};
const readSubagents = (v: unknown): CockpitComparisonSubagents => {
  const { calls: _, ...sub } = readComparison(v);
  return sub;
};

function normalizeContext(contextRaw: unknown, source: Dict, hasJobs: boolean): CockpitContext {
  const ctx = obj(contextRaw);
  const windowLimit = Math.max(1, num(ctx.window_limit) ?? 512_000);
  const tokens = nn(ctx.total_used_tokens ?? ctx.total_tokens);
  const idleSec = num(ctx.idle_sec);
  const ttlWindowSec = Math.max(60, num(ctx.ttl_window_sec) ?? 300);
  const { warn: warnPct, critical: criticalPct } = clampContextThresholds(clamp(num(ctx.warn_pct) ?? 60, CONTEXT_WARN_MIN, CONTEXT_WARN_MAX), num(ctx.critical_pct) ?? 80);
  const buckets: CockpitContextBucket[] = arr(ctx.buckets)
    .map((entry): CockpitContextBucket | null => {
      const b = obj(entry), key = str(b.key), label = str(b.label) || key;
      return key || label ? { key: key || label, label: label || key, tokens: nn(b.tokens), pct: clamp(num(b.pct) ?? 0, 0, 100), kind: str(b.kind) || "bucket" } : null;
    })
    .filter((b): b is CockpitContextBucket => b !== null);
  const mainSessionUsage = readMain(ctx.main_session_usage ?? ctx.session_usage);
  const sessionUsage = readMain(ctx.session_usage);
  return {
    conversationId: str(ctx.conversation_id), hasData: tokens > 0 || buckets.length > 0 || hasJobs,
    tokens, totalUsedTokens: Math.max(0, num(ctx.total_used_tokens) ?? tokens), windowLimit,
    usedPct: clamp(num(ctx.used_pct) ?? (tokens / windowLimit) * 100, 0, 100), warnPct, criticalPct,
    ttlRisk: ctx.ttl_risk === true || source.ttl_risk === true,
    ttlWarningEnabled: typeof ctx.ttl_warning_enabled === "boolean" ? ctx.ttl_warning_enabled : true,
    ttlWindowSec, ttlRemainingSec: Math.max(0, num(ctx.ttl_remaining_sec) ?? (idleSec === null ? 0 : ttlWindowSec - idleSec)),
    idleSec, buckets, activeProjectRoot: str(ctx.active_project_root),
    sessionUsage: sessionUsage.hasData ? sessionUsage : mainSessionUsage, mainSessionUsage,
  };
}

function normalizeSession(source: Dict, context: CockpitContext): CockpitSession {
  const s = obj(source.session);
  const resolvedSource: CockpitSessionSource = SESSION_SOURCES.has(s.source as CockpitSessionSource) ? (s.source as CockpitSessionSource) : "none";
  const unbound = s.unbound === true || resolvedSource === "unbound";
  const recentSessions: CockpitRecentSession[] = arr(s.recent_sessions).slice(0, 20)
    .map((entry): CockpitRecentSession | null => {
      const r = obj(entry), id = str(r.conversation_id ?? r.id);
      const hostId = normalizeHostId(str(r.host_id ?? r.hostId)) || undefined;
      return id ? {
        conversationId: id, title: str(r.title) || id.slice(0, 8), updatedAt: toStamp(r.updated_at) ?? 0,
        jobCount: nn(r.job_count), active: r.active === true, projectRoot: str(r.project_root),
        projectName: str(r.project_name), ...(hostId ? { hostId } : {}),
        runningCount: nn(r.running_count), attentionCount: nn(r.attention_count),
      } : null;
    })
    .filter((item): item is CockpitRecentSession => item !== null);
  return {
    conversationId: unbound ? "" : str(s.conversation_id) || context.conversationId,
    title: unbound ? "" : str(s.title) || str(obj(source.context).title),
    scoped: s.scoped === true, source: resolvedSource, pinned: !unbound && s.pinned === true,
    unbound, openedAt: unbound ? toStamp(s.opened_at) : null,
    ...(typeof s.orchestration_enabled === "boolean" ? { orchestrationEnabled: s.orchestration_enabled } : {}),
    ...(typeof s.orchestration_explicit === "boolean" || s.orchestration_explicit === null ? { orchestrationExplicit: s.orchestration_explicit } : {}),
    recentSessions,
  };
}

function normalizePendingCompletions(source: Dict): CockpitPendingCompletion[] {
  return arr(source.pending_completions)
    .map((entry): CockpitPendingCompletion | null => {
      const r = obj(entry), jobId = str(r.job_id ?? r.id);
      if (!jobId) return null;
      const holdManual = r.hold_manual === true;
      const holdReason = HOLD_REASONS.has(r.hold_reason as never) ? (r.hold_reason as CockpitPendingCompletion["holdReason"]) : null;
      const rawStatus = r.auto_return_status as CockpitPendingAutoReturnStatus;
      const autoReturnStatus: CockpitPendingAutoReturnStatus = AUTO_RETURN.has(rawStatus)
        ? rawStatus
        : holdManual && holdReason === "topic_switched" ? "manual_topic_switched"
          : holdManual && holdReason === "orchestration_paused" ? "manual_paused" : "manual_held";
      const autoReturnAt = num(r.auto_return_at);
      return {
        id: str(r.id) || jobId, jobId, title: str(r.task_title ?? r.title) || t("cockpit.completedTask"),
        executor: str(r.executor), completedAt: num(r.completed_at ?? r.finished_at), wakeDeferredAt: num(r.wake_deferred_at),
        autoReturnStatus, autoReturnAt: autoReturnStatus === "counting_down" && autoReturnAt !== null ? autoReturnAt : null,
        graceSec: Math.round(clamp(num(r.grace_sec) ?? 15, 0, 300)), holdManual, holdReason,
      };
    })
    .filter((item): item is CockpitPendingCompletion => item !== null);
}

function normalizeScorecard(source: Dict, jobs: readonly Dict[], context: CockpitContext, pendingCount: number): CockpitSessionScorecard {
  const raw = obj(source.session_scorecard ?? source.scorecard), empty = emptyScorecard();
  if (Object.keys(raw).length === 0) {
    let tokens = 0, cached = 0, input = 0, output = 0, netNew = 0, toolCalls = 0;
    for (const j of jobs) {
      const tel = obj(j.telemetry);
      tokens += nn(tel.total_tokens); cached += nn(tel.cached_input_tokens); input += nn(tel.input_tokens);
      output += nn(tel.output_tokens); netNew += nn(tel.net_new_input_tokens); toolCalls += nn(tel.tool_calls);
    }
    return {
      ...empty, tasksTotal: jobs.length, subagentTokensTotal: tokens, subagentCachedTokens: cached, subagentToolCalls: toolCalls,
      brainContextTokens: context.tokens, brainContextLimit: context.windowLimit, brainUsedPct: context.usedPct, pendingCompletionsCount: pendingCount,
      comparison: {
        // Never fabricate a main-session row from subagent telemetry.
        main: context.mainSessionUsage.hasData ? { ...context.mainSessionUsage } : { ...EMPTY_MAIN },
        subagents: {
          totalTokens: tokens, cachedTokens: cached, uncachedInputTokens: netNew || Math.max(0, input - cached),
          outputTokens: output || Math.max(0, tokens - input),
          cacheHitRate: input > 0 ? Math.round((cached / input) * 10_000) / 100 : null,
          jobCount: jobs.length, toolCalls, hasData: jobs.length > 0 && tokens > 0,
        },
      },
    };
  }
  const byExecRaw = obj(raw.by_executor), comp = obj(raw.comparison);
  const execRow = (name: ExecutorName): CockpitSessionScorecardExecutor => {
    const e = obj(byExecRaw[name]);
    return { tasks: nn(e.tasks), tokens: nn(e.tokens), tokenShare: toPct(e.token_share) ?? 0 };
  };
  return {
    ...empty, ...camelObj<CockpitSessionScorecard>(raw),
    subagentCacheHitRate: toPct(raw.subagent_cache_hit_rate) ?? 0,
    byExecutor: { dsh: execRow("dsh"), claude: execRow("claude"), codex: execRow("codex"), agy: execRow("agy") },
    brainContextTokens: nn(raw.brain_context_tokens ?? context.tokens),
    brainContextLimit: num(raw.brain_context_limit) || context.windowLimit,
    brainUsedPct: clamp(num(raw.brain_used_pct) ?? context.usedPct, 0, 100),
    offloadRatio: clamp(num(raw.offload_ratio) ?? 0, 0, 100),
    pendingCompletionsCount: nn(raw.pending_completions_count ?? pendingCount),
    comparison: {
      main: Object.keys(obj(comp.main)).length > 0 ? readMain(comp.main) : context.mainSessionUsage,
      subagents: Object.keys(obj(comp.subagents)).length > 0 ? readSubagents(comp.subagents) : empty.comparison.subagents,
    },
  };
}

export function normalizeCockpitState(raw: unknown): CockpitState {
  if (isNormalizedState(raw)) return raw;
  const root = obj(raw), nested = obj(root.dashboard_state ?? root.dashboard ?? root.state ?? root.data);
  const source: Dict = Object.keys(nested).length > 0 ? { ...nested, ...root } : root;
  const topology = obj(source.topology), scopeBatchId = str(source.focus_batch_id) || str(topology.batch_id);
  const jobs = arr(source.jobs).map((j) => { const r = obj(j); return scopeBatchId && !r.batch_id ? { ...r, batch_id: scopeBatchId } : r; });
  const rawLife = str(source.priority_state ?? source.lifecycle).toLowerCase() as CockpitLifecycle;
  const lifecycle: CockpitLifecycle = LIFECYCLES.has(rawLife) ? rawLife : deriveLifecycleFromJobs(jobs);
  const rawHostId = str(source.host_id ?? source.hostId ?? source.host_adapter ?? source.hostAdapter);
  const hostId = normalizeHostId(rawHostId) || undefined;
  const hostAdapter =
    str(source.host_adapter ?? source.hostAdapter ?? source.host_id ?? source.hostId) || undefined;
  const brainProvider = str(obj(source.brain ?? source.brain_state).provider) || hostId || hostAdapter;
  const { nodes, edges } = normalizeTopology(topology, jobs, lifecycle, { brainProvider });
  const context = normalizeContext(source.context, source, jobs.length > 0);
  const pendingCompletions = normalizePendingCompletions(source);
  const pendingCompletionsCount = Math.max(0, num(source.pending_completions_count) ?? pendingCompletions.length);
  const settings = normalizeSettings(source, context);
  const executors = normalizeExecutorStatuses(source.executors, str(source.default_executor) || settings.defaultExecutor);

  const capsRaw = obj(source.capabilities), hasCaps = Object.keys(capsRaw).length > 0;
  const capabilities: CockpitCapabilities = {
    dsh: hasCaps ? capsRaw.dsh === true : true, claude: hasCaps ? capsRaw.claude === true : true,
    codex: hasCaps ? capsRaw.codex === true : true, agy: hasCaps ? capsRaw.agy === true : false,
    agentapi: hasCaps ? capsRaw.agentapi === true : true,
  };
  const dshTui = typeof capsRaw.dsh_tui_available === "boolean" ? capsRaw.dsh_tui_available : executors.find((e) => e.name === "dsh")?.nativeOpenSupported;
  if (typeof dshTui === "boolean") {
    for (const exec of executors) if (exec.name === "dsh" && exec.nativeOpenSupported === undefined) exec.nativeOpenSupported = dshTui;
    for (const node of nodes) if (node.id !== "brain" && node.vendor === "dsh" && node.nativeOpenSupported === undefined) node.nativeOpenSupported = dshTui;
  }

  const openNodeAttention = nodes.filter((n) => n.attention.active).length;
  const rawAttentionCount = num(source.attention_open_count);
  const hostCapabilities = normalizeHostCapabilities(
    source.host_capabilities ?? source.hostCapabilities,
    hostId,
  );
  const onboardingRaw = obj(source.onboarding), completedAt = num(onboardingRaw.completed_at);
  const doctorRaw = obj(source.doctor);
  const b = camelObj<CockpitBuildInfo>(source.build_info ?? source.buildInfo);
  const buildInfo: CockpitBuildInfo | null =
    str(b.version) || str(b.gitSha) || str(b.builtAt) || str(b.buildId)
      ? { version: str(b.version), gitSha: str(b.gitSha), builtAt: str(b.builtAt), buildId: str(b.buildId) } : null;
  const rawGran = str(source.delegation_granularity ?? source.granularity).toLowerCase();

  return {
    lifecycle, granularity: rawGran === "coarse" || rawGran === "fine" ? (rawGran as CockpitGranularity) : "balanced",
    projectName: str(obj(source.active_project).project_name) || str(source.project_name) || t("cockpit.currentProject"),
    ...(hostId ? { hostId } : {}),
    ...(hostAdapter ? { hostAdapter } : {}),
    capabilities, nodes, edges, context,
    degraded: source.degraded === true || source.offline === true,
    session: normalizeSession(source, context), pendingCompletions, pendingCompletionsCount,
    scorecard: normalizeScorecard(source, jobs, context, pendingCompletionsCount),
    brain: normalizeBrain(source, {
      lifecycle, activeSubagents: nodes.filter((n) => n.id !== "brain" && n.tone === "run").length,
      usedPct: context.usedPct, warnPct: context.warnPct, criticalPct: context.criticalPct, ttlRisk: context.ttlRisk,
      pendingCount: pendingCompletionsCount, attentionOpenCount: Math.max(rawAttentionCount ?? 0, openNodeAttention),
    }),
    settings, buildInfo,
    doctor: str(doctorRaw.platform) || str(doctorRaw.node_version) ? (doctorRaw as unknown as CockpitDoctorWire) : null,
    onboarding: { needed: onboardingRaw.needed === true, completedAt: completedAt !== null && completedAt > 0 ? Math.trunc(completedAt) : null },
    update: normalizeUpdate(source.update),
    ...(hostCapabilities ? { hostCapabilities } : {}),
    executors,
    attentionOpenCount: Math.max(0, rawAttentionCount ?? openNodeAttention),
    projectRoot: str(source.project_root) || context.activeProjectRoot,
  };
}

export function emptyState(): CockpitState {
  const base = normalizeCockpitState({ degraded: true });
  return {
    ...base,
    projectName: "",
    settings: {
      ...base.settings,
      delegationGranularity: "balanced", strictDelegate: true, pollGuardEnabled: true,
      contextWarnPct: 60, contextCriticalPct: 80, ttlWarningEnabled: true, ttlWarningMinutes: 5,
      theme: "auto", sidebarTitleStyle: "emoji", dshReasoningEffort: "inherit",
      dshExplorerReasoningEffort: "inherit", autoOpenPanel: true, updateCheckEnabled: true,
    },
  };
}
