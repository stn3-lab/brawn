/**
 * Top-level cockpit payload normalization plus user-facing copy.
 *
 * Accepts the unified `CockpitState` JSON and the `DashboardState` fallback,
 * then emits the single user-facing shape every view consumes. The
 * takeover/segment labels and standalone readiness hint live here too, since
 * they read i18n at load and are consumed alongside the normalized state.
 */

import { normalizeContext, normalizeLedger, normalizeUsage } from "./context";
import { readJob } from "./jobs";
import type { JobView } from "./jobs";
import { lifecycleFor } from "./lifecycle";
import { hotspotFromPayload, progressFor, pulseFor } from "./pulse";
import { arr, bool, firstText, normalizeGranularity, normalizeLifecycle, num, pick, rec, str } from "./schemas";
import type { Json } from "./schemas";
import { normalizePendingCompletions, normalizeScorecard, normalizeSession } from "./session";
import { normalizeBrain, normalizeExecutorStatuses, normalizeHostCapabilities, normalizeSettings } from "./settings";
import { buildNodes, edgesForNodes, foldTopologyNodes, readTopologyNodes } from "./topology";
import type { CockpitBuildInfo, CockpitCapabilities, CockpitDoctorWire, CockpitEdge, CockpitOnboarding, CockpitSegmentKey, CockpitState, CockpitTone, CockpitUpdate } from "./types";
import { hasDispatchExecutor } from "../../executorRegistry";
import { t } from "../../i18n";

function normalizeDoctor(value: unknown): CockpitDoctorWire | null {
  const raw = rec(value);
  if (Object.keys(raw).length === 0) return null;
  const storage = rec(pick(raw, "storage"));
  const sqliteRaw = str(pick(raw, "sqlite_mode", "sqliteMode"));
  const sqliteMode =
    sqliteRaw === "node:sqlite" || sqliteRaw === "sqlite3-cli" || sqliteRaw === "degraded"
      ? sqliteRaw
      : "degraded";
  const wakeRaw = str(pick(raw, "wake_status", "wakeStatus"));
  const wakeStatus =
    wakeRaw === "ready" || wakeRaw === "degraded" || wakeRaw === "unavailable"
      ? wakeRaw
      : "unavailable";
  const defaultRaw = str(pick(raw, "default_executor", "defaultExecutor")).toLowerCase();
  const defaultExecutor =
    defaultRaw === "dsh" || defaultRaw === "claude" || defaultRaw === "codex" || defaultRaw === "agy"
      ? defaultRaw
      : null;
  const executors = arr(pick(raw, "executors"))
    .map((entry): CockpitDoctorWire["executors"][number] | null => {
      const item = rec(entry);
      const name = str(pick(item, "name")).toLowerCase();
      if (name !== "dsh" && name !== "claude" && name !== "codex" && name !== "agy") return null;
      const version = firstText(pick(item, "version"));
      const pathRedacted = firstText(pick(item, "path_redacted", "pathRedacted"));
      return {
        name,
        available: bool(pick(item, "available")),
        version: version || null,
        path_redacted: pathRedacted || null,
      };
    })
    .filter((executor): executor is CockpitDoctorWire["executors"][number] => executor !== null);
  const platform = str(pick(raw, "platform"));
  const nodeVersion = str(pick(raw, "node_version", "nodeVersion"));
  if (!platform && !nodeVersion) return null;
  const totalBytes = Math.max(0, num(pick(storage, "total_bytes", "totalBytes")) ?? 0);
  return {
    platform,
    arch: str(pick(raw, "arch")),
    node_version: nodeVersion,
    git_available: bool(pick(raw, "git_available", "gitAvailable")),
    git_version: firstText(pick(raw, "git_version", "gitVersion")) || null,
    sqlite_mode: sqliteMode,
    data_dir_writable: bool(pick(raw, "data_dir_writable", "dataDirWritable")),
    wake_status: wakeStatus,
    wake_detail: str(pick(raw, "wake_detail", "wakeDetail")),
    default_executor: defaultExecutor,
    executors,
    storage: {
      total_bytes: totalBytes,
      jobs_count: Math.max(0, num(pick(storage, "jobs_count", "jobsCount")) ?? 0),
      orphan_worktrees_count: Math.max(
        0,
        num(pick(storage, "orphan_worktrees_count", "orphanWorktreesCount")) ?? 0,
      ),
    },
    checked_at: str(pick(raw, "checked_at", "checkedAt")),
  };
}

