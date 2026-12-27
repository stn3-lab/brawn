import { describe, test } from "vitest";
import assert from "node:assert/strict";

import { HostAdapterRegistry } from "./registry";
import { createDefaultHostRegistry } from "./index";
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

  test("createDefaultHostRegistry registers agy, codex, and generic with detected active host", () => {
    const agyReg = createDefaultHostRegistry({
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:4321" },
    });
    assert.equal(agyReg.resolve().name, "agy");
    assert.deepEqual(
      agyReg.list().map((adapter) => adapter.name),
      ["agy", "codex", "generic"],
    );

    const codexReg = createDefaultHostRegistry({
      env: { CODEX_THREAD_ID: "0195a000-0000-7000-8000-000000000001" },
    });
    assert.equal(codexReg.resolve().name, "codex");
    assert.equal(codexReg.resolve("agy").name, "agy");
    assert.equal(codexReg.resolve("generic").name, "generic");

    const genericReg = createDefaultHostRegistry({ env: {} });
    assert.equal(genericReg.resolve().name, "generic");
    assert.equal(genericReg.resolve("codex").name, "codex");
  });
});
