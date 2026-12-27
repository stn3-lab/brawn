/**
 * Topology contract: node, attempt and edge mapping with chain folding.
 */

import { executorBadge } from "../../executorRegistry";
import { t } from "../../i18n";
import { normalizeOrbState, vendorFrom } from "../../orbs";
import type { OrbState } from "../../orbs";
import {
  arr, brainPillFor, filterBenignLogLines, isDone, isFailed, isRunning, isWarn,
  lifecycleFor, neutralAttention, nn, nodeActivity, nodeOrbState, nodePill, nodeTone,
  num, obj, parseReview, providerFor, readAttention, readFailureDiagnostics,
  reviewerEngineFor, str, toPct, toStamp, type Dict, type TaskSignals,
} from "./lifecycle";
import type { CockpitAttempt, CockpitEdge, CockpitFile, CockpitLifecycle, CockpitNode, CockpitTaskFields, CockpitTone } from "./types";

const BRAIN_ORB: Record<CockpitLifecycle, OrbState> = { tripped: "failed", warn: "stalled", running: "queued", done: "completed", idle: "queued" };
const BRAIN_TONE: Record<CockpitLifecycle, CockpitTone> = { tripped: "fail", warn: "warn", running: "queued", done: "pass", idle: "queued" };
const ORB_TO_TONE: Partial<Record<OrbState, CockpitTone>> = {
  failed: "fail", completed: "pass", stalled: "warn", slow_warn: "warn", verifying: "verify", executing: "run", thinking: "run",
};
const VALID_TONES = new Set<CockpitTone>(["pass", "run", "warn", "fail", "queued", "verify"]);

function cleanPath(raw: string): string {
  let p = raw.trim().replace(/^[\sMADRCU?!]{1,3}\s+/, "").trim().replace(/^"|"$/g, "");
  if (p.includes(" -> ")) p = p.split(" -> ").pop() ?? p;
  if (p.includes(" => ")) {
    p = p.replace(/\{([^{}]*) => ([^{}]*)\}/g, "$2");
    if (p.includes(" => ")) p = p.split(" => ").pop() ?? p;
  }
  return p.trim();
}

function mergeFiles(rawFiles: unknown, rawStats: unknown, outside: readonly string[]): CockpitFile[] {
  const outsideSet = new Set(outside);
  const stats = new Map<string, { additions: number; deletions: number }>();
  for (const entry of arr(rawStats)) {
    const f = obj(entry), p = cleanPath(str(f.path));
    if (p) stats.set(p, { additions: nn(f.additions), deletions: nn(f.deletions) });
  }
  const files: CockpitFile[] = [];
  const seen = new Set<string>();
  for (const entry of arr(rawFiles)) {
    const f = typeof entry === "string" ? null : obj(entry);
    const p = cleanPath(typeof entry === "string" ? entry : str(f?.path));
    if (!p || seen.has(p)) continue;
    seen.add(p);
    const stat = stats.get(p);
    files.push({
      path: p, additions: nn(f?.additions) || stat?.additions || 0,
      deletions: nn(f?.deletions) || stat?.deletions || 0, outside: Boolean(f?.outside || outsideSet.has(p)),
    });
  }
  for (const [p, stat] of stats) if (!seen.has(p)) files.push({ path: p, ...stat, outside: outsideSet.has(p) });
  return files;
}

const logLines = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(str).filter(Boolean) : str(v) ? str(v).split(/\r?\n/).filter(Boolean) : [];

const outsideOf = (raw: Dict): string[] =>
  arr(obj(raw.diff_scope ?? obj(raw.verification).diff_scope).outside_allowed_paths).map(str).filter(Boolean);

const signalsOf = (raw: Dict, review: CockpitTaskFields["review"], outside: readonly string[]): TaskSignals => ({
  status: (str(raw.status) || "unknown").toLowerCase(),
  stage: str(raw.stage),
  orbState: normalizeOrbState(str(raw.orb_state ?? raw.state)),
  loopHealth: (str(raw.loop_health) || "ok").toLowerCase(),
  idleSec: num(raw.idle_sec) ?? 0,
  idleState: str(raw.idle_state).toLowerCase(),
  outsidePaths: outside,
  review,
});

