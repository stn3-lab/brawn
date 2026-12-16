// Cockpit state and delegation benchmark read endpoints.

import { buildCockpitState } from "../../cockpit/cockpit_bridge";
import { ALL_PROJECTS_ROOT } from "../../jobs/types";
import {
  asString,
  conversationIdFrom,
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
