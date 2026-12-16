// Notification message formatting, batch-settlement checks, wake-stamp
// coalescing, and conversation/transcript idle detection.

import * as fs from "node:fs";
import * as path from "node:path";

import { conversationIdlePath } from "../shared/constants";
import {
  BRAIN_HOOK_FRESH_SEC,
  queryConversationRunState,
  readBrainHookState,
  readTranscriptTail,
} from "../cockpit/brain_state";
import {
  clip,
  DEFAULT_MAX_MESSAGE_CHARS,
  isAbnormalTerminalJob,
  RUNNING_STATUSES,
  SUMMARY_MAX_CHARS,
  TERMINAL_STATUSES,
  type JobSnapshot,
} from "./snapshot";
import {
  DEFAULT_IDLE_GRACE_SEC,
  DEFAULT_STOP_BUSY_MAX_AGE_SEC,
  DEFAULT_STOP_MAX_AGE_SEC,
  markWakeIdleDebounce,
} from "./delivery_state";
import type { WakeAnchor } from "../adapters/agy/wake_anchor";

type Dict = Record<string, any>;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Jobs that are finished, not yet announced, and traceable to a conversation.
 *
 * Jobs without an origin (dispatched before this feature existed, or from a
 * tool call whose hook never ran) are skipped rather than broadcast blindly.
 */
export function pendingNotifications(
  jobs: JobSnapshot[],
  options: { conversationId?: string | null; batchId?: string | null } = {},
): JobSnapshot[] {
  const conversationId = options.conversationId ?? null;
  const batchId = options.batchId ?? null;
  return jobs.filter((job) => {
    if (!TERMINAL_STATUSES.has(job.status)) return false;
    if (job.notified_at !== null) return false;
    if (!job.origin_conversation_id) return false;
    if (conversationId && job.origin_conversation_id !== conversationId) return false;
    if (batchId && job.batch_id !== batchId) return false;
    return true;
  });
}

function statusWord(status: string): string {
  switch (status) {
    case "completed":
      return "完成";
    case "failed":
      return "失败";
    case "timed_out":
      return "超时";
    case "canceled":
      return "已取消";
    case "cancelled":
      return "已取消";
    case "interrupted":
      return "已中断";
    default:
      return status;
  }
}

function needsFailureClosure(job: JobSnapshot): boolean {
  if (isAbnormalTerminalJob(job)) return true;
  const status = String(job.status ?? "").trim().toLowerCase();
  if (status === "changes_requested") return true;
  const review = String(job.review_status ?? "").trim().toLowerCase().replace(/-/g, "_");
  return review === "changes_requested" || review === "rejected";
}

/**
 * Build the wake-up message.
 *
 * Batch jobs that finished in the same window collapse into one message: the
 * cost of a wake-up is dominated by replaying the conversation, not by the
 * length of this text, so fewer messages beats shorter messages.
 */
export function buildNotification(
  jobs: JobSnapshot[],
  options: {
    maxChars?: number;
    wakeToken?: string | null;
    /** The user chatted about another topic while these jobs ran. */
    continuity?: boolean;
  } = {},
): string {
  const maxChars = options.maxChars ?? DEFAULT_MAX_MESSAGE_CHARS;
  const token = typeof options.wakeToken === "string" ? options.wakeToken.trim() : "";
  const lines: string[] = [];
  const shouldShowExit = (job: JobSnapshot): boolean =>
    job.exit_code !== null && !(job.status === "completed" && job.exit_code === 0);

  if (jobs.length === 1) {
    const job = jobs[0];
    const showExit = shouldShowExit(job);
    const title = job.task_title ? `「${job.task_title}」` : job.job_id;
    const meta = job.task_title
      ? `（${job.job_id}${showExit ? `，exit ${job.exit_code}` : ""}）`
      : showExit
        ? `（exit ${job.exit_code}）`
        : "";
    lines.push(
      `[Brawn] ${title} ${statusWord(job.status)}${meta}${token ? ` [wake:${token}]` : ""}`,
    );
  } else {
    lines.push(`[Brawn] ${jobs.length} 个子任务已结束${token ? ` [wake:${token}]` : ""}：`);
    for (const job of jobs) {
      const showExit = shouldShowExit(job);
      const title = job.task_title ? `「${job.task_title}」` : job.job_id;
      const meta = job.task_title
        ? `（${job.job_id}${showExit ? `，exit ${job.exit_code}` : ""}）`
        : showExit
          ? `（exit ${job.exit_code}）`
          : "";
      lines.push(`- ${title}：${statusWord(job.status)}${meta}`);
    }
  }
  for (const job of jobs) {
    if (job.summary) {
      const prefix = jobs.length === 1 ? "" : `${job.job_id}: `;
      lines.push(`${prefix}${clip(job.summary, SUMMARY_MAX_CHARS)}`);
    }
  }
  const branches = jobs
    .filter((job) => job.worktree_branch)
    .map((job) => ({ job_id: job.job_id, branch: job.worktree_branch! }));
  if (branches.length === 1 && jobs.length === 1) {
    lines.push(`worktree: ${branches[0].branch}`);
  } else if (branches.length > 0) {
    lines.push(
      `worktree: ${branches.map((item) => `${item.job_id}=${item.branch}`).join(", ")}`,
    );
  }
  if (options.continuity === true) {
    lines.push(
      "说明：你在任务运行期间聊过别的话题；请先简洁汇报上面的结果，再自然接续当前对话，不要忽略用户刚说的事。",
    );
  }
  if (jobs.some(needsFailureClosure)) {
    lines.push(
      '失败闭环：请对异常或需修改任务明确闭环（优先 resume_task 继续；若改用新 dispatch_task 替代，请传 supersedes: ["<旧job_id>"]，或调用 cancel_task 归档放弃的任务），避免红灯告警残留。',
    );
  }
  return clip(lines.join("\n"), maxChars);
}

