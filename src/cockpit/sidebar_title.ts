// Safe live status prefixes for Antigravity's left-sidebar conversation titles.
//
// The language server owns the conversation record. We only ever touch
// `annotations.title`, and title decoration must never block, slow, or fail job
// dispatch/finalization.
//
// Reliability rules (a stuck `⚡ ` is the bug this module exists to prevent):
//  - every failed GetConversation / UpdateConversation / discovery attempt emits
//    one structured diagnostic to stderr (never stdout: MCP owns JSON-RPC there),
//  - per-conversation syncs are serialized and a trigger arriving mid-flight is
//    coalesced into a trailing pass instead of being dropped,
//  - transient failures schedule a bounded exponential-backoff retry that
//    re-reads live state every attempt,
//  - a periodic idle-reconciliation sweep (plus the startup pass) repairs any
//    persisted active prefix whose live desired state says it should be gone,
//    and performs zero HTTP calls when there is nothing to reconcile.
//
// State lives in `<stateDir>/sidebar_titles.json` so a restart can still strip
// its own prefix without inventing a "custom title" the user never typed.

import * as fs from "node:fs";
import * as path from "node:path";

import { attentionForJobs } from "./cockpit_bridge";
import {
  conversationServiceUrl,
  resolveLsConnection,
  type LsConnection,
} from "../wake/ls_hub";
import { loopbackRequest } from "../wake/loopback_http";
import {
  listPendingCompletions,
  onPendingCompletionsChanged,
  pruneStalePendingCompletions,
} from "../wake/pending_completions";
import { resolveSidebarTitleStatus } from "../shared/settings";
import { atomicWriteJson, withFileLock } from "../shared/utils";

type Dict = Record<string, any>;
type TimerHandle = ReturnType<typeof setTimeout>;

export const SIDEBAR_TITLES_FILE = "sidebar_titles.json";
export const SIDEBAR_RUNNING_PREFIX = "⚡ ";
export const SIDEBAR_ATTENTION_PREFIX = "🔴 ";
export const SIDEBAR_PENDING_PREFIX = "🔔 ";
export const SIDEBAR_TITLE_RPC_TIMEOUT_MS = 2000;
/** Bounded exponential backoff: 1s, 3s, 8s, 20s (tests inject shorter ones). */
export const SIDEBAR_TITLE_RETRY_DELAYS_MS: readonly number[] = [1000, 3000, 8000, 20000];
/** Idle reconciliation cadence (兜底巡检). */
export const SIDEBAR_TITLE_RECONCILE_INTERVAL_MS = 30_000;

/**
 * Managed status prefix: one emoji, an optional emoji presentation variation
 * selector (`U+FE0F` / `U+FE0E`), then whitespace. Antigravity and some hosts
 * can normalize `⚡` to `⚡️` (with VS16) or `⚡︎` (with VS15) on round-trip, so
 * both selector variants must strip exactly like the bare emoji.
 */
const MANAGED_PREFIX_RE = /^(?:⚡|🔴|🔔)[\uFE0E\uFE0F]?\s+/;
const ACTIVE_STATUSES = new Set([
  "running",
  "queued",
  "pending",
  "starting",
  "in_progress",
]);

export interface SidebarTitleEntry {
  prefix: string;
  had_custom_title: boolean;
  base_title: string;
  updated_at: number;
}

export interface SidebarTitlesStore {
  version: 1;
  entries: Record<string, SidebarTitleEntry>;
}

export interface SidebarTitleSyncOptions {
  env?: Record<string, string | undefined>;
  daemonDir?: string;
  now?: number;
  /** Test/advanced injection; defaults to the live LS transport. */
  fetchImpl?: typeof fetch;
  connection?: LsConnection | null;
  getConversation?: (conversationId: string) => Promise<Dict | null>;
  updateConversation?: (conversationId: string, title: string) => Promise<boolean>;
  /** Pre-fetched conversation payload (tests / callers that already read it). */
  conversation?: Dict | null;
  /** Force a prefix decision regardless of the persisted toggle (tests). */
  enabled?: boolean;
  /** Override the per-request RPC timeout (tests use tiny values). */
  timeoutMs?: number;
  /** Override the bounded retry schedule; `[]` disables retries. */
  retryDelaysMs?: readonly number[];
  /** Override the idle reconciliation cadence; `0` disables the interval. */
  reconcileIntervalMs?: number;
}

export interface SidebarTitleDiagnostic {
  event: string;
  conversation_id?: string;
  phase?: string;
  reason?: string;
  status?: number;
  detail?: string;
  attempt?: number;
  will_retry?: boolean;
  retry_in_ms?: number;
  pending_resync?: boolean;
}

/** Structured stderr diagnostic; stdout is reserved for MCP JSON-RPC. */
export function logSidebarTitleDiagnostic(diagnostic: SidebarTitleDiagnostic): void {
  try {
    console.error(`[geminiron] sidebar_title ${JSON.stringify(diagnostic)}`);
  } catch {
    // Diagnostics must never throw (e.g. a replaced console.error in tests).
  }
}

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? "unknown error");
}

