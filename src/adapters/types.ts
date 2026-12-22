// Host integration contracts shared by the Daemon and its adapters.

import type { SidebarTitleStyle } from "../../shared/contracts/cockpit";

/** Sidebar decoration state for one conversation. */
export interface SidebarTitleState {
  runningCount: number;
  /** Unresolved failures only; resolved history must not light the red badge. */
  failedCount: number;
  /** Sorted unique job IDs for the unresolved failures counted in `failedCount`. */
  failedJobIds?: readonly string[];
  /** Unconfirmed completion notifications waiting in the inbox. */
  pendingCount?: number;
  needsAttention?: boolean;
  /** Prefix style (`emoji` by default; `symbols` for pure Unicode characters). */
  style?: SidebarTitleStyle;
}

/** Structured main-brain snapshot returned for one conversation. */
export interface BrainStateSnapshot {
  conversation_id: string;
  brain_active: boolean;
  source: string;
  reason: string | null;
  updated_at: string;
}

/** Lifecycle event forwarded by a host hook. */
export interface HostHookEvent {
  event: "stop" | "pre_invocation" | "session_start" | "tool_use";
  conversationId?: string;
  projectRoot?: string;
  payload?: Record<string, unknown>;
  timestamp?: number;
}

/** Outcome of one wake-message delivery attempt. */
export interface WakeDeliveryResult {
  ok: boolean;
  via: string;
  error?: string;
}

export interface SendWakeMessageOptions {
  conversationId: string;
  message: string;
  title?: string;
  projectId?: string;
}

export interface StartConversationOptions {
  message: string;
  model?: string;
  title?: string;
  projectId?: string;
}

export interface HostPathOptions {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform | string;
}

export interface HostWakeVerifyOptions {
  conversationId: string;
  wakeToken: string;
  dataDir?: string;
}

export interface HostWakeVerifyResult {
  verified: boolean;
  reason: string;
}

/** Declarative feature capabilities exposed by a host adapter. */
export interface HostCapabilities {
  readonly supportsSidecar: boolean;
  readonly supportsNativeWake: boolean;
  readonly supportsContextTelemetry: boolean;
  readonly supportsSidebarTitle: boolean;
  readonly supportsHookInjection: boolean;
}

export const DEFAULT_HOST_CAPABILITIES: Readonly<HostCapabilities> = Object.freeze({
  supportsSidecar: false,
  supportsNativeWake: false,
  supportsContextTelemetry: false,
  supportsSidebarTitle: false,
  supportsHookInjection: false,
});

/** Return an adapter's declared capabilities, defaulting omitted fields to false. */
export function getHostCapabilities(
  adapter?: Pick<HostAdapter, "capabilities"> | null,
): HostCapabilities {
  return adapter?.capabilities ?? DEFAULT_HOST_CAPABILITIES;
}

/** Host boundary consumed by the Daemon core. */
export interface HostAdapter {
  readonly name: string;
  readonly capabilities?: HostCapabilities;

  isAvailable(): boolean;

  /** Resolve the host's per-user data root (e.g. `~/.gemini/antigravity`), or null when host-agnostic. */
  resolveDataDir?(options?: HostPathOptions): string | null;

  /** Resolve a conversation's transcript file path under the host data root. */
  getTranscriptPath?(conversationId: string, dataDir?: string): string | null;

  /** True when a path points inside the host's internal artifact/brain store. */
  isHostArtifactPath?(
    candidatePath: string,
    options?: { brainOnly?: boolean },
  ): boolean;

  /** Canonical internal artifact/brain roots for this host. */
  resolveArtifactRoots?(options?: HostPathOptions): string[];

  /** Inspect a host conversation presence lock when supported. */
  inspectPresenceLock?(
    conversationId: string,
    dataDir?: string,
  ): {
    state: "absent" | "unheld" | "held" | "advisory" | "indeterminate";
    aliveOwnerPids: number[];
  };

  /** Capture a dispatch-time conversation wake anchor when supported. */
  readWakeAnchor?(
    conversationId: string,
    options?: { dataDir?: string; nowSec?: number },
  ): Record<string, unknown> | null;

  /** Capture host-specific dispatch-time origin context (never containing secrets). */
  captureOriginContext?(
    options?: Record<string, unknown>,
  ): Record<string, unknown> | null;

  /** Check whether a delivered wake marker landed in the host conversation. */
  verifyWakeDelivery?(
    options: HostWakeVerifyOptions,
  ): Promise<HostWakeVerifyResult> | HostWakeVerifyResult;

  sendWakeMessage(opts: SendWakeMessageOptions): Promise<WakeDeliveryResult>;

  startConversation?(
    opts: StartConversationOptions,
  ): Promise<Record<string, unknown>>;

  getConversationMetadata?(
    conversationId: string,
  ): Promise<Record<string, unknown> | null>;

  updateSidebarTitle(
    conversationId: string,
    state: SidebarTitleState,
  ): Promise<void>;

  getBrainState(conversationId: string): Promise<BrainStateSnapshot | null>;

  handleHookEvent(event: HostHookEvent): Promise<void>;

  /** Apply pending sidebar decorations before shutdown. */
  flushSidebarTitles?(): Promise<void>;

  /** Remove every managed status prefix this adapter applied. */
  clearSidebarTitles?(conversationIds?: readonly string[]): Promise<void>;

  /** Conversations currently carrying a managed status prefix (if known). */
  listDecoratedConversations?(): string[];

  dispose(): Promise<void> | void;
}