/** Group jobs by `(origin_conversation_id, batch_id)` for batch-settlement checks. */
export function indexBatchSiblings(
  snapshots: ReadonlyArray<{ job: JobSnapshot }>,
): Map<string, JobSnapshot[]> {
  const batchSiblings = new Map<string, JobSnapshot[]>();
  for (const { job } of snapshots) {
    if (!job.origin_conversation_id || !job.batch_id) continue;
    const key = `${job.origin_conversation_id}\u0000${job.batch_id}`;
    const list = batchSiblings.get(key) ?? [];
    list.push(job);
    batchSiblings.set(key, list);
  }
  return batchSiblings;
}

/**
 * True when a routine completion should wait for active siblings in its batch
 * to settle so they land in one consolidated wake-up.
 *
 * An abnormal terminal sibling breaks the barrier so failures surface promptly,
 * and siblings older than `batchSettleMaxSec` stop blocking so a stuck queue
 * cannot wedge wakes forever.
 */
export function isBlockedByBatchSiblings(
  job: JobSnapshot,
  batchSiblings: ReadonlyMap<string, JobSnapshot[]>,
  nowSec: number,
  batchSettleMaxSec: number,
): boolean {
  const batchKey =
    job.batch_id && job.origin_conversation_id
      ? `${job.origin_conversation_id}\u0000${job.batch_id}`
      : "";
  const siblings = batchKey ? batchSiblings.get(batchKey) ?? [] : [];
  const batchHasError = siblings.some(
    (sibling) => sibling.job_id !== job.job_id && isAbnormalTerminalJob(sibling),
  );
  const blockingSibling = siblings.some((sibling) => {
    if (sibling.job_id === job.job_id) return false;
    if (!RUNNING_STATUSES.has(sibling.status)) return false;
    const created = Number(sibling.created_at) || 0;
    if (created <= 0) return false;
    return nowSec - created < batchSettleMaxSec;
  });
  return job.status === "completed" && !batchHasError && blockingSibling;
}

/**
 * Evaluate the quiet-idle debounce window after a user chatted while a job ran.
 *
 * Returns a skip reason while waiting (stamping the debounce anchor on first
 * observation or new user turns), or `null` once the job is ready to wake.
 */
