// Orphan job reconciliation, detached worker supervision, and process tree termination.

import * as fs from "node:fs";
import * as path from "node:path";

import { ORPHAN_LOG_SETTLE_SEC } from "../jobs/types";
import { ACTIVE_TASK_STATUSES } from "../jobs/status";
import { getJobMeta, jobIdFromDir, updateJobMetaAtomic } from "../shared/state_db";
import { isPidAlive, terminateProcessGroupSync, type ProcessGroupTerminationHooks } from "../shared/utils";
import { inferOutcomeFromLog, logQuietSec } from "../telemetry/outcome";

type Dict = Record<string, any>;

/**
 * Close out jobs whose executor died while the server was not watching.
 *
 * The worker is detached, so it usually outlives an Antigravity restart. But if
 * it was killed at the same time (or the server died mid-finalize), job state
 * would stay `running` forever and the conversation would never be woken.
 * Treating a dead pid as interrupted recovers that case; a job that actually
 * finished already has a terminal status and is untouched.
 */
export function reconcileOrphanedJob(jobDir: string, nowSec: number): boolean {
  const { stateDir, jobId } = jobIdFromDir(jobDir);
  let meta: Dict | null;
  try {
    meta = getJobMeta(stateDir, jobId);
  } catch {
    return false;
  }
  if (!meta || !ACTIVE_TASK_STATUSES.has(String(meta.status || "").toLowerCase())) {
    return false;
  }
  const startedAt = Number(meta.created_at ?? 0);
  // Give a freshly spawned worker time to publish its pid and start running.
  // Without a creation stamp there is nothing to reason about; leave it be.
  if (!(startedAt > 0) || nowSec - startedAt < 30) {
    return false;
  }
  if (isPidAlive(Number.isInteger(meta.pid) ? Number(meta.pid) : -1)) {
    return false;
  }
  // The worker is gone but the server that owned it may have been restarted
  // before `finalize` could write the real outcome. Ask the worker's own log
  // first: reporting a successful job as "interrupted" makes the orchestrator
  // redo finished work, which is both misleading and expensive.
  // Give the last JSONL line a moment to land before deciding; a log that is
  // still being flushed would otherwise look like a mid-turn kill.
  const quietSec = logQuietSec(jobDir, nowSec);
  if (quietSec !== null && quietSec < ORPHAN_LOG_SETTLE_SEC) {
    return false;
  }
  const inferred = inferOutcomeFromLog(jobDir, typeof meta.executor === "string" ? meta.executor : null);
  try {
    return (
      updateJobMetaAtomic(stateDir, jobId, (current) => {
        if (!ACTIVE_TASK_STATUSES.has(String(current.status || "").toLowerCase())) {
          return { result: false };
        }
        return {
          next: {
            ...current,
            status: inferred ? inferred.status : "interrupted",
            exit_code: inferred ? inferred.exitCode : current.exit_code,
            timeout_reason: inferred ? null : current.timeout_reason ?? "worker_exited",
            finished_at: current.finished_at ?? nowSec,
          },
          result: true,
        };
      }) === true
    );
  } catch {
    return false;
  }
}

function metaMtimeSec(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs / 1000;
  } catch {
    return null;
  }
}

export type TerminationHooks = ProcessGroupTerminationHooks;

/** Stop a detached job, verifying liveness before reporting success. */
export function terminateJobProcess(
  pid: number,
  hooks: TerminationHooks = {},
): boolean {
  return terminateProcessGroupSync(pid, hooks);
}

/**
 * Keep supervising a job whose owning MCP process is gone.
 *
 * The worker is detached and keeps running, but the supervisor loop that
 * refreshes `heartbeat_at` and enforces idle/wall-clock budgets dies with the
 * server. Without this, a restarted app would show a stale heartbeat forever
 * and a hung executor would never be reaped.
 */
export function superviseRunningJob(jobDir: string, nowSec: number): "ok" | "timed_out" | "skipped" {
  const { stateDir, jobId } = jobIdFromDir(jobDir);
  let meta: Dict | null;
  try {
    meta = getJobMeta(stateDir, jobId);
  } catch {
    return "skipped";
  }
  if (!meta || !ACTIVE_TASK_STATUSES.has(String(meta.status || "").toLowerCase())) {
    return "skipped";
  }
  const pid = Number(meta.pid);
  if (!isPidAlive(Number.isInteger(pid) ? pid : -1)) {
    return "skipped";
  }
  const createdAt = Number(meta.created_at ?? 0);
  if (!(createdAt > 0)) {
    return "skipped";
  }

  const stdoutPath = path.join(jobDir, "stdout.log");
  // Only the worker's own output counts as activity. Falling back to
  // `created_at` here would let a job that has been silent since it started
  // look fresh forever, which defeats the idle budget after a restart.
  const activityAt = metaMtimeSec(stdoutPath) ?? createdAt;

  let reason: "wall_clock" | "idle" | null = null;
  const wallSec = Number(meta.timeout_sec);
  if (Number.isFinite(wallSec) && wallSec > 0 && nowSec - createdAt >= wallSec) {
    reason = "wall_clock";
  } else {
    const idleSec = Number(meta.idle_timeout_sec);
    if (Number.isFinite(idleSec) && idleSec > 0 && nowSec - activityAt >= idleSec) {
      reason = "idle";
    }
  }

  if (reason === null) {
    // Mirror the owner's heartbeat so the UI and other readers see liveness.
    // Skip it when the live owner already wrote a recent stamp, otherwise the
    // two writers would overwrite each other on every tick.
    const stamp = new Date(activityAt * 1000).toISOString();
    const existing = Date.parse(String(meta.heartbeat_at ?? ""));
    const ownerIsFresh = Number.isFinite(existing) && Math.abs(existing / 1000 - activityAt) <= 30;
    if (!ownerIsFresh && meta.last_output_at !== stamp) {
      try {
        updateJobMetaAtomic(stateDir, jobId, () => ({
          patch: { last_output_at: stamp, heartbeat_at: stamp },
          result: true,
        }));
      } catch {
        // best effort
      }
    }
    return "ok";
  }

  if (!terminateJobProcess(pid)) {
    // Leave the job running so the next supervision tick can retry; never
    // record a timeout for a worker that was not actually stopped.
    return "skipped";
  }
  try {
    const updated = updateJobMetaAtomic(stateDir, jobId, () => ({
      patch: {
        status: "timed_out",
        timeout_reason: reason,
        finished_at: nowSec,
        heartbeat_at: new Date(activityAt * 1000).toISOString(),
      },
      result: true,
    }));
    if (updated !== true) return "skipped";
  } catch {
    return "skipped";
  }
  return "timed_out";
}
