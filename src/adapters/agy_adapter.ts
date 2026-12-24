// Antigravity host adapter: AgentAPI delivery, sidebar decoration, brain state,
// and host path/origin/verification primitives.
//
// Every external call is asynchronous and bounded. The adapter owns no
// cross-process locks: the Daemon is the single writer for its state root.

import { execFile } from "node:child_process";
import * as os from "node:os";

import { asString, isRecord } from "../shared/utils";
import {
  mergeConversationState,
  readConversationState,
  updateConversationState,
} from "../shared/conversation_state";
import { listConversationStateIds } from "../shared/state_db";
import {
  extractManagedPrefix,
  matchManagedPrefix,
  sidebarPrefixes,
  stripManagedPrefix,
} from "./sidebar_prefix";
import {
  agyContextProvider,
  agyHookProtocol,
  captureOriginLs,
  clearBrainRpcCache,
  conversationServiceUrl,
  findWakeMarker,
  hasAgentapiBinary,
  inspectPresenceLock,
  isAntigravityArtifactPath,
  matchAntigravityBrainRoot,
  parseConversationRunState,
  probeAntigravityWakeReadiness,
  queryConversationRunState,
  readConversationStepHead,
  readWakeAnchor,
  resolveAgentapiInvocation,
  resolveAntigravityBrainRoots,
  resolveAntigravityCliDataDir,
  resolveAntigravityConversationId,
  resolveAntigravityDataDir,
  resolveAntigravityPluginsDir,
  resolveAntigravitySecretEnvValues,
  resolveAntigravitySidecarConfig,
  resolveAntigravityTranscriptPath,
  resolveLsConnection,
  resolveLsIdentity,
  resolveTargetHubsForConversation,
  scrubWakeDetail,
  sendWake,
  transcriptPathInBrainDir,
  type LsConnection,
} from "./agy";
import type {
  BrainStateSnapshot,
  ConversationRunStateQueryOptions,
  ConversationStepHead,
  ConversationStepHeadOptions,
  HostAdapter,
  HostCapabilities,
  HostContextProvider,
  HostHookEvent,
  HostHookProtocol,
  HostPathOptions,
  HostSidecarConfig,
  HostWakeReadiness,
  HostWakeVerifyOptions,
  HostWakeVerifyResult,
  HubTargetResolution,
  LsIdentity,
  OriginLs,
  ResolveWakeTargetOptions,
  ResolveWindowIdentityOptions,
  SendWakeHubOptions,
  SendWakeMessageOptions,
  SidebarTitleState,
  StartConversationOptions,
  WakeAnchor,
  WakeDeliveryResult,
  WakeSendResult,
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

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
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

function normalizeTitleState(state: SidebarTitleState): SidebarTitleState {
  return {
    runningCount: Math.max(0, Math.trunc(Number(state.runningCount) || 0)),
    failedCount: Math.max(0, Math.trunc(Number(state.failedCount) || 0)),
    failedJobIds: normalizeFailedJobIds(state.failedJobIds),
    pendingCount: Math.max(0, Math.trunc(Number(state.pendingCount) || 0)),
    needsAttention: state.needsAttention === true,
  };
}

function sameTitleState(left: SidebarTitleState, right: SidebarTitleState): boolean {
  const a = left.failedJobIds ?? [];
  const b = right.failedJobIds ?? [];
  return (
    left.runningCount === right.runningCount &&
    left.failedCount === right.failedCount &&
    (left.pendingCount ?? 0) === (right.pendingCount ?? 0) &&
    (left.needsAttention === true) === (right.needsAttention === true) &&
    a.length === b.length &&
    a.every((id, index) => id === b[index])
  );
}

function desiredTitlePrefix(state: SidebarTitleState): string {
  const prefixes = sidebarPrefixes();
  if (state.runningCount > 0) return prefixes.running;
  if (state.failedCount > 0 || state.needsAttention === true) return prefixes.attention;
  return (state.pendingCount ?? 0) > 0 ? prefixes.bell : "";
}

function timeoutSignal(timeoutMs: number): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
}

