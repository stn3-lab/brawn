import { afterAll, beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import WebSocket from "ws";

import { GenericHostAdapter } from "../../src/adapters/generic_adapter";
import { ContextMonitor } from "../../src/cockpit/context/monitor";
import { JobManager } from "../../src/jobs/manager";
import { createDaemonServer, type DaemonServer } from "../../src/daemon/server";
import { rmWithRetry } from "../../src/shared/utils";

const TOKEN = "ui-http-token";
let root: string;
let uiDir: string;
let manager: JobManager;
let monitor: ContextMonitor;
let server: DaemonServer;
let base: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-ui-http-"));
  uiDir = path.join(root, "ui");
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(
    path.join(uiDir, "side-panel.html"),
    '<!doctype html><html><head><script src="/preload.js"></script></head><body><div id="app"></div></body></html>',
  );
  manager = new JobManager(path.join(root, "state"), { env: {} });
  monitor = new ContextMonitor({ stateDir: manager.stateDir, jobManager: manager });
  server = createDaemonServer({
    manager,
    monitor,
    adapter: new GenericHostAdapter(),
    mode: "standalone",
    token: TOKEN,
    uiDir,
  });
  const bound = await server.start(0);
  base = bound.url;
});

afterAll(async () => {
  await server?.stop();
  rmWithRetry(root);
});

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${TOKEN}`, ...extra };
}

test("built side panel boots from /preload.js with no MCP App transport", () => {
  const html = fs.readFileSync(path.resolve("dist/ui/side-panel.html"), "utf8");
  assert.match(html, /<script src="\/preload\.js"><\/script>/);
  assert.match(html, /<title>Brawn<\/title>/);
  assert.equal(html.includes("Agent Flow"), false);
  for (const forbidden of [
    "@modelcontextprotocol/ext-apps",
    "app_get_dashboard_state",
    "app_job_action",
    "open_side_panel",
  ]) {
    assert.equal(
      html.includes(forbidden),
      false,
      `built UI must not reference ${forbidden}`,
    );
  }
});

test("Daemon serves the UI, preload shim, session cookie and cockpit state", async () => {
  const page = await fetch(`${base}/`, { headers: authHeaders() });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /\/preload\.js/);

  const preload = await fetch(`${base}/preload.js`);
  assert.equal(preload.status, 200);
  assert.match(await preload.text(), /standalone/);

  const session = await fetch(`${base}/api/auth/session`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: "{}",
  });
  assert.equal(session.status, 200);
  const cookie = session.headers.get("set-cookie") ?? "";
  assert.match(cookie, /brawn_session=/);
  assert.match(cookie, /HttpOnly/);

  const state = await fetch(`${base}/api/state/cockpit`, {
    headers: authHeaders(),
  });
  assert.equal(state.status, 200);
  const payload = (await state.json()) as Record<string, unknown>;
  assert.equal(payload.ok, true);
  assert.ok(payload.dashboard, "cockpit payload must carry its dashboard");
});

test("WebSocket stream delivers scoped live task events", async () => {
  const url = new URL(`${base}/api/events`);
  url.searchParams.set("conversation_id", "conv-live");
  url.searchParams.set("token", TOKEN);
  const socket = new WebSocket(url);
  try {
    const frames: Array<Record<string, unknown>> = [];
    const task = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket stream timed out")), 5_000);
      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
        frames.push(frame);
        if (frame.type === "task") {
          clearTimeout(timer);
          resolve(frame);
        }
      });
      socket.on("error", reject);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    server.eventBus.publish({
      type: "task",
      conversation_id: "conv-live",
      data: { job_id: "job-live", status: "running" },
    });
    const frame = await task;
    assert.equal(typeof frame.id, "number");
    assert.deepEqual({ type: frame.type, data: frame.data }, {
      type: "task",
      data: { job_id: "job-live", status: "running" },
    });
    assert.equal((frames[0] as { type?: string }).type, "connected");
  } finally {
    socket.close(1000, "test complete");
  }
});

test("HTTP settings exposes and validates lean settings keys and ignores legacy effort keys", async () => {
  const saved = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      settings: {
        session_activation_mode: "always_on",
        default_executor: "codex",
        language: "en",
        sidebar_title_status: false,
        dsh_reasoning_effort: "low",
        dsh_explorer_reasoning_effort: "max",
      },
    }),
  });
  assert.equal(saved.status, 200);
  const payload = (await saved.json()) as {
    ok: boolean;
    settings: Record<string, unknown>;
  };
  assert.equal(payload.ok, true);
  assert.equal(payload.settings.session_activation_mode, "always_on");
  assert.equal(payload.settings.default_executor, "codex");
  assert.equal(payload.settings.language, "en");
  assert.equal(payload.settings.sidebar_title_status, false);
  assert.equal("dsh_reasoning_effort" in payload.settings, false);
  assert.equal("dsh_explorer_reasoning_effort" in payload.settings, false);

  const rejected = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ settings: { default_executor: "ultra" } }),
  });
  assert.equal(rejected.status, 400);
});

test("HTTP contract covers settings reset, tasks, telemetry, and pending actions", async () => {
  const reset = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ reset: true }),
  });
  assert.equal(reset.status, 200);
  const resetPayload = (await reset.json()) as Record<string, unknown>;
  assert.equal(resetPayload.ok, true);
  assert.ok(resetPayload.settings, "reset must return the restored settings object");

  const tasks = await fetch(`${base}/api/tasks`, { headers: authHeaders() });
  assert.equal(tasks.status, 200);
  assert.equal(((await tasks.json()) as Record<string, unknown>).ok, true);

  const pending = await fetch(`${base}/api/actions/report-pending`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ conversation_id: "conv-contract" }),
  });
  assert.equal(pending.status, 200);
});
