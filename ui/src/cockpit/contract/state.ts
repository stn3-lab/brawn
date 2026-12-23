/**
 * Top-level cockpit payload normalization plus user-facing copy.
 */

import { hasDispatchExecutor } from "../../executorRegistry";
import { t } from "../../i18n";
import { emptyScorecard } from "../scorecardMath";
import { normalizeContext, normalizeLedger, normalizeUsage } from "./context";
import { readJob } from "./jobs";
import { lifecycleFor } from "./lifecycle";
import { hotspotFromPayload, progressFor, pulseFor } from "./pulse";
import {
  CANONICAL_EXECUTORS, bool, firstText, getBool, getNum, hasKeys, mapList,
  nn, normalizeGranularity, normalizeLifecycle, oneOf, oneOfNull, pick, posInt, rec, text,
} from "./schemas";
import type { Json } from "./schemas";
import { normalizePendingCompletions, normalizeScorecard, normalizeSession } from "./session";
import { normalizeBrain, normalizeExecutorStatuses, normalizeHostCapabilities, normalizeSettings } from "./settings";
import { normalizeTopology } from "./topology";
import type {
  CockpitBuildInfo, CockpitCapabilities, CockpitDoctorWire,
  CockpitSegmentKey, CockpitState, CockpitUpdate,
} from "./types";

const SQLITE_MODES = ["node:sqlite", "sqlite3-cli", "degraded"] as const;
const WAKE_STATUSES = ["ready", "degraded", "unavailable"] as const;
const INSTALL_SOURCES = ["marketplace", "dev_repo", "github"] as const;
const URGENCIES = ["critical", "normal"] as const;

function normalizeDoctor(value: unknown): CockpitDoctorWire | null {
  const raw = rec(value);
  const platform = text(raw, "platform");
  const nodeVersion = text(raw, "node_version");
  if (!platform && !nodeVersion) return null;
  const storage = rec(raw.storage);
  return {
    platform,
    arch: text(raw, "arch"),
    node_version: nodeVersion,
    git_available: getBool(raw, "git_available"),
    git_version: text(raw, "git_version") || null,
    sqlite_mode: oneOf(pick(raw, "sqlite_mode"), SQLITE_MODES, "degraded"),
    data_dir_writable: getBool(raw, "data_dir_writable"),
    wake_status: oneOf(pick(raw, "wake_status"), WAKE_STATUSES, "unavailable"),
    wake_detail: text(raw, "wake_detail"),
    default_executor: oneOfNull(pick(raw, "default_executor"), CANONICAL_EXECUTORS),
    executors: mapList(raw.executors, (entry) => {
      const item = rec(entry);
      const name = oneOfNull(item.name, CANONICAL_EXECUTORS);
      return name
        ? { name, available: getBool(item, "available"), version: text(item, "version") || null, path_redacted: text(item, "path_redacted") || null }
        : null;
    }),
    storage: { total_bytes: nn(storage, "total_bytes"), jobs_count: nn(storage, "jobs_count"), orphan_worktrees_count: nn(storage, "orphan_worktrees_count") },
    checked_at: text(raw, "checked_at"),
  };
}

export function normalizeUpdate(value: unknown): CockpitUpdate | null {
  const raw = rec(value);
  if (!hasKeys(raw)) return null;
  return {
    currentVersion: text(raw, "current_version"),
    latestVersion: text(raw, "latest_version") || null,
    available: getBool(raw, "available"),
    urgency: oneOf(raw.urgency, URGENCIES, "normal"),
    summary: text(raw, "summary") || null,
    releaseUrl: text(raw, "release_url") || null,
    checkedAt: posInt(pick(raw, "checked_at")),
    installSource: oneOf(pick(raw, "install_source"), INSTALL_SOURCES, "github"),
    canSelfUpgrade: getBool(raw, "can_self_upgrade"),
    dismissed: getBool(raw, "dismissed"),
    marketplaceId: text(raw, "marketplace_id") || null,
    marketplaceUrl: text(raw, "marketplace_url") || null,
    upgradeCommand: text(raw, "upgrade_command"),
  };
}

function normalizeBuildInfo(value: unknown): CockpitBuildInfo | null {
  const raw = rec(value);
  const version = text(raw, "version");
  const gitSha = text(raw, "git_sha");
  const builtAt = text(raw, "built_at");
  const buildId = text(raw, "build_id");
  return version || gitSha || builtAt || buildId ? { version, gitSha, builtAt, buildId } : null;
}

