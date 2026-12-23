// Live Main Brain activity detection for the cockpit.
//
// Combines three signals:
//   A. Hook lifecycle (`<stateDir>/brain_state.json`: `running` / `idle`)
//   B. Host run-state RPC (authoritative, queried via `HostAdapter`)
//   C. Transcript tail freshness (trailing `USER_INPUT` or pending tool call)

import * as fs from "node:fs";
import * as path from "node:path";

import { createHostAdapter, getDefaultHostAdapter } from "../adapters";
import {
  BRAIN_RPC_CACHE_MS,
  BRAIN_RPC_TIMEOUT_MS,
  emptyConversationStepHead,
  type ConversationRunStateQueryOptions,
  type HostAdapter,
} from "../adapters/types";
import { resolveStateDir } from "../shared/constants";
import { asString, atomicWriteText, isDict, readBoundedTail } from "../shared/utils";
import type { BrainActivitySource } from "../../shared/contracts/cockpit";

type Dict = Record<string, any>;

export const BRAIN_STATE_FILE = "brain_state.json";
export const BRAIN_HOOK_FRESH_SEC = 10 * 60;
export const BRAIN_TRANSCRIPT_FRESH_SEC = 180;
/** LS may keep reporting RUNNING after a cancelled/stale turn. Kept above a
 * legitimate long reasoning pause (2–4 minutes between DB/transcript writes). */
export const BRAIN_RPC_STALE_SEC = 300;

export { BRAIN_RPC_CACHE_MS, BRAIN_RPC_TIMEOUT_MS };

function resolveBrainAdapter(options: {
  adapter?: HostAdapter;
  env?: Record<string, string | undefined>;
  agyDataDir?: string | null;
  agy_data_dir?: string | null;
  antigravityDir?: string | null;
  antigravity_dir?: string | null;
  daemonDir?: string | null;
  presenceDir?: string | null;
}): HostAdapter {
  if (options.adapter) return options.adapter;
  const env = options.env ?? process.env;
  const resolved = getDefaultHostAdapter(env);
  if (resolved.name !== "generic") return resolved;
  if (String(env.BRAWN_HOST ?? "").trim()) return resolved;
  const hasExplicitHostDir = Boolean(
    options.agyDataDir ||
      options.agy_data_dir ||
      options.antigravityDir ||
      options.antigravity_dir ||
      options.daemonDir ||
      options.presenceDir,
  );
  return hasExplicitHostDir ? createHostAdapter({ host: "agy", env }) : resolved;
}

/** Clear any short-lived host run-state RPC cache. */
export function clearBrainRpcCache(adapter?: HostAdapter): void {
  if (adapter) {
    adapter.clearBrainRpcCache?.();
    return;
  }
  const active = getDefaultHostAdapter();
  active.clearBrainRpcCache?.();
  if (active.name !== "agy") {
    createHostAdapter({ host: "agy" }).clearBrainRpcCache?.();
  }
}

/** Query the host's authoritative conversation run state (true=running, false=idle, null=unknown). */
export function queryConversationRunState(
  conversationId: string | null | undefined,
  options: ConversationRunStateQueryOptions & { adapter?: HostAdapter } = {},
): Promise<boolean | null> {
  const adapter = resolveBrainAdapter(options);
  if (!adapter.queryConversationRunState) {
    return Promise.resolve(options.rpcResult ?? null);
  }
  return adapter.queryConversationRunState(conversationId, options);
}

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
  /** Optional host adapter override; defaults to the shared default adapter. */
  adapter?: HostAdapter;
}

export interface TranscriptTail {
  last: Dict | null;
  mtime: number;
  age_sec: number;
  pending: boolean;
  reason: string | null;
}

const LEGACY_TOP_KEYS = new Set([
  "version",
  "conversation_id",
  "conversationId",
  "status",
  "updated_at",
  "updatedAt",
  "at",
  "conversations",
]);
const PENDING_STEP_STATUSES = new Set([
  "RUNNING",
  "IN_PROGRESS",
  "INPROGRESS",
  "PENDING",
  "STARTING",
]);