/** Resolve which executable implements the AgentAPI subcommand. */
export function resolveAgentApiCommand(
  args: string[],
  env: EnvRecord = {},
  homeDir: string = os.homedir(),
): AgentApiCommand {
  const injected = asString(env.ANTIGRAVITY_AGENTAPI_EXE);
  if (injected) return { file: injected, args: ["agentapi", ...args] };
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
      execFileImpl(
        command.file,
        command.args,
        {
          env: { ...process.env, ...env, ...(options.env ?? {}) },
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
            reject(new Error(asString(stderr) || error.message || `agentapi exited with ${error.name}`));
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
        options.execFileImpl ?? (execFile as unknown as ExecFileImpl),
      );
    this.fetchImpl =
      options.fetchImpl ??
      (typeof fetch === "function" ? (fetch as unknown as FetchLike) : null);
    this.lsResolver = options.lsResolver ?? null;
    this.titleDebounceMs = Math.max(0, options.titleDebounceMs ?? SIDEBAR_TITLE_DEFAULT_DEBOUNCE_MS);
    this.titleTimeoutMs = Math.max(1, options.titleTimeoutMs ?? SIDEBAR_TITLE_DEFAULT_TIMEOUT_MS);
    this.brainCacheTtlMs = Math.max(0, options.brainCacheTtlMs ?? BRAIN_STATE_DEFAULT_TTL_MS);
    this.agentApiTimeoutMs = Math.max(1, options.agentApiTimeoutMs ?? AGENTAPI_DEFAULT_TIMEOUT_MS);
  }

  isAvailable(): boolean {
    return Boolean(
      asString(this.env.ANTIGRAVITY_LS_ADDRESS) ||
        asString(this.env.ANTIGRAVITY_SIDECAR_WEB_PORT) ||
        asString(this.env.ANTIGRAVITY_AGENTAPI_EXE),
    );
  }

  resolveDataDir(options: HostPathOptions = {}): string {
    return resolveAntigravityDataDir({
      platform: options.platform,
      homedir: options.homeDir ?? this.homeDir,
      env: options.env ?? this.env,
    });
  }

  resolveCliDataDir(options: HostPathOptions = {}): string {
    return resolveAntigravityCliDataDir({
      platform: options.platform,
      homedir: options.homeDir ?? this.homeDir,
      env: options.env ?? this.env,
    });
  }

  resolvePluginsDir(options: HostPathOptions = {}): string {
    return resolveAntigravityPluginsDir({
      platform: options.platform,
      homedir: options.homeDir ?? this.homeDir,
      env: options.env ?? this.env,
    });
  }

  resolveConversationId(env: Record<string, string | undefined> = this.env): string | null {
    return resolveAntigravityConversationId(env);
  }

  resolveSidecarConfig(env: Record<string, string | undefined> = this.env): HostSidecarConfig {
    return resolveAntigravitySidecarConfig(env, { homedir: this.homeDir });
  }

  resolveSecretEnvValues(
    env: Record<string, string | undefined> = this.env,
  ): Array<string | null | undefined> {
    return resolveAntigravitySecretEnvValues(env);
  }

  probeWakeReadiness(options: {
    hostDataDir?: string | null;
    env?: Record<string, string | undefined>;
  } = {}): Promise<HostWakeReadiness> {
    const dir =
      asString(options.hostDataDir) ||
      this.resolveDataDir({ env: options.env ?? this.env });
    return probeAntigravityWakeReadiness(dir);
  }

  probeNativeWakeBinary(options: HostPathOptions = {}): boolean {
    const platform =
      options.platform === "win32" || options.platform === "darwin" || options.platform === "linux"
        ? options.platform
        : process.platform;
    return hasAgentapiBinary({
      env: options.env ?? this.env,
      platform,
      homeDir: options.homeDir ?? this.homeDir,
    });
  }

  getContextProvider(): HostContextProvider {
    return agyContextProvider;
  }

  getHookProtocol(): HostHookProtocol {
    return agyHookProtocol;
  }

  getTranscriptPath(conversationId: string, dataDir?: string): string | null {
    const id = asString(conversationId);
    if (!id) return null;
    return resolveAntigravityTranscriptPath(id, dataDir ?? this.resolveDataDir());
  }

  getTranscriptPathInBrainDir(brainDir: string, conversationId: string): string | null {
    const id = asString(conversationId);
    const root = asString(brainDir);
    if (!id || !root) return null;
    return transcriptPathInBrainDir(root, id);
  }

  isHostArtifactPath(
    candidatePath: string,
    options?: { brainOnly?: boolean },
  ): boolean {
    if (options?.brainOnly) {
      const normalized = candidatePath.replace(/\\/g, "/");
      const key =
        process.platform === "win32" || process.platform === "darwin"
          ? normalized.toLowerCase()
          : normalized;
      return matchAntigravityBrainRoot(key) !== null;
    }
    return isAntigravityArtifactPath(candidatePath);
  }

  resolveArtifactRoots(options: HostPathOptions = {}): string[] {
    return resolveAntigravityBrainRoots({
      platform: options.platform,
      homedir: options.homeDir ?? this.homeDir,
      env: options.env ?? this.env,
    });
  }

  inspectPresenceLock(
    conversationId: string,
    dataDir?: string,
  ): {
    state: "absent" | "unheld" | "held" | "advisory" | "indeterminate";
    aliveOwnerPids: number[];
  } {
    const lock = inspectPresenceLock(conversationId, {
      agyDataDir: dataDir ?? this.resolveDataDir(),
    });
    return { state: lock.state, aliveOwnerPids: lock.aliveOwnerPids };
  }

  readWakeAnchor(
    conversationId: string,
    options: { dataDir?: string; nowSec?: number } = {},
  ): WakeAnchor | null {
    return readWakeAnchor(conversationId, {
      appDataDir: options.dataDir ?? this.resolveDataDir(),
      nowSec: options.nowSec,
    });
  }

  captureOriginContext(
    options: Record<string, unknown> = {},
  ): OriginLs | null {
    const opts = options as Record<string, unknown>;
    const dataDir =
      asString(opts.hostDataDir ?? opts.agyDataDir) || this.resolveDataDir();
    return captureOriginLs({
      env: this.env,
      agyDataDir: dataDir,
      ...(options as Parameters<typeof captureOriginLs>[0]),
    });
  }

  resolveWindowIdentity(
    options: ResolveWindowIdentityOptions = {},
  ): LsIdentity {
    return resolveLsIdentity({
      env: this.env,
      agyDataDir: options.hostDataDir ?? this.resolveDataDir(),
      ...options,
    });
  }

  resolveWakeTarget(
    conversationId: string,
    options: ResolveWakeTargetOptions = {},
  ): Promise<HubTargetResolution> {
    return resolveTargetHubsForConversation(conversationId, {
      agyDataDir: options.hostDataDir ?? this.resolveDataDir(),
      ...options,
    });
  }

  readConversationStepHead(
    conversationId: string,
    options: ConversationStepHeadOptions = {},
  ): ConversationStepHead {
    return readConversationStepHead(conversationId, {
      hostDataDir: options.hostDataDir ?? this.resolveDataDir(),
      ...options,
    });
  }

  queryConversationRunState(
    conversationId: string | null | undefined,
    options: ConversationRunStateQueryOptions = {},
  ): Promise<boolean | null> {
    return queryConversationRunState(conversationId, {
      env: this.env,
      ...options,
    });
  }

  clearBrainRpcCache(): void {
    clearBrainRpcCache();
  }

  verifyWakeDelivery(options: HostWakeVerifyOptions): HostWakeVerifyResult {
    const found = findWakeMarker(options.conversationId, options.wakeToken, {
      agyDataDir: options.dataDir ?? this.resolveDataDir(),
    });
    return {
      verified: found,
      reason: found ? "marker_observed" : "marker_not_found",
    };
  }

  sendWakeToHub(
    conversationId: string,
    message: string,
    options: SendWakeHubOptions = {},
  ): Promise<WakeSendResult> {
    return sendWake(conversationId, message, options);
  }

  scrubWakeDetail(
    text: string,
    secrets: Array<string | null | undefined> = [],
  ): string {
    return scrubWakeDetail(text, secrets);
  }

  async sendWakeMessage(opts: SendWakeMessageOptions): Promise<WakeDeliveryResult> {
    const conversationId = asString(opts.conversationId);
    const message = String(opts.message ?? "");
    if (!conversationId || !message) {
      return { ok: false, via: "agentapi", error: "conversationId and message are required" };
    }
    const args = ["send-message"];
    if (asString(opts.title)) args.push(`--title=${asString(opts.title)}`);
    args.push("--", conversationId, message);
    try {
      await this.runAgentApi(args, { projectId: opts.projectId });
      return { ok: true, via: "agentapi" };
    } catch (error) {
      return {
        ok: false,
        via: "agentapi",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async startConversation(opts: StartConversationOptions): Promise<Record<string, unknown>> {
    const message = String(opts.message ?? "");
    if (!message) throw new Error("message is required");
    const args = ["new-conversation", `--model=${asString(opts.model) || "flash"}`];
    if (asString(opts.title)) args.push(`--title=${asString(opts.title)}`);
    args.push("--", message);
    const payload = await this.runAgentApi(args, { projectId: opts.projectId });
    return isRecord(payload) ? payload : {};
  }

  async getConversationMetadata(
    conversationId: string,
  ): Promise<Record<string, unknown> | null> {
    const id = asString(conversationId);
    if (!id) return null;
    try {
      const payload = await this.runAgentApi(["get-conversation-metadata", "--", id], {});
      return isRecord(payload) ? payload : null;
    } catch {
      return null;
    }
  }

  updateSidebarTitle(conversationId: string, state: SidebarTitleState): Promise<void> {
    const id = asString(conversationId);
    if (!id || this.disposed) return Promise.resolve();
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
    await Promise.all([...this.titles.keys()].map((id) => this.flushTitle(id)));
  }

  async clearSidebarTitles(conversationIds: readonly string[] = []): Promise<void> {
    if (this.disposed) return;
    const ids = new Set<string>(conversationIds);
    for (const [id, entry] of this.titles) {
      if (entry.lastAppliedPrefix !== "") ids.add(id);
    }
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
    const ids = new Set<string>();
    for (const [id, entry] of this.titles) {
      if (entry.lastAppliedPrefix !== "" || entry.pending !== null) ids.add(id);
    }
    if (this.stateDir) {
      try {
        for (const id of listConversationStateIds(this.stateDir)) {
          if (this.readPersistedSidebarState(id).lastPrefix !== "") ids.add(id);
        }
      } catch {
        // State discovery is best-effort; in-memory decorations still count.
      }
    }
    return [...ids];
  }

  async getBrainState(conversationId: string): Promise<BrainStateSnapshot | null> {
    const id = asString(conversationId);
    if (!id || this.disposed) return null;
    const hook = this.hookBrain.get(id);
    if (hook) {
      const freshMs = hook.active ? BRAIN_HOOK_FRESH_MS : BRAIN_HOOK_IDLE_FRESH_MS;
      if (this.now() - hook.at <= freshMs) {
        return this.snapshot(id, hook.active, "hook", hook.active ? "brain_active" : "brain_idle");
      }
    }
    const cached = this.brainCache.get(id);
    if (cached && cached.expiresAt > this.now()) return cached.value;
    const existing = this.brainInFlight.get(id);
    if (existing) return existing;
    const request = this.queryBrainState(id)
      .then((value) => {
        this.brainCache.set(id, { expiresAt: this.now() + this.brainCacheTtlMs, value });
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
      typeof rawTimestamp === "number" && Number.isFinite(rawTimestamp) && rawTimestamp > 0
        ? rawTimestamp < 1e12
          ? rawTimestamp * 1000
          : rawTimestamp
        : this.now();
    this.hookBrain.set(id, { active, at });
    this.brainCache.set(id, {
      expiresAt: this.now() + this.brainCacheTtlMs,
      value: this.snapshot(id, active, "hook", active ? "brain_active" : "brain_idle"),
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
    if (entry.inFlight !== null) await entry.inFlight;
    if (!entry.pending || this.disposed) return;
    if (entry.inFlight === null) {
      entry.inFlight = this.drainTitle(conversationId, entry).finally(() => {
        entry.inFlight = null;
      });
    }
    await entry.inFlight;
    if (entry.pending && !this.disposed) await this.flushTitle(conversationId);
  }

  private async drainTitle(
    conversationId: string,
    entry: ConversationTitleEntry,
  ): Promise<void> {
    while (entry.pending && !this.disposed) {
      const state = entry.pending;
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
      return {
        lastPrefix: typeof doc.sidebar_last_prefix === "string" ? doc.sidebar_last_prefix : "",
        ackedFailedIds: Array.isArray(doc.sidebar_acked_failed_ids)
          ? doc.sidebar_acked_failed_ids.map((item) => asString(item)).filter(Boolean)
          : [],
      };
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
    const incoming = failedJobIds.map((raw) => asString(raw)).filter(Boolean);
    for (const id of incoming) entry.ackedFailedIds.add(id);
    if (!this.stateDir) return;
    updateConversationState(conversationId, this.stateDir, (doc) => {
      const existing = Array.isArray(doc.sidebar_acked_failed_ids)
        ? doc.sidebar_acked_failed_ids.map((item) => asString(item)).filter(Boolean)
        : [];
      const merged = [...new Set([...existing, ...incoming])];
      return {
        conversation_id: conversationId,
        sidebar_last_prefix: "",
        sidebar_acked_failed_ids:
          merged.length > MAX_ACKED_FAILED_IDS ? merged.slice(-MAX_ACKED_FAILED_IDS) : merged,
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
      for (const id of this.readPersistedSidebarState(conversationId).ackedFailedIds) {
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

    if (
      entry.baseTitle !== null &&
      prefix === attentionPrefix &&
      this.isAllFailedAcked(conversationId, entry, failedJobIds)
    ) {
      prefix = (state.pendingCount ?? 0) > 0 ? prefixes.bell : "";
    }

    const needsRefresh =
      entry.baseTitle === null || isClear || prefix !== entry.lastAppliedPrefix;

    let prevManagedPrefix = entry.lastAppliedPrefix;
    let manualRedAcked = false;
    if (needsRefresh) {
      const loaded = await this.loadConversationTitle(conversationId, entry, failedJobIds, {
        isClear,
      });
      if (!loaded.ok) {
        if (isClear) this.persistSidebarPrefix(conversationId, "");
        return;
      }
      prevManagedPrefix = loaded.prevManagedPrefix;
      manualRedAcked = loaded.manualRedAcked;
    }

    const baseTitle = entry.baseTitle ?? "";
    if (!baseTitle) {
      if (isClear) this.persistSidebarPrefix(conversationId, "");
      return;
    }
    if (prefix === attentionPrefix && this.isAllFailedAcked(conversationId, entry, failedJobIds)) {
      prefix = (state.pendingCount ?? 0) > 0 ? prefixes.bell : "";
    }
    if (prefix === entry.lastAppliedPrefix) {
      if (isClear || (!manualRedAcked && prevManagedPrefix !== entry.lastAppliedPrefix)) {
        this.persistSidebarPrefix(conversationId, prefix);
      }
      return;
    }
    const target = `${prefix}${baseTitle}`;
    const ok =
      (await this.postConversation(
        "UpdateConversation",
        { conversationId, annotations: { ...entry.annotations, title: target } },
        conversationId,
      )) !== null;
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
  ): Promise<{ ok: boolean; prevManagedPrefix: string; manualRedAcked: boolean }> {
    let prevManagedPrefix = entry.lastAppliedPrefix;
    if (entry.baseTitle === null) {
      const persisted = this.readPersistedSidebarState(conversationId);
      prevManagedPrefix = persisted.lastPrefix;
      for (const id of persisted.ackedFailedIds) entry.ackedFailedIds.add(id);
    }
    const payload = await this.postConversation("GetConversation", { conversationId }, conversationId);
    if (!isRecord(payload)) {
      return { ok: false, prevManagedPrefix, manualRedAcked: false };
    }
    const conversation = isRecord(payload.conversation) ? payload.conversation : payload;
    const annotations = isRecord(conversation.annotations) ? { ...conversation.annotations } : {};
    const state = isRecord(conversation.state) ? conversation.state : {};
    const managedTitle = asString(annotations.title) || asString(state.summary);
    if (this.stateDir) {
      const matched =
        prevManagedPrefix === ""
          ? ""
          : matchManagedPrefix(managedTitle, prevManagedPrefix);
      const baseTitle =
        prevManagedPrefix === ""
          ? managedTitle
          : matched
            ? managedTitle.slice(matched.length)
            : managedTitle;
      if (!baseTitle) {
        return { ok: false, prevManagedPrefix, manualRedAcked: false };
      }
      entry.annotations = annotations;
      entry.baseTitle = baseTitle;
      if (prevManagedPrefix === "") {
        entry.lastAppliedPrefix = "";
        return { ok: true, prevManagedPrefix, manualRedAcked: false };
      }
      if (matched) {
        entry.lastAppliedPrefix = prevManagedPrefix;
        return { ok: true, prevManagedPrefix, manualRedAcked: false };
      }
      entry.lastAppliedPrefix = "";
      if (
        options.isClear !== true &&
        prevManagedPrefix === sidebarPrefixes().attention
      ) {
        this.persistManualRedAck(conversationId, entry, failedJobIds);
        return { ok: true, prevManagedPrefix, manualRedAcked: true };
      }
      return { ok: true, prevManagedPrefix, manualRedAcked: false };
    }
    const baseTitle = stripManagedPrefix(managedTitle);
    if (!baseTitle) {
      return { ok: false, prevManagedPrefix, manualRedAcked: false };
    }
    entry.annotations = annotations;
    entry.baseTitle = baseTitle;
    const livePrefix = extractManagedPrefix(managedTitle);
    if (
      options.isClear !== true &&
      prevManagedPrefix === sidebarPrefixes().attention &&
      livePrefix === ""
    ) {
      this.persistManualRedAck(conversationId, entry, failedJobIds);
      entry.lastAppliedPrefix = "";
      return { ok: true, prevManagedPrefix, manualRedAcked: true };
    }
    entry.lastAppliedPrefix = livePrefix;
    return { ok: true, prevManagedPrefix, manualRedAcked: false };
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
      const response = await this.fetchImpl(conversationServiceUrl(config.address, method), {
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

  private async queryBrainState(
    conversationId: string,
  ): Promise<BrainStateSnapshot | null> {
    if (this.fetchImpl === null) return null;
    const payload = await this.postConversation("GetConversation", { conversationId }, conversationId);
    const active = parseConversationRunState(payload);
    if (active === null) return null;
    return this.snapshot(
      conversationId,
      active,
      "ls_rpc",
      active ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE",
    );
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
  ): Promise<LsConnection | null> {
    if (this.lsResolver !== null) {
      try {
        const resolved = await this.lsResolver(conversationId);
        const address = asString(resolved?.address);
        const token = asString(resolved?.token);
        if (address && token) return { address, token };
      } catch {
        // Fall through to environment discovery.
      }
    }
    const address =
      asString(process.env.ANTIGRAVITY_LS_ADDRESS) || asString(this.env.ANTIGRAVITY_LS_ADDRESS);
    const token =
      asString(process.env.ANTIGRAVITY_CSRF_TOKEN) || asString(this.env.ANTIGRAVITY_CSRF_TOKEN);
    if (address && token) return { address, token };
    if (this.lsResolver !== null) return null;
    const hub = resolveLsConnection(process.env) ?? resolveLsConnection(this.env);
    return hub && asString(hub.address) && asString(hub.token)
      ? { address: hub.address, token: hub.token }
      : null;
  }

  private async runAgentApi(
    args: string[],
    options: { projectId?: string },
  ): Promise<unknown> {
    const env: EnvRecord = { ...this.env };
    const connection = await this.resolveConnection();
    if (connection !== null) {
      env.ANTIGRAVITY_LS_ADDRESS = /^https?:\/\//i.test(connection.address)
        ? connection.address
        : `http://${connection.address}`;
      env.ANTIGRAVITY_CSRF_TOKEN = connection.token;
    }
    if (asString(options.projectId)) {
      env.ANTIGRAVITY_PROJECT_ID = asString(options.projectId);
    }
    const result = await this.execAgentApi(args, { env, timeoutMs: this.agentApiTimeoutMs });
    return parseJson(String(typeof result === "string" ? result : result.stdout ?? ""));
  }
}
