// Zero-token completion notifier for Brawn executor jobs.
//
// The orchestrating conversation should not poll: it dispatches, says what it
// is waiting on, and ends its turn. This daemon watches `jobs/*/meta.json`
// (pure filesystem reads, no model calls) and, the moment a job reaches a
// terminal state, injects one short message into the originating Antigravity
// conversation through `agentapi send-message`. The conversation then resumes
// once, with everything it needs to review or dispatch the next phase.
//
// Design rules that keep this cheap:
//   * one notification per job, ever (`notified_at` stamped into meta.json)
//   * batch coalescing, so five parallel jobs cost one wake-up, not five
//   * a compact payload — the model re-reads the whole conversation on wake-up,
//     so every extra character of this message is paid for at full context size
//   * idle-gated: never interrupt a conversation that is mid-turn or the user
//     is actively typing into; retry on the next tick instead

import * as os from "node:os";
import * as path from "node:path";

import {
  captureOriginLs,
  readHub,
  resolveTargetHubsForConversation,
  normalizeHub,
  type HubTargetResolution,
  type LsHubInfo,
  type LsHubInput,
  type OriginLs,
} from "./ls_hub";
import {
  conversationHeadAdvanced,
  conversationTranscriptPath,
  findWakeMarker,
  readConversationStepHead,
  type ConversationStepHead,
} from "./conversation_store";
import {
  addPendingCompletion,
  confirmPendingCompletions,
  conversationTopicSwitched,
  latestConversationFinishedMs,
  listPendingCompletions,
  patchPendingCompletions,
  readConversationJobs,
  readPendingCompletions,
  type PendingCompletion,
} from "./pending_completions";
import {
  readWakeAnchor,
  wakeAnchorAdvanced,
} from "./wake_anchor";
import {
  beginWakeInflight,
  cancelWakeInflight,
  claimWakeInflight,
} from "../shared/panel_session";
import { readUnifiedSettings, type InterjectedWakeMode } from "../shared/settings";
import { readSessionOrchestrationState } from "../shared/session_orchestration";
import { SILENT_TERMINAL_STATUSES } from "../jobs/status";
import {
  BRAIN_HOOK_FRESH_SEC,
  queryConversationRunState,
  readBrainHookState,
  readTranscriptTail,
} from "../cockpit/brain_state";
import {
  alreadyAcknowledged,
  buildNotification,
  isAbnormalTerminalJob,
  listJobDirs,
  logTail,
  pendingNotifications,
  readJobSnapshot,
  readSummary,
  resolveStateDir,
  RUNNING_STATUSES,
  TERMINAL_STATUSES,
  type JobSnapshot,
} from "./snapshot";
import {
  resolveAgentapiInvocation,
  scrubWakeDetail,
  sendWake,
  type ResolveAgentapiOptions,
  type SendResult,
} from "./agentapi";
import {
  reconcileOrphanedJob,
  superviseRunningJob,
  terminateJobProcess,
  type TerminationHooks,
} from "./reconcile";
import {
  conversationIdle,
  createWakeToken,
  DEFAULT_BATCH_SETTLE_MAX_SEC,
  DEFAULT_IDLE_GRACE_SEC,
  DEFAULT_STOP_MAX_AGE_SEC,
  DEFAULT_WAKE_COALESCE_SEC,
  DEFAULT_WAKE_IDLE_DEBOUNCE_SEC,
  lastWakeAt,
  markNotified,
  markWakeDeferred,
  markWakeIdleDebounce,
  MAX_WAKE_ATTEMPTS,
  recordWakeDelivery,
  stampWake,
  stopVerdict,
  transcriptActivityMs,
  transcriptIdle,
  WAKE_RETRY_BASE_SEC,
  WAKE_RETRY_MAX_SEC,
  WAKE_VERIFY_POLL_MS,
  WAKE_VERIFY_TIMEOUT_MS,
  wakeRetryDelaySec,
  type WakeDeliveryAudit,
} from "./delivery_state";

export {
  readHub,
  conversationTranscriptPath,
  TERMINAL_STATUSES,
  RUNNING_STATUSES,
  resolveStateDir,
  logTail,
  readJobSnapshot,
  isAbnormalTerminalJob,
  pendingNotifications,
  buildNotification,
  readSummary,
  resolveAgentapiInvocation,
  scrubWakeDetail,
  sendWake,
  reconcileOrphanedJob,
  terminateJobProcess,
  superviseRunningJob,
  WAKE_VERIFY_TIMEOUT_MS,
  WAKE_VERIFY_POLL_MS,
  WAKE_RETRY_BASE_SEC,
  WAKE_RETRY_MAX_SEC,
  MAX_WAKE_ATTEMPTS,
  DEFAULT_WAKE_IDLE_DEBOUNCE_SEC,
  DEFAULT_BATCH_SETTLE_MAX_SEC,
  lastWakeAt,
  transcriptIdle,
  conversationIdle,
  createWakeToken,
  recordWakeDelivery,
  wakeRetryDelaySec,
  markNotified,
  markWakeDeferred,
  markWakeIdleDebounce,
};
export type {
  JobSnapshot,
  ResolveAgentapiOptions,
  SendResult,
  TerminationHooks,
  WakeDeliveryAudit,
};

export type WakeTargetResolver = (
  conversationId: string,
  context: { originLs: OriginLs[]; jobs: JobSnapshot[] },
) =>
  | HubTargetResolution
  | LsHubInput
  | null
  | Promise<HubTargetResolution | LsHubInput | null>;

