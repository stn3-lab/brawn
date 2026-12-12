import { test } from "vitest";
import assert from "node:assert/strict";

import { createPanelOpener, OPENED_PANELS_MAX, type DaemonAddress } from "./server";

function addr(port = 4321): DaemonAddress {
  return { host: "127.0.0.1", port, url: `http://127.0.0.1:${port}` };
}

test("an unresolved address never consumes the conversation slot", () => {
  let current: DaemonAddress | null = null;
  const opened: string[] = [];
  const open = createPanelOpener({
    mode: "standalone",
    token: "token",
    address: () => current,
    openBrowser: (url) => opened.push(url),
  });

  open("conv-1");
  assert.equal(opened.length, 0);

  current = addr();
  open("conv-1");
  assert.deepEqual(opened, ["http://127.0.0.1:4321/?token=token"]);

  // The slot is now consumed for that conversation.
  open("conv-1");
  assert.equal(opened.length, 1);
});

test("missing opener availability never consumes the conversation slot", () => {
  const opened: string[] = [];
  // Sidecar mode is not allowed to launch the standalone browser.
  const sidecar = createPanelOpener({
    mode: "sidecar",
    token: "token",
    address: () => addr(),
    openBrowser: (url) => opened.push(url),
  });
  sidecar("conv-1");
  assert.equal(opened.length, 0);

  const standalone = createPanelOpener({
    mode: "standalone",
    token: "token",
    address: () => addr(),
    openBrowser: (url) => opened.push(url),
  });
  standalone("conv-1");
  assert.equal(opened.length, 1);
});

test("opened conversations are capped with FIFO eviction", () => {
  const opened: string[] = [];
  const open = createPanelOpener({
    mode: "standalone",
    token: "token",
    address: () => addr(),
    openBrowser: (url) => opened.push(url),
  });
  for (let index = 0; index < OPENED_PANELS_MAX; index += 1) {
    open(`conv-${index}`);
  }
  assert.equal(opened.length, OPENED_PANELS_MAX);

  // This evicts conv-0 from the bounded set.
  open("conv-overflow");
  assert.equal(opened.length, OPENED_PANELS_MAX + 1);

  // conv-0 is openable again because its slot was evicted. conv-2 is still
  // remembered and must not spawn a second tab.
  open("conv-0");
  assert.equal(opened.length, OPENED_PANELS_MAX + 2);
  open("conv-2");
  assert.equal(opened.length, OPENED_PANELS_MAX + 2);
});
