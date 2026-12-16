import { afterAll, beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import WebSocket from "ws";

import type { ContextMonitor } from "../cockpit/context_monitor";
import type { JobManager } from "../jobs/jobs";
import type { HostAdapter } from "../adapters/types";
import {
  readPanelPresence,
  writePanelPresence,
} from "../shared/panel_pill";
import { readUnifiedSettings, updateUnifiedSettings } from "../shared/settings";
import { createDaemonServer, type DaemonServer } from "./server";
import type { DaemonMode } from "./types";

type Dict = Record<string, any>;

const TOKEN = "auto-open-panel-token";

function tmp(prefix = "brawn-auto-panel-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface Fixture {
  dir: string;
  settings: Dict;
  tasks: Dict[];
  dispatched: Dict[];
  opened: string[];
  server: DaemonServer;
  base: string;
  close: () => Promise<void>;
}

async function buildFixture(
  options: {
    mode?: DaemonMode;
    env?: Record<string, string | undefined>;
    openBrowser?: (url: string) => void;
    persisted?: Dict;
  } = {},
): Promise<Fixture> {
  const dir = tmp();
  const env = options.env ?? {};
  if (options.persisted) {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      `${JSON.stringify(options.persisted)}\n`,
    );
  }
  const tasks: Dict[] = [];
  const dispatched: Dict[] = [];
  const opened: string[] = [];
  const settings: Dict = readUnifiedSettings(dir, { env, pluginRoot: dir });
  const manager = {
    stateDir: dir,
    pluginRoot: dir,
    appDataDir: dir,
    environment: () => env,
    now: () => 1_700_000_000,
    getSettings: () => readUnifiedSettings(dir, { env, pluginRoot: dir }),
    updateSettings: (patch: Dict) => {
      Object.assign(settings, patch);
      return updateUnifiedSettings(dir, patch, { env, pluginRoot: dir });
    },
    loadAllMetas: () => tasks.map((task) => ({ ...task })),
    loadMeta: (jobId: string) => tasks.find((task) => task.job_id === jobId) ?? {},
    getTaskDetails: (jobId: string, options: Dict) => ({ job_id: jobId, options }),
    dispatchTask: (dispatch: Dict) => {
      dispatched.push(dispatch);
      const task = {
        job_id: `job-${tasks.length + 1}`,
        status: "queued",
        origin_conversation_id: dispatch.originConversationId ?? null,
        project_root: dispatch.cwd,
        created_at: 100 + tasks.length,
      };
      tasks.push(task);
      return task;
    },
    resumeTask: () => ({ job_id: "job-resumed" }),
    mergeWorktree: (jobId: string) => ({ job_id: jobId }),
    manageJob: (action: string, jobId: string | null) => ({ job_id: jobId, action }),
    appJobAction: () => ({ ok: true }),
    runRetentionSweep: () => ({ removedJobs: 0 }),
  } as unknown as JobManager;

  const monitor = {} as ContextMonitor;
  const adapter = {
    name: "generic",
    isAvailable: () => true,
    sendWakeMessage: async () => ({ ok: true, via: "agentapi" }),
    getBrainState: async () => ({}),
    handleHookEvent: async () => undefined,
    dispose: () => undefined,
  } as unknown as HostAdapter;

  const server = createDaemonServer({
    manager,
    monitor,
    adapter,
    mode: options.mode ?? "standalone",
    token: TOKEN,
    uiDir: dir,
    openBrowser: options.openBrowser ?? ((url) => opened.push(url)),
  });
  const bound = await server.start(0);
  return {
    dir,
    settings,
    tasks,
    dispatched,
    opened,
    server,
    base: bound.url,
    close: async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function auth(): Record<string, string> {
  return { Authorization: `Bearer ${TOKEN}` };
}

async function postTasks(fixture: Fixture, body: Dict): Promise<Dict> {
  const response = await fetch(`${fixture.base}/api/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth() },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Dict };
}

let standalone: Fixture;
let sidecar: Fixture;

beforeAll(async () => {
  standalone = await buildFixture();
  sidecar = await buildFixture({ mode: "sidecar" });
});

afterAll(async () => {
  await standalone?.close();
  await sidecar?.close();
});

test("auto_open_panel defaults on and persists through /api/settings", async () => {
  const response = await fetch(`${standalone.base}/api/settings`, {
    headers: auth(),
  });
  assert.equal(response.status, 200);
  const initial = (await response.json()) as Dict;
  assert.equal(initial.auto_open_panel, true);

  const invalid = await fetch(`${standalone.base}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth() },
    body: JSON.stringify({ settings: { auto_open_panel: "yes" } }),
  });
  assert.equal(invalid.status, 400);
  const invalidBody = (await invalid.json()) as Dict;
  assert.match(String(invalidBody.error), /auto_open_panel must be a boolean/);

  const patched = await fetch(`${standalone.base}/api/settings`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...auth() },
    body: JSON.stringify({ settings: { auto_open_panel: false } }),
  });
  assert.equal(patched.status, 200);
  const patchedBody = (await patched.json()) as Dict;
  assert.equal(patchedBody.settings.auto_open_panel, false);

  const stored = readUnifiedSettings(standalone.dir, { env: {}, pluginRoot: standalone.dir });
  assert.equal(stored.auto_open_panel, false);

  // Restore the default so later cases start from a clean toggle.
  await fetch(`${standalone.base}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth() },
    body: JSON.stringify({ settings: { auto_open_panel: true } }),
  });
});

test("standalone first dispatch opens the browser once per conversation", async () => {
  const first = await postTasks(standalone, {
    prompt: "do work",
    cwd: standalone.dir,
    conversation_id: "11111111-1111-4111-8111-111111111111",
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.auto_open_panel, true);
  assert.equal(first.body.panel_pill, null);
  assert.equal(standalone.opened.length, 1);
  assert.equal(
    standalone.opened[0],
    `http://127.0.0.1:${standalone.server.address()?.port}/?token=${TOKEN}`,
  );

  // Same conversation: never spam a second tab.
  await postTasks(standalone, {
    prompt: "again",
    cwd: standalone.dir,
    conversation_id: "11111111-1111-4111-8111-111111111111",
  });
  assert.equal(standalone.opened.length, 1);

  // A different conversation opens exactly once more.
  await postTasks(standalone, {
    prompt: "other",
    cwd: standalone.dir,
    conversation_id: "22222222-2222-4222-8222-222222222222",
  });
  assert.equal(standalone.opened.length, 2);

  // Disabling the setting suppresses every later launch.
  const disable = await fetch(`${standalone.base}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth() },
    body: JSON.stringify({ settings: { auto_open_panel: false } }),
  });
  assert.equal(disable.status, 200);
  const disabled = await postTasks(standalone, {
    prompt: "third",
    cwd: standalone.dir,
    conversation_id: "33333333-3333-4333-8333-333333333333",
  });
  assert.equal(disabled.status, 201);
  assert.equal(disabled.body.auto_open_panel, false);
  assert.equal(standalone.opened.length, 2);
});

test("sidecar dispatch never launches a browser", async () => {
  const response = await postTasks(sidecar, {
    prompt: "do work",
    cwd: sidecar.dir,
    conversation_id: "44444444-4444-4444-8444-444444444444",
  });
  assert.equal(response.status, 201);
  assert.equal(sidecar.opened.length, 0);
  assert.deepEqual(response.body.panel_pill, {
    mode: "sidecar",
    panel_open: false,
    active_jobs: false,
    should_inject: false,
  });
});

test("standalone suppresses duplicate browser tabs while a cockpit client is connected and persists panel_presence.json", async () => {
  const fixture = await buildFixture({ mode: "standalone" });
  try {
    const port = fixture.server.address()?.port;
    assert.ok(port);

    // Initial startup persists a clean 0-client presence snapshot.
    const initialPresence = readPanelPresence(fixture.dir);
    assert.deepEqual(initialPresence?.clients, {});
    assert.equal(initialPresence?.total_clients, 0);

    // Connect a live WebSocket cockpit client.
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/events?token=${TOKEN}&conversation_id=55555555-5555-4555-8555-555555555555`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if ((readPanelPresence(fixture.dir)?.total_clients ?? 0) === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(readPanelPresence(fixture.dir)?.clients, {
      "55555555-5555-4555-8555-555555555555": 1,
    });

    // Dispatch while connected -> must NOT pop a duplicate browser tab.
    const whileOpen = await postTasks(fixture, {
      prompt: "with panel open",
      cwd: fixture.dir,
      conversation_id: "66666666-6666-4666-8666-666666666666",
    });
    assert.equal(whileOpen.status, 201);
    assert.equal(fixture.opened.length, 0);

    // Disconnect client -> presence drops back to 0 -> next dispatch opens browser.
    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    ws.close();
    await closed;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if ((readPanelPresence(fixture.dir)?.total_clients ?? 1) === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(readPanelPresence(fixture.dir)?.total_clients, 0);

    // Stale panel_presence.json from a dead PID must NOT suppress browser open.
    writePanelPresence(
      fixture.dir,
      { clients: { "77777777-7777-4777-8777-777777777777": 1 }, total_clients: 1 },
      { daemonPid: process.pid + 1_000_000 },
    );
    const afterClose = await postTasks(fixture, {
      prompt: "after panel closed",
      cwd: fixture.dir,
      conversation_id: "77777777-7777-4777-8777-777777777777",
    });
    assert.equal(afterClose.status, 201);
    assert.equal(fixture.opened.length, 1);
  } finally {
    await fixture.close();
  }
});

test("standalone respects BRAWN_AUTO_OPEN_PANEL=0 escape hatch", async () => {
  const fixture = await buildFixture({
    mode: "standalone",
    env: { BRAWN_AUTO_OPEN_PANEL: "0" },
  });
  try {
    const res = await postTasks(fixture, {
      prompt: "env disabled",
      cwd: fixture.dir,
      conversation_id: "88888888-8888-4888-8888-888888888888",
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.auto_open_panel, false);
    assert.equal(fixture.opened.length, 0);
  } finally {
    await fixture.close();
  }
});
