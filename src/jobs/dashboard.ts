// Dashboard projection: one job row, chain metadata, batch aggregation,
// project isolation, session auto-follow, and the aggregated dashboard state.

import * as fs from "node:fs";
import * as path from "node:path";

import * as telemetry from "../telemetry/telemetry";
import { roundHalfEven } from "../shared/utils";
import { buildCachedTaskDetails } from "./actions";
import {
  ALL_BATCHES,
  ALL_PROJECTS_NAME,
  ALL_PROJECTS_ROOT,
  type DashboardOptions,
  type Dict,
  type JobManagerHost,
} from "./types";
import { getDelegationGranularity, resolveDefaultExecutorSafe } from "./helpers";
import { jobChainInfo } from "./store";
import {
  cockpitDashboardJob,
  coerceProjectRoot,
  dashboardJob,
  normalizeProjectRoot,
} from "./projection";
import { isTaskResolved, resumedParentIdsOf } from "./resolution";
import {
  mergeRollupTokens,
  prunedRollupStatusCounts,
  readConversationRollup,
  rollupExecutorTotals,
  type PrunedConversationRollup,
} from "./retention";

/**
 * Strip heavy on-demand / internal fields (`steps`, `final_diff_summary`,
 * `workspace_baseline`, `stderr_tail`, full prompts/messages) and cap list/text
 * fields on a dashboard job row while preserving all UI-consumed metadata and
 * exact counts (`changed_files_count`, `verification.diff_scope`, `telemetry`).
 */
export {
  compactDashboardJob,
  compactDiffStat,
  DASHBOARD_CHANGED_FILES_MAX,
  DASHBOARD_DIFF_STAT_MAX_CHARS,
  DASHBOARD_SUMMARY_MAX_CHARS,
} from "./projection";

function projectsWithRunningJobs(metas: Dict[]): Map<string, Dict[]> {
  const grouped = new Map<string, Dict[]>();
  for (const meta of metas) {
    if (String(meta.status ?? "").trim().toLowerCase() !== "running") {
      continue;
    }
    const root = coerceProjectRoot(meta.project_root);
    if (root === null || root === ALL_PROJECTS_ROOT) {
      continue;
    }
    const list = grouped.get(root) ?? [];
    list.push(meta);
    grouped.set(root, list);
  }
  return grouped;
}

function projectActivityStamp(metas: Dict[]): number {
  const stamps: number[] = [];
  for (const meta of metas) {
    for (const key of ["finished_at", "created_at"]) {
      const value = meta[key];
      if (typeof value === "number") {
        stamps.push(value);
      }
    }
  }
  return stamps.length ? Math.max(...stamps) : 0.0;
}

export function dashboardBatches(jobs: Dict[]): Dict[] {
  const resumedParents = resumedParentIdsOf(jobs);
  const grouped = new Map<string, Dict[]>();
  for (const job of jobs) {
    const batchId = job.batch_id;
    if (batchId) {
      const key = String(batchId);
      const list = grouped.get(key) ?? [];
      list.push(job);
      grouped.set(key, list);
    }
  }

  const batches: Dict[] = [];
  for (const [batchId, batchJobs] of grouped) {
    const titleCounts = new Map<string, number>();
    for (const job of batchJobs) {
      if (job.task_title) {
        const key = String(job.task_title);
        titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
      }
    }
    let title = batchId;
    let best = -1;
    for (const [candidate, count] of titleCounts) {
      if (count > best) {
        best = count;
        title = candidate;
      }
    }
    const phases = Array.from(
      new Set(batchJobs.filter((job) => job.phase).map((job) => String(job.phase))),
    ).sort();
    const createdValues = batchJobs
      .filter((job) => job.created_at)
      .map((job) => job.created_at as number);
    const updatedValues = batchJobs
      .map((job) => job.finished_at || job.created_at)
      .filter((value) => value);
    batches.push({
      batch_id: batchId,
      title,
      created_at: createdValues.length ? Math.min(...createdValues) : null,
      updated_at: updatedValues.length ? Math.max(...updatedValues) : null,
      running: batchJobs.filter((job) => job.status === "running").length,
      completed: batchJobs.filter((job) => job.status === "completed").length,
      failed: batchJobs.filter(
        (job) =>
          ["failed", "timed_out", "timeout", "interrupted", "canceled", "cancelled"].includes(
            String(job.status ?? "").toLowerCase(),
          ) && !isTaskResolved(job, batchJobs, resumedParents),
      ).length,
      job_ids: batchJobs.map((job) => job.job_id),
      phases,
    });
  }
  batches.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
  return batches;
}

