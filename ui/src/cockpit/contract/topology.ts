/**
 * Topology contract: node, attempt and edge normalization.
 */

import { executorBadge } from "../../executorRegistry";
import { t } from "../../i18n";
import { normalizeOrbState, vendorFrom } from "../../orbs";
import type { OrbState } from "../../orbs";
import { foldJobChains, logLines, readDependsOn, readFileStats, readFiles } from "./jobs";
import type { FoldedJobChain, JobView } from "./jobs";
import {
  attentionFromJob,
  brainPillFor,
  isFailed,
  isRunning,
  isWarn,
  neutralAttention,
  nodeActivity,
  nodeOrbState,
  nodePill,
  nodeTone,
  providerFor,
  readAttention,
  readFailureDiagnostics,
  reviewFor,
  reviewerEngineFor,
} from "./lifecycle";
import { bool, COCKPIT_TONES, arr, getNum, getPct, getStamp, hasKeys, mapList, nn, oneOfNull, pick, rec, str, text } from "./schemas";
import type { Json } from "./schemas";
import type { CockpitAttempt, CockpitEdge, CockpitLifecycle, CockpitNode, CockpitTaskFields, CockpitTone } from "./types";

type ChainFold = ReturnType<typeof foldJobChains>;

const BRAIN_ORB: Record<CockpitLifecycle, OrbState> = {
  tripped: "failed", warn: "stalled", running: "queued", done: "completed", idle: "queued",
};
const BRAIN_TONE: Record<CockpitLifecycle, CockpitTone> = {
  tripped: "fail", warn: "warn", running: "queued", done: "pass", idle: "queued",
};
const ORB_TO_TONE: Partial<Record<OrbState, CockpitTone>> = {
  failed: "fail", completed: "pass", stalled: "warn", slow_warn: "warn", verifying: "verify", executing: "run", thinking: "run",
};

function baseNode(
  overrides: Partial<CockpitNode> & Pick<CockpitNode, "id" | "title" | "subtitle" | "vendor" | "orbState" | "tone" | "pill" | "col" | "status">,
): CockpitNode {
  return {
    provider: "", model: "", row: 0, jobId: "", diffStat: "", elapsedSec: 0, tokens: 0, cacheHit: null,
    attemptCount: 1, attempts: [], activity: "", note: "", review: null, files: [], logTail: [], summary: "",
    effectiveCwd: "", projectRoot: "", attention: neutralAttention(), dependsOn: [],
    createdAt: null, startedAt: null, finishedAt: null, endedAt: null, batchId: "", sessionId: "",
    failure_code: null, failure_duration_sec: null, failure_touched_files: false, failure_detail: null,
    ...overrides,
  };
}

function taskFieldsFromJob(job: JobView): CockpitTaskFields {
  return {
    jobId: job.id,
    status: job.status,
    tone: nodeTone(job),
    pill: nodePill(job),
    orbState: nodeOrbState(job),
    vendor: job.vendor,
    provider: providerFor(job),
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
    failure_code: job.failure_code,
    failure_duration_sec: job.failure_duration_sec,
    failure_touched_files: job.failure_touched_files,
    failure_detail: job.failure_detail,
  };
}

const attemptTone = (rawTone: unknown, orbState: OrbState | null, source?: JobView): CockpitTone =>
  oneOfNull(rawTone, COCKPIT_TONES) ?? (orbState ? ORB_TO_TONE[orbState] : undefined) ?? (source ? nodeTone(source) : "queued");

function reviewFromWire(entry: Json, vendor: ReturnType<typeof vendorFrom>): CockpitTaskFields["review"] {
  const reviewRaw = rec(pick(entry, "review"));
  if (!hasKeys(reviewRaw)) return null;
  const rawStatus = str(pick(reviewRaw, "status"), "not_required").toLowerCase();
  const status =
    rawStatus === "approved"
      ? "approved"
      : rawStatus === "changes_requested" || rawStatus === "rejected"
        ? "rejected"
        : rawStatus === "pending"
          ? "pending"
          : "none";
  const crossReviewed = bool(pick(reviewRaw, "cross_reviewed"));
  const reviewerRaw = text(reviewRaw, "reviewer_executor", "reviewer");
  if (status === "none" && !crossReviewed && !reviewerRaw) return null;
  return {
    status,
    summary: text(reviewRaw, "summary"),
    implementer: executorBadge(vendor),
    reviewer: reviewerRaw ? executorBadge(vendorFrom(reviewerRaw)) : t("cockpit.reviewer"),
    crossReviewed,
  };
}

