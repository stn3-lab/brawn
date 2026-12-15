// Schedule-polling and repeated `inspect_task` throttling rules.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { resolveStateDir } from "../shared/constants";
import {
  type Dict,
  type HookEnv,
  collect,
  deny,
  firstNonEmpty,
  isDict,
  normalizeTool,
  pollGuardEnabled,
} from "./config";

// A schedule wake-up replays the whole conversation. AGY used it as a 90-180s
// poll timer, which dominated quota usage, so polling-intent prompts are
// rejected while jobs are running; genuine reminders still pass.
const POLL_PROMPT_RE =
  /inspect_task|list_tasks|dashboard_state|\b(?:dsh|claude|codex|agy|gemini|job)-\d{6}-[0-9a-f]{4,}\b|\bpoll(?:ing)?\b|\b(?:check|checking|watch|watch(?:ing)?|monitor|monitoring)\b[^.\n]{0,80}\b(?:job|jobs|batch|batches|worktree|worktrees)\b|\bonce\s+(?:it\s+)?(?:is\s+)?(?:completed|finished|done)\b/i;
const SCHEDULE_PROMPT_KEYS = ["Prompt", "prompt", "Message", "message", "Text", "text"];
// Stateless variant: a /g regex used with `.test()` leaks `lastIndex` between
// calls, which would make validation depend on call order.
const JOB_ID_EXACT_RE = /^(?:dsh|claude|codex|agy|gemini|job)-\d{6}-[0-9a-f]{4,}$/;
const RUNNING_STATUSES = new Set(["running", "queued", "pending", "starting", "in_progress"]);

// `inspect_task` is legitimate once per finished task, but a tight loop on a
// still-running task just replays the conversation. Allow the first check, then
// require a cooldown while that task is still running.
const DETAIL_REPEAT_COOLDOWN_SEC = 180;

/** Antigravity's daemon schedule (swarm monitor / user cron) bypasses polling guard. */
function daemonFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "true" || normalized === "1";
  }
  return false;
}

export function isDaemonSchedule(args: Dict): boolean {
  // Check every alias: a literal `"false"` on one key must never mask a real
  // daemon flag on another.
  return (
    daemonFlag(args.IsDaemon) ||
    daemonFlag(args.isDaemon) ||
    daemonFlag(args.is_daemon)
  );
}

function scheduleReason(sample: string): string {
  const snippet = sample.replace(/\s+/g, " ").trim().slice(0, 120);
  return (
    "Blocked polling via the built-in `schedule` tool" +
    (snippet ? ` (prompt: "${snippet}")` : "") +
    ". A schedule wake-up replays the whole conversation, so a 90-180s timer " +
    "loop costs far more tokens than the work it watches. Jobs you dispatch " +
    "through Brawn now wake this conversation by themselves when they " +
    "reach a terminal state. End the turn now; do not schedule, poll, or wait " +
    "for progress. For a live view open the Brawn side panel (it " +
    "refreshes itself and costs no model tokens)."
  );
}

/** True when any Brawn job under this state dir is still running. */
function hasRunningJobs(stateDir: string): boolean {
  const jobsDir = path.join(stateDir, "jobs");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(jobsDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(jobsDir, entry.name, "meta.json"), "utf8"));
      if (isDict(meta) && RUNNING_STATUSES.has(String(meta.status || "").toLowerCase())) {
        return true;
      }
    } catch {
      // A job without readable metadata cannot be reasoned about; ignore it.
    }
  }
  return false;
}

/**
 * Only kill `schedule` when it is used as a task poller.
 *
 * Reminders, cron reports, and deferred-to-a-specific-time work are legitimate
 * uses and must keep working; what burns quota is re-waking the conversation
 * every 90-180s solely to ask "are the jobs done yet".
 */
