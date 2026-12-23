// Star Map / Git Graph node, chain and edge construction.
import { neutralAttention } from "./attention";
import {
  changedFileStats,
  diffScopeFor,
  failureDiagnosticsFor,
  nullableTimestamp,
  reviewInfo,
} from "./jobs_view";
import { clipCompactText, compactDiffStat } from "../../jobs/projection";
import { asInt, asNumber, asString, chainRootId, statusText } from "./shared";
import type {
  CockpitAttention,
  CockpitBrain,
  CockpitPriorityState,
  CockpitPulse,
  CockpitTopology,
  CockpitTopologyAttempt,
  CockpitTopologyEdge,
  CockpitTopologyNode,
  Dict,
} from "./types";
export const TOPOLOGY_SUMMARY_MAX_CHARS = 200;
export const TOPOLOGY_ATTEMPT_SUMMARY_MAX_CHARS = 160;
export const TOPOLOGY_DIFF_STAT_MAX_CHARS = 160;
export const TOPOLOGY_NODE_FILES_MAX = 20;
export const TOPOLOGY_ATTEMPT_FILES_MAX = 10;
export const TOPOLOGY_ATTEMPTS_PER_NODE_MAX = 8;
export const TOPOLOGY_SETTLED_NODES_MAX = 200;
export const TOPOLOGY_RECENT_SETTLED_DETAIL_COUNT = 24;

const ACTIVE_NODE_STATUSES = new Set([
  "running",
  "queued",
  "pending",
  "starting",
  "in_progress",
  "verifying",
]);

const EMPTY_DIFF_SCOPE = {
  files_changed: 0,
  insertions: 0,
  deletions: 0,
  outside_allowed_paths: [] as string[],
};

function unstatedChangedFiles(
  rawFiles: unknown,
  stats: ReadonlyArray<{ path: string }>,
  max: number,
): string[] {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) return [];
  const covered = new Set(stats.map((stat) => stat.path));
  const remaining: string[] = [];
  for (const entry of rawFiles) {
    const text = String(entry).trim();
    if (!text) continue;
    const normalized = text.replace(/^[\sMADRCU?!]{1,3}\s+/, "").trim();
    if (covered.has(text) || covered.has(normalized)) continue;
    remaining.push(text);
    if (remaining.length >= max) break;
  }
  return remaining;
}

export function attemptFromJob(
  job: Dict,
  fallbackIndex: number,
  options: { omitNodeDuplicates?: boolean } = {},
): CockpitTopologyAttempt {
  const attemptIndex = asNumber(job.attempt_index, Number.NaN);
  const omitDuplicates = options.omitNodeDuplicates === true;
  const stats = omitDuplicates
    ? []
    : changedFileStats(job).slice(0, TOPOLOGY_ATTEMPT_FILES_MAX);
  return {
    job_id: asString(job.job_id),
    attempt_index: Number.isFinite(attemptIndex) ? Math.max(0, Math.trunc(attemptIndex)) : fallbackIndex,
    status: statusText(job.status) || "unknown",
    executor: asString(job.executor, "unknown"),
    model_provider: asString(job.model_provider),
    model: asString(job.resolved_model),
    orb_state: asString(job.orb_state, "queued"),
    activity: omitDuplicates ? "" : asString(job.activity_label) || asString(job.stage),
    diff_scope: omitDuplicates ? { ...EMPTY_DIFF_SCOPE, outside_allowed_paths: [] } : diffScopeFor(job),
    diff_stat: omitDuplicates
      ? ""
      : compactDiffStat(job.diff_stat, TOPOLOGY_DIFF_STAT_MAX_CHARS, true),
    summary_excerpt: omitDuplicates
      ? ""
      : clipCompactText(job.summary_preview, TOPOLOGY_ATTEMPT_SUMMARY_MAX_CHARS, true),
    elapsed_sec: asNumber(job.elapsed_sec),
    created_at: (() => {
      const value = asNumber(job.created_at, Number.NaN);
      return Number.isFinite(value) ? value : null;
    })(),
    finished_at: (() => {
      const value = asNumber(job.finished_at, Number.NaN);
      return Number.isFinite(value) ? value : null;
    })(),
    session_id: asString(job.session_id) || null,
    changed_files: omitDuplicates
      ? []
      : unstatedChangedFiles(job.changed_files, stats, TOPOLOGY_ATTEMPT_FILES_MAX),
    changed_file_stats: stats,
    ...failureDiagnosticsFor(job),
  };
}

