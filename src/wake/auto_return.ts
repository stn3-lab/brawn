// Plan A auto-return pass: drive deferred completions toward a quiet-idle
// wake-up once the main brain has finished answering any user interjection.

import { getHostCapabilities } from "../adapters/types";
import {
  conversationTopicSwitched,
  latestConversationFinishedMs,
  listPendingCompletions,
  patchPendingCompletions,
  readConversationJobs,
  readPendingCompletions,
  type PendingCompletion,
} from "./pending_completions";
import {
  DEFAULT_INTERJECTED_WAKE_MODE,
  resolveInterjectedWakeGraceSec,
  type InterjectedWakeMode,
} from "../shared/settings";
import { MAX_WAKE_ATTEMPTS, wakeRetryDelaySec } from "./delivery_state";
import { conversationQuietNow, transcriptActivityMs } from "./notification_builder";
import {
  isOrchestrationPaused,
  reportPendingCompletions,
  resolveConversationWakeAdapter,
  resolveWakeAdapter,
  resolveWakeRuntime,
  runBoundedConcurrency,
  WAKE_GROUP_CONCURRENCY,
  type NotifierOptions,
} from "./report_pending";

export interface AutoReturnTickResult {
  reported: Array<{ conversation_id: string; ids: string[]; detail: string }>;
  skipped: Array<{ conversation_id: string; ids: string[]; reason: string }>;
}

/**
 * Plan A: return deferred completions once the main brain has been quiet.
 * Reuses `reportPendingCompletions` so owner-aware LS routing, merged
 * summaries, `[wake:...]` verification, and CSRF scrubbing stay in one place.
 */
