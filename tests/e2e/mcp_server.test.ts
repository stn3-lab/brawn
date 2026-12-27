import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { AgyHostAdapter } from "../../src/adapters/agy_adapter";
import { createDefaultHostRegistry } from "../../src/adapters";
import type { ContextMonitor } from "../../src/cockpit/context/monitor";
import { daemonVersion, writeDaemonMetadata } from "../../src/daemon/lifecycle";
import { createDaemonServer } from "../../src/daemon/server";
import { JobManager } from "../../src/jobs/manager";
import { cleanup, initRepo, real, tmp, type Dict } from "../helpers/serverHarness";

const EXPECTED = [
  "cancel_task",
  "dispatch_task",
  "inspect_task",
  "list_tasks",
  "merge_task",
  "resume_task",
];

const EXPECTED_CODEX = [
  ...EXPECTED,
  "open_cockpit",
  "wait_for_tasks",
].sort();

function parsedToolResult(result: Dict): Dict {
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  assert.ok(result.structuredContent, "expected structuredContent");
  return result.structuredContent as Dict;
}

test("bundled stdio bridge speaks the official MCP SDK contract for AGY (6 lean tools) and Codex (8 tools)", async () => {
  const stateDir = tmp();
  const serverPath = real("dist", "server.mjs");
  assert.ok(fs.existsSync(serverPath), "build dist/server.mjs before running npm test");

  // 1. Explicit BRAWN_HOST=agy -> exact 6 lean tools with readOnlyHint annotations.
  const agyTransport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...process.env, PLUGIN_DATA: stateDir, BRAWN_HOST: "agy" } as Record<string, string>,
    stderr: "pipe",
  });
  const agyClient = new Client({ name: "antigravity-client", version: "1.0.0" });
  try {
    await agyClient.connect(agyTransport);
    const listed = await agyClient.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name).sort(),
      EXPECTED,
    );
    assert.ok(
      listed.tools.every(
        (tool) =>
          !tool.name.startsWith("app_") &&
          !["wait_or_poll", "open_side_panel", "open_dashboard"].includes(tool.name),
      ),
    );
    assert.equal(
      listed.tools.find((tool) => tool.name === "inspect_task")?.annotations?.readOnlyHint,
      true,
    );
    assert.equal(
      listed.tools.find((tool) => tool.name === "list_tasks")?.annotations?.readOnlyHint,
      true,
    );
    const pong = await agyClient.ping();
    assert.deepEqual(pong, {});
  } finally {
    await agyClient.close();
  }

  // 2. Explicit BRAWN_HOST=codex -> 8 tools (6 core + wait_for_tasks + open_cockpit).
  const codexEnvTransport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...process.env, PLUGIN_DATA: stateDir, BRAWN_HOST: "codex" } as Record<string, string>,
    stderr: "pipe",
  });
  const codexEnvClient = new Client({ name: "codex-env-test", version: "1.0.0" });
  try {
    await codexEnvClient.connect(codexEnvTransport);
    const listed = await codexEnvClient.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name).sort(),
      EXPECTED_CODEX,
    );
    for (const roName of ["inspect_task", "list_tasks", "wait_for_tasks", "open_cockpit"]) {
      assert.equal(
        listed.tools.find((tool) => tool.name === roName)?.annotations?.readOnlyHint,
        true,
        `${roName} must declare readOnlyHint: true`,
      );
    }
  } finally {
    await codexEnvClient.close();
    cleanup(stateDir);
  }
});