export function resolveDashboardProject(
  host: JobManagerHost,
  projectRoot: string | null | undefined,
  metas: Dict[],
): [string | null, string | null] {
  const normalized = normalizeProjectRoot(projectRoot);
  if (normalized === ALL_PROJECTS_ROOT) {
    return [ALL_PROJECTS_ROOT, ALL_PROJECTS_NAME];
  }
  if (normalized !== null) {
    return [normalized, path.basename(normalized) || normalized];
  }

  const context = host.loadActiveContext();
  if (context !== null) {
    const root = coerceProjectRoot(context.project_root);
    const contextUsable = root !== null && (root === ALL_PROJECTS_ROOT || fs.existsSync(root));
    if (contextUsable && root !== null) {
      if (root === ALL_PROJECTS_ROOT) {
        return [ALL_PROJECTS_ROOT, ALL_PROJECTS_NAME];
      }
      const name = context.project_name || path.basename(root) || root;
      const running = projectsWithRunningJobs(metas);
      if (!running.has(root) && running.size > 0) {
        let liveRoot: string | null = null;
        let liveMetas: Dict[] = [];
        let bestKey: [number, number] = [-1, -1];
        for (const [candidateRoot, candidateMetas] of running) {
          const key: [number, number] = [
            candidateMetas.length,
            projectActivityStamp(candidateMetas),
          ];
          if (
            liveRoot === null ||
            key[0] > bestKey[0] ||
            (key[0] === bestKey[0] && key[1] > bestKey[1])
          ) {
            liveRoot = candidateRoot;
            liveMetas = candidateMetas;
            bestKey = key;
          }
        }
        if (liveRoot !== null) {
          const liveName = liveMetas.find((meta) => meta.project_name)?.project_name ?? null;
          return [liveRoot, liveName || path.basename(liveRoot) || liveRoot];
        }
      }
      return [root, name];
    }
  }

  if (metas.length === 0) {
    return [null, null];
  }

  let latest = metas[0];
  let bestKey: [number, number] = [-1, -1];
  for (const meta of metas) {
    const isRunning = meta.status === "running" ? 1 : 0;
    let stamp = meta.finished_at || meta.created_at || 0;
    const numeric = Number(stamp);
    stamp = Number.isNaN(numeric) ? 0.0 : numeric;
    const key: [number, number] = [isRunning, stamp];
    if (key[0] > bestKey[0] || (key[0] === bestKey[0] && key[1] > bestKey[1])) {
      bestKey = key;
      latest = meta;
    }
  }
  const root = coerceProjectRoot(latest.project_root);
  if (root === null) {
    return [null, null];
  }
  if (root === ALL_PROJECTS_ROOT) {
    return [ALL_PROJECTS_ROOT, ALL_PROJECTS_NAME];
  }
  const name = latest.project_name || path.basename(root) || root;
  return [root, name];
}

export function dashboardProjects(metas: Dict[], activeProject: Dict): Dict[] {
  const grouped = new Map<string, Dict[]>();
  for (const meta of metas) {
    const root = coerceProjectRoot(meta.project_root);
    if (root === null || root === ALL_PROJECTS_ROOT) {
      continue;
    }
    const list = grouped.get(root) ?? [];
    list.push(meta);
    grouped.set(root, list);
  }

  const activeRoot = activeProject.project_root;
  if (typeof activeRoot === "string" && activeRoot && activeRoot !== ALL_PROJECTS_ROOT && !grouped.has(activeRoot)) {
    grouped.set(activeRoot, []);
  }

  const projects: Dict[] = [];
  for (const [root, projectMetas] of grouped) {
    const running = projectMetas.filter((meta) => meta.status === "running").length;
    const timestamps: number[] = [];
    for (const meta of projectMetas) {
      const stamp = meta.finished_at || meta.created_at;
      if (typeof stamp === "number") {
        timestamps.push(stamp);
      }
    }
    const name = root === activeRoot
      ? activeProject.project_name
      : projectMetas.find((meta) => meta.project_name)?.project_name ?? null;
    projects.push({
      project_root: root,
      project_name: name || path.basename(root) || root,
      running,
      total: projectMetas.length,
      updated_at: timestamps.length ? Math.max(...timestamps) : null,
    });
  }

  projects.sort((a, b) => {
    const aKey = [a.running > 0 ? 1 : 0, Number(a.updated_at || 0.0)];
    const bKey = [b.running > 0 ? 1 : 0, Number(b.updated_at || 0.0)];
    if (aKey[0] !== bKey[0]) {
      return bKey[0] - aKey[0];
    }
    return bKey[1] - aKey[1];
  });
  return projects;
}