function asTimestamp(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return parsed > 100_000_000_000 ? parsed / 1000 : parsed;
}

function nowSec(options: { now?: number }): number {
  return typeof options.now === "number" && Number.isFinite(options.now)
    ? options.now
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
  if (!isDict(raw)) return null;
  const id = asString(raw.conversation_id ?? raw.conversationId);
  if (!id || (conversationId && id !== conversationId)) return null;
  const statusText = asString(raw.status).toLowerCase();
  if (statusText !== "running" && statusText !== "idle") return null;
  return {
    conversation_id: id,
    status: statusText,
    updated_at: asTimestamp(raw.updated_at ?? raw.updatedAt ?? raw.at),
  };
}

/**
 * Read every per-conversation hook record stored in `brain_state.json`.
 *
 * Supports canonical `{ version: 1, conversations }` plus legacy flat/bare maps.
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
    if (!LEGACY_TOP_KEYS.has(key) && isDict(value)) {
      recordEntry(normalizeHookState({ conversation_id: key, ...value }, null));
    }
  }
  return result;
}

/** Read the hook activity record for one conversation (or latest if omitted). */
export function readBrainHookState(
  stateDir: string,
  conversationId?: string | null,
): BrainHookState | null {
  const id = asString(conversationId) || null;
  const all = readAllBrainHookStates(stateDir);
  if (id) return all.get(id) ?? null;
  let latest: BrainHookState | null = null;
  for (const candidate of all.values()) {
    if (latest === null || candidate.updated_at > latest.updated_at) {
      latest = candidate;
    }
  }
  return latest;
}

