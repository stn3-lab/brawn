import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { AgyHostAdapter } from "../../src/adapters/agy_adapter";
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

function parsedToolResult(result: Dict): Dict {
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  assert.ok(result.structuredContent, "expected structuredContent");
  return result.structuredContent as Dict;
}

test("bundled stdio bridge speaks the official MCP SDK contract", async () => {
  const stateDir = tmp();
  const serverPath = real("dist", "server.mjs");
  assert.ok(fs.existsSync(serverPath), "build dist/server.mjs before running npm test");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...process.env, PLUGIN_DATA: stateDir } as Record<string, string>,
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio-contract", version: "1.0.0" });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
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
    const pong = await client.ping();
    assert.deepEqual(pong, {});
  } finally {
    await client.close();
    cleanup(stateDir);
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
