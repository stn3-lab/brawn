// Codex host adapter: thread discovery, rollout JSONL context telemetry,
// hooks.json wire protocol, and event-driven wait_for_tasks MCP sync semantics.

import * as fs from "node:fs";
import * as os from "node:os";

import { asString, isDict, readBoundedTail } from "../shared/utils";
import {
  codexContextProvider,
  codexHookProtocol,
  evaluateCodexTranscriptEntryPending,
  findCodexRolloutPath,
  hasCodexEnv,
  probeCodexBinary,
  readCodexThreadMeta,
  resolveActiveThreadForCwd,
  resolveCodexHome,
  resolveCodexPluginsDir,
  resolveCodexThreadId,
} from "./codex";
import {
  emptyConversationStepHead,
  scrubGenericWakeDetail,
  type BrainStateSnapshot,
  type ConversationRunStateQueryOptions,
  type ConversationStepHead,
  type ConversationStepHeadOptions,
  type HostAdapter,
  type HostCapabilities,
  type HostContextProvider,
  type HostHookEvent,
  type HostHookProtocol,
  type HostPathOptions,
  type HostSidecarConfig,
  type HostWakeReadiness,
  type HostWakeVerifyOptions,
  type HostWakeVerifyResult,
  type HubTargetResolution,
  type LsIdentity,
  type OriginLs,
  type ResolveActiveConversationOptions,
  type ResolveWakeTargetOptions,
  type ResolveWindowIdentityOptions,
  type SendWakeHubOptions,
  type SendWakeMessageOptions,
  type SidebarTitleState,
  type WakeAnchor,
  type WakeDeliveryResult,
  type WakeSendResult,
} from "./types";

export const CODEX_HOST_CAPABILITIES: Readonly<HostCapabilities> = Object.freeze({
  supportsSidecar: false,
  supportsNativeWake: false,
  supportsContextTelemetry: true,
  supportsSidebarTitle: false,
  supportsHookInjection: false,
});

export interface CodexAdapterOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  platform?: NodeJS.Platform | string;
}

function lastNonEmptyJsonLine(filePath: string): Record<string, any> | null {
  const tail = readBoundedTail(filePath, 64 * 1024);
  if (!tail) return null;
  const lines = tail.split(/\r\n|\n|\r/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (isDict(parsed)) return parsed;
    } catch {
      continue;
    }
  }
  return null;
}

export class CodexHostAdapter implements HostAdapter {
  readonly name = "codex" as const;
  readonly capabilities: HostCapabilities = CODEX_HOST_CAPABILITIES;

  private readonly env: Record<string, string | undefined>;
  private readonly homeDir: string;
  private readonly platform?: NodeJS.Platform | string;

  constructor(options: CodexAdapterOptions = {}) {
    this.env = options.env ?? process.env;
    this.homeDir = asString(options.homeDir) || os.homedir();
    this.platform = options.platform;
  }

  isAvailable(): boolean {
    if (hasCodexEnv(this.env)) return true;
    return (
      probeCodexBinary({
        env: this.env,
        homeDir: this.homeDir,
        platform: this.platform,
      }) !== null
    );
  }

  resolveDataDir(options?: HostPathOptions): string {
    return resolveCodexHome({
      env: options?.env ?? this.env,
      homeDir: options?.homeDir ?? this.homeDir,
      platform: options?.platform ?? this.platform,
    });
  }

  resolveCliDataDir(options?: HostPathOptions): string {
    return this.resolveDataDir(options);
  }

  resolvePluginsDir(options?: HostPathOptions): string {
    return resolveCodexPluginsDir({
      env: options?.env ?? this.env,
      homeDir: options?.homeDir ?? this.homeDir,
      platform: options?.platform ?? this.platform,
    });
  }

  resolveConversationId(env?: Record<string, string | undefined>): string | null {
    return resolveCodexThreadId(env ?? this.env);
  }

  resolveActiveConversationForCwd(
    cwd: string,
    options?: ResolveActiveConversationOptions,
  ): string | null {
    return resolveActiveThreadForCwd(cwd, {
      codexHome: asString(options?.hostDataDir) || this.resolveDataDir(),
      excludeThreadIds: options?.excludeIds,
      maxAgeSec: options?.maxAgeSec,
      nowMs: options?.nowMs,
    });
  }

  resolveSidecarConfig(_env?: Record<string, string | undefined>): HostSidecarConfig {
    return { webPort: null, uiToken: null, preloadPath: null };
  }

  resolveSecretEnvValues(_env?: Record<string, string | undefined>): Array<string | null | undefined> {
    return [];
  }

  async probeWakeReadiness(): Promise<HostWakeReadiness> {
    return {
      status: "unavailable",
      detail: "Codex uses event-driven wait_for_tasks MCP sync (no host push-wake RPC)",
    };
  }

  probeNativeWakeBinary(_options?: HostPathOptions): boolean {
    return false;
  }

  getContextProvider(): HostContextProvider {
    return codexContextProvider;
  }

  getHookProtocol(): HostHookProtocol {
    return codexHookProtocol;
  }