/** Atomically record per-conversation hook activity. Never throws: hooks fail open. */
export function writeBrainHookState(
  stateDir: string,
  conversationId: string,
  status: BrainHookStatus,
  now?: number,
): boolean {
  const id = asString(conversationId);
  if (!id) return false;
  const target = brainStatePath(stateDir);
  const updatedAt =
    typeof now === "number" && Number.isFinite(now) ? now : Date.now() / 1000;
  try {
    const existing = readJsonObject(target);
    const conversations = isDict(existing.conversations)
      ? { ...existing.conversations }
      : {};
    conversations[id] = { conversation_id: id, status, updated_at: updatedAt };
    atomicWriteText(target, `${JSON.stringify({ version: 1, conversations })}\n`);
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

function evaluateTranscriptEntry(entry: Dict | null): {
  pending: boolean;
  reason: string | null;
} {
  if (!entry) return { pending: false, reason: null };
  const type = asString(entry.type ?? entry.step_type ?? entry.stepType).toUpperCase();
  if (type === "USER_INPUT") return { pending: true, reason: "USER_INPUT" };
  const status = asString(entry.status).toUpperCase();
  if (PENDING_STEP_STATUSES.has(status)) {
    return { pending: true, reason: `${type || "STEP"}:${status}` };
  }
  if (type === "PLANNER_RESPONSE" && Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
    return { pending: true, reason: "PENDING_TOOL_CALL" };
  }
  if (
    (type === "TOOL_CALL" || type === "TOOL_USE" || type === "TOOLCALL") &&
    entry.result === undefined &&
    entry.result_text === undefined
  ) {
    return { pending: true, reason: "PENDING_TOOL_CALL" };
  }
  return { pending: false, reason: null };
}

/**
 * Read the final parsed entry of a transcript plus its mtime.
 * Only reads the tail (256 KB default) and skips malformed trailing lines.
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
  const content = readBoundedTail(transcriptPath, Math.max(1024, maxBytes));
  if (!content && stat.size > 0) {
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
      // Skip partially-written trailing lines.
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

function dataDirFor(options: BrainActivityOptions, adapter: HostAdapter): string {
  return (
    asString(
      options.agyDataDir ??
        options.agy_data_dir ??
        options.antigravityDir ??
        options.antigravity_dir,
    ) ||
    adapter.resolveDataDir?.({ env: options.env }) ||
    ""
  );
}

function hookVerdict(
  stateDir: string | null,
  conversationId: string,
  transcript: TranscriptTail | null,
  now: number,
): { status: BrainHookStatus; reason: string; updated_at: number } | null {
  if (!stateDir) return null;
  const hook = readBrainHookState(stateDir, conversationId);
  if (!hook || hook.conversation_id !== conversationId) return null;
  const age = now - hook.updated_at;
  if (!Number.isFinite(hook.updated_at) || age < -5) return null;
  const transcriptAge = transcript?.age_sec ?? Number.POSITIVE_INFINITY;
  if (hook.status === "running") {
    if (age > BRAIN_HOOK_FRESH_SEC && transcriptAge > BRAIN_HOOK_FRESH_SEC) {
      return null;
    }
    if (transcript && transcript.mtime > hook.updated_at + 1 && !transcript.pending) {
      return null;
    }
    return { status: "running", reason: "hook:PreInvocation", updated_at: hook.updated_at };
  }
  if (transcript && transcript.mtime > hook.updated_at + 1) return null;
  return { status: "idle", reason: "hook:Stop", updated_at: hook.updated_at };
}

function finish(
  brainActive: boolean,
  source: BrainActivitySource,
  reason: string | null,
): BrainActivityResult {
  return { brain_active: brainActive, source, reason };
}

/**
 * Synchronous payload helper for the cockpit builder.
 *
 * Never performs network I/O: the Daemon supplies the authoritative verdict
 * from `HostAdapter.getBrainState()`, while hook/transcript freshness
 * provides the non-blocking local fallback and stale-RPC guard.
 */
export function detectBrainActivitySync(
  options: BrainActivityOptions = {},
): BrainActivityResult {
  const now = nowSec(options);
  const rpcResult = options.rpcResult ?? null;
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
  const adapter = resolveBrainAdapter({ ...options, env });
  const dataDir = dataDirFor(options, adapter);
  const transcriptTarget =
    asString(options.transcriptPath ?? options.transcript_path) ||
    (dataDir ? (adapter.getTranscriptPath?.(conversationId, dataDir) ?? "") : "");
  const transcript = transcriptTarget
    ? readTranscriptTail(transcriptTarget, now)
    : null;
  const hook = hookVerdict(stateDir, conversationId, transcript, now);
  const head =
    adapter.readConversationStepHead?.(conversationId, { agyDataDir: dataDir }) ??
    emptyConversationStepHead(conversationId);
  const lastActivity = Math.max(
    transcript?.mtime ?? 0,
    head.db.activityAt,
    head.transcript.mtime,
    hook?.updated_at ?? 0,
  );
  const hasLocal =
    Boolean(transcript) || head.db.available || head.transcript.available || hook !== null;
  const localResult =
    hook?.status === "running"
      ? finish(true, "hook", hook.reason)
      : hook?.status === "idle"
        ? finish(false, "hook", hook.reason)
        : transcript && transcript.pending && transcript.age_sec <= BRAIN_TRANSCRIPT_FRESH_SEC
          ? finish(true, "transcript", transcript.reason ?? "transcript_pending")
          : transcript
            ? finish(
                false,
                "transcript",
                transcript.age_sec > BRAIN_TRANSCRIPT_FRESH_SEC
                  ? "transcript_stale"
                  : "transcript_idle",
              )
            : finish(false, "none", "no_signal");

  if (rpcResult === false) return finish(false, "ls_rpc", "RUN_STATE_IDLE");
  if (rpcResult === true) {
    if (localResult.brain_active) {
      return finish(true, "ls_rpc", "RUN_STATE_RUNNING");
    }
    const staleSec = Math.max(
      1,
      Number(options.rpcStaleSec) > 0
        ? Number(options.rpcStaleSec)
        : BRAIN_RPC_STALE_SEC,
    );
    if (hasLocal && now - lastActivity > staleSec) {
      return finish(false, "ls_rpc", "rpc_stale");
    }
    return finish(true, "ls_rpc", "RUN_STATE_RUNNING");
  }
  return localResult;
}
