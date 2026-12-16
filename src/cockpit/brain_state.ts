// Live Main Brain activity detection for the cockpit.
//
// AGY exposes no single "is the Main Brain working?" flag. A chat turn with no
// delegated jobs can still be actively streaming, so this module combines three
// independent signals:
//
//   A. Hook lifecycle: `PreInvocation` writes `running`, `Stop` writes `idle` to
//      `<stateDir>/brain_state.json` (small, atomic, never blocks the hook).
//   B. The official Antigravity Language Server RPC
//      `ConversationService/GetConversation` (authoritative when reachable).
//   C. Transcript freshness: a trailing `USER_INPUT` row or a pending tool call
//      in `transcript.jsonl` means the model still owes a response.
//
// All failures are silent: the detector must never break a cockpit poll.

import * as fs from "node:fs";
import * as path from "node:path";

import { resolveStateDir } from "../shared/constants";
import {
  listHubs,
  resolveConversationOwnerHub,
  type LsHubInfo,
} from "../adapters/agy/ls_hub";
import { readConversationStepHead } from "../adapters/agy/conversation_store";
import {
  normalizeLoopbackUrl,
  resolveAntigravityDataDir,
} from "../adapters/agy/platform_discovery";
import { loopbackRequest } from "../wake/loopback_http";
import type { BrainActivitySource } from "../../shared/contracts/cockpit";

type Dict = Record<string, any>;

export const BRAIN_STATE_FILE = "brain_state.json";
export const BRAIN_HOOK_FRESH_SEC = 10 * 60;
export const BRAIN_TRANSCRIPT_FRESH_SEC = 180;
export const BRAIN_RPC_TIMEOUT_MS = 400;
export const BRAIN_RPC_CACHE_MS = 1_500;
/** LS may keep reporting RUNNING after a cancelled/stale turn. Kept above a
 * legitimate long reasoning pause (2–4 minutes between DB/transcript writes). */
export const BRAIN_RPC_STALE_SEC = 300;

export type BrainHookStatus = "running" | "idle";
export type { BrainActivitySource };

export interface BrainHookState {
  conversation_id: string;
  status: BrainHookStatus;
  updated_at: number;
}

export interface BrainActivityResult {
  brain_active: boolean;
  source: BrainActivitySource;
  reason: string | null;
}

export interface BrainActivityOptions {
  stateDir?: string | null;
  conversationId?: string | null;
  conversation_id?: string | null;
  /** Antigravity data root (`~/.gemini/antigravity`). */
  antigravityDir?: string | null;
  antigravity_dir?: string | null;
  transcriptPath?: string | null;
  transcript_path?: string | null;
  env?: Record<string, string | undefined>;
  now?: number;
  /** Pre-fetched authoritative RPC verdict (mainly for tests/async callers). */
  rpcResult?: boolean | null;
  /** Antigravity data root used for hub/presence and DB freshness probes. */
  agyDataDir?: string | null;
  agy_data_dir?: string | null;
  daemonDir?: string | null;
  presenceDir?: string | null;
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  isPidAlive?: (pid: number) => boolean;
  /** No local movement for this long downgrades a stale RUN_STATE_RUNNING. */
  rpcStaleSec?: number;
}

interface RpcCacheEntry {
  key: string;
  at: number;
  value: boolean | null;
}

let rpcCache: RpcCacheEntry | null = null;

/** Forget the short-lived RPC cache (tests, or an address/token change). */
export function clearBrainRpcCache(): void {
  rpcCache = null;
}

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asTimestamp(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  // Accept milliseconds or seconds.
  return parsed > 100_000_000_000 ? parsed / 1000 : parsed;
}

function nowSec(options: { now?: number }): number {
  const value = options.now;
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : Date.now() / 1000;
}

/** `<stateDir>/brain_state.json` — the hook's per-conversation activity file. */
export function brainStatePath(stateDir: string): string {
  return path.join(stateDir, BRAIN_STATE_FILE);
}