/** Resolve dynamic Brain Orb visuals from `brain.provider` / `host_adapter`. */
export function resolveBrainVisuals(providerOrHost?: string): {
  vendor: "agy" | "codex" | "claude" | "dsh" | "generic";
  modelProvider: string;
  model: string;
  subtitle: string;
} {
  const key = (providerOrHost ?? "").trim().toLowerCase();
  if (key === "agy" || key === "antigravity" || key === "google" || key === "gemini") {
    return { vendor: "agy", modelProvider: "google", model: "gemini", subtitle: "AGY" };
  }
  if (key === "codex" || key === "openai") {
    return { vendor: "codex", modelProvider: "openai", model: "codex", subtitle: "Codex" };
  }
  if (key === "claude" || key === "anthropic") {
    return { vendor: "claude", modelProvider: "anthropic", model: "claude", subtitle: "Claude" };
  }
  if (key === "dsh" || key === "deepseek") {
    return { vendor: "dsh", modelProvider: "deepseek", model: "deepseek", subtitle: "DSH" };
  }
  return { vendor: "generic", modelProvider: "", model: "", subtitle: t("cockpit.brainSubtitle") };
}

/** Short host badge for brain labels (`"AGY"`, `"Codex"`, `"Claude"`, `"DSH"`, or `""` for generic). */
export function brainHostBadge(providerOrHost?: string): string {
  const visuals = resolveBrainVisuals(providerOrHost);
  if (visuals.vendor === "agy") return "AGY";
  if (visuals.vendor === "codex") return "Codex";
  if (visuals.vendor === "claude") return "Claude";
  if (visuals.vendor === "dsh") return "DSH";
  return "";
}

/** Localized Brain node title (`"AGY Brain"` / `"Codex Brain"` / `"Brain"`). */
export function brainNodeTitle(providerOrHost?: string): string {
  const badge = brainHostBadge(providerOrHost);
  return badge
    ? t("cockpit.brainTitleNamed", { host: badge })
    : t("cockpit.brainTitleGeneric");
}

/** Localized Scorecard & Context Popover brain label (`"Brain · AGY"` / `"Brain · Codex"` / `"Brain"`). */
export function brainScorecardLabel(providerOrHost?: string): string {
  const badge = brainHostBadge(providerOrHost);
  return badge
    ? t("scorecard.brainNamed", { host: badge })
    : t("scorecard.brainGeneric");
}

