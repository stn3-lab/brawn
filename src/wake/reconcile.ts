// Orphan job reconciliation, detached worker supervision, and process tree termination.

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import { ORPHAN_LOG_SETTLE_SEC } from "../jobs/jobs";
import { ACTIVE_TASK_STATUSES } from "../jobs/status";
import { inferOutcomeFromLog, logQuietSec } from "../telemetry/outcome";

type Dict = Record<string, any>;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pidAlive(pid: number | null | undefined): boolean {
  if (!Number.isInteger(pid) || (pid ?? 0) <= 0) {
    return false;
  }
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Close out jobs whose executor died while the server was not watching.
 *
 * The worker is detached, so it usually outlives an Antigravity restart. But if
 * it was killed at the same time (or the server died mid-finalize), meta.json
 * would stay `running` forever and the conversation would never be woken.
 * Treating a dead pid as interrupted recovers that case; a job that actually
 * finished already has a terminal status and is untouched.
 */
export function reconcileOrphanedJob(jobDir: string, nowSec: number): boolean {
  const metaPath = path.join(jobDir, "meta.json");
  let meta: Dict;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (!isDict(raw)) return false;
    meta = raw;
  } catch {
    return false;
  }
  if (!ACTIVE_TASK_STATUSES.has(String(meta.status || "").toLowerCase())) {
    return false;
  }
  const startedAt = Number(meta.created_at ?? 0);
  // Give a freshly spawned worker time to publish its pid and start running.
  // Without a creation stamp there is nothing to reason about; leave it be.
  if (!(startedAt > 0) || nowSec - startedAt < 30) {
    return false;
  }
  if (pidAlive(Number.isInteger(meta.pid) ? Number(meta.pid) : null)) {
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
  const next = {
    ...meta,
    status: inferred ? inferred.status : "interrupted",
    exit_code: inferred ? inferred.exitCode : meta.exit_code,
    timeout_reason: inferred ? null : meta.timeout_reason ?? "worker_exited",
    finished_at: meta.finished_at ?? nowSec,
  };
  const tmp = `${metaPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, metaPath);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // best effort
    }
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

export interface TerminationHooks {
  platform?: NodeJS.Platform;
  isAlive?: (pid: number) => boolean;
  kill?: (target: number, signal: NodeJS.Signals) => void;
  taskkill?: (pid: number) => boolean;
}

function runTaskkill(pid: number): boolean {
  try {
    const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      encoding: "utf8",
      stdio: "ignore",
      timeout: 5000,
      windowsHide: true,
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

/** Stop a detached job, verifying liveness before reporting success. */
export function terminateJobProcess(
  pid: number,
  hooks: TerminationHooks = {},
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const platform = hooks.platform ?? process.platform;
  const isAlive = hooks.isAlive ?? pidAlive;
  const kill =
    hooks.kill ??
    ((target: number, signal: NodeJS.Signals): void => {
      process.kill(target, signal);
    });

  if (platform === "win32") {
    const taskkillOk = hooks.taskkill ? hooks.taskkill(pid) : runTaskkill(pid);
    if (taskkillOk && !isAlive(pid)) return true;
    try {
      kill(pid, "SIGKILL");
    } catch {
      // Process already gone or fallback kill failed.
    }
    return !isAlive(pid);
  }

  let signaled = false;
  try {
    kill(-pid, "SIGTERM");
    signaled = true;
  } catch {
    // Fall back to the single pid below.
  }
  if (!signaled) {
    try {
      kill(pid, "SIGTERM");
      signaled = true;
    } catch {
      // Process already gone or signal denied.
    }
  }
  if (!signaled) return !isAlive(pid);
  if (!isAlive(pid)) return true;
  let killed = false;
  try {
    kill(-pid, "SIGKILL");
    killed = true;
  } catch {
    try {
      kill(pid, "SIGKILL");
      killed = true;
    } catch {
      // Process already gone or signal denied.
    }
  }
  // SIGKILL cannot be caught; delivery is success even if a zombie remains
  // visible until its parent reaps it.
  return killed || !isAlive(pid);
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
  const metaPath = path.join(jobDir, "meta.json");
  let meta: Dict;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (!isDict(raw)) return "skipped";
    meta = raw;
  } catch {
    return "skipped";
  }
  if (!ACTIVE_TASK_STATUSES.has(String(meta.status || "").toLowerCase())) {
    return "skipped";
  }
  const pid = Number(meta.pid);
  if (!pidAlive(Number.isInteger(pid) ? pid : null)) {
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
        fs.writeFileSync(
          `${metaPath}.${process.pid}.tmp`,
          `${JSON.stringify({ ...meta, last_output_at: stamp, heartbeat_at: stamp }, null, 2)}\n`,
          "utf8",
        );
        fs.renameSync(`${metaPath}.${process.pid}.tmp`, metaPath);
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
  const next = {
    ...meta,
    status: "timed_out",
    timeout_reason: reason,
    finished_at: nowSec,
    heartbeat_at: new Date(activityAt * 1000).toISOString(),
  };
  try {
    fs.writeFileSync(`${metaPath}.${process.pid}.tmp`, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    fs.renameSync(`${metaPath}.${process.pid}.tmp`, metaPath);
  } catch {
    return "skipped";
  }
  return "timed_out";
}