function readJsonObject(target: string): Dict {
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
    return isDict(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeHookState(
  raw: unknown,
  conversationId: string | null,
): BrainHookState | null {
  if (!isDict(raw)) {
    return null;
  }
  const id = asString(raw.conversation_id ?? raw.conversationId);
  if (!id || (conversationId && id !== conversationId)) {
    return null;
  }
  const statusText = asString(raw.status).toLowerCase();
  if (statusText !== "running" && statusText !== "idle") {
    return null;
  }
  return {
    conversation_id: id,
    status: statusText,
    updated_at: asTimestamp(raw.updated_at ?? raw.updatedAt ?? raw.at),
  };
}

/**
 * Read the hook activity record for one conversation.
 *
 * The canonical shape is `{conversation_id, status, updated_at}`. A
 * `conversations` map is also accepted so multiple open conversations can be
 * tracked without losing each other's state.
 */
export function readBrainHookState(
  stateDir: string,
  conversationId?: string | null,
): BrainHookState | null {
  const id = asString(conversationId) || null;
  const document = readJsonObject(brainStatePath(stateDir));
  const direct = normalizeHookState(document, id);
  if (direct) {
    return direct;
  }
  if (isDict(document.conversations)) {
    if (id && isDict(document.conversations[id])) {
      return normalizeHookState(document.conversations[id], id);
    }
    // No id supplied: the most recently updated conversation wins.
    let latest: BrainHookState | null = null;
    for (const value of Object.values(document.conversations)) {
      const candidate = normalizeHookState(value, null);
      if (candidate && (latest === null || candidate.updated_at > latest.updated_at)) {
        latest = candidate;
      }
    }
    if (latest) {
      return latest;
    }
  }
  // Alternate shape: `{ "<conversationId>": {status, updated_at} }`.
  if (id && isDict(document[id])) {
    const candidate = normalizeHookState(
      { conversation_id: id, ...(document[id] as Dict) },
      id,
    );
    if (candidate) {
      return candidate;
    }
  }
  return null;
}

/**
 * Read every per-conversation hook record currently stored in `brain_state.json`.
 *
 * Supports both the canonical `{ conversation_id, status, updated_at, conversations }`
 * layout and the legacy top-level map shape so callers watching the file on disk
 * see all tracked conversations.
 */
export function readAllBrainHookStates(
  stateDir: string,
): Map<string, BrainHookState> {
  const result = new Map<string, BrainHookState>();
  const document = readJsonObject(brainStatePath(stateDir));
  const recordEntry = (candidate: BrainHookState | null): void => {
    if (!candidate) return;
    const existing = result.get(candidate.conversation_id);
    if (!existing || candidate.updated_at >= existing.updated_at) {
      result.set(candidate.conversation_id, candidate);
    }
  };
  if (isDict(document.conversations)) {
    for (const [key, value] of Object.entries(document.conversations)) {
      if (isDict(value)) {
        recordEntry(normalizeHookState({ conversation_id: key, ...value }, null));
      }
    }
  }
  recordEntry(normalizeHookState(document, null));
  for (const [key, value] of Object.entries(document)) {
    if (
      key === "version" ||
      key === "conversation_id" ||
      key === "conversationId" ||
      key === "status" ||
      key === "updated_at" ||
      key === "updatedAt" ||
      key === "at" ||
      key === "conversations"
    ) {
      continue;
    }
    if (isDict(value)) {
      recordEntry(normalizeHookState({ conversation_id: key, ...value }, null));
    }
  }
  return result;
}

/**
 * Atomically record hook activity. Never throws: hooks must fail open.
 *
 * The top-level fields are kept for easy inspection; `conversations` preserves
 * a second open conversation's state when both panels poll the same plugin.
 */
export function writeBrainHookState(
  stateDir: string,
  conversationId: string,
  status: BrainHookStatus,
  now?: number,
): boolean {
  const id = asString(conversationId);
  if (!id) {
    return false;
  }
  const target = brainStatePath(stateDir);
  const updatedAt =
    typeof now === "number" && Number.isFinite(now) ? now : Date.now() / 1000;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const existing = readJsonObject(target);
    const conversations = isDict(existing.conversations)
      ? { ...existing.conversations }
      : {};
    const record: BrainHookState = {
      conversation_id: id,
      status,
      updated_at: updatedAt,
    };
    conversations[id] = record;
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({ version: 1, ...record, conversations })}\n`,
      { mode: 0o600 },
    );
    fs.renameSync(tmp, target);
    return true;
  } catch {
    return false;
  }
}

export function recordBrainRunning(
  stateDir: string,
  conversationId: string,
  now?: number,
): boolean {
  return writeBrainHookState(stateDir, conversationId, "running", now);
}

export function recordBrainIdle(
  stateDir: string,
  conversationId: string,
  now?: number,
): boolean {
  return writeBrainHookState(stateDir, conversationId, "idle", now);
}

export interface TranscriptTail {
  last: Dict | null;
  mtime: number;
  age_sec: number;
  pending: boolean;
  reason: string | null;
}

function defaultTranscriptPath(
  conversationId: string,
  antigravityDir: string,
): string {
  return path.join(
    antigravityDir,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

/**
 * Read the final parsed entry of a transcript plus its mtime.
 *
 * Transcripts can be several MB, so only the tail is read. A malformed last
 * line is skipped in favour of the previous valid JSON row.
 */
export function readTranscriptTail(
  transcriptPath: string,
  now?: number,
  maxBytes = 256 * 1024,
): TranscriptTail {
  const fallbackNow = typeof now === "number" && Number.isFinite(now) ? now : Date.now() / 1000;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return { last: null, mtime: 0, age_sec: Number.POSITIVE_INFINITY, pending: false, reason: null };
  }
  const mtime = stat.mtimeMs / 1000;
  let content = "";
  try {
    const start = Math.max(0, stat.size - Math.max(1024, maxBytes));
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buffer = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      content = buffer.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { last: null, mtime, age_sec: fallbackNow - mtime, pending: false, reason: null };
  }
  const lines = content.split(/\r?\n/);
  let last: Dict | null = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (isDict(parsed)) {
        last = parsed;
        break;
      }
    } catch {
      // A partially-written trailing line: keep scanning backwards.
    }
  }
  const evaluation = evaluateTranscriptEntry(last);
  return {
    last,
    mtime,
    age_sec: fallbackNow - mtime,
    pending: evaluation.pending,
    reason: evaluation.reason,
  };
}

function transciptType(entry: Dict): string {
  const value = entry.type ?? entry.step_type ?? entry.stepType;
  return asString(value).toUpperCase();
}

function evaluateTranscriptEntry(entry: Dict | null): {
  pending: boolean;
  reason: string | null;
} {
  if (!entry) {
    return { pending: false, reason: null };
  }
  const type = transciptType(entry);
  if (type === "USER_INPUT") {
    return { pending: true, reason: "USER_INPUT" };
  }
  const status = asString(entry.status).toUpperCase();
  if (["RUNNING", "IN_PROGRESS", "INPROGRESS", "PENDING", "STARTING"].includes(status)) {
    return { pending: true, reason: `${type || "STEP"}:${status}` };
  }
  // A final PLANNER_RESPONSE with tool calls has not received its tool result
  // yet (the result would be appended as a later row).
  if (type === "PLANNER_RESPONSE") {
    const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
    if (calls.length > 0) {
      return { pending: true, reason: "PENDING_TOOL_CALL" };
    }
  }
  // Some AGY builds use a dedicated tool-call row. A row without an embedded
  // result means the tool is still running.
  if (type === "TOOL_CALL" || type === "TOOL_USE" || type === "TOOLCALL") {
    if (entry.result === undefined && entry.result_text === undefined) {
      return { pending: true, reason: "PENDING_TOOL_CALL" };
    }
  }
  return { pending: false, reason: null };
}

function resolveTranscript(
  options: BrainActivityOptions,
  conversationId: string,
): { tail: TranscriptTail | null } {
  const explicit = asString(options.transcriptPath ?? options.transcript_path);
  const antigravityDir = asString(
    options.antigravityDir ?? options.antigravity_dir,
  );
  let target = explicit;
  if (!target && conversationId) {
    const root = antigravityDir || resolveAntigravityDataDir();
    target = defaultTranscriptPath(conversationId, root);
  }
  if (!target) {
    return { tail: null };
  }
  return {
    tail: readTranscriptTail(target, nowSec(options)),
  };
}

/** Normalize the LS address (accepts a bare host:port or a full http URL). */
function rpcUrl(address: string): string {
  const trimmed = normalizeLoopbackUrl(address).replace(/\/+$/, "");
  const base = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return `${base}/product.v1.ConversationService/GetConversation`;
}

function dataDirFor(options: BrainActivityOptions): string {
  return (
    asString(
      options.agyDataDir ??
        options.agy_data_dir ??
        options.antigravityDir ??
        options.antigravity_dir,
    ) ||
    resolveAntigravityDataDir()
  );
}

function rpcConfig(
  env: Record<string, string | undefined>,
  conversationId: string,
  options: BrainActivityOptions,
): { url: string; token: string; key: string } | null {
  const address = asString(env.ANTIGRAVITY_LS_ADDRESS);
  const token = asString(env.ANTIGRAVITY_CSRF_TOKEN);
  const agyDataDir = dataDirFor(options);
  const discovery = {
    daemonDir:
      asString(options.daemonDir) || path.join(agyDataDir, "daemon"),
    presenceDir:
      asString(options.presenceDir) || path.join(agyDataDir, "presence"),
    agyDataDir,
    isPidAlive: options.isPidAlive,
    lockOwnerResolver: options.lockOwnerResolver,
  };
  // Owner-first: a conversation's presence lock identifies the one LS that may
  // answer. Querying a different hub can show another window's stale run state.
  const owner = conversationId
    ? resolveConversationOwnerHub(conversationId, discovery)
    : { hub: null, lockedByLiveHub: false, defer: false };
  let hub: LsHubInfo | null = owner.hub;
  // An indeterminate/unprovable owner is a hard no: do not fall through to a
  // single visible hub, which may belong to a different window.
  if (owner.defer) return null;
  if (!hub && !owner.lockedByLiveHub && conversationId) {
    // No lock: a single live hub is unambiguous. Multiple hubs are not.
    const hubs = listHubs(discovery);
    if (hubs.length === 1) hub = hubs[0];
  }
  if (hub) {
    const hubAddress = `http://127.0.0.1:${hub.httpPort}`;
    return {
      url: rpcUrl(hubAddress),
      token: hub.csrfToken,
      key: `${hubAddress}|${hub.csrfToken}`,
    };
  }
  // A live lock owner whose descriptor is missing, or an unreadable presence
  // lock with several live hubs, is a hard no: never fall back to an arbitrary
  // hub. With no owner, host env is this window's own LS.
  if (owner.defer || owner.lockedByLiveHub) return null;
  if (!address || !token) {
    return null;
  }
  return { url: rpcUrl(address), token, key: `${address}|${token}` };
}