/** Classify a transport exception into a stable diagnostic reason. */
function classifyTransportError(error: unknown): string {
  const name = isDict(error) ? asString(error.name) : "";
  const message = errorMessage(error).toLowerCase();
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  if (message.includes("timeout") || message.includes("timed out") || message.includes("aborted")) {
    return "timeout";
  }
  return "exception";
}

export function sidebarTitlesPath(stateDir: string): string {
  return path.join(stateDir, SIDEBAR_TITLES_FILE);
}

/** Strip one or more managed status prefixes without touching the rest. */
export function stripManagedPrefix(title: string): string {
  let current = asString(title);
  while (MANAGED_PREFIX_RE.test(current)) {
    current = current.replace(MANAGED_PREFIX_RE, "");
  }
  return current;
}

export function readSidebarTitles(stateDir: string): SidebarTitlesStore {
  try {
    const parsed = JSON.parse(fs.readFileSync(sidebarTitlesPath(stateDir), "utf8"));
    if (!isDict(parsed) || !isDict(parsed.entries)) {
      return { version: 1, entries: {} };
    }
    const entries: Record<string, SidebarTitleEntry> = {};
    for (const [id, raw] of Object.entries(parsed.entries)) {
      if (!isDict(raw)) continue;
      const prefix = asString(raw.prefix);
      entries[id] = {
        prefix,
        had_custom_title: raw.had_custom_title === true,
        base_title: asString(raw.base_title),
        updated_at:
          typeof raw.updated_at === "number" && Number.isFinite(raw.updated_at)
            ? raw.updated_at
            : 0,
      };
    }
    return { version: 1, entries };
  } catch {
    return { version: 1, entries: {} };
  }
}

function writeSidebarTitles(stateDir: string, store: SidebarTitlesStore): void {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    atomicWriteJson(sidebarTitlesPath(stateDir), {
      version: 1,
      entries: store.entries,
    });
  } catch {
    // Best effort: never fail a job because the cosmetic state cannot persist.
  }
}

function persistEntry(
  stateDir: string,
  conversationId: string,
  entry: SidebarTitleEntry,
): void {
  try {
    withFileLock(sidebarTitlesPath(stateDir), () => {
      const store = readSidebarTitles(stateDir);
      store.entries[conversationId] = entry;
      writeSidebarTitles(stateDir, store);
    });
  } catch {
    // Best effort.
  }
}

/** Read job metas that originated from one conversation. */
export function conversationJobs(
  stateDir: string,
  conversationId: string,
): Dict[] {
  const id = asString(conversationId).trim();
  if (!id) return [];
  const jobsDir = path.join(stateDir, "jobs");
  let names: string[];
  try {
    names = fs.readdirSync(jobsDir);
  } catch {
    return [];
  }
  const jobs: Dict[] = [];
  for (const name of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(jobsDir, name, "meta.json"), "utf8"));
      if (!isDict(raw)) continue;
      if (asString(raw.origin_conversation_id).trim() !== id) continue;
      jobs.push(raw);
    } catch {
      // A half-written meta is retried on the next transition.
    }
  }
  return jobs;
}

function isActiveJob(job: Dict): boolean {
  return ACTIVE_STATUSES.has(asString(job.status).trim().toLowerCase());
}

/**
 * Desired managed prefix for a conversation (visual priority order):
 *   ⚡  any active (running/queued) job
 *   🔴  else any unresolved attention (uses the cockpit's exact resolver)
 *   🔔  else active pending completion(s) awaiting Report/Dismiss
 *   ""  settled / no live work → restore the user's title
 *
 * Stale pending entries superseded by a newer batch are pruned first, so an
 * earlier completed batch can never keep the 🔔 prefix alive.
 */
export function computeDesiredSidebarPrefix(
  jobs: readonly Dict[],
  options: {
    stateDir?: string | null;
    conversationId?: string | null;
    now?: number;
  } = {},
): string {
  if (jobs.some(isActiveJob)) return SIDEBAR_RUNNING_PREFIX;
  const attention = attentionForJobs([...jobs], {
    stateDir: options.stateDir ?? null,
    conversationId: options.conversationId ?? null,
    now: options.now,
  });
  for (const value of attention.values()) {
    if (value?.active === true) return SIDEBAR_ATTENTION_PREFIX;
  }
  const stateDir = asString(options.stateDir).trim();
  const conversationId = asString(options.conversationId).trim();
  if (stateDir && conversationId) {
    try {
      pruneStalePendingCompletions(stateDir, conversationId, { jobs });
      if (listPendingCompletions(stateDir, conversationId).length > 0) {
        return SIDEBAR_PENDING_PREFIX;
      }
    } catch {
      // Title decoration is best-effort and must never block a job transition.
    }
  }
  return "";
}

/** Current desired prefix, honoring the persisted/env toggle. */
function desiredPrefixFor(
  stateDir: string,
  conversationId: string,
  options: SidebarTitleSyncOptions,
  nowSec: number,
): string {
  let enabled: boolean;
  if (options.enabled !== undefined) {
    enabled = options.enabled;
  } else {
    try {
      enabled = resolveSidebarTitleStatus(stateDir, { env: options.env ?? process.env });
    } catch {
      enabled = true;
    }
  }
  if (!enabled) return "";
  return computeDesiredSidebarPrefix(conversationJobs(stateDir, conversationId), {
    stateDir,
    conversationId,
    now: nowSec,
  });
}

