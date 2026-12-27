// Shared wake runtime helpers, delivery verification, owner-hub resolution,
// canonical deliver+verify pipeline, and explicit pending-completion reporting.

import * as path from "node:path";

import {
  createHostAdapter,
  resolveContextualHostAdapter,
  type HostAdapterRegistry,
} from "../adapters";
import {
  conversationHeadAdvanced,
  emptyConversationStepHead,
  getHostCapabilities,
  normalizeHub,
  scrubGenericWakeDetail,
  type ConversationStepHead,
  type HostAdapter,
  type HubTargetResolution,
  type LsHubInfo,
  type LsHubInput,
  type OriginLs,
  type WakeSendResult,
} from "../adapters/types";
import { readConversationState } from "../shared/conversation_state";
import {
  confirmPendingCompletions,
  listPendingCompletions,
  type PendingCompletion,
} from "./pending_completions";
import {
  beginWakeInflight,
  cancelWakeInflight,
  claimWakeInflight,
} from "../shared/panel_session";
import { readSessionOrchestrationState } from "../shared/session_orchestration";
import type { ProcessIdentityStatus } from "../shared/process_identity";
import type { InterjectedWakeMode } from "../shared/settings";
import { resolveStateDir, type JobSnapshot } from "./snapshot";
import {
  createWakeToken,
  WAKE_VERIFY_POLL_MS,
  WAKE_VERIFY_POLL_SCHEDULE_MS,
  WAKE_VERIFY_TIMEOUT_MS,
} from "./delivery_state";

export type SendResult = WakeSendResult;

export const WAKE_GROUP_CONCURRENCY = 4;

export type WakeTargetResolver = (
  conversationId: string,
  context: {
    originLs: OriginLs[];
    jobs: JobSnapshot[];
    env?: Record<string, string | undefined>;
  },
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
  /** Optional multi-host adapter registry for per-conversation wake routing. */
  registry?: HostAdapterRegistry;
  idleGraceSec?: number;
  idleDebounceSec?: number;
  idleDebounceMs?: number;
  batchSettleMaxSec?: number;
  wakeCoalesceSec?: number;
  /** Daemon cold-start epoch (seconds) used for the startup wake readiness gate. */
  daemonStartedAtSec?: number;
  /** Bounded fallback grace window (seconds) before waking without MCP ready signal; defaults to 0 in direct ticks. */
  startupGraceSec?: number;
  /** Settle delay (seconds) after MCP signals readiness before allowing wakes. */
  mcpSettleSec?: number;
  /** Returns epoch seconds when MCP signaled readiness, or null if not yet ready. */
  getMcpReadyAtSec?: () => number | null;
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
    options: { hostDataDir: string },
  ) => ConversationStepHead;
  isPidAlive?: (pid: number) => boolean;
  verifyIdentity?: (
    pid: number,
    expectedToken: string | null | undefined,
    opts?: { bypassCache?: boolean },
  ) => ProcessIdentityStatus;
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

/**
 * Resolve the host adapter for wake operations:
 * - Explicit `options.adapter` always wins.
 * - Explicit `BRAWN_HOST` always wins via `getDefaultHostAdapter(env)`.
 * - Otherwise probe `env`; when no host env is present (e.g. CI unit tests),
 *   an explicitly supplied AGY data dir selects the AGY adapter.
 */
export function resolveWakeAdapter(options: {
  adapter?: HostAdapter;
  env?: Record<string, string | undefined>;
  appDataDir?: string | null;
  hostDataDir?: string | null;
  antigravityDir?: string | null;
  daemonDir?: string | null;
  presenceDir?: string | null;
}): HostAdapter {
  if (options.adapter) return options.adapter;
  return resolveContextualHostAdapter({
    env: options.env ?? process.env,
    explicitHostDir:
      options.appDataDir ||
      options.hostDataDir ||
      options.antigravityDir ||
      options.daemonDir ||
      options.presenceDir ||
      null,
  });
}

/**
 * Resolve the host adapter for one conversation/job group.
 *
 * Precedence:
 * 1. Explicit `originHost` from the job's `meta.origin_host`
 * 2. Persisted `host_id` in `conversation_states` for `conversationId`
 * 3. Default wake adapter (`resolveWakeAdapter(options)`)
 *
 * Returns `{ adapter, explicitHostId }` where `explicitHostId` is non-null when
 * the conversation/job explicitly declared its originating host.
 */
