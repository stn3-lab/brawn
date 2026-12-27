// Notifier tick scan, daemon watcher loop, and wake orchestration exports.

import {
  getHostCapabilities,
  scrubGenericWakeDetail,
  wakeAnchorAdvanced,
  type HostAdapter,
  type HubTargetResolution,
  type LsHubInfo,
  type OriginLs,
  type WakeSendResult as SendResult,
} from "../adapters/types";
import { addPendingCompletion, readPendingCompletions } from "./pending_completions";
import { SILENT_TERMINAL_STATUSES } from "../jobs/status";
import { verifyProcessIdentity, type ProcessIdentityStatus } from "../shared/process_identity";
import {
  alreadyAcknowledged,
  listJobDirs,
  readJobSnapshot,
  readSummary,
  TERMINAL_STATUSES,
  type JobSnapshot,
} from "./snapshot";
import { reconcileOrphanedJob, superviseRunningJob } from "./reconcile";
import {
  createWakeToken,
  DEFAULT_BATCH_SETTLE_MAX_SEC,
  DEFAULT_IDLE_GRACE_SEC,
  DEFAULT_WAKE_COALESCE_SEC,
  DEFAULT_WAKE_IDLE_DEBOUNCE_SEC,
  DEFAULT_WAKE_MCP_SETTLE_SEC,
  DEFAULT_WAKE_STARTUP_GRACE_SEC,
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
  confirmedIdleSinceSec,
  conversationIdle,
  indexBatchSiblings,
  isBlockedByBatchSiblings,
  lastWakeAt,
  stampWake,
} from "./notification_builder";
import {
  deliverAndVerifyWake,
  isOrchestrationPaused,
  normalizeTargetResolution,
  reportPendingCompletions,
  resolveConversationWakeAdapter,
  resolveWakeAdapter,
  resolveWakeRuntime,
  resolveWakeTargetHub,
  runBoundedConcurrency,
  verifyWakeDelivery,
  WAKE_GROUP_CONCURRENCY,
  type NotifierOptions,
  type WakeTargetResolver,
  type WakeVerificationResult,
} from "./report_pending";
import { runAutoReturnTick, type AutoReturnTickResult } from "./auto_return";

export {
  DEFAULT_WAKE_MCP_SETTLE_SEC,
  DEFAULT_WAKE_STARTUP_GRACE_SEC,
  verifyWakeDelivery,
  reportPendingCompletions,
  runAutoReturnTick,
};
export type { WakeTargetResolver, NotifierOptions, WakeVerificationResult, AutoReturnTickResult };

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

/** Genuinely executing worker statuses that justify wake coalescing (excludes unstarted queued/pending). */
const EXECUTING_STATUSES = new Set(["running", "starting", "in_progress"]);

function parseNonNegEnv(raw: string | undefined): number | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function hubSummary(hub: LsHubInfo | null): WakeDeliveryAudit["target_hub"] {
  return hub
    ? { pid: hub.pid ?? null, http_port: hub.httpPort ?? null, ls_version: hub.lsVersion ?? null }
    : null;
}

