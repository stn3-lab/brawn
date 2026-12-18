// Attention classification for folded job chains (retry / downstream / dismiss).
import {
  findAttentionDismissal,
  readAttentionDismissed,
} from "../../wake/attention";
import {
  normalizeTaskResolution,
  resolutionTimestamp,
  type TaskResolution,
} from "../../jobs/resolution";
import {
  ABNORMAL_FAILURE_STATUSES,
  ACTIVE_TASK_STATUSES,
  SILENT_TERMINAL_STATUSES,
} from "../../jobs/status";
import {
  asInt,
  asNumber,
  asString,
  chainRootId,
  isDict,
  reviewStatusFor,
  statusText,
} from "./shared";
import type { CockpitAttention, CockpitAttentionCode, Dict } from "./types";
export function neutralAttention(): CockpitAttention {
  return {
    active: false,
    code: null,
    source_job_id: null,
    resolved: false,
    resolved_by: null,
    resolved_by_job_id: null,
    resolved_at: null,
  };
}

const FAILED_ATTENTION_STATUSES = ABNORMAL_FAILURE_STATUSES;
const NON_TERMINAL_ATTENTION_STATUSES = ACTIVE_TASK_STATUSES;

export function isTerminalJob(job: Dict): boolean {
  return !NON_TERMINAL_ATTENTION_STATUSES.has(statusText(job.status));
}

export function failureCodeFor(job: Dict): CockpitAttentionCode {
  if (FAILED_ATTENTION_STATUSES.has(statusText(job.status))) {
    return "failed";
  }
  const review = reviewStatusFor(job);
  if (review === "changes_requested" || review === "rejected") {
    return "changes_requested";
  }
  return null;
}

/** A completed attempt whose exit code and review did not block. */
export function isCleanTerminal(job: Dict): boolean {
  if (statusText(job.status) !== "completed") {
    return false;
  }
  const exitCode = asNumber(job.exit_code, Number.NaN);
  if (Number.isFinite(exitCode) && exitCode !== 0) {
    return false;
  }
  const review = reviewStatusFor(job);
  if (review === "changes_requested" || review === "rejected") {
    return false;
  }
  return true;
}

export function attentionTimestamp(job: Dict, fallback: number): number {
  const finished = asNumber(job.finished_at, Number.NaN);
  if (Number.isFinite(finished)) {
    return finished;
  }
  const created = asNumber(job.created_at, Number.NaN);
  return Number.isFinite(created) ? created : fallback;
}

/** Earliest start/create timestamp for one job, or null when unavailable. */
export function batchFirstTimestamp(job: Dict): number | null {
  const values = [job.created_at, job.started_at]
    .map((value) => asNumber(value, Number.NaN))
    .filter((value) => Number.isFinite(value));
  return values.length > 0 ? Math.min(...values) : null;
}

/** Latest end/update timestamp for one job, or null when unavailable. */
export function batchLatestTimestamp(job: Dict): number | null {
  const endValues = [job.finished_at, job.updated_at, job.ended_at]
    .map((value) => asNumber(value, Number.NaN))
    .filter((value) => Number.isFinite(value));
  if (endValues.length > 0) {
    return Math.max(...endValues);
  }
  return batchFirstTimestamp(job);
}

/** Persisted explicit resolution on any attempt in a folded chain. */
function explicitResolutionFor(
  ordered: Dict[],
): { job: Dict; resolution: TaskResolution | null } | null {
  for (const job of [...ordered].reverse()) {
    const resolution = normalizeTaskResolution(job.resolution);
    if (resolution !== null) {
      return { job, resolution };
    }
    if (job.resolved_by_brain === true) {
      return { job, resolution: null };
    }
  }
  return null;
}

export function attentionRoot(job: Dict, byId: ReadonlyMap<string, Dict>): string {
  const id = asString(job.job_id);
  return id ? chainRootId(job, byId) : "";
}

export function dependsOnAny(job: Dict, ids: ReadonlySet<string>): boolean {
  const deps = Array.isArray(job.depends_on) ? job.depends_on : [];
  return deps.some((value) => ids.has(asString(value)));
}

export function resolvedByRetryAttention(
  earlier: Dict,
  latest: Dict,
  code: CockpitAttentionCode,
  fallbackAt: number,
): CockpitAttention {
  return {
    active: false,
    code,
    source_job_id: asString(earlier.job_id) || null,
    resolved: true,
    resolved_by: "retry",
    resolved_by_job_id: asString(latest.job_id) || null,
    resolved_at: attentionTimestamp(latest, fallbackAt),
  };
}

