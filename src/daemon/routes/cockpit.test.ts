import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import WebSocket from "ws";

import { GenericHostAdapter } from "../../adapters/generic_adapter";
import { ContextMonitor } from "../../cockpit/context/monitor";
import {
  TOPOLOGY_RECENT_SETTLED_DETAIL_COUNT,
  TOPOLOGY_SETTLED_NODES_MAX,
} from "../../cockpit/bridge/topology";
import { JobManager } from "../../jobs/manager";
import { addPendingCompletion } from "../../wake/pending_completions";
import {
  createDaemonServer,
  DAEMON_HEADERS_TIMEOUT_MS,
  DAEMON_KEEP_ALIVE_TIMEOUT_MS,
  DAEMON_REQUEST_TIMEOUT_MS,
  type DaemonServer,
} from "../server";
import { normalizeCockpitState } from "../../../ui/src/cockpit/cockpitContract";
import { rmWithRetry } from "../../shared/utils";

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
      rmWithRetry(dir);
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
  // Brain + 4 pinned (2 running, 1 failure, 1 pending) + all 109 remaining settled
  // chains (up to TOPOLOGY_SETTLED_NODES_MAX = 200) stay visible for Execution Graph.
  assert.equal(payload.topology.nodes.length, 1 + 113);
  assert.ok(
    payload.topology.nodes.length <= 1 + 4 + TOPOLOGY_SETTLED_NODES_MAX,
    `expected bounded topology nodes, got ${payload.topology.nodes.length}`,
  );
  // Older settled chains beyond newest 24 are compacted so payload stays lean.
  const olderSettledWire = (payload.topology.nodes as Dict[]).find(
    (n) => n.id === "settled-010",
  );
  assert.ok(olderSettledWire, "older settled node remains browsable in Execution Graph");
  assert.ok(!olderSettledWire.summary_excerpt);
  assert.deepEqual(olderSettledWire.attempts, []);
  assert.ok(!olderSettledWire.changed_files?.length);
  assert.ok(!olderSettledWire.changed_file_stats?.length);
  assert.ok(!olderSettledWire.diff_stat);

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

