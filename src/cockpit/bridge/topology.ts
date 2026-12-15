// Star Map / Git Graph node, chain and edge construction.
import { neutralAttention } from "./attention";
import {
  changedFileStats,
  diffScopeFor,
  failureDiagnosticsFor,
  nullableTimestamp,
  reviewInfo,
} from "./jobs_view";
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
export function attemptFromJob(job: Dict, fallbackIndex: number): CockpitTopologyAttempt {
  const attemptIndex = asNumber(job.attempt_index, Number.NaN);
  return {
    job_id: asString(job.job_id),
    attempt_index: Number.isFinite(attemptIndex) ? Math.max(0, Math.trunc(attemptIndex)) : fallbackIndex,
    status: statusText(job.status) || "unknown",
    executor: asString(job.executor, "unknown"),
    model_provider: asString(job.model_provider),
    model: asString(job.resolved_model),
    orb_state: asString(job.orb_state, "queued"),
    activity: asString(job.activity_label) || asString(job.stage),
    diff_scope: diffScopeFor(job),
    diff_stat: asString(job.diff_stat),
    summary_excerpt: asString(job.summary_preview),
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
    changed_files: Array.isArray(job.changed_files) ? job.changed_files.map(String) : [],
    changed_file_stats: changedFileStats(job),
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
  return {
    id: overrides.id || asString(job.job_id),
    kind: role === "reviewer" ? "reviewer" : "worker",
    title: asString(job.task_title) || asString(job.job_id),
    job_id: asString(job.job_id),
    parent_job_id: asString(job.parent_job_id) || null,
    root_job_id: asString(job.root_job_id) || asString(job.job_id),
    attempt_index: overrides.attemptIndex ?? Math.max(0, asInt(job.attempt_index)),
    attempt_count: Math.max(1, overrides.attemptCount ?? asInt(job.attempt_count, 1)),
    attempts: overrides.attempts ?? [attemptFromJob(job, 0)],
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
    changed_files: Array.isArray(job.changed_files) ? job.changed_files.map(String) : [],
    changed_file_stats: changedFileStats(job),
    diff_stat: asString(job.diff_stat),
    summary_excerpt: asString(job.summary_preview),
    elapsed_sec: asNumber(job.elapsed_sec),
    session_id: asString(job.session_id) || null,
    ...failureDiagnosticsFor(job),
    effective_cwd: asString(job.effective_cwd) || asString(job.project_root) || null,
    project_root: asString(job.project_root) || null,
    attention: neutralAttention(),
  };
}

export function brainNode(
  jobs: Dict[],
  priority: CockpitPriorityState,
  pulse: CockpitPulse,
  brain: CockpitBrain,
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
  return {
    id: "brain",
    kind: "brain",
    title: "AGY 大脑",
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
    executor: "agy",
    model_provider: "google",
    model: "gemini",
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
    const attempts = ordered.map((attempt, index) => attemptFromJob(attempt, index));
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

  const nodes = [brainNode(jobs, priority, pulse, brain), ...workerNodes, ...reviewerNodes];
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