export function resolveConversationWakeAdapter(options: {
  conversationId?: string | null;
  originHost?: string | null;
  stateDir?: string;
  adapter?: HostAdapter;
  registry?: HostAdapterRegistry;
  env?: Record<string, string | undefined>;
  appDataDir?: string | null;
  daemonDir?: string | null;
  presenceDir?: string | null;
}): { adapter: HostAdapter; explicitHostId: string | null } {
  const fromJob =
    typeof options.originHost === "string" && options.originHost.trim()
      ? options.originHost.trim().toLowerCase()
      : null;
  let fromState: string | null = null;
  if (!fromJob && options.conversationId && options.stateDir) {
    const state = readConversationState(options.conversationId, options.stateDir);
    if (typeof state.host_id === "string" && state.host_id.trim()) {
      fromState = state.host_id.trim().toLowerCase();
    }
  }
  const explicitHostId = fromJob ?? fromState;
  if (explicitHostId) {
    const fromRegistry = options.registry?.get(explicitHostId);
    if (fromRegistry) return { adapter: fromRegistry, explicitHostId };
    if (options.adapter && options.adapter.name === explicitHostId) {
      return { adapter: options.adapter, explicitHostId };
    }
    if (
      explicitHostId === "agy" ||
      explicitHostId === "codex" ||
      explicitHostId === "generic"
    ) {
      return {
        adapter: createHostAdapter({
          host: explicitHostId,
          env: options.env ?? process.env,
          stateDir: options.stateDir,
        }),
        explicitHostId,
      };
    }
  }
  return { adapter: resolveWakeAdapter(options), explicitHostId: null };
}

