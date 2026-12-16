import { test } from "vitest";
import assert from "node:assert/strict";

import { installHappyDomGlobals } from "../../../tests/helpers/happyDom";

test("boot surfaces a missing sidecar bridge instead of falling back silently", async () => {
  const dom = installHappyDomGlobals({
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
  } finally {
    globalThis.fetch = originalFetch;
    dom.restore();
  }
});
