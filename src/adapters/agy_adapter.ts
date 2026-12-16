// Antigravity host adapter: AgentAPI delivery, sidebar decoration, and brain state.
//
// Every external call is asynchronous and bounded. The adapter owns no
// cross-process locks: the Daemon is the single writer for its state root.

import { execFile } from "node:child_process";
import * as os from "node:os";

import { resolveAgentapiInvocation } from "../wake/agentapi";
import {
  mergeConversationState,
  readConversationState,
  updateConversationState,
} from "../shared/conversation_state";
import {
  extractManagedPrefix,
  sidebarPrefixes,
  stripManagedPrefix,
} from "./sidebar_prefix";
import { resolveLsConnection, type LsConnection } from "./agy";
import type {
  BrainStateSnapshot,
  HostAdapter,
  HostCapabilities,
  HostHookEvent,
  SendWakeMessageOptions,
  SidebarTitleState,
  StartConversationOptions,
  WakeDeliveryResult,
} from "./types";

export const AGY_HOST_CAPABILITIES: Readonly<HostCapabilities> = Object.freeze({
  supportsSidecar: true,
  supportsNativeWake: true,
  supportsContextTelemetry: true,
  supportsSidebarTitle: true,
  supportsHookInjection: true,
});

export const AGENTAPI_DEFAULT_TIMEOUT_MS = 15_000;
export const SIDEBAR_TITLE_DEFAULT_DEBOUNCE_MS = 400;
export const SIDEBAR_TITLE_DEFAULT_TIMEOUT_MS = 2_000;
export const BRAIN_STATE_DEFAULT_TTL_MS = 2_000;
export const BRAIN_HOOK_FRESH_MS = 10 * 60_000;
export const BRAIN_HOOK_IDLE_FRESH_MS = 2_000;

export type EnvRecord = Record<string, string | undefined>;

export interface AgentApiExecOptions {
  env?: EnvRecord;
  timeoutMs?: number;
}

export interface AgentApiExecResult {
  stdout: string;
  stderr?: string;
}

export type AgentApiResultLike = string | AgentApiExecResult;

export type AgentApiExecutor = (
  args: string[],
  options?: AgentApiExecOptions,
) => Promise<AgentApiResultLike>;

export interface ExecFileImplOptions {
  env?: EnvRecord;
  timeout?: number;
  maxBuffer?: number;
  encoding?: "utf8";
  windowsHide?: boolean;
  windowsVerbatimArguments?: boolean;
}