function buildTaskFields(entry: Dict, job?: Dict, defaultStatus = "", brainProvider?: string): CockpitTaskFields {
  const isBrainEntry = str(entry.id) === "brain" || str(entry.kind).toLowerCase() === "brain";
  const rawVendor = str(entry.vendor ?? entry.executor) || str(job?.vendor ?? job?.executor);
  const brainVisuals = isBrainEntry ? resolveBrainVisuals(rawVendor || brainProvider) : null;
  const vendor = isBrainEntry
    ? brainVisuals!.vendor
    : vendorFrom(rawVendor || "dsh");
  const model =
    str(entry.resolved_model ?? entry.model) ||
    str(job?.resolved_model ?? job?.model) ||
    (isBrainEntry ? brainVisuals!.model : "");
  const modelProvider =
    str(entry.model_provider ?? entry.provider) ||
    str(job?.model_provider ?? job?.provider) ||
    (isBrainEntry ? brainVisuals!.modelProvider : "");
  const effOutside = outsideOf(entry).length ? outsideOf(entry) : job ? outsideOf(job) : [];
  const review =
    parseReview(entry.review ?? obj(entry.verification).review, vendor) ??
    (job ? parseReview(job.review ?? obj(job.verification).review, vendor) : null);
  const src = job ? { ...job, ...entry } : entry;
  const sig = signalsOf(src, review, effOutside);
  const entryFiles = mergeFiles(entry.changed_files ?? entry.files, entry.changed_file_stats, effOutside);
  const files = entryFiles.length ? entryFiles : job ? mergeFiles(job.changed_files ?? job.files, job.changed_file_stats, effOutside) : [];
  const exitCode = num(src.exit_code);
  const succeeded = /(^|_)(done|completed|complete|success|succeeded)($|_)/.test(sig.status) && (exitCode === null || exitCode === 0);
  const readLogsFrom = (item: Dict | undefined): string[] => {
    if (!item) return [];
    const logs = obj(item.logs);
    return [
      ...logLines(item.log_tail),
      ...logLines(item.stdout_tail),
      ...logLines(logs.stdout ?? logs.stdout_tail),
      ...logLines(item.stderr_tail),
      ...logLines(logs.stderr ?? logs.stderr_tail),
    ];
  };
  const entryLogs = readLogsFrom(entry);
  const logTail = filterBenignLogLines(entryLogs.length ? entryLogs : readLogsFrom(job), succeeded).slice(-8);
  const rawTone = str(entry.tone).toLowerCase() as CockpitTone;
  const orbState = sig.orbState ?? nodeOrbState(sig);
  const tone: CockpitTone = VALID_TONES.has(rawTone)
    ? rawTone
    : sig.orbState && ORB_TO_TONE[sig.orbState] && !job ? ORB_TO_TONE[sig.orbState]! : nodeTone(sig);
  const tel = obj(job?.telemetry ?? entry.telemetry);
  const tokens = num(tel.total_tokens) ?? (num(tel.input_tokens) !== null || num(tel.output_tokens) !== null ? nn(tel.input_tokens) + nn(tel.output_tokens) : nn(entry.tokens));
  const diag = readFailureDiagnostics(entry, job ? readFailureDiagnostics(job) : undefined);

  return {
    jobId: str(entry.job_id) || str(job?.job_id) || str(entry.id),
    status: str(entry.status) || str(job?.status) || defaultStatus,
    tone, pill: str(entry.pill) || nodePill(sig), orbState, vendor,
    provider: providerFor({ modelProvider, model }), model,
    elapsedSec: Math.max(0, num(entry.elapsed_sec) ?? num(job?.elapsed_sec) ?? 0),
    startedAt: toStamp(entry.started_at ?? entry.created_at) ?? toStamp(job?.started_at ?? job?.created_at),
    finishedAt: toStamp(entry.finished_at ?? entry.ended_at) ?? toStamp(job?.finished_at ?? job?.ended_at),
    activity: nodeActivity(sig, str(entry.activity ?? entry.activity_label) || str(job?.activity_label ?? job?.activity)),
    summary: str(entry.summary) || str(job?.summary ?? job?.summary_preview) || str(entry.summary_excerpt),
    diffStat: str(entry.diff_stat) || str(job?.diff_stat),
    review, files, logTail, tokens: Math.max(0, tokens),
    cacheHit: toPct(tel.cache_hit_rate ?? entry.cache_hit_rate),
    sessionId: str(entry.session_id) || str(job?.session_id),
    ...diag,
    ...(diag.failure_code && entry.failure_touched_files === undefined && job?.failure_touched_files === undefined
      ? { failure_touched_files: files.length > 0 } : {}),
  };
}

interface Chain { root: string; attempts: Dict[]; latest: Dict; attemptCount: number }

function foldChains(jobs: readonly Dict[]): { chains: Chain[]; originalToRoot: Map<string, string> } {
  const byId = new Map<string, Dict>();
  for (const job of jobs) { const id = str(job.job_id ?? job.id); if (id) byId.set(id, job); }
  const groups = new Map<string, Dict[]>();
  for (const [id, job] of byId) {
    let cur = job;
    const seen = new Set([id]);
    while (str(cur.parent_job_id) && !seen.has(str(cur.parent_job_id))) {
      const parent = byId.get(str(cur.parent_job_id));
      if (!parent) break;
      seen.add(str(parent.job_id ?? parent.id));
      cur = parent;
    }
    const explicit = str(cur.root_job_id) || str(job.root_job_id);
    const root = explicit && byId.has(explicit) ? explicit : str(cur.job_id ?? cur.id);
    (groups.get(root) ?? (groups.set(root, []).get(root)!)).push(job);
  }
  const chains: Chain[] = [];
  const originalToRoot = new Map<string, string>();
  for (const [root, group] of groups) {
    const attempts = [...group].sort(
      (a, b) =>
        (num(a.attempt_index) ?? -1) - (num(b.attempt_index) ?? -1) ||
        (toStamp(a.started_at ?? a.created_at) ?? 0) - (toStamp(b.started_at ?? b.created_at) ?? 0) ||
        str(a.job_id ?? a.id).localeCompare(str(b.job_id ?? b.id)),
    );
    const explicitCount = attempts.reduce((m, item) => Math.max(m, num(item.attempt_count) ?? 1), 1);
    for (const a of attempts) originalToRoot.set(str(a.job_id ?? a.id), root);
    chains.push({ root, attempts, latest: attempts[attempts.length - 1]!, attemptCount: Math.max(attempts.length, explicitCount, 1) });
  }
  return { chains, originalToRoot };
}

