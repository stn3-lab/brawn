import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import WebSocket from "ws";

import { GenericHostAdapter } from "../../adapters/generic_adapter";
import { ContextMonitor } from "../../cockpit/context_monitor";
import { TOPOLOGY_SETTLED_NODES_MAX } from "../../cockpit/bridge/topology";
import { JobManager } from "../../jobs/jobs";
import { addPendingCompletion } from "../../wake/pending_completions";
import {
  createDaemonServer,
  DAEMON_HEADERS_TIMEOUT_MS,
  DAEMON_KEEP_ALIVE_TIMEOUT_MS,
  DAEMON_REQUEST_TIMEOUT_MS,
  type DaemonServer,
} from "../server";
import { normalizeCockpitState } from "../../../ui/src/cockpit/cockpitContract";

type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 10, 29, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

const cleanupDirs: string[] = [];
const activeServers: DaemonServer[] = [];

afterEach(async () => {
  for (const srv of activeServers.splice(0)) {
    await srv.stop();
  }
  for (const dir of cleanupDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function seedHeavyJob(
  manager: JobManager,
  projectDir: string,
  conversationId: string,
  meta: Dict,
): void {
  const jobId = String(meta.job_id);
  const jobDir = path.join(manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  // Simulate a realistic heavy worker stdout with 35 tool steps (~9 KB).
  const stdoutLines = Array.from({ length: 35 }, (_, stepIdx) =>
    JSON.stringify({
      type: "tool_use",
      name: "edit_file",
      input: {
        path: `src/module_${stepIdx}.ts`,
        summary: `Applied incremental update ${stepIdx} `.repeat(5),
      },
    }),
  );
  fs.writeFileSync(stdoutPath, `${stdoutLines.join("\n")}\n`, "utf8");
  fs.writeFileSync(stderrPath, "non-fatal diagnostic line\n".repeat(8), "utf8");
  fs.writeFileSync(
    lastMsgPath,
    `Completed ${jobId}: refactored handlers, updated contracts, and verified unit suites. `.repeat(10),
    "utf8",
  );
  const changedFiles = Array.from({ length: 12 }, (_, idx) => `src/area/${jobId}/file_${idx}.ts`);
  const changedFileStats = changedFiles.map((filePath, idx) => ({
    path: filePath,
    additions: 10 + idx,
    deletions: idx,
  }));
  const diffStat =
    `${changedFiles.map((f) => ` ${f} | 15 ++++++++++-----`).join("\n")}\n` +
    ` 12 files changed, 186 insertions(+), 66 deletions(-)`;
  manager.saveMeta({
    job_id: jobId,
    task_title: `Task ${jobId}`,
    origin_conversation_id: conversationId,
    executor: "dsh",
    model: "deepseek-v4.1-flash",
    resolved_model: "deepseek-v4.1-flash",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 1000,
    started_at: NOW_SEC - 999,
    finished_at: NOW_SEC - 950,
    exit_code: 0,
    session_id: `sess-${jobId}`,
    effective_cwd: projectDir,
    project_root: projectDir,
    project_name: "heavy-project",
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    workspace_baseline: { tree: "a".repeat(40), captured_at: NOW_SEC - 1000 },
    final_diff_summary: {
      changed_files: changedFiles,
      changed_files_total: changedFiles.length,
      changed_file_stats: changedFileStats,
      insertions: 186,
      deletions: 66,
      diff_stat: diffStat,
    },
    telemetry: {
      total_tokens: 15_000,
      input_tokens: 12_000,
      output_tokens: 3_000,
      cached_input_tokens: 9_000,
      net_new_input_tokens: 3_000,
      tool_calls: 12,
      turns: 6,
    },
    ...meta,
  });
}

test("/api/state/cockpit keeps a 113-job session compact (<250 KB) with exact counts and UI compatibility", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-cockpit-route-"));
  cleanupDirs.push(base);
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const stateDir = path.join(base, "state");
  const projectDir = path.join(base, "project");
  for (const dir of [
    path.join(antigravity, "brain"),
    path.join(antigravity, "mcp"),
    path.join(antigravity, "builtin", "skills"),
    plugins,
    path.join(stateDir, "jobs"),
    projectDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const manager = new JobManager(stateDir, {
    pluginRoot: plugins,
    now: () => NOW_SEC,
    env: {},
    probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agy: false, agentapi: true }),
  });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir,
    clock: () => new Date(NOW_MS),
  });
  const conversationId = "11111111-2222-4333-8444-555555556666";

  // 110 settled historical jobs (oldest first).
  for (let i = 0; i < 110; i += 1) {
    seedHeavyJob(manager, projectDir, conversationId, {
      job_id: `settled-${String(i).padStart(3, "0")}`,
      created_at: NOW_SEC - 10_000 + i * 20,
      started_at: NOW_SEC - 9_999 + i * 20,
      finished_at: NOW_SEC - 9_980 + i * 20,
    });
  }
  // 1 old unresolved failure (must stay pinned in topology despite age).
  seedHeavyJob(manager, projectDir, conversationId, {
    job_id: "old-unresolved-failure",
    status: "failed",
    exit_code: 1,
    failure_reason: "AssertionError: expected compact payload",
    created_at: NOW_SEC - 20_000,
    started_at: NOW_SEC - 19_999,
    finished_at: NOW_SEC - 19_950,
  });
  // 2 live running jobs (must stay pinned in topology).
  seedHeavyJob(manager, projectDir, conversationId, {
    job_id: "active-worker-1",
    status: "running",
    finished_at: null,
    created_at: NOW_SEC - 25,
    started_at: NOW_SEC - 24,
  });
  seedHeavyJob(manager, projectDir, conversationId, {
    job_id: "active-worker-2",
    status: "running",
    finished_at: null,
    created_at: NOW_SEC - 15,
    started_at: NOW_SEC - 14,
  });
  // Old settled job referenced by a pending completion must also stay pinned.
  addPendingCompletion(stateDir, {
    id: "pending-settled-000",
    job_id: "settled-000",
    conversation_id: conversationId,
    batch_id: null,
    task_title: "Task settled-000",
    status: "completed",
    summary: "done",
    message: "[Brawn] Task settled-000 done",
    created_at: NOW_SEC - 9_980,
    wake_deferred_at: NOW_SEC - 9_970,
    wake_deferred_reason: "user_moved_on",
    confirmed_at: null,
    confirmed_by: null,
  });

  const daemon = createDaemonServer({
    manager,
    monitor,
    adapter: new GenericHostAdapter(),
    mode: "standalone",
    token: "test-token",
  });
  activeServers.push(daemon);

  // Verify HTTP server timeout configuration against zombie sleep/wake sockets.
  assert.equal(daemon.server.keepAliveTimeout, DAEMON_KEEP_ALIVE_TIMEOUT_MS);
  assert.equal(daemon.server.headersTimeout, DAEMON_HEADERS_TIMEOUT_MS);
  assert.equal(daemon.server.requestTimeout, DAEMON_REQUEST_TIMEOUT_MS);
  assert.ok(daemon.server.headersTimeout > daemon.server.keepAliveTimeout);

  const addr = await daemon.start(0);
  const res = await fetch(
    `${addr.url}/api/state/cockpit?conversation_id=${encodeURIComponent(conversationId)}&scope=session`,
    { headers: { Authorization: "Bearer test-token" } },
  );
  assert.equal(res.status, 200);
  const rawBody = await res.text();
  const payloadBytes = Buffer.byteLength(rawBody, "utf8");
  assert.ok(
    payloadBytes < 250 * 1024,
    `expected <250 KiB for 113-job cockpit payload, got ${Math.round(payloadBytes / 1024)} KiB`,
  );

  const payload = JSON.parse(rawBody) as Dict;
  assert.equal(payload.ok, true);
  // Exact full-session scorecard and counts across all 113 jobs.
  assert.equal(payload.session_scorecard.tasks_total, 113);
  assert.equal(payload.session_scorecard.tasks_completed, 110);
  assert.equal(payload.session_scorecard.tasks_running, 2);
  assert.equal(payload.session_scorecard.tasks_failed, 1);
  assert.equal(payload.dashboard.summary.total, 113);
  assert.equal(payload.pulse.total_count, 113);
  assert.equal(payload.attention_open_count, 1);
  assert.equal("all_jobs" in payload.dashboard, false);

  // Active, unresolved-failure, and pending-completion nodes are never pruned.
  const nodeIds = new Set((payload.topology.nodes as Dict[]).map((node) => node.id));
  assert.ok(nodeIds.has("brain"));
  assert.ok(nodeIds.has("active-worker-1"));
  assert.ok(nodeIds.has("active-worker-2"));
  assert.ok(nodeIds.has("old-unresolved-failure"));
  assert.ok(nodeIds.has("settled-000"));
  assert.ok(nodeIds.has("settled-109"));
  // Brain + 4 pinned (2 running, 1 failure, 1 pending) + capped 60 settled.
  assert.ok(
    payload.topology.nodes.length <= 1 + 4 + TOPOLOGY_SETTLED_NODES_MAX,
    `expected bounded topology nodes, got ${payload.topology.nodes.length}`,
  );

  // Dashboard jobs must not leak bulky on-demand fields or duplicate file lists.
  for (const job of payload.dashboard.jobs as Dict[]) {
    assert.equal("steps" in job, false);
    assert.equal("final_diff_summary" in job, false);
    assert.equal("workspace_baseline" in job, false);
    assert.equal("stderr_tail" in job, false);
    assert.equal("changed_files" in job, false);
    assert.equal("summary_preview" in job, false);
  }

  // Latest/single attempt does not duplicate changed_files or summary_excerpt on the wire,
  // yet UI normalization hydrates every rendered node cleanly.
  const recentSettledWire = (payload.topology.nodes as Dict[]).find(
    (n) => n.id === "settled-109",
  );
  assert.ok(recentSettledWire);
  assert.equal(recentSettledWire.changed_file_stats.length, 12);
  assert.deepEqual(recentSettledWire.changed_files, []);
  assert.deepEqual(recentSettledWire.attempts[0]?.changed_files, []);
  assert.equal(recentSettledWire.attempts[0]?.summary_excerpt, "");

  const uiState = normalizeCockpitState(payload);
  assert.equal(uiState.scorecard.tasksTotal, 113);
  const uiRecent = uiState.nodes.find((n) => n.id === "settled-109");
  assert.ok(uiRecent);
  assert.equal(uiRecent.files.length, 12);
  assert.ok(uiRecent.summary.length > 0);
  assert.equal(uiRecent.attempts[0]?.files.length, 12);
  assert.equal(uiRecent.attempts[0]?.summary, uiRecent.summary);
  const uiActive = uiState.nodes.find((n) => n.id === "active-worker-1");
  assert.ok(uiActive);
  assert.equal(uiActive.status, "running");

  // Verify WebSocket app-level ping -> pong liveness probe.
  const ws = new WebSocket(`${addr.url.replace(/^http/, "ws")}/api/events?token=test-token`);
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    const pongPromise = new Promise<Dict>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("missing pong frame")), 2_000);
      ws.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as Dict;
        if (frame.type === "pong") {
          clearTimeout(timer);
          resolve(frame);
        }
      });
    });
    ws.send(JSON.stringify({ type: "ping" }));
    const pong = await pongPromise;
    assert.deepEqual(pong, { type: "pong", data: { ok: true } });
  } finally {
    ws.terminate();
  }
});