export function checkQuietIdleDebounce(
  jobDir: string,
  job: JobSnapshot,
  currentAnchor: WakeAnchor | null,
  nowSec: number,
  idleDebounceSec: number,
): string | null {
  if (idleDebounceSec <= 0) {
    return null;
  }
  const since = job.wake_idle_since;
  const storedTurns = job.wake_idle_user_turns;
  const storedTs = job.wake_idle_last_user_ts;
  const currentTurns = currentAnchor?.user_turns ?? null;
  const currentTs = currentAnchor?.last_user_ts ?? null;
  const turnsChanged =
    since === null ||
    (currentTurns !== null &&
      (storedTurns === null ||
        storedTurns === undefined ||
        currentTurns > storedTurns));
  const tsChanged =
    since !== null &&
    currentTs !== null &&
    storedTs !== null &&
    storedTs !== undefined &&
    currentTs > storedTs + 0.001;
  if (turnsChanged || tsChanged) {
    if (!markWakeIdleDebounce(jobDir, nowSec, currentAnchor)) {
      return "idle debounce stamp failed; retrying next tick";
    }
    return `quiet-idle debounce started (${Math.round(idleDebounceSec)}s)`;
  }
  const elapsed = nowSec - (since as number);
  if (elapsed < idleDebounceSec) {
    return `quiet-idle debounce (${Math.ceil(idleDebounceSec - elapsed)}s left)`;
  }
  return null;
}

function wakeStampPath(stateDir: string): string {
  return path.join(stateDir, "wake_sent.json");
}

/** Last wake-up time per conversation, so bursts of completions cost one wake. */
export function lastWakeAt(stateDir: string, conversationId: string): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(wakeStampPath(stateDir), "utf8"));
    if (!isDict(raw)) return null;
    const value = raw[conversationId];
    return typeof value === "number" ? value : null;
  } catch {
    return null;
  }
}

