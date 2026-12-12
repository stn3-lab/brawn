import { test } from "vitest";
import assert from "node:assert/strict";

test("boot completes even when the host getWorkspaceUris never resolves", async () => {
  const { installMiniDom, MiniElement } = await import("../../../tests/helpers/miniDom");
  const dom = installMiniDom();
  const documentShim = dom.document as unknown as {
    addEventListener: () => void;
    removeEventListener: () => void;
    hidden: boolean;
  };
  documentShim.addEventListener = () => undefined;
  documentShim.removeEventListener = () => undefined;
  documentShim.hidden = false;

  const proto = MiniElement.prototype as unknown as {
    style: Record<string, string>;
    getContext: () => null;
    getBoundingClientRect: () => { width: number; height: number };
  };
  proto.style = {};
  proto.getContext = () => null;
  proto.getBoundingClientRect = () => ({ width: 420, height: 720 });

  const app = dom.document.createElement("div");
  app.setAttribute("id", "app");
  dom.document.body.append(app);

  const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
  win.addEventListener = () => undefined;
  win.removeEventListener = () => undefined;
  win.setInterval = () => 1;
  win.clearInterval = () => undefined;
  win.setTimeout = setTimeout;
  win.clearTimeout = clearTimeout;
  win.requestAnimationFrame = () => 1;
  win.cancelAnimationFrame = () => undefined;
  win.innerWidth = 420;
  win.location = { search: "?token=side-token&conversationId=c-1" };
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
});