export function checkSchedule(args: Dict, stateDir: string): Dict | null {
  const prompts = collect(args, SCHEDULE_PROMPT_KEYS);
  if (prompts.length === 0 || !hasRunningJobs(stateDir)) {
    return null;
  }
  for (const prompt of prompts) {
    if (POLL_PROMPT_RE.test(prompt)) {
      return deny(scheduleReason(prompt));
    }
  }
  return null;
}

/** True when this MCP call is Brawn's own `inspect_task` tool. */
export function isInspectTask(args: Dict): boolean {
  const nested = firstNonEmpty(args.ToolName, args.toolName, args.tool_name, args.name);
  const candidates = [nested, args.Tool, args.tool].filter(
    (value): value is string => typeof value === "string",
  );
  return candidates.some((value) => normalizeTool(value) === "inspect_task");
}

function pollStatePath(env: HookEnv): string {
  const override = env.BRAWN_POLL_GUARD_STATE;
  if (override && override.trim()) {
    return override;
  }
  return path.join(os.tmpdir(), "brawn-agy-guard", "polls.json");
}

function loadPollLog(target: string, nowSec: number): Dict {
  try {
    const raw = JSON.parse(fs.readFileSync(target, "utf8"));
    if (isDict(raw)) {
      const pruned: Dict = {};
      for (const [key, value] of Object.entries(raw)) {
        if (
          isDict(value) &&
          typeof value.at === "number" &&
          nowSec - value.at < 900
        ) {
          pruned[key] = value;
        }
      }
      return pruned;
    }
  } catch {
    // Missing or corrupt state is treated as empty; the guard stays fail-open.
  }
  return {};
}

/** Extract the single task id an `inspect_task` call is asking about. */
function inspectTaskId(args: Dict): string | null {
  const raw = firstNonEmpty(
    args.Arguments,
    args.arguments,
    args.Params,
    args.params,
    args.Input,
    args.input,
  );
  let body: Dict = args;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      body = isDict(parsed) ? parsed : {};
    } catch {
      body = {};
    }
  } else if (isDict(raw)) {
    body = raw;
  }
  for (const candidate of [body.task_id, body.taskId, args.task_id, args.taskId]) {
    if (typeof candidate === "string" && JOB_ID_EXACT_RE.test(candidate.trim().toLowerCase())) {
      return candidate.trim().toLowerCase();
    }
  }
  return null;
}

function jobStatus(stateDir: string, jobId: string): string | null {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(stateDir, "jobs", jobId, "meta.json"), "utf8"));
    return isDict(meta) && typeof meta.status === "string" ? meta.status.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Throttle repeated detail reads for a job that is still running.
 *
 * Reading details on a finished job is exactly what the wake-up asks for, so
 * that is always allowed. The waste is re-reading a running job every few
 * seconds; the side panel shows the same data without any model tokens.
 */
export function checkInspectTask(args: Dict, env: HookEnv): Dict | null {
  if (!pollGuardEnabled(env)) {
    return null;
  }
  const jobId = inspectTaskId(args);
  if (!jobId) {
    return null;
  }
  const stateDir = resolveStateDir(env);
  const status = jobStatus(stateDir, jobId);
  if (status !== null && !RUNNING_STATUSES.has(status)) {
    return null;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const target = pollStatePath(env);
  const seen = loadPollLog(target, nowSec);
  const key = `details:${jobId}`;
  const record = isDict(seen[key]) ? seen[key] : {};
  const lastAt = typeof record.at === "number" ? Number(record.at) : 0;
  if (lastAt > 0 && nowSec - lastAt < DETAIL_REPEAT_COOLDOWN_SEC) {
    return deny(
      `Blocked a repeated \`inspect_task\` for ${jobId} while it is still running. ` +
        "Its status and tail do not change between model turns, and each call replays " +
        "the whole conversation. End this turn and let the completion notifier wake you; " +
        "use the Brawn side panel if you want live progress without spending tokens.",
    );
  }
  seen[key] = { count: (typeof record.count === "number" ? Number(record.count) : 0) + 1, at: nowSec };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(seen)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {
    // Best effort; the guard still fails open on the next attempt.
  }
  return null;
}
