import { test } from "vitest";
import assert from "node:assert/strict";

test("boot surfaces a missing sidecar bridge instead of falling back silently", async () => {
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
  // Antigravity injected the sidecar bootstrap globals, but preload.js never
  // installed window.sidecar in this frame.
  win.__ANTIGRAVITY_SIDECAR_SEARCH__ = "?token=host-token&conversationId=c-1";

  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof fetch;

  const { boot } = await import("./boot");
  const { root } = await import("./shell");
  const { state } = await import("./state");
  await boot();

  assert.equal(state.toolError, "Sidecar host bridge unavailable");
  assert.equal(state.connected, false);
  assert.equal(fetchCalls, 0, "a broken bridge must not hit the API unauthenticated");
  const loading = root.querySelector<HTMLElement>("[data-side-loading]");
  assert.equal(loading?.hidden, true, "the spinner is replaced by the diagnostic");
  const retry = root.querySelector<HTMLElement>("[data-side-retry]");
  assert.ok(retry, "the diagnostic is retryable");
});