export async function runAutoReturnTick(
  options: NotifierOptions = {},
): Promise<AutoReturnTickResult> {
  const { stateDir, appDataDir, env, nowSec } = resolveWakeRuntime(options);
  const hostAdapter = resolveWakeAdapter(options);
  const nowMs = nowSec * 1000;
  const result: AutoReturnTickResult = { reported: [], skipped: [] };
  const mode: InterjectedWakeMode = options.interjectedWakeMode ?? DEFAULT_INTERJECTED_WAKE_MODE;
  const graceSec = options.interjectedWakeGraceSec ?? resolveInterjectedWakeGraceSec(env);
  const graceMs = Math.max(0, Math.min(300, Math.trunc(graceSec))) * 1000;

  const groups = new Map<string, PendingCompletion[]>();
  for (const item of readPendingCompletions(stateDir)) {
    if (item.confirmed_at !== null || !item.conversation_id) continue;
    const list = groups.get(item.conversation_id) ?? [];
    list.push(item);
    groups.set(item.conversation_id, list);
  }
  if (groups.size === 0) return result;

  const processGroup = async ([conversationId, initialItems]: [
    string,
    PendingCompletion[],
  ]): Promise<void> => {
    let items = initialItems;
    const skip = (ids: string[], reason: string): void => {
      result.skipped.push({ conversation_id: conversationId, ids, reason });
    };
    const updateEach = (
      targets: PendingCompletion[],
      buildPatch: (item: PendingCompletion) => Parameters<typeof patchPendingCompletions>[2] | null,
    ): string[] => {
      const touched: string[] = [];
      for (const item of targets) {
        const patch = buildPatch(item);
        if (!patch) continue;
        const [updated] = patchPendingCompletions(stateDir, { conversationId, ids: [item.id] }, patch);
        const next = updated ?? { ...item, ...patch };
        items = items.map((entry) => (entry.id === next.id ? next : entry));
        touched.push(item.id);
      }
      return touched;
    };

    if (isOrchestrationPaused(conversationId, stateDir, options.env)) {
      updateEach(items, (item) =>
        item.hold_manual === true && item.auto_return_at == null && item.auto_return_retry_after == null
          ? null
          : {
              hold_manual: true,
              hold_reason: item.hold_reason ?? "orchestration_paused",
              auto_return_at: null,
              auto_return_retry_after: null,
            },
      );
      skip(items.map((item) => item.id), "orchestration paused");
      return;
    }

    const jobs = readConversationJobs(stateDir, conversationId);
    const jobOriginHost =
      jobs.find((job) => typeof job.origin_host === "string" && job.origin_host.trim())
        ?.origin_host ?? null;
    const resolvedConv = resolveConversationWakeAdapter({
      conversationId,
      originHost: typeof jobOriginHost === "string" ? jobOriginHost : null,
      stateDir,
      adapter: options.adapter,
      registry: options.registry,
      env: options.env,
      appDataDir,
      daemonDir: options.daemonDir,
      presenceDir: options.presenceDir,
    });
    if (
      resolvedConv.explicitHostId !== null &&
      !getHostCapabilities(resolvedConv.adapter).supportsNativeWake
    ) {
      skip(items.map((item) => item.id), "native_wake_unsupported");
      return;
    }
    const convAdapter = resolvedConv.adapter;
    const convDataDir =
      convAdapter.name === hostAdapter.name
        ? appDataDir
        : (convAdapter.resolveDataDir?.({ env }) ?? appDataDir);

    if (mode === "manual") {
      const converted = updateEach(items, (item) =>
        item.hold_manual === true && item.auto_return_at == null
          ? null
          : {
              hold_manual: true,
              hold_reason:
                item.hold_reason === "topic_switched" || item.hold_reason === "user_held"
                  ? item.hold_reason
                  : "manual_mode",
              auto_return_at: null,
              auto_return_retry_after: null,
            },
      );
      skip(converted.length > 0 ? converted : items.map((item) => item.id), "interjected wake mode is manual");
      return;
    }

    const switchedIds = updateEach(items, (item) =>
      item.hold_manual === true || !conversationTopicSwitched(jobs, item)
        ? null
        : {
            hold_manual: true,
            hold_reason: "topic_switched",
            auto_return_at: null,
            auto_return_retry_after: null,
          },
    );
    if (switchedIds.length > 0) {
      skip(switchedIds, "topic switched; held for manual confirmation");
    }

    const eligible = items.filter((item) => item.hold_manual !== true);
    if (eligible.length === 0) {
      if (switchedIds.length === 0) {
        skip(items.map((item) => item.id), "held for manual confirmation");
      }
      return;
    }

    const transcriptPath = convAdapter.getTranscriptPath?.(conversationId, convDataDir) ?? null;
    const anchor = convAdapter.readWakeAnchor?.(conversationId, { dataDir: convDataDir, nowSec }) ?? null;
    const spokeAgain = eligible.filter((item) => {
      if (!anchor || anchor.reliable === false) return false;
      if (typeof item.last_user_turn_count === "number" && anchor.user_turns > item.last_user_turn_count) {
        return true;
      }
      return (
        typeof item.last_user_ts === "number" &&
        typeof anchor.last_user_ts === "number" &&
        anchor.last_user_ts > item.last_user_ts + 0.001
      );
    });
    if (spokeAgain.length > 0) {
      updateEach(spokeAgain, (item) => ({
        last_user_turn_count: anchor?.user_turns ?? item.last_user_turn_count ?? null,
        last_user_ts: anchor?.last_user_ts ?? item.last_user_ts ?? null,
        auto_return_at: null,
        auto_return_retry_after: null,
      }));
      skip(spokeAgain.map((item) => item.id), "user spoke again; waiting for idle");
      return;
    }

    const userTurnTimes = [
      typeof anchor?.last_user_ts === "number" ? anchor.last_user_ts * 1000 : 0,
      ...eligible.map((item) => (typeof item.last_user_ts === "number" ? item.last_user_ts * 1000 : 0)),
    ].filter((value) => value > 0);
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
    const quiet = await conversationQuietNow(conversationId, transcriptPath, nowSec, stateDir, {
      latestUserTurnMs,
      appDataDir,
      env: options.env,
      brainRpcResult: options.brainRpcResult,
      adapter: options.adapter,
    });
    if (!quiet.idle) {
      const cleared = updateEach(eligible, (item) =>
        item.auto_return_at == null && item.auto_return_retry_after == null
          ? null
          : { auto_return_at: null },
      );
      skip(
        eligible.map((item) => item.id),
        cleared.length > 0
          ? `conversation busy (${quiet.reason}); countdown deferred`
          : `conversation busy (${quiet.reason})`,
      );
      return;
    }

    const retryAfterMs = Math.max(
      0,
      ...eligible.map((item) => (typeof item.auto_return_retry_after === "number" ? item.auto_return_retry_after : 0)),
    );
    if (retryAfterMs > nowMs) {
      updateEach(eligible, () => ({ auto_return_at: retryAfterMs }));
      skip(
        eligible.map((item) => item.id),
        `delivery retry backoff (${Math.ceil((retryAfterMs - nowMs) / 1000)}s)`,
      );
      return;
    }

    const latestDeferredMs = Math.max(
      0,
      ...items.map((item) => item.wake_deferred_at * 1000),
      ...items.map((item) => item.created_at * 1000),
      latestConversationFinishedMs(jobs),
    );
    const createdTimesMs = eligible
      .map((item) => (Number.isFinite(item.created_at) && item.created_at > 0 ? item.created_at * 1000 : 0))
      .filter((value) => value > 0);
    const earliestCreatedMs = createdTimesMs.length > 0 ? Math.min(...createdTimesMs) : 0;
    const transcriptMtimeMs = transcriptActivityMs(transcriptPath);
    const validTranscriptMtime = transcriptMtimeMs > 0 && transcriptMtimeMs <= nowMs + 5_000;
    // Fast-path: only skip waiting a fresh grace window after job completion when a real
    // post-dispatch interjection timestamp + post-interjection idle proof + valid transcript
    // mtime prove the brain has already been quiet past the interjection.
    const provenAlreadyIdle =
      userTurnTimes.length > 0 &&
      (earliestCreatedMs === 0 || latestUserTurnMs >= earliestCreatedMs) &&
      quiet.idleAtMs > 0 &&
      quiet.idleAtMs >= latestUserTurnMs &&
      validTranscriptMtime;
    const activityMs = provenAlreadyIdle
      ? Math.max(quiet.idleAtMs, transcriptMtimeMs)
      : Math.max(
          quiet.idleAtMs,
          transcriptMtimeMs,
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
      updateEach(eligible, (item) => ({
        auto_return_at: effectiveTargetMs,
        auto_return_retry_after: null,
        last_user_turn_count: anchor?.user_turns ?? item.last_user_turn_count ?? null,
        last_user_ts: anchor?.last_user_ts ?? item.last_user_ts ?? null,
      }));
      skip(
        eligible.map((item) => item.id),
        `auto-return in ${Math.ceil((effectiveTargetMs - nowMs) / 1000)}s`,
      );
      return;
    }

    // Re-read immediately before delivery so a fresh user hold wins.
    const autoIds = new Set(eligible.map((item) => item.id));
    const deliveredItems = listPendingCompletions(stateDir, conversationId).filter(
      (item) => autoIds.has(item.id) && item.hold_manual !== true,
    );
    if (deliveredItems.length === 0) {
      skip([...autoIds], "auto-return items were held or dismissed before delivery");
      return;
    }
    const ids = deliveredItems.map((item) => item.id);
    const delivered = await reportPendingCompletions({
      stateDir,
      conversationId,
      ids,
      nowSec,
      appDataDir: convDataDir,
      daemonDir: options.daemonDir,
      presenceDir: options.presenceDir,
      env: options.env,
      adapter: convAdapter,
      registry: options.registry,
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
        skip(ids, "delivery completed but every item was held meanwhile");
      }
      return;
    }
    if (delivered.busy === true) {
      skip(ids, "wake already in flight");
      return;
    }

    const stillEligible = listPendingCompletions(stateDir, conversationId).filter(
      (item) => ids.includes(item.id) && item.hold_manual !== true,
    );
    updateEach(stillEligible, (item) => {
      const attempts = (item.auto_return_attempts ?? 0) + 1;
      if (attempts >= MAX_WAKE_ATTEMPTS) {
        return {
          hold_manual: true,
          hold_reason: null,
          auto_return_at: null,
          auto_return_retry_after: null,
          auto_return_attempts: attempts,
        };
      }
      const retryAfter = nowMs + wakeRetryDelaySec(attempts) * 1000;
      return {
        auto_return_at: retryAfter,
        auto_return_retry_after: retryAfter,
        auto_return_attempts: attempts,
      };
    });
    skip(
      stillEligible.length > 0 ? stillEligible.map((item) => item.id) : ids,
      `auto-return delivery failed: ${delivered.detail}`,
    );
  };

  await runBoundedConcurrency(
    [...groups.entries()],
    WAKE_GROUP_CONCURRENCY,
    processGroup,
    ([conversationId, groupItems], outcome) => {
      if (outcome.status === "rejected") {
        result.skipped.push({
          conversation_id: conversationId,
          ids: groupItems.map((item) => item.id),
          reason: `auto-return error: ${
            outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
          }`,
        });
      }
    },
  );
  return result;
}
