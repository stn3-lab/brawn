import { test } from "vitest";
import assert from "node:assert/strict";

import { installHappyDomGlobals } from "../../../tests/helpers/happyDom";

test("boot completes even when the host getWorkspaceUris never resolves", async () => {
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
