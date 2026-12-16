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
