// Host-agnostic adapter used outside the Antigravity Sidecar environment.

import {
  DEFAULT_HOST_CAPABILITIES,
  type BrainStateSnapshot,
  type HostAdapter,
  type HostCapabilities,
  type HostHookEvent,
  type SendWakeMessageOptions,
  type SidebarTitleState,
  type WakeDeliveryResult,
} from "./types";

export const GENERIC_HOST_CAPABILITIES: Readonly<HostCapabilities> =
  DEFAULT_HOST_CAPABILITIES;

export class GenericHostAdapter implements HostAdapter {
  readonly name = "generic" as const;
  readonly capabilities: HostCapabilities = GENERIC_HOST_CAPABILITIES;

  isAvailable(): boolean {
    return true;
  }

  async sendWakeMessage(
    _opts: SendWakeMessageOptions,
  ): Promise<WakeDeliveryResult> {
    return { ok: false, via: "noop" };
  }

  async updateSidebarTitle(
    _conversationId: string,
    _state: SidebarTitleState,
  ): Promise<void> {}

  async getBrainState(
    _conversationId: string,
  ): Promise<BrainStateSnapshot | null> {
    return null;
  }

  async handleHookEvent(_event: HostHookEvent): Promise<void> {}

  async flushSidebarTitles(): Promise<void> {}

  async clearSidebarTitles(_conversationIds?: readonly string[]): Promise<void> {}

  dispose(): void {}
}
