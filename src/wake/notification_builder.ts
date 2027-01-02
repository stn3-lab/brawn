// Notification message formatting, batch-settlement checks, wake-stamp
// coalescing, and conversation/transcript idle detection.

import * as fs from "node:fs";

import { readConversationState } from "../shared/conversation_state";
import { classifyFailureCode, type FailureCode } from "../jobs/text";
import { getKv, mutateKv } from "../shared/state_db";
import { isDict } from "../shared/utils";
import {
  BRAIN_HOOK_FRESH_SEC,
  queryConversationRunState,
  readBrainHookState,
  readTranscriptTail,
  type BrainHookState,
} from "../cockpit/brain_state";
import {
  clip,
  DEFAULT_MAX_MESSAGE_CHARS,
  isAbnormalTerminalJob,
  RUNNING_STATUSES,
  SUMMARY_MAX_CHARS,
  type JobSnapshot,
  type VerificationDigest,
} from "./snapshot";
import {
  DEFAULT_IDLE_GRACE_SEC,
  DEFAULT_STOP_BUSY_MAX_AGE_SEC,
  DEFAULT_STOP_MAX_AGE_SEC,
  markWakeIdleDebounce,
} from "./delivery_state";
import type { HostAdapter, WakeAnchor } from "../adapters/types";

type Dict = Record<string, any>;

const STATUS_WORDS: Record<string, string> = {
  completed: "完成",
  failed: "失败",
  timed_out: "超时",
  canceled: "已取消",
  cancelled: "已取消",
  interrupted: "已中断",
};

function resolvedFailureCode(job: JobSnapshot): FailureCode {
  if (job.failure_code && job.failure_code !== "failed") {
    return job.failure_code;
  }
  const text = [job.failure_reason, job.summary]
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .join("\n");
  return classifyFailureCode(
    String(job.status ?? "").trim().toLowerCase().replace(/-/g, "_"),
    String(job.timeout_reason ?? "").trim().toLowerCase(),
    String(job.loop_health ?? "").trim().toLowerCase(),
    text || null,
  );
}

function buildFailureClosureLine(jobs: JobSnapshot[]): string | null {
  const codes = jobs.map(resolvedFailureCode);
  const hasAuthRequired = codes.includes("auth_required");
  const hasNetworkError = codes.includes("network_error");
  const hasOtherFailure = jobs.some(
    (job, index) =>
      needsFailureClosure(job) &&
      codes[index] !== "auth_required" &&
      codes[index] !== "network_error",
  );
  if (!hasAuthRequired && !hasNetworkError && !hasOtherFailure) {
    return null;
  }
  const guidance: string[] = [];
  if (hasAuthRequired) {
    guidance.push(
      '登录阻塞（auth_required）：执行器未登录或凭证已过期，需人工完成登录；切勿盲目 resume_task，请提示用户登录（或切换执行器后 dispatch_task(..., supersedes: ["<旧job_id>"])）。',
    );
  }
  if (hasNetworkError) {
    guidance.push(
      '网络波动（network_error）：上游/网络瞬时异常，可直接安全重试（dispatch_task(..., supersedes: ["<旧job_id>"]) 或 resume_task），无需人工登录。',
    );
  }
  if (hasOtherFailure) {
    guidance.push(
      '失败闭环：执行级异常由主脑自主决策并闭环（resume_task 继续、dispatch_task(..., supersedes: ["<旧job_id>"]) 替代，或 cancel_task 归档已完成/废弃任务），勿将底层子任务处理推给用户；仅当需要真实产品/人工决策时才保留红灯，并在对话中明确说明阻塞点与需用户确认的决策。',
    );
  }
  return guidance.join("\n");
}

function needsFailureClosure(job: JobSnapshot): boolean {
  if (isAbnormalTerminalJob(job)) return true;
  if (String(job.status ?? "").trim().toLowerCase() === "changes_requested") return true;
  const review = String(job.review_status ?? "").trim().toLowerCase().replace(/-/g, "_");
  return review === "changes_requested" || review === "rejected";
}