/** One scan: notify every finished-but-unannounced job, batched per conversation. */
export async function runNotifierTick(options: NotifierOptions = {}): Promise<NotifierTickResult> {
  const { stateDir, appDataDir, daemonDir, presenceDir, env, nowSec } = resolveWakeRuntime(options);
  const idleGraceSec =
    options.idleGraceSec ?? parseNonNegEnv(env.BRAWN_IDLE_GRACE_SEC) ?? DEFAULT_IDLE_GRACE_SEC;
  const coalesceSec =
    options.wakeCoalesceSec ??
    parseNonNegEnv(env.BRAWN_WAKE_COALESCE_SEC) ??
    DEFAULT_WAKE_COALESCE_SEC;
  const envDebounceMs = parseNonNegEnv(env.BRAWN_WAKE_IDLE_DEBOUNCE_MS);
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
        (envDebounceMs !== null ? envDebounceMs / 1000 : DEFAULT_WAKE_IDLE_DEBOUNCE_SEC);
  const batchSettleMaxSec =
    options.batchSettleMaxSec ??
    parseNonNegEnv(env.BRAWN_BATCH_SETTLE_MAX_SEC) ??
    DEFAULT_BATCH_SETTLE_MAX_SEC;
  const startupGraceSec =
    options.startupGraceSec ??
    parseNonNegEnv(env.BRAWN_WAKE_STARTUP_GRACE_SEC) ??
    0;
  const mcpSettleSec =
    options.mcpSettleSec ??
    parseNonNegEnv(env.BRAWN_WAKE_MCP_SETTLE_SEC) ??
    DEFAULT_WAKE_MCP_SETTLE_SEC;

  const result: NotifierTickResult = { sent: [], skipped: [] };
  const adapter: HostAdapter | undefined = options.adapter;
  const hostAdapter: HostAdapter = resolveWakeAdapter(options);
  const scrub = (text: string, secrets?: Array<string | null | undefined>): string =>
    (hostAdapter.scrubWakeDetail ?? scrubGenericWakeDetail)(text, secrets);
  const adapterSupportsNativeWake =
    adapter !== undefined && getHostCapabilities(adapter).supportsNativeWake;
  const usesAgyWakePipeline =
    (adapter === undefined && hostAdapter.name === "agy") ||
    options.deliver !== undefined ||
    adapter?.name === "agy";
  const usingAdapterWake =
    options.deliver === undefined && !usesAgyWakePipeline && adapterSupportsNativeWake;
  const nativeWakeUnsupported =
    options.deliver === undefined &&
    ((adapter !== undefined && !adapterSupportsNativeWake) ||
      (adapter === undefined && !getHostCapabilities(hostAdapter).supportsNativeWake));
  const deliver =
    options.deliver ??
    (usingAdapterWake
      ? async (conversationId: string, message: string): Promise<SendResult> => {
          const sent = await adapter.sendWakeMessage({ conversationId, message });
          return { ok: sent.ok, detail: sent.error ?? sent.via };
        }
      : (conversationId: string, message: string, hub?: LsHubInfo | null) =>
          hostAdapter.sendWakeToHub
            ? hostAdapter.sendWakeToHub(conversationId, message, { hub })
            : Promise.resolve({ ok: false, detail: "unsupported_host" }));

  const pendingAudit = (
    dir: string,
    resolution: HubTargetResolution,
    error: string,
    extra: Partial<WakeDeliveryAudit> = {},
  ): WakeDeliveryAudit | null => {
    const attempts = (readJobSnapshot(dir)?.wake_delivery?.attempts ?? 0) + 1;
    const cleanError = scrub(error, [resolution.hub?.csrfToken]);
    const exhausted = attempts >= MAX_WAKE_ATTEMPTS;
    return recordWakeDelivery(dir, {
      at: nowSec,
      target_hub: hubSummary(resolution.hub),
      resolution_reason: resolution.reason,
      verified: false,
      verification: cleanError,
      attempts,
      last_error: cleanError,
      next_retry_at: exhausted ? null : nowSec + wakeRetryDelaySec(attempts),
      exhausted,
      ...extra,
    });
  };

  interface PendingWakeEntry {
    dir: string;
    job: JobSnapshot;
    continuity: boolean;
    jobAdapter: HostAdapter;
  }

  const snapshots: Array<{ dir: string; job: JobSnapshot }> = [];
  const tickIdentityCache = new Map<string, ProcessIdentityStatus>();
  const verifyIdentityOnce = (
    pid: number,
    expectedToken: string | null | undefined,
    opts?: { bypassCache?: boolean },
  ): ProcessIdentityStatus => {
    if (opts?.bypassCache === true) {
      return options.verifyIdentity
        ? options.verifyIdentity(pid, expectedToken, { bypassCache: true })
        : verifyProcessIdentity(pid, expectedToken, { bypassCache: true });
    }
    const key = `${pid}\u0000${expectedToken ?? ""}`;
    const cached = tickIdentityCache.get(key);
    if (cached !== undefined) return cached;
    const status = options.verifyIdentity
      ? options.verifyIdentity(pid, expectedToken)
      : verifyProcessIdentity(pid, expectedToken);
    tickIdentityCache.set(key, status);
    return status;
  };
  for (const jobDir of listJobDirs(stateDir)) {
    reconcileOrphanedJob(jobDir, nowSec, { verifyIdentity: verifyIdentityOnce });
    superviseRunningJob(jobDir, nowSec, { verifyIdentity: verifyIdentityOnce });
    const job = readJobSnapshot(jobDir);
    if (job) snapshots.push({ dir: jobDir, job });
  }

  if (startupGraceSec > 0) {
    const startedAtSec = options.daemonStartedAtSec ?? nowSec;
    const graceExpiresAt = startedAtSec + startupGraceSec;
    const mcpReadyAtSec = options.getMcpReadyAtSec?.() ?? null;
    const mcpSettled = mcpReadyAtSec !== null && nowSec >= mcpReadyAtSec + mcpSettleSec;
    const graceExpired = nowSec >= graceExpiresAt;
    if (!mcpSettled && !graceExpired) {
      const targetAt =
        mcpReadyAtSec !== null
          ? Math.min(mcpReadyAtSec + mcpSettleSec, graceExpiresAt)
          : graceExpiresAt;
      const remainingSec = Math.max(1, Math.ceil(targetAt - nowSec));
      const gateReason =
        mcpReadyAtSec !== null
          ? `cold-start gate: waiting for MCP settle (${remainingSec}s)`
          : `cold-start gate: waiting for MCP ready (${remainingSec}s)`;
      for (const { job } of snapshots) {
        if (
          !TERMINAL_STATUSES.has(job.status) ||
          job.notified_at !== null ||
          !job.origin_conversation_id ||
          SILENT_TERMINAL_STATUSES.has(job.status)
        ) {
          continue;
        }
        result.skipped.push({ job_id: job.job_id, reason: gateReason });
      }
      const pendingByConversation = new Map<string, string[]>();
      for (const item of readPendingCompletions(stateDir)) {
        if (item.confirmed_at !== null || !item.conversation_id) continue;
        const ids = pendingByConversation.get(item.conversation_id) ?? [];
        ids.push(item.id);
        pendingByConversation.set(item.conversation_id, ids);
      }
      result.auto_return = {
        reported: [],
        skipped: [...pendingByConversation.entries()].map(([conversation_id, ids]) => ({
          conversation_id,
          ids,
          reason: gateReason,
        })),
      };
      return result;
    }
  }
  const batchSiblings = indexBatchSiblings(snapshots);
  const activeConversations = new Set<string>();
  for (const { job } of snapshots) {
    if (job.origin_conversation_id && EXECUTING_STATUSES.has(job.status)) {
      activeConversations.add(job.origin_conversation_id);
    }
  }

  const byConversation = new Map<string, PendingWakeEntry[]>();
  for (const { dir: jobDir, job } of snapshots) {
    if (!TERMINAL_STATUSES.has(job.status) || job.notified_at !== null) continue;
    if (!job.origin_conversation_id) {
      result.skipped.push({ job_id: job.job_id, reason: "no origin conversation" });
      continue;
    }
    if (SILENT_TERMINAL_STATUSES.has(job.status)) {
      result.skipped.push({ job_id: job.job_id, reason: "canceled task is silent" });
      continue;
    }
    const resolvedConv = resolveConversationWakeAdapter({
      conversationId: job.origin_conversation_id,
      originHost: job.origin_host,
      stateDir,
      adapter: options.adapter,
      registry: options.registry,
      env: options.env,
      appDataDir,
      daemonDir,
      presenceDir,
    });
    const jobAdapter = resolvedConv.adapter;
    const jobSupportsNativeWake = getHostCapabilities(jobAdapter).supportsNativeWake;
    if (resolvedConv.explicitHostId !== null && !jobSupportsNativeWake) {
      const summary = readSummary(jobDir);
      const message = buildNotification([{ ...job, summary }], {
        maxChars: options.maxMessageChars,
      });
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
        wake_deferred_reason: "native_wake_unsupported",
        confirmed_at: null,
        confirmed_by: null,
        hold_manual: true,
        hold_reason: "manual_mode",
        auto_return_at: null,
      });
      markWakeDeferred(jobDir, nowSec, "native_wake_unsupported");
      markNotified(jobDir, nowSec);
      result.skipped.push({ job_id: job.job_id, reason: "native_wake_unsupported" });
      continue;
    }
    if (resolvedConv.explicitHostId === null && nativeWakeUnsupported) {
      result.skipped.push({ job_id: job.job_id, reason: "host does not support native wake" });
      continue;
    }
    const jobUsesAgyWake =
      jobAdapter.name === "agy" ||
      (resolvedConv.explicitHostId === null && usesAgyWakePipeline);
    const jobDataDir =
      jobAdapter.name === hostAdapter.name
        ? appDataDir
        : (jobAdapter.resolveDataDir?.({ env }) ?? appDataDir);
    const transcript = jobUsesAgyWake
      ? (jobAdapter.getTranscriptPath?.(job.origin_conversation_id, jobDataDir) ?? null)
      : null;
    if (transcript !== null && alreadyAcknowledged(transcript, job.job_id)) {
      markNotified(jobDir, nowSec);
      result.skipped.push({ job_id: job.job_id, reason: "already seen in transcript" });
      continue;
    }
    if (isOrchestrationPaused(job.origin_conversation_id, stateDir, options.env)) {
      const summary = readSummary(jobDir);
      const message = buildNotification([{ ...job, summary }], {
        maxChars: options.maxMessageChars,
      });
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
      result.skipped.push({ job_id: job.job_id, reason: "orchestration paused; queued pending" });
      continue;
    }
    if (isBlockedByBatchSiblings(job, batchSiblings, nowSec, batchSettleMaxSec)) {
      result.skipped.push({ job_id: job.job_id, reason: "waiting for batch siblings to settle" });
      continue;
    }

    let advanced = false;
    if (jobUsesAgyWake && transcript !== null) {
      const currentAnchor =
        jobAdapter.readWakeAnchor?.(job.origin_conversation_id, { dataDir: jobDataDir, nowSec }) ??
        null;
      const baselineReliable = job.wake_anchor != null && job.wake_anchor.reliable !== false;
      if (baselineReliable && (currentAnchor === null || currentAnchor.reliable === false)) {
        result.skipped.push({
          job_id: job.job_id,
          reason: "wake anchor unavailable; re-checking next tick",
        });
        continue;
      }
      if (!conversationIdle(job.origin_conversation_id, transcript, nowSec, { stateDir, graceSec: idleGraceSec })) {
        result.skipped.push({ job_id: job.job_id, reason: "conversation busy" });
        continue;
      }

      advanced = wakeAnchorAdvanced(job.wake_anchor ?? null, currentAnchor);
      if (advanced) {
        const baselineUserTs =
          typeof job.wake_anchor?.last_user_ts === "number" &&
          Number.isFinite(job.wake_anchor.last_user_ts) &&
          job.wake_anchor.last_user_ts > 0
            ? job.wake_anchor.last_user_ts
            : null;
        const rawAnchorTs =
          typeof currentAnchor?.last_user_ts === "number" &&
          Number.isFinite(currentAnchor.last_user_ts) &&
          currentAnchor.last_user_ts > 0
            ? currentAnchor.last_user_ts
            : null;
        const advancedAnchorTs =
          rawAnchorTs !== null && (baselineUserTs === null || rawAnchorTs > baselineUserTs + 0.001)
            ? rawAnchorTs
            : null;
        const fallbackWatermark = Math.max(
          0,
          ...[job.wake_deferred_at, job.finished_at, job.created_at].map((v) =>
            Number.isFinite(v) && (v ?? 0) > 0 ? (v as number) : 0,
          ),
        );
        const idleSince = confirmedIdleSinceSec(
          job.origin_conversation_id,
          transcript,
          nowSec,
          stateDir,
          advancedAnchorTs ?? (fallbackWatermark > 0 ? fallbackWatermark : null),
        );
        const debounceSkip = checkQuietIdleDebounce(
          jobDir,
          job,
          currentAnchor,
          nowSec,
          idleDebounceSec,
          idleSince,
        );
        if (debounceSkip !== null) {
          result.skipped.push({ job_id: job.job_id, reason: debounceSkip });
          continue;
        }
      }
    }

    const bucket = byConversation.get(job.origin_conversation_id) ?? [];
    bucket.push({ dir: jobDir, job, continuity: advanced, jobAdapter });
    byConversation.set(job.origin_conversation_id, bucket);
  }

  const processGroup = async (
    group: [string, PendingWakeEntry[]],
  ): Promise<{ sent: NotifierTickResult["sent"]; skipped: NotifierTickResult["skipped"] }> => {
    const [conversationId, initialEntries] = group;
    const sent: NotifierTickResult["sent"] = [];
    const skipped: NotifierTickResult["skipped"] = [];
    let entries = initialEntries;
    const groupAdapter = initialEntries[0]?.jobAdapter ?? hostAdapter;
    const groupDataDir =
      groupAdapter.name === hostAdapter.name
        ? appDataDir
        : (groupAdapter.resolveDataDir?.({ env }) ?? appDataDir);
    const groupDaemonDir =
      groupAdapter.name === hostAdapter.name
        ? daemonDir
        : groupDataDir
          ? `${groupDataDir}/daemon`
          : daemonDir;
    const groupPresenceDir =
      groupAdapter.name === hostAdapter.name
        ? presenceDir
        : groupDataDir
          ? `${groupDataDir}/presence`
          : presenceDir;
    const groupUsesAgy =
      groupAdapter.name === "agy" ||
      (options.deliver !== undefined && groupAdapter.name === hostAdapter.name && usesAgyWakePipeline);
    const groupUsingAdapterWake =
      options.deliver === undefined &&
      !groupUsesAgy &&
      getHostCapabilities(groupAdapter).supportsNativeWake;
    const groupDeliver =
      options.deliver ??
      (groupUsingAdapterWake
        ? async (convId: string, message: string): Promise<SendResult> => {
            const delivered = await groupAdapter.sendWakeMessage({
              conversationId: convId,
              message,
            });
            return { ok: delivered.ok, detail: delivered.error ?? delivered.via };
          }
        : groupAdapter.sendWakeToHub
          ? (convId: string, message: string, hub?: LsHubInfo | null) =>
              groupAdapter.sendWakeToHub!(convId, message, { hub })
          : deliver);

    // Re-check any prior unverified send's nonce before injecting a duplicate.
    const recovered: string[] = [];
    const stillPending: PendingWakeEntry[] = [];
    for (const entry of entries) {
      const nonce = entry.job.wake_delivery?.last_wake_nonce;
      const lateMarkerVerified =
        nonce && entry.job.wake_delivery?.verified === false && groupAdapter.verifyWakeDelivery
          ? (
              await groupAdapter.verifyWakeDelivery({
                conversationId,
                wakeToken: nonce,
                dataDir: groupDataDir,
              })
            ).verified
          : false;
      if (lateMarkerVerified && nonce) {
        markNotified(entry.dir, nowSec);
        recordWakeDelivery(entry.dir, {
          at: nowSec,
          target_hub: entry.job.wake_delivery?.target_hub ?? null,
          resolution_reason: entry.job.wake_delivery?.resolution_reason ?? null,
          verified: true,
          verification: "late_marker_confirmed",
          attempts: (entry.job.wake_delivery?.attempts ?? 0) + 1,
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
    if (entries.length === 0) return { sent, skipped };

    const previousWake = lastWakeAt(stateDir, conversationId);
    if (
      activeConversations.has(conversationId) &&
      previousWake !== null &&
      nowSec - previousWake < coalesceSec
    ) {
      skipped.push({
        job_id: entries.map((item) => item.job.job_id).join(","),
        reason: "recent wake-up; coalescing",
      });
      return { sent, skipped };
    }

    const exhaustedEntries = entries.filter(
      (entry) => (entry.job.wake_delivery?.attempts ?? 0) >= MAX_WAKE_ATTEMPTS,
    );
    for (const entry of exhaustedEntries) {
      if (entry.job.wake_delivery?.exhausted !== true) {
        recordWakeDelivery(entry.dir, {
          at: nowSec,
          target_hub: entry.job.wake_delivery?.target_hub ?? null,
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
    if (exhaustedEntries.length > 0) {
      const exhaustedIds = new Set(exhaustedEntries.map((entry) => entry.job.job_id));
      entries = entries.filter((entry) => !exhaustedIds.has(entry.job.job_id));
      skipped.push({
        job_id: [...exhaustedIds].join(","),
        reason: `max wake attempts reached (${MAX_WAKE_ATTEMPTS})`,
      });
    }
    if (entries.length === 0) return { sent, skipped };

    const retryAt = Math.max(...entries.map((item) => item.job.wake_delivery?.next_retry_at ?? 0));
    if (retryAt > nowSec) {
      skipped.push({
        job_id: entries.map((item) => item.job.job_id).join(","),
        reason: `delivery retry backoff (${Math.ceil(retryAt - nowSec)}s)`,
      });
      return { sent, skipped };
    }

    let resolution: HubTargetResolution;
    if (!groupUsesAgy) {
      resolution = normalizeTargetResolution(null);
      resolution.detail = `delivered by host adapter ${groupAdapter.name}`;
    } else {
      const origins = entries
        .map((item) => item.job.origin_ls)
        .filter((origin): origin is OriginLs => origin !== null);
      ({ resolution } = await resolveWakeTargetHub({
        conversationId,
        daemonDir: groupDaemonDir,
        presenceDir: groupPresenceDir,
        originLs: origins,
        jobs: entries.map((item) => item.job),
        adapter: groupAdapter,
        resolveTarget: options.resolveTarget,
        env: options.env,
        isPidAlive: options.isPidAlive,
        lockOwnerResolver: options.lockOwnerResolver,
        nowSec,
      }));
    }
    if (!resolution.hub && !groupUsingAdapterWake) {
      const auditReason = resolution.lockedByLiveHub
        ? "owner_hub_missing"
        : resolution.reason === "ambiguous"
          ? "ambiguous_hub_ownership"
          : resolution.reason === "owner_unknown"
            ? "presence_lock_indeterminate"
            : "no_owner_hub";
      for (const item of entries) pendingAudit(item.dir, resolution, auditReason);
      skipped.push({
        job_id: entries.map((item) => item.job.job_id).join(","),
        reason: `queued pending: ${resolution.reason}${
          resolution.lockedByLiveHub ? " (live presence owner, no route)" : ""
        }`,
      });
      return { sent, skipped };
    }

    const claimed = entries.map((entry) => ({
      ...entry,
      job: { ...entry.job, summary: readSummary(entry.dir) },
    }));
    const wakeToken = createWakeToken();
    const message = buildNotification(
      claimed.map((item) => item.job),
      {
        maxChars: options.maxMessageChars,
        wakeToken,
        continuity: claimed.some((item) => item.continuity),
      },
    );
    const shouldVerifyViaAgy = groupUsesAgy || options.verifyDelivery === true;
    const outcome = await deliverAndVerifyWake({
      stateDir,
      appDataDir: groupDataDir,
      conversationId,
      message,
      wakeToken,
      hub: resolution.hub,
      deliver: groupDeliver,
      nowSec,
      adapter: groupAdapter,
      shouldVerify: shouldVerifyViaAgy,
      verifyDelivery: options.verifyDelivery,
      verifyTimeoutMs: options.verifyTimeoutMs,
      verifyPollMs: options.verifyPollMs,
      readStepHead: options.readStepHead,
    });
    if (!outcome.ok) {
      const auditError = outcome.phase === "verify" ? outcome.rawReason : outcome.detail;
      const auditExtra: Partial<WakeDeliveryAudit> =
        outcome.phase === "send"
          ? { wake_token: wakeToken }
          : {
              wake_token: wakeToken,
              last_wake_nonce: wakeToken,
              ...(outcome.phase === "verify" ? { verification: outcome.rawReason } : {}),
            };
      for (const item of claimed) pendingAudit(item.dir, resolution, auditError, auditExtra);
      skipped.push({
        job_id: claimed.map((item) => item.job.job_id).join(","),
        reason: outcome.phase === "verify" ? outcome.detail : `delivery failed: ${outcome.detail}`,
      });
      if (outcome.phase !== "throw") {
        options.log?.(
          `[brawn] wake-up ${outcome.phase === "verify" ? "unverified" : "failed"} for ${conversationId}: ${
            outcome.phase === "verify" ? outcome.rawReason : outcome.detail
          }`,
        );
      }
      return { sent, skipped };
    }

    const hub = resolution.hub;
    for (const item of claimed) {
      markNotified(item.dir, nowSec);
      recordWakeDelivery(item.dir, {
        at: nowSec,
        target_hub: hubSummary(hub),
        resolution_reason: resolution.reason,
        verified: true,
        verification: outcome.verification.reason,
        attempts: (readJobSnapshot(item.dir)?.wake_delivery?.attempts ?? 0) + 1,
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
      target_hub: hub ? { pid: hub.pid, http_port: hub.httpPort, ls_version: hub.lsVersion } : null,
      verification: outcome.verification.reason,
    });
    return { sent, skipped };
  };

  await runBoundedConcurrency(
    [...byConversation.entries()],
    WAKE_GROUP_CONCURRENCY,
    processGroup,
    (group, outcome) => {
      if (outcome.status === "fulfilled") {
        result.sent.push(...outcome.value.sent);
        result.skipped.push(...outcome.value.skipped);
      } else {
        const detail = scrub(
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
        );
        options.log?.(`[brawn] notifier group failed for ${group[0]}: ${detail}`);
        result.skipped.push({
          job_id: group[1].map((item) => item.job.job_id).join(","),
          reason: `notifier group error: ${detail}`,
        });
      }
    },
  );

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
      `[brawn] auto-return pass failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return result;
}

export interface NotifierHandle {
  stop: () => void;
  /** Request an immediate coalesced wake pass (e.g. when a local worker finalizes). */
  trigger: () => void;
}

/** Long-lived watcher started by the MCP server; cheap enough to leave running. */
export function startNotifier(
  options: NotifierOptions & { intervalMs?: number } = {},
): NotifierHandle {
  let stopped = false;
  let running = false;
  let rerunRequested = false;
  const intervalMs = options.intervalMs ?? 2000;
  const startedAtSec =
    options.daemonStartedAtSec ?? (options.now ? options.now() : Date.now() / 1000);
  const tickOptions: NotifierOptions = {
    ...options,
    daemonStartedAtSec: startedAtSec,
  };

  const tick = async (fromTrigger = false): Promise<void> => {
    if (stopped) return;
    if (running) {
      if (fromTrigger) {
        rerunRequested = true;
      }
      return;
    }
    running = true;
    try {
      await runNotifierTick(tickOptions);
    } catch (error) {
      options.log?.(`[brawn] notifier error: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
      if (!stopped && rerunRequested) {
        rerunRequested = false;
        setImmediate(() => {
          void tick();
        });
      }
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();
  void tick();
  return {
    stop: () => {
      stopped = true;
      rerunRequested = false;
      clearInterval(timer);
    },
    trigger: () => {
      if (stopped) return;
      void tick(true);
    },
  };
}
