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
  type HostHookEvent,
  type HostPathOptions,
  type HostWakeVerifyOptions,
  type HostWakeVerifyResult,
  type HubTargetResolution,
  type LsIdentity,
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

export const GENERIC_HOST_CAPABILITIES: Readonly<HostCapabilities> =
  DEFAULT_HOST_CAPABILITIES;

export class GenericHostAdapter implements HostAdapter {
  readonly name = "generic" as const;
  readonly capabilities: HostCapabilities = GENERIC_HOST_CAPABILITIES;

  isAvailable(): boolean { return true; }
  resolveDataDir(_options?: HostPathOptions): string | null { return null; }
  resolveCliDataDir(_options?: HostPathOptions): string | null { return null; }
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