export function latestBatchId(metas: Dict[]): string | null {
  let bestBatch: string | null = null;
  let bestKey: [number, number] | null = null;
  for (const meta of metas) {
    const batch = meta.batch_id;
    if (typeof batch !== "string" || !batch.trim()) {
      continue;
    }
    let created = Number(meta.created_at || 0.0);
    if (Number.isNaN(created)) {
      created = 0.0;
    }
    const key: [number, number] = [meta.status === "running" ? 1 : 0, created];
    if (
      bestKey === null ||
      key[0] > bestKey[0] ||
      (key[0] === bestKey[0] && key[1] > bestKey[1])
    ) {
      bestKey = key;
      bestBatch = batch;
    }
  }
  return bestBatch;
}

// ---------------------------------------------------------------------------
// Aggregated dashboard state
// ---------------------------------------------------------------------------

function mergeRollupIntoHealthSummary(
  health: Dict,
  rollup: PrunedConversationRollup,
): Dict {
  const tokens = mergeRollupTokens(
    {
      input_tokens: Number(health.input_tokens || 0),
      cached_input_tokens: Number(health.cached_input_tokens || 0),
      net_new_input_tokens: Number(health.net_new_input_tokens || 0),
      output_tokens: Number(health.output_tokens || 0),
      total_tokens: Number(health.total_tokens || 0),
    },
    rollup,
  );
  const existingCost =
    typeof health.cost_usd === "number" && Number.isFinite(health.cost_usd)
      ? health.cost_usd
      : null;
  const costUsd =
    rollup.cost_usd > 0
      ? roundHalfEven((existingCost ?? 0) + rollup.cost_usd, 6)
      : existingCost;
  const status = prunedRollupStatusCounts(rollup);
  return {
    ...health,
    total_jobs: Number(health.total_jobs || 0) + rollup.job_count,
    completed_jobs: Number(health.completed_jobs || 0) + rollup.completed_count,
    failed_jobs: Number(health.failed_jobs || 0) + status.failed,
    input_tokens: tokens.input_tokens,
    cached_input_tokens: tokens.cached_input_tokens,
    net_new_input_tokens: tokens.net_new_input_tokens,
    output_tokens: tokens.output_tokens,
    total_tokens: tokens.total_tokens,
    cache_hit_rate: tokens.cache_hit_rate,
    cost_usd: costUsd,
  };
}