export function nodeFromJob(
  job: Dict,
  overrides: {
    id?: string;
    attemptIndex?: number;
    attemptCount?: number;
    attempts?: CockpitTopologyAttempt[];
  } = {},
): CockpitTopologyNode {
  const role = statusText(job.role);
  const stats = changedFileStats(job).slice(0, TOPOLOGY_NODE_FILES_MAX);
  return {
    id: overrides.id || asString(job.job_id),
    kind: role === "reviewer" ? "reviewer" : "worker",
    title: asString(job.task_title) || asString(job.job_id),
    job_id: asString(job.job_id),
    parent_job_id: asString(job.parent_job_id) || null,
    root_job_id: asString(job.root_job_id) || asString(job.job_id),
    attempt_index: overrides.attemptIndex ?? Math.max(0, asInt(job.attempt_index)),
    attempt_count: Math.max(1, overrides.attemptCount ?? asInt(job.attempt_count, 1)),
    attempts: overrides.attempts ?? [attemptFromJob(job, 0, { omitNodeDuplicates: true })],
    depends_on: (Array.isArray(job.depends_on) ? job.depends_on : [])
      .map(String)
      .filter(Boolean),
    created_at: nullableTimestamp(job.created_at),
    started_at: nullableTimestamp(job.started_at),
    ended_at: nullableTimestamp(job.ended_at ?? job.finished_at),
    batch_id: asString(job.batch_id) || null,
    executor: asString(job.executor, "unknown"),
    model_provider: asString(job.model_provider),
    model: asString(job.resolved_model),
    status: statusText(job.status) || "unknown",
    orb_state: asString(job.orb_state, "queued"),
    activity: asString(job.activity_label) || asString(job.stage),
    diff_scope: diffScopeFor(job),
    review: reviewInfo(job),
    changed_files: unstatedChangedFiles(job.changed_files, stats, TOPOLOGY_NODE_FILES_MAX),
    changed_file_stats: stats,
    diff_stat: compactDiffStat(job.diff_stat, TOPOLOGY_DIFF_STAT_MAX_CHARS, true),
    summary_excerpt: clipCompactText(job.summary_preview, TOPOLOGY_SUMMARY_MAX_CHARS, true),
    elapsed_sec: asNumber(job.elapsed_sec),
    session_id: asString(job.session_id) || null,
    ...failureDiagnosticsFor(job),
    effective_cwd: asString(job.effective_cwd) || asString(job.project_root) || null,
    project_root: asString(job.project_root) || null,
    attention: neutralAttention(),
  };
}

function resolveBrainNodeIdentity(hostAdapter?: string | null): {
  title: string;
  executor: string;
  model_provider: string;
  model: string;
} {
  const key = asString(hostAdapter).toLowerCase();
  if (key === "agy" || key === "antigravity") {
    return {
      title: "AGY 大脑",
      executor: "agy",
      model_provider: "google",
      model: "gemini",
    };
  }
  if (key === "codex" || key === "openai") {
    return {
      title: "Codex 大脑",
      executor: "codex",
      model_provider: "openai",
      model: "codex",
    };
  }
  if (key === "claude" || key === "anthropic") {
    return {
      title: "Claude 大脑",
      executor: "claude",
      model_provider: "anthropic",
      model: "claude",
    };
  }
  if (key === "dsh" || key === "deepseek") {
    return {
      title: "DSH 大脑",
      executor: "dsh",
      model_provider: "deepseek",
      model: "deepseek",
    };
  }
  return {
    title: "主脑",
    executor: "generic",
    model_provider: "",
    model: "",
  };
}

