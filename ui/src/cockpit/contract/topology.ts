/**
 * Topology contract: node/attempt/edge derivation.
 *
 * Explicit scheduler topology nodes and dashboard jobs converge here into the
 * same normalized node/edge shape.
 */

import { foldJobChains, logLines, readFileStats, readFiles } from "./jobs";
import type { FoldedJobChain, JobView } from "./jobs";
import { attentionFromJob, brainPillFor, isFailed, isRunning, isWarn, neutralAttention, nodeActivity, nodeOrbState, nodePill, nodeProvider, nodeTone, providerFor, providerFromValues, readAttention, readFailureDiagnostics, reviewFor, reviewerEngineFor } from "./lifecycle";
import { arr, firstText, num, pct, pick, rec, stamp, str } from "./schemas";
import type { Json } from "./schemas";
import type { CockpitAttempt, CockpitEdge, CockpitLifecycle, CockpitNode, CockpitTone } from "./types";
import type { OrbState } from "../../orbs";
import { executorBadge } from "../../executorRegistry";
import { normalizeOrbState } from "../../orbs";
import { t } from "../../i18n";
import { vendorFrom } from "../../orbs";
import { vendorLabel } from "../../labels";

export function attemptFromJob(job: JobView, fallbackIndex: number): CockpitAttempt {
  return {
    jobId: job.id,
    attemptIndex: job.attemptIndex ?? fallbackIndex,
    status: job.status,
    tone: nodeTone(job),
    pill: nodePill(job),
    orbState: nodeOrbState(job),
    vendor: job.vendor,
    provider: nodeProvider(job),
    model: job.model,
    elapsedSec: job.elapsedSec,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    activity: nodeActivity(job),
    summary: job.summary,
    diffStat: job.diffStat,
    review: reviewFor(job),
    files: job.files,
    logTail: job.logTail.slice(-8),
    tokens: job.tokens,
    cacheHit: job.cacheHit,
    sessionId: job.sessionId,
    failure_code: job.failureCode,
    failure_duration_sec: job.failureDurationSec,
    failure_touched_files: job.failureTouchedFiles,
    failure_detail: job.failureDetail,
  };
}

export function attemptsFromChain(chain: FoldedJobChain | undefined): CockpitAttempt[] {
  if (!chain) return [];
  return chain.attempts.map((job, index) => attemptFromJob(job, index));
}