test("codex-mcp-client clientInfo auto-upgrades tools and exercises event-driven wait_for_tasks and open_cockpit", async () => {
  const root = tmp("brawn-e2e-codex-");
  const stateDir = path.join(root, "state");
  const repo = initRepo(root, "repo");
  const serverPath = real("dist", "server.mjs");
  assert.ok(fs.existsSync(serverPath), "build dist/server.mjs before running npm test");

  const token = "e2e-codex-token";
  const registry = createDefaultHostRegistry({ host: "agy", env: {}, stateDir });
  const adapter = registry.resolve("agy");
  const openedUrls: string[] = [];
  const manager = new JobManager(stateDir, {
    env: { ...process.env, BRAWN_NO_WAKE: "1" },
    hostAdapter: adapter,
    hostRegistry: registry,
    probeCapabilities: () => ({
      dsh: true,
      claude: true,
      codex: true,
      agy: true,
      agentapi: false,
    }),
    buildCliCommand: () => {
      const script = [
        'const fs = require("node:fs");',
        'setTimeout(() => {',
        '  fs.writeFileSync("app.txt", "v1\\ncodex-done\\n", "utf8");',
        '  process.stdout.write(JSON.stringify({ type: "session", session_id: "sess-codex-e2e" }) + "\\n");',
        '  process.stdout.write(JSON.stringify({ type: "final", text: "Codex E2E finished cleanly" }) + "\\n");',
        '}, 80);',
      ].join("");
      return [[process.execPath, "-e", script], null];
    },
  });

  const daemon = createDaemonServer({
    manager,
    monitor: {} as unknown as ContextMonitor,
    adapter,
    registry,
    mode: "standalone",
    token,
    dataDir: stateDir,
    openBrowser: (url) => {
      openedUrls.push(url);
    },
  });
  const bound = await daemon.start(0);
  writeDaemonMetadata(stateDir, {
    pid: process.pid,
    port: bound.port,
    token,
    mode: "standalone",
    version: daemonVersion(),
    started_at: new Date().toISOString(),
    host_adapter: "agy",
  });

  // Deliberately omit BRAWN_HOST so clientInfo (`codex-mcp-client`) drives the upgrade.
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "BRAWN_HOST" && !k.startsWith("CODEX_")) {
      childEnv[k] = v;
    }
  }
  childEnv.PLUGIN_DATA = stateDir;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: childEnv,
    stderr: "pipe",
  });
  const client = new Client({ name: "codex-mcp-client", version: "1.0.0" });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name).sort(),
      EXPECTED_CODEX,
    );

    const dispatched = parsedToolResult(
      await client.callTool({
        name: "dispatch_task",
        arguments: {
          executor: "dsh",
          prompt: "implement codex e2e change",
          cwd: repo,
          use_worktree: true,
          task_title: "Codex E2E task",
          conversation_id: "11111111-2222-4333-8444-555555555555",
        },
      }),
    );
    assert.equal(dispatched.end_your_turn, false);
    assert.equal(dispatched.auto_wake_supported, false);
    assert.match(String(dispatched.cockpit_url ?? ""), new RegExp(`http://127\\.0\\.0\\.1:${bound.port}/\\?token=${token}`));
    assert.match(String(dispatched.cockpit_url ?? ""), /host=codex/);

    const taskId = String(dispatched.job_id);
    assert.equal(manager.loadMeta(taskId).origin_host, "codex");

    const startedWait = Date.now();
    const waited = parsedToolResult(
      await client.callTool({
        name: "wait_for_tasks",
        arguments: {
          task_ids: [taskId],
          mode: "all",
          timeout_sec: 10,
        },
      }),
    );
    assert.ok(Date.now() - startedWait < 5_000, "wait_for_tasks must wake promptly");
    assert.equal(waited.ok, true);
    assert.equal(waited.timed_out, false);
    assert.equal(waited.still_running.length, 0);
    assert.equal(waited.completed.length, 1);
    assert.equal(waited.completed[0].job_id, taskId);
    assert.equal(waited.completed[0].status, "completed");
    assert.match(String(waited.completed[0].last_message ?? ""), /Codex E2E finished cleanly/);
    assert.ok(waited.completed[0].worktree_branch, "receipt should include worktree_branch");

    const cockpitRes = parsedToolResult(
      await client.callTool({
        name: "open_cockpit",
        arguments: {
          conversation_id: "11111111-2222-4333-8444-555555555555",
          open_browser: true,
        },
      }),
    );
    assert.equal(cockpitRes.ok, true);
    assert.equal(cockpitRes.opened, true);
    assert.equal(cockpitRes.host_id, "codex");
    assert.equal(cockpitRes.conversation_id, "11111111-2222-4333-8444-555555555555");
    assert.match(String(cockpitRes.url), /host=codex/);
    assert.match(String(cockpitRes.url), /conversation_id=11111111-2222-4333-8444-555555555555/);
    assert.ok(openedUrls.includes(String(cockpitRes.url)));
  } finally {
    await client.close();
    await daemon.stop();
    cleanup(root);
  }
});