/**
 * True when a job was pure read-only exploration that touched nothing.
 *
 * Only an `explorer` failure may be auto-resolved by later same-batch progress.
 * A `reviewer` is read-only too, but its verdict is the batch's safety gate:
 * silently clearing a failed review because a later implementer wrote files is
 * exactly the failure mode this rule must not create. Readers/other read-only
 * roles are likewise excluded. An explorer that produced a diff is no longer
 * throwaway recon either.
 */
export function isReadOnlyExploration(job: Dict): boolean {
  if (statusText(job.role) !== "explorer") return false;
  if (statusText(job.mode) !== "read_only") return false;
  if (asInt(job.changed_files_count) > 0) return false;
  if (asInt(job.files_changed) > 0) return false;
  if (Array.isArray(job.changed_files) && job.changed_files.length > 0) return false;
  const diffScope = isDict(job.diff_scope) ? job.diff_scope : {};
  if (asInt(diffScope.files_changed) > 0) return false;
  if (Array.isArray(diffScope.changed_files) && diffScope.changed_files.length > 0) {
    return false;
  }
  return true;
}

/** A completed write/implementation job that proves its batch moved forward. */
export function isCompletedImplementation(job: Dict): boolean {
  if (statusText(job.status) !== "completed") return false;
  const role = statusText(job.role);
  const phase = statusText(job.phase);
  const mode = statusText(job.mode);
  return role === "implementer" || phase === "execute" || mode === "workspace_write";
}

/** Later-of(created_at, finished_at) for a job, used to order batch progress. */
export function batchProgressTimestamp(job: Dict): number {
  const values = [job.created_at, job.finished_at, job.updated_at]
    .map((value) => asNumber(value, Number.NaN))
    .filter((value) => Number.isFinite(value));
  return values.length > 0 ? Math.max(...values) : 0;
}

/**
 * Classify attention for every folded chain.
 *
 * A chain only becomes active while its latest attempt is genuinely blocked.
 * Historical failures are marked resolved when a later retry succeeded, when a
 * later clean job transitively depends on the failing attempt (Brain-dispatched
 * fix), when a newer batch superseded an older one, or when the user explicitly
 * dismissed the node.
 */