export interface NotifierOptions {
  stateDir?: string;
  appDataDir?: string;
  daemonDir?: string;
  presenceDir?: string;
  idleGraceSec?: number;
  /** Quiet-idle window after mid-flight user chat (default 5s). */
  idleDebounceSec?: number;
  /** Millisecond alias for embedding hosts and tests. */
  idleDebounceMs?: number;
  /** Max age of a non-terminal batch sibling before it stops blocking (default 120s). */
  batchSettleMaxSec?: number;
  /** Minimum gap between wake-ups for one conversation; bursts coalesce. */
  wakeCoalesceSec?: number;
  maxMessageChars?: number;
  /** Send the wake-up; injectable for tests. Receives the owner hub. */
  deliver?: (
    conversationId: string,
    message: string,
    hub?: LsHubInfo | null,
    wakeToken?: string,
  ) => Promise<SendResult>;
  /** Override hub discovery/ownership resolution (unit tests). */
  resolveTarget?: WakeTargetResolver;
  /** Disable post-delivery verification (explicit opt-out only). */
  verifyDelivery?: boolean;
  verifyTimeoutMs?: number;
  verifyPollMs?: number;
  readStepHead?: (
    conversationId: string,
    options: { agyDataDir: string },
  ) => ConversationStepHead;
  isPidAlive?: (pid: number) => boolean;
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  now?: () => number;
  /** Read-only settings override used only by tests. */
  interjectedWakeMode?: InterjectedWakeMode;
  interjectedWakeGraceSec?: number;
  /** Test/async override for the LS RPC run-state probe. */
  brainRpcResult?: boolean | null;
  pluginRoot?: string;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

export interface WakeVerificationResult {
  verified: boolean;
  reason: string;
  waited_ms: number;
}

export interface NotifierTickResult {
  sent: Array<{
    conversation_id: string;
    job_ids: string[];
    message: string;
    target_hub?: { pid: number | null; http_port: number; ls_version: string | null } | null;
    verification?: string;
  }>;
  skipped: Array<{ job_id: string; reason: string }>;
  /** Plan A auto-return pass summary (present on every tick). */
  auto_return?: AutoReturnTickResult;
}

function normalizeTargetResolution(
  value: HubTargetResolution | LsHubInput | null,
): HubTargetResolution {
  if (!value) {
    return {
      hub: null,
      hubs: [],
      target: null,
      reason: "no_live_hub",
      ownerPid: null,
      lockedByLiveHub: false,
      liveHubCount: 0,
      detail: null,
    };
  }
  if (typeof (value as LsHubInput).httpPort === "number") {
    const hub = normalizeHub(value as LsHubInput);
    return {
      hub,
      hubs: [hub],
      target: hub,
      reason: "single_live",
      ownerPid: hub.pid,
      lockedByLiveHub: false,
      liveHubCount: 1,
      detail: null,
    };
  }
  const resolution = value as HubTargetResolution;
  const rawHub = resolution.hub ?? resolution.target ?? resolution.hubs?.[0] ?? null;
  const hub = rawHub ? normalizeHub(rawHub) : null;
  return {
    ...resolution,
    hub,
    hubs: hub ? [hub] : [],
    target: hub,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** Poll the conversation for a step-head advance or the correlation marker. */
export async function verifyWakeDelivery(options: {
  conversationId: string;
  wakeToken: string;
  baseline: ConversationStepHead;
  agyDataDir: string;
  timeoutMs?: number;
  pollMs?: number;
  verifyDelivery?: boolean;
  readStepHead?: NotifierOptions["readStepHead"];
  readMarker?: (token: string) => boolean;
}): Promise<WakeVerificationResult> {
  const started = Date.now();
  if (options.verifyDelivery === false) {
    return { verified: true, reason: "verification_disabled", waited_ms: 0 };
  }
  const readHead = (): ConversationStepHead =>
    options.readStepHead?.(options.conversationId, {
      agyDataDir: options.agyDataDir,
    }) ??
    readConversationStepHead(options.conversationId, {
      agyDataDir: options.agyDataDir,
    });
  const markerSeen = (): boolean =>
    options.readMarker?.(options.wakeToken) ??
    findWakeMarker(options.conversationId, options.wakeToken, {
      agyDataDir: options.agyDataDir,
    });

  const dbState =
    options.baseline.db.state ??
    (options.baseline.db.available ? "available" : "absent");
  // A missing DB is NOT proof of delivery. The explicit `verifyDelivery:false`
  // opt-out above is the only way to skip verification; otherwise a real
  // `[wake:...]` marker or a transcript/step advance is required.

  const timeoutMs = Math.max(0, options.timeoutMs ?? WAKE_VERIFY_TIMEOUT_MS);
  const pollMs = Math.max(1, options.pollMs ?? WAKE_VERIFY_POLL_MS);
  const deadline = started + timeoutMs;
  let lastHead = options.baseline;

  for (;;) {
    const head = readHead();
    lastHead = head;
    if (dbState === "available" && conversationHeadAdvanced(options.baseline, head)) {
      return { verified: true, reason: "step_head_advanced", waited_ms: Date.now() - started };
    }
    if (
      dbState !== "available" &&
      head.transcript.available &&
      conversationHeadAdvanced(options.baseline, head)
    ) {
      return {
        verified: true,
        reason:
          dbState === "unreadable"
            ? "transcript_advanced_after_unreadable_db"
            : "transcript_advanced_after_absent_db",
        waited_ms: Date.now() - started,
      };
    }
    if (markerSeen()) {
      return { verified: true, reason: "marker_observed", waited_ms: Date.now() - started };
    }
    if (Date.now() >= deadline) {
      return {
        verified: false,
        reason:
          dbState === "unreadable"
            ? "db_unreadable_no_advance_or_marker"
            : dbState === "absent"
              ? "db_absent_no_marker_or_transcript_advance"
              : `no_step_advance_or_marker (db steps=${lastHead.db.stepCount})`,
        waited_ms: Date.now() - started,
      };
    }
    await sleepMs(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

/** One scan: notify every finished-but-unannounced job, batched per conversation. */
export async function runNotifierTick(options: NotifierOptions = {}): Promise<NotifierTickResult> {
  const stateDir = options.stateDir ?? resolveStateDir();
  const appDataDir = options.appDataDir ?? path.join(os.homedir(), ".gemini", "antigravity");
  const daemonDir = options.daemonDir ?? path.join(appDataDir, "daemon");
  const presenceDir = options.presenceDir ?? path.join(appDataDir, "presence");
  const idleGraceSec = options.idleGraceSec ?? DEFAULT_IDLE_GRACE_SEC;
  const coalesceSec = options.wakeCoalesceSec ?? DEFAULT_WAKE_COALESCE_SEC;
  const nowSec = options.now ? options.now() : Date.now() / 1000;
  const envDebounceMs = Number(
    (options.env ?? process.env).BRAWN_WAKE_IDLE_DEBOUNCE_MS,
  );
  const explicitDebounceMs =
    typeof options.idleDebounceMs === "number" &&
    Number.isFinite(options.idleDebounceMs) &&
    options.idleDebounceMs >= 0
      ? options.idleDebounceMs
      : null;
  const idleDebounceSec =
    explicitDebounceMs !== null
      ? explicitDebounceMs / 1000
      : options.idleDebounceSec ??
        (Number.isFinite(envDebounceMs) && envDebounceMs >= 0
          ? envDebounceMs / 1000
          : DEFAULT_WAKE_IDLE_DEBOUNCE_SEC);
  const envBatchSettleSec = Number(
    (options.env ?? process.env).BRAWN_BATCH_SETTLE_MAX_SEC,
  );
  const batchSettleMaxSec =
    options.batchSettleMaxSec ??
    (Number.isFinite(envBatchSettleSec) && envBatchSettleSec >= 0
      ? envBatchSettleSec
      : DEFAULT_BATCH_SETTLE_MAX_SEC);
  const result: NotifierTickResult = { sent: [], skipped: [] };
  const readHead = (conversationId: string): ConversationStepHead =>
    options.readStepHead?.(conversationId, { agyDataDir: appDataDir }) ??
    readConversationStepHead(conversationId, { agyDataDir: appDataDir });
  const deliver =
    options.deliver ??
    ((conversationId: string, message: string, hub?: LsHubInfo | null) =>
      sendWake(conversationId, message, { hub }));

  const pendingAudit = (
    dir: string,
    resolution: HubTargetResolution,
    error: string,
    now: number,
    extra: Partial<WakeDeliveryAudit> = {},
  ): WakeDeliveryAudit | null => {
    const current = readJobSnapshot(dir);
    const previousAttempts = current?.wake_delivery?.attempts ?? 0;
    const attempts = previousAttempts + 1;
    const cleanError = scrubWakeDetail(error, [resolution.hub?.csrfToken]);
    const exhausted = attempts >= MAX_WAKE_ATTEMPTS;
    return recordWakeDelivery(dir, {
      at: now,
      target_hub_pid: resolution.hub?.pid ?? null,
      target_http_port: resolution.hub?.httpPort ?? null,
      target_ls_version: resolution.hub?.lsVersion ?? null,
      resolution_reason: resolution.reason,
      verified: false,
      verification: cleanError,
      attempts,
      last_error: cleanError,
      next_retry_at: exhausted ? null : now + wakeRetryDelaySec(attempts),
      exhausted,
      ...extra,
    });
  };

  interface PendingWakeEntry {
    dir: string;
    job: JobSnapshot;
    /** The conversation moved on while this job ran. */
    continuity: boolean;
  }
  const snapshots: Array<{ dir: string; job: JobSnapshot }> = [];
  for (const jobDir of listJobDirs(stateDir)) {
    reconcileOrphanedJob(jobDir, nowSec);
    superviseRunningJob(jobDir, nowSec);
    const job = readJobSnapshot(jobDir);
    if (job) snapshots.push({ dir: jobDir, job });
  }
  const batchSiblings = new Map<string, JobSnapshot[]>();
  for (const { job } of snapshots) {
    if (!job.origin_conversation_id || !job.batch_id) continue;
    const key = `${job.origin_conversation_id}\u0000${job.batch_id}`;
    const list = batchSiblings.get(key) ?? [];
    list.push(job);
    batchSiblings.set(key, list);
  }

  const byConversation = new Map<string, PendingWakeEntry[]>();
  for (const { dir: jobDir, job } of snapshots) {
    if (!TERMINAL_STATUSES.has(job.status)) continue;
    if (job.notified_at !== null) continue;
    if (!job.origin_conversation_id) {
      result.skipped.push({ job_id: job.job_id, reason: "no origin conversation" });
      continue;
    }
    // Intentional cancellations are silent: no wake, no bell, no red light.
    if (SILENT_TERMINAL_STATUSES.has(job.status)) {
      result.skipped.push({ job_id: job.job_id, reason: "canceled task is silent" });
      continue;
    }
    const transcript = conversationTranscriptPath(job.origin_conversation_id, appDataDir);
    if (alreadyAcknowledged(transcript, job.job_id)) {
      markNotified(jobDir, nowSec);
      result.skipped.push({ job_id: job.job_id, reason: "already seen in transcript" });
      continue;
    }
    // Soft drain: while orchestration is explicitly paused for this session,
    // never inject a wake-up. Park the completion in the pending inbox so the
    // cockpit can surface it and a later re-enable resumes auto-return.
    // `.explicit === false` (not `!active`) keeps sessions that merely inherit
    // the global mode on their existing delivery path.
    if (
      readSessionOrchestrationState(
        job.origin_conversation_id,
        stateDir,
        options.env,
      ).explicit === false
    ) {
      const summary = readSummary(jobDir);
      const message = buildNotification(
        [{ ...job, summary }],
        { maxChars: options.maxMessageChars },
      );
      addPendingCompletion(stateDir, {
        id: job.job_id,
        job_id: job.job_id,
        conversation_id: job.origin_conversation_id,
        batch_id: job.batch_id,
        task_title: job.task_title,
        status: job.status,
        summary,
        message,
        created_at:
          Number.isFinite(job.created_at) && (job.created_at ?? 0) > 0
            ? (job.created_at as number)
            : nowSec,
        wake_deferred_at: nowSec,
        wake_deferred_reason: "orchestration_paused",
        confirmed_at: null,
        confirmed_by: null,
        hold_manual: true,
        hold_reason: "orchestration_paused",
        auto_return_at: null,
      });
      markWakeDeferred(jobDir, nowSec, "orchestration_paused");
      markNotified(jobDir, nowSec);
      result.skipped.push({
        job_id: job.job_id,
        reason: "orchestration paused; queued pending",
      });
      continue;
    }
    const batchKey =
      job.batch_id && job.origin_conversation_id
        ? `${job.origin_conversation_id}\u0000${job.batch_id}`
        : "";
    const siblings = batchKey ? batchSiblings.get(batchKey) ?? [] : [];
    const batchHasError = siblings.some(
      (sibling) => sibling.job_id !== job.job_id && isAbnormalTerminalJob(sibling),
    );
    // Normal completions wait for the whole batch to settle so siblings land in
    // one consolidated wake. An error in the batch breaks that barrier: the
    // Brain should see the failure promptly even while siblings still run.
    // A sibling that has been non-terminal longer than the bounded settle
    // window is stale and stops blocking so a stuck queue cannot wedge wakes.
    const blockingSibling = siblings.some((sibling) => {
      if (sibling.job_id === job.job_id) return false;
      if (!RUNNING_STATUSES.has(sibling.status)) return false;
      const created = Number(sibling.created_at) || 0;
      if (created <= 0) return false;
      return nowSec - created < batchSettleMaxSec;
    });
    if (job.status === "completed" && !batchHasError && blockingSibling) {
      result.skipped.push({
        job_id: job.job_id,
        reason: "waiting for batch siblings to settle",
      });
      continue;
    }

    const currentAnchor = readWakeAnchor(job.origin_conversation_id, {
      appDataDir,
      nowSec,
    });
    const baselineReliable =
      job.wake_anchor !== null &&
      job.wake_anchor !== undefined &&
      job.wake_anchor.reliable !== false;
    if (
      baselineReliable &&
      (currentAnchor === null || currentAnchor.reliable === false)
    ) {
      result.skipped.push({
        job_id: job.job_id,
        reason: "wake anchor unavailable; re-checking next tick",
      });
      continue;
    }
    if (
      !conversationIdle(job.origin_conversation_id, transcript, nowSec, {
        stateDir,
        graceSec: idleGraceSec,
      })
    ) {
      result.skipped.push({ job_id: job.job_id, reason: "conversation busy" });
      continue;
    }

    // The user chatted while this job ran. Do not swallow the wake: once the
    // brain is IDLE, wait a short quiet window with no further user turns and
    // then deliver normally with a continuity note.
    const advanced = wakeAnchorAdvanced(job.wake_anchor ?? null, currentAnchor);
    if (advanced && idleDebounceSec > 0) {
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
          result.skipped.push({
            job_id: job.job_id,
            reason: "idle debounce stamp failed; retrying next tick",
          });
          continue;
        }
        result.skipped.push({
          job_id: job.job_id,
          reason: `quiet-idle debounce started (${Math.round(idleDebounceSec)}s)`,
        });
        continue;
      }
      const elapsed = nowSec - (since as number);
      if (elapsed < idleDebounceSec) {
        result.skipped.push({
          job_id: job.job_id,
          reason: `quiet-idle debounce (${Math.ceil(idleDebounceSec - elapsed)}s left)`,
        });
        continue;
      }
    }

    const bucket = byConversation.get(job.origin_conversation_id) ?? [];
    bucket.push({ dir: jobDir, job, continuity: advanced });
    byConversation.set(job.origin_conversation_id, bucket);
  }

  const processGroup = async (
    group: [string, PendingWakeEntry[]],
  ): Promise<{
    sent: NotifierTickResult["sent"];
    skipped: NotifierTickResult["skipped"];
  }> => {
    const [conversationId, initialEntries] = group;
    const sent: NotifierTickResult["sent"] = [];
    const skipped: NotifierTickResult["skipped"] = [];
    let entries = initialEntries;

    // A previous send may have landed after its verification window closed.
    // Re-check its nonce before injecting a duplicate.
    const recovered: string[] = [];
    const stillPending: typeof entries = [];
    for (const entry of entries) {
      const nonce = entry.job.wake_delivery?.last_wake_nonce;
      if (
        nonce &&
        entry.job.wake_delivery?.verified === false &&
        findWakeMarker(conversationId, nonce, { agyDataDir: appDataDir })
      ) {
        markNotified(entry.dir, nowSec);
        const attempts = (entry.job.wake_delivery?.attempts ?? 0) + 1;
        recordWakeDelivery(entry.dir, {
          at: nowSec,
          target_hub_pid: entry.job.wake_delivery?.target_hub_pid ?? null,
          target_http_port: entry.job.wake_delivery?.target_http_port ?? null,
          target_ls_version: entry.job.wake_delivery?.target_ls_version ?? null,
          resolution_reason: entry.job.wake_delivery?.resolution_reason ?? null,
          verified: true,
          verification: "late_marker_confirmed",
          attempts,
          last_error: null,
          next_retry_at: null,
          wake_token: nonce,
          last_wake_nonce: nonce,
        });
        recovered.push(entry.job.job_id);
      } else {
        stillPending.push(entry);
      }
    }
    if (recovered.length > 0) {
      stampWake(stateDir, conversationId, nowSec);
      sent.push({
        conversation_id: conversationId,
        job_ids: recovered,
        message: "",
        verification: "late_marker_confirmed",
      });
    }
    entries = stillPending;
    if (entries.length === 0) {
      return { sent, skipped };
    }

    const previousWake = lastWakeAt(stateDir, conversationId);
    if (previousWake !== null && nowSec - previousWake < coalesceSec) {
      skipped.push({
        job_id: entries.map((item) => item.job.job_id).join(","),
        reason: "recent wake-up; coalescing",
      });
      return { sent, skipped };
    }

    // Permanently failing deliveries settle instead of looping forever.
    const exhaustedEntries = entries.filter(
      (entry) => (entry.job.wake_delivery?.attempts ?? 0) >= MAX_WAKE_ATTEMPTS,
    );
    for (const entry of exhaustedEntries) {
      if (entry.job.wake_delivery?.exhausted !== true) {
        recordWakeDelivery(entry.dir, {
          at: nowSec,
          target_hub_pid: entry.job.wake_delivery?.target_hub_pid ?? null,
          target_http_port: entry.job.wake_delivery?.target_http_port ?? null,
          target_ls_version: entry.job.wake_delivery?.target_ls_version ?? null,
          resolution_reason: entry.job.wake_delivery?.resolution_reason ?? null,
          verified: false,
          verification: entry.job.wake_delivery?.verification ?? "max_wake_attempts",
          attempts: entry.job.wake_delivery?.attempts ?? MAX_WAKE_ATTEMPTS,
          last_error: entry.job.wake_delivery?.last_error ?? "max_wake_attempts",
          next_retry_at: null,
          exhausted: true,
        });
      }
    }
    const exhaustedIds = new Set(exhaustedEntries.map((entry) => entry.job.job_id));
    entries = entries.filter((entry) => !exhaustedIds.has(entry.job.job_id));
    if (exhaustedEntries.length > 0) {
      skipped.push({
        job_id: [...exhaustedIds].join(","),
        reason: `max wake attempts reached (${MAX_WAKE_ATTEMPTS})`,
      });
    }
    if (entries.length === 0) {
      return { sent, skipped };
    }

    // A previous unverified delivery holds the whole conversation back until
    // the bounded backoff expires. One wake per conversation means one shared
    // retry clock.
    const retryAt = Math.max(
      ...entries.map((item) => item.job.wake_delivery?.next_retry_at ?? 0),
    );
    if (retryAt > nowSec) {
      skipped.push({
        job_id: entries.map((item) => item.job.job_id).join(","),
        reason: `delivery retry backoff (${Math.ceil(retryAt - nowSec)}s)`,
      });
      return { sent, skipped };
    }

    const origins = entries
      .map((item) => item.job.origin_ls)
      .filter((origin): origin is OriginLs => origin !== null);
    let resolution: HubTargetResolution;
    try {
      resolution = options.resolveTarget
        ? normalizeTargetResolution(
            await options.resolveTarget(conversationId, {
              originLs: origins,
              jobs: entries.map((item) => item.job),
            }),
          )
        : await resolveTargetHubsForConversation(conversationId, {
            daemonDir,
            presenceDir,
            originLs: origins,
            isPidAlive: options.isPidAlive,
            lockOwnerResolver: options.lockOwnerResolver,
            now: () => nowSec,
          });
    } catch (error) {
      resolution = normalizeTargetResolution(null);
      resolution.detail = error instanceof Error ? error.message : String(error);
    }
    if (!resolution.hub) {
      // No proven owner: queue as pending. Never guess another window's hub —
      // writing through a second LS overwrites the conversation cursor.
      for (const item of entries) {
        pendingAudit(
          item.dir,
          resolution,
          resolution.lockedByLiveHub
            ? "owner_hub_missing"
            : resolution.reason === "ambiguous"
              ? "ambiguous_hub_ownership"
              : resolution.reason === "owner_unknown"
                ? "presence_lock_indeterminate"
                : "no_owner_hub",
          nowSec,
        );
      }
      skipped.push({
        job_id: entries.map((item) => item.job.job_id).join(","),
        reason: `queued pending: ${resolution.reason}${
          resolution.lockedByLiveHub ? " (live presence owner, no route)" : ""
        }`,
      });
      return { sent, skipped };
    }

    const claimed: PendingWakeEntry[] = [];
    for (const entry of entries) {
      const summary = readSummary(entry.dir);
      claimed.push({ ...entry, job: { ...entry.job, summary } });
    }
    if (claimed.length === 0) {
      skipped.push({
        job_id: entries.map((item) => item.job.job_id).join(","),
        reason: "no notifiable jobs",
      });
      return { sent, skipped };
    }

    const wakeToken = createWakeToken();
    const message = buildNotification(
      claimed.map((item) => item.job),
      {
        maxChars: options.maxMessageChars,
        wakeToken,
        continuity: claimed.some((item) => item.continuity),
      },
    );
    // Capture the DB step head BEFORE delivery. `agentapi` exiting 0 only means
    // the prompt was accepted; the step head/marker proves it actually landed.
    const baseline = readHead(conversationId);
    // Mark the wake as in-flight BEFORE delivery: its PreInvocation hook must
    // not be mistaken for a human prompt that could hijack a manual `+` panel.
    const inflightToken = beginWakeInflight(stateDir, conversationId, nowSec);
    let delivered: SendResult;
    try {
      delivered = await deliver(conversationId, message, resolution.hub, wakeToken);
    } catch (error) {
      cancelWakeInflight(stateDir, conversationId, inflightToken);
      const detail = scrubWakeDetail(
        error instanceof Error ? error.message : String(error),
        [resolution.hub.csrfToken],
      );
      for (const item of claimed) {
        pendingAudit(item.dir, resolution, detail, nowSec, {
          wake_token: wakeToken,
          last_wake_nonce: wakeToken,
        });
      }
      skipped.push({
        job_id: claimed.map((item) => item.job.job_id).join(","),
        reason: `delivery failed: ${detail}`,
      });
      return { sent, skipped };
    }
    if (!delivered.ok) {
      // Nothing was injected: drop the marker so a later genuine prompt is
      // never consumed as a wake-up.
      cancelWakeInflight(stateDir, conversationId, inflightToken);
      const detail = scrubWakeDetail(delivered.detail, [resolution.hub.csrfToken]);
      for (const item of claimed) {
        pendingAudit(item.dir, resolution, detail, nowSec, {
          wake_token: wakeToken,
        });
      }
      skipped.push({
        job_id: claimed.map((item) => item.job.job_id).join(","),
        reason: `delivery failed: ${detail}`,
      });
      options.log?.(`[brawn] wake-up failed for ${conversationId}: ${detail}`);
      return { sent, skipped };
    }

    const verification = await verifyWakeDelivery({
      conversationId,
      wakeToken,
      baseline,
      agyDataDir: appDataDir,
      verifyDelivery: options.verifyDelivery,
      timeoutMs: options.verifyTimeoutMs,
      pollMs: options.verifyPollMs,
      readStepHead: options.readStepHead,
    });
    if (!verification.verified) {
      // Exit 0 without an observed step/marker: do not mark notified. Clear the
      // inflight token so a later genuine prompt cannot be mistaken for this
      // wake, and retry after a bounded backoff.
      cancelWakeInflight(stateDir, conversationId, inflightToken);
      for (const item of claimed) {
        pendingAudit(item.dir, resolution, verification.reason, nowSec, {
          wake_token: wakeToken,
          last_wake_nonce: wakeToken,
          verification: verification.reason,
        });
      }
      skipped.push({
        job_id: claimed.map((item) => item.job.job_id).join(","),
        reason: `delivery unverified: ${verification.reason}`,
      });
      options.log?.(
        `[brawn] wake-up unverified for ${conversationId}: ${verification.reason}`,
      );
      return { sent, skipped };
    }

    for (const item of claimed) {
      markNotified(item.dir, nowSec);
      const current = readJobSnapshot(item.dir);
      const attempts = (current?.wake_delivery?.attempts ?? 0) + 1;
      recordWakeDelivery(item.dir, {
        at: nowSec,
        target_hub_pid: resolution.hub.pid,
        target_http_port: resolution.hub.httpPort,
        target_ls_version: resolution.hub.lsVersion,
        resolution_reason: resolution.reason,
        verified: true,
        verification: verification.reason,
        attempts,
        last_error: null,
        next_retry_at: null,
        wake_token: wakeToken,
        last_wake_nonce: wakeToken,
      });
    }
    stampWake(stateDir, conversationId, nowSec);
    sent.push({
      conversation_id: conversationId,
      job_ids: claimed.map((item) => item.job.job_id),
      message,
      target_hub: {
        pid: resolution.hub.pid,
        http_port: resolution.hub.httpPort,
        ls_version: resolution.hub.lsVersion,
      },
      verification: verification.reason,
    });
    return { sent, skipped };
  };

  // Independent conversations (windows) progress concurrently so one 9s
  // verification cannot delay every other wake-up. Bounded to 4 at a time.
  const groups = [...byConversation.entries()];
  const CONCURRENCY = 4;
  for (let index = 0; index < groups.length; index += CONCURRENCY) {
    const chunk = groups.slice(index, index + CONCURRENCY);
    const settled = await Promise.allSettled(chunk.map((group) => processGroup(group)));
    for (let offset = 0; offset < settled.length; offset += 1) {
      const outcome = settled[offset];
      if (outcome.status === "fulfilled") {
        result.sent.push(...outcome.value.sent);
        result.skipped.push(...outcome.value.skipped);
      } else {
        const conversationId = chunk[offset]?.[0] ?? "unknown";
        const detail = scrubWakeDetail(
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
        );
        options.log?.(`[brawn] notifier group failed for ${conversationId}: ${detail}`);
        result.skipped.push({
          job_id: chunk[offset]?.[1].map((item) => item.job.job_id).join(",") ?? "",
          reason: `notifier group error: ${detail}`,
        });
      }
    }
  }

  // Plan A: drive unconfirmed completions toward a quiet-idle auto-return.
  // Runs after the scan so siblings completing in this tick land in the same
  // inbox wave, and concurrently across conversations so one merge/verification
  // can never block another window.
  try {
    result.auto_return = await runAutoReturnTick({
      ...options,
      stateDir,
      appDataDir,
      daemonDir,
      presenceDir,
    });
  } catch (error) {
    options.log?.(
      `[brawn] auto-return pass failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return result;
}

interface QuietVerdict {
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
async function conversationQuietNow(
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

export interface AutoReturnTickResult {
  reported: Array<{ conversation_id: string; ids: string[]; detail: string }>;
  skipped: Array<{ conversation_id: string; ids: string[]; reason: string }>;
}

/**
 * Plan A: return deferred completions once the main brain has been quiet.
 *
 * One pass per conversation, concurrent across independent conversations. It
 * deliberately reuses `reportPendingCompletions` so owner-aware LS routing,
 * merged summaries, `[wake:...]` verification and CSRF scrubbing stay in one
 * place. Pending entries are only confirmed after verified delivery.
 */
export async function runAutoReturnTick(
  options: NotifierOptions = {},
): Promise<AutoReturnTickResult> {
  const stateDir = options.stateDir ?? resolveStateDir();
  const appDataDir = options.appDataDir ?? path.join(os.homedir(), ".gemini", "antigravity");
  const nowSec = options.now ? options.now() : Date.now() / 1000;
  const nowMs = nowSec * 1000;
  const result: AutoReturnTickResult = { reported: [], skipped: [] };
  let settings;
  try {
    settings = readUnifiedSettings(stateDir, {
      env: options.env ?? process.env,
      pluginRoot: options.pluginRoot,
    });
  } catch {
    settings = readUnifiedSettings(stateDir, { env: {}, pluginRoot: options.pluginRoot });
  }
  const mode: InterjectedWakeMode =
    options.interjectedWakeMode ?? settings.interjected_wake_mode;
  const graceSec =
    options.interjectedWakeGraceSec ?? settings.interjected_wake_grace_sec;
  const graceMs = Math.max(0, Math.min(300, Math.trunc(graceSec))) * 1000;

  const groups = new Map<string, PendingCompletion[]>();
  for (const item of readPendingCompletions(stateDir)) {
    if (item.confirmed_at !== null) continue;
    const conversationId = item.conversation_id;
    if (!conversationId) continue;
    const list = groups.get(conversationId) ?? [];
    list.push(item);
    groups.set(conversationId, list);
  }
  if (groups.size === 0) return result;

  const processGroup = async (
    conversationId: string,
    initialItems: PendingCompletion[],
  ): Promise<void> => {
    let items = initialItems;
    const patchItem = (
      item: PendingCompletion,
      patch: Parameters<typeof patchPendingCompletions>[2],
    ): PendingCompletion => {
      const [updated] = patchPendingCompletions(
        stateDir,
        { conversationId, ids: [item.id] },
        patch,
      );
      return updated ?? { ...item, ...patch };
    };

    // Soft drain: an explicitly paused session must not auto-return anything.
    // Clear any live countdown and keep the item as a manual card so re-enable
    // can hand it back to the normal auto-return flow.
    if (
      readSessionOrchestrationState(conversationId, stateDir, options.env)
        .explicit === false
    ) {
      for (const item of items) {
        if (
          item.hold_manual === true &&
          item.auto_return_at == null &&
          item.auto_return_retry_after == null
        ) {
          continue;
        }
        const updated = patchItem(item, {
          hold_manual: true,
          hold_reason: item.hold_reason ?? "orchestration_paused",
          auto_return_at: null,
          auto_return_retry_after: null,
        });
        items = items.map((entry) => (entry.id === updated.id ? updated : entry));
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: items.map((item) => item.id),
        reason: "orchestration paused",
      });
      return;
    }

    if (mode === "manual") {
      const converted: string[] = [];
      for (const item of items) {
        if (item.hold_manual === true && item.auto_return_at == null) continue;
        const held = patchItem(item, {
          hold_manual: true,
          hold_reason:
            item.hold_reason === "topic_switched"
              ? "topic_switched"
              : item.hold_reason === "user_held"
                ? "user_held"
                : "manual_mode",
          auto_return_at: null,
          auto_return_retry_after: null,
        });
        items = items.map((entry) => (entry.id === held.id ? held : entry));
        converted.push(item.id);
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: converted.length > 0 ? converted : items.map((item) => item.id),
        reason: "interjected wake mode is manual",
      });
      return;
    }

    // A newer unrelated batch supersedes auto-return: keep it visible as a
    // manual topic-switch card instead of injecting it into the new topic.
    const jobs = readConversationJobs(stateDir, conversationId);
    const switchedIds: string[] = [];
    for (const item of items) {
      if (item.hold_manual === true) continue;
      if (!conversationTopicSwitched(jobs, item)) {
        continue;
      }
      const held = patchItem(item, {
        hold_manual: true,
        hold_reason: "topic_switched",
        auto_return_at: null,
        auto_return_retry_after: null,
      });
      items = items.map((entry) => (entry.id === held.id ? held : entry));
      switchedIds.push(item.id);
    }
    if (switchedIds.length > 0) {
      result.skipped.push({
        conversation_id: conversationId,
        ids: switchedIds,
        reason: "topic switched; held for manual confirmation",
      });
    }

    let eligible = items.filter((item) => item.hold_manual !== true);
    if (eligible.length === 0) {
      if (switchedIds.length === 0) {
        result.skipped.push({
          conversation_id: conversationId,
          ids: items.map((item) => item.id),
          reason: "held for manual confirmation",
        });
      }
      return;
    }

    const transcriptPath = conversationTranscriptPath(conversationId, appDataDir);
    const anchor = readWakeAnchor(conversationId, { appDataDir, nowSec });
    // The user may keep talking while the completion waits. Any new user turn
    // restarts the quiet window only *after* the brain answers and goes idle.
    const spokeAgain = eligible.filter((item) => {
      if (!anchor || anchor.reliable === false) return false;
      if (
        typeof item.last_user_turn_count === "number" &&
        anchor.user_turns > item.last_user_turn_count
      ) {
        return true;
      }
      return (
        typeof item.last_user_ts === "number" &&
        typeof anchor.last_user_ts === "number" &&
        anchor.last_user_ts > item.last_user_ts + 0.001
      );
    });
    if (spokeAgain.length > 0) {
      for (const item of spokeAgain) {
        const updated = patchItem(item, {
          last_user_turn_count: anchor?.user_turns ?? item.last_user_turn_count ?? null,
          last_user_ts: anchor?.last_user_ts ?? item.last_user_ts ?? null,
          auto_return_at: null,
          auto_return_retry_after: null,
        });
        items = items.map((entry) => (entry.id === updated.id ? updated : entry));
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: spokeAgain.map((item) => item.id),
        reason: "user spoke again; waiting for idle",
      });
      return;
    }

    const userTurnTimes = [
      typeof anchor?.last_user_ts === "number" ? anchor.last_user_ts * 1000 : 0,
      ...eligible.map((item) =>
        typeof item.last_user_ts === "number" ? item.last_user_ts * 1000 : 0,
      ),
    ].filter((value) => value > 0);
    // Only a real user timestamp is an interjection watermark. Older items
    // without one fall back to the deferral so they still fail closed rather
    // than trusting an arbitrarily old Stop.
    const latestUserTurnMs =
      userTurnTimes.length > 0
        ? Math.max(...userTurnTimes)
        : Math.max(
            0,
            ...eligible.map((item) =>
              Number.isFinite(item.wake_deferred_at) && item.wake_deferred_at > 0
                ? item.wake_deferred_at * 1000
                : 0,
            ),
          );
    const quiet = await conversationQuietNow(
      conversationId,
      transcriptPath,
      nowSec,
      stateDir,
      {
        latestUserTurnMs,
        appDataDir,
        env: options.env,
        brainRpcResult: options.brainRpcResult,
      },
    );
    if (!quiet.idle) {
      const cleared: string[] = [];
      for (const item of eligible) {
        if (item.auto_return_at == null && item.auto_return_retry_after == null) continue;
        const updated = patchItem(item, { auto_return_at: null });
        items = items.map((entry) => (entry.id === updated.id ? updated : entry));
        cleared.push(item.id);
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: eligible.map((item) => item.id),
        reason:
          cleared.length > 0
            ? `conversation busy (${quiet.reason}); countdown deferred`
            : `conversation busy (${quiet.reason})`,
      });
      return;
    }

    const retryAfterMs = Math.max(
      0,
      ...eligible.map((item) =>
        typeof item.auto_return_retry_after === "number"
          ? item.auto_return_retry_after
          : 0,
      ),
    );
    if (retryAfterMs > nowMs) {
      for (const item of eligible) {
        const updated = patchItem(item, { auto_return_at: retryAfterMs });
        items = items.map((entry) => (entry.id === updated.id ? updated : entry));
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: eligible.map((item) => item.id),
        reason: `delivery retry backoff (${Math.ceil((retryAfterMs - nowMs) / 1000)}s)`,
      });
      return;
    }

    // Anchor the quiet grace to the *post-interjection idle proof*, never to a
    // stale pre-interjection Stop. The latest completion is a separate floor.
    const latestDeferredMs = Math.max(
      0,
      ...items.map((item) => item.wake_deferred_at * 1000),
      ...items.map((item) => item.created_at * 1000),
      latestConversationFinishedMs(jobs),
    );
    const activityMs = Math.max(
      quiet.idleAtMs,
      transcriptActivityMs(transcriptPath),
      latestConversationFinishedMs(jobs),
      ...eligible.map((item) =>
        Number.isFinite(item.wake_deferred_at) && item.wake_deferred_at > 0
          ? item.wake_deferred_at * 1000
          : 0,
      ),
    );
    const targetMs =
      graceMs === 0
        ? nowMs
        : Math.max((activityMs > 0 ? activityMs : latestDeferredMs) + graceMs, latestDeferredMs);
    const effectiveTargetMs = Math.max(targetMs, retryAfterMs);

    if (nowMs < effectiveTargetMs) {
      for (const item of eligible) {
        const updated = patchItem(item, {
          auto_return_at: effectiveTargetMs,
          auto_return_retry_after: null,
          last_user_turn_count: anchor?.user_turns ?? item.last_user_turn_count ?? null,
          last_user_ts: anchor?.last_user_ts ?? item.last_user_ts ?? null,
        });
        items = items.map((entry) => (entry.id === updated.id ? updated : entry));
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: eligible.map((item) => item.id),
        reason: `auto-return in ${Math.ceil((effectiveTargetMs - nowMs) / 1000)}s`,
      });
      return;
    }

    // Re-read immediately before delivery: a user click on 暂不汇报 must win
    // even if it arrived while this tick was computing the countdown.
    const autoIds = new Set(eligible.map((item) => item.id));
    const deliveredItems = listPendingCompletions(stateDir, conversationId).filter(
      (item) => autoIds.has(item.id) && item.hold_manual !== true,
    );
    if (deliveredItems.length === 0) {
      result.skipped.push({
        conversation_id: conversationId,
        ids: [...autoIds],
        reason: "auto-return items were held or dismissed before delivery",
      });
      return;
    }
    const ids = deliveredItems.map((item) => item.id);
    const delivered = await reportPendingCompletions({
      stateDir,
      conversationId,
      ids,
      nowSec,
      appDataDir,
      daemonDir: options.daemonDir,
      presenceDir: options.presenceDir,
      env: options.env,
      onlyUnheld: true,
      deliver: options.deliver,
      resolveTarget: options.resolveTarget,
      verifyDelivery: options.verifyDelivery,
      verifyTimeoutMs: options.verifyTimeoutMs,
      verifyPollMs: options.verifyPollMs,
      readStepHead: options.readStepHead,
      isPidAlive: options.isPidAlive,
      lockOwnerResolver: options.lockOwnerResolver,
    });
    if (delivered.ok) {
      if (delivered.reported.length > 0) {
        result.reported.push({
          conversation_id: conversationId,
          ids: delivered.reported.map((item) => item.id),
          detail: delivered.detail,
        });
      } else {
        result.skipped.push({
          conversation_id: conversationId,
          ids,
          reason: "delivery completed but every item was held meanwhile",
        });
      }
      return;
    }
    if (delivered.busy === true) {
      result.skipped.push({
        conversation_id: conversationId,
        ids,
        reason: "wake already in flight",
      });
      return;
    }
    // Never confirm on failure. Back off within the bounded wake-attempt cap;
    // at the cap the item becomes a plain manual card instead of looping.
    const stillEligible = listPendingCompletions(stateDir, conversationId).filter(
      (item) => ids.includes(item.id) && item.hold_manual !== true,
    );
    for (const item of stillEligible) {
      const attempts = (item.auto_return_attempts ?? 0) + 1;
      const exhausted = attempts >= MAX_WAKE_ATTEMPTS;
      const retryAfter = nowMs + wakeRetryDelaySec(attempts) * 1000;
      const updated = patchItem(
        item,
        exhausted
          ? {
              hold_manual: true,
              hold_reason: null,
              auto_return_at: null,
              auto_return_retry_after: null,
              auto_return_attempts: attempts,
            }
          : {
              auto_return_at: retryAfter,
              auto_return_retry_after: retryAfter,
              auto_return_attempts: attempts,
            },
      );
      items = items.map((entry) => (entry.id === updated.id ? updated : entry));
    }
    result.skipped.push({
      conversation_id: conversationId,
      ids: stillEligible.length > 0 ? stillEligible.map((item) => item.id) : ids,
      reason: `auto-return delivery failed: ${delivered.detail}`,
    });
  };

  const groupsList = [...groups.entries()];
  const CONCURRENCY = 4;
  for (let index = 0; index < groupsList.length; index += CONCURRENCY) {
    const chunk = groupsList.slice(index, index + CONCURRENCY);
    const settled = await Promise.allSettled(
      chunk.map(([conversationId, items]) => processGroup(conversationId, items)),
    );
    for (let offset = 0; offset < settled.length; offset += 1) {
      const outcome = settled[offset];
      if (outcome.status === "rejected") {
        const conversationId = chunk[offset]?.[0] ?? "unknown";
        result.skipped.push({
          conversation_id: conversationId,
          ids: (chunk[offset]?.[1] ?? []).map((item) => item.id),
          reason: `auto-return error: ${
            outcome.reason instanceof Error
              ? outcome.reason.message
              : String(outcome.reason)
          }`,
        });
      }
    }
  }
  return result;
}

/**
 * Explicitly report deferred completion(s) to the brain and confirm them.
 *
 * Used by the `report_pending` cockpit action (one item or the whole current
 * session). Confirmation only happens after a successful delivery.
 */
export async function reportPendingCompletions(options: {
  stateDir: string;
  conversationId: string | null;
  id?: string | null;
  /** Exact inbox ids to report in one merged wake-up. */
  ids?: readonly string[] | null;
  jobId?: string | null;
  deliver?: (
    conversationId: string,
    message: string,
    hub?: LsHubInfo | null,
  ) => Promise<SendResult>;
  nowSec?: number;
  appDataDir?: string;
  daemonDir?: string;
  presenceDir?: string;
  env?: Record<string, string | undefined>;
  resolveTarget?: WakeTargetResolver;
  isPidAlive?: (pid: number) => boolean;
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  verifyDelivery?: boolean;
  verifyTimeoutMs?: number;
  verifyPollMs?: number;
  readStepHead?: NotifierOptions["readStepHead"];
  /** Auto-return path: never deliver/confirm an item the user just held. */
  onlyUnheld?: boolean;
}): Promise<{
  ok: boolean;
  reported: PendingCompletion[];
  detail: string;
  /** True when another wake already owned this conversation's lease. */
  busy?: boolean;
}> {
  const conversationId = options.conversationId;
  if (!conversationId) {
    return { ok: false, reported: [], detail: "no active conversation" };
  }
  const id = options.id ?? options.jobId ?? null;
  const targetIds = new Set(
    (Array.isArray(options.ids) ? options.ids : [])
      .map((value) => String(value ?? "").trim())
      .filter(Boolean),
  );
  let items = listPendingCompletions(options.stateDir, conversationId);
  if (id || targetIds.size > 0) {
    items = items.filter(
      (item) =>
        (id !== null && (item.id === id || item.job_id === id)) ||
        targetIds.has(item.id) ||
        targetIds.has(item.job_id),
    );
  }
  if (options.onlyUnheld === true) {
    items = items.filter((item) => item.hold_manual !== true);
  }
  if (items.length === 0) {
    return { ok: true, reported: [], detail: "no pending completions" };
  }
  // Freeze the exact batch that goes into this delivery. Confirming the whole
  // conversation afterwards would also erase completions that landed while the
  // wake-up was being sent.
  let deliveredIds = items.map((item) => item.id);
  const appDataDir =
    options.appDataDir ?? path.join(os.homedir(), ".gemini", "antigravity");
  const daemonDir = options.daemonDir ?? path.join(appDataDir, "daemon");
  const presenceDir = options.presenceDir ?? path.join(appDataDir, "presence");
  const env = options.env ?? process.env;
  const scrub = (value: string, extra: Array<string | null | undefined> = []): string =>
    scrubWakeDetail(value, [env.ANTIGRAVITY_CSRF_TOKEN, process.env.ANTIGRAVITY_CSRF_TOKEN, ...extra]);
  let resolution: HubTargetResolution;
  try {
    resolution = options.resolveTarget
      ? normalizeTargetResolution(
          await options.resolveTarget(conversationId, { originLs: [], jobs: [] }),
        )
      : await resolveTargetHubsForConversation(conversationId, {
          daemonDir,
          presenceDir,
          originLs: captureOriginLs({
            env,
            conversationId,
            daemonDir,
            agyDataDir: appDataDir,
          }),
          isPidAlive: options.isPidAlive,
          lockOwnerResolver: options.lockOwnerResolver,
          now: () => (options.nowSec ?? Date.now() / 1000),
        });
  } catch (error) {
    return {
      ok: false,
      reported: [],
      detail: scrub(error instanceof Error ? error.message : String(error)),
    };
  }
  if (!resolution.hub) {
    return {
      ok: false,
      reported: [],
      detail: `no owner language server hub (${resolution.reason})`,
    };
  }
  const deliver =
    options.deliver ??
    ((conversation: string, text: string, hub?: LsHubInfo | null) =>
      sendWake(conversation, text, { hub }));
  const nowSec = options.nowSec ?? Date.now() / 1000;
  // Atomically claim this conversation's wake lease BEFORE sending. The
  // loser of a manual-report vs auto-return race aborts without a duplicate.
  // The same marker also tells the target's PreInvocation hook that this is
  // an injected wake, not human activity.
  const claim = claimWakeInflight(options.stateDir, conversationId, nowSec);
  if (!claim.claimed) {
    return {
      ok: false,
      reported: [],
      detail:
        claim.reason === "busy"
          ? "wake already in flight for this conversation"
          : "invalid wake claim",
      busy: claim.reason === "busy",
    };
  }
  const inflightToken = claim.token;
  // Last possible re-read: a 暂不汇报 click that landed while this path was
  // resolving the owner hub must remove that item from the delivery.
  if (options.onlyUnheld === true) {
    const initialIds = new Set(deliveredIds);
    const fresh = listPendingCompletions(options.stateDir, conversationId).filter(
      (item) => initialIds.has(item.id) && item.hold_manual !== true,
    );
    deliveredIds = fresh.map((item) => item.id);
    items = fresh;
    if (deliveredIds.length === 0) {
      cancelWakeInflight(options.stateDir, conversationId, inflightToken);
      return {
        ok: true,
        reported: [],
        detail: "every item was held or dismissed before delivery",
      };
    }
  }
  const wakeToken = createWakeToken();
  // Keep the same `[wake:...]` correlation contract as the background path so
  // a successful send can be verified instead of being blindly confirmed.
  const message = `${items
    .map((item) => item.message)
    .filter(Boolean)
    .join("\n\n")}\n[wake:${wakeToken}]`;
  // Capture the step head immediately BEFORE delivery. `agentapi` exiting 0
  // only means the prompt was accepted; a step/marker proves it landed.
  const baseline =
    options.readStepHead?.(conversationId, { agyDataDir: appDataDir }) ??
    readConversationStepHead(conversationId, { agyDataDir: appDataDir });
  let delivered: SendResult;
  try {
    delivered = await deliver(conversationId, message, resolution.hub);
  } catch (error) {
    cancelWakeInflight(options.stateDir, conversationId, inflightToken);
    return {
      ok: false,
      reported: [],
      detail: scrub(
        error instanceof Error ? error.message : String(error),
        [resolution.hub.csrfToken],
      ),
    };
  }
  if (!delivered.ok) {
    cancelWakeInflight(options.stateDir, conversationId, inflightToken);
    return {
      ok: false,
      reported: [],
      detail: scrub(delivered.detail, [resolution.hub.csrfToken]),
    };
  }
  const verification = await verifyWakeDelivery({
    conversationId,
    wakeToken,
    baseline,
    agyDataDir: appDataDir,
    verifyDelivery: options.verifyDelivery,
    timeoutMs: options.verifyTimeoutMs,
    pollMs: options.verifyPollMs,
    readStepHead: options.readStepHead,
  });
  if (!verification.verified) {
    // Exit 0 without an observed step/marker is NOT a delivery: keep the inbox
    // entries pending so the user (or the auto-return tick) can retry safely.
    cancelWakeInflight(options.stateDir, conversationId, inflightToken);
    return {
      ok: false,
      reported: [],
      detail: scrub(`delivery unverified: ${verification.reason}`, [
        resolution.hub.csrfToken,
      ]),
    };
  }
  // Auto-return must not confirm an item the user held while delivery was in
  // flight. Re-read the inbox and confirm only delivered ids that are still
  // unconfirmed and unheld.
  let confirmIds = deliveredIds;
  if (options.onlyUnheld === true) {
    const fresh = new Map(
      listPendingCompletions(options.stateDir, conversationId).map((item) => [
        item.id,
        item,
      ]),
    );
    confirmIds = deliveredIds.filter((id) => {
      const item = fresh.get(id);
      return item !== undefined && item.hold_manual !== true;
    });
  }
  if (confirmIds.length === 0) {
    return {
      ok: true,
      reported: [],
      detail: "delivered; every item was held or dismissed meanwhile",
    };
  }
  const confirmed = confirmPendingCompletions(options.stateDir, {
    conversationId,
    ids: confirmIds,
    confirmedBy: "reported",
    nowSec,
  });
  return { ok: true, reported: confirmed, detail: "reported" };
}

export interface NotifierHandle {
  stop: () => void;
}

/** Long-lived watcher started by the MCP server; cheap enough to leave running. */
export function startNotifier(options: NotifierOptions & { intervalMs?: number } = {}): NotifierHandle {
  let stopped = false;
  let running = false;
  const intervalMs = options.intervalMs ?? 2000;

  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      await runNotifierTick(options);
    } catch (error) {
      options.log?.(`[brawn] notifier error: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  // Never keep the process alive just for the watcher.
  timer.unref?.();
  void tick();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