function runStateFromPayload(payload: unknown): boolean | null {
  if (!isDict(payload)) {
    return null;
  }
  const runState = asString(payload.state?.runState ?? payload.runState ?? payload.state);
  if (runState === "RUN_STATE_RUNNING") {
    return true;
  }
  if (runState === "RUN_STATE_IDLE") {
    return false;
  }
  return null;
}

function cacheRpc(key: string, value: boolean | null, nowMs: number): void {
  rpcCache = { key, at: nowMs, value };
}

function cachedRpc(key: string, nowMs: number): boolean | null | undefined {
  if (!rpcCache || rpcCache.key !== key) {
    return undefined;
  }
  if (nowMs - rpcCache.at > BRAIN_RPC_CACHE_MS) {
    return undefined;
  }
  return rpcCache.value;
}

/**
 * Source B: query the official Language Server RPC.
 *
 * Returns `true`/`false` for an authoritative run state, or `null` when the
 * environment is absent, the request fails, or the response is unrecognized.
 * Successful/negative results are cached for 1.5s to keep polling cheap.
 */
export async function queryConversationRunState(
  conversationId: string | null | undefined,
  options: BrainActivityOptions = {},
): Promise<boolean | null> {
  if (options.rpcResult !== undefined) {
    return options.rpcResult;
  }
  const id = asString(conversationId);
  const env = options.env ?? process.env;
  const config = rpcConfig(env, id, options);
  if (!id || !config) {
    return null;
  }
  const nowMs = Date.now();
  const cached = cachedRpc(`${config.key}|${id}`, nowMs);
  if (cached !== undefined) {
    return cached;
  }
  let result: boolean | null = null;
  try {
    const response = await loopbackRequest(config.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": config.token,
      },
      body: JSON.stringify({ conversationId: id }),
      timeoutMs: BRAIN_RPC_TIMEOUT_MS,
      signal:
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(BRAIN_RPC_TIMEOUT_MS)
          : undefined,
    });
    if (response.ok) {
      result = runStateFromPayload(await response.json().catch(() => null));
    }
  } catch {
    result = null;
  }
  cacheRpc(`${config.key}|${id}`, result, Date.now());
  return result;
}

