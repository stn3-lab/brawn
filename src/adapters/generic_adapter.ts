// Host-agnostic adapter used outside the Antigravity Sidecar environment.

import type {
  BrainStateSnapshot,
  HostAdapter,
  HostHookEvent,
  SendWakeMessageOptions,
  SidebarTitleState,
  WakeDeliveryResult,
} from "./types";

export class GenericHostAdapter implements HostAdapter {
  readonly name = "generic" as const;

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