export function attentionForJobs(
  jobsInput: Dict[],
  options: {
    stateDir?: string | null;
    conversationId?: string | null;
    now?: number;
  } = {},
): Map<string, CockpitAttention> {
  const jobs = [...jobsInput].sort(
    (left, right) => asNumber(left.created_at) - asNumber(right.created_at),
  );
  const now = asNumber(options.now, Date.now() / 1000);
  const byId = new Map<string, Dict>();
  for (const job of jobs) {
    const id = asString(job.job_id);
    if (id) {
      byId.set(id, job);
    }
  }

  const chains = new Map<string, Dict[]>();
  const originalToNode = new Map<string, string>();
  for (const job of jobs) {
    const id = asString(job.job_id);
    if (!id) continue;
    const root = attentionRoot(job, byId);
    const chain = chains.get(root) ?? [];
    chain.push(job);
    chains.set(root, chain);
    originalToNode.set(id, root);
  }

  const orderedChains = new Map<string, Dict[]>();
  const latestByRoot = new Map<string, Dict>();
  for (const [root, chain] of chains) {
    const ordered = [...chain].sort((left, right) => {
      const leftIndex = asNumber(left.attempt_index, -1);
      const rightIndex = asNumber(right.attempt_index, -1);
      if (leftIndex !== rightIndex) return leftIndex - rightIndex;
      return asNumber(left.created_at) - asNumber(right.created_at);
    });
    orderedChains.set(root, ordered);
    if (ordered.length > 0) {
      latestByRoot.set(root, ordered[ordered.length - 1] as Dict);
    }
  }

  // Directed dependency graph between *folded* nodes: an edge `dependency ->
  // dependent` means any round of the dependent chain listed the dependency in
  // `depends_on`. Using every round (not just the latest) keeps edges alive
  // when a retry is resumed without repeating the original dependency list.
  const descendants = new Map<string, Set<string>>();
  for (const [root, chain] of orderedChains) {
    for (const attempt of chain) {
      const deps = Array.isArray(attempt.depends_on) ? attempt.depends_on : [];
      for (const rawDep of deps) {
        const dep = originalToNode.get(asString(rawDep)) ?? asString(rawDep);
        if (!dep || dep === root || !latestByRoot.has(dep)) {
          continue;
        }
        const children = descendants.get(dep) ?? new Set<string>();
        children.add(root);
        descendants.set(dep, children);
      }
    }
  }

  let dismissedStore = null;
  try {
    dismissedStore = options.stateDir
      ? readAttentionDismissed(options.stateDir)
      : null;
  } catch {
    dismissedStore = null;
  }

  // `superseded` needs ordered, non-overlapping batches. A batch is eligible
  // when it has at least one cleanly completed or currently running job;
  // failures from any strictly earlier batch are history, not live work.
  // Unbatched ad-hoc jobs are deliberately absent: they can never supersede an
  // explicit batch, and they cannot supersede each other.
  const batchInfo = new Map<
    string,
    {
      key: string;
      first_at: number;
      latest_at: number;
      latest_job: Dict | null;
      eligible: boolean;
    }
  >();
  for (const job of jobs) {
    const key = asString(job.batch_id).trim();
    if (!key) continue;
    const firstAt = batchFirstTimestamp(job);
    const latestAt = batchLatestTimestamp(job);
    const current = batchInfo.get(key) ?? {
      key,
      first_at: Number.POSITIVE_INFINITY,
      latest_at: Number.NEGATIVE_INFINITY,
      latest_job: null,
      eligible: false,
    };
    if (firstAt !== null && firstAt < current.first_at) {
      current.first_at = firstAt;
    }
    if (latestAt !== null && latestAt >= current.latest_at) {
      current.latest_at = latestAt;
      current.latest_job = job;
    }
    if (statusText(job.status) === "running" || isCleanTerminal(job)) {
      current.eligible = true;
    }
    batchInfo.set(key, current);
  }

  const result = new Map<string, CockpitAttention>();
  for (const [root, ordered] of orderedChains) {
    const latest = ordered[ordered.length - 1];
    if (!isTerminalJob(latest)) {
      result.set(root, neutralAttention());
      continue;
    }
    const latestCanceled = SILENT_TERMINAL_STATUSES.has(statusText(latest.status));
    const latestFailure = failureCodeFor(latest);
    const earlierFailure =
      latestFailure === null
        ? [...ordered.slice(0, -1)].reverse().find((job) => failureCodeFor(job) !== null) ?? null
        : null;
    // Unified persisted resolution (resumed / superseded / dismissed) wins
    // over every deterministic rule below. Legacy `resolved_by_brain` is still
    // honoured for tasks written before `resolution` existed.
    const explicit = explicitResolutionFor(ordered);
    if (
      explicit !== null &&
      (latestFailure !== null || earlierFailure !== null || latestCanceled)
    ) {
      const source =
        latestFailure !== null
          ? latest
          : earlierFailure !== null
            ? earlierFailure
            : latest;
      const resolution = explicit.resolution;
      const kind = resolution?.kind ?? null;
      const explicitBrain =
        explicit.job.resolved_by_brain === true &&
        asString(explicit.job.resolved_by) === "brain";
      const resolvedAt =
        resolutionTimestamp(resolution) ??
        asNumber(explicit.job.resolved_at, Number.NaN);
      result.set(root, {
        active: false,
        code: failureCodeFor(source),
        source_job_id: asString(source.job_id) || null,
        resolved: true,
        resolved_by: explicitBrain
          ? "brain"
          : kind === "resumed"
            ? "resumed"
            : kind === "superseded"
              ? "superseded"
              : kind === "dismissed"
                ? "dismissed"
                : "brain",
        resolved_by_job_id:
          resolution?.by_task_id ??
          (explicitBrain ? asString(explicit.job.job_id) || null : null),
        resolved_at: Number.isFinite(resolvedAt)
          ? resolvedAt
          : attentionTimestamp(explicit.job, now),
      });
      continue;
    }
    if (latestFailure === null) {
      if (latestCanceled) {
        // Deliberately canceled work stays silent even for legacy records
        // written before `cancel_task` persisted `resolution`.
        const source = earlierFailure ?? latest;
        result.set(root, {
          active: false,
          code: earlierFailure ? failureCodeFor(earlierFailure) : null,
          source_job_id: asString(source.job_id) || null,
          resolved: true,
          resolved_by: "dismissed",
          resolved_by_job_id: null,
          resolved_at: attentionTimestamp(latest, now),
        });
      } else if (earlierFailure !== null && isCleanTerminal(latest)) {
        result.set(
          root,
          resolvedByRetryAttention(
            earlierFailure,
            latest,
            failureCodeFor(earlierFailure),
            now,
          ),
        );
      } else {
        result.set(root, neutralAttention());
      }
      continue;
    }

    const chainIds = new Set(ordered.map((job) => asString(job.job_id)).filter(Boolean));
    chainIds.add(root);
    const source = latest;
    const sourceAt = attentionTimestamp(source, now);

    // Same-batch progress: a read-only exploration failure is superseded by a
    // later completed implementation job *in the same batch*. The explorer was
    // a throwaway recon step; once the batch's real write work landed, its
    // failure is history. Failed write/implementer jobs are NEVER auto-resolved
    // this way — a broken write still needs the Brain or a human.
    if (isReadOnlyExploration(source)) {
      const batchKey = asString(source.batch_id).trim();
      if (batchKey) {
        const sourceAtBatch = attentionTimestamp(source, now);
        const progressedInto = jobs.find(
          (candidate) =>
            asString(candidate.batch_id).trim() === batchKey &&
            asString(candidate.job_id) !== asString(source.job_id) &&
            isCompletedImplementation(candidate) &&
            batchProgressTimestamp(candidate) > sourceAtBatch,
        );
        if (progressedInto) {
          result.set(root, {
            active: false,
            code: latestFailure,
            source_job_id: asString(source.job_id) || null,
            resolved: true,
            resolved_by: "batch_progressed",
            resolved_by_job_id: asString(progressedInto.job_id) || null,
            resolved_at: batchProgressTimestamp(progressedInto),
          });
          continue;
        }
      }
    }

    // Transitive downstream: a failure is resolved when *any* descendant (1+
    // hops via depends_on) later completed cleanly. BFS also handles the
    // A fails -> B fails -> C succeeds shape: both A and B point at C.
    let downstream: Dict | null = null;
    const visited = new Set<string>([root]);
    const queue = [...(descendants.get(root) ?? [])];
    while (queue.length > 0) {
      const nodeId = queue.shift() as string;
      if (visited.has(nodeId)) continue;
      visited.add(nodeId);
      const nodeLatest = latestByRoot.get(nodeId);
      if (nodeLatest) {
        if (
          isCleanTerminal(nodeLatest) &&
          attentionTimestamp(nodeLatest, now) + 1e-9 >= sourceAt &&
          (downstream === null ||
            asNumber(nodeLatest.created_at) < asNumber(downstream.created_at))
        ) {
          downstream = nodeLatest;
        }
        for (const child of descendants.get(nodeId) ?? []) {
          if (!visited.has(child)) queue.push(child);
        }
      }
    }
    if (downstream !== null) {
      result.set(root, {
        active: false,
        code: latestFailure,
        source_job_id: asString(source.job_id) || null,
        resolved: true,
        resolved_by: "downstream",
        resolved_by_job_id: asString(downstream.job_id) || null,
        resolved_at: attentionTimestamp(downstream, now),
      });
      continue;
    }

    // Cross-batch superseding: an unresolved failure in an older explicit
    // batch is no longer a live alert once a newer explicit batch has clean or
    // running work. Batches must progress sequentially: the later batch's
    // earliest start must be strictly after the earlier batch's latest
    // end/update. Overlapping concurrent batches never supersede each other.
    const sourceBatchKey = asString(source.batch_id).trim();
    const sourceBatch = sourceBatchKey ? batchInfo.get(sourceBatchKey) : null;
    if (sourceBatch) {
      let supersedingBatch: {
        key: string;
        first_at: number;
        latest_at: number;
        latest_job: Dict | null;
        eligible: boolean;
      } | null = null;
      for (const batch of batchInfo.values()) {
        if (!batch.eligible || batch.key === sourceBatch.key) continue;
        // `first_at`/`latest_at` can be non-finite when a batch has no usable
        // timestamps; without real bounds no sequential order is provable.
        if (
          !Number.isFinite(batch.first_at) ||
          !Number.isFinite(sourceBatch.latest_at)
        ) {
          continue;
        }
        if (!(batch.first_at > sourceBatch.latest_at)) continue;
        if (
          supersedingBatch === null ||
          batch.latest_at > supersedingBatch.latest_at ||
          (batch.latest_at === supersedingBatch.latest_at &&
            batch.first_at > supersedingBatch.first_at)
        ) {
          supersedingBatch = batch;
        }
      }
      if (supersedingBatch !== null) {
        const representative = supersedingBatch.latest_job;
        result.set(root, {
          active: false,
          code: latestFailure,
          source_job_id: asString(source.job_id) || null,
          resolved: true,
          resolved_by: "superseded",
          resolved_by_job_id: representative ? asString(representative.job_id) || null : null,
          resolved_at: supersedingBatch.latest_at,
        });
        continue;
      }
    }

    const dismissed =
      dismissedStore === null
        ? null
        : findAttentionDismissal(
            String(options.stateDir),
            {
              conversationId: options.conversationId ?? null,
              nodeId: root,
              jobIds: chainIds,
            },
            dismissedStore,
          );
    if (dismissed !== null) {
      result.set(root, {
        active: false,
        code: latestFailure,
        source_job_id: asString(source.job_id) || null,
        resolved: true,
        resolved_by: "dismissed",
        resolved_by_job_id: dismissed.job_id || null,
        resolved_at: dismissed.dismissed_at || now,
      });
      continue;
    }

    result.set(root, {
      active: true,
      code: latestFailure,
      source_job_id: asString(source.job_id) || null,
      resolved: false,
      resolved_by: null,
      resolved_by_job_id: null,
      resolved_at: null,
    });
  }
  return result;
}