export interface SidebarTitleDecision {
  /** When true the conversation is too new/empty to touch. */
  skip: boolean;
  target: string;
  changed: boolean;
  entry: SidebarTitleEntry;
}

/**
 * Pure title decision used by the sync path and unit tests.
 *
 * Safety rules:
 *  - an empty title + empty summary is a brand-new session: never write,
 *  - managed prefixes are stripped before applying (no double-prefix),
 *  - auto-summary titles are restored to `""` on settle so Antigravity keeps
 *    owning the summary, unless the user renamed the conversation meanwhile,
 *  - custom titles only ever lose the managed prefix.
 *  - when the desired state is idle, the final target can never still carry a
 *    managed prefix (defends against corrupt/lost persisted base titles).
 */
export function decideSidebarTitle(
  currentTitle: string,
  summary: string,
  prior: SidebarTitleEntry | null,
  desiredPrefix: string,
  nowSec: number,
): SidebarTitleDecision {
  const current = asString(currentTitle);
  const summaryText = asString(summary).trim();
  const strippedCurrent = stripManagedPrefix(current);
  const prefix =
    desiredPrefix === SIDEBAR_ATTENTION_PREFIX ||
    desiredPrefix === SIDEBAR_RUNNING_PREFIX ||
    desiredPrefix === SIDEBAR_PENDING_PREFIX
      ? desiredPrefix
      : "";

  if (!current.trim() && !summaryText) {
    return {
      skip: true,
      target: current,
      changed: false,
      entry: {
        prefix: "",
        had_custom_title: prior?.had_custom_title ?? false,
        base_title: stripManagedPrefix(asString(prior?.base_title)),
        updated_at: nowSec,
      },
    };
  }

  let hadCustomTitle: boolean;
  let baseTitle: string;
  if (prior) {
    hadCustomTitle = prior.had_custom_title;
    // Defend against a persisted base that already carries a managed prefix
    // (stale state or partial crash): restoring it would re-stick `⚡ `.
    baseTitle = stripManagedPrefix(asString(prior.base_title));
    // The user can rename the conversation while our managed prefix is still
    // active (or Antigravity can refresh an auto-summary). If the visible text
    // no longer matches the last title we owned, treat it as a manual rename:
    // upgrade `had_custom_title` and persist the stripped text immediately, so
    // every later dispatch/finish cycle keeps the user's words instead of
    // reverting to the original auto-summary (and never restores to "").
    if (current.trim()) {
      const priorBase = stripManagedPrefix(asString(prior.base_title)).trim();
      if (strippedCurrent !== priorBase) {
        const summaryOnlyRename =
          !hadCustomTitle && Boolean(summaryText) && strippedCurrent === summaryText;
        if (!summaryOnlyRename) {
          hadCustomTitle = true;
          baseTitle = strippedCurrent;
        } else {
          baseTitle = summaryText;
        }
      }
    }
  } else if (!current.trim()) {
    // Antigravity shows state.summary when annotations.title is empty, so an
    // empty title means the job still owns auto-summary.
    hadCustomTitle = false;
    baseTitle = summaryText;
  } else if (summaryText && strippedCurrent === summaryText) {
    // A managed prefix from a lost state file still belongs to auto-summary.
    hadCustomTitle = false;
    baseTitle = summaryText;
  } else {
    hadCustomTitle = true;
    baseTitle = strippedCurrent;
  }

  let target: string;
  if (prefix) {
    target = hadCustomTitle
      ? prefix + (strippedCurrent || baseTitle || summaryText)
      : prefix + (summaryText || strippedCurrent || baseTitle);
  } else if (hadCustomTitle) {
    // User rename: only strip our own prefix, never replace their text.
    target = strippedCurrent || baseTitle;
  } else if (strippedCurrent === baseTitle) {
    // Give the auto-summary back to Antigravity.
    target = "";
  } else {
    // The user renamed it while our prefix was active.
    target = strippedCurrent;
  }
  // Settling to idle must always remove a managed prefix that is still on the
  // live title, even when local state was missing/stale.
  if (!prefix) target = stripManagedPrefix(target);

  return {
    skip: false,
    target,
    changed: target !== current,
    entry: {
      prefix,
      had_custom_title: hadCustomTitle,
      base_title: baseTitle,
      updated_at: nowSec,
    },
  };
}

/** Extract the full annotations object so a title write preserves the rest. */
export function conversationAnnotations(payload: unknown): Dict {
  if (!isDict(payload)) return {};
  const conversation = isDict(payload.conversation) ? payload.conversation : payload;
  return isDict(conversation.annotations) ? { ...conversation.annotations } : {};
}