test("/api/state/cockpit keeps a 150-job session under 200 KB while exposing all chains to Execution Graph", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-cockpit-150-"));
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
  const conversationId = "22222222-3333-4444-8555-666666667777";

  for (let i = 0; i < 148; i += 1) {
    seedHeavyJob(manager, projectDir, conversationId, {
      job_id: `task-${String(i).padStart(3, "0")}`,
      created_at: NOW_SEC - 20_000 + i * 30,
      started_at: NOW_SEC - 19_999 + i * 30,
      finished_at: NOW_SEC - 19_970 + i * 30,
    });
  }
  seedHeavyJob(manager, projectDir, conversationId, {
    job_id: "live-149",
    status: "running",
    finished_at: null,
    created_at: NOW_SEC - 20,
    started_at: NOW_SEC - 19,
  });
  seedHeavyJob(manager, projectDir, conversationId, {
    job_id: "fail-150",
    status: "failed",
    exit_code: 1,
    failure_reason: "Test failure",
    created_at: NOW_SEC - 10,
    started_at: NOW_SEC - 9,
    finished_at: NOW_SEC - 5,
  });

  const daemon = createDaemonServer({
    manager,
    monitor,
    adapter: new GenericHostAdapter(),
    mode: "standalone",
    token: "test-token",
  });
  activeServers.push(daemon);

  const addr = await daemon.start(0);
  const res = await fetch(
    `${addr.url}/api/state/cockpit?conversation_id=${encodeURIComponent(conversationId)}&scope=session`,
    { headers: { Authorization: "Bearer test-token" } },
  );
  assert.equal(res.status, 200);
  const rawBody = await res.text();
  const payloadBytes = Buffer.byteLength(rawBody, "utf8");
  assert.ok(
    payloadBytes < 200 * 1024,
    `expected <200 KiB for 150-job cockpit payload, got ${Math.round(payloadBytes / 1024)} KiB`,
  );

  const payload = JSON.parse(rawBody) as Dict;
  const nodes = payload.topology.nodes as Dict[];
  assert.equal(nodes.length, 1 + 150, "all 150 tasks must stay browsable in Execution Graph");
  assert.equal(payload.session_scorecard.tasks_total, 150);

  const compactOld = nodes.find((n) => n.id === "task-004")!;
  assert.ok(!compactOld.summary_excerpt);
  assert.deepEqual(compactOld.attempts, []);
  assert.ok(!compactOld.changed_file_stats?.length);
  assert.equal(compactOld.title, "Task task-004");
  assert.equal(compactOld.status, "completed");

  const detailedSettledCount = nodes.filter(
    (n) => n.id.startsWith("task-") && n.attempts.length > 0,
  ).length;
  // Newest 24 settled chains retain full detail.
  assert.equal(detailedSettledCount, TOPOLOGY_RECENT_SETTLED_DETAIL_COUNT);

  const uiState = normalizeCockpitState(payload);
  assert.equal(uiState.nodes.length, 1 + 150);
  const uiOld = uiState.nodes.find((n) => n.id === "task-004");
  assert.ok(uiOld);
  assert.equal(uiOld.title, "Task task-004");
  assert.equal(uiOld.status, "completed");

  // Explicitly selecting an older settled task preserves its full details on demand.
  const selectedRes = await fetch(
    `${addr.url}/api/state/cockpit?conversation_id=${encodeURIComponent(conversationId)}&scope=session&selected_job_id=task-005`,
    { headers: { Authorization: "Bearer test-token" } },
  );
  assert.equal(selectedRes.status, 200);
  const selectedPayload = (await selectedRes.json()) as Dict;
  const selectedOld = (selectedPayload.topology.nodes as Dict[]).find(
    (n) => n.id === "task-005",
  )!;
  assert.ok(selectedOld.summary_excerpt.length > 0);
  assert.equal(selectedOld.changed_file_stats.length, 12);
  assert.equal(selectedOld.attempts.length, 1);
});

