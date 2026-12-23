// Host-agnostic adapter used outside the Antigravity Sidecar environment.

import {
  DEFAULT_HOST_CAPABILITIES,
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
  type NeutralHookDecision,
  type NeutralHookEvent,
  type NeutralHookEventKind,
  type NeutralHookInjectionStep,
  type OriginLs,
  type ResolveWakeTargetOptions,
  type ResolveWindowIdentityOptions,
  type SendWakeHubOptions,
  type SendWakeMessageOptions,
  type SidebarTitleState,
  type WakeAnchor,
  type WakeDeliveryResult,
  type WakeSendResult,
} from "./types";
import { isDict } from "../shared/utils";

export const GENERIC_HOST_CAPABILITIES: Readonly<HostCapabilities> =
  DEFAULT_HOST_CAPABILITIES;

function genericClassifyKind(payload: Record<string, any>): NeutralHookEventKind {
  const name = payload.hookEventName ?? payload.hook_event_name ?? payload.hookEvent;
  if (typeof name === "string") {
    const trimmed = name.trim();
    if (/^stop$/i.test(trimmed)) return "stop";
    if (/^pre[_-]?invocation$/i.test(trimmed)) return "pre_invocation";
    if (/^session[_-]?start$/i.test(trimmed)) return "session_start";
    if (/^post[_-]?tool[_-]?use$/i.test(trimmed)) return "post_tool_use";
    if (/^pre[_-]?tool[_-]?use$/i.test(trimmed)) return "pre_tool_use";
  }
  if (typeof payload.fullyIdle === "boolean" || typeof payload.fully_idle === "boolean") {
    return "stop";
  }
  const hasTool = Boolean(
    (isDict(payload.toolCall) && (payload.toolCall.name || payload.toolCall.toolName)) ||
      (isDict(payload.tool_call) && (payload.tool_call.name || payload.tool_call.tool_name)) ||
      payload.toolName ||
      payload.tool_name ||
      payload.name ||
      (typeof payload.tool === "string" && payload.tool),
  );
  return hasTool ? "pre_tool_use" : "unknown";
}

/** Host-neutral hook codec for non-AGY hosts (never probes AGY paths or sidecar pills). */
export const genericHookProtocol: HostHookProtocol = {
  decodeEvent(rawPayload: Record<string, any>): NeutralHookEvent {
    const payload = isDict(rawPayload) ? rawPayload : {};
    const convRaw =
      payload.conversationId ??
      payload.conversation_id ??
      payload.sessionId ??
      payload.session_id;
    const artifactRaw = payload.artifactDirectoryPath ?? payload.artifact_directory_path;
    const rawInv = payload.invocationNum ?? payload.invocation_num;
    const promptTexts: string[] = [];
    for (const key of ["prompt", "message", "text", "content", "userPrompt", "user_prompt"]) {
      const value = payload[key];
      if (typeof value === "string" && value.trim()) promptTexts.push(value);
    }
    return {
      kind: genericClassifyKind(payload),
      conversationId: typeof convRaw === "string" ? convRaw.trim() : "",
      artifactDir: typeof artifactRaw === "string" && artifactRaw.trim() ? artifactRaw.trim() : null,
      invocationNum:
        typeof rawInv === "number" && Number.isFinite(rawInv) ? Math.trunc(rawInv) : 0,
      fullyIdle: payload.fullyIdle === true || payload.fully_idle === true,
      terminationReason: payload.terminationReason ?? payload.termination_reason ?? null,
      executionNum: payload.executionNum ?? payload.execution_num ?? null,
      promptTexts,
      raw: payload,
    };
  },
  encodeInjectionSteps(steps: NeutralHookInjectionStep[]): Record<string, any> {
    return {
      steps: steps.map((step) => ({
        systemMessage: step.systemMessage,
        ...(step.userMarkdown !== undefined ? { userMarkdown: step.userMarkdown } : {}),
      })),
    };
  },
  encodeDecision(decision: NeutralHookDecision): Record<string, any> {
    switch (decision.kind) {
      case "empty":
        return {};
      case "allow":
        return decision.overwrite
          ? { decision: "allow", overwrite: decision.overwrite }
          : { decision: "allow" };
      case "deny":
        return { decision: "deny", reason: decision.reason };
      case "ask":
        return { decision: "ask", reason: decision.reason };
      case "inject":
        return decision.steps.length > 0 ? this.encodeInjectionSteps(decision.steps) : {};
    }
  },
  unwrapUserPrompt(rawText: string): string {
    return typeof rawText === "string" ? rawText.trim() : "";
  },
  panelPillMarkdown(): string | null {
    return null;
  },
  resolveTranscriptPath(): string | null {
    return null;
  },
};