function normalizeOnboarding(value: unknown): CockpitOnboarding {
  const raw = rec(value);
  const completedRaw = num(pick(raw, "completed_at", "completedAt"));
  return {
    needed: bool(pick(raw, "needed")),
    completedAt: completedRaw !== null && completedRaw > 0 ? Math.trunc(completedRaw) : null,
    legacyGeminironDetected: bool(
      pick(raw, "legacy_geminiron_detected", "legacyGeminironDetected"),
    ),
  };
}

export function normalizeUpdate(value: unknown): CockpitUpdate | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = rec(value);
  if (Object.keys(raw).length === 0) return null;
  const currentVersion = str(pick(raw, "current_version", "currentVersion"));
  const installRaw = str(pick(raw, "install_source", "installSource")).toLowerCase();
  const installSource: CockpitUpdate["installSource"] =
    installRaw === "marketplace" || installRaw === "dev_repo" ? installRaw : "github";
  const urgencyRaw = str(pick(raw, "urgency")).toLowerCase();
  const urgency: CockpitUpdate["urgency"] = urgencyRaw === "critical" ? "critical" : "normal";
  const checkedRaw = num(pick(raw, "checked_at", "checkedAt"));
  return {
    currentVersion,
    latestVersion: firstText(pick(raw, "latest_version", "latestVersion")) || null,
    available: bool(pick(raw, "available")),
    urgency,
    summary: firstText(pick(raw, "summary")) || null,
    releaseUrl: firstText(pick(raw, "release_url", "releaseUrl")) || null,
    checkedAt: checkedRaw !== null && checkedRaw > 0 ? Math.trunc(checkedRaw) : null,
    installSource,
    canSelfUpgrade: bool(pick(raw, "can_self_upgrade", "canSelfUpgrade")),
    dismissed: bool(pick(raw, "dismissed")),
    marketplaceId: firstText(pick(raw, "marketplace_id", "marketplaceId")) || null,
    marketplaceUrl: firstText(pick(raw, "marketplace_url", "marketplaceUrl")) || null,
    upgradeCommand: str(pick(raw, "upgrade_command", "upgradeCommand")),
  };
}

function normalizeBuildInfo(value: unknown): CockpitBuildInfo | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = rec(value);
  const version = str(raw.version);
  const gitSha = str(pick(raw, "git_sha", "gitSha"));
  const builtAt = str(pick(raw, "built_at", "builtAt"));
  const buildId = str(pick(raw, "build_id", "buildId"));
  if (!version && !gitSha && !builtAt && !buildId) return null;
  return { version, gitSha, builtAt, buildId };
}