function taskFieldsFromWire(
  entry: Json,
  source: JobView | undefined,
  opts: { jobId: string; rawOrb: OrbState | null; defaultStatus: string; summary: string },
): CockpitTaskFields {
  const wireOutside = arr(pick(rec(pick(entry, "diff_scope")), "outside_allowed_paths"))
    .map((p) => str(p))
    .filter(Boolean);
  const outside = source?.outsidePaths.length ? source.outsidePaths : wireOutside;
  const fileStats = readFileStats(entry);
  const providedFiles = readFiles(pick(entry, "changed_files", "files"), outside, fileStats);
  const seenPaths = new Set(providedFiles.map((file) => file.path));
  for (const [path, stat] of fileStats) {
    if (!seenPaths.has(path)) {
      providedFiles.push({
        path,
        additions: stat.additions,
        deletions: stat.deletions,
        outside: outside.includes(path),
      });
    }
  }
  const emittedLogs = logLines(pick(entry, "log_tail")).slice(-8);
  const vendor = vendorFrom(text(entry, "vendor", "executor") || source?.executor || "");
  const model = text(entry, "resolved_model", "model", "model_name") || source?.model || "";
  return {
    jobId: opts.jobId,
    status: text(entry, "status", "state") || source?.status || opts.defaultStatus,
    tone: attemptTone(entry.tone, opts.rawOrb, source),
    pill: text(entry, "pill", "status_label") || (source ? nodePill(source) : ""),
    orbState: opts.rawOrb ?? (source ? nodeOrbState(source) : "queued"),
    vendor,
    provider: source ? providerFor(source) : providerFor({ modelProvider: text(entry, "model_provider", "provider"), model }),
    model,
    elapsedSec: Math.max(0, getNum(entry, "elapsed_sec") ?? source?.elapsedSec ?? 0),
    startedAt: getStamp(entry, "started_at", "created_at") ?? source?.startedAt ?? null,
    finishedAt: getStamp(entry, "finished_at", "ended_at") ?? source?.finishedAt ?? null,
    activity: text(entry, "activity") || source?.activity || "",
    summary: opts.summary,
    diffStat: text(entry, "diff_stat") || source?.diffStat || "",
    review: (source ? reviewFor(source) : null) ?? reviewFromWire(entry, vendor),
    files: providedFiles.length ? providedFiles : (source?.files ?? []),
    logTail: emittedLogs.length ? emittedLogs : (source?.logTail.slice(-8) ?? []),
    tokens: source?.tokens ?? nn(entry, "tokens", "total_tokens"),
    cacheHit: source?.cacheHit ?? getPct(entry, "cache_hit_rate"),
    sessionId: text(entry, "session_id") || source?.sessionId || "",
    ...readFailureDiagnostics(entry, source),
  };
}

const attemptsFromChain = (chain: FoldedJobChain | undefined): CockpitAttempt[] =>
  chain ? chain.attempts.map((job, idx) => ({ ...taskFieldsFromJob(job), attemptIndex: job.attemptIndex ?? idx })) : [];