export class GenericHostAdapter implements HostAdapter {
  readonly name = "generic" as const;
  readonly capabilities: HostCapabilities = GENERIC_HOST_CAPABILITIES;

  isAvailable(): boolean { return true; }
  resolveDataDir(_options?: HostPathOptions): string | null { return null; }
  resolveCliDataDir(_options?: HostPathOptions): string | null { return null; }
  resolvePluginsDir(_options?: HostPathOptions): string | null { return null; }
  resolveConversationId(_env?: Record<string, string | undefined>): string | null { return null; }
  resolveSidecarConfig(_env?: Record<string, string | undefined>): HostSidecarConfig {
    return { webPort: null, uiToken: null, preloadPath: null };
  }
  resolveSecretEnvValues(_env?: Record<string, string | undefined>): Array<string | null | undefined> {
    return [];
  }
  async probeWakeReadiness(): Promise<HostWakeReadiness> {
    return { status: "unavailable", detail: "native wake unsupported by generic host" };
  }
  probeNativeWakeBinary(_options?: HostPathOptions): boolean { return false; }
  getContextProvider(): HostContextProvider | null { return null; }
  getHookProtocol(): HostHookProtocol { return genericHookProtocol; }
  getTranscriptPath(_conversationId: string, _dataDir?: string): string | null { return null; }
  getTranscriptPathInBrainDir(_brainDir: string, _conversationId: string): string | null { return null; }
  isHostArtifactPath(_candidatePath: string, _options?: { brainOnly?: boolean }): boolean { return false; }
  resolveArtifactRoots(_options?: HostPathOptions): string[] { return []; }
  inspectPresenceLock(): { state: "absent"; aliveOwnerPids: number[] } { return { state: "absent", aliveOwnerPids: [] }; }
  readWakeAnchor(): WakeAnchor | null { return null; }
  captureOriginContext(_options?: Record<string, unknown>): OriginLs | null { return null; }
  resolveWindowIdentity(options?: ResolveWindowIdentityOptions): LsIdentity {
    const pid =
      typeof options?.ppid === "number" && Number.isInteger(options.ppid) && options.ppid > 0
        ? options.ppid
        : null;
    return {
      scopeKey: pid !== null ? `pid:${pid}` : "ls:unknown",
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
      detail: "unsupported_host",
    };
  }
  readConversationStepHead(
    conversationId: string,
    _options?: ConversationStepHeadOptions,
  ): ConversationStepHead {
    return emptyConversationStepHead(conversationId);
  }
  async queryConversationRunState(
    _conversationId: string | null | undefined,
    options?: ConversationRunStateQueryOptions,
  ): Promise<boolean | null> {
    return options?.rpcResult ?? null;
  }
  clearBrainRpcCache(): void {}
  verifyWakeDelivery(_options: HostWakeVerifyOptions): HostWakeVerifyResult { return { verified: false, reason: "unsupported_host" }; }
  async sendWakeToHub(
    _conversationId: string,
    _message: string,
    _options?: SendWakeHubOptions,
  ): Promise<WakeSendResult> {
    return { ok: false, detail: "unsupported_host" };
  }
  scrubWakeDetail(text: string, secrets?: Array<string | null | undefined>): string {
    return scrubGenericWakeDetail(text, secrets);
  }
  async sendWakeMessage(_opts: SendWakeMessageOptions): Promise<WakeDeliveryResult> { return { ok: false, via: "noop" }; }
  async updateSidebarTitle(_conversationId: string, _state: SidebarTitleState): Promise<void> {}
  async getBrainState(_conversationId: string): Promise<BrainStateSnapshot | null> { return null; }
  async handleHookEvent(_event: HostHookEvent): Promise<void> {}
  async flushSidebarTitles(): Promise<void> {}
  async clearSidebarTitles(_conversationIds?: readonly string[]): Promise<void> {}
  dispose(): void {}
}