export function normalizeCockpitState(raw: unknown): CockpitState {
  const root = rec(raw);
  const nested = rec(pick(root, "dashboard_state", "dashboardState", "dashboard", "state", "data"));
  // Nested dashboard payloads act as *defaults*: explicit top-level cockpit keys
  // (`context`, `topology`, `priority_state`, …) always win.
  const source: Json = Object.keys(nested).length ? { ...nested, ...root } : root;
  const jobs = arr(pick(source, "jobs", "tasks", "workers"))
    .map(readJob)
    .filter((job): job is JobView => job !== null);
  const scopeBatchId = firstText(
    pick(source, "focus_batch_id", "focusBatchId"),
    pick(rec(pick(source, "topology")), "batch_id", "batchId"),
  );
  // The server scopes the payload to the focused batch; retain that id so
  // read-only actions (details/cancel) can still identify their job.
  for (const job of jobs) {
    if (!job.batchId) job.batchId = scopeBatchId;
  }

  const priority = rec(pick(source, "priority_state", "priorityState"));
  const priorityLifecycle =
    normalizeLifecycle(pick(source, "priority_state", "priorityState")) ??
    normalizeLifecycle(pick(priority, "lifecycle", "state", "tone", "level")) ??
    normalizeLifecycle(pick(source, "lifecycle", "status"));
  const lifecycle = priorityLifecycle ?? lifecycleFor(jobs);

  const topology = rec(pick(source, "topology", "topology_state", "topologyState"));
  const parsedProvidedNodes = readTopologyNodes(topology.nodes, jobs, lifecycle);
  const foldedProvided = foldTopologyNodes(parsedProvidedNodes, jobs);
  const providedNodes = foldedProvided.nodes;
  const derived = buildNodes(jobs, lifecycle);
  const nodes = providedNodes.length > 0 ? providedNodes : derived.nodes;
  const rawEdges = arr(topology.edges);
  let edges: CockpitEdge[];
  if (rawEdges.length) {
    const seen = new Set<string>();
    edges = [];
    for (const entry of rawEdges) {
      const edge = rec(entry);
      const rawFrom = firstText(pick(edge, "from", "source", "source_id", "sourceId"));
      const rawTo = firstText(pick(edge, "to", "target", "target_id", "targetId"));
      if (!rawFrom || !rawTo) continue;
      const from = foldedProvided.alias.get(rawFrom) ?? rawFrom;
      const to = foldedProvided.alias.get(rawTo) ?? rawTo;
      if (from === to) continue;
      const key = `${from}\u0000${to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const rawTone = str(pick(edge, "tone", "state")).toLowerCase();
      const tone: CockpitTone =
        rawTone === "pass" || rawTone === "run" || rawTone === "warn" || rawTone === "fail" || rawTone === "queued" || rawTone === "verify"
          ? rawTone
          : nodes.find((node) => node.id === to)?.tone ?? "queued";
      edges.push({ from, to, tone });
    }
  } else if (providedNodes.length > 0) {
    edges = edgesForNodes(nodes);
  } else {
    edges = derived.edges;
  }

  const pulseRaw = pick(source, "pulse", "priority_pulse", "priorityPulse");
  const pulseObject = rec(pulseRaw);
  const computedPulse = pulseFor(lifecycle, jobs, nodes);
  // Derive the status strip from the actual job states. A stale backend pulse
  // label would show a scary triangle while merely running (or hide the real
  // warning), which is the false-alarm behaviour to avoid.
  const pulseText = computedPulse.text;
  const pulseTip = computedPulse.tip;

  const contextRaw = rec(pick(source, "context", "context_breakdown", "contextBreakdown"));
  const context = normalizeContext(contextRaw, source, jobs);
  const ledger = normalizeLedger(source, jobs, context);
  const session = normalizeSession(source, context);
  const pendingCompletions = normalizePendingCompletions(source);
  const pendingCompletionsCount =
    Math.max(0, num(pick(source, "pending_completions_count", "pendingCompletionsCount")) ?? pendingCompletions.length);
  const scorecard = normalizeScorecard(source, jobs, context, pendingCompletionsCount);
  const settings = normalizeSettings(source, context);
  const brain = normalizeBrain(source, {
    lifecycle,
    activeSubagents: nodes.filter((node) => node.id !== "brain" && node.tone === "run").length,
    usedPct: context.usedPct,
    warnPct: context.warnPct,
    ttlRisk: context.ttlRisk,
    pendingCount: pendingCompletionsCount,
    attentionOpenCount: Math.max(
      num(pick(source, "attention_open_count", "attentionOpenCount")) ?? 0,
      nodes.filter((node) => node.attention.active).length,
    ),
  });
  const executors = normalizeExecutorStatuses(
    pick(source, "executors"),
    firstText(pick(source, "default_executor", "defaultExecutor"), settings.defaultExecutor),
  );
  const attentionOpenCount =
    num(pick(source, "attention_open_count", "attentionOpenCount")) ??
    nodes.filter((node) => node.attention.active).length;

  const projectRaw = rec(pick(source, "active_project", "activeProject", "project"));
  const projectName =
    firstText(
      pick(projectRaw, "project_name", "projectName"),
      pick(source, "project_name", "projectName"),
    ) || t("cockpit.currentProject");
  const capabilitiesRaw = rec(pick(source, "capabilities"));
  const hasCapabilities = Object.keys(capabilitiesRaw).length > 0;
  const capabilities: CockpitCapabilities = {
    dsh: hasCapabilities ? bool(pick(capabilitiesRaw, "dsh")) : true,
    claude: hasCapabilities ? bool(pick(capabilitiesRaw, "claude")) : true,
    codex: hasCapabilities ? bool(pick(capabilitiesRaw, "codex")) : true,
    agy: hasCapabilities ? bool(pick(capabilitiesRaw, "agy")) : false,
    agentapi: hasCapabilities ? bool(pick(capabilitiesRaw, "agentapi")) : true,
  };
  const rawDshTui = pick(capabilitiesRaw, "dsh_tui_available", "dshTuiAvailable");
  const dshTuiAvailable =
    typeof rawDshTui === "boolean"
      ? rawDshTui
      : executors.find((entry) => entry.name === "dsh")?.nativeOpenSupported;
  if (typeof dshTuiAvailable === "boolean") {
    for (const executor of executors) {
      if (executor.name === "dsh" && executor.nativeOpenSupported === undefined) {
        executor.nativeOpenSupported = dshTuiAvailable;
      }
    }
    for (const node of nodes) {
      if (
        node.id !== "brain" &&
        node.vendor === "dsh" &&
        node.nativeOpenSupported === undefined
      ) {
        node.nativeOpenSupported = dshTuiAvailable;
      }
    }
  }

  const hostCapabilities = normalizeHostCapabilities(
    pick(source, "host_capabilities", "hostCapabilities"),
  );

  return {
    lifecycle,
    pulseText,
    pulseTip,
    granularity: normalizeGranularity(pick(source, "delegation_granularity", "delegationGranularity", "granularity")),
    projectName,
    progress: firstText(pick(source, "progress"), progressFor(lifecycle, nodes)),
    capabilities,
    nodes,
    edges,
    hotspot: hotspotFromPayload(pulseObject, jobs, nodes),
    context,
    ledger,
    usage: normalizeUsage(source, contextRaw, jobs),
    degraded: bool(pick(source, "degraded", "offline")),
    session,
    pendingCompletions,
    pendingCompletionsCount,
    scorecard,
    brain,
    settings,
    buildInfo: normalizeBuildInfo(pick(source, "build_info", "buildInfo")),
    doctor: normalizeDoctor(pick(source, "doctor")),
    onboarding: normalizeOnboarding(pick(source, "onboarding")),
    update: normalizeUpdate(pick(source, "update")),
    ...(hostCapabilities ? { hostCapabilities } : {}),
    executors,
    attentionOpenCount: Math.max(0, attentionOpenCount),
    projectRoot: firstText(pick(source, "project_root", "projectRoot"), context.activeProjectRoot),
  };
}

export function standaloneReadinessHint(
  state: Pick<CockpitState, "lifecycle" | "capabilities">,
): string | null {
  if (state.lifecycle !== "idle") return null;
  return hasDispatchExecutor(state.capabilities)
    ? null
    : t("cockpit.standalone");
}

/** Clearer takeover copy shared by the quick action and node cards. */
export const TAKEOVER_LABEL = t("cockpit.takeoverLabel");
export const TAKEOVER_TITLE = t("cockpit.takeoverTitle");

export const COCKPIT_SEGMENT_LABELS: Record<CockpitSegmentKey, string> = {
  system: t("cockpit.system"),
  tools: t("cockpit.tools"),
  mcp: t("cockpit.mcp"),
  rules: t("cockpit.rules"),
  history: t("cockpit.history"),
};