/** Extract `annotations.title` + `state.summary` from a Conversation payload. */
export function conversationTitleParts(payload: unknown): {
  title: string;
  summary: string;
} {
  if (!isDict(payload)) return { title: "", summary: "" };
  const conversation = isDict(payload.conversation) ? payload.conversation : payload;
  const annotations = conversationAnnotations(conversation);
  const state = isDict(conversation.state) ? conversation.state : {};
  return {
    title: asString(annotations.title),
    summary: asString(state.summary),
  };
}

function timeoutSignal(timeoutMs: number): AbortSignal | undefined {
  if (
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
  ) {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

function connectionFor(
  options: SidebarTitleSyncOptions,
): LsConnection | null {
  if (options.connection !== undefined) return options.connection;
  return resolveLsConnection(options.env ?? process.env, options.daemonDir);
}

interface RpcFailure {
  ok: false;
  reason: string;
  phase: "connection" | "transport" | "update" | "response";
  status?: number;
  detail?: string;
}

type RpcResult = { ok: true; payload: unknown } | RpcFailure;

async function postConversation(
  method: string,
  body: unknown,
  options: SidebarTitleSyncOptions,
): Promise<RpcResult> {
  let connection: LsConnection | null;
  try {
    connection = connectionFor(options);
  } catch (error) {
    return {
      ok: false,
      reason: "service_discovery_failed",
      phase: "connection",
      detail: errorMessage(error),
    };
  }
  if (!connection) {
    return {
      ok: false,
      reason: "service_unavailable",
      phase: "connection",
      detail: "no reachable ConversationService (LS hub/env missing)",
    };
  }
  const fetchImpl =
    options.fetchImpl ?? (loopbackRequest as unknown as typeof fetch);
  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      reason: "fetch_unavailable",
      phase: "connection",
      detail: "no fetch implementation",
    };
  }
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : SIDEBAR_TITLE_RPC_TIMEOUT_MS;
  try {
    const response = await fetchImpl(
      conversationServiceUrl(connection.address, method),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": connection.token,
        },
        body: JSON.stringify(body),
        signal: timeoutSignal(timeoutMs),
      },
    );
    if (!response.ok) {
      return {
        ok: false,
        reason: response.status === 409 ? "concurrency_conflict" : "http_error",
        phase: "response",
        status: response.status,
        detail: `${method} HTTP ${response.status}`,
      };
    }
    // `GetConversation` must be JSON. `UpdateConversation` may legitimately
    // answer 204/200 with an empty (or non-JSON) body: treat any 2xx as success
    // instead of misclassifying it as `malformed_response` and retrying.
    const requireJson = method !== "UpdateConversation";
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      if (!requireJson) return { ok: true, payload: null };
      return {
        ok: false,
        reason: "malformed_response",
        phase: "response",
        detail: `${method} body could not be read: ${errorMessage(error)}`,
      };
    }
    if (!text.trim()) {
      if (!requireJson) return { ok: true, payload: null };
      return {
        ok: false,
        reason: "malformed_response",
        phase: "response",
        detail: `${method} returned an empty body`,
      };
    }
    try {
      return { ok: true, payload: JSON.parse(text) };
    } catch (error) {
      if (!requireJson) return { ok: true, payload: null };
      return {
        ok: false,
        reason: "malformed_response",
        phase: "response",
        detail: `${method} returned invalid JSON: ${errorMessage(error)}`,
      };
    }
  } catch (error) {
    return {
      ok: false,
      reason: classifyTransportError(error),
      phase: "transport",
      detail: errorMessage(error),
    };
  }
}

/** `ConversationService/GetConversation`; null means "LS unavailable". */
export async function fetchConversation(
  conversationId: string,
  options: SidebarTitleSyncOptions = {},
): Promise<Dict | null> {
  const id = asString(conversationId).trim();
  if (!id) return null;
  const result = await postConversation("GetConversation", { conversationId: id }, options);
  if (!result.ok) return null;
  return isDict(result.payload) ? result.payload : null;
}

/** `ConversationService/UpdateConversation` with only `annotations.title`. */
export async function updateConversationTitle(
  conversationId: string,
  title: string,
  options: SidebarTitleSyncOptions = {},
  annotations: Dict = {},
): Promise<boolean> {
  const id = asString(conversationId).trim();
  if (!id) return false;
  // Preserve tags/pinned/starred/group metadata: only the title is ours.
  const result = await postConversation(
    "UpdateConversation",
    {
      conversationId: id,
      annotations: { ...annotations, title },
    },
    options,
  );
  return result.ok === true;
}

type SyncAttempt =
  | { ok: true; changed: boolean; skipped: boolean }
  | {
      ok: false;
      phase: "settings" | "get" | "update" | "sync";
      reason: string;
      status?: number;
      detail?: string;
    };

function failureFromRpc(prefix: "get" | "update", result: RpcFailure): SyncAttempt {
  return {
    ok: false,
    phase: prefix,
    reason: result.reason,
    status: result.status,
    detail: result.detail,
  };
}

/**
 * One live reconciliation pass. Always recomputes the desired prefix from the
 * current jobs/pending state, so a retry can never replay a stale decision.
 */