function hookVerdict(
  stateDir: string | null,
  conversationId: string,
  transcript: TranscriptTail | null,
  now: number,
): { status: BrainHookStatus; reason: string; updated_at: number } | null {
  if (!stateDir) {
    return null;
  }
  const hook = readBrainHookState(stateDir, conversationId);
  if (!hook || hook.conversation_id !== conversationId) {
    return null;
  }
  const age = now - hook.updated_at;
  if (!Number.isFinite(hook.updated_at) || age < -5) {
    return null;
  }
  const transcriptAge = transcript?.age_sec ?? Number.POSITIVE_INFINITY;
  if (hook.status === "running") {
    // A killed AGY can leave `running` behind forever. Expire it after 10
    // minutes unless the transcript has moved more recently.
    if (age > BRAIN_HOOK_FRESH_SEC && transcriptAge > BRAIN_HOOK_FRESH_SEC) {
      return null;
    }
    // A fresh hook can race its own completion: PreInvocation writes `running`
    // just before the transcript receives the final model row. If a newer,
    // non-pending transcript row exists, let transcript/idle resolution win
    // instead of reporting stale work.
    if (transcript && transcript.mtime > hook.updated_at + 1 && !transcript.pending) {
      return null;
    }
    return { status: "running", reason: "hook:PreInvocation", updated_at: hook.updated_at };
  }
  // Stop is authoritative unless a newer transcript row arrived after it (the
  // user started another turn and PreInvocation has not fired yet).
  if (transcript && transcript.mtime > hook.updated_at + 1) {
    return null;
  }
  return { status: "idle", reason: "hook:Stop", updated_at: hook.updated_at };
}