export function brainNode(
  jobs: Dict[],
  priority: CockpitPriorityState,
  pulse: CockpitPulse,
  brain: CockpitBrain,
  options?: { hostAdapter?: string | null },
): CockpitTopologyNode {
  // The Brain Orb follows the Main Brain only. A failed/timed-out/loop-guarded
  // subagent is rendered on its worker node; it must not tint this node crimson.
  const orbState =
    brain.state === "error"
      ? "failed"
      : brain.state === "warning"
        ? "slow_warn"
        : brain.state === "working"
          ? "thinking"
          : "queued";
  const status =
    brain.state === "error"
      ? "failed"
      : brain.state === "warning"
        ? "warning"
        : brain.state === "working"
          ? "running"
          : "idle";
  const activity =
    brain.state === "working"
      ? brain.brain_active
        ? "思考中 · 0 Token"
        : pulse.label
      : brain.state === "idle" && brain.active_subagents > 0
        ? "主脑空闲 · 子任务运行中"
        : pulse.label;
  const identity = resolveBrainNodeIdentity(
    options?.hostAdapter ?? brain.provider ?? "agy",
  );
  return {
    id: "brain",
    kind: "brain",
    title: identity.title,
    job_id: "",
    parent_job_id: null,
    root_job_id: "brain",
    attempt_index: 0,
    attempt_count: 1,
    attempts: [],
    depends_on: [],
    created_at: null,
    started_at: null,
    ended_at: null,
    batch_id: null,
    executor: identity.executor,
    model_provider: identity.model_provider,
    model: identity.model,
    status,
    orb_state: orbState,
    activity,
    diff_scope: { files_changed: 0, insertions: 0, deletions: 0, outside_allowed_paths: [] },
    review: null,
    changed_files: [],
    changed_file_stats: [],
    diff_stat: "",
    summary_excerpt: pulse.label,
    elapsed_sec: jobs.reduce((max, job) => Math.max(max, asNumber(job.elapsed_sec)), 0),
    session_id: null,
    effective_cwd: null,
    project_root: null,
    attention: neutralAttention(),
    ...failureDiagnosticsFor({}),
  };
}

export interface TopologyForOptions {
  dshTuiAvailable?: boolean;
  /** Active host adapter id driving the Brain node identity. */
  hostAdapter?: string | null;
  /** Node / job IDs that must never be pruned by the settled-history cap. */
  preserveNodeIds?: ReadonlySet<string>;
  /** Maximum number of settled historical chains kept in the topology view. */
  maxSettledNodes?: number;
}

function nodeRecency(node: CockpitTopologyNode): number {
  return node.ended_at ?? node.started_at ?? node.created_at ?? 0;
}

function isPinnedTopologyNode(
  node: CockpitTopologyNode,
  preserveIds?: ReadonlySet<string>,
): boolean {
  if (ACTIVE_NODE_STATUSES.has(statusText(node.status))) return true;
  if (node.attention?.active === true) return true;
  if (preserveIds && preserveIds.size > 0) {
    if (preserveIds.has(node.id) || preserveIds.has(node.job_id)) return true;
    if (node.attempts.some((attempt) => preserveIds.has(attempt.job_id))) return true;
  }
  return false;
}

function compactOlderSettledNode(node: CockpitTopologyNode): CockpitTopologyNode {
  // Older settled chains beyond the recent-detail window only need compact
  // identity, lineage, chronology, status, and executor metadata so the
  // Execution Graph can display up to 200 tasks while keeping the cockpit
  // snapshot well under 200 KB. The UI normalizer (`readTopologyNodes`)
  // hydrates omitted heavy/default fields seamlessly.
  const hasAttention = node.attention.active || node.attention.resolved;
  const compact: Dict = {
    id: node.id,
    kind: node.kind,
    title: node.title,
    job_id: node.job_id,
    attempt_count: node.attempt_count,
    attempts: [],
    depends_on: node.depends_on,
    created_at: node.created_at,
    started_at: node.started_at,
    ended_at: node.ended_at,
    batch_id: node.batch_id,
    executor: node.executor,
    ...(node.model_provider ? { model_provider: node.model_provider } : {}),
    ...(node.model ? { model: node.model } : {}),
    status: node.status,
    orb_state: node.orb_state,
    elapsed_sec: node.elapsed_sec,
    ...(node.session_id ? { session_id: node.session_id } : {}),
    ...(typeof node.native_open_supported === "boolean"
      ? { native_open_supported: node.native_open_supported }
      : {}),
    ...(node.review ? { review: node.review } : {}),
    ...(node.failure_code
      ? {
          failure_code: node.failure_code,
          failure_duration_sec: node.failure_duration_sec,
          failure_touched_files: node.failure_touched_files,
          ...(node.failure_detail ? { failure_detail: node.failure_detail } : {}),
        }
      : {}),
    attention: hasAttention ? node.attention : { active: false },
  };
  return compact as CockpitTopologyNode;
}