export function stampWake(stateDir: string, conversationId: string, nowSec: number): void {
  let current: Dict = {};
  try {
    const raw = JSON.parse(fs.readFileSync(wakeStampPath(stateDir), "utf8"));
    if (isDict(raw)) current = raw;
  } catch {
    // Missing or corrupt state simply starts a fresh map.
  }
  const pruned: Dict = {};
  for (const [key, value] of Object.entries(current)) {
    if (typeof value === "number" && nowSec - value < 24 * 3600) {
      pruned[key] = value;
    }
  }
  pruned[conversationId] = nowSec;
  try {
    const target = wakeStampPath(stateDir);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(pruned)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {
    // Coalescing is an optimisation; failing to record it only costs tokens.
  }
}

/** True when the conversation's transcript has been quiet long enough to inject. */
export function transcriptIdle(
  transcriptPath: string | null | undefined,
  nowSec: number,
  graceSec = DEFAULT_IDLE_GRACE_SEC,
): boolean {
  if (graceSec <= 0) {
    return true;
  }
  if (!transcriptPath) {
    return true;
  }
  try {
    const stat = fs.statSync(transcriptPath);
    return nowSec - stat.mtimeMs / 1000 >= graceSec;
  } catch (error) {
    // A missing transcript means there is no pending turn to protect. Any
    // other stat failure is transient/unreadable: fail safe and re-check next
    // tick instead of injecting mid-turn.
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * Idle verdict for a conversation.
 *
 * Antigravity's `Stop` hook reports the authoritative `fullyIdle` flag; when it
 * has reported for this conversation we trust it (a stamp older than the grace
 * window is treated as stale so a killed app cannot wedge the notifier). Only
 * when no Stop hook has ever run do we fall back to transcript quiet time.
 */
export function conversationIdle(
  conversationId: string,
  transcriptPath: string | null | undefined,
  nowSec: number,
  options: { stateDir: string; graceSec?: number; stopMaxAgeSec?: number; stopBusyMaxAgeSec?: number },
): boolean {
  const graceSec = options.graceSec ?? DEFAULT_IDLE_GRACE_SEC;
  if (graceSec <= 0) {
    return true;
  }
  try {
    const raw = JSON.parse(
      fs.readFileSync(conversationIdlePath(conversationId, options.stateDir), "utf8"),
    );
    if (isDict(raw) && typeof raw.at === "number") {
      const age = nowSec - raw.at;
      const idle = raw.fully_idle === true;
      const maxAge = idle
        ? options.stopMaxAgeSec ?? DEFAULT_STOP_MAX_AGE_SEC
        : options.stopBusyMaxAgeSec ?? DEFAULT_STOP_BUSY_MAX_AGE_SEC;
      if (age <= maxAge) {
        return idle;
      }
    }
  } catch {
    // no Stop hook recorded yet; fall through
  }
  return transcriptIdle(transcriptPath, nowSec, graceSec);
}

export function stopVerdict(
  conversationId: string,
  stateDir: string,
): { fullyIdle: boolean; at: number } | null {
  try {
    const raw = JSON.parse(
      fs.readFileSync(conversationIdlePath(conversationId, stateDir), "utf8"),
    );
    if (!isDict(raw) || typeof raw.at !== "number") return null;
    return { fullyIdle: raw.fully_idle === true, at: raw.at };
  } catch {
    return null;
  }
}

export function transcriptActivityMs(transcriptPath: string | null | undefined): number {
  if (!transcriptPath) return 0;
  try {
    return fs.statSync(transcriptPath).mtimeMs;
  } catch {
    return 0;
  }
}

export interface QuietVerdict {
  idle: boolean;
  /** Epoch ms of the post-interjection idle proof that anchors the grace. */
  idleAtMs: number;
  reason: string;
}

/**
 * Decide whether the conversation is quiet *after* the user's interjection.
 *
 * A stale `fully_idle` Stop that predates the interjection proves nothing: the
 * brain was idle before the new turn, not after it. We therefore require a
 * post-interjection Stop (or an explicit RPC-idle + non-pending transcript
 * proof), and fail closed to `waiting_idle` otherwise. The returned
 * `idleAtMs` anchors the grace countdown so it can never start before the
 * interjection ended.
 */
export async function conversationQuietNow(
  conversationId: string,
  transcriptPath: string | null | undefined,
  nowSec: number,
  stateDir: string,
  options: {
    latestUserTurnMs: number;
    appDataDir: string;
    env?: Record<string, string | undefined>;
    brainRpcResult?: boolean | null;
  },
): Promise<QuietVerdict> {
  const latestUserTurnMs = Number.isFinite(options.latestUserTurnMs)
    ? Math.max(0, options.latestUserTurnMs)
    : 0;
  const hook = readBrainHookState(stateDir, conversationId);
  const hookFresh =
    hook !== null && nowSec - hook.updated_at <= BRAIN_HOOK_FRESH_SEC;
  const stop = stopVerdict(conversationId, stateDir);
  const tail = transcriptPath
    ? readTranscriptTail(transcriptPath, nowSec)
    : null;
  let rpcResult: boolean | null = null;
  if (options.brainRpcResult !== undefined) {
    rpcResult = options.brainRpcResult;
  } else {
    try {
      rpcResult = await queryConversationRunState(conversationId, {
        env: options.env ?? process.env,
        antigravityDir: options.appDataDir,
        stateDir,
      });
    } catch {
      rpcResult = null;
    }
  }
  // RPC says the brain is running: fail closed, even if an older Stop says
  // idle. The reverse (RPC idle) is only accepted with clean transcript proof.
  if (rpcResult === true) {
    return { idle: false, idleAtMs: 0, reason: "ls_rpc_running" };
  }

  const stopMs = stop ? stop.at * 1000 : 0;
  const stopIsPostInterjection =
    stop !== null &&
    nowSec - stop.at <= DEFAULT_STOP_MAX_AGE_SEC &&
    nowSec >= stop.at - 5 &&
    stopMs + 1000 >= latestUserTurnMs;
  if (stopIsPostInterjection) {
    if (!stop.fullyIdle) {
      return { idle: false, idleAtMs: 0, reason: "stop_busy" };
    }
    if (
      hookFresh &&
      hook.status === "running" &&
      hook.updated_at * 1000 > stopMs + 1000
    ) {
      return { idle: false, idleAtMs: 0, reason: "brain_hook_running" };
    }
    if (tail && tail.pending && tail.mtime * 1000 > stopMs + 1000) {
      return { idle: false, idleAtMs: 0, reason: "transcript_pending_after_stop" };
    }
    return {
      idle: true,
      idleAtMs: Math.max(stopMs, latestUserTurnMs),
      reason: "post_interjection_stop_idle",
    };
  }

  if (hookFresh && hook.status === "running") {
    return { idle: false, idleAtMs: 0, reason: "brain_hook_running" };
  }
  // RPC-idle is authoritative when the transcript is no longer waiting on a
  // model/tool result and has advanced past the interjection.
  if (
    rpcResult === false &&
    tail !== null &&
    !tail.pending &&
    tail.mtime * 1000 >= latestUserTurnMs
  ) {
    return {
      idle: true,
      // The observation time is the only trustworthy post-interjection idle
      // timestamp when no Stop hook exists; never anchor to an older mtime.
      idleAtMs: Math.max(nowSec * 1000, latestUserTurnMs),
      reason: "rpc_idle_transcript_settled",
    };
  }
  return {
    idle: false,
    idleAtMs: 0,
    reason: stop
      ? "no_post_interjection_idle_proof"
      : "no_reliable_idle_proof",
  };
}
