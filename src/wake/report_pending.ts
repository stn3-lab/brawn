// Wake delivery verification, target-hub normalization, and explicit
// pending-completion reporting.

import * as os from "node:os";
import * as path from "node:path";

import {
  captureOriginLs,
  normalizeHub,
  resolveTargetHubsForConversation,
  type HubTargetResolution,
  type LsHubInfo,
  type LsHubInput,
  type OriginLs,
} from "../adapters/agy/ls_hub";
import {
  conversationHeadAdvanced,
  findWakeMarker,
  readConversationStepHead,
  type ConversationStepHead,
} from "../adapters/agy/conversation_store";
import {
  confirmPendingCompletions,
  listPendingCompletions,
  type PendingCompletion,
} from "./pending_completions";
import type { HostAdapter } from "../adapters/types";
import {
  cancelWakeInflight,
  claimWakeInflight,
} from "../shared/panel_session";
import type { InterjectedWakeMode } from "../shared/settings";
import type { JobSnapshot } from "./snapshot";
import {
  scrubWakeDetail,
  sendWake,
  type SendResult,
} from "./agentapi";
import {
  createWakeToken,
  WAKE_VERIFY_POLL_MS,
  WAKE_VERIFY_TIMEOUT_MS,
} from "./delivery_state";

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
  /** Host adapter used for native wake delivery and capability gating. */
  adapter?: HostAdapter;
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

export function normalizeTargetResolution(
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