export function topologyFor(
  jobsInput: Dict[],
  batchId: string | null,
  priority: CockpitPriorityState,
  pulse: CockpitPulse,
  attention: ReadonlyMap<string, CockpitAttention> | null,
  brain: CockpitBrain,
  options?: TopologyForOptions,
): CockpitTopology {
  const jobs = [...jobsInput].sort(
    (left, right) => asNumber(left.created_at) - asNumber(right.created_at),
  );
  const byId = new Map<string, Dict>();
  for (const job of jobs) {
    const id = asString(job.job_id);
    if (id) {
      byId.set(id, job);
    }
  }

  // Fold every resume/retry chain (`parent_job_id`) into one logical node so a
  // resumed task does not appear twice. The latest round owns the visible data.
  const chains = new Map<string, Dict[]>();
  const originalToNode = new Map<string, string>();
  for (const job of jobs) {
    const id = asString(job.job_id);
    if (!id) continue;
    const root = chainRootId(job, byId);
    const chain = chains.get(root) ?? [];
    chain.push(job);
    chains.set(root, chain);
  }
  for (const [root, attempts] of chains) {
    for (const attempt of attempts) originalToNode.set(asString(attempt.job_id), root);
  }

  const workerNodes: CockpitTopologyNode[] = [];
  const reviewerNodes: CockpitTopologyNode[] = [];
  const foldedJobs = new Map<string, Dict>();
  for (const [root, chain] of chains) {
    const ordered = [...chain].sort((left, right) => {
      const leftIndex = asNumber(left.attempt_index, -1);
      const rightIndex = asNumber(right.attempt_index, -1);
      if (leftIndex !== rightIndex) return leftIndex - rightIndex;
      return asNumber(left.created_at) - asNumber(right.created_at);
    });
    const latest = ordered[ordered.length - 1] as Dict;
    const explicitCount = ordered.reduce((maximum, attempt) => Math.max(maximum, asInt(attempt.attempt_count, 1)), 1);
    const attemptCount = Math.max(ordered.length, explicitCount, 1);
    const boundedOrdered =
      ordered.length > TOPOLOGY_ATTEMPTS_PER_NODE_MAX
        ? ordered.slice(-TOPOLOGY_ATTEMPTS_PER_NODE_MAX)
        : ordered;
    const baseOffset = ordered.length - boundedOrdered.length;
    const attempts = boundedOrdered.map((attempt, index) =>
      attemptFromJob(attempt, baseOffset + index, {
        // The latest attempt already lives on the parent node; avoid duplicating
        // changed_files, changed_file_stats, diff_stat and summary_excerpt.
        omitNodeDuplicates: index === boundedOrdered.length - 1,
      }),
    );
    const node = nodeFromJob(latest, { id: root, attemptIndex: ordered.length - 1, attemptCount, attempts });
    if (typeof options?.dshTuiAvailable === "boolean") {
      node.native_open_supported =
        node.executor.trim().toLowerCase() === "dsh"
          ? options.dshTuiAvailable
          : true;
    }
    // A retry chain may have recorded dependencies only on an earlier attempt.
    // Aggregate the whole chain so resumed reviewers keep their original edges.
    node.depends_on = [
      ...new Set(
        ordered
          .flatMap((attempt) =>
            Array.isArray(attempt.depends_on) ? attempt.depends_on : [],
          )
          .map(String)
          .map((dep) => originalToNode.get(dep) ?? dep)
          .filter((dep) => dep !== root),
      ),
    ];
    const attentionEntry = attention?.get(root);
    if (attentionEntry) {
      node.attention = { ...attentionEntry };
    }
    foldedJobs.set(root, latest);
    if (node.kind === "reviewer") reviewerNodes.push(node);
    else workerNodes.push(node);
  }

  const allTaskNodes = [...workerNodes, ...reviewerNodes];
  const maxSettled = Math.max(
    1,
    Math.trunc(options?.maxSettledNodes ?? TOPOLOGY_SETTLED_NODES_MAX),
  );
  const pinnedNodes: CockpitTopologyNode[] = [];
  const settledNodes: CockpitTopologyNode[] = [];
  for (const node of allTaskNodes) {
    if (isPinnedTopologyNode(node, options?.preserveNodeIds)) {
      pinnedNodes.push(node);
    } else {
      settledNodes.push(node);
    }
  }
  const keptIds = new Set<string>(pinnedNodes.map((node) => node.id));
  const settledByRecency = [...settledNodes].sort(
    (left, right) => nodeRecency(right) - nodeRecency(left),
  );
  const recentDetailIds = new Set<string>();
  for (const node of settledByRecency.slice(0, maxSettled)) {
    keptIds.add(node.id);
    if (recentDetailIds.size < TOPOLOGY_RECENT_SETTLED_DETAIL_COUNT) {
      recentDetailIds.add(node.id);
    }
  }
  // Preserve dependency ancestors of pinned (active / alert / pending) nodes so
  // live Star Map bridge orbs and Git Graph branches stay connected.
  const taskById = new Map(allTaskNodes.map((node) => [node.id, node]));
  const ancestorQueue = [...pinnedNodes.map((node) => node.id)];
  const visitedAncestors = new Set<string>(ancestorQueue);
  while (ancestorQueue.length > 0) {
    const currentId = ancestorQueue.shift() as string;
    const current = taskById.get(currentId);
    if (!current) continue;
    for (const dep of current.depends_on) {
      if (visitedAncestors.has(dep) || !taskById.has(dep)) continue;
      visitedAncestors.add(dep);
      keptIds.add(dep);
      ancestorQueue.push(dep);
    }
  }

  const keptWorkers = workerNodes
    .filter((node) => keptIds.has(node.id))
    .map((node) =>
      isPinnedTopologyNode(node, options?.preserveNodeIds) || recentDetailIds.has(node.id)
        ? node
        : compactOlderSettledNode(node),
    );
  const keptReviewers = reviewerNodes
    .filter((node) => keptIds.has(node.id))
    .map((node) =>
      isPinnedTopologyNode(node, options?.preserveNodeIds) || recentDetailIds.has(node.id)
        ? node
        : compactOlderSettledNode(node),
    );

  const nodes = [
    brainNode(jobs, priority, pulse, brain, { hostAdapter: options?.hostAdapter }),
    ...keptWorkers,
    ...keptReviewers,
  ];
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edges: CockpitTopologyEdge[] = [];
  const seenEdges = new Set<string>();
  const addEdge = (from: string, to: string): void => {
    if (!from || !to || from === to || !nodeById.has(from) || !nodeById.has(to)) {
      return;
    }
    const key = `${from}\u0000${to}`;
    if (seenEdges.has(key)) {
      return;
    }
    seenEdges.add(key);
    edges.push({
      from,
      to,
      state: nodeById.get(to)?.status ?? "unknown",
    });
  };

  for (const root of foldedJobs.keys()) {
    const node = nodeById.get(root);
    if (!node) continue;
    const deps = (node.depends_on ?? []).filter(
      (dep) => dep !== root && nodeById.has(dep),
    );
    if (deps.length > 0) {
      for (const dep of deps) addEdge(dep, root);
      continue;
    }
    addEdge("brain", root);
  }

  return { batch_id: batchId, nodes, edges };
}