export type ExecFileImpl = (
  file: string,
  args: readonly string[],
  options: ExecFileImplOptions,
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => unknown;

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<FetchResponseLike>;

export interface AgentApiCommand {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

export type LsConnectionResolver = (
  conversationId?: string | null,
) => LsConnection | null | Promise<LsConnection | null>;

export interface AgyAdapterOptions {
  env?: EnvRecord;
  homeDir?: string;
  stateDir?: string;
  now?: () => number;
  execAgentApi?: AgentApiExecutor;
  execFileImpl?: ExecFileImpl;
  fetchImpl?: FetchLike;
  lsResolver?: LsConnectionResolver;
  titleDebounceMs?: number;
  titleTimeoutMs?: number;
  brainCacheTtlMs?: number;
  agentApiTimeoutMs?: number;
}

const MAX_ACKED_FAILED_IDS = 200;

interface ConversationTitleEntry {
  baseTitle: string | null;
  lastAppliedPrefix: string;
  ackedFailedIds: Set<string>;
  annotations: Record<string, unknown>;
  pending: SidebarTitleState | null;
  timer: NodeJS.Timeout | null;
  inFlight: Promise<void> | null;
}

interface BrainCacheEntry {
  expiresAt: number;
  value: BrainStateSnapshot | null;
}

interface HookBrainEntry {
  active: boolean;
  at: number;
}

interface LsConfig {
  address: string;
  token: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function asRecordPayload(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function normalizeFailedJobIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const unique = new Set<string>();
  for (const raw of ids) {
    const id = asString(raw);
    if (id) unique.add(id);
  }
  return [...unique].sort();
}

function sameStringArray(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeTitleState(state: SidebarTitleState): SidebarTitleState {
  return {
    runningCount: Math.max(0, Math.trunc(Number(state.runningCount) || 0)),
    failedCount: Math.max(0, Math.trunc(Number(state.failedCount) || 0)),
    failedJobIds: normalizeFailedJobIds(state.failedJobIds),
    pendingCount: Math.max(0, Math.trunc(Number(state.pendingCount) || 0)),
    needsAttention: state.needsAttention === true,
  };
}

function sameTitleState(
  left: SidebarTitleState,
  right: SidebarTitleState,
): boolean {
  return (
    left.runningCount === right.runningCount &&
    left.failedCount === right.failedCount &&
    sameStringArray(left.failedJobIds, right.failedJobIds) &&
    (left.pendingCount ?? 0) === (right.pendingCount ?? 0) &&
    (left.needsAttention === true) === (right.needsAttention === true)
  );
}

function desiredTitlePrefix(state: SidebarTitleState): string {
  const prefixes = sidebarPrefixes();
  if (state.runningCount > 0) return prefixes.running;
  if (state.failedCount > 0 || state.needsAttention === true) {
    return prefixes.attention;
  }
  if ((state.pendingCount ?? 0) > 0) {
    return prefixes.bell;
  }
  return "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

/** Resolve which executable implements the AgentAPI subcommand. */
export function resolveAgentApiCommand(
  args: string[],
  env: EnvRecord = {},
  homeDir: string = os.homedir(),
): AgentApiCommand {
  const injected = asString(env.ANTIGRAVITY_AGENTAPI_EXE);
  if (injected) {
    return { file: injected, args: ["agentapi", ...args] };
  }
  const invocation = resolveAgentapiInvocation(args, { env, homeDir });
  return {
    file: invocation.command,
    args: invocation.args,
    ...(invocation.windowsVerbatimArguments !== undefined
      ? { windowsVerbatimArguments: invocation.windowsVerbatimArguments }
      : {}),
  };
}

function createDefaultExecutor(
  env: EnvRecord,
  homeDir: string,
  execFileImpl: ExecFileImpl,
): AgentApiExecutor {
  return (args, options = {}) =>
    new Promise<AgentApiExecResult>((resolve, reject) => {
      const command = resolveAgentApiCommand(args, env, homeDir);
      const childEnv: EnvRecord = { ...process.env, ...env, ...(options.env ?? {}) };
      execFileImpl(
        command.file,
        command.args,
        {
          env: childEnv,
          timeout: options.timeoutMs ?? AGENTAPI_DEFAULT_TIMEOUT_MS,
          maxBuffer: 10 * 1024 * 1024,
          encoding: "utf8",
          ...(process.platform === "win32" ? { windowsHide: true } : {}),
          ...(command.windowsVerbatimArguments !== undefined
            ? { windowsVerbatimArguments: command.windowsVerbatimArguments }
            : {}),
        },
        (error, stdout, stderr) => {
          if (error) {
            const detail = asString(stderr) || error.message;
            reject(new Error(detail || `agentapi exited with ${error.name}`));
            return;
          }
          resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        },
      );
    });
}

/** Process-wide Antigravity host adapter. */
export class AgyHostAdapter implements HostAdapter {
  readonly name = "agy" as const;
  readonly capabilities: HostCapabilities = AGY_HOST_CAPABILITIES;

  private readonly env: EnvRecord;
  private readonly homeDir: string;
  private readonly stateDir: string | null;
  private readonly now: () => number;
  private readonly execAgentApi: AgentApiExecutor;
  private readonly fetchImpl: FetchLike | null;
  private readonly lsResolver: LsConnectionResolver | null;
  private readonly titleDebounceMs: number;
  private readonly titleTimeoutMs: number;
  private readonly brainCacheTtlMs: number;
  private readonly agentApiTimeoutMs: number;
  private readonly titles = new Map<string, ConversationTitleEntry>();
  private readonly brainCache = new Map<string, BrainCacheEntry>();
  private readonly brainInFlight = new Map<string, Promise<BrainStateSnapshot | null>>();
  private readonly hookBrain = new Map<string, HookBrainEntry>();
  private disposed = false;

  constructor(options: AgyAdapterOptions = {}) {
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir ?? os.homedir();
    this.stateDir = asString(options.stateDir) || null;
    this.now = options.now ?? (() => Date.now());
    this.execAgentApi =
      options.execAgentApi ??
      createDefaultExecutor(
        this.env,
        this.homeDir,
        options.execFileImpl ??
          (execFile as unknown as ExecFileImpl),
      );
    this.fetchImpl =
      options.fetchImpl ??
      (typeof fetch === "function" ? (fetch as unknown as FetchLike) : null);
    this.lsResolver = options.lsResolver ?? null;
    this.titleDebounceMs = Math.max(
      0,
      options.titleDebounceMs ?? SIDEBAR_TITLE_DEFAULT_DEBOUNCE_MS,
    );
    this.titleTimeoutMs = Math.max(
      1,
      options.titleTimeoutMs ?? SIDEBAR_TITLE_DEFAULT_TIMEOUT_MS,
    );
    this.brainCacheTtlMs = Math.max(
      0,
      options.brainCacheTtlMs ?? BRAIN_STATE_DEFAULT_TTL_MS,
    );
    this.agentApiTimeoutMs = Math.max(
      1,
      options.agentApiTimeoutMs ?? AGENTAPI_DEFAULT_TIMEOUT_MS,
    );
  }

  isAvailable(): boolean {
    return Boolean(
      asString(this.env.ANTIGRAVITY_LS_ADDRESS) ||
        asString(this.env.ANTIGRAVITY_SIDECAR_WEB_PORT) ||
        asString(this.env.ANTIGRAVITY_AGENTAPI_EXE),
    );
  }

  async sendWakeMessage(
    opts: SendWakeMessageOptions,
  ): Promise<WakeDeliveryResult> {
    const conversationId = asString(opts.conversationId);
    const message = String(opts.message ?? "");
    if (!conversationId || !message) {
      return {
        ok: false,
        via: "agentapi",
        error: "conversationId and message are required",
      };
    }
    const args = ["send-message"];
    if (asString(opts.title)) args.push(`--title=${asString(opts.title)}`);
    // `--` ends flag parsing so dash-prefixed conversation content stays positional.
    args.push("--", conversationId, message);
    try {
      await this.runAgentApi(args, { projectId: opts.projectId });
      return { ok: true, via: "agentapi" };
    } catch (error) {
      return { ok: false, via: "agentapi", error: errorMessage(error) };
    }
  }

  async startConversation(
    opts: StartConversationOptions,
  ): Promise<Record<string, unknown>> {
    const message = String(opts.message ?? "");
    if (!message) throw new Error("message is required");
    const args = ["new-conversation", `--model=${asString(opts.model) || "flash"}`];
    if (asString(opts.title)) args.push(`--title=${asString(opts.title)}`);
    // `--` keeps prompts that look like flags out of the CLI parser.
    args.push("--", message);
    const payload = await this.runAgentApi(args, { projectId: opts.projectId });
    const record = asRecordPayload(payload);
    return record ?? {};
  }

  async getConversationMetadata(
    conversationId: string,
  ): Promise<Record<string, unknown> | null> {
    const id = asString(conversationId);
    if (!id) return null;
    try {
      const payload = await this.runAgentApi(
        ["get-conversation-metadata", "--", id],
        {},
      );
      return asRecordPayload(payload);
    } catch {
      return null;
    }
  }

  updateSidebarTitle(
    conversationId: string,
    state: SidebarTitleState,
  ): Promise<void> {
    const id = asString(conversationId);
    if (!id || this.disposed) {
      return Promise.resolve();
    }
    const entry = this.titleEntry(id);
    const next = normalizeTitleState(state);
    if (entry.pending !== null && sameTitleState(entry.pending, next)) {
      return Promise.resolve();
    }
    if (
      entry.timer === null &&
      entry.inFlight === null &&
      entry.baseTitle !== null &&
      desiredTitlePrefix(next) === entry.lastAppliedPrefix
    ) {
      return Promise.resolve();
    }
    entry.pending = next;
    if (entry.timer === null) {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        void this.flushTitle(id);
      }, this.titleDebounceMs);
      entry.timer.unref?.();
    }
    return Promise.resolve();
  }

  /** Apply every pending decoration immediately (tests and graceful shutdown). */
  async flushSidebarTitles(): Promise<void> {
    const ids = [...this.titles.keys()];
    await Promise.all(ids.map((id) => this.flushTitle(id)));
  }

  async clearSidebarTitles(conversationIds: readonly string[] = []): Promise<void> {
    if (this.disposed) return;
    const ids = new Set<string>(conversationIds);
    for (const [id, entry] of this.titles) {
      if (entry.lastAppliedPrefix !== "") ids.add(id);
    }
    // Drop any queued decoration first: a timer/state firing after this clear
    // would re-add the very prefix we are removing.
    const pendingClears: Array<Promise<void>> = [];
    for (const id of ids) {
      const entry = this.titleEntry(id);
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.pending = null;
      pendingClears.push(
        (entry.inFlight ?? Promise.resolve()).then(() =>
          this.applyTitleState(
            id,
            entry,
            {
              runningCount: 0,
              failedCount: 0,
              failedJobIds: [],
              pendingCount: 0,
              needsAttention: false,
            },
            { isClear: true },
          ),
        ),
      );
    }
    await Promise.all(pendingClears);
  }

  listDecoratedConversations(): string[] {
    const ids: string[] = [];
    for (const [id, entry] of this.titles) {
      if (entry.lastAppliedPrefix !== "" || entry.pending !== null) {
        ids.push(id);
      }
    }
    return ids;
  }

  async getBrainState(
    conversationId: string,
  ): Promise<BrainStateSnapshot | null> {
    const id = asString(conversationId);
    if (!id || this.disposed) return null;
    const hook = this.hookBrain.get(id);
    if (hook) {
      // Only trust an in-memory `hook: idle` entry briefly (~2s) so a missed
      // PreInvocation push cannot pin the brain to idle for 10 minutes instead
      // of checking LS RPC / fresher local state.
      const freshMs = hook.active ? BRAIN_HOOK_FRESH_MS : BRAIN_HOOK_IDLE_FRESH_MS;
      if (this.now() - hook.at <= freshMs) {
        return this.snapshot(id, hook.active, "hook", hook.active ? "brain_active" : "brain_idle");
      }
    }
    const cached = this.brainCache.get(id);
    if (cached && cached.expiresAt > this.now()) {
      return cached.value;
    }
    const existing = this.brainInFlight.get(id);
    if (existing) return existing;
    const request = this.queryBrainState(id)
      .then((value) => {
        this.brainCache.set(id, {
          expiresAt: this.now() + this.brainCacheTtlMs,
          value,
        });
        return value;
      })
      .finally(() => {
        this.brainInFlight.delete(id);
      });
    this.brainInFlight.set(id, request);
    return request;
  }

  async handleHookEvent(event: HostHookEvent): Promise<void> {
    const id = asString(event.conversationId);
    if (!id) return;
    const active = event.event !== "stop";
    const rawTimestamp = event.timestamp;
    const at =
      typeof rawTimestamp === "number" &&
      Number.isFinite(rawTimestamp) &&
      rawTimestamp > 0
        ? rawTimestamp < 1e12
          ? rawTimestamp * 1000
          : rawTimestamp
        : this.now();
    this.hookBrain.set(id, { active, at });
    this.brainCache.set(id, {
      expiresAt: this.now() + this.brainCacheTtlMs,
      value: this.snapshot(
        id,
        active,
        "hook",
        active ? "brain_active" : "brain_idle",
      ),
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    await this.flushSidebarTitles().catch(() => undefined);
    this.disposed = true;
    for (const entry of this.titles.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.timer = null;
      entry.pending = null;
    }
    this.titles.clear();
    this.brainCache.clear();
    this.brainInFlight.clear();
    this.hookBrain.clear();
  }

  private titleEntry(conversationId: string): ConversationTitleEntry {
    let entry = this.titles.get(conversationId);
    if (!entry) {
      entry = {
        baseTitle: null,
        lastAppliedPrefix: "",
        ackedFailedIds: new Set<string>(),
        annotations: {},
        pending: null,
        timer: null,
        inFlight: null,
      };
      this.titles.set(conversationId, entry);
    }
    return entry;
  }

  private async flushTitle(conversationId: string): Promise<void> {
    const entry = this.titles.get(conversationId);
    if (!entry) return;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.inFlight !== null) {
      await entry.inFlight;
    }
    if (!entry.pending || this.disposed) return;
    if (entry.inFlight === null) {
      entry.inFlight = this.drainTitle(conversationId, entry).finally(() => {
        entry.inFlight = null;
      });
    }
    await entry.inFlight;
    if (entry.pending && !this.disposed) {
      await this.flushTitle(conversationId);
    }
  }

  private async drainTitle(
    conversationId: string,
    entry: ConversationTitleEntry,
  ): Promise<void> {
    for (;;) {
      const state = entry.pending;
      if (!state || this.disposed) return;
      entry.pending = null;
      await this.applyTitleState(conversationId, entry, state);
    }
  }

  private readPersistedSidebarState(conversationId: string): {
    lastPrefix: string;
    ackedFailedIds: string[];
  } {
    if (!this.stateDir) return { lastPrefix: "", ackedFailedIds: [] };
    try {
      const doc = readConversationState(conversationId, this.stateDir);
      const lastPrefix =
        typeof doc.sidebar_last_prefix === "string" ? doc.sidebar_last_prefix : "";
      const ackedFailedIds = Array.isArray(doc.sidebar_acked_failed_ids)
        ? doc.sidebar_acked_failed_ids
            .map((item) => asString(item))
            .filter(Boolean)
        : [];
      return { lastPrefix, ackedFailedIds };
    } catch {
      return { lastPrefix: "", ackedFailedIds: [] };
    }
  }

  private persistSidebarPrefix(conversationId: string, prefix: string): void {
    if (!this.stateDir) return;
    mergeConversationState(conversationId, this.stateDir, {
      conversation_id: conversationId,
      sidebar_last_prefix: prefix,
    });
  }

  private persistManualRedAck(
    conversationId: string,
    entry: ConversationTitleEntry,
    failedJobIds: readonly string[],
  ): void {
    const incoming: string[] = [];
    for (const raw of failedJobIds) {
      const id = asString(raw);
      if (id) {
        entry.ackedFailedIds.add(id);
        incoming.push(id);
      }
    }
    if (!this.stateDir) return;
    updateConversationState(conversationId, this.stateDir, (doc) => {
      const existing = Array.isArray(doc.sidebar_acked_failed_ids)
        ? doc.sidebar_acked_failed_ids
            .map((item) => asString(item))
            .filter(Boolean)
        : [];
      const seen = new Set<string>();
      const merged: string[] = [];
      for (const id of [...existing, ...incoming]) {
        if (!seen.has(id)) {
          seen.add(id);
          merged.push(id);
        }
      }
      const capped =
        merged.length > MAX_ACKED_FAILED_IDS
          ? merged.slice(-MAX_ACKED_FAILED_IDS)
          : merged;
      return {
        conversation_id: conversationId,
        sidebar_last_prefix: "",
        sidebar_acked_failed_ids: capped,
      };
    });
  }

  private isAllFailedAcked(
    conversationId: string,
    entry: ConversationTitleEntry,
    failedJobIds: readonly string[],
  ): boolean {
    if (failedJobIds.length === 0) return false;
    if (this.stateDir) {
      const persisted = this.readPersistedSidebarState(conversationId);
      for (const id of persisted.ackedFailedIds) {
        entry.ackedFailedIds.add(id);
      }
    }
    return failedJobIds.every((id) => entry.ackedFailedIds.has(id));
  }

  private async applyTitleState(
    conversationId: string,
    entry: ConversationTitleEntry,
    state: SidebarTitleState,
    options: { isClear?: boolean } = {},
  ): Promise<void> {
    const isClear = options.isClear === true;
    if (this.fetchImpl === null) {
      if (isClear) this.persistSidebarPrefix(conversationId, "");
      return;
    }
    const prefixes = sidebarPrefixes();
    const attentionPrefix = prefixes.attention;
    let prefix = desiredTitlePrefix(state);
    const failedJobIds = normalizeFailedJobIds(state.failedJobIds);

    if (entry.baseTitle === null) {
      const loaded = await this.loadConversationTitle(
        conversationId,
        entry,
        failedJobIds,
        { isClear },
      );
      if (!loaded) {
        if (isClear) this.persistSidebarPrefix(conversationId, "");
        return;
      }
    } else if (
      !isClear &&
      entry.lastAppliedPrefix === attentionPrefix &&
      prefix !== attentionPrefix &&
      failedJobIds.length > 0
    ) {
      await this.loadConversationTitle(conversationId, entry, failedJobIds, {
        isClear: false,
      });
    }

    const baseTitle = entry.baseTitle ?? "";
    if (!baseTitle) {
      if (isClear) this.persistSidebarPrefix(conversationId, "");
      return;
    }

    if (
      prefix === attentionPrefix &&
      this.isAllFailedAcked(conversationId, entry, failedJobIds)
    ) {
      prefix = (state.pendingCount ?? 0) > 0 ? prefixes.bell : "";
    }

    if (prefix === entry.lastAppliedPrefix) {
      if (isClear) this.persistSidebarPrefix(conversationId, "");
      return;
    }
    const target = `${prefix}${baseTitle}`;
    const ok = await this.updateConversationTitle(conversationId, {
      ...entry.annotations,
      title: target,
    });
    if (!ok) return;
    entry.lastAppliedPrefix = prefix;
    entry.annotations = { ...entry.annotations, title: target };
    this.persistSidebarPrefix(conversationId, prefix);
  }

  private async loadConversationTitle(
    conversationId: string,
    entry: ConversationTitleEntry,
    failedJobIds: readonly string[],
    options: { isClear?: boolean } = {},
  ): Promise<boolean> {
    const isColdStart = entry.baseTitle === null;
    let prevManagedPrefix = entry.lastAppliedPrefix;
    if (isColdStart) {
      const persisted = this.readPersistedSidebarState(conversationId);
      prevManagedPrefix = persisted.lastPrefix;
      for (const id of persisted.ackedFailedIds) {
        entry.ackedFailedIds.add(id);
      }
    }
    const payload = await this.postConversation(
      "GetConversation",
      { conversationId },
      conversationId,
    );
    if (!isRecord(payload)) return false;
    const conversation = isRecord(payload.conversation)
      ? payload.conversation
      : payload;
    const annotations = isRecord(conversation.annotations)
      ? { ...conversation.annotations }
      : {};
    const state = isRecord(conversation.state) ? conversation.state : {};
    const rawTitle = asString(annotations.title);
    const summary = asString(state.summary);
    const baseTitle = stripManagedPrefix(rawTitle || summary);
    if (!baseTitle) return false;
    entry.annotations = annotations;
    entry.baseTitle = baseTitle;
    const managedTitle = rawTitle || summary;
    const livePrefix = extractManagedPrefix(managedTitle);
    const attentionPrefix = sidebarPrefixes().attention;
    if (
      options.isClear !== true &&
      prevManagedPrefix === attentionPrefix &&
      livePrefix === ""
    ) {
      this.persistManualRedAck(conversationId, entry, failedJobIds);
      entry.lastAppliedPrefix = "";
      return true;
    }
    entry.lastAppliedPrefix = livePrefix;
    return true;
  }

  private async updateConversationTitle(
    conversationId: string,
    annotations: Record<string, unknown>,
  ): Promise<boolean> {
    const payload = await this.postConversation(
      "UpdateConversation",
      { conversationId, annotations },
      conversationId,
    );
    return payload !== null;
  }

  private async postConversation(
    method: string,
    body: Record<string, unknown>,
    conversationId?: string | null,
  ): Promise<unknown> {
    if (this.fetchImpl === null) return null;
    const config = await this.resolveConnection(conversationId);
    if (config === null) return null;
    try {
      const response = await this.fetchImpl(this.conversationUrl(config, method), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": config.token,
        },
        body: JSON.stringify(body),
        signal: timeoutSignal(this.titleTimeoutMs),
      });
      if (!response.ok) return null;
      return await response.json().catch(() => null);
    } catch {
      return null;
    }
  }

  private queryBrainState(
    conversationId: string,
  ): Promise<BrainStateSnapshot | null> {
    if (this.fetchImpl === null) {
      return Promise.resolve(null);
    }
    return this.postConversation(
      "GetConversation",
      { conversationId },
      conversationId,
    ).then((payload) => {
      if (!isRecord(payload)) return null;
      const state = isRecord(payload.state) ? payload.state : payload;
      const runState = asString(state.runState ?? state.run_state);
      if (runState === "RUN_STATE_RUNNING") {
        return this.snapshot(conversationId, true, "ls_rpc", runState);
      }
      if (runState === "RUN_STATE_IDLE") {
        return this.snapshot(conversationId, false, "ls_rpc", runState);
      }
      return null;
    });
  }

  private snapshot(
    conversationId: string,
    active: boolean,
    source: string,
    reason: string | null,
  ): BrainStateSnapshot {
    return {
      conversation_id: conversationId,
      brain_active: active,
      source,
      reason,
      updated_at: new Date(this.now()).toISOString(),
    };
  }

  private async resolveConnection(
    conversationId?: string | null,
  ): Promise<LsConfig | null> {
    if (this.lsResolver !== null) {
      try {
        const resolved = await this.lsResolver(conversationId);
        const address = asString(resolved?.address);
        const token = asString(resolved?.token);
        if (address && token) return { address, token };
      } catch {
        // A resolver failure falls through to environment discovery.
      }
    }
    const liveAddress = asString(process.env.ANTIGRAVITY_LS_ADDRESS);
    const liveToken = asString(process.env.ANTIGRAVITY_CSRF_TOKEN);
    const capturedAddress = asString(this.env.ANTIGRAVITY_LS_ADDRESS);
    const capturedToken = asString(this.env.ANTIGRAVITY_CSRF_TOKEN);
    const address = liveAddress || capturedAddress;
    const token = liveToken || capturedToken;
    if (address && token) return { address, token };
    if (this.lsResolver !== null) return null;
    const hub =
      resolveLsConnection(process.env) ?? resolveLsConnection(this.env);
    if (hub && asString(hub.address) && asString(hub.token)) {
      return { address: hub.address, token: hub.token };
    }
    return null;
  }

  private normalizedAddress(address: string): string {
    return /^https?:\/\//i.test(address)
      ? address
      : `http://${address}`;
  }

  private conversationUrl(config: LsConfig, method: string): string {
    const base = this.normalizedAddress(config.address).replace(/\/+$/, "");
    return `${base}/product.v1.ConversationService/${method}`;
  }

  private async runAgentApi(
    args: string[],
    options: { projectId?: string },
  ): Promise<unknown> {
    const env: EnvRecord = { ...this.env };
    const connection = await this.resolveConnection();
    if (connection !== null) {
      env.ANTIGRAVITY_LS_ADDRESS = this.normalizedAddress(connection.address);
      env.ANTIGRAVITY_CSRF_TOKEN = connection.token;
    }
    if (asString(options.projectId)) {
      env.ANTIGRAVITY_PROJECT_ID = asString(options.projectId);
    }
    const result = await this.execAgentApi(args, {
      env,
      timeoutMs: this.agentApiTimeoutMs,
    });
    const stdout = typeof result === "string" ? result : result.stdout;
    return parseJson(String(stdout ?? ""));
  }
}
