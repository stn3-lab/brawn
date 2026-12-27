import { test, vi } from "vitest";
import assert from "node:assert/strict";

import { installHappyDomGlobals } from "../../../tests/helpers/happyDom";

test("boot completes even when the host getWorkspaceUris never resolves", async () => {
  vi.resetModules();
  const dom = installHappyDomGlobals({
    url: "http://127.0.0.1:7777/?token=side-token&conversationId=c-1",
    width: 420,
    height: 720,
    layoutBox: { width: 420, height: 720 },
  });
  try {
    const app = dom.document.createElement("div");
    app.setAttribute("id", "app");
    dom.document.body.append(app);

    const win = dom.window as unknown as Record<string, unknown>;
    win.setInterval = () => 1;
    win.clearInterval = () => undefined;
    win.sidecar = {
      conversationId: "conv-a",
      fetch: async (path: string) =>
        path === "/api/auth/session"
          ? new Response(JSON.stringify({ ok: true }), { status: 200 })
          : new Response(JSON.stringify({}), { status: 200 }),
      // Mirrors Antigravity's SDK: this promise only settles after the host
      // pushes workspace-change, which may never happen on a repeated toggle.
      getWorkspaceUris: () => new Promise<string[]>(() => undefined),
    };

    const { boot } = await import("./boot");
    const { state } = await import("./state");
    state.autoRefresh = false;

    const started = Date.now();
    await boot();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1_000, `boot must not block on the host probe (took ${elapsed}ms)`);
    assert.equal(state.connected, true);
    assert.equal(state.hostCapabilities?.message, true);
  } finally {
    dom.restore();
  }
});

test("standalone boot adopts conversation_id and host from URL before the first cockpit fetch", async () => {
  vi.resetModules();
  const targetUuid = "0195c000-0000-7000-8000-000000000099";
  const dom = installHappyDomGlobals({
    url: `http://127.0.0.1:7777/?conversation_id=${targetUuid}&host=codex`,
    width: 420,
    height: 720,
    layoutBox: { width: 420, height: 720 },
  });
  const originalFetch = globalThis.fetch;
  try {
    const app = dom.document.createElement("div");
    app.setAttribute("id", "app");
    dom.document.body.append(app);

    const win = dom.window as unknown as Record<string, unknown>;
    win.setInterval = () => 1;
    win.clearInterval = () => undefined;
    delete win.sidecar;

    const requestedPaths: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      requestedPaths.push(urlStr);
      if (urlStr === "/api/auth/session") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          host_id: "codex",
          priority_state: "idle",
          session: {
            conversation_id: targetUuid,
            title: "Codex bound session",
            scoped: true,
            source: "explicit",
            pinned: true,
            unbound: false,
            recent_sessions: [],
          },
          context: { conversation_id: targetUuid, total_tokens: 0, window_limit: 200000 },
          topology: { nodes: [], edges: [] },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const { boot } = await import("./boot");
    const { state } = await import("./state");
    state.autoRefresh = false;

    await boot();

    assert.equal(state.activeConversationId, targetUuid);
    assert.equal(state.displayedConversationId, targetUuid);
    const cockpitCall = requestedPaths.find((p) => p.startsWith("/api/state/cockpit"));
    assert.ok(cockpitCall, `expected /api/state/cockpit fetch, got: ${JSON.stringify(requestedPaths)}`);
    assert.match(cockpitCall, new RegExp(`conversation_id=${targetUuid}`));
    assert.match(cockpitCall, /host=codex/);
    assert.equal(state.cockpitState?.session.unbound, false);
    assert.equal(state.cockpitState?.session.conversationId, targetUuid);
  } finally {
    globalThis.fetch = originalFetch;
    dom.restore();
  }
});
