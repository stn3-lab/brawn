// Cockpit state, trajectory (debug), and stats (debug) read endpoints.

import { buildCockpitState } from "../../cockpit/cockpit_bridge";
import { ALL_PROJECTS_ROOT } from "../../jobs/types";
import {
  HttpError,
  asString,
  conversationIdFrom,
  isRecord,
  numberFrom,
  requireMethod,
  sendJson,
  type Dict,
  type RouteContext,
} from "./shared";

export async function handleCockpitState(ctx: RouteContext): Promise<void> {
  const { deps, res, url } = ctx;
  requireMethod(ctx, "GET");
  const requested =
    conversationIdFrom(
      url.searchParams.get("conversation_id") ??
        url.searchParams.get("conversationId"),
    ) ?? "";
  const project = asString(url.searchParams.get("project_root"));
  const unbound =
    !requested && (url.searchParams.get("unbound") === "true" || !project);
  const options: Dict = {
    projectRoot: unbound ? ALL_PROJECTS_ROOT : project || null,
    batchId: asString(url.searchParams.get("batch_id")) || null,
    window: asString(url.searchParams.get("window")) || null,
    conversationId: requested || null,
    scope:
      asString(url.searchParams.get("scope")) || (unbound ? "session" : null),
    limit: numberFrom(url.searchParams.get("limit"), 40),
    selectedJobId: asString(url.searchParams.get("selected_job_id")) || null,
    unbound,
  };
  if (!unbound && requested) {
    try {
      const brain = await deps.adapter.getBrainState(requested);
      // Only an authoritative Language Server RPC verdict may override
      // fresher disk signals (`brain_state.json` / `transcript.jsonl`).
      options.rpcBrainActive =
        brain && brain.source === "ls_rpc" ? brain.brain_active : null;
    } catch {
      options.rpcBrainActive = null;
    }
  }
  const state = deps.cockpitStateBuilder
    ? deps.cockpitStateBuilder(options)
    : (buildCockpitState(deps.manager, deps.monitor, options) as unknown as Dict);
  sendJson(res, 200, { ...state, ok: true });
}

export function handleTrajectory(ctx: RouteContext): void {
  const { deps, res, url } = ctx;
  requireMethod(ctx, "GET");
  const payload = deps.monitor.trajectorySnapshot({
    conversationId: conversationIdFrom(
      url.searchParams.get("conversation_id") ??
        url.searchParams.get("conversationId"),
    ),
    projectRoot: asString(url.searchParams.get("project_root")) || null,
    limit: numberFrom(url.searchParams.get("limit"), 160),
    beforeStep:
      url.searchParams.get("before_step") === null
        ? null
        : numberFrom(url.searchParams.get("before_step"), 0),
  });
  sendJson(res, 200, payload);
}

export function handleTrajectoryStep(ctx: RouteContext): void {
  const { deps, res, url } = ctx;
  requireMethod(ctx, "GET");
  const conversationId = conversationIdFrom(
    url.searchParams.get("conversation_id") ??
      url.searchParams.get("conversationId"),
  );
  if (!conversationId) throw new HttpError(400, "conversation_id is required");
  const stepIndex = Math.trunc(
    numberFrom(url.searchParams.get("step_index"), Number.NaN),
  );
  if (!Number.isFinite(stepIndex)) {
    throw new HttpError(400, "step_index is required");
  }
  if (!deps.monitor.trajectoryStepDetail) {
    throw new HttpError(501, "trajectory step detail is unavailable");
  }
  const detail = deps.monitor.trajectoryStepDetail(conversationId, stepIndex);
  if (!detail) throw new HttpError(404, "trajectory step not found");
  sendJson(res, 200, detail);
}

export function handleTrajectoryExecutor(ctx: RouteContext): void {
  const { deps, res, url } = ctx;
  requireMethod(ctx, "GET");
  const jobId = asString(url.searchParams.get("job_id"));
  if (!jobId) throw new HttpError(400, "job_id is required");
  if (!deps.monitor.trajectoryExecutorDetail) {
    throw new HttpError(501, "trajectory executor detail is unavailable");
  }
  const detail = deps.monitor.trajectoryExecutorDetail(jobId);
  if (!detail) throw new HttpError(404, "executor job not found");
  sendJson(res, 200, detail);
}

export function handleStats(ctx: RouteContext): void {
  const { deps, res, url } = ctx;
  requireMethod(ctx, "GET");
  const snapshot = deps.monitor.trajectorySnapshot({
    conversationId: conversationIdFrom(
      url.searchParams.get("conversation_id") ??
        url.searchParams.get("conversationId"),
    ),
    projectRoot: asString(url.searchParams.get("project_root")) || null,
  });
  const rawSnapshot = snapshot as unknown as Dict;
  const rawStats = isRecord(snapshot.stats) ? snapshot.stats : {};
  const rawSteps = Array.isArray(rawSnapshot.steps) ? rawSnapshot.steps : [];
  sendJson(res, 200, {
    ...rawStats,
    ok: true,
    surface: "trajectory",
    generated_at: snapshot.generated_at,
    conversation_id: snapshot.conversation_id ?? null,
    title: snapshot.title ?? "",
    project_name: snapshot.project_name ?? "",
    project_root: snapshot.project_root ?? null,
    model: snapshot.model ?? "",
    total_steps: snapshot.total_steps ?? 0,
    returned_steps: snapshot.returned_steps ?? 0,
    truncated: Boolean(snapshot.truncated),
    stats: snapshot.stats,
    steps: rawSteps,
    executors: snapshot.executors ?? [],
  });
}

export function handleBenchmark(ctx: RouteContext): void {
  const { deps, res, url } = ctx;
  requireMethod(ctx, "GET");
  if (typeof deps.manager.summarizeDelegationBenchmark !== "function") {
    sendJson(res, 200, {
      ok: true,
      totals: {
        scanned_jobs: 0,
        included_jobs: 0,
        excluded_jobs: 0,
        task_chains: 0,
        strategy_count: 0,
        frontier_count: 0,
        dominated_count: 0,
        insufficient_data_count: 0,
      },
      latency_metric: "median",
      min_samples: 1,
      strategies: [],
      frontier: [],
      dominated: [],
      granularity_curve: [],
    });
    return;
  }
  const project = asString(url.searchParams.get("project_root"));
  const rawSinceDays = url.searchParams.get("since_days");
  const parsedSinceDays =
    rawSinceDays !== null && rawSinceDays.trim() !== ""
      ? numberFrom(rawSinceDays, Number.NaN)
      : Number.NaN;
  const sinceDays =
    Number.isFinite(parsedSinceDays) && parsedSinceDays > 0
      ? parsedSinceDays
      : null;
  const report = deps.manager.summarizeDelegationBenchmark({
    projectRoot: project && project !== ALL_PROJECTS_ROOT ? project : null,
    sinceDays,
  });
  sendJson(res, 200, { ok: true, ...report });
}
