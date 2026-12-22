// Shared wake runtime helpers, delivery verification, owner-hub resolution,
// canonical deliver+verify pipeline, and explicit pending-completion reporting.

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
  beginWakeInflight,
  cancelWakeInflight,
  claimWakeInflight,
} from "../shared/panel_session";
import { readSessionOrchestrationState } from "../shared/session_orchestration";
import type { InterjectedWakeMode } from "../shared/settings";
import { resolveStateDir, type JobSnapshot } from "./snapshot";
import { scrubWakeDetail, sendWake, type SendResult } from "./agentapi";
import {
  createWakeToken,
  WAKE_VERIFY_POLL_MS,
  WAKE_VERIFY_POLL_SCHEDULE_MS,
  WAKE_VERIFY_TIMEOUT_MS,
} from "./delivery_state";

export const WAKE_GROUP_CONCURRENCY = 4;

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
  idleDebounceSec?: number;
  idleDebounceMs?: number;
  batchSettleMaxSec?: number;
  wakeCoalesceSec?: number;
  maxMessageChars?: number;
  deliver?: (
    conversationId: string,
    message: string,
    hub?: LsHubInfo | null,
    wakeToken?: string,
  ) => Promise<SendResult>;
  resolveTarget?: WakeTargetResolver;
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
  interjectedWakeMode?: InterjectedWakeMode;
  interjectedWakeGraceSec?: number;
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

export interface WakeRuntimePaths {
  stateDir: string;
  appDataDir: string;
  daemonDir: string;
  presenceDir: string;
  env: Record<string, string | undefined>;
  nowSec: number;
}

/** Resolve the standard wake state/appData/daemon/presence paths and clock once. */
export function resolveWakeRuntime(options: {
  stateDir?: string;
  appDataDir?: string;
  daemonDir?: string;
  presenceDir?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  nowSec?: number;
}): WakeRuntimePaths {
  const appDataDir = options.appDataDir ?? path.join(os.homedir(), ".gemini", "antigravity");
  return {
    stateDir: options.stateDir ?? resolveStateDir(),
    appDataDir,
    daemonDir: options.daemonDir ?? path.join(appDataDir, "daemon"),
    presenceDir: options.presenceDir ?? path.join(appDataDir, "presence"),
    env: options.env ?? process.env,
    nowSec: options.nowSec ?? (options.now ? options.now() : Date.now() / 1000),
  };
}

/** True when session orchestration is explicitly paused (soft-drain mode). */
export function isOrchestrationPaused(
  conversationId: string,
  stateDir: string,
  env?: Record<string, string | undefined>,
): boolean {
  return readSessionOrchestrationState(conversationId, stateDir, env).explicit === false;
}

/** Run async per-conversation work in bounded concurrent batches. */
export async function runBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
  onSettled: (item: T, outcome: PromiseSettledResult<R>) => void,
): Promise<void> {
  for (let index = 0; index < items.length; index += concurrency) {
    const chunk = items.slice(index, index + concurrency);
    const settled = await Promise.allSettled(chunk.map((item) => worker(item)));
    for (let offset = 0; offset < settled.length; offset += 1) {
      onSettled(chunk[offset], settled[offset]);
    }
  }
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
  return { ...resolution, hub, hubs: hub ? [hub] : [], target: hub };
}