test("full-stack MCP stdio -> Daemon -> JobManager -> FakeCLI worktree dispatch, inspect, resume, and merge", async () => {
  const root = tmp("brawn-e2e-");
  const stateDir = path.join(root, "state");
  const repo = initRepo(root, "repo");
  const serverPath = real("dist", "server.mjs");
  assert.ok(fs.existsSync(serverPath), "build dist/server.mjs before running npm test");

  const token = "e2e-smoke-token";
  const adapter = new AgyHostAdapter({ stateDir });
  const manager = new JobManager(stateDir, {
    env: { ...process.env, BRAWN_NO_WAKE: "1" },
    hostAdapter: adapter,
    probeCapabilities: () => ({
      dsh: true,
      claude: true,
      codex: true,
      agy: true,
      agentapi: false,
    }),
    buildCliCommand: (
      _executor,
      _prompt,
      _effectiveCwd,
      _mode,
      _lastMsgPath,
      _model,
      resumeSessionId,
    ) => {
      const script = resumeSessionId
        ? [
            'const fs = require("node:fs");',
            'fs.appendFileSync("app.txt", "v3-resumed\\n", "utf8");',
            `process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(resumeSessionId)} }) + "\\n");`,
            'process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Resumed in worktree" } }) + "\\n");',
          ].join("")
        : [
            'const fs = require("node:fs");',
            'fs.writeFileSync("app.txt", "v1\\nv2-worktree\\n", "utf8");',
            'process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "sess-e2e-1" }) + "\\n");',
            'process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Updated in worktree" } }) + "\\n");',
          ].join("");
      return [[process.execPath, "-e", script], null];
    },
  });

  const daemon = createDaemonServer({
    manager,
    monitor: {} as unknown as ContextMonitor,
    adapter,
    mode: "standalone",
    token,
    dataDir: stateDir,
    openBrowser: () => {},
  });
  const bound = await daemon.start(0);
  writeDaemonMetadata(stateDir, {
    pid: process.pid,
    port: bound.port,
    token,
    mode: "standalone",
    version: daemonVersion(),
    started_at: new Date().toISOString(),
    host_adapter: "agy",
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...process.env, PLUGIN_DATA: stateDir } as Record<string, string>,
    stderr: "pipe",
  });
  const client = new Client({ name: "e2e-full-stack", version: "1.0.0" });
  try {
    await client.connect(transport);

    const dispatchRaw = await client.callTool({
      name: "dispatch_task",
      arguments: {
        executor: "codex",
        prompt: "update app.txt in an isolated worktree",
        cwd: repo,
        use_worktree: true,
        task_title: "Full-stack smoke",
      },
    });
    const dispatchText = (dispatchRaw.content as Array<{ text: string }>)[0]?.text ?? "";
    assert.equal(dispatchText.includes("\n  "), false, "dispatch_task text must stay compact");
    assert.ok(
      Buffer.byteLength(dispatchText, "utf8") < 800,
      `dispatch_task payload should stay lean (<800 bytes), got ${Buffer.byteLength(dispatchText, "utf8")}`,
    );
    const dispatched = parsedToolResult(dispatchRaw);
    assert.equal("task" in dispatched, false, "dispatch_task must not duplicate payload under task");
    assert.equal("log_dir" in dispatched, false);
    assert.equal("next_step" in dispatched, false);
    assert.equal("auto_open_panel" in dispatched, false);
    assert.equal("panel_pill" in dispatched, false);
    assert.equal(dispatched.end_your_turn, true);
    const taskId = String(dispatched.job_id);
    const worktreeRoot = String(dispatched.worktree_root);
    assert.ok(taskId, "dispatch_task must return a job_id");
    assert.ok(dispatched.worktree_branch, "dispatch_task must return worktree_branch");
    assert.ok(dispatched.worktree_status, "dispatch_task must return worktree_status");
    assert.ok(fs.existsSync(worktreeRoot), "dispatch_task must create the worktree");

    await manager.waitOrPoll([taskId], 10);

    const inspected = parsedToolResult(
      await client.callTool({
        name: "inspect_task",
        arguments: { task_id: taskId, include_diff: true },
      }),
    );
    assert.equal(inspected.details.status, "completed");
    assert.equal(manager.loadMeta(taskId).exit_code, 0);
    assert.equal(inspected.details.session_id, "sess-e2e-1");
    assert.match(String(inspected.details.last_message ?? ""), /Updated in worktree/);
    assert.match(String(inspected.details.git?.diff ?? ""), /\+v2-worktree/);
    assert.equal("warmup" in (inspected.details.worktree ?? {}), false);
    assert.equal("changed_files" in (inspected.details.git ?? {}), false);
    assert.ok(inspected.details.verification?.receipt, "inspect_task must include verification.receipt");

    const resumeRaw = await client.callTool({
      name: "resume_task",
      arguments: { task_id: taskId, prompt: "append v3-resumed" },
    });
    const resumeText = (resumeRaw.content as Array<{ text: string }>)[0]?.text ?? "";
    assert.equal(resumeText.includes("\n  "), false, "resume_task text must stay compact");
    assert.ok(
      Buffer.byteLength(resumeText, "utf8") < 800,
      `resume_task payload should stay lean (<800 bytes), got ${Buffer.byteLength(resumeText, "utf8")}`,
    );
    const resumed = parsedToolResult(resumeRaw);
    assert.equal("task" in resumed, false, "resume_task must not duplicate payload under task");
    assert.equal("log_dir" in resumed, false);
    assert.equal("next_step" in resumed, false);
    const resumedTaskId = String(resumed.job_id);
    assert.ok(resumedTaskId && resumedTaskId !== taskId, "resume_task must spawn a follow-up job");

    await manager.waitOrPoll([resumedTaskId], 10);
    assert.equal(manager.loadMeta(resumedTaskId).status, "completed");

    const merged = parsedToolResult(
      await client.callTool({
        name: "merge_task",
        arguments: { task_id: taskId, cleanup: true },
      }),
    );
    assert.equal(merged.applied, true);
    assert.equal(merged.cleanup?.cleaned, true);
    assert.equal(fs.readFileSync(path.join(repo, "app.txt"), "utf8"), "v1\nv2-worktree\nv3-resumed\n");
    assert.equal(fs.existsSync(worktreeRoot), false, "merge_task(cleanup=true) must remove the worktree");
  } finally {
    await client.close();
    await daemon.stop();
    cleanup(root);
  }
});

