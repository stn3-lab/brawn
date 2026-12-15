// Notifier tick scan, daemon watcher loop, and wake orchestration exports.

import * as os from "node:os";
import * as path from "node:path";

import {
  resolveTargetHubsForConversation,
  type HubTargetResolution,
  type LsHubInfo,
  type OriginLs,
} from "../adapters/agy/ls_hub";
import {
  conversationTranscriptPath,
  findWakeMarker,
  readConversationStepHead,
  type ConversationStepHead,
} from "../adapters/agy/conversation_store";
import { addPendingCompletion } from "./pending_completions";
import { readWakeAnchor, wakeAnchorAdvanced } from "../adapters/agy/wake_anchor";
import {
  beginWakeInflight,
  cancelWakeInflight,
} from "../shared/panel_session";
import { readSessionOrchestrationState } from "../shared/session_orchestration";
import { SILENT_TERMINAL_STATUSES } from "../jobs/status";
import {
  alreadyAcknowledged,
  listJobDirs,
  readJobSnapshot,
  readSummary,
  resolveStateDir,
  TERMINAL_STATUSES,
  type JobSnapshot,
} from "./snapshot";
import {
  scrubWakeDetail,
  sendWake,
  type SendResult,
} from "./agentapi";
import {
  reconcileOrphanedJob,
  superviseRunningJob,
} from "./reconcile";
import {
  createWakeToken,
  DEFAULT_BATCH_SETTLE_MAX_SEC,
  DEFAULT_IDLE_GRACE_SEC,
  DEFAULT_WAKE_COALESCE_SEC,
  DEFAULT_WAKE_IDLE_DEBOUNCE_SEC,
  markNotified,
  markWakeDeferred,
  MAX_WAKE_ATTEMPTS,
  recordWakeDelivery,
  wakeRetryDelaySec,
  type WakeDeliveryAudit,
} from "./delivery_state";
import {
  buildNotification,
  checkQuietIdleDebounce,
  conversationIdle,
  indexBatchSiblings,
  isBlockedByBatchSiblings,
  lastWakeAt,
  stampWake,
} from "./notification_builder";
import {
  normalizeTargetResolution,
  reportPendingCompletions,
  verifyWakeDelivery,
  type NotifierOptions,
  type WakeTargetResolver,
  type WakeVerificationResult,
} from "./report_pending";
import {
  runAutoReturnTick,
  type AutoReturnTickResult,
} from "./auto_return";
import {
  getHostCapabilities,
  type HostAdapter,
} from "../adapters/types";

export {
  verifyWakeDelivery,
  reportPendingCompletions,
  runAutoReturnTick,
};
export type {
  WakeTargetResolver,
  NotifierOptions,
  WakeVerificationResult,
  AutoReturnTickResult,
};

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
  const adapter: HostAdapter | undefined = options.adapter;
  const adapterSupportsNativeWake =
    adapter !== undefined && getHostCapabilities(adapter).supportsNativeWake;
  const usingAdapterWake =
    options.deliver === undefined && adapterSupportsNativeWake;
  const nativeWakeUnsupported =
    options.deliver === undefined &&
    adapter !== undefined &&
    !adapterSupportsNativeWake;
  // Only AGY (or an explicit test delivery override) uses AGY hub discovery
  // and transcript verification. Other native-wake hosts own their transport.
  const usesAgyWakePipeline =
    adapter === undefined || options.deliver !== undefined || adapter.name === "agy";
  const deliver =
    options.deliver ??
    (adapterSupportsNativeWake
      ? async (conversationId: string, message: string): Promise<SendResult> => {
          const result = await adapter.sendWakeMessage({
            conversationId,
            message,
          });
          return {
            ok: result.ok,
            detail: result.error ?? result.via,
          };
        }
      : (conversationId: string, message: string, hub?: LsHubInfo | null) =>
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
  const batchSiblings = indexBatchSiblings(snapshots);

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
    if (nativeWakeUnsupported) {
      result.skipped.push({
        job_id: job.job_id,
        reason: "host does not support native wake",
      });
      continue;
    }
    const transcript = usesAgyWakePipeline
      ? conversationTranscriptPath(job.origin_conversation_id, appDataDir)
      : null;
    if (transcript !== null && alreadyAcknowledged(transcript, job.job_id)) {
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
    if (isBlockedByBatchSiblings(job, batchSiblings, nowSec, batchSettleMaxSec)) {
      result.skipped.push({
        job_id: job.job_id,
        reason: "waiting for batch siblings to settle",
      });
      continue;
    }

    let advanced = false;
    if (usesAgyWakePipeline && transcript !== null) {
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
      advanced = wakeAnchorAdvanced(job.wake_anchor ?? null, currentAnchor);
      if (advanced) {
        const debounceSkip = checkQuietIdleDebounce(
          jobDir,
          job,
          currentAnchor,
          nowSec,
          idleDebounceSec,
        );
        if (debounceSkip !== null) {
          result.skipped.push({ job_id: job.job_id, reason: debounceSkip });
          continue;
        }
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

    let resolution: HubTargetResolution;
    if (!usesAgyWakePipeline) {
      resolution = normalizeTargetResolution(null);
      resolution.detail = `delivered by host adapter ${adapter?.name ?? "unknown"}`;
    } else {
      const origins = entries
        .map((item) => item.job.origin_ls)
        .filter((origin): origin is OriginLs => origin !== null);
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
    }
    if (!resolution.hub && !usingAdapterWake) {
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
    const hub = resolution.hub;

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
    const shouldVerifyViaAgy = usesAgyWakePipeline || options.verifyDelivery === true;
    const baseline: ConversationStepHead = shouldVerifyViaAgy
      ? readHead(conversationId)
      : {
          conversationId,
          db: {
            path: "",
            state: "absent",
            reader: null,
            available: false,
            stepCount: 0,
            maxStepIndex: -1,
            activityAt: 0,
            error: null,
          },
          transcript: { path: "", available: false, size: 0, mtime: 0 },
          authoritative: false,
        };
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
        hub ? [hub.csrfToken] : [],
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
      const detail = scrubWakeDetail(delivered.detail, hub ? [hub.csrfToken] : []);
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
      verifyDelivery: shouldVerifyViaAgy ? options.verifyDelivery : false,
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
        target_hub_pid: hub?.pid ?? null,
        target_http_port: hub?.httpPort ?? null,
        target_ls_version: hub?.lsVersion ?? null,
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
      target_hub: hub
        ? {
            pid: hub.pid,
            http_port: hub.httpPort,
            ls_version: hub.lsVersion,
          }
        : null,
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
