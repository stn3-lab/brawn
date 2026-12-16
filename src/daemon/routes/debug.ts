// Fail-isolated debug read endpoints: `/api/trajectory*` and `/api/stats`.
//
// Isolated from core Cockpit/Daemon routes so any transcript/SQLite/protobuf
// failure inside `src/debug/` returns a clean JSON error response and can
// never crash or poison core orchestration state.

import {
  getTrajectoryMonitor,
  type TrajectorySnapshotOptions,
} from "../../debug/trajectory";
import type { ContextMonitor } from "../../cockpit/context_monitor";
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

interface TrajectoryCapable {
  trajectorySnapshot?: (options?: TrajectorySnapshotOptions) => unknown;
  trajectoryStepDetail?: (conversationId: string, stepIndex: number) => unknown;
  trajectoryExecutorDetail?: (jobId: string) => unknown;
}

function resolveTrajectoryProvider(monitor: ContextMonitor): TrajectoryCapable {
  const custom = monitor as unknown as TrajectoryCapable;
  if (
    typeof custom.trajectorySnapshot === "function" ||
    typeof custom.trajectoryStepDetail === "function" ||
    typeof custom.trajectoryExecutorDetail === "function"
  ) {
    return custom;
  }
  return getTrajectoryMonitor(monitor);
}

function runIsolatedDebugRoute(ctx: RouteContext, run: () => void): void {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof HttpError) {
      sendJson(ctx.res, error.status, { ok: false, error: error.message });
      return;
    }
    const detail = error instanceof Error ? error.message.trim() : String(error).trim();
    sendJson(ctx.res, 500, {
      ok: false,
      error: detail ? `debug route failed: ${detail}` : "debug route failed",
    });
  }
}

export function handleTrajectory(ctx: RouteContext): void {
  runIsolatedDebugRoute(ctx, () => {
    const { deps, res, url } = ctx;
    requireMethod(ctx, "GET");
    const provider = resolveTrajectoryProvider(deps.monitor);
    if (typeof provider.trajectorySnapshot !== "function") {
      throw new HttpError(501, "trajectory is unavailable");
    }
    const payload = provider.trajectorySnapshot({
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
  });
}

export function handleTrajectoryStep(ctx: RouteContext): void {
  runIsolatedDebugRoute(ctx, () => {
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
    const provider = resolveTrajectoryProvider(deps.monitor);
    if (typeof provider.trajectoryStepDetail !== "function") {
      throw new HttpError(501, "trajectory step detail is unavailable");
    }
    const detail = provider.trajectoryStepDetail(conversationId, stepIndex);
    if (!detail) throw new HttpError(404, "trajectory step not found");
    sendJson(res, 200, detail);
  });
}

export function handleTrajectoryExecutor(ctx: RouteContext): void {
  runIsolatedDebugRoute(ctx, () => {
    const { deps, res, url } = ctx;
    requireMethod(ctx, "GET");
    const jobId = asString(url.searchParams.get("job_id"));
    if (!jobId) throw new HttpError(400, "job_id is required");
    const provider = resolveTrajectoryProvider(deps.monitor);
    if (typeof provider.trajectoryExecutorDetail !== "function") {
      throw new HttpError(501, "trajectory executor detail is unavailable");
    }
    const detail = provider.trajectoryExecutorDetail(jobId);
    if (!detail) throw new HttpError(404, "executor job not found");
    sendJson(res, 200, detail);
  });
}

export function handleStats(ctx: RouteContext): void {
  runIsolatedDebugRoute(ctx, () => {
    const { deps, res, url } = ctx;
    requireMethod(ctx, "GET");
    const provider = resolveTrajectoryProvider(deps.monitor);
    if (typeof provider.trajectorySnapshot !== "function") {
      throw new HttpError(501, "stats are unavailable");
    }
    const snapshot = provider.trajectorySnapshot({
      conversationId: conversationIdFrom(
        url.searchParams.get("conversation_id") ??
          url.searchParams.get("conversationId"),
      ),
      projectRoot: asString(url.searchParams.get("project_root")) || null,
    });
    const rawSnapshot = isRecord(snapshot) ? snapshot : ({} as Dict);
    const rawStats = isRecord(rawSnapshot.stats) ? rawSnapshot.stats : {};
    const rawSteps = Array.isArray(rawSnapshot.steps) ? rawSnapshot.steps : [];
    sendJson(res, 200, {
      ...rawStats,
      ok: true,
      surface: "trajectory",
      generated_at: rawSnapshot.generated_at,
      conversation_id: rawSnapshot.conversation_id ?? null,
      title: rawSnapshot.title ?? "",
      project_name: rawSnapshot.project_name ?? "",
      project_root: rawSnapshot.project_root ?? null,
      model: rawSnapshot.model ?? "",
      total_steps: rawSnapshot.total_steps ?? 0,
      returned_steps: rawSnapshot.returned_steps ?? 0,
      truncated: Boolean(rawSnapshot.truncated),
      stats: rawSnapshot.stats,
      steps: rawSteps,
      executors: rawSnapshot.executors ?? [],
    });
  });
}