function formatJobTitleAndMeta(job: JobSnapshot): { title: string; meta: string } {
  const showExit = job.exit_code !== null && !(job.status === "completed" && job.exit_code === 0);
  const title = job.task_title ? `「${job.task_title}」` : job.job_id;
  const meta = job.task_title
    ? `（${job.job_id}${showExit ? `，exit ${job.exit_code}` : ""}）`
    : showExit
      ? `（exit ${job.exit_code}）`
      : "";
  return { title, meta };
}

export function formatVerificationDigest(digest: VerificationDigest): string {
  const parts = [
    `risk=${digest.risk_level}`,
    `files=${digest.files_changed} (+${digest.insertions}/-${digest.deletions})`,
    `cmds=${digest.commands_passed} pass, ${digest.commands_failed} fail`,
    digest.outside_allowed_paths === 0
      ? "scope=ok"
      : `outside_scope=${digest.outside_allowed_paths}`,
  ];
  if (
    (digest.risk_level === "medium" || digest.risk_level === "high") &&
    Array.isArray(digest.risk_reasons) &&
    digest.risk_reasons.length > 0
  ) {
    parts.push(`reasons=${digest.risk_reasons.slice(0, 3).join(",")}`);
  }
  if (
    digest.fast_path_eligible !== false &&
    digest.risk_level !== "high" &&
    digest.commands_failed === 0 &&
    digest.outside_allowed_paths === 0 &&
    digest.commands_passed >= 1
  ) {
    parts.push("fast_path=ok");
  }
  return parts.join(" | ");
}

/**
 * Build the wake-up message. Batch jobs that finished in the same window
 * collapse into one message to minimize conversation replay cost.
 */
