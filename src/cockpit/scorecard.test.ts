import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { probeEnvironmentCapabilities } from "../jobs/capabilities";
import { attentionForJobs } from "./bridge/attention";
import { buildCockpitState } from "./bridge/state_builder";
import { lifecycleFor } from "./bridge/jobs_view";
import { ContextMonitor } from "./context/monitor";
import { sessionUsageFromSteps } from "./context/helpers";
import { dismissAttention } from "../wake/attention";
import { writeConversationBinding } from "../wake/conversation_binding";
import { JobManager } from "../jobs/manager";
import {
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  setDefaultExecutor,
  updateUnifiedSettings,
} from "../shared/settings";
import {
  atomicWriteJson,
  withFileLock,
} from "../shared/utils";

(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "brawn-phase2-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

interface Fixture {
  base: string;
  antigravity: string;
  plugins: string;
  state: string;
  project: string;
  manager: JobManager;
  monitor: ContextMonitor;
}

function setup(env: Record<string, string | undefined> = {}): Fixture {
  const base = tmp();
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  const project = path.join(base, "project");
  for (const dir of [
    path.join(antigravity, "brain"),
    path.join(antigravity, "mcp"),
    path.join(antigravity, "builtin", "skills"),
    plugins,
    path.join(state, "jobs"),
    project,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const manager = new JobManager(state, {
    pluginRoot: plugins,
    now: () => NOW_SEC,
    env,
  });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir: state,
    clock: () => new Date(NOW_MS),
  });
  return { base, antigravity, plugins, state, project, manager, monitor };
}

function writeTranscript(fixture: Fixture, conversationId: string, steps: Dict[]): void {
  const target = path.join(
    fixture.antigravity,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`, "utf8");
}

function plannerStep(
  index: number,
  createdMs: number,
  input: number,
  cached: number,
  output: number,
): Dict {
  return {
    step_index: index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    created_at: new Date(createdMs).toISOString(),
    model: "gemini-4-hydrogen-tiered-high",
    input_tokens: input,
    cache_read_tokens: cached,
    output_tokens: output,
    content: "Worked.",
  };
}

function seedJob(fixture: Fixture, meta: Dict): Dict {
  const jobId = String(meta.job_id);
  const jobDir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, String(meta.summary ?? ""), "utf8");
  const full: Dict = {
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 30,
    finished_at: NOW_SEC - 5,
    exit_code: 0,
    effective_cwd: fixture.project,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    batch_id: "batch-phase2",
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    ...meta,
  };
  fixture.manager.saveMeta(full);
  return full;
}

function makeExecutable(target: string, version = "1.2.3"): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 });
  fs.chmodSync(target, 0o755);
}

// ---------------------------------------------------------------------------
// Unified settings
// ---------------------------------------------------------------------------

test("session scorecard compares exact PLANNER_RESPONSE totals with subagents", () => {
  const conversation = "aaaaaaaa-1111-4222-8333-444455556666";
  const fixture = setup();
  try {
    writeTranscript(fixture, conversation, [
      plannerStep(0, NOW_MS - 120_000, 1_000, 400, 100),
      {
        step_index: 1,
        source: "SYSTEM",
        type: "CHECKPOINT",
        created_at: new Date(NOW_MS - 90_000).toISOString(),
        input_tokens: 5_000,
        cache_read_tokens: 0,
        output_tokens: 50,
        content: "# Resuming from a compaction",
      },
      plannerStep(2, NOW_MS - 60_000, 2_000, 1_600, 200),
    ]);
    writeConversationBinding(fixture.state, {
      conversationId: conversation,
      at: NOW_SEC,
    });
    seedJob(fixture, {
      job_id: "sub-a",
      origin_conversation_id: conversation,
      status: "completed",
      telemetry: {
        input_tokens: 1_000,
        cached_input_tokens: 700,
        net_new_input_tokens: 300,
        output_tokens: 200,
        total_tokens: 1_200,
        tool_calls: 2,
      },
    });
    seedJob(fixture, {
      job_id: "sub-b",
      origin_conversation_id: conversation,
      status: "completed",
      telemetry: {
        input_tokens: 500,
        cached_input_tokens: 100,
        net_new_input_tokens: 400,
        output_tokens: 50,
        total_tokens: 550,
        tool_calls: 1,
      },
    });
    seedJob(fixture, {
      job_id: "sub-c",
      origin_conversation_id: conversation,
      status: "completed",
      telemetry: {},
    });

    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      conversationId: conversation,
      scope: "session",
      limit: 1,
    });
    assert.deepEqual(Object.keys(state.session_scorecard.comparison).sort(), [
      "main",
      "subagents",
    ]);
    const main = state.session_scorecard.comparison.main;
    assert.equal(main.uncached_input_tokens, 3_000);
    assert.equal(main.cached_tokens, 2_000);
    assert.equal(main.output_tokens, 300);
    assert.equal(main.input_total_tokens, 5_000);
    assert.equal(main.total_tokens, 5_300);
    assert.equal(main.cache_hit_rate, 0.4);
    assert.equal(main.calls, 2);
    assert.equal(main.has_data, true);
    assert.equal(state.context.session_usage.total_tokens, 5_300);

    const subagents = state.session_scorecard.comparison.subagents;
    assert.equal(subagents.uncached_input_tokens, 700);
    assert.equal(subagents.cached_tokens, 800);
    assert.equal(subagents.output_tokens, 250);
    assert.equal(subagents.total_tokens, 1_750);
    assert.equal(subagents.cache_hit_rate, 0.5333);
    assert.equal(subagents.job_count, 3);
    assert.equal(subagents.tool_calls, 3);
    assert.equal(subagents.has_data, true);

    // Session scope must not truncate to the display `limit`.
    assert.equal(state.session_scorecard.tasks_total, 3);
    // Existing fields stay backwards compatible.
    assert.equal(state.session_scorecard.subagent_tokens_total, 1_750);
    assert.equal(state.session_scorecard.subagent_cached_tokens, 800);
  } finally {
    cleanup(fixture.base);
  }
});

test("sessionUsageFromSteps ignores CHECKPOINT rows and returns null cache rate without input", () => {
  const usage = sessionUsageFromSteps([
    plannerStep(0, NOW_MS, 100, 0, 10),
    {
      step_index: 1,
      type: "CHECKPOINT",
      input_tokens: 900,
      cache_read_tokens: 99,
      output_tokens: 99,
    },
    plannerStep(2, NOW_MS + 1, 0, 50, 0),
  ]);
  assert.equal(usage.uncached_input_tokens, 100);
  assert.equal(usage.cached_tokens, 50);
  assert.equal(usage.input_total_tokens, 150);
  assert.equal(usage.output_tokens, 10);
  assert.equal(usage.total_tokens, 160);
  assert.equal(usage.calls, 2);

  const empty = sessionUsageFromSteps([]);
  assert.equal(empty.cache_hit_rate, null);
  assert.equal(empty.has_data, false);
});

// ---------------------------------------------------------------------------
// Attention classification
// ---------------------------------------------------------------------------
})();
