import { afterAll, beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { GenericHostAdapter } from "../../src/adapters/generic_adapter";
import { ContextMonitor } from "../../src/cockpit/context_monitor";
import { JobManager } from "../../src/jobs/jobs";
import { createDaemonServer, type DaemonServer } from "../../src/daemon/server";

const TOKEN = "ui-http-token";
let root: string;
let uiDir: string;
let manager: JobManager;
let monitor: ContextMonitor;
let server: DaemonServer;
let base: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "geminiron-ui-http-"));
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
  fs.rmSync(root, { recursive: true, force: true });
});

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${TOKEN}`, ...extra };
}

test("built side panel boots from /preload.js with no MCP App transport", () => {
  const html = fs.readFileSync(path.resolve("dist/ui/side-panel.html"), "utf8");
  assert.match(html, /<script src="\/preload\.js"><\/script>/);
  assert.match(html, /<title>GeminIron<\/title>/);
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
  assert.match(cookie, /geminiron_session=/);
  assert.match(cookie, /HttpOnly/);

  const state = await fetch(`${base}/api/state/cockpit`, {
    headers: authHeaders(),
  });
  assert.equal(state.status, 200);
  const payload = (await state.json()) as Record<string, unknown>;
  assert.equal(payload.ok, true);
  assert.ok(payload.dashboard, "cockpit payload must carry its dashboard");
});

test("SSE stream delivers scoped live task events", async () => {
  const url = new URL(`${base}/api/events`);
  url.searchParams.set("conversation_id", "conv-sse");
  const chunks: string[] = [];
  const ready = new Promise<void>((resolve, reject) => {
    const request = http.get(
      url,
      { headers: authHeaders(), agent: false },
      (response) => {
        assert.equal(response.statusCode, 200);
        assert.match(
          String(response.headers["content-type"]),
          /text\/event-stream/,
        );
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          chunks.push(chunk);
          if (chunks.join("").includes("event: task")) resolve();
        });
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.setTimeout(5_000, () => {
      request.destroy(new Error("SSE stream timed out"));
    });
    setTimeout(() => {
      server.eventBus.publish({
        type: "task",
        conversation_id: "conv-sse",
        data: { job_id: "job-live", status: "running" },
      });
    }, 30);
  });
  await ready;
  const stream = chunks.join("");
  assert.match(stream, /event: task/);
  assert.match(stream, /job-live/);
  assert.match(stream, /"conversation_id":"conv-sse"/);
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

  const trajectory = await fetch(`${base}/api/trajectory`, { headers: authHeaders() });
  assert.equal(trajectory.status, 200);
  const stats = await fetch(`${base}/api/stats`, { headers: authHeaders() });
  assert.equal(stats.status, 200);

  const pending = await fetch(`${base}/api/actions/report-pending`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ conversation_id: "conv-contract" }),
  });
  assert.equal(pending.status, 200);
});