const jobSignals = (j: Dict): TaskSignals =>
  signalsOf(j, parseReview(j.review ?? obj(j.verification).review, vendorFrom(str(j.vendor ?? j.executor) || "dsh")), outsideOf(j));

export const deriveLifecycleFromJobs = (jobs: readonly Dict[]): CockpitLifecycle =>
  lifecycleFor(foldChains(jobs).chains.map((c) => jobSignals(c.latest)));

/** Synthesize wire topology nodes/edges for minimal dashboard-only payloads without `topology`. */
function synthesizeTopology(
  chains: readonly Chain[],
  originalToRoot: ReadonlyMap<string, string>,
  lifecycle: CockpitLifecycle,
  brainProvider?: string,
): { rawNodes: Dict[]; rawEdges: Dict[] } {
  const rank = (c: Chain): number => { const s = jobSignals(c.latest); return isFailed(s) || isWarn(s) ? 0 : isRunning(s) ? 1 : 2; };
  const workers = [...chains].sort((a, b) => rank(a) - rank(b)).slice(0, 4);
  const workerIds = new Set(workers.map((c) => c.root));
  const brainVisuals = resolveBrainVisuals(brainProvider);
  const rawNodes: Dict[] = [
    {
      id: "brain", kind: "brain", col: 0, title: brainNodeTitle(brainProvider), subtitle: brainVisuals.subtitle,
      executor: brainVisuals.vendor, model_provider: brainVisuals.modelProvider, model: brainVisuals.model, status: lifecycle,
      orb_state: BRAIN_ORB[lifecycle], tone: BRAIN_TONE[lifecycle], pill: brainPillFor(lifecycle), note: t(`cockpit.brainDetail.${lifecycle}`),
    },
    ...workers.map((chain, row): Dict => {
      const latest = chain.latest, sig = jobSignals(latest), vendor = vendorFrom(str(latest.vendor ?? latest.executor) || "dsh");
      return {
        ...latest, id: chain.root, kind: "worker", col: 1, row,
        title: `${executorBadge(vendor)} · ${str(latest.task_title ?? latest.title) || t("cockpit.taskDefault")}`,
        subtitle: executorBadge(vendor), attempt_count: chain.attemptCount, attempts: chain.attempts,
        attention: isFailed(sig) ? { active: !isDone(sig), code: sig.loopHealth === "tripped" ? "loop" : "failed", source_job_id: str(latest.job_id ?? latest.id) } : {},
      };
    }),
  ];
  const reviews = workers.map((c) => parseReview(c.latest.review ?? obj(c.latest.verification).review, vendorFrom(str(c.latest.vendor ?? c.latest.executor) || "dsh")));
  const hasReview = reviews.some((r) => r !== null);
  let reviewTone: CockpitTone = "queued";
  if (hasReview) {
    const [tone, pillKey, orb]: [CockpitTone, string, OrbState] =
      reviews.some((r) => r?.status === "rejected") ? ["fail", "rejected", "failed"]
        : reviews.some((r) => r?.status === "pending") ? ["verify", "reviewing", "verifying"]
          : reviews.every((r) => r === null || r.status === "approved") ? ["pass", "approved", "completed"]
            : ["queued", "pending", "queued"];
    reviewTone = tone;
    const kind = reviews.some((r) => r?.crossReviewed === true) ? "cross" : "single";
    rawNodes.push({
      id: "review", kind: "reviewer", col: 2, title: t(`cockpit.review.title.${kind}`), subtitle: t(`cockpit.review.subtitle.${kind}`),
      executor: reviewerEngineFor(workers.map((c) => str(c.latest.executor) || "dsh"), workers.map((c) => str(obj(obj(c.latest.verification).review).reviewer_executor) || undefined)),
      orb_state: orb, tone, pill: t(`cockpit.reviewPill.${pillKey}`), status: "review",
      note: reviews.find((r) => r?.summary)?.summary || t("cockpit.review.note"),
      effective_cwd: str(workers[0]?.latest.effective_cwd ?? workers[0]?.latest.cwd), project_root: str(workers[0]?.latest.project_root),
      depends_on: workers.map((c) => c.root),
    });
  }
  const rawEdges: Dict[] = [];
  for (const chain of workers) {
    const deps = [...new Set(arr(chain.latest.depends_on).map((d) => originalToRoot.get(str(d)) ?? str(d)).filter((d) => d && d !== chain.root && workerIds.has(d)))];
    if (deps.length === 0) rawEdges.push({ from: "brain", to: chain.root });
    for (const dep of deps) rawEdges.push({ from: dep, to: chain.root });
    if (hasReview) rawEdges.push({ from: chain.root, to: "review", tone: reviewTone });
  }
  return { rawNodes, rawEdges };
}