async function runSync(
  stateDir: string,
  conversationId: string,
  options: SidebarTitleSyncOptions,
): Promise<SyncAttempt> {
  const id = asString(conversationId).trim();
  if (!id) return { ok: true, changed: false, skipped: true };
  const nowSec =
    typeof options.now === "number" && Number.isFinite(options.now)
      ? options.now
      : Date.now() / 1000;

  let desiredPrefix: string;
  try {
    desiredPrefix = desiredPrefixFor(stateDir, id, options, nowSec);
  } catch (error) {
    return {
      ok: false,
      phase: "settings",
      reason: "settings_resolution_failed",
      detail: errorMessage(error),
    };
  }

  // --- GetConversation -----------------------------------------------------
  let payload: Dict | null = null;
  if (options.conversation !== undefined) {
    // Explicit caller-supplied / test payload. `null` means "nothing to do",
    // not an infrastructure failure, so it must never enter a retry loop.
    if (options.conversation === null) {
      return { ok: true, changed: false, skipped: true };
    }
    if (!isDict(options.conversation)) {
      return {
        ok: false,
        phase: "get",
        reason: "malformed_response",
        detail: "conversation payload is not an object",
      };
    }
    payload = options.conversation;
  } else if (options.getConversation) {
    try {
      const result = await options.getConversation(id);
      if (!isDict(result)) {
        return {
          ok: false,
          phase: "get",
          reason: "malformed_response",
          detail: "getConversation returned no conversation object",
        };
      }
      payload = result;
    } catch (error) {
      return {
        ok: false,
        phase: "get",
        reason: classifyTransportError(error),
        detail: errorMessage(error),
      };
    }
  } else {
    const result = await postConversation("GetConversation", { conversationId: id }, options);
    if (!result.ok) return failureFromRpc("get", result);
    if (!isDict(result.payload)) {
      return {
        ok: false,
        phase: "get",
        reason: "malformed_response",
        detail: "GetConversation payload is not an object",
      };
    }
    payload = result.payload;
  }

  const parts = conversationTitleParts(payload);
  const store = readSidebarTitles(stateDir);
  const decision = decideSidebarTitle(
    parts.title,
    parts.summary,
    store.entries[id] ?? null,
    desiredPrefix,
    nowSec,
  );
  if (decision.skip) {
    // A tracked entry with a managed prefix that can no longer be applied
    // (empty brand-new title) must not keep the sweep awake forever.
    if (store.entries[id] && store.entries[id]!.prefix !== "") {
      persistEntry(stateDir, id, {
        ...store.entries[id]!,
        prefix: "",
        updated_at: nowSec,
      });
    }
    return { ok: true, changed: false, skipped: true };
  }

  // --- UpdateConversation --------------------------------------------------
  if (decision.changed) {
    if (options.updateConversation) {
      let updated: boolean;
      try {
        updated = await options.updateConversation(id, decision.target);
      } catch (error) {
        return {
          ok: false,
          phase: "update",
          reason: classifyTransportError(error),
          detail: errorMessage(error),
        };
      }
      if (updated !== true) {
        return {
          ok: false,
          phase: "update",
          reason: "update_rejected",
          detail: "updateConversation returned false",
        };
      }
    } else {
      const result = await postConversation(
        "UpdateConversation",
        {
          conversationId: id,
          annotations: {
            ...conversationAnnotations(payload),
            title: decision.target,
          },
        },
        options,
      );
      if (!result.ok) return failureFromRpc("update", result);
    }
  }
  persistEntry(stateDir, id, decision.entry);
  return { ok: true, changed: decision.changed, skipped: false };
}

// ---------------------------------------------------------------------------
// Per-conversation serialization + trailing coalesce + bounded retry
// ---------------------------------------------------------------------------

interface SidebarTitleRuntimeState {
  key: string;
  stateDir: string;
  conversationId: string;
  inFlight: boolean;
  pendingResync: boolean;
  latestOptions: SidebarTitleSyncOptions;
  /** Options for retries: the one-shot `conversation` payload is stripped so
   *  every attempt re-reads live state instead of replaying stale text. */
  retryOptions: SidebarTitleSyncOptions;
  waiters: Array<() => void>;
  retryTimer: TimerHandle | null;
  retryAttempt: number;
  dirty: boolean;
  lastReason: string | null;
}

const runtimeStates = new Map<string, SidebarTitleRuntimeState>();

function runtimeKey(stateDir: string, conversationId: string): string {
  return `${stateDir}\u0000${conversationId}`;
}

function getRuntime(stateDir: string, conversationId: string): SidebarTitleRuntimeState {
  const key = runtimeKey(stateDir, conversationId);
  let state = runtimeStates.get(key);
  if (!state) {
    state = {
      key,
      stateDir,
      conversationId,
      inFlight: false,
      pendingResync: false,
      latestOptions: {},
      retryOptions: {},
      waiters: [],
      retryTimer: null,
      retryAttempt: 0,
      dirty: false,
      lastReason: null,
    };
    runtimeStates.set(key, state);
  }
  return state;
}

function retryOptionsFrom(options: SidebarTitleSyncOptions): SidebarTitleSyncOptions {
  const { conversation: _ignored, ...rest } = options;
  return { ...rest };
}

