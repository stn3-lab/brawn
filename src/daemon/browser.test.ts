import { test } from "vitest";
import assert from "node:assert/strict";

import {
  browserOpenCommand,
  browserOpenSuppressed,
  daemonPanelUrl,
  isLoopbackPanelUrl,
  openBrowser,
} from "./browser";

test("browser opener commands are platform-native argv arrays", () => {
  assert.deepEqual(browserOpenCommand("http://127.0.0.1:9/?token=a", "darwin"), {
    command: "open",
    args: ["http://127.0.0.1:9/?token=a"],
  });
  assert.deepEqual(browserOpenCommand("http://127.0.0.1:9/?token=a", "linux"), {
    command: "xdg-open",
    args: ["http://127.0.0.1:9/?token=a"],
  });
  assert.deepEqual(browserOpenCommand("http://127.0.0.1:9/?token=a", "win32"), {
    command: "cmd",
    args: ["/c", "start", "", "http://127.0.0.1:9/?token=a"],
  });
});

test("browser launch is suppressed under tests, CI, and the explicit kill switch", () => {
  assert.equal(browserOpenSuppressed({ VITEST: "true" }), true);
  assert.equal(browserOpenSuppressed({ VITEST: "1" }), true);
  assert.equal(browserOpenSuppressed({ NODE_ENV: "test" }), true);
  assert.equal(browserOpenSuppressed({ GEMINIRON_NO_BROWSER_OPEN: "1" }), true);
  assert.equal(browserOpenSuppressed({ CI: "true" }), true);
  assert.equal(browserOpenSuppressed({ CI: "1" }), true);
  assert.equal(browserOpenSuppressed({ CI: "false" }), false);
  assert.equal(browserOpenSuppressed({}), false);
  assert.equal(browserOpenSuppressed({ NODE_ENV: "production" }), false);
});

test("loopback URL validation accepts only the Daemon's local cockpit", () => {
  assert.equal(isLoopbackPanelUrl("http://127.0.0.1:4321/?token=abc"), true);
  assert.equal(isLoopbackPanelUrl("http://localhost:4321/?token=abc"), true);
  assert.equal(isLoopbackPanelUrl("http://127.0.0.1:1/"), true);
  for (const rejected of [
    "file:///etc/passwd",
    "https://127.0.0.1:4321/?token=abc",
    "http://evil.example:4321/?token=abc",
    "http://127.0.0.1:4321@evil.example/",
    "http://user:pass@127.0.0.1:4321/",
    "http://127.0.0.1/",
    "http://127.0.0.1:0/",
    "http://127.0.0.1:70000/",
    "javascript:alert(1)",
    "",
  ]) {
    assert.equal(isLoopbackPanelUrl(rejected), false, rejected);
  }
});

test("openBrowser rejects non-loopback URLs before spawning", () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const spawnImpl = ((command: string, args: string[]) => {
    calls.push({ command, args });
    return { on: () => undefined, unref: () => undefined };
  }) as unknown as Parameters<typeof openBrowser>[2];

  assert.equal(openBrowser("file:///etc/passwd", "linux", spawnImpl), false);
  assert.equal(openBrowser("http://evil.example:1234/", "linux", spawnImpl), false);
  assert.equal(calls.length, 0);

  assert.equal(
    openBrowser("http://127.0.0.1:4321/?token=abc", "linux", spawnImpl),
    true,
  );
  assert.deepEqual(calls, [
    { command: "xdg-open", args: ["http://127.0.0.1:4321/?token=abc"] },
  ]);
});

test("daemon panel URL is authenticated and token-safe", () => {
  assert.equal(
    daemonPanelUrl(4321, "abc/123"),
    "http://127.0.0.1:4321/?token=abc%2F123",
  );
});