  getTranscriptPath(conversationId: string, dataDir?: string): string | null {
    const id = asString(conversationId);
    if (!id) return null;
    return findCodexRolloutPath(id, asString(dataDir) || this.resolveDataDir());
  }

  getTranscriptPathInBrainDir(_brainDir: string, _conversationId: string): string | null {
    return null;
  }

  isHostArtifactPath(_candidatePath: string, _options?: { brainOnly?: boolean }): boolean {
    return false;
  }

  resolveArtifactRoots(_options?: HostPathOptions): string[] {
    return [];
  }

  inspectPresenceLock(): { state: "absent"; aliveOwnerPids: number[] } {
    return { state: "absent", aliveOwnerPids: [] };
  }

  readWakeAnchor(): WakeAnchor | null {
    return null;
  }

  captureOriginContext(_options?: Record<string, unknown>): OriginLs | null {
    return null;
  }

  resolveWindowIdentity(options?: ResolveWindowIdentityOptions): LsIdentity {
    const env = options?.env ?? this.env;
    const threadId = asString(options?.conversationId) || resolveCodexThreadId(env);
    const pid =
      typeof options?.ppid === "number" && Number.isInteger(options.ppid) && options.ppid > 0
        ? options.ppid
        : null;
    const scopeKey = threadId
      ? `codex:${threadId}`
      : pid !== null
        ? `pid:${pid}`
        : "codex:unknown";
    return {
      scopeKey,
      pid,
      httpPort: null,
      httpsPort: null,
      lsVersion: null,
      hubFile: null,
    };
  }

  async resolveWakeTarget(
    _conversationId: string,
    _options?: ResolveWakeTargetOptions,
  ): Promise<HubTargetResolution> {
    return {
      hub: null,
      hubs: [],
      target: null,
      reason: "no_live_hub",
      ownerPid: null,
      lockedByLiveHub: false,
      liveHubCount: 0,
      detail: "codex_event_driven_mcp",
    };
  }

  readConversationStepHead(
    conversationId: string,
    options?: ConversationStepHeadOptions,
  ): ConversationStepHead {
    const base = emptyConversationStepHead(conversationId);
    const dataDir = asString(options?.hostDataDir) || this.resolveDataDir();
    const transcriptPath =
      asString(options?.transcriptPath) || findCodexRolloutPath(conversationId, dataDir);
    if (!transcriptPath) return base;
    try {
      const stat = fs.statSync(transcriptPath);
      return {
        ...base,
        transcript: {
          path: transcriptPath,
          available: true,
          size: stat.size,
          mtime: stat.mtimeMs / 1000,
        },
      };
    } catch {
      return {
        ...base,
        transcript: { path: transcriptPath, available: false, size: 0, mtime: 0 },
      };
    }
  }

  async queryConversationRunState(
    _conversationId: string | null | undefined,
    options?: ConversationRunStateQueryOptions,
  ): Promise<boolean | null> {
    return options?.rpcResult ?? null;
  }

  clearBrainRpcCache(): void {}

  verifyWakeDelivery(_options: HostWakeVerifyOptions): HostWakeVerifyResult {
    return { verified: false, reason: "unsupported_host" };
  }

  async sendWakeToHub(
    _conversationId: string,
    _message: string,
    _options?: SendWakeHubOptions,
  ): Promise<WakeSendResult> {
    return {
      ok: false,
      detail: "Codex uses event-driven wait_for_tasks MCP sync (no host push-wake RPC)",
    };
  }

  scrubWakeDetail(text: string, secrets?: Array<string | null | undefined>): string {
    return scrubGenericWakeDetail(text, secrets);
  }

  async sendWakeMessage(_opts: SendWakeMessageOptions): Promise<WakeDeliveryResult> {
    return {
      ok: false,
      via: "noop",
      error: "Codex uses event-driven wait_for_tasks MCP sync (no host push-wake RPC)",
    };
  }

  async getConversationMetadata(
    conversationId: string,
  ): Promise<Record<string, unknown> | null> {
    const meta = readCodexThreadMeta(conversationId, {
      codexHome: this.resolveDataDir(),
    });
    return meta ? { ...meta } : null;
  }

  async updateSidebarTitle(_conversationId: string, _state: SidebarTitleState): Promise<void> {}

  async getBrainState(conversationId: string): Promise<BrainStateSnapshot | null> {
    const transcriptPath = this.getTranscriptPath(conversationId);
    if (!transcriptPath) return null;
    const trailing = lastNonEmptyJsonLine(transcriptPath);
    const evaluated = evaluateCodexTranscriptEntryPending(trailing);
    return {
      conversation_id: conversationId,
      brain_active: evaluated.pending,
      source: "codex_transcript",
      reason: evaluated.reason,
      updated_at: new Date().toISOString(),
    };
  }

  async handleHookEvent(_event: HostHookEvent): Promise<void> {}

  async flushSidebarTitles(): Promise<void> {}

  async clearSidebarTitles(_conversationIds?: readonly string[]): Promise<void> {}

  dispose(): void {}
}