function retryDelays(options: SidebarTitleSyncOptions): readonly number[] {
  const raw = options.retryDelaysMs;
  if (Array.isArray(raw)) {
    return raw.filter((value) => Number.isFinite(value) && value >= 0);
  }
  return SIDEBAR_TITLE_RETRY_DELAYS_MS;
}

function cancelRetry(state: SidebarTitleRuntimeState): void {
  if (state.retryTimer !== null) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
}

function scheduleRetry(state: SidebarTitleRuntimeState, failure: SyncAttempt): void {
  if (!failure.ok) state.lastReason = failure.reason;
  const delays = retryDelays(state.retryOptions);
  const exhausted = state.retryAttempt >= delays.length;
  const delayMs = exhausted ? undefined : delays[state.retryAttempt];
  // Every failed pass is diagnosed, even if an earlier retry is still armed.
  logSidebarTitleDiagnostic({
    event: "sync_failed",
    conversation_id: state.conversationId,
    phase: !failure.ok ? failure.phase : undefined,
    reason: !failure.ok ? failure.reason : undefined,
    status: !failure.ok ? failure.status : undefined,
    detail: !failure.ok ? failure.detail : undefined,
    attempt: state.retryAttempt + 1,
    will_retry: !exhausted,
    retry_in_ms: delayMs,
    pending_resync: state.pendingResync,
  });
  if (state.retryTimer !== null) return;
  if (exhausted || delayMs === undefined) {
    logSidebarTitleDiagnostic({
      event: "retry_exhausted",
      conversation_id: state.conversationId,
      phase: !failure.ok ? failure.phase : undefined,
      reason: !failure.ok ? failure.reason : undefined,
      attempt: state.retryAttempt,
      will_retry: false,
      detail: "awaiting idle reconciliation sweep",
    });
    return;
  }
  state.retryAttempt += 1;
  const timer = setTimeout(() => {
    if (state.retryTimer !== timer) return;
    state.retryTimer = null;
    if (state.inFlight) {
      // Coalesce with the in-flight pass instead of overlapping it.
      state.pendingResync = true;
      return;
    }
    void enqueueSync(state, state.retryOptions).catch(() => undefined);
  }, delayMs);
  // Never keep the Node process (or a test runner) alive for cosmetics.
  timer.unref?.();
  state.retryTimer = timer;
}

async function drainRuntime(state: SidebarTitleRuntimeState): Promise<void> {
  while (state.pendingResync) {
    state.pendingResync = false;
    const options = state.latestOptions;
    const result = await runSync(state.stateDir, state.conversationId, options);
    if (result.ok) {
      state.dirty = false;
      state.lastReason = null;
      state.retryAttempt = 0;
      cancelRetry(state);
    } else {
      state.dirty = true;
      state.retryOptions = retryOptionsFrom(options);
      scheduleRetry(state, result);
    }
  }
}

function kickRuntime(state: SidebarTitleRuntimeState): void {
  if (state.inFlight) return;
  state.inFlight = true;
  void drainRuntime(state)
    .catch((error) => {
      logSidebarTitleDiagnostic({
        event: "sync_failed",
        conversation_id: state.conversationId,
        phase: "sync",
        reason: "unexpected_exception",
        detail: errorMessage(error),
      });
      state.dirty = true;
    })
    .finally(() => {
      state.inFlight = false;
      if (state.pendingResync) {
        // A trigger landed during finalization; run the trailing pass.
        kickRuntime(state);
        return;
      }
      const waiters = state.waiters;
      state.waiters = [];
      for (const resolve of waiters) {
        try {
          resolve();
        } catch {
          // ignore
        }
      }
      // Keep failed/dirty conversations around so the reconciliation sweep can
      // find them; otherwise drop the bookkeeping (no leaked runtime state).
      if (!state.dirty && state.retryTimer === null) {
        runtimeStates.delete(state.key);
      }
    });
}

function enqueueSync(
  state: SidebarTitleRuntimeState,
  options: SidebarTitleSyncOptions,
): Promise<void> {
  state.latestOptions = options;
  // A fresh trigger supersedes a pending retry: evaluate live state now.
  cancelRetry(state);
  state.pendingResync = true;
  const settled = new Promise<void>((resolve) => {
    state.waiters.push(resolve);
  });
  kickRuntime(state);
  return settled;
}

/**
 * Serialize title writes per conversation. A trigger that arrives while a sync
 * is in flight is not dropped: it marks the conversation dirty and a trailing
 * pass re-evaluates fresh state as soon as the in-flight pass settles.
 */
export function syncSidebarTitle(
  stateDir: string,
  conversationId: string,
  options: SidebarTitleSyncOptions = {},
): Promise<void> {
  const id = asString(conversationId).trim();
  if (!id) return Promise.resolve();
  const state = getRuntime(stateDir, id);
  return enqueueSync(state, options);
}

/** Fire-and-forget trigger used by job transitions. Never blocks the caller. */
export function scheduleSidebarTitleSync(
  stateDir: string,
  conversationId: string | null | undefined,
  options: SidebarTitleSyncOptions = {},
): void {
  const id = asString(conversationId).trim();
  if (!id) return;
  void syncSidebarTitle(stateDir, id, options).catch(() => undefined);
}