export function getDashboardState(
  host: JobManagerHost,
  options?: DashboardOptions | number,
  selectedJobIdArg?: string | null,
  batchIdArg?: string | null,
  projectRootArg?: string | null,
): Dict {
  let optionsObj: DashboardOptions;
  if (typeof options === "number" || options === undefined) {
    optionsObj = {
      limit: typeof options === "number" ? options : undefined,
      selectedJobId: selectedJobIdArg ?? null,
      batchId: batchIdArg ?? null,
      projectRoot: projectRootArg ?? null,
    };
  } else {
    optionsObj = options;
  }

  const selectedJobIdOpt = optionsObj.selectedJobId ?? optionsObj.selected_job_id ?? null;
  const batchIdOpt = optionsObj.batchId ?? optionsObj.batch_id ?? null;
  let projectRootOpt = optionsObj.projectRoot ?? optionsObj.project_root ?? null;
  const requestedScope = optionsObj.scope === "session" ? "session" : "project";
  const explicitScope = optionsObj.conversationScope ?? null;
  const unboundScope =
    explicitScope?.mode === "unbound" || optionsObj.unbound === true;
  let conversationId: string | null = null;
  if (!unboundScope) {
    const rawConversation =
      explicitScope?.mode === "session"
        ? explicitScope.conversationId
        : optionsObj.conversationId ?? optionsObj.conversation_id ?? null;
    if (typeof rawConversation === "string") {
      conversationId = rawConversation.trim() || null;
    }
  }
  const baseMetasAll =
    optionsObj.preloadedMetas ?? optionsObj.metas ?? host.loadAllMetas();
  // An explicit `scope: "session"` (or unbound panel) is absolute: project/batch
  // hints must never silently narrow it back to a single batch. Only a project
  // scope (the default) filters by projectRoot/batchId.
  const sessionScoped =
    unboundScope || (requestedScope === "session" && Boolean(conversationId));
  const conversationTitle = unboundScope
    ? null
    : optionsObj.conversationTitle ?? optionsObj.conversation_title ?? null;

  const limit = Math.max(1, Math.min(Math.trunc(Number(optionsObj.limit ?? 40)), 200));
  const unfilteredMetas = baseMetasAll;
  let baseMetas = baseMetasAll;
  const [resolvedRoot, resolvedName] = resolveDashboardProject(host, projectRootOpt, baseMetasAll);
  const activeProject = { project_root: resolvedRoot, project_name: resolvedName };
  if (sessionScoped) {
    if (unboundScope) {
      baseMetas = [];
    } else {
      const windowLsPid = host.windowScope().lsPid;
      baseMetas = baseMetasAll.filter((meta) => {
        if (
          typeof meta.origin_conversation_id === "string" &&
          meta.origin_conversation_id === conversationId
        ) {
          return true;
        }
        // Defensive net: a running job launched before provenance was recorded
        // still belongs to this window when its LS pid and project match.
        if (
          meta.origin_conversation_id === null ||
          meta.origin_conversation_id === undefined
        ) {
          const originLs = meta.origin_ls;
          const jobPid =
            originLs && typeof originLs === "object" ? originLs.pid : null;
          return (
            String(meta.status ?? "").toLowerCase() === "running" &&
            windowLsPid !== null &&
            jobPid === windowLsPid &&
            coerceProjectRoot(meta.project_root) === resolvedRoot
          );
        }
        return false;
      });
    }
  } else if (resolvedRoot !== null && resolvedRoot !== ALL_PROJECTS_ROOT) {
    baseMetas = baseMetas.filter(
      (meta) => coerceProjectRoot(meta.project_root) === resolvedRoot,
    );
  }
  let allMetas = baseMetas;
  // A session scope intentionally spans every batch/round in that session.
  const batchScope =
    sessionScoped ? "all" : batchIdOpt === ALL_BATCHES ? "all" : "batch";
  let focusBatchId: string | null = batchScope === "batch" ? batchIdOpt : null;
  if (batchScope === "batch") {
    if (!focusBatchId && resolvedRoot !== ALL_PROJECTS_ROOT) {
      focusBatchId = latestBatchId(baseMetas);
    }
    if (focusBatchId) {
      allMetas = baseMetas.filter((meta) => meta.batch_id === focusBatchId);
    }
  }
  const selectedMeta = selectedJobIdOpt
    ? baseMetas.find((meta) => meta.job_id === selectedJobIdOpt) ?? null
    : null;
  // The whole session is the unit of the side panel: never truncate it to the
  // generic page limit (still bounded by the 200-job metadata scan above).
  const visibleMetas = sessionScoped ? allMetas : allMetas.slice(0, limit);
  if (selectedMeta && !visibleMetas.some((meta) => meta.job_id === selectedMeta.job_id)) {
    visibleMetas.push(selectedMeta);
  }

  const chainInfo = jobChainInfo(baseMetas);

  const requestedLevel = optionsObj.projectionLevel ?? "compact";
  // Aggregate from fully-shaped rows; cockpit rows intentionally drop fields
  // (`worktree_status`, `resolution`, `timeout_reason`, telemetry extras) that
  // summary/health/batch grouping still need. Only the final wire arrays are
  // projected to "cockpit".
  const projectionLevel = requestedLevel === "cockpit" ? "compact" : requestedLevel;
  const buildJob = (meta: Dict): Dict => {
    const info = chainInfo[String(meta.job_id)] ?? {
      root_job_id: meta.job_id,
      attempt_index: 0,
      attempt_count: 1,
    };
    return dashboardJob(host, meta, {
      ...info,
      peers: baseMetas,
      projectionLevel,
    });
  };

  const jobs = visibleMetas.map((meta) => buildJob(meta));
  let allJobs = jobs;
  if (visibleMetas.length !== allMetas.length) {
    allJobs = allMetas.map((meta) => buildJob(meta));
  }
  const batchJobs = focusBatchId ? baseMetas.map((meta) => buildJob(meta)) : allJobs;
  const prunedRollup =
    sessionScoped && !unboundScope && conversationId
      ? readConversationRollup(host.stateDir, conversationId)
      : null;
  const rawHealthSummary = telemetry.summarizeHealth(allJobs);
  const rawProjectHealthSummary = telemetry.summarizeHealth(batchJobs);
  const healthSummary = prunedRollup
    ? mergeRollupIntoHealthSummary(rawHealthSummary, prunedRollup)
    : rawHealthSummary;
  const projectHealthSummary =
    prunedRollup && batchJobs === allJobs
      ? healthSummary
      : prunedRollup
        ? mergeRollupIntoHealthSummary(rawProjectHealthSummary, prunedRollup)
        : rawProjectHealthSummary;
  const statusCounts = new Map<string, number>();
  for (const job of allJobs) {
    statusCounts.set(job.status, (statusCounts.get(job.status) ?? 0) + 1);
  }
  const resumedParents = resumedParentIdsOf(allJobs);
  const unresolvedStatus = (status: string): number =>
    allJobs.filter(
      (job) =>
        String(job.status ?? "").toLowerCase() === status &&
        !isTaskResolved(job, allJobs, resumedParents),
    ).length;
  const prunedStatus = prunedRollupStatusCounts(prunedRollup);
  const prunedExecutors = rollupExecutorTotals(prunedRollup);
  const summary = {
    total: allJobs.length + (prunedRollup?.job_count ?? 0),
    running: statusCounts.get("running") ?? 0,
    completed: (statusCounts.get("completed") ?? 0) + (prunedRollup?.completed_count ?? 0),
    failed: unresolvedStatus("failed") + prunedStatus.failed,
    timed_out: unresolvedStatus("timed_out"),
    canceled: unresolvedStatus("canceled") + prunedStatus.canceled,
    interrupted: unresolvedStatus("interrupted"),
    claude_count:
      allJobs.filter((job) => job.executor === "claude").length +
      prunedExecutors.claude.tasks,
    codex_count:
      allJobs.filter((job) => job.executor === "codex").length +
      prunedExecutors.codex.tasks,
    dsh_count:
      allJobs.filter((job) => job.executor === "dsh").length +
      prunedExecutors.dsh.tasks,
    agy_count:
      allJobs.filter((job) => job.executor === "agy").length +
      prunedExecutors.agy.tasks,
    active_worktrees: allJobs.filter((job) => job.worktree_status === "isolated").length,
  };

  let selectedDetails: Dict | null = null;
  if (selectedJobIdOpt && selectedMeta !== null) {
    selectedDetails = buildCachedTaskDetails(host, selectedJobIdOpt, {
      includeDiff: false,
      logTailLines: 20,
    });
    const info = chainInfo[selectedJobIdOpt];
    if (info && selectedDetails !== null) {
      Object.assign(selectedDetails, info);
    }
  }

  let finalFocusBatchId: string | null = batchScope === "batch" ? focusBatchId : null;
  if (batchScope === "batch" && !finalFocusBatchId && selectedMeta) {
    finalFocusBatchId = selectedMeta.batch_id ?? null;
  }
  const finalJob = (job: Dict): Dict =>
    requestedLevel === "cockpit" ? cockpitDashboardJob(job) : job;
  return {
    generated_at: host.clock(),
    capabilities: optionsObj.capabilities ?? host.cachedCapabilities(),
    default_executor: resolveDefaultExecutorSafe(host.pluginRoot, host.stateDir, host.env),
    active_project: activeProject,
    delegation_granularity: getDelegationGranularity(host.stateDir, {
      pluginRoot: host.pluginRoot,
      env: host.env,
    }),
    settings: host.getSettings(),
    projects: dashboardProjects(unfilteredMetas, activeProject),
    session: {
      conversation_id: conversationId,
      title: conversationTitle ?? null,
      scoped: sessionScoped,
    },
    focus_batch_id: finalFocusBatchId,
    batch_scope: batchScope,
    latest_batch_id: latestBatchId(baseMetas),
    focus_job_id: selectedJobIdOpt,
    summary,
    health_summary: healthSummary,
    project_health_summary: projectHealthSummary,
    batches: dashboardBatches(batchJobs),
    jobs: jobs.map(finalJob),
    // Untruncated jobs for the active scope. The display list is capped by
    // `limit`, but scorecard/attention totals must cover the whole scope.
    ...(allJobs !== jobs ? { all_jobs: allJobs.map(finalJob) } : {}),
    selected_details: selectedDetails,
    selected_job_detail: selectedDetails,
  };
}