function finish(
  brainActive: boolean,
  source: BrainActivitySource,
  reason: string | null,
): BrainActivityResult {
  return { brain_active: brainActive, source, reason };
}

function localBrainSignals(
  options: BrainActivityOptions,
  conversationId: string,
  now: number,
  stateDir: string,
  transcript: TranscriptTail | null,
): {
  result: BrainActivityResult;
  hook: { status: BrainHookStatus; reason: string; updated_at: number } | null;
  lastActivity: number;
  hasLocal: boolean;
} {
  const hook = hookVerdict(stateDir, conversationId, transcript, now);
  const head = readConversationStepHead(conversationId, {
    agyDataDir: dataDirFor(options),
  });
  const lastActivity = Math.max(
    transcript?.mtime ?? 0,
    head.db.activityAt,
    head.transcript.mtime,
    hook?.updated_at ?? 0,
  );
  const hasLocal =
    Boolean(transcript) || head.db.available || head.transcript.available || hook !== null;
  if (hook?.status === "running") {
    return {
      result: finish(true, "hook", hook.reason),
      hook,
      lastActivity,
      hasLocal,
    };
  }
  if (hook?.status === "idle") {
    return {
      result: finish(false, "hook", hook.reason),
      hook,
      lastActivity,
      hasLocal,
    };
  }
  if (transcript && transcript.pending && transcript.age_sec <= BRAIN_TRANSCRIPT_FRESH_SEC) {
    return {
      result: finish(true, "transcript", transcript.reason ?? "transcript_pending"),
      hook,
      lastActivity,
      hasLocal,
    };
  }
  if (transcript) {
    return {
      result: finish(
        false,
        "transcript",
        transcript.age_sec > BRAIN_TRANSCRIPT_FRESH_SEC
          ? "transcript_stale"
          : "transcript_idle",
      ),
      hook,
      lastActivity,
      hasLocal,
    };
  }
  return { result: finish(false, "none", "no_signal"), hook, lastActivity, hasLocal };
}

