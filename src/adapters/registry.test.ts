import { describe, test } from "vitest";
import assert from "node:assert/strict";

import { HostAdapterRegistry } from "./registry";
import type { HostAdapter } from "./types";

function makeAdapter(name: string, available = true): HostAdapter {
  return {
    name,
    isAvailable: () => available,
    sendWakeMessage: async () => ({ ok: true, via: name }),
    updateSidebarTitle: async () => {},
    getBrainState: async () => null,
    handleHookEvent: async () => {},
    dispose: () => {},
  };
}

describe("HostAdapterRegistry", () => {
  test("empty registry throws on resolve and returns empty list", () => {
    const registry = new HostAdapterRegistry();
    assert.deepEqual(registry.list(), []);
    assert.equal(registry.get("agy"), undefined);
    assert.throws(() => registry.resolve(), /no host adapter registered/);
    assert.throws(() => registry.resolve(null), /no host adapter registered/);
    assert.throws(() => registry.resolve("   "), /no host adapter registered/);
    assert.throws(() => registry.resolve("missing"), /unknown host adapter: missing/);
  });

  test("registers initial active adapter, resolves by id or default, and rejects unknown hosts", () => {
    const agy = makeAdapter("agy");
    const generic = makeAdapter("generic");
    const registry = new HostAdapterRegistry(agy);

    assert.equal(registry.resolve(), agy);
    assert.equal(registry.resolve(null), agy);
    assert.equal(registry.resolve("  "), agy);
    assert.equal(registry.resolve("agy"), agy);
    assert.equal(registry.resolve(" agy "), agy);
    assert.equal(registry.get("agy"), agy);

    // Subsequent registration without { active: true } preserves the existing default.
    const chained = registry.register(generic);
    assert.equal(chained, registry);
    assert.equal(registry.resolve(), agy);
    assert.equal(registry.resolve("generic"), generic);
    assert.deepEqual(
      registry.list().map((adapter) => adapter.name),
      ["agy", "generic"],
    );

    assert.throws(() => registry.resolve("cursor"), /unknown host adapter: cursor/);
  });

  test("first registered adapter becomes active, and active host can be switched or replaced", () => {
    const registry = new HostAdapterRegistry();
    const first = makeAdapter("generic");
    const second = makeAdapter("agy");
    const replacement = makeAdapter("agy", false);

    registry.register(first);
    assert.equal(registry.resolve(), first);

    registry.register(second, { active: true });
    assert.equal(registry.resolve(), second);
    assert.equal(registry.resolve("generic"), first);

    // Replacing an adapter under the same name updates both get() and active resolution.
    registry.register(replacement);
    assert.equal(registry.get("agy"), replacement);
    assert.equal(registry.resolve(), replacement);
    assert.equal(registry.resolve("agy"), replacement);
    assert.equal(registry.list().length, 2);

    // Switching back to the earlier adapter.
    registry.register(first, { active: true });
    assert.equal(registry.resolve(), first);
  });
});
