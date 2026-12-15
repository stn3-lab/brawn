// Plan A auto-return pass: drive deferred completions toward a quiet-idle
// wake-up once the main brain has finished answering any user interjection.

import * as os from "node:os";
import * as path from "node:path";

import { conversationTranscriptPath } from "../adapters/agy/conversation_store";
import {
  conversationTopicSwitched,
  latestConversationFinishedMs,
  listPendingCompletions,
  patchPendingCompletions,
  readConversationJobs,
  readPendingCompletions,
  type PendingCompletion,
} from "./pending_completions";
import { readWakeAnchor } from "../adapters/agy/wake_anchor";
import { readUnifiedSettings, type InterjectedWakeMode } from "../shared/settings";
import { readSessionOrchestrationState } from "../shared/session_orchestration";
import { resolveStateDir } from "./snapshot";
import { MAX_WAKE_ATTEMPTS, wakeRetryDelaySec } from "./delivery_state";
import {
  conversationQuietNow,
  transcriptActivityMs,
} from "./notification_builder";
import {
  reportPendingCompletions,
  type NotifierOptions,
} from "./report_pending";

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

    const eligible = items.filter((item) => item.hold_manual !== true);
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