export function buildNodes(jobs: readonly JobView[], lifecycle: CockpitLifecycle): { nodes: CockpitNode[]; edges: CockpitEdge[] } {
  if (jobs.length === 0) return { nodes: [], edges: [] };
  const { chains, originalToRoot } = foldJobChains(jobs);
  const workers = chains
    .slice()
    .sort((left, right) => {
      const rank = (chain: FoldedJobChain): number => {
        const job = chain.latest;
        return isFailed(job) || isWarn(job) ? 0 : isRunning(job) ? 1 : 2;
      };
      return rank(left) - rank(right);
    })
    .slice(0, 4);
  const workerIds = new Set(workers.map((chain) => chain.root));
  const brainOrb: OrbState =
    lifecycle === "tripped"
      ? "failed"
      : lifecycle === "warn"
        ? "stalled"
        // Workers are executing; the brain has yielded at 0 tokens, so keep it
        // calm instead of competing for visual motion with the active orbs.
        : lifecycle === "running"
          ? "queued"
          : lifecycle === "done"
            ? "completed"
            : "queued";
  const brainTone: CockpitTone =
    lifecycle === "tripped" ? "fail" : lifecycle === "warn" ? "warn" : lifecycle === "running" ? "queued" : lifecycle === "done" ? "pass" : "queued";
  const brainPill = brainPillFor(lifecycle);
  const nodes: CockpitNode[] = [
    {
      id: "brain",
      title: t("cockpit.brainTitle"),
      subtitle: t("cockpit.brainSubtitle"),
      vendor: "agy",
      provider: "google",
      model: "gemini",
      orbState: brainOrb,
      tone: brainTone,
      pill: brainPill,
      col: 0,
      row: 0,
      jobId: "",
      status: lifecycle,
      diffStat: "",
      elapsedSec: 0,
      tokens: 0,
      cacheHit: null,
      attemptCount: 1,
      attempts: [],
      activity: "",
      note: t(`cockpit.brainDetail.${lifecycle}`),
      review: null,
      files: [],
      logTail: [],
      summary: "",
      effectiveCwd: "",
      projectRoot: "",
      attention: neutralAttention(),
      dependsOn: [],
      createdAt: null,
      startedAt: null,
      finishedAt: null,
      endedAt: null,
      batchId: "",
      sessionId: "",
      failure_code: null,
      failure_duration_sec: null,
      failure_touched_files: false,
      failure_detail: null,
    },
  ];
  workers.forEach((chain, index) => {
    const job = chain.latest;
    const attempts = attemptsFromChain(chain);
    nodes.push({
      id: chain.root,
      title: `${vendorLabel(job.vendor)} · ${job.title}`,
      subtitle: executorBadge(job.executor),
      vendor: job.vendor,
      provider: nodeProvider(job),
      model: job.model,
      orbState: nodeOrbState(job),
      tone: nodeTone(job),
      pill: nodePill(job),
      col: 1,
      row: index,
      jobId: job.id,
      status: job.status,
      diffStat: job.diffStat,
      elapsedSec: job.elapsedSec,
      tokens: job.tokens,
      cacheHit: job.cacheHit,
      attemptCount: chain.attemptCount,
      attempts,
      activity: nodeActivity(job),
      note: "",
      review: reviewFor(job),
      files: job.files,
      logTail: job.logTail.length ? job.logTail.slice(-8) : [],
      summary: job.summary,
      effectiveCwd: job.effectiveCwd,
      projectRoot: job.projectRoot,
      attention: attentionFromJob(job),
      dependsOn: job.dependsOn,
      createdAt: job.startedAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      endedAt: job.finishedAt,
      batchId: job.batchId || "",
      sessionId: job.sessionId,
      failure_code: job.failureCode,
      failure_duration_sec: job.failureDurationSec,
      failure_touched_files: job.failureTouchedFiles,
      failure_detail: job.failureDetail,
    });
  });
  const reviews = workers.map((chain) => reviewFor(chain.latest));
  const hasReview = reviews.some((review) => review !== null);
  let reviewTone: CockpitTone = "queued";
  let reviewPill = t("cockpit.reviewPill.pending");
  let reviewOrb: OrbState = "queued";
  if (hasReview) {
    const rejected = reviews.some((review) => review?.status === "rejected");
    const pending = reviews.some((review) => review?.status === "pending");
    const approved = reviews.every((review) => review === null || review.status === "approved");
    if (rejected) {
      reviewTone = "fail";
      reviewPill = t("cockpit.reviewPill.rejected");
      reviewOrb = "failed";
    } else if (pending) {
      reviewTone = "verify";
      reviewPill = t("cockpit.reviewPill.reviewing");
      reviewOrb = "verifying";
    } else if (approved) {
      reviewTone = "pass";
      reviewPill = t("cockpit.reviewPill.approved");
      reviewOrb = "completed";
    }
    const reviewerEngine = reviewerEngineFor(workers.map((chain) => chain.latest));
    const crossReviewed = reviews.some((review) => review?.crossReviewed === true);
    nodes.push({
      id: "review",
      title: crossReviewed
        ? t("cockpit.review.title.cross")
        : t("cockpit.review.title.single"),
      subtitle: crossReviewed
        ? t("cockpit.review.subtitle.cross")
        : t("cockpit.review.subtitle.single"),
      vendor: reviewerEngine,
      provider: providerFor({ modelProvider: "", model: "" }),
      model: "",
      orbState: reviewOrb,
      tone: reviewTone,
      pill: reviewPill,
      col: 2,
      row: 0,
      jobId: "",
      status: "review",
      diffStat: "",
      elapsedSec: 0,
      tokens: 0,
      cacheHit: null,
      attemptCount: 1,
      attempts: [],
      activity: "",
      note:
        reviews.find((review) => review?.summary)?.summary || t("cockpit.review.note"),
      review: null,
      files: [],
      logTail: [],
      summary: "",
      effectiveCwd: workers[0]?.latest.effectiveCwd ?? "",
      projectRoot: workers[0]?.latest.projectRoot ?? "",
      attention: neutralAttention(),
      dependsOn: workers.map((chain) => chain.root),
      createdAt: null,
      startedAt: null,
      finishedAt: null,
      endedAt: null,
      batchId: "",
      sessionId: "",
      failure_code: null,
      failure_duration_sec: null,
      failure_touched_files: false,
      failure_detail: null,
    });
  }
  const edges: CockpitEdge[] = [];
  const seen = new Set<string>();
  const addEdge = (from: string, to: string, tone: CockpitTone): void => {
    if (!from || !to || from === to) return;
    const key = `${from}\u0000${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to, tone });
  };
  for (const chain of workers) {
    const node = nodes.find((candidate) => candidate.id === chain.root);
    if (!node) continue;
    const dependencies = [
      ...new Set(
        chain.latest.dependsOn
          .map((dependency) => originalToRoot.get(dependency) ?? dependency)
          .filter((dependency) => dependency !== node.id && workerIds.has(dependency)),
      ),
    ];
    if (dependencies.length === 0) addEdge("brain", node.id, node.tone);
    for (const dependency of dependencies) {
      const source = nodes.find((candidate) => candidate.id === dependency);
      addEdge(dependency, node.id, source?.tone === "fail" ? "fail" : node.tone);
    }
    if (hasReview) addEdge(node.id, "review", reviewTone);
  }
  return { nodes, edges };
}

/**
 * Derive edges from node columns when the payload omits them: brain (col 0) fans
 * out to every worker (col 1), and each worker feeds the downstream review node
 * (col 2). Tone always follows the *target* node so a failed review reddens the
 * incoming edge.
 */
export function edgesForNodes(nodes: readonly CockpitNode[]): CockpitEdge[] {
  const byCol = new Map<number, CockpitNode[]>();
  for (const node of nodes) {
    const list = byCol.get(node.col) ?? [];
    list.push(node);
    byCol.set(node.col, list);
  }
  const edges: CockpitEdge[] = [];
  const sources = byCol.get(0) ?? [];
  const workers = byCol.get(1) ?? [];
  const sinks = byCol.get(2) ?? [];
  for (const worker of workers) {
    for (const source of sources) edges.push({ from: source.id, to: worker.id, tone: worker.tone });
    for (const sink of sinks) edges.push({ from: worker.id, to: sink.id, tone: sink.tone });
  }
  return edges;
}

export function attemptTone(
  rawTone: string,
  orbState: OrbState | null,
  source: JobView | undefined,
): CockpitTone {
  if (rawTone === "pass" || rawTone === "run" || rawTone === "warn" || rawTone === "fail" || rawTone === "queued" || rawTone === "verify") {
    return rawTone;
  }
  if (orbState === "failed") return "fail";
  if (orbState === "completed") return "pass";
  if (orbState === "stalled" || orbState === "slow_warn") return "warn";
  if (orbState === "verifying") return "verify";
  if (orbState === "executing" || orbState === "thinking") return "run";
  if (source) return nodeTone(source);
  return "queued";
}

export function readTopologyAttempt(
  entry: Json,
  source: JobView | undefined,
  fallbackIndex: number,
): CockpitAttempt | null {
  const jobId = firstText(
    pick(entry, "job_id", "jobId", "id"),
    source?.id,
  );
  if (!jobId) return null;
  const rawOrbState = normalizeOrbState(str(pick(entry, "orb_state", "orbState", "state")));
  const orbState = rawOrbState ?? (source ? nodeOrbState(source) : "queued");
  const tone = attemptTone(str(pick(entry, "tone")).toLowerCase(), rawOrbState, source);
  const status = firstText(pick(entry, "status", "state"), source?.status, "unknown");
  const diffStat = firstText(pick(entry, "diff_stat", "diffStat"), source?.diffStat);
  const outside = source?.diffScope?.outside ?? [];
  const nodeFiles = readFiles(
    pick(entry, "changed_files", "changedFiles", "files"),
    outside,
    readFileStats(entry, diffStat),
  );
  const files = nodeFiles.length ? nodeFiles : (source?.files ?? []);
  const attemptIndex = num(pick(entry, "attempt_index", "attemptIndex"));
  const providerRaw = firstText(pick(entry, "model_provider", "modelProvider", "provider"));
  const model = firstText(pick(entry, "resolved_model", "model", "model_name"), source?.model);
  const vendor = vendorFrom(firstText(pick(entry, "vendor", "executor"), source?.executor));
  return {
    jobId,
    attemptIndex: attemptIndex ?? fallbackIndex,
    status,
    tone,
    pill: firstText(pick(entry, "pill", "status_label", "statusLabel"), source ? nodePill(source) : ""),
    orbState,
    vendor,
    provider: source
      ? nodeProvider(source)
      : providerFromValues(providerRaw, model),
    model,
    elapsedSec: Math.max(0, num(pick(entry, "elapsed_sec", "elapsedSec")) ?? source?.elapsedSec ?? 0),
    startedAt: stamp(pick(entry, "started_at", "startedAt", "created_at", "createdAt")) ?? source?.startedAt ?? null,
    finishedAt: stamp(pick(entry, "finished_at", "finishedAt", "ended_at", "endedAt")) ?? source?.finishedAt ?? null,
    activity: firstText(pick(entry, "activity"), source?.activity),
    summary: firstText(pick(entry, "summary", "summary_excerpt", "summaryExcerpt"), source?.summary),
    diffStat,
    review: source ? reviewFor(source) : null,
    files,
    logTail: (() => {
      const emitted = logLines(pick(entry, "log_tail", "logTail")).slice(-8);
      return emitted.length ? emitted : (source?.logTail.slice(-8) ?? []);
    })(),
    tokens: source?.tokens ?? Math.max(0, num(pick(entry, "tokens", "total_tokens")) ?? 0),
    cacheHit: source?.cacheHit ?? pct(pick(entry, "cache_hit_rate", "cacheHitRate")),
    sessionId: firstText(pick(entry, "session_id", "sessionId"), source?.sessionId),
    ...readFailureDiagnostics(entry, source),
  };
}

export function readTopologyNodes(value: unknown, jobs: readonly JobView[], lifecycle: CockpitLifecycle): CockpitNode[] {
  const { chains, originalToRoot } = foldJobChains(jobs);
  const chainByRoot = new Map(chains.map((chain) => [chain.root, chain]));
  return arr(value)
    .map((entry): CockpitNode | null => {
      const node = rec(entry);
      const id = firstText(pick(node, "id", "node_id", "key"));
      if (!id) return null;
      const rawJobId = firstText(pick(node, "job_id", "jobId"));
      const reserved = id === "brain" || id === "review";
      // `buildCockpitState()` emits the latest job id on a folded node and uses
      // the chain root as the node id; recover whichever source is available.
      const fallbackId = id.startsWith("job:") ? id.slice(4) : id;
      const sourceCandidate = reserved
        ? undefined
        : jobs.find((job) => job.id === rawJobId) ?? jobs.find((job) => job.id === fallbackId);
      const chain = reserved
        ? undefined
        : (sourceCandidate ? chainByRoot.get(originalToRoot.get(sourceCandidate.id) ?? sourceCandidate.id) : undefined) ??
          chainByRoot.get(id);
      const source = chain?.latest ?? sourceCandidate;
      const canonicalId = chain?.root ?? id;
      const jobId = source?.id ?? rawJobId;
      const rawState = str(pick(node, "state", "orb_state", "orbState"));
      const colRaw = num(pick(node, "col", "column"));
      const kind = str(pick(node, "kind")).toLowerCase();
      const col: 0 | 1 | 2 =
        colRaw === 0
          ? 0
          : colRaw === 1
            ? 1
            : colRaw === 2
              ? 2
              : kind === "brain" || canonicalId === "brain"
                ? 0
                : kind === "reviewer"
                  ? 2
                  : 1;
      const rawTone = str(pick(node, "tone")).toLowerCase();
      const orbState = normalizeOrbState(rawState);
      const tone = attemptTone(rawTone, orbState, source);
      const providedFiles = readFiles(
        pick(node, "changed_files", "changedFiles", "files"),
        source?.diffScope?.outside ?? [],
        readFileStats(node, firstText(pick(node, "diff_stat", "diffStat"), source?.diffStat)),
      );
      const nodeFiles = providedFiles.length ? providedFiles : (source?.files ?? []);
      const isBrainNode = canonicalId === "brain" || (kind === "brain" && col === 0);
      const calmBrain = isBrainNode && lifecycle === "running";
      const effectiveOrbState: OrbState = calmBrain ? "queued" : orbState ?? (source ? nodeOrbState(source) : "queued");
      const effectiveTone: CockpitTone = calmBrain ? "queued" : tone;
      const rawAttempts = arr(pick(node, "attempts"));
      const attempts = rawAttempts.length
        ? rawAttempts
            .map((attempt, index) => {
              const attemptRaw = rec(attempt);
              const attemptJobId = firstText(pick(attemptRaw, "job_id", "jobId", "id"));
              const attemptSource = jobs.find((job) => job.id === attemptJobId) ?? undefined;
              return readTopologyAttempt(attemptRaw, attemptSource, index);
            })
            .filter((attempt): attempt is CockpitAttempt => attempt !== null)
        : attemptsFromChain(chain);
      const explicitAttempts = num(pick(node, "attempt_count", "attemptCount"));
      const attemptCount = Math.max(1, attempts.length, explicitAttempts ?? 0, chain?.attemptCount ?? 0);
      return {
        id: canonicalId,
        title: firstText(
      pick(node, "title", "name"),
      source?.title,
      t("cockpit.nodeDefault"),
    ),
        subtitle: firstText(pick(node, "subtitle", "cap"), source ? vendorLabel(source.vendor) : firstText(pick(node, "executor"), "")),
        vendor: vendorFrom(firstText(pick(node, "vendor"), pick(node, "executor"), source?.executor)),
        provider: source
          ? nodeProvider(source)
          : providerFromValues(
              firstText(pick(node, "model_provider", "modelProvider", "provider")),
              firstText(pick(node, "model"), pick(node, "resolved_model")),
            ),
        model: firstText(pick(node, "resolved_model", "model", "model_name"), source?.model),
        orbState: effectiveOrbState,
        tone: effectiveTone,
        pill: isBrainNode
          ? brainPillFor(lifecycle)
          : firstText(
              pick(node, "pill", "status_label", "statusLabel"),
              source ? nodePill(source) : "",
            ),
        col,
        row: num(pick(node, "row")) ?? 0,
        jobId,
        status: firstText(pick(node, "status"), source?.status),
        diffStat: firstText(pick(node, "diff_stat", "diffStat"), source?.diffStat),
        elapsedSec: Math.max(
          0,
          num(pick(node, "elapsed_sec", "elapsedSec")) ?? source?.elapsedSec ?? 0,
        ),
        tokens: source?.tokens ?? Math.max(0, num(pick(node, "tokens", "total_tokens")) ?? 0),
        cacheHit: source?.cacheHit ?? pct(pick(node, "cache_hit_rate", "cacheHitRate")),
        attemptCount,
        attempts,
        activity: calmBrain
          ? t("cockpit.brainActivity.working")
          : firstText(pick(node, "activity"), source?.activity),
        note: firstText(pick(node, "note", "detail"), ""),
        review: source ? reviewFor(source) : null,
        files: nodeFiles,
        summary: firstText(
          pick(node, "summary"),
          source?.summary,
          pick(node, "summary_excerpt", "summaryExcerpt"),
        ),
        logTail: (() => {
          const emitted = logLines(pick(node, "log_tail", "logTail")).slice(-8);
          return emitted.length ? emitted : (source?.logTail.slice(-8) ?? []);
        })(),
        effectiveCwd: firstText(
          pick(node, "effective_cwd", "effectiveCwd", "cwd"),
          source?.effectiveCwd,
        ),
        projectRoot: firstText(pick(node, "project_root", "projectRoot"), source?.projectRoot),
        attention: isBrainNode
          ? neutralAttention()
          : pick(node, "attention") !== undefined
            ? readAttention(pick(node, "attention"))
            : attentionFromJob(source),
        dependsOn: (() => {
          const raw = arr(pick(node, "depends_on", "dependsOn", "dependencies"))
            .map((dependency) => typeof dependency === "string" ? dependency : firstText(pick(rec(dependency), "job_id", "jobId", "id")))
            .filter(Boolean);
          return raw.length ? raw : (source?.dependsOn ?? []);
        })(),
        createdAt: stamp(pick(node, "created_at", "createdAt")) ?? source?.startedAt ?? null,
        startedAt: stamp(pick(node, "started_at", "startedAt")) ?? source?.startedAt ?? null,
        finishedAt: stamp(pick(node, "finished_at", "finishedAt", "ended_at", "endedAt")) ?? source?.finishedAt ?? null,
        endedAt: stamp(pick(node, "ended_at", "endedAt", "finished_at", "finishedAt")) ?? source?.finishedAt ?? null,
        batchId: firstText(pick(node, "batch_id", "batchId"), source?.batchId ?? ""),
        sessionId: isBrainNode ? "" : firstText(pick(node, "session_id", "sessionId"), source?.sessionId),
        ...(typeof pick(node, "native_open_supported", "nativeOpenSupported") === "boolean"
          ? {
              nativeOpenSupported:
                pick(node, "native_open_supported", "nativeOpenSupported") === true,
            }
          : {}),
        ...readFailureDiagnostics(node, source),
      };
    })
    .filter((node): node is CockpitNode => node !== null);
}

/**
 * Defensive second pass: a host may emit one topology node per resume attempt.
 * Merge those duplicates by chain root and remap every edge.
 */
export function foldTopologyNodes(
  nodes: readonly CockpitNode[],
  jobs: readonly JobView[],
): { nodes: CockpitNode[]; alias: Map<string, string> } {
  const { chains, originalToRoot } = foldJobChains(jobs);
  const chainByRoot = new Map(chains.map((chain) => [chain.root, chain]));
  const alias = new Map<string, string>();
  for (const job of jobs) {
    const root = originalToRoot.get(job.id) ?? job.id;
    alias.set(job.id, root);
    alias.set(`job:${job.id}`, root);
  }
  const groups = new Map<string, CockpitNode[]>();
  for (const node of nodes) {
    const reserved = node.id === "brain" || node.id === "review";
    const canonical = reserved
      ? node.id
      : alias.get(node.jobId) ?? chainByRoot.get(node.id)?.root ?? node.id;
    alias.set(node.id, canonical);
    const group = groups.get(canonical) ?? [];
    group.push(node);
    groups.set(canonical, group);
  }
  const folded: CockpitNode[] = [];
  for (const [id, group] of groups) {
    const chain = chainByRoot.get(id);
    const latestJobId = chain?.latest.id;
    const base = group.find((node) => node.jobId === latestJobId) ?? group[group.length - 1] as CockpitNode;
    const byJob = new Map<string, CockpitAttempt>();
    for (const node of group) {
      for (const attempt of node.attempts) byJob.set(attempt.jobId, attempt);
    }
    if (byJob.size === 0) {
      for (const attempt of attemptsFromChain(chain)) byJob.set(attempt.jobId, attempt);
    }
    const attempts = [...byJob.values()].sort((left, right) => {
      if (left.attemptIndex !== right.attemptIndex) return left.attemptIndex - right.attemptIndex;
      return (left.startedAt ?? 0) - (right.startedAt ?? 0);
    });
    folded.push({
      ...base,
      id,
      attemptCount: Math.max(1, base.attemptCount, attempts.length, group.length, chain?.attemptCount ?? 0),
      attempts,
    });
  }
  return { nodes: folded, alias };
}