/** Resolve the owner hub for a conversation using either an override or LS discovery. */
export async function resolveWakeTargetHub(options: {
  conversationId: string;
  daemonDir: string;
  presenceDir: string;
  originLs: OriginLs | OriginLs[] | null;
  jobs?: JobSnapshot[];
  resolveTarget?: WakeTargetResolver;
  isPidAlive?: (pid: number) => boolean;
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  nowSec: number;
}): Promise<{ resolution: HubTargetResolution; error: string | null }> {
  try {
    const resolution = options.resolveTarget
      ? normalizeTargetResolution(
          await options.resolveTarget(options.conversationId, {
            originLs: Array.isArray(options.originLs)
              ? options.originLs
              : options.originLs
                ? [options.originLs]
                : [],
            jobs: options.jobs ?? [],
          }),
        )
      : await resolveTargetHubsForConversation(options.conversationId, {
          daemonDir: options.daemonDir,
          presenceDir: options.presenceDir,
          originLs: options.originLs,
          isPidAlive: options.isPidAlive,
          lockOwnerResolver: options.lockOwnerResolver,
          now: () => options.nowSec,
        });
    return { resolution, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const fallback = normalizeTargetResolution(null);
    fallback.detail = message;
    return { resolution: fallback, error: message };
  }
}

const EMPTY_STEP_HEAD = (conversationId: string): ConversationStepHead => ({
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
});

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
  sleep?: (ms: number) => Promise<void>;
}): Promise<WakeVerificationResult> {
  const started = Date.now();
  if (options.verifyDelivery === false) {
    return { verified: true, reason: "verification_disabled", waited_ms: 0 };
  }
  const readHead = (): ConversationStepHead =>
    options.readStepHead?.(options.conversationId, { agyDataDir: options.agyDataDir }) ??
    readConversationStepHead(options.conversationId, { agyDataDir: options.agyDataDir });
  const markerSeen = (): boolean =>
    options.readMarker?.(options.wakeToken) ??
    findWakeMarker(options.conversationId, options.wakeToken, { agyDataDir: options.agyDataDir });

  const dbState =
    options.baseline.db.state ?? (options.baseline.db.available ? "available" : "absent");
  const timeoutMs = Math.max(0, options.timeoutMs ?? WAKE_VERIFY_TIMEOUT_MS);
  const explicitPollMs =
    typeof options.pollMs === "number" && Number.isFinite(options.pollMs)
      ? Math.max(1, options.pollMs)
      : null;
  const sleep = options.sleep ?? sleepMs;
  const deadline = started + timeoutMs;
  let lastHead = options.baseline;
  let pollAttempt = 0;

  for (;;) {
    const head = readHead();
    lastHead = head;
    if (dbState === "available" && conversationHeadAdvanced(options.baseline, head)) {
      return { verified: true, reason: "step_head_advanced", waited_ms: Date.now() - started };
    }
    if (dbState !== "available" && head.transcript.available && conversationHeadAdvanced(options.baseline, head)) {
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
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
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
    const nextPollMs =
      explicitPollMs ??
      WAKE_VERIFY_POLL_SCHEDULE_MS[Math.min(pollAttempt, WAKE_VERIFY_POLL_SCHEDULE_MS.length - 1)] ??
      WAKE_VERIFY_POLL_MS;
    pollAttempt += 1;
    await sleep(Math.min(nextPollMs, Math.max(1, remainingMs)));
  }
}

export type DeliverAndVerifyOutcome =
  | { ok: true; verification: WakeVerificationResult }
  | { ok: false; phase: "throw" | "send" | "verify"; detail: string; rawReason: string };

/**
 * Canonical wake delivery path shared by `tick` and `report_pending`:
 * capture step-head baseline, hold/manage the inflight lease, send, verify,
 * and cancel the lease + scrub secrets on any failure.
 */
export async function deliverAndVerifyWake(options: {
  stateDir: string;
  appDataDir: string;
  conversationId: string;
  message: string;
  wakeToken: string;
  hub: LsHubInfo | null;
  deliver: (
    conversationId: string,
    message: string,
    hub?: LsHubInfo | null,
    wakeToken?: string,
  ) => Promise<SendResult>;
  nowSec: number;
  inflightToken?: string | null;
  shouldVerify?: boolean;
  verifyDelivery?: boolean;
  verifyTimeoutMs?: number;
  verifyPollMs?: number;
  readStepHead?: NotifierOptions["readStepHead"];
  extraScrubSecrets?: Array<string | null | undefined>;
}): Promise<DeliverAndVerifyOutcome> {
  const secrets = [options.hub?.csrfToken, ...(options.extraScrubSecrets ?? [])];
  const scrub = (value: string): string => scrubWakeDetail(value, secrets);
  const shouldVerify = options.shouldVerify !== false;
  const baseline = shouldVerify
    ? options.readStepHead?.(options.conversationId, { agyDataDir: options.appDataDir }) ??
      readConversationStepHead(options.conversationId, { agyDataDir: options.appDataDir })
    : EMPTY_STEP_HEAD(options.conversationId);
  const inflightToken =
    options.inflightToken !== undefined
      ? options.inflightToken
      : beginWakeInflight(options.stateDir, options.conversationId, options.nowSec);

  let delivered: SendResult;
  try {
    delivered = await options.deliver(
      options.conversationId,
      options.message,
      options.hub,
      options.wakeToken,
    );
  } catch (error) {
    cancelWakeInflight(options.stateDir, options.conversationId, inflightToken);
    const raw = error instanceof Error ? error.message : String(error);
    return { ok: false, phase: "throw", detail: scrub(raw), rawReason: raw };
  }
  if (!delivered.ok) {
    cancelWakeInflight(options.stateDir, options.conversationId, inflightToken);
    return { ok: false, phase: "send", detail: scrub(delivered.detail), rawReason: delivered.detail };
  }
  const verification = await verifyWakeDelivery({
    conversationId: options.conversationId,
    wakeToken: options.wakeToken,
    baseline,
    agyDataDir: options.appDataDir,
    verifyDelivery: shouldVerify ? options.verifyDelivery : false,
    timeoutMs: options.verifyTimeoutMs,
    pollMs: options.verifyPollMs,
    readStepHead: options.readStepHead,
  });
  if (!verification.verified) {
    cancelWakeInflight(options.stateDir, options.conversationId, inflightToken);
    return {
      ok: false,
      phase: "verify",
      detail: scrub(`delivery unverified: ${verification.reason}`),
      rawReason: verification.reason,
    };
  }
  return { ok: true, verification };
}

/**
 * Explicitly report deferred completion(s) to the brain and confirm them.
 * Confirmation only happens after a verified delivery.
 */
export async function reportPendingCompletions(options: {
  stateDir: string;
  conversationId: string | null;
  id?: string | null;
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
  onlyUnheld?: boolean;
}): Promise<{
  ok: boolean;
  reported: PendingCompletion[];
  detail: string;
  busy?: boolean;
}> {
  const conversationId = options.conversationId;
  if (!conversationId) {
    return { ok: false, reported: [], detail: "no active conversation" };
  }
  const id = options.id ?? options.jobId ?? null;
  const hasExplicitIds = Array.isArray(options.ids);
  const targetIds = new Set(
    (hasExplicitIds ? options.ids! : [])
      .map((value) => String(value ?? "").trim())
      .filter(Boolean),
  );
  let items = listPendingCompletions(options.stateDir, conversationId);
  if (id || hasExplicitIds) {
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

  let deliveredIds = items.map((item) => item.id);
  const { appDataDir, daemonDir, presenceDir, env, nowSec } = resolveWakeRuntime(options);
  const extraScrubSecrets = [env.ANTIGRAVITY_CSRF_TOKEN, process.env.ANTIGRAVITY_CSRF_TOKEN];
  const originLs = options.resolveTarget
    ? []
    : captureOriginLs({ env, conversationId, daemonDir, agyDataDir: appDataDir });
  const { resolution, error: resolveError } = await resolveWakeTargetHub({
    conversationId,
    daemonDir,
    presenceDir,
    originLs,
    resolveTarget: options.resolveTarget,
    isPidAlive: options.isPidAlive,
    lockOwnerResolver: options.lockOwnerResolver,
    nowSec,
  });
  if (resolveError !== null) {
    return { ok: false, reported: [], detail: scrubWakeDetail(resolveError, extraScrubSecrets) };
  }
  if (!resolution.hub) {
    return {
      ok: false,
      reported: [],
      detail: `no owner language server hub (${resolution.reason})`,
    };
  }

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

  if (options.onlyUnheld === true) {
    const initialIds = new Set(deliveredIds);
    items = listPendingCompletions(options.stateDir, conversationId).filter(
      (item) => initialIds.has(item.id) && item.hold_manual !== true,
    );
    deliveredIds = items.map((item) => item.id);
    if (deliveredIds.length === 0) {
      cancelWakeInflight(options.stateDir, conversationId, inflightToken);
      return { ok: true, reported: [], detail: "every item was held or dismissed before delivery" };
    }
  }

  const wakeToken = createWakeToken();
  const message = `${items.map((item) => item.message).filter(Boolean).join("\n\n")}\n[wake:${wakeToken}]`;
  const deliver =
    options.deliver ??
    ((conversation: string, text: string, hub?: LsHubInfo | null) =>
      sendWake(conversation, text, { hub }));

  const outcome = await deliverAndVerifyWake({
    stateDir: options.stateDir,
    appDataDir,
    conversationId,
    message,
    wakeToken,
    hub: resolution.hub,
    deliver,
    nowSec,
    inflightToken,
    verifyDelivery: options.verifyDelivery,
    verifyTimeoutMs: options.verifyTimeoutMs,
    verifyPollMs: options.verifyPollMs,
    readStepHead: options.readStepHead,
    extraScrubSecrets,
  });
  if (!outcome.ok) {
    return { ok: false, reported: [], detail: outcome.detail };
  }

  let confirmIds = deliveredIds;
  if (options.onlyUnheld === true) {
    const fresh = new Map(
      listPendingCompletions(options.stateDir, conversationId).map((item) => [item.id, item]),
    );
    confirmIds = deliveredIds.filter((itemId) => {
      const entry = fresh.get(itemId);
      return entry !== undefined && entry.hold_manual !== true;
    });
  }
  if (confirmIds.length === 0) {
    return { ok: true, reported: [], detail: "delivered; every item was held or dismissed meanwhile" };
  }
  const confirmed = confirmPendingCompletions(options.stateDir, {
    conversationId,
    ids: confirmIds,
    confirmedBy: "reported",
    nowSec,
  });
  return { ok: true, reported: confirmed, detail: "reported" };
}