export function buildNotification(
  jobs: JobSnapshot[],
  options: { maxChars?: number; wakeToken?: string | null; continuity?: boolean } = {},
): string {
  const maxChars = options.maxChars ?? DEFAULT_MAX_MESSAGE_CHARS;
  const token = typeof options.wakeToken === "string" ? options.wakeToken.trim() : "";
  const tokenSuffix = token ? ` [wake:${token}]` : "";
  const lines: string[] = [];

  if (jobs.length === 1) {
    const job = jobs[0];
    const { title, meta } = formatJobTitleAndMeta(job);
    lines.push(`[Brawn] ${title} ${STATUS_WORDS[job.status] ?? job.status}${meta}${tokenSuffix}`);
  } else {
    lines.push(`[Brawn] ${jobs.length} 个子任务已结束${tokenSuffix}：`);
    for (const job of jobs) {
      const { title, meta } = formatJobTitleAndMeta(job);
      lines.push(`- ${title}：${STATUS_WORDS[job.status] ?? job.status}${meta}`);
    }
  }
  for (const job of jobs) {
    if (job.status === "completed" && job.verification_digest) {
      const prefix = jobs.length === 1 ? "verify" : `verify (${job.job_id})`;
      lines.push(`${prefix}: ${formatVerificationDigest(job.verification_digest)}`);
    }
  }
  for (const job of jobs) {
    if (job.summary) {
      lines.push(`${jobs.length === 1 ? "" : `${job.job_id}: `}${clip(job.summary, SUMMARY_MAX_CHARS)}`);
    }
  }
  const branches = jobs.filter((job) => job.worktree_branch);
  if (branches.length === 1 && jobs.length === 1) {
    lines.push(`worktree: ${branches[0].worktree_branch}`);
  } else if (branches.length > 0) {
    lines.push(`worktree: ${branches.map((j) => `${j.job_id}=${j.worktree_branch}`).join(", ")}`);
  }
  if (options.continuity === true) {
    lines.push(
      "说明：你在任务运行期间聊过别的话题；请先简洁汇报上面的结果，再自然接续当前对话，不要忽略用户刚说的事。",
    );
  }
  const failureClosureLine = buildFailureClosureLine(jobs);
  const body = lines.join("\n");
  if (!failureClosureLine) {
    return clip(body, maxChars);
  }
  const combined = `${body}\n${failureClosureLine}`;
  if (combined.length <= maxChars) {
    return combined;
  }
  const bodyBudget = maxChars - failureClosureLine.length - 1;
  if (bodyBudget <= 0) {
    return clip(failureClosureLine, maxChars);
  }
  return `${clip(body, bodyBudget)}\n${failureClosureLine}`;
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
 * to settle so they land in one consolidated wake-up. Abnormal siblings break
 * the barrier immediately; siblings older than `batchSettleMaxSec` stop blocking.
 */
export function isBlockedByBatchSiblings(
  job: JobSnapshot,
  batchSiblings: ReadonlyMap<string, JobSnapshot[]>,
  nowSec: number,
  batchSettleMaxSec: number,
): boolean {
  if (job.status !== "completed" || !job.batch_id || !job.origin_conversation_id) return false;
  const siblings = batchSiblings.get(`${job.origin_conversation_id}\u0000${job.batch_id}`) ?? [];
  let hasActive = false;
  for (const sibling of siblings) {
    if (sibling.job_id === job.job_id) continue;
    if (isAbnormalTerminalJob(sibling)) return false;
    const created = Number(sibling.created_at) || 0;
    if (RUNNING_STATUSES.has(sibling.status) && created > 0 && nowSec - created < batchSettleMaxSec) {
      hasActive = true;
    }
  }
  return hasActive;
}

/**
 * Evaluate the quiet-idle debounce window after a user chatted while a job ran.
 * Returns a skip reason while waiting or `null` once ready to wake.
 */
export function checkQuietIdleDebounce(
  jobDir: string,
  job: JobSnapshot,
  currentAnchor: WakeAnchor | null,
  nowSec: number,
  idleDebounceSec: number,
  confirmedIdleSince: number | null = null,
): string | null {
  if (idleDebounceSec <= 0) return null;
  const since = job.wake_idle_since;
  const currentTurns = currentAnchor?.user_turns ?? null;
  const currentTs = currentAnchor?.last_user_ts ?? null;
  const turnsChanged =
    since === null ||
    (currentTurns !== null && (job.wake_idle_user_turns == null || currentTurns > job.wake_idle_user_turns));
  const tsChanged =
    since !== null &&
    currentTs !== null &&
    job.wake_idle_last_user_ts != null &&
    currentTs > job.wake_idle_last_user_ts + 0.001;
  if (turnsChanged || tsChanged) {
    const baselineUserTs =
      typeof job.wake_anchor?.last_user_ts === "number" &&
      Number.isFinite(job.wake_anchor.last_user_ts) &&
      job.wake_anchor.last_user_ts > 0
        ? job.wake_anchor.last_user_ts
        : null;
    const hasAdvancedUserTs =
      currentTs !== null &&
      Number.isFinite(currentTs) &&
      currentTs > 0 &&
      (baselineUserTs === null || currentTs > baselineUserTs + 0.001);
    const minIdleFloor = Math.max(
      since ?? 0,
      typeof job.wake_anchor?.captured_at === "number" && Number.isFinite(job.wake_anchor.captured_at)
        ? job.wake_anchor.captured_at
        : 0,
      hasAdvancedUserTs
        ? 0
        : Math.max(
            0,
            ...[job.wake_deferred_at, job.finished_at, job.created_at].map((v) =>
              Number.isFinite(v) && (v ?? 0) > 0 ? (v as number) : 0,
            ),
          ),
    );
    const anchorSince =
      typeof confirmedIdleSince === "number" &&
      Number.isFinite(confirmedIdleSince) &&
      confirmedIdleSince > 0 &&
      confirmedIdleSince <= nowSec &&
      confirmedIdleSince + 1 >= minIdleFloor
        ? confirmedIdleSince
        : nowSec;
    if (nowSec - anchorSince >= idleDebounceSec) return null;
    if (!markWakeIdleDebounce(jobDir, anchorSince, currentAnchor)) {
      return "idle debounce stamp failed; retrying next tick";
    }
    return `quiet-idle debounce started (${Math.round(idleDebounceSec)}s)`;
  }
  const elapsed = nowSec - (since as number);
  return elapsed < idleDebounceSec
    ? `quiet-idle debounce (${Math.ceil(idleDebounceSec - elapsed)}s left)`
    : null;
}

const WAKE_SENT_KEY = "wake_sent";

function readWakeStamps(stateDir: string): Dict {
  try {
    const raw = getKv(stateDir, WAKE_SENT_KEY);
    return isDict(raw) ? raw : {};
  } catch {
    return {};
  }
}

/** Last wake-up time per conversation, so bursts of completions cost one wake. */
export function lastWakeAt(stateDir: string, conversationId: string): number | null {
  const value = readWakeStamps(stateDir)[conversationId];
  return typeof value === "number" ? value : null;
}

export function stampWake(stateDir: string, conversationId: string, nowSec: number): void {
  try {
    mutateKv(stateDir, WAKE_SENT_KEY, (current) => {
      const pruned: Dict = {};
      if (isDict(current)) {
        for (const [key, value] of Object.entries(current)) {
          if (typeof value === "number" && nowSec - value < 24 * 3600) pruned[key] = value;
        }
      }
      pruned[conversationId] = nowSec;
      return { value: pruned, changed: true, result: undefined };
    });
  } catch {
    // Coalescing is an optimisation; failing to record it only costs tokens.
  }
}

export function stopVerdict(
  conversationId: string,
  stateDir: string,
): { fullyIdle: boolean; at: number } | null {
  const raw = readConversationState(conversationId, stateDir);
  return typeof raw.at === "number"
    ? { fullyIdle: raw.fully_idle === true, at: raw.at }
    : null;
}

export function transcriptActivityMs(transcriptPath: string | null | undefined): number {
  if (!transcriptPath) return 0;
  try {
    return fs.statSync(transcriptPath).mtimeMs;
  } catch {
    return 0;
  }
}

/** True when a fresh running brain hook supersedes an older idle proof. */
function isRunningHookNewerThan(
  hook: BrainHookState | null,
  nowSec: number,
  idleAtSec: number,
  maxAgeSec: number,
  requireNonNegativeAge = false,
): boolean {
  if (!hook || hook.status !== "running") return false;
  const age = nowSec - hook.updated_at;
  if (requireNonNegativeAge && age < 0) return false;
  return age <= maxAgeSec && hook.updated_at > idleAtSec + 1;
}

/** True when the conversation's transcript has been quiet long enough to inject. */
export function transcriptIdle(
  transcriptPath: string | null | undefined,
  nowSec: number,
  graceSec = DEFAULT_IDLE_GRACE_SEC,
): boolean {
  if (graceSec <= 0 || !transcriptPath) return true;
  try {
    return nowSec - fs.statSync(transcriptPath).mtimeMs / 1000 >= graceSec;
  } catch (error) {
    // Missing transcript = nothing to protect; other stat errors fail closed.
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Idle verdict combining Stop-hook, brain-hook, and transcript quiet-time fallback. */
export function conversationIdle(
  conversationId: string,
  transcriptPath: string | null | undefined,
  nowSec: number,
  options: { stateDir: string; graceSec?: number; stopMaxAgeSec?: number; stopBusyMaxAgeSec?: number },
): boolean {
  const graceSec = options.graceSec ?? DEFAULT_IDLE_GRACE_SEC;
  if (graceSec <= 0) return true;
  const stopMaxAge = options.stopMaxAgeSec ?? DEFAULT_STOP_MAX_AGE_SEC;
  const busyMaxAge = options.stopBusyMaxAgeSec ?? DEFAULT_STOP_BUSY_MAX_AGE_SEC;
  const stop = stopVerdict(conversationId, options.stateDir);
  const hook = readBrainHookState(options.stateDir, conversationId);
  if (stop !== null) {
    const age = nowSec - stop.at;
    if (age >= 0 && age <= (stop.fullyIdle ? stopMaxAge : busyMaxAge)) {
      if (stop.fullyIdle && isRunningHookNewerThan(hook, nowSec, stop.at, busyMaxAge, true)) {
        return false;
      }
      return stop.fullyIdle;
    }
  }
  if (hook !== null) {
    const age = nowSec - hook.updated_at;
    if (age >= 0 && age <= (hook.status === "idle" ? stopMaxAge : busyMaxAge)) {
      if (hook.status === "running") return false;
      // Preserve transcript quiet-time fallback when no explicit Stop hook exists.
      return transcriptIdle(transcriptPath, nowSec, graceSec);
    }
  }
  return transcriptIdle(transcriptPath, nowSec, graceSec);
}

/**
 * Epoch seconds since which the brain is confirmed idle after `latestUserTs`,
 * or `null` when no reliable post-interjection idle proof exists (fails closed).
 */
export function confirmedIdleSinceSec(
  conversationId: string,
  transcriptPath: string | null | undefined,
  nowSec: number,
  stateDir: string,
  latestUserTs: number | null = null,
): number | null {
  if (typeof latestUserTs !== "number" || !Number.isFinite(latestUserTs) || latestUserTs <= 0) {
    return null;
  }
  const mtimeMs = transcriptActivityMs(transcriptPath);
  const mtimeSec = mtimeMs / 1000;
  if (!Number.isFinite(mtimeSec) || mtimeSec <= 0 || mtimeSec > nowSec + 5) return null;

  const stop = stopVerdict(conversationId, stateDir);
  const hook = readBrainHookState(stateDir, conversationId);
  let idleAt: number | null = null;
  if (stop !== null && stop.fullyIdle && stop.at <= nowSec && nowSec - stop.at <= DEFAULT_STOP_MAX_AGE_SEC) {
    idleAt = stop.at;
  } else if (
    stop === null &&
    hook !== null &&
    hook.status === "idle" &&
    hook.updated_at <= nowSec &&
    nowSec - hook.updated_at <= DEFAULT_STOP_MAX_AGE_SEC
  ) {
    const tail = readTranscriptTail(transcriptPath as string, nowSec);
    if (!tail || tail.pending) return null;
    idleAt = hook.updated_at;
  }
  if (idleAt === null || idleAt + 1 < latestUserTs || mtimeSec > idleAt + 1) return null;
  if (isRunningHookNewerThan(hook, nowSec, idleAt, BRAIN_HOOK_FRESH_SEC)) return null;
  return idleAt;
}

export interface QuietVerdict {
  idle: boolean;
  /** Epoch ms of the post-interjection idle proof that anchors the grace. */
  idleAtMs: number;
  reason: string;
}

/**
 * Decide whether the conversation is quiet *after* the user's interjection.
 * Requires a post-interjection Stop or RPC-idle + settled transcript; fails closed otherwise.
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
    adapter?: HostAdapter;
  },
): Promise<QuietVerdict> {
  const latestUserTurnMs = Number.isFinite(options.latestUserTurnMs)
    ? Math.max(0, options.latestUserTurnMs)
    : 0;
  const hook = readBrainHookState(stateDir, conversationId);
  const hookFresh = hook !== null && nowSec - hook.updated_at <= BRAIN_HOOK_FRESH_SEC;
  const stop = stopVerdict(conversationId, stateDir);
  const tail = transcriptPath
    ? readTranscriptTail(transcriptPath, nowSec, undefined, options.adapter)
    : null;

  let rpcResult: boolean | null = options.brainRpcResult ?? null;
  if (options.brainRpcResult === undefined) {
    try {
      rpcResult = await queryConversationRunState(conversationId, {
        env: options.env ?? process.env,
        antigravityDir: options.appDataDir,
        stateDir,
        adapter: options.adapter,
      });
    } catch {
      rpcResult = null;
    }
  }
  if (rpcResult === true) return { idle: false, idleAtMs: 0, reason: "ls_rpc_running" };

  const stopMs = stop ? stop.at * 1000 : 0;
  if (
    stop !== null &&
    nowSec - stop.at <= DEFAULT_STOP_MAX_AGE_SEC &&
    nowSec >= stop.at - 5 &&
    stopMs + 1000 >= latestUserTurnMs
  ) {
    if (!stop.fullyIdle) return { idle: false, idleAtMs: 0, reason: "stop_busy" };
    if (isRunningHookNewerThan(hook, nowSec, stop.at, BRAIN_HOOK_FRESH_SEC)) {
      return { idle: false, idleAtMs: 0, reason: "brain_hook_running" };
    }
    if (tail?.pending && tail.mtime * 1000 > stopMs + 1000) {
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
  if (rpcResult === false && tail !== null && !tail.pending && tail.mtime * 1000 >= latestUserTurnMs) {
    return {
      idle: true,
      idleAtMs: Math.max(nowSec * 1000, latestUserTurnMs),
      reason: "rpc_idle_transcript_settled",
    };
  }
  return {
    idle: false,
    idleAtMs: 0,
    reason: stop ? "no_post_interjection_idle_proof" : "no_reliable_idle_proof",
  };
}