/** Resolve the standard wake state/appData/daemon/presence paths and clock once. */
export function resolveWakeRuntime(options: {
  stateDir?: string;
  appDataDir?: string;
  daemonDir?: string;
  presenceDir?: string;
  env?: Record<string, string | undefined>;
  adapter?: HostAdapter;
  now?: () => number;
  nowSec?: number;
}): WakeRuntimePaths {
  const env = options.env ?? process.env;
  const hostAdapter = resolveWakeAdapter(options);
  const appDataDir = options.appDataDir ?? hostAdapter.resolveDataDir?.({ env }) ?? "";
  return {
    stateDir: options.stateDir ?? resolveStateDir(),
    appDataDir,
    daemonDir: options.daemonDir ?? (appDataDir ? path.join(appDataDir, "daemon") : ""),
    presenceDir: options.presenceDir ?? (appDataDir ? path.join(appDataDir, "presence") : ""),
    env,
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

/** Resolve the owner hub for a conversation using either an override or host discovery. */
export async function resolveWakeTargetHub(options: {
  conversationId: string;
  daemonDir: string;
  presenceDir: string;
  originLs: OriginLs | OriginLs[] | null;
  jobs?: JobSnapshot[];
  adapter?: HostAdapter;
  resolveTarget?: WakeTargetResolver;
  env?: Record<string, string | undefined>;
  isPidAlive?: (pid: number) => boolean;
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  nowSec: number;
}): Promise<{ resolution: HubTargetResolution; error: string | null }> {
  const hostAdapter = resolveWakeAdapter(options);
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
            ...(options.env !== undefined ? { env: options.env } : {}),
          }),
        )
      : hostAdapter.resolveWakeTarget
        ? await hostAdapter.resolveWakeTarget(options.conversationId, {
            daemonDir: options.daemonDir,
            presenceDir: options.presenceDir,
            originLs: options.originLs,
            ...(options.env !== undefined ? { env: options.env } : {}),
            isPidAlive: options.isPidAlive,
            lockOwnerResolver: options.lockOwnerResolver,
            now: () => options.nowSec,
          })
        : normalizeTargetResolution(null);
    return { resolution, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const fallback = normalizeTargetResolution(null);
    fallback.detail = message;
    return { resolution: fallback, error: message };
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** Poll the conversation for a step-head advance or the correlation marker. */
export async function verifyWakeDelivery(options: {
  conversationId: string;
  wakeToken: string;
  baseline: ConversationStepHead;
  hostDataDir: string;
  adapter?: HostAdapter;
  timeoutMs?: number;
  pollMs?: number;
  verifyDelivery?: boolean;
  readStepHead?: NotifierOptions["readStepHead"];
  readMarker?: (token: string) => boolean | Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}): Promise<WakeVerificationResult> {
  const started = Date.now();
  if (options.verifyDelivery === false) {
    return { verified: true, reason: "verification_disabled", waited_ms: 0 };
  }
  const hostAdapter = resolveWakeAdapter(options);
  const readHead = (): ConversationStepHead =>
    options.readStepHead?.(options.conversationId, { hostDataDir: options.hostDataDir }) ??
    hostAdapter.readConversationStepHead?.(options.conversationId, { hostDataDir: options.hostDataDir }) ??
    emptyConversationStepHead(options.conversationId);
  const markerSeen = async (): Promise<boolean> => {
    if (options.readMarker) return Boolean(await options.readMarker(options.wakeToken));
    if (!hostAdapter.verifyWakeDelivery) return false;
    const verdict = await hostAdapter.verifyWakeDelivery({
      conversationId: options.conversationId,
      wakeToken: options.wakeToken,
      dataDir: options.hostDataDir,
    });
    return verdict.verified;
  };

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
    if (await markerSeen()) {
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
  adapter?: HostAdapter;
  inflightToken?: string | null;
  shouldVerify?: boolean;
  verifyDelivery?: boolean;
  verifyTimeoutMs?: number;
  verifyPollMs?: number;
  readStepHead?: NotifierOptions["readStepHead"];
  extraScrubSecrets?: Array<string | null | undefined>;
}): Promise<DeliverAndVerifyOutcome> {
  const hostAdapter = resolveWakeAdapter(options);
  const secrets = [options.hub?.csrfToken, ...(options.extraScrubSecrets ?? [])];
  const scrub = (value: string): string =>
    (hostAdapter.scrubWakeDetail ?? scrubGenericWakeDetail)(value, secrets);
  const shouldVerify = options.shouldVerify !== false;
  const baseline = shouldVerify
    ? options.readStepHead?.(options.conversationId, { hostDataDir: options.appDataDir }) ??
      hostAdapter.readConversationStepHead?.(options.conversationId, { hostDataDir: options.appDataDir }) ??
      emptyConversationStepHead(options.conversationId)
    : emptyConversationStepHead(options.conversationId);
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
    hostDataDir: options.appDataDir,
    adapter: hostAdapter,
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
  adapter?: HostAdapter;
  registry?: HostAdapterRegistry;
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
  const resolvedConv = resolveConversationWakeAdapter({
    conversationId,
    stateDir: options.stateDir,
    adapter: options.adapter,
    registry: options.registry,
    env: options.env,
    appDataDir: options.appDataDir,
    daemonDir: options.daemonDir,
    presenceDir: options.presenceDir,
  });
  const hostAdapter = resolvedConv.adapter;
  if (
    resolvedConv.explicitHostId !== null &&
    !getHostCapabilities(hostAdapter).supportsNativeWake
  ) {
    return { ok: false, reported: [], detail: "native_wake_unsupported" };
  }
  const { appDataDir, daemonDir, presenceDir, env, nowSec } = resolveWakeRuntime({
    ...options,
    adapter: hostAdapter,
  });
  const extraScrubSecrets = hostAdapter.resolveSecretEnvValues?.(env) ?? [];
  const originLs = options.resolveTarget
    ? []
    : (hostAdapter.captureOriginContext?.({
        env,
        conversationId,
        daemonDir,
        hostDataDir: appDataDir,
      }) ?? null);
  const { resolution, error: resolveError } = await resolveWakeTargetHub({
    conversationId,
    daemonDir,
    presenceDir,
    originLs,
    adapter: hostAdapter,
    resolveTarget: options.resolveTarget,
    env: options.env,
    isPidAlive: options.isPidAlive,
    lockOwnerResolver: options.lockOwnerResolver,
    nowSec,
  });
  if (resolveError !== null) {
    const scrub = hostAdapter.scrubWakeDetail ?? scrubGenericWakeDetail;
    return { ok: false, reported: [], detail: scrub(resolveError, extraScrubSecrets) };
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
      hostAdapter.sendWakeToHub
        ? hostAdapter.sendWakeToHub(conversation, text, { hub })
        : Promise.resolve({ ok: false, detail: "unsupported_host" }));

  const outcome = await deliverAndVerifyWake({
    stateDir: options.stateDir,
    appDataDir,
    conversationId,
    message,
    wakeToken,
    hub: resolution.hub,
    deliver,
    nowSec,
    adapter: hostAdapter,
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