test("Codex MCP bridge open_cockpit reuses real resolved thread UUID from dispatch_task instead of mcp-*", async () => {
  const root = tmp("brawn-e2e-codex-cockpit-");
  const stateDir = path.join(root, "state");
  const codexHome = path.join(root, "codex-home");
  const repo = initRepo(root, "repo");
  const realThreadUuid = "0195d000-0000-7000-8000-000000000777";
  const serverPath = real("dist", "server.mjs");
  assert.ok(fs.existsSync(serverPath), "build dist/server.mjs before running npm test");

  // Seed a real Codex thread rollout in temp CODEX_HOME matching `repo`.
  const rolloutPath = path.join(codexHome, "sessions", `rollout-2026-12-28-${realThreadUuid}.jsonl`);
  fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
  fs.writeFileSync(
    rolloutPath,
    `${JSON.stringify({
      timestamp: "2026-12-28T00:00:00Z",
      type: "session_meta",
      payload: { id: realThreadUuid, cwd: repo, originator: "codex_desktop", source: "desktop" },
    })}\n`,
    "utf8",
  );

  const token = "e2e-codex-token";
  const daemonEnv = {
    ...process.env,
    BRAWN_NO_WAKE: "1",
    BRAWN_HOST: "codex",
    CODEX_HOME: codexHome,
  };
  const registry = createDefaultHostRegistry({ env: daemonEnv, stateDir });
  const codexAdapter = registry.resolve("codex");
  const manager = new JobManager(stateDir, {
    env: daemonEnv,
    hostAdapter: codexAdapter,
    hostRegistry: registry,
    probeCapabilities: () => ({
      dsh: true,
      claude: true,
      codex: true,
      agy: true,
      agentapi: false,
    }),
    buildCliCommand: () => [
      [
        process.execPath,
        "-e",
        'process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "worker-sess-1" }) + "\\n");',
      ],
      null,
    ],
  });

  const daemon = createDaemonServer({
    manager,
    monitor: {} as unknown as ContextMonitor,
    adapter: codexAdapter,
    registry,
    mode: "standalone",
    token,
    dataDir: stateDir,
    openBrowser: () => {},
  });
  const bound = await daemon.start(0);
  writeDaemonMetadata(stateDir, {
    pid: process.pid,
    port: bound.port,
    token,
    mode: "standalone",
    version: daemonVersion(),
    started_at: new Date().toISOString(),
    host_adapter: "codex",
  });

  const bridgeEnv = { ...process.env } as Record<string, string>;
  delete bridgeEnv.CODEX_THREAD_ID;
  delete bridgeEnv.ANTIGRAVITY_LS_ADDRESS;
  bridgeEnv.PLUGIN_DATA = stateDir;
  bridgeEnv.BRAWN_HOST = "codex";
  bridgeEnv.CODEX_HOME = codexHome;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: bridgeEnv,
    stderr: "pipe",
  });
  const client = new Client({ name: "codex-desktop", version: "1.0.0" });
  try {
    await client.connect(transport);

    const dispatched = parsedToolResult(
      await client.callTool({
        name: "dispatch_task",
        arguments: {
          executor: "codex",
          prompt: "inspect repo",
          cwd: repo,
          role: "explorer",
        },
      }),
    );
    assert.equal(
      dispatched.origin_conversation_id,
      realThreadUuid,
      "Daemon must resolve real Codex thread UUID for dispatch_task",
    );

    const opened = parsedToolResult(
      await client.callTool({
        name: "open_cockpit",
        arguments: { open_browser: false },
      }),
    );
    assert.equal(opened.conversation_id, realThreadUuid);
    assert.ok(
      !String(opened.conversation_id ?? "").startsWith("mcp-"),
      `open_cockpit must not fall back to mcp-* once real UUID is resolved, got ${String(opened.conversation_id)}`,
    );
    assert.match(String(opened.url ?? ""), new RegExp(`conversation_id=${realThreadUuid}`));
    assert.match(String(opened.url ?? ""), /host=codex/);

    const listed = parsedToolResult(
      await client.callTool({
        name: "list_tasks",
        arguments: {},
      }),
    );
    assert.ok(
      Array.isArray(listed.tasks) &&
        listed.tasks.some((task: Dict) => task.job_id === dispatched.job_id),
      "list_tasks without explicit conversation_id must reuse the resolved Codex thread UUID",
    );
  } finally {
    await client.close();
    await daemon.stop();
    cleanup(root);
  }
});