/**
 * Named lifecycle hook used by pending-completion transitions. Returns the
 * serialized sync promise (so tests/callers may await it) while normal
 * fire-and-forget callers can simply ignore it: `syncSidebarTitle` already
 * swallows failures.
 */
export function syncSidebarTitleForConversation(
  stateDir: string,
  conversationId: string | null | undefined,
  options: SidebarTitleSyncOptions = {},
): Promise<void> {
  const id = asString(conversationId).trim();
  if (!id) return Promise.resolve();
  return syncSidebarTitle(stateDir, id, options);
}

// Every pending-completion lifecycle transition (added / reported / dismissed
// / auto-cleared) refreshes that conversation's managed prefix. Registering
// here keeps the dependency one-way: sidebar_title -> pending_completions.
onPendingCompletionsChanged((stateDir, conversationIds) => {
  for (const id of conversationIds) {
    void syncSidebarTitleForConversation(stateDir, id);
  }
});

/**
 * Re-sync every conversation we know about: tracked state entries plus every
 * job origin. Used when the settings toggle changes (off must strip prefixes
 * immediately, on must re-apply active statuses).
 */
export async function syncAllSidebarTitles(
  stateDir: string,
  options: SidebarTitleSyncOptions = {},
): Promise<void> {
  const ids = new Set<string>(Object.keys(readSidebarTitles(stateDir).entries));
  const jobsDir = path.join(stateDir, "jobs");
  try {
    for (const name of fs.readdirSync(jobsDir)) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(jobsDir, name, "meta.json"), "utf8"));
        const id = isDict(raw) ? asString(raw.origin_conversation_id).trim() : "";
        if (id) ids.add(id);
      } catch {
        // Ignore half-written job dirs.
      }
    }
  } catch {
    // No jobs yet; state entries are enough.
  }
  await Promise.all(
    [...ids].map((id) => syncSidebarTitle(stateDir, id, options).catch(() => undefined)),
  );
}

// ---------------------------------------------------------------------------
// Idle reconciliation sweep (兜底巡检) + startup recovery
// ---------------------------------------------------------------------------

export interface SidebarTitleSweepResult {
  /** Conversations that needed a network reconciliation pass. */
  candidates: number;
  /** Conversations actually synced during this sweep. */
  synced: number;
  /** Candidates still dirty after the sweep (retryable later). */
  failures: number;
  /** Number of conversation ids considered (including clean tracked ones). */
  checked: number;
}

function nowSeconds(options: SidebarTitleSyncOptions): number {
  return typeof options.now === "number" && Number.isFinite(options.now)
    ? options.now
    : Date.now() / 1000;
}

/** Conversation ids that currently have at least one active job on disk. */
function activeJobConversationIds(stateDir: string): Set<string> {
  const ids = new Set<string>();
  const jobsDir = path.join(stateDir, "jobs");
  let names: string[];
  try {
    names = fs.readdirSync(jobsDir);
  } catch {
    return ids;
  }
  for (const name of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(jobsDir, name, "meta.json"), "utf8"));
      if (!isDict(raw) || !isActiveJob(raw)) continue;
      const id = asString(raw.origin_conversation_id).trim();
      if (id) ids.add(id);
    } catch {
      // Half-written meta; a later sweep retries.
    }
  }
  return ids;
}

/**
 * Reconcile only conversations that can actually be wrong:
 *  1. runtime states marked dirty by a failed sync / pending retry,
 *  2. persisted entries with an active managed prefix whose current desired
 *     prefix differs (e.g. `⚡ ` on disk after the job settled / crashed),
 *  3. conversations with active jobs whose tracked prefix is not up to date.
 *
 * When none of those apply this function makes ZERO HTTP calls.
 */
export async function reconcileSidebarTitles(
  stateDir: string,
  options: SidebarTitleSyncOptions = {},
): Promise<SidebarTitleSweepResult> {
  const store = readSidebarTitles(stateDir);
  const candidateIds = new Set<string>();
  const nowSec = nowSeconds(options);

  for (const state of runtimeStates.values()) {
    if (state.stateDir !== stateDir) continue;
    if (state.dirty || state.pendingResync || state.retryTimer !== null) {
      candidateIds.add(state.conversationId);
    }
  }

  const trackedIds = new Set<string>([
    ...Object.keys(store.entries),
    ...activeJobConversationIds(stateDir),
  ]);
  for (const id of trackedIds) {
    const trackedPrefix = store.entries[id]?.prefix ?? "";
    let desired: string;
    try {
      desired = desiredPrefixFor(stateDir, id, options, nowSec);
    } catch {
      // Cannot evaluate local state; leave it for the dirty/retry path.
      continue;
    }
    if (desired !== trackedPrefix) candidateIds.add(id);
  }

  let synced = 0;
  await Promise.all(
    [...candidateIds].map(async (id) => {
      const runtime = runtimeStates.get(runtimeKey(stateDir, id));
      // Prefer in-flight/retry options (they carry test transports or a scoped
      // daemon dir); fall back to the sweep's own options.
      const syncOptions: SidebarTitleSyncOptions =
        runtime && (runtime.dirty || runtime.retryTimer !== null)
          ? { ...options, ...runtime.retryOptions }
          : options;
      await syncSidebarTitle(stateDir, id, syncOptions).catch(() => undefined);
      synced += 1;
    }),
  );

  let failures = 0;
  for (const state of runtimeStates.values()) {
    if (state.stateDir === stateDir && state.dirty) failures += 1;
  }
  return {
    candidates: candidateIds.size,
    synced,
    failures,
    checked: trackedIds.size,
  };
}