test("/api/state/cockpit preserves exact subagent count and token/tool totals after retention pruning and double-sweep", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-cockpit-retention-"));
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
    env: {
      BRAWN_RETENTION_MAX_JOBS: "20",
      BRAWN_RETENTION_MAX_DAYS: "14",
    },
    probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agy: false, agentapi: true }),
  });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir,
    clock: () => new Date(NOW_MS),
  });
  const conversationId = "44444444-5555-4666-8777-888888889999";

  // Seed 35 completed + 1 unresolved failed + 1 running = 37 jobs in one session.
  for (let i = 0; i < 35; i += 1) {
    seedHeavyJob(manager, projectDir, conversationId, {
      job_id: `hist-${String(i).padStart(3, "0")}`,
      created_at: NOW_SEC - 10_000 + i * 60,
      started_at: NOW_SEC - 9_999 + i * 60,
      finished_at: NOW_SEC - 9_970 + i * 60,
    });
  }
  seedHeavyJob(manager, projectDir, conversationId, {
    job_id: "hist-failed",
    status: "failed",
    exit_code: 1,
    failure_reason: "historical failure",
    created_at: NOW_SEC - 20_000,
    started_at: NOW_SEC - 19_999,
    finished_at: NOW_SEC - 19_950,
  });
  seedHeavyJob(manager, projectDir, conversationId, {
    job_id: "hist-running",
    status: "running",
    finished_at: null,
    created_at: NOW_SEC - 10,
    started_at: NOW_SEC - 9,
  });

  const daemon = createDaemonServer({
    manager,
    monitor,
    adapter: new GenericHostAdapter(),
    mode: "standalone",
    token: "test-token",
  });
  activeServers.push(daemon);
  const addr = await daemon.start(0);

  const fetchCockpit = async (): Promise<{ payload: Dict; bytes: number }> => {
    const res = await fetch(
      `${addr.url}/api/state/cockpit?conversation_id=${encodeURIComponent(conversationId)}&scope=session`,
      { headers: { Authorization: "Bearer test-token" } },
    );
    assert.equal(res.status, 200);
    const text = await res.text();
    return { payload: JSON.parse(text) as Dict, bytes: Buffer.byteLength(text, "utf8") };
  };

  const before = await fetchCockpit();
  assert.equal(before.payload.session_scorecard.tasks_total, 37);
  assert.equal(before.payload.session_scorecard.tasks_completed, 35);
  assert.equal(before.payload.session_scorecard.tasks_failed, 1);
  assert.equal(before.payload.session_scorecard.tasks_running, 1);
  assert.equal(before.payload.session_scorecard.subagent_tokens_total, 37 * 15_000);
  assert.equal(before.payload.session_scorecard.subagent_cached_tokens, 37 * 9_000);
  assert.equal(before.payload.session_scorecard.subagent_tool_calls, 37 * 12);
  assert.equal(before.payload.session_scorecard.estimated_brain_tokens_saved, 37 * 3_000);

  // First retention sweep prunes the oldest 16 terminal jobs (36 terminal -> keep 20).
  const sweep1 = await manager.runRetentionSweep();
  assert.equal(sweep1.removedJobs, 16);
  assert.equal(fs.readdirSync(manager.jobsDir).length, 21);

  const after1 = await fetchCockpit();
  assert.ok(after1.bytes <= before.bytes, "pruning must not inflate cockpit payload size");
  // No fake topology nodes fabricated for pruned jobs (brain + 21 live jobs).
  assert.equal(after1.payload.topology.nodes.length, 1 + 21);
  // Cumulative counts and token/tool sums remain exact.
  assert.equal(after1.payload.session_scorecard.tasks_total, 37);
  assert.equal(after1.payload.session_scorecard.tasks_completed, 35);
  assert.equal(after1.payload.session_scorecard.tasks_failed, 1);
  assert.equal(after1.payload.session_scorecard.tasks_running, 1);
  assert.equal(after1.payload.session_scorecard.subagent_tokens_total, 37 * 15_000);
  assert.equal(after1.payload.session_scorecard.subagent_cached_tokens, 37 * 9_000);
  assert.equal(after1.payload.session_scorecard.subagent_tool_calls, 37 * 12);
  assert.equal(after1.payload.session_scorecard.estimated_brain_tokens_saved, 37 * 3_000);
  assert.equal(after1.payload.session_scorecard.comparison.subagents.job_count, 37);
  assert.equal(after1.payload.session_scorecard.comparison.subagents.total_tokens, 37 * 15_000);
  assert.equal(after1.payload.session_scorecard.comparison.subagents.cached_tokens, 37 * 9_000);
  assert.equal(after1.payload.session_scorecard.comparison.subagents.output_tokens, 37 * 3_000);
  assert.equal(after1.payload.session_scorecard.comparison.subagents.uncached_input_tokens, 37 * 3_000);
  assert.equal(after1.payload.session_scorecard.comparison.subagents.tool_calls, 37 * 12);
  assert.equal(after1.payload.session_scorecard.by_executor.dsh.tasks, 37);
  assert.equal(after1.payload.session_scorecard.by_executor.dsh.tokens, 37 * 15_000);
  assert.equal(after1.payload.dashboard.summary.total, 37);
  assert.equal(after1.payload.pulse.total_count, 37);
  const recent = (after1.payload.session.recent_sessions as Dict[]).find(
    (entry) => entry.conversation_id === conversationId,
  );
  assert.ok(recent);
  assert.equal(recent.job_count, 37);

  // Double-sweeping is idempotent: no directories removed and no double counting.
  const sweep2 = await manager.runRetentionSweep();
  assert.equal(sweep2.removedJobs, 0);
  const after2 = await fetchCockpit();
  assert.equal(after2.payload.session_scorecard.tasks_total, 37);
  assert.equal(after2.payload.session_scorecard.subagent_tokens_total, 37 * 15_000);
  assert.equal(after2.payload.session_scorecard.subagent_tool_calls, 37 * 12);
  assert.equal(after2.payload.dashboard.summary.total, 37);
});
