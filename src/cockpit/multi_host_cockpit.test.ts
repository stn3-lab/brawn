import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";

import { createDefaultHostRegistry } from "../adapters";
import { JobManager } from "../jobs/manager";
import { buildPausedOrchestratorNotice, PAUSED_ORCHESTRATOR_NOTICE } from "../shared/session_orchestration";
import { closeStateDb } from "../shared/state_db";
import { buildCockpitState } from "./bridge/state_builder";
import { ContextMonitor } from "./context/monitor";
import { rmWithRetry } from "../shared/utils";

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    closeStateDb(dir);
    try {
      rmWithRetry(dir);
    } catch {
      // ignore
    }
  }
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-cockpit-multihost-"));
  cleanupDirs.push(dir);
  return dir;
}

test("multi-host ContextMonitor & buildCockpitState scan AGY + Codex, filter Codex worker sessions, and honor model_context_window", () => {
  const root = tmp();
  const stateDir = path.join(root, "state");
  const agyDir = path.join(root, "antigravity");
  const codexHome = path.join(root, "codex-home");
  const projectDir = path.join(root, "project");
  const workerWorktree = path.join(root, "worktrees", "codex-worker-wt");

  const agyConvId = "11111111-1111-4111-8111-111111111111";
  const codexConvId = "22222222-2222-4222-8222-222222222222";
  const workerBySidId = "33333333-3333-4333-8333-333333333333";
  const workerByExecCwdId = "44444444-4444-4444-8444-444444444444";

  fs.mkdirSync(path.join(agyDir, "brain", agyConvId, ".system_generated", "logs"), { recursive: true });
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "28"), { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(workerWorktree, { recursive: true });

  const nowMs = new Date("2026-12-28T10:00:00Z").getTime();
  const nowSec = nowMs / 1000;

  // 1. Seed AGY transcript.
  fs.writeFileSync(
    path.join(agyDir, "brain", agyConvId, ".system_generated", "logs", "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-28T09:50:00Z",
        content: `Inspect file://${projectDir}/README.md`,
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-28T09:51:00Z",
        model: "gemini-3-pro",
        input_tokens: 10_000,
        cache_read_tokens: 40_000,
        output_tokens: 500,
        content: "Done inspecting AGY project.",
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  // 2. Seed Codex Desktop rollout with model_context_window = 272_000 and 68_000 total prompt tokens (= 25%).
  fs.writeFileSync(
    path.join(codexHome, "sessions", "2026", "12", "28", `rollout-2026-12-28T09-55-00-${codexConvId}.jsonl`),
    [
      JSON.stringify({
        timestamp: "2026-12-28T09:55:00Z",
        type: "session_meta",
        payload: { id: codexConvId, cwd: projectDir, originator: "codex_desktop", source: "desktop" },
      }),
      JSON.stringify({
        timestamp: "2026-12-28T09:55:01Z",
        type: "turn_context",
        payload: { cwd: projectDir, model: "gpt-5.4", effort: "high" },
      }),
      JSON.stringify({
        timestamp: "2026-12-28T09:55:02Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Build multi-host daemon" }] },
      }),
      JSON.stringify({
        timestamp: "2026-12-28T09:55:10Z",
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Dispatching worker." }] },
      }),
      JSON.stringify({
        timestamp: "2026-12-28T09:55:11Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            model_context_window: 272_000,
            last_token_usage: {
              input_tokens: 68_000,
              cached_input_tokens: 51_000,
              output_tokens: 1_200,
              total_tokens: 69_200,
            },
            total_token_usage: {
              input_tokens: 68_000,
              cached_input_tokens: 51_000,
              output_tokens: 1_200,
              total_tokens: 69_200,
            },
          },
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  // 3. Seed two Brawn-spawned Codex worker rollouts that MUST be filtered out.
  fs.writeFileSync(
    path.join(codexHome, "sessions", "2026", "12", "28", `rollout-2026-12-28T09-56-00-${workerBySidId}.jsonl`),
    [
      JSON.stringify({
        timestamp: "2026-12-28T09:56:00Z",
        type: "session_meta",
        payload: { id: workerBySidId, cwd: projectDir, originator: "codex_exec", source: "exec" },
      }),
      JSON.stringify({
        timestamp: "2026-12-28T09:56:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "worker prompt 1" }] },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(codexHome, "sessions", "2026", "12", "28", `rollout-2026-12-28T09-57-00-${workerByExecCwdId}.jsonl`),
    [
      JSON.stringify({
        timestamp: "2026-12-28T09:57:00Z",
        type: "session_meta",
        payload: { id: workerByExecCwdId, cwd: workerWorktree, originator: "codex_exec", source: "exec" },
      }),
      JSON.stringify({
        timestamp: "2026-12-28T09:57:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "worker prompt 2" }] },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  const env = {
    ANTIGRAVITY_DIR: agyDir,
    CODEX_HOME: codexHome,
  };
  const registry = createDefaultHostRegistry({ host: "agy", env, stateDir });
  const manager = new JobManager(stateDir, {
    env,
    hostAdapter: registry.resolve("agy"),
    hostRegistry: registry,
    now: () => nowSec,
    probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agy: true, agentapi: false }),
  });
  manager.saveMeta({
    job_id: "codex-worker-1",
    executor: "codex",
    role: "implementer",
    status: "completed",
    session_id: workerBySidId,
    origin_conversation_id: codexConvId,
    origin_host: "codex",
    project_root: projectDir,
    effective_cwd: projectDir,
    created_at: nowSec - 120,
    finished_at: nowSec - 60,
  });
  manager.saveMeta({
    job_id: "codex-worker-2",
    executor: "codex",
    role: "implementer",
    status: "running",
    session_id: null,
    origin_conversation_id: codexConvId,
    origin_host: "codex",
    project_root: projectDir,
    effective_cwd: workerWorktree,
    worktree: { worktree_root: workerWorktree, branch: "brawn/codex-worker-2" },
    created_at: nowSec - 30,
  });

  const monitor = new ContextMonitor({
    stateDir,
    antigravityDir: agyDir,
    env,
    jobManager: manager,
    hostAdapter: registry.resolve("agy"),
    hostRegistry: registry,
    clock: () => new Date(nowMs),
  });

  // Verify Codex cockpit state.
  const codexState = buildCockpitState(manager, monitor, {
    conversationId: codexConvId,
    scope: "session",
    hostRegistry: registry,
  });
  const convIds = (codexState.context.conversations as Array<{ id: string; host_id?: string }>).map(
    (c) => c.id,
  );
  assert.ok(convIds.includes(agyConvId), "AGY conversation must be discovered");
  assert.ok(convIds.includes(codexConvId), "Codex Desktop conversation must be discovered");
  assert.equal(convIds.includes(workerBySidId), false, "Brawn worker by session_id must be filtered out");
  assert.equal(convIds.includes(workerByExecCwdId), false, "Brawn codex_exec worker by cwd must be filtered out");

  assert.equal(codexState.host_id, "codex");
  assert.equal(codexState.host_adapter, "codex");
  assert.equal(codexState.host_capabilities?.supportsNativeWake, false);
  assert.equal(codexState.host_capabilities?.supportsSidecar, false);
  assert.equal(codexState.host_capabilities?.supportsContextTelemetry, true);
  assert.equal(codexState.brain.provider, "codex");
  assert.equal(codexState.topology.nodes[0]?.title, "Codex 大脑");
  assert.equal(codexState.context.window_limit, 272_000);
  assert.equal(codexState.context.total_tokens, 68_000);
  assert.equal(codexState.context.used_pct, 25);

  // Verify AGY cockpit state on the exact same multi-host monitor/registry.
  const agyState = buildCockpitState(manager, monitor, {
    conversationId: agyConvId,
    scope: "session",
    hostRegistry: registry,
  });
  assert.equal(agyState.host_id, "agy");
  assert.equal(agyState.host_adapter, "agy");
  assert.equal(agyState.host_capabilities?.supportsNativeWake, true);
  assert.equal(agyState.host_capabilities?.supportsSidecar, true);
  assert.equal(agyState.brain.provider, "agy");
  assert.equal(agyState.topology.nodes[0]?.title, "AGY 大脑");
});

test("buildPausedOrchestratorNotice adapts cleanly per host while preserving AGY default", () => {
  assert.equal(buildPausedOrchestratorNotice(), PAUSED_ORCHESTRATOR_NOTICE);
  assert.equal(buildPausedOrchestratorNotice("agy"), PAUSED_ORCHESTRATOR_NOTICE);
  assert.match(buildPausedOrchestratorNotice("codex"), /Codex/);
  assert.doesNotMatch(buildPausedOrchestratorNotice("codex"), /Antigravity/);
  assert.doesNotMatch(buildPausedOrchestratorNotice("generic"), /Antigravity/);
});