export function normalizeTopology(
  topology: Dict,
  jobs: readonly Dict[],
  lifecycle: CockpitLifecycle,
  options?: { brainProvider?: string },
): { nodes: CockpitNode[]; edges: CockpitEdge[] } {
  const { chains, originalToRoot } = foldChains(jobs);
  const provided = arr(topology.nodes);
  if (provided.length === 0 && jobs.length === 0) return { nodes: [], edges: [] };
  const synthesized =
    provided.length === 0
      ? synthesizeTopology(chains, originalToRoot, lifecycle, options?.brainProvider)
      : null;
  const rawNodes = synthesized ? synthesized.rawNodes : provided;
  const rawEdges = synthesized ? synthesized.rawEdges : arr(topology.edges);

  const jobById = new Map(jobs.map((j) => [str(j.job_id ?? j.id), j]));
  const chainByRoot = new Map(chains.map((c) => [c.root, c]));
  const alias = new Map<string, string>();
  for (const [id, root] of originalToRoot) { alias.set(id, root); alias.set(`job:${id}`, root); }

  const groups = new Map<string, CockpitNode[]>();
  for (const entry of rawNodes) {
    const raw = obj(entry), id = str(raw.id);
    if (!id) continue;
    const rawJobId = str(raw.job_id), reserved = id === "brain" || id === "review";
    const sourceCandidate = reserved ? undefined : jobById.get(rawJobId) ?? jobById.get(id.startsWith("job:") ? id.slice(4) : id);
    const chain = reserved ? undefined : (sourceCandidate ? chainByRoot.get(originalToRoot.get(str(sourceCandidate.job_id ?? sourceCandidate.id)) ?? "") : undefined) ?? chainByRoot.get(id);
    const source = chain?.latest ?? sourceCandidate;
    const canonicalId = reserved ? id : chain?.root ?? alias.get(rawJobId) ?? id;
    alias.set(id, canonicalId);

    const kind = str(raw.kind).toLowerCase(), colRaw = num(raw.col);
    const col: 0 | 1 | 2 = colRaw === 0 || colRaw === 1 || colRaw === 2 ? colRaw : kind === "brain" || canonicalId === "brain" ? 0 : kind === "reviewer" ? 2 : 1;
    const isBrain = canonicalId === "brain" || (kind === "brain" && col === 0);
    const calmBrain = isBrain && lifecycle === "running";
    const fields = buildTaskFields(raw, source, "", options?.brainProvider);

    const hydrateAttempt = (af: CockpitTaskFields, attemptJobId: string, attemptIndex: number): CockpitAttempt => {
      const isLatest = Boolean(fields.jobId && attemptJobId === fields.jobId);
      return {
        ...af, jobId: attemptJobId, attemptIndex,
        // Backend omits duplicated heavy fields on the latest attempt; hydrate from parent node.
        summary: af.summary || (isLatest ? fields.summary : ""),
        activity: af.activity || (isLatest ? fields.activity : ""),
        diffStat: af.diffStat || (isLatest ? fields.diffStat : ""),
        files: af.files.length ? af.files : isLatest ? fields.files : [],
        review: af.review ?? (isLatest ? fields.review : null),
        logTail: af.logTail.length ? af.logTail : isLatest ? fields.logTail : [],
      };
    };
    const rawAttempts = arr(raw.attempts);
    const attempts: CockpitAttempt[] = rawAttempts.length
      ? rawAttempts
          .map((item, idx): CockpitAttempt | null => {
            const a = obj(item), attemptJobId = str(a.job_id ?? a.id);
            return attemptJobId ? hydrateAttempt(buildTaskFields(a, jobById.get(attemptJobId), "unknown"), attemptJobId, num(a.attempt_index) ?? idx) : null;
          })
          .filter((a): a is CockpitAttempt => a !== null)
      : (chain?.attempts.map((a, idx) => hydrateAttempt(buildTaskFields(a, undefined, "unknown"), str(a.job_id ?? a.id), num(a.attempt_index) ?? idx)) ?? []);

    const rawDeps = arr(raw.depends_on).map(str).filter(Boolean);
    const brainVisuals = isBrain ? resolveBrainVisuals(str(raw.vendor ?? raw.executor) || options?.brainProvider) : null;
    const node: CockpitNode = {
      ...fields, id: canonicalId,
      title: str(raw.title) || (isBrain ? brainNodeTitle(str(raw.vendor ?? raw.executor) || options?.brainProvider) : str(source?.task_title ?? source?.title) || t("cockpit.nodeDefault")),
      subtitle: str(raw.subtitle) || (isBrain ? brainVisuals!.subtitle : source ? executorBadge(fields.vendor) : str(raw.executor)),
      orbState: calmBrain ? "queued" : fields.orbState, tone: calmBrain ? "queued" : fields.tone,
      pill: isBrain ? brainPillFor(lifecycle) : fields.pill,
      activity: calmBrain ? t("cockpit.brainActivity.working") : fields.activity,
      sessionId: isBrain ? "" : fields.sessionId,
      col, row: num(raw.row) ?? 0,
      attemptCount: Math.max(1, attempts.length, num(raw.attempt_count) ?? 0, chain?.attemptCount ?? 0),
      attempts, note: str(raw.note),
      effectiveCwd: str(raw.effective_cwd ?? raw.cwd) || str(source?.effective_cwd ?? source?.cwd),
      projectRoot: str(raw.project_root) || str(source?.project_root),
      attention: isBrain ? neutralAttention() : readAttention(raw.attention),
      dependsOn: rawDeps.length ? rawDeps : arr(source?.depends_on).map(str).filter(Boolean),
      createdAt: toStamp(raw.created_at) ?? toStamp(source?.started_at ?? source?.created_at),
      startedAt: toStamp(raw.started_at) ?? toStamp(source?.started_at ?? source?.created_at),
      endedAt: toStamp(raw.ended_at ?? raw.finished_at) ?? toStamp(source?.finished_at ?? source?.ended_at),
      batchId: str(raw.batch_id) || str(source?.batch_id),
      ...(typeof raw.native_open_supported === "boolean" ? { nativeOpenSupported: raw.native_open_supported } : {}),
    };
    (groups.get(canonicalId) ?? (groups.set(canonicalId, []).get(canonicalId)!)).push(node);
  }

  const nodes: CockpitNode[] = [];
  for (const [id, group] of groups) {
    const chain = chainByRoot.get(id);
    const base = group.find((n) => n.jobId === str(chain?.latest.job_id ?? chain?.latest.id)) ?? group[group.length - 1]!;
    if (group.length === 1) { nodes.push(base); continue; }
    const byJob = new Map<string, CockpitAttempt>();
    for (const n of group) for (const a of n.attempts) byJob.set(a.jobId, a);
    const attempts = [...byJob.values()].sort((a, b) => a.attemptIndex - b.attemptIndex || (a.startedAt ?? 0) - (b.startedAt ?? 0));
    const latestLogTail = attempts[attempts.length - 1]?.logTail ?? [];
    nodes.push({
      ...base, id,
      logTail: base.logTail.length ? base.logTail : latestLogTail,
      attemptCount: Math.max(1, base.attemptCount, attempts.length, group.length, chain?.attemptCount ?? 0),
      attempts,
    });
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const edges: CockpitEdge[] = [];
  if (rawEdges.length === 0) {
    const sources = nodes.filter((n) => n.col === 0), workers = nodes.filter((n) => n.col === 1), sinks = nodes.filter((n) => n.col === 2);
    for (const w of workers) {
      for (const s of sources) edges.push({ from: s.id, to: w.id, tone: w.tone });
      for (const k of sinks) edges.push({ from: w.id, to: k.id, tone: w.tone });
    }
    return { nodes, edges };
  }
  const seen = new Set<string>();
  for (const entry of rawEdges) {
    const e = obj(entry), from = alias.get(str(e.from)) ?? str(e.from), to = alias.get(str(e.to)) ?? str(e.to);
    const key = `${from}\u0000${to}`;
    if (!from || !to || from === to || seen.has(key)) continue;
    seen.add(key);
    const toneRaw = str(e.tone ?? e.state).toLowerCase() as CockpitTone;
    const fallbackTone = nodeById.get(from)?.tone === "fail" ? "fail" : (nodeById.get(to)?.tone ?? "queued");
    edges.push({ from, to, tone: VALID_TONES.has(toneRaw) ? toneRaw : fallbackTone });
  }
  return { nodes, edges };
}