export interface SidebarTitleReconcilerHandle {
  /** Stop the periodic loop (and its startup pass). Idempotent. */
  stop: () => void;
  /** Run one reconciliation sweep immediately (used by tests/server). */
  sweep: () => Promise<SidebarTitleSweepResult>;
}

let activeReconcilerTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Start the idle reconciliation loop. The first pass runs immediately (startup
 * recovery of stale persisted prefixes); the interval is `.unref()`ed so the
 * MCP process can still exit normally.
 */
export function startSidebarTitleReconciler(
  stateDir: string,
  options: SidebarTitleSyncOptions = {},
): SidebarTitleReconcilerHandle {
  stopSidebarTitleReconciler();
  let stopped = false;
  const intervalMs =
    typeof options.reconcileIntervalMs === "number"
      ? Math.max(0, Math.trunc(options.reconcileIntervalMs))
      : SIDEBAR_TITLE_RECONCILE_INTERVAL_MS;

  const runSweep = async (): Promise<SidebarTitleSweepResult> => {
    try {
      return await reconcileSidebarTitles(stateDir, options);
    } catch (error) {
      logSidebarTitleDiagnostic({
        event: "reconcile_failed",
        reason: "unexpected_exception",
        detail: errorMessage(error),
      });
      return { candidates: 0, synced: 0, failures: 0, checked: 0 };
    }
  };

  let inFlightSweep: Promise<SidebarTitleSweepResult> | null = null;
  const sweep = (): Promise<SidebarTitleSweepResult> => {
    if (stopped) {
      return Promise.resolve({ candidates: 0, synced: 0, failures: 0, checked: 0 });
    }
    // A periodic tick / manual call during the startup pass joins that pass
    // instead of reporting a misleading empty result.
    if (inFlightSweep !== null) return inFlightSweep;
    const current = runSweep().finally(() => {
      if (inFlightSweep === current) inFlightSweep = null;
    });
    inFlightSweep = current;
    return current;
  };

  // Startup recovery: repair stale persisted active prefixes immediately.
  void sweep();

  let timer: ReturnType<typeof setInterval> | null = null;
  if (intervalMs > 0) {
    timer = setInterval(() => {
      void sweep();
    }, intervalMs);
    timer.unref?.();
    activeReconcilerTimer = timer;
  }

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        if (activeReconcilerTimer === timer) activeReconcilerTimer = null;
      }
    },
    sweep,
  };
}

/** Stop the module-level reconciliation interval, if any. */
export function stopSidebarTitleReconciler(): void {
  if (activeReconcilerTimer !== null) {
    clearInterval(activeReconcilerTimer);
    activeReconcilerTimer = null;
  }
}

/**
 * Test/shutdown cleanup: cancel every pending retry timer and drop runtime
 * bookkeeping so no unref'd timer or waiter leaks past a test's lifetime.
 * Safe to call while idle.
 */
export function resetSidebarTitleRuntime(): void {
  stopSidebarTitleReconciler();
  for (const state of runtimeStates.values()) {
    cancelRetry(state);
    state.pendingResync = false;
    state.dirty = false;
    const waiters = state.waiters;
    state.waiters = [];
    for (const resolve of waiters) {
      try {
        resolve();
      } catch {
        // ignore
      }
    }
  }
  runtimeStates.clear();
}

/** Test/debug introspection: pending retry timers and dirty conversations. */
export function sidebarTitleRuntimeStats(): {
  tracked: number;
  dirty: number;
  pending_retries: number;
  in_flight: number;
} {
  let dirty = 0;
  let pendingRetries = 0;
  let inFlight = 0;
  for (const state of runtimeStates.values()) {
    if (state.dirty) dirty += 1;
    if (state.retryTimer !== null) pendingRetries += 1;
    if (state.inFlight) inFlight += 1;
  }
  return {
    tracked: runtimeStates.size,
    dirty,
    pending_retries: pendingRetries,
    in_flight: inFlight,
  };
}

/**
 * Start the idle sidebar-title reconciler with the manager's scoped environment.
 * Returns null when explicitly disabled via
 * `GEMINIRON_SIDEBAR_TITLE_RECONCILE_DISABLE=1`.
 */
export function startManagedSidebarTitleReconciler(manager: {
  stateDir: string;
  environment(): Record<string, string | undefined>;
}): SidebarTitleReconcilerHandle | null {
  const env = manager.environment();
  if (env.GEMINIRON_SIDEBAR_TITLE_RECONCILE_DISABLE === "1") return null;
  return startSidebarTitleReconciler(manager.stateDir, { env });
}