function detectFromSyncSources(
  options: BrainActivityOptions,
  rpcResult: boolean | null,
  now: number,
): BrainActivityResult {
  const env = options.env ?? process.env;
  const conversationId = asString(
    options.conversationId ?? options.conversation_id,
  );
  const stateDir = asString(options.stateDir) || resolveStateDir(env);
  if (!conversationId) {
    return rpcResult
      ? finish(true, "ls_rpc", "RUN_STATE_RUNNING")
      : rpcResult === false
        ? finish(false, "ls_rpc", "RUN_STATE_IDLE")
        : finish(false, "none", "no_conversation");
  }
  const transcript = resolveTranscript(options, conversationId).tail;
  const local = localBrainSignals(
    options,
    conversationId,
    now,
    stateDir,
    transcript,
  );
  if (rpcResult === false) {
    return finish(false, "ls_rpc", "RUN_STATE_IDLE");
  }
  if (rpcResult === true) {
    // LS RPC can keep reporting RUNNING after a cancelled/stuck turn. Only
    // trust it while some local source (hook/transcript/DB) is still moving.
    if (local.result.brain_active) {
      return finish(true, "ls_rpc", "RUN_STATE_RUNNING");
    }
    const staleSec = Math.max(
      1,
      Number(options.rpcStaleSec) > 0
        ? Number(options.rpcStaleSec)
        : BRAIN_RPC_STALE_SEC,
    );
    if (local.hasLocal && now - local.lastActivity > staleSec) {
      return finish(false, "ls_rpc", "rpc_stale");
    }
    return finish(true, "ls_rpc", "RUN_STATE_RUNNING");
  }
  return local.result;
}

/**
 * Async detector used by async callers: tries the RPC first, then the hook,
 * then transcript freshness. Never throws.
 */
export async function detectBrainActivity(
  options: BrainActivityOptions = {},
): Promise<BrainActivityResult> {
  const now = nowSec(options);
  const conversationId = asString(
    options.conversationId ?? options.conversation_id,
  );
  const env = options.env ?? process.env;
  let rpcResult: boolean | null = null;
  try {
    rpcResult = await queryConversationRunState(conversationId, options);
  } catch {
    rpcResult = null;
  }
  return detectFromSyncSources(options, rpcResult, now);
}

/**
 * Synchronous payload helper for the cockpit builder.
 *
 * It never performs I/O: the Daemon supplies the authoritative verdict from
 * `AgyHostAdapter.getBrainState()`, and hook/transcript freshness remains the
 * non-blocking local fallback.
 */
export function detectBrainActivitySync(
  options: BrainActivityOptions = {},
): BrainActivityResult {
  const now = nowSec(options);
  return detectFromSyncSources(options, options.rpcResult ?? null, now);
}