function buildNodes(jobs: readonly JobView[], lifecycle: CockpitLifecycle, folded: ChainFold): { nodes: CockpitNode[]; edges: CockpitEdge[] } {
  if (jobs.length === 0) return { nodes: [], edges: [] };
  const { chains, originalToRoot } = folded;
  const rank = (c: FoldedJobChain): number => (isFailed(c.latest) || isWarn(c.latest) ? 0 : isRunning(c.latest) ? 1 : 2);
  const workers = [...chains].sort((a, b) => rank(a) - rank(b)).slice(0, 4);
  const workerIds = new Set(workers.map((c) => c.root));

  const nodes: CockpitNode[] = [
    baseNode({
      id: "brain", title: t("cockpit.brainTitle"), subtitle: t("cockpit.brainSubtitle"),
      vendor: "agy", provider: "google", model: "gemini",
      orbState: BRAIN_ORB[lifecycle], tone: BRAIN_TONE[lifecycle], pill: brainPillFor(lifecycle),
      col: 0, status: lifecycle, note: t(`cockpit.brainDetail.${lifecycle}`),
    }),
    ...workers.map((chain, row) => {
      const job = chain.latest;
      return baseNode({
        ...taskFieldsFromJob(job),
        id: chain.root,
        title: `${executorBadge(job.vendor)} · ${job.title}`,
        subtitle: executorBadge(job.executor),
        col: 1,
        row,
        attemptCount: chain.attemptCount,
        attempts: attemptsFromChain(chain),
        effectiveCwd: job.effectiveCwd,
        projectRoot: job.projectRoot,
        attention: attentionFromJob(job),
        dependsOn: job.dependsOn,
        createdAt: job.startedAt,
        endedAt: job.finishedAt,
        batchId: job.batchId,
      });
    }),
  ];

  const reviews = workers.map((c) => reviewFor(c.latest));
  const hasReview = reviews.some((r) => r !== null);
  let reviewTone: CockpitTone = "queued";
  if (hasReview) {
    const rejected = reviews.some((r) => r?.status === "rejected");
    const pending = reviews.some((r) => r?.status === "pending");
    const approved = reviews.every((r) => r === null || r.status === "approved");
    const [tone, pillKey, orb]: [CockpitTone, string, OrbState] = rejected
      ? ["fail", "rejected", "failed"]
      : pending
        ? ["verify", "reviewing", "verifying"]
        : approved
          ? ["pass", "approved", "completed"]
          : ["queued", "pending", "queued"];
    reviewTone = tone;
    const kind = reviews.some((r) => r?.crossReviewed === true) ? "cross" : "single";
    nodes.push(
      baseNode({
        id: "review", title: t(`cockpit.review.title.${kind}`), subtitle: t(`cockpit.review.subtitle.${kind}`),
        vendor: reviewerEngineFor(workers.map((c) => c.latest)), orbState: orb, tone,
        pill: t(`cockpit.reviewPill.${pillKey}`), col: 2, status: "review",
        note: reviews.find((r) => r?.summary)?.summary || t("cockpit.review.note"),
        effectiveCwd: workers[0]?.latest.effectiveCwd ?? "", projectRoot: workers[0]?.latest.projectRoot ?? "",
        dependsOn: workers.map((c) => c.root),
      }),
    );
  }

  const edges: CockpitEdge[] = [];
  const seen = new Set<string>();
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const addEdge = (from: string, to: string, tone: CockpitTone): void => {
    if (!from || !to || from === to) return;
    const key = `${from}\u0000${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to, tone });
  };
  for (const chain of workers) {
    const node = nodeById.get(chain.root);
    if (!node) continue;
    const deps = [...new Set(chain.latest.dependsOn.map((d) => originalToRoot.get(d) ?? d).filter((d) => d !== node.id && workerIds.has(d)))];
    if (deps.length === 0) addEdge("brain", node.id, node.tone);
    for (const dep of deps) addEdge(dep, node.id, nodeById.get(dep)?.tone === "fail" ? "fail" : node.tone);
    if (hasReview) addEdge(node.id, "review", reviewTone);
  }
  return { nodes, edges };
}

function readTopologyNodes(value: unknown, jobs: readonly JobView[], lifecycle: CockpitLifecycle, folded: ChainFold): CockpitNode[] {
  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const chainByRoot = new Map(folded.chains.map((c) => [c.root, c]));
  return mapList(value, (entry): CockpitNode | null => {
    const node = rec(entry);
    const id = text(node, "id", "node_id", "key");
    if (!id) return null;
    const rawJobId = text(node, "job_id");
    const reserved = id === "brain" || id === "review";
    const sourceCandidate = reserved ? undefined : jobById.get(rawJobId) ?? jobById.get(id.startsWith("job:") ? id.slice(4) : id);
    const chain = reserved
      ? undefined
      : (sourceCandidate ? chainByRoot.get(folded.originalToRoot.get(sourceCandidate.id) ?? sourceCandidate.id) : undefined) ?? chainByRoot.get(id);
    const source = chain?.latest ?? sourceCandidate;
    const canonicalId = chain?.root ?? id;
    const kind = str(node.kind).toLowerCase();
    const colRaw = getNum(node, "col", "column");
    const col: 0 | 1 | 2 = colRaw === 0 || colRaw === 1 || colRaw === 2 ? colRaw : kind === "brain" || canonicalId === "brain" ? 0 : kind === "reviewer" ? 2 : 1;
    const isBrain = canonicalId === "brain" || (kind === "brain" && col === 0);
    const calmBrain = isBrain && lifecycle === "running";
    const rawOrb = normalizeOrbState(str(pick(node, "state", "orb_state")));
    const fields = taskFieldsFromWire(node, source, {
      jobId: source?.id ?? rawJobId,
      rawOrb,
      defaultStatus: "",
      summary: text(node, "summary") || source?.summary || text(node, "summary_excerpt"),
    });
    const rawAttempts = arr(node.attempts);
    const attempts = rawAttempts.length
      ? mapList(rawAttempts, (item, idx): CockpitAttempt | null => {
          const raw = rec(item);
          const attemptSource = jobById.get(text(raw, "job_id", "id"));
          const attemptJobId = text(raw, "job_id", "id") || attemptSource?.id || "";
          if (!attemptJobId) return null;
          const isLatestAttempt = Boolean(fields.jobId && attemptJobId === fields.jobId);
          const attemptFields = taskFieldsFromWire(raw, attemptSource, {
            jobId: attemptJobId,
            rawOrb: normalizeOrbState(str(pick(raw, "orb_state", "state"))),
            defaultStatus: "unknown",
            summary:
              text(raw, "summary", "summary_excerpt") ||
              attemptSource?.summary ||
              (isLatestAttempt ? fields.summary : ""),
          });
          // The backend omits duplicated heavy fields (files, diff_stat,
          // summary_excerpt, activity) on the latest attempt because they
          // already live on the parent node; hydrate them seamlessly here.
          return {
            ...attemptFields,
            activity: attemptFields.activity || (isLatestAttempt ? fields.activity : ""),
            diffStat: attemptFields.diffStat || (isLatestAttempt ? fields.diffStat : ""),
            files: attemptFields.files.length
              ? attemptFields.files
              : isLatestAttempt
                ? fields.files
                : [],
            review: attemptFields.review ?? (isLatestAttempt ? fields.review : null),
            attemptIndex: getNum(raw, "attempt_index") ?? idx,
          };
        })
      : attemptsFromChain(chain);
    const rawDeps = readDependsOn(node);
    const rawNativeOpen = pick(node, "native_open_supported");
    return {
      ...fields,
      id: canonicalId,
      title: text(node, "title", "name") || source?.title || t("cockpit.nodeDefault"),
      subtitle: text(node, "subtitle", "cap") || (source ? executorBadge(source.vendor) : text(node, "executor")),
      status: text(node, "status") || source?.status || "",
      orbState: calmBrain ? "queued" : fields.orbState,
      tone: calmBrain ? "queued" : fields.tone,
      pill: isBrain ? brainPillFor(lifecycle) : fields.pill,
      activity: calmBrain ? t("cockpit.brainActivity.working") : fields.activity,
      sessionId: isBrain ? "" : fields.sessionId,
      col,
      row: getNum(node, "row") ?? 0,
      attemptCount: Math.max(1, attempts.length, getNum(node, "attempt_count") ?? 0, chain?.attemptCount ?? 0),
      attempts,
      note: text(node, "note", "detail"),
      effectiveCwd: text(node, "effective_cwd", "cwd") || source?.effectiveCwd || "",
      projectRoot: text(node, "project_root") || source?.projectRoot || "",
      attention: isBrain ? neutralAttention() : node.attention !== undefined ? readAttention(node.attention) : attentionFromJob(source),
      dependsOn: rawDeps.length ? rawDeps : (source?.dependsOn ?? []),
      createdAt: getStamp(node, "created_at") ?? source?.startedAt ?? null,
      startedAt: getStamp(node, "started_at") ?? source?.startedAt ?? null,
      endedAt: getStamp(node, "ended_at", "finished_at") ?? source?.finishedAt ?? null,
      batchId: text(node, "batch_id") || source?.batchId || "",
      ...(typeof rawNativeOpen === "boolean" ? { nativeOpenSupported: rawNativeOpen } : {}),
    };
  });
}

export function normalizeTopology(topology: Json, jobs: readonly JobView[], lifecycle: CockpitLifecycle): { nodes: CockpitNode[]; edges: CockpitEdge[] } {
  const folded = foldJobChains(jobs);
  const chainByRoot = new Map(folded.chains.map((c) => [c.root, c]));
  const alias = new Map<string, string>();
  for (const job of jobs) {
    const root = folded.originalToRoot.get(job.id) ?? job.id;
    alias.set(job.id, root);
    alias.set(`job:${job.id}`, root);
  }
  // Fold duplicate per-attempt topology nodes by chain root and collect alias map.
  const groups = new Map<string, CockpitNode[]>();
  for (const node of readTopologyNodes(topology.nodes, jobs, lifecycle, folded)) {
    const canonical = node.id === "brain" || node.id === "review" ? node.id : alias.get(node.jobId) ?? chainByRoot.get(node.id)?.root ?? node.id;
    alias.set(node.id, canonical);
    const group = groups.get(canonical);
    if (group) group.push(node);
    else groups.set(canonical, [node]);
  }
  const providedNodes: CockpitNode[] = [];
  for (const [id, group] of groups) {
    const chain = chainByRoot.get(id);
    const base = group.find((n) => n.jobId === chain?.latest.id) ?? (group[group.length - 1] as CockpitNode);
    const byJob = new Map<string, CockpitAttempt>();
    for (const n of group) for (const a of n.attempts) byJob.set(a.jobId, a);
    if (byJob.size === 0) for (const a of attemptsFromChain(chain)) byJob.set(a.jobId, a);
    const attempts = [...byJob.values()].sort((a, b) => a.attemptIndex - b.attemptIndex || (a.startedAt ?? 0) - (b.startedAt ?? 0));
    providedNodes.push({ ...base, id, attemptCount: Math.max(1, base.attemptCount, attempts.length, group.length, chain?.attemptCount ?? 0), attempts });
  }

  const derived = providedNodes.length > 0 ? null : buildNodes(jobs, lifecycle, folded);
  const nodes = providedNodes.length > 0 ? providedNodes : derived!.nodes;
  const rawEdges = arr(topology.edges);
  if (rawEdges.length === 0) {
    if (providedNodes.length === 0) return { nodes, edges: derived!.edges };
    const sources = nodes.filter((n) => n.col === 0);
    const workers = nodes.filter((n) => n.col === 1);
    const sinks = nodes.filter((n) => n.col === 2);
    const edges: CockpitEdge[] = [];
    for (const w of workers) {
      for (const s of sources) edges.push({ from: s.id, to: w.id, tone: w.tone });
      for (const k of sinks) edges.push({ from: w.id, to: k.id, tone: k.tone });
    }
    return { nodes, edges };
  }
  const seen = new Set<string>();
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const edges: CockpitEdge[] = [];
  for (const entry of rawEdges) {
    const edge = rec(entry);
    const rawFrom = text(edge, "from", "source", "source_id");
    const rawTo = text(edge, "to", "target", "target_id");
    if (!rawFrom || !rawTo) continue;
    const from = alias.get(rawFrom) ?? rawFrom;
    const to = alias.get(rawTo) ?? rawTo;
    const key = `${from}\u0000${to}`;
    if (from === to || seen.has(key)) continue;
    seen.add(key);
    edges.push({ from, to, tone: oneOfNull(pick(edge, "tone", "state"), COCKPIT_TONES) ?? nodeById.get(to)?.tone ?? "queued" });
  }
  return { nodes, edges };
}