export function normalizeCockpitState(raw: unknown): CockpitState {
  const root = rec(raw);
  const nested = rec(pick(root, "dashboard_state", "dashboard", "state", "data"));
  const source: Json = hasKeys(nested) ? { ...nested, ...root } : root;
  const jobs = mapList(pick(source, "jobs", "tasks", "workers"), readJob);
  const topology = rec(pick(source, "topology", "topology_state"));
  const scopeBatchId = text(source, "focus_batch_id") || text(topology, "batch_id");
  for (const job of jobs) if (!job.batchId) job.batchId = scopeBatchId;

  const priority = rec(pick(source, "priority_state"));
  const lifecycle =
    normalizeLifecycle(pick(source, "priority_state")) ??
    normalizeLifecycle(pick(priority, "lifecycle", "state", "tone", "level")) ??
    normalizeLifecycle(pick(source, "lifecycle", "status")) ??
    lifecycleFor(jobs);

  const { nodes, edges } = normalizeTopology(topology, jobs, lifecycle);
  const computedPulse = pulseFor(lifecycle, jobs, nodes);
  const contextRaw = rec(pick(source, "context", "context_breakdown"));
  const context = normalizeContext(contextRaw, source, jobs);
  const pendingCompletions = normalizePendingCompletions(source);
  const pendingCompletionsCount = Math.max(0, getNum(source, "pending_completions_count") ?? pendingCompletions.length);
  const settings = normalizeSettings(source, context);
  const openNodeAttention = nodes.filter((n) => n.attention.active).length;
  const rawAttentionCount = getNum(source, "attention_open_count");
  const executors = normalizeExecutorStatuses(source.executors, text(source, "default_executor") || settings.defaultExecutor);
  const capsRaw = rec(source.capabilities);
  const hasCaps = hasKeys(capsRaw);
  const capabilities: CockpitCapabilities = {
    dsh: hasCaps ? getBool(capsRaw, "dsh") : true,
    claude: hasCaps ? getBool(capsRaw, "claude") : true,
    codex: hasCaps ? getBool(capsRaw, "codex") : true,
    agy: hasCaps ? getBool(capsRaw, "agy") : false,
    agentapi: hasCaps ? getBool(capsRaw, "agentapi") : true,
  };
  const rawDshTui = pick(capsRaw, "dsh_tui_available");
  const dshTui = typeof rawDshTui === "boolean" ? rawDshTui : executors.find((e) => e.name === "dsh")?.nativeOpenSupported;
  if (typeof dshTui === "boolean") {
    for (const exec of executors) if (exec.name === "dsh" && exec.nativeOpenSupported === undefined) exec.nativeOpenSupported = dshTui;
    for (const node of nodes) if (node.id !== "brain" && node.vendor === "dsh" && node.nativeOpenSupported === undefined) node.nativeOpenSupported = dshTui;
  }
  const hostCapabilities = normalizeHostCapabilities(pick(source, "host_capabilities"));
  const onboardingRaw = rec(source.onboarding);

  return {
    lifecycle,
    pulseText: computedPulse.text,
    pulseTip: computedPulse.tip,
    granularity: normalizeGranularity(pick(source, "delegation_granularity", "granularity")),
    projectName: text(rec(pick(source, "active_project", "project")), "project_name") || text(source, "project_name") || t("cockpit.currentProject"),
    progress: firstText(source.progress, progressFor(lifecycle, nodes)),
    capabilities,
    nodes,
    edges,
    hotspot: hotspotFromPayload(rec(pick(source, "pulse", "priority_pulse")), jobs, nodes),
    context,
    ledger: normalizeLedger(source, jobs, context),
    usage: normalizeUsage(source, contextRaw, jobs),
    degraded: bool(pick(source, "degraded", "offline")),
    session: normalizeSession(source, context),
    pendingCompletions,
    pendingCompletionsCount,
    scorecard: normalizeScorecard(source, jobs, context, pendingCompletionsCount),
    brain: normalizeBrain(source, {
      lifecycle,
      activeSubagents: nodes.filter((n) => n.id !== "brain" && n.tone === "run").length,
      usedPct: context.usedPct,
      warnPct: context.warnPct,
      ttlRisk: context.ttlRisk,
      pendingCount: pendingCompletionsCount,
      attentionOpenCount: Math.max(rawAttentionCount ?? 0, openNodeAttention),
    }),
    settings,
    buildInfo: normalizeBuildInfo(pick(source, "build_info")),
    doctor: normalizeDoctor(source.doctor),
    onboarding: { needed: getBool(onboardingRaw, "needed"), completedAt: posInt(pick(onboardingRaw, "completed_at")) },
    update: normalizeUpdate(source.update),
    ...(hostCapabilities ? { hostCapabilities } : {}),
    executors,
    attentionOpenCount: Math.max(0, rawAttentionCount ?? openNodeAttention),
    projectRoot: text(source, "project_root") || context.activeProjectRoot,
  };
}

