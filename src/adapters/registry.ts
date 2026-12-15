// Host adapter registry: one adapter per host id, with a single active default.

import type { HostAdapter } from "./types";

export class HostAdapterRegistry {
  private readonly adapters = new Map<string, HostAdapter>();
  private activeId: string | null = null;

  constructor(active?: HostAdapter | null) {
    if (active) this.register(active, { active: true });
  }

  /** Register (or replace) an adapter for its declared host name. */
  register(adapter: HostAdapter, options: { active?: boolean } = {}): this {
    this.adapters.set(adapter.name, adapter);
    if (options.active === true || this.activeId === null) {
      this.activeId = adapter.name;
    }
    return this;
  }

  get(hostId: string): HostAdapter | undefined {
    return this.adapters.get(hostId);
  }

  /** Resolve an explicit host id, or the active adapter when omitted. */
  resolve(hostId?: string | null): HostAdapter {
    const id = typeof hostId === "string" ? hostId.trim() : "";
    if (id) {
      const adapter = this.get(id);
      if (adapter === undefined) {
        throw new Error(`unknown host adapter: ${id}`);
      }
      return adapter;
    }
    const active = this.activeId === null ? undefined : this.get(this.activeId);
    if (active === undefined) {
      throw new Error("no host adapter registered");
    }
    return active;
  }

  list(): HostAdapter[] {
    return [...this.adapters.values()];
  }
}
