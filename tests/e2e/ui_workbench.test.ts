import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { JobManager } from "../../src/jobs/jobs";
import { CockpitHarness } from "../helpers/cockpitHarness";
import { normalizeCockpitState } from "../../ui/src/cockpit/cockpitContract";
import { normalizeTrajectoryPayload } from "../../ui/src/trajectoryContract";

/// <reference lib="dom" />

function httpPost(
  port: number,
  urlPath: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

test("ui workbench fixtures normalize cleanly across scenarios and windows", async () => {
  const fixturesUrl = pathToFileURL(path.resolve("ui/dev/fixtures.mjs")).href;
  const { createFixtureResponder } = await import(fixturesUrl);
  const respond = createFixtureResponder();

  for (const scenario of ["complex_swarm", "parallel_swarm", "post_compact", "heavy_alerts", "empty_standby"]) {
    const cockpitRes = respond(scenario, "side_panel", "app_job_action", { action: "get_cockpit_state", window: "since_reset" });
    assert.equal(cockpitRes.isError, false);
    const cockpit = normalizeCockpitState(cockpitRes.structuredContent);
    assert.ok(cockpit, `${scenario} cockpit failed to normalize`);
    if (scenario === "complex_swarm") {
      assert.equal(cockpit.nodes.length, 6, "complex demo must include brain + five jobs");
      assert.equal(cockpit.session.scoped, true);
      assert.ok(cockpit.session.conversationId, "session scope must expose its conversation id");
      assert.ok(cockpit.session.title, "session scope must expose the conversation title");
      assert.equal(cockpit.pendingCompletionsCount, 1, "complex demo must show the deferred-completion inbox");
      assert.equal(cockpit.pendingCompletions[0]?.title, "梳理退款账本与对账服务的边界");
      assert.equal(cockpit.scorecard.tasksTotal, 5);
      assert.ok(cockpit.scorecard.tasksCompleted >= 1);
      assert.ok(cockpit.scorecard.subagentToolCalls > 0);
      assert.ok(cockpit.scorecard.subagentCacheHitRate > 0);
      assert.ok(cockpit.scorecard.offloadRatio > 0);
      assert.ok(cockpit.scorecard.estimatedBrainTokensSaved >= 0);
      const changed = cockpit.nodes
        .flatMap((node) => node.files)
        .filter((file) => file.additions > 0 || file.deletions > 0);
      assert.ok(changed.length > 0, "fixtures must carry real per-file +add/-del stats");
      const reconcileNode = cockpit.nodes.find((node) => node.id.includes("codex-3103-c3"));
      assert.equal(reconcileNode?.provider, "openai");
      assert.equal(reconcileNode?.model, "gpt-5-codex");
      const reviewNode = cockpit.nodes.find((node) => node.id.includes("dsh-3105-e5"));
      assert.equal(reviewNode?.provider, "deepseek", "the DSH reviewer must render DeepSeek's model badge");
      assert.equal(reviewNode?.vendor, "dsh", "the DSH reviewer must keep its harness identity");
      assert.equal(reviewNode?.model, "deepseek-v4.1-flash");
      assert.equal(
        cockpit.nodes.find((node) => node.id === "brain")?.provider,
        "google",
        "the AGY brain must render Google's model badge, not its harness default shortcut",
      );
      assert.ok(
        cockpit.nodes.some((node) => node.tone === "warn"),
        "complex demo must exercise the slow/stalled rendering path",
      );
      const reviewer = cockpit.nodes.find((node) => node.col === 2);
      assert.ok(reviewer, "complex demo must include a reviewer sink");
      assert.equal(reviewer?.vendor, "dsh", "the reviewer sink must show the DSH engine, not a hardcoded Claude");
      const fanout = cockpit.edges.filter((edge) => edge.from === "codex-3101-a1");
      assert.equal(fanout.length, 2, "complex demo must show two parallel branches");
      for (const id of ["claude-3104-d4", "dsh-3105-e5"]) {
        const parents = cockpit.edges
          .filter((edge) => edge.to === id)
          .map((edge) => edge.from)
          .sort();
        assert.deepEqual(
          parents,
          ["claude-3102-b2", "codex-3103-c3"],
          `${id} must converge both implementation branches`,
        );
      }
      assert.ok(
        cockpit.edges.some((edge) => edge.to === reviewer.id),
        "complex demo must connect worker dependencies to the reviewer",
      );
      assert.equal(cockpit.capabilities.dsh, true, "complex demo must advertise the default dsh executor");
      assert.ok(
        cockpit.nodes.some((node) => node.vendor === "dsh"),
        "complex demo must include a first-class DSH reviewer or worker",
      );
      const trajRes = respond(scenario, "side_panel", "app_trajectory_action", {
        action: "refresh",
        limit: 160,
        conversation_id: "conv-complex",
      });
      assert.equal(trajRes.isError, false);
      const trajectory = normalizeTrajectoryPayload(trajRes.structuredContent);
      assert.equal(trajectory.turns.length, 3, "complex demo must populate the trajectory tab");
      assert.equal(trajectory.stats.steps, 15);
      assert.equal(trajectory.stats.estimated, false);
      assert.ok(trajectory.stats.ttft_ms !== null, "complex demo must expose native TTFT");
      assert.ok(
        trajectory.turns.some((turn) =>
          turn.steps.some((step) => step.kind === "error"),
        ),
        "complex demo must include a failure event",
      );
      const reconcile = trajectory.turns
        .flatMap((turn) => turn.steps)
        .find((step) => step.label.startsWith("codex-3103-c3"));
      assert.equal(
        reconcile?.status,
        "completed",
        "trajectory must not report the finished reconcile job as running",
      );
    }
    if (scenario === "empty_standby") {
      assert.equal(cockpit.pendingCompletionsCount, 0);
      assert.equal(cockpit.scorecard.tasksTotal, 0);
      assert.equal(cockpit.session.title, "");
    }
    if (scenario === "parallel_swarm") {
      const dshNode = cockpit.nodes.find((node) => node.vendor === "dsh");
      assert.ok(dshNode, "parallel demo must render a DSH worker");
      assert.equal(dshNode?.provider, "deepseek");
      assert.equal(dshNode?.subtitle, "DSH");
      const monRes = respond(scenario, "side_panel", "app_context_monitor_action", {
        action: "refresh",
        window: "since_reset",
      });
      const mon = monRes.structuredContent as Record<string, any>;
      assert.ok(
        mon.usage.executors.by_executor.some((row: Record<string, any>) => row.executor === "dsh"),
        "monitor usage must break out DSH spend separately from Claude and Codex",
      );
    }
    if (scenario !== "empty_standby") {
      assert.equal(cockpit.nodes[0]?.id, "brain", `${scenario} topology must start with AGY`);
      assert.ok(cockpit.nodes[0]?.pill, `${scenario} brain node needs a visible status pill`);
      assert.ok(
        cockpit.edges.some((edge) => edge.from === "brain"),
        `${scenario} topology must connect the AGY brain to its workers`,
      );
    }

    for (const win of ["5h", "since_reset", "today", "7d", "all"]) {
      const monRes = respond(scenario, "side_panel", "app_context_monitor_action", { action: "refresh", window: win });
      assert.equal(monRes.isError, false);
      const mon = monRes.structuredContent as Record<string, any>;
      assert.ok(mon, `${scenario} monitor(${win}) returned no payload`);
      assert.equal(mon.window, win);
      if (scenario === "post_compact") {
        assert.ok(mon.context.total_used_tokens < 60_000);
        assert.equal(mon.context.compaction_count, 1);
      }
    }
  }
});

test("workbench live_local endpoint enforces loopback origin, size limits, and zero-write read-only refresh", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "geminiron-wb-"));
  const stateDir = path.join(tmp, "state");
  const jobsDir = path.join(stateDir, "jobs");
  const legacyJobDir = path.join(jobsDir, "codex-legacy-1");
  const deadRunningDir = path.join(jobsDir, "claude-dead-2");
  const projectDir = path.join(tmp, "project-one");
  fs.mkdirSync(legacyJobDir, { recursive: true });
  fs.mkdirSync(deadRunningDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  // Seed a job meta missing `project_root` AND a dead running Claude job whose settled
  // `stdout.log` has a recoverable terminal result & missing `last_message.md`.
  // A read-only manager must NEVER create `last_message.md` or mutate any file in `stateDir`.
  const legacyMetaPath = path.join(legacyJobDir, "meta.json");
  const legacyMetaRaw = JSON.stringify({
    job_id: "codex-legacy-1",
    executor: "codex",
    role: "implementer",
    status: "completed",
    effective_cwd: projectDir,
    created_at: 1_700_000_000,
    finished_at: 1_700_000_050,
  });
  fs.writeFileSync(legacyMetaPath, legacyMetaRaw, "utf8");
  const deadStdout = path.join(deadRunningDir, "stdout.log");
  fs.writeFileSync(
    deadStdout,
    `${JSON.stringify({ type: "result", result: "done", is_error: false })}\n`,
    "utf8",
  );
  fs.utimesSync(deadStdout, 1_700_000_000, 1_700_000_000);
  const deadMetaPath = path.join(deadRunningDir, "meta.json");
  const deadMetaRaw = JSON.stringify({
    job_id: "claude-dead-2",
    executor: "claude",
    role: "reviewer",
    status: "running",
    pid: 999_999,
    effective_cwd: projectDir,
    project_root: projectDir,
    stdout_path: deadStdout,
    created_at: 1_700_000_000,
  });
  fs.writeFileSync(deadMetaPath, deadMetaRaw, "utf8");

  const snapshotTree = (root: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(root, full);
        if (entry.isDirectory()) {
          out[rel] = "<dir>";
          walk(full);
        } else if (entry.isFile()) {
          out[rel] = fs.readFileSync(full, "utf8");
        }
      }
    };
    walk(root);
    return out;
  };
  const initialTree = snapshotTree(stateDir);

  const manager = new JobManager(stateDir, { env: {}, readOnly: true });
  const mcp = new CockpitHarness(manager);

  const uiDevUrl = pathToFileURL(path.resolve("scripts/ui-dev.mjs")).href;
  const { createWorkbenchServer } = await import(uiDevUrl);
  const server = createWorkbenchServer({
    getLiveServer: async () => mcp,
    ensureBundle: () => {},
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    assert.equal(addr.address, "127.0.0.1");
    const port = addr.port;
    const sameOrigin = `http://127.0.0.1:${port}`;

    // 1. Foreign / missing Origin must be blocked (403)
    const evilOrigin = await httpPost(
      port,
      "/api/live-tool",
      JSON.stringify({ name: "app_get_dashboard_state", arguments: {} }),
      { Origin: "http://evil.example" },
    );
    assert.equal(evilOrigin.status, 403);

    const noOrigin = await httpPost(
      port,
      "/api/live-tool",
      JSON.stringify({ name: "app_get_dashboard_state", arguments: {} }),
    );
    assert.equal(noOrigin.status, 403);

    // 2. Mutating tools/actions must be blocked (403)
    for (const call of [
      { name: "app_job_action", arguments: { action: "cancel", job_id: "j1" } },
      { name: "app_job_action", arguments: { action: "set_granularity", granularity: "fine" } },
      { name: "app_context_monitor_action", arguments: { action: "update_settings", settings: { ttl_warning_minutes: 9 } } },
      { name: "open_side_panel", arguments: { project_root: projectDir } },
    ]) {
      const blocked = await httpPost(port, "/api/live-tool", JSON.stringify(call), { Origin: sameOrigin });
      assert.equal(blocked.status, 403, `expected 403 for ${call.name}`);
    }

    // 3. app_job_action(action: "refresh", project_root) must succeed WITHOUT writing active_context.json
    const activeContextPath = path.join(stateDir, "active_context.json");
    assert.equal(fs.existsSync(activeContextPath), false);
    const refreshRes = await httpPost(
      port,
      "/api/live-tool",
      JSON.stringify({ name: "app_job_action", arguments: { action: "refresh", surface: "side_panel", project_root: projectDir } }),
      { Origin: sameOrigin },
    );
    assert.equal(refreshRes.status, 200);
    const parsedRefresh = JSON.parse(refreshRes.body);
    assert.equal(parsedRefresh.isError, false);
    assert.equal(parsedRefresh.structuredContent.surface, "side_panel");
    assert.equal(fs.existsSync(activeContextPath), false, "read-only live workbench must never write active_context.json");
    assert.equal(fs.readFileSync(legacyMetaPath, "utf8"), legacyMetaRaw, "legacy meta.json must remain untouched");
    assert.equal(fs.readFileSync(deadMetaPath, "utf8"), deadMetaRaw, "dead running meta.json must remain untouched");

    const detailRes = await httpPost(
      port,
      "/api/live-tool",
      JSON.stringify({ name: "app_job_action", arguments: { action: "get_details", job_id: "claude-dead-2" } }),
      { Origin: sameOrigin },
    );
    assert.equal(detailRes.status, 200);
    assert.equal(fs.existsSync(path.join(deadRunningDir, "last_message.md")), false, "must not create last_message.md");
    assert.deepEqual(snapshotTree(stateDir), initialTree, "entire stateDir must remain byte-for-byte unchanged");
    assert.throws(() => manager._save_meta({ job_id: "x" }), /read-only/i);

    // 4. Malformed / null JSON -> 400; oversized payload -> 413
    const badJson = await httpPost(port, "/api/live-tool", "{not-json", { Origin: sameOrigin });
    assert.equal(badJson.status, 400);
    const nullJson = await httpPost(port, "/api/live-tool", "null", { Origin: sameOrigin });
    assert.equal(nullJson.status, 400);
    const huge = await httpPost(port, "/api/live-tool", "x".repeat(300 * 1024), { Origin: sameOrigin });
    assert.equal(huge.status, 413);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resume_task preserves parent origin_conversation_id so auto-wakeup works", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "geminiron-resume-origin-"));
  try {
    const stateDir = path.join(tmp, "state");
    const projectDir = path.join(tmp, "proj");
    fs.mkdirSync(path.join(stateDir, "jobs", "parent-1"), { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const manager = new JobManager(stateDir, {
      env: {},
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    fs.writeFileSync(
      path.join(stateDir, "jobs", "parent-1", "meta.json"),
      JSON.stringify({
        job_id: "parent-1",
        executor: "codex",
        role: "reviewer",
        mode: "read_only",
        status: "completed",
        session_id: "sess-123",
        effective_cwd: projectDir,
        project_root: projectDir,
        origin_conversation_id: "conv-origin-999",
        created_at: 1_700_000_000,
      }),
      "utf8",
    );
    const resumed = manager.resumeTask({ jobId: "parent-1", prompt: "Re-review" });
    const childMeta = JSON.parse(
      fs.readFileSync(path.join(stateDir, "jobs", resumed.job_id, "meta.json"), "utf8"),
    );
    assert.equal(childMeta.origin_conversation_id, "conv-origin-999");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