export const standaloneReadinessHint = (state: Pick<CockpitState, "lifecycle" | "capabilities">): string | null =>
  state.lifecycle === "idle" && !hasDispatchExecutor(state.capabilities) ? t("cockpit.standalone") : null;

export const TAKEOVER_LABEL = t("cockpit.takeoverLabel");
export const TAKEOVER_TITLE = t("cockpit.takeoverTitle");

export const COCKPIT_SEGMENT_LABELS: Record<CockpitSegmentKey, string> = {
  system: t("cockpit.system"),
  tools: t("cockpit.tools"),
  mcp: t("cockpit.mcp"),
  rules: t("cockpit.rules"),
  history: t("cockpit.history"),
};

function emptyContext(): CockpitState["context"] {
  return {
    conversationId: "",
    hasData: false,
    tokens: 0,
    windowLimit: 512_000,
    usedPct: 0,
    warnLine: 150_000,
    reservePct: 5,
    cacheHit: null,
    cacheDrop: false,
    latestColdStart: false,
    ttlRisk: false,
    ttlLeftSec: 0,
    idleSec: null,
    segments: [],
    turns: [],
    turnSource: "none",
    compactAt: null,
    compactionCount: 0,
    settings: {},
    totalUsedTokens: 0,
    buckets: [],
    turnSummary: {},
    ttlWarningEnabled: true,
    ttlWindowSec: 300,
    ttlRemainingSec: 0,
    warnPct: 60,
    criticalPct: 80,
    activeProjectRoot: "",
    sessionUsage: {
      totalTokens: 0,
      cachedTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheHitRate: null,
      calls: 0,
      hasData: false,
    },
    mainSessionUsage: {
      totalTokens: 0,
      cachedTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheHitRate: null,
      calls: 0,
      hasData: false,
    },
  };
}

export function emptyState(): CockpitState {
  return {
    lifecycle: "idle",
    pulseText: t("live.idle"),
    pulseTip: "",
    granularity: "balanced",
    projectName: "",
    progress: "",
    capabilities: { dsh: true, claude: true, codex: true, agy: false, agentapi: true },
    nodes: [],
    edges: [],
    hotspot: null,
    context: emptyContext(),
    ledger: {
      brainTokens: null,
      brainTurns: null,
      localTokens: 0,
      localTurns: 0,
      localCost: null,
      offloadPct: null,
      savedTokens: null,
      savedNote: "",
    },
    usage: { fiveHour: { tokens: 0, cost: null }, sinceReset: { tokens: 0, cost: null } },
    degraded: true,
    session: {
      conversationId: "",
      title: "",
      scoped: false,
      source: "none",
      pinned: false,
      unbound: false,
      openedAt: null,
      recentSessions: [],
    },
    pendingCompletions: [],
    pendingCompletionsCount: 0,
    scorecard: emptyScorecard(),
    brain: {
      state: "idle",
      brain_active: false,
      brainActive: false,
      subagent_active: false,
      subagentActive: false,
      active_subagents: 0,
      activeSubagents: 0,
      source: "idle",
      reason: null,
      cache_ttl_alert: false,
      health_summary: {
        context_used_pct: 0,
        context_warn_pct: 60,
        context_critical_pct: 80,
        cache_ttl_alert: false,
        cache_ttl_warning_enabled: true,
        active_subagents: 0,
        attention_open_count: 0,
        pending_completions_count: 0,
      },
    },
    settings: {
      sessionActivationMode: "opt_in",
      delegationGranularity: "balanced",
      defaultExecutor: "dsh",
      disabledExecutors: [],
      strictDelegate: true,
      pollGuardEnabled: true,
      contextWarnPct: 60,
      contextCriticalPct: 80,
      ttlWarningEnabled: true,
      ttlWarningMinutes: 5,
      language: "auto",
      theme: "auto",
      sidebarTitleStatus: true,
      sidebarTitleStyle: "emoji",
      dshReasoningEffort: "inherit",
      dshExplorerReasoningEffort: "inherit",
      autoOpenPanel: true,
      updateCheckEnabled: true,
      envOverrides: {},
    },
    executors: [],
    attentionOpenCount: 0,
    projectRoot: "",
    buildInfo: null,
    doctor: null,
    onboarding: {
      needed: false,
      completedAt: null,
    },
    update: null,
  };
}
