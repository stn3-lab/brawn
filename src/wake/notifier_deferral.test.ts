import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildCockpitState,
  computeBrainState,
} from "../cockpit/cockpit_bridge";
import {
  CLAUDE_CONTEXT_WINDOW,
  ContextMonitor,
  DEFAULT_CONTEXT_WINDOW,
  reconcileContextBuckets,
  windowLimitFor,
} from "../cockpit/context_monitor";
import * as jobs from "../jobs/jobs";
import { JobManager } from "../jobs/jobs";
import { runNotifierTick } from "./notifier";
import * as pending from "./pending_completions";
import { readPendingCompletions } from "./pending_completions";
import { CockpitHarness } from "../../tests/helpers/cockpitHarness";
import {
  readConfig,
  readUnifiedSettings,
  resolveDefaultExecutor,
  resolveGranularity,
  updateUnifiedSettings,
} from "../shared/settings";
import * as wake from "./wake_anchor";
import {
  tmp,
  cleanup,
} from "../../tests/helpers/serverHarness";

const TEST_HUB = {
  httpPort: 57334,
  csrfToken: "test-csrf-never-persisted",
  pid: process.pid,
  httpsPort: 57333,
  lsVersion: "2.39.0",
  hubFile: null,
  projectId: null,
  workspace: null,
};

function testTarget() {
  return {
    hub: TEST_HUB,
    hubs: [TEST_HUB],
    target: TEST_HUB,
    reason: "single_live" as const,
    ownerPid: TEST_HUB.pid,
    lockedByLiveHub: false,
    liveHubCount: 1,
    detail: null,
  };
}


(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "geminiron-v6-"): string {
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

function transcriptPath(fixture: Fixture, conversationId: string): string {
  return path.join(
    fixture.antigravity,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

function writeTranscript(
  fixture: Fixture,
  conversationId: string,
  steps: Dict[],
  mtimeSec = NOW_SEC,
): void {
  const target = transcriptPath(fixture, conversationId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
    "utf8",
  );
  fs.utimesSync(target, mtimeSec, mtimeSec);
}

function iso(date: Date): string {
  return date.toISOString();
}

function plannerStep(
  index: number,
  createdAt: Date,
  input: number,
  cacheRead: number,
  content = "ok",
): Dict {
  return {
    step_index: index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    created_at: iso(createdAt),
    model: "gemini-3-pro",
    content,
    thinking: "",
    tool_calls: [],
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: 100,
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
    job_id: jobId,
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 30,
    updated_at: NOW_SEC - 10,
    finished_at: NOW_SEC - 5,
    exit_code: 0,
    effective_cwd: fixture.project,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    batch_id: "batch-v6",
    root_job_id: jobId,
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    ...meta,
  };
  fixture.manager._save_meta(full);
  return full;
}

function cockpit(fixture: Fixture, options: Dict = {}): Dict {
  return buildCockpitState(fixture.manager, fixture.monitor, {
    projectRoot: fixture.project,
    batchId: "batch-v6",
    limit: 40,
    ...options,
  }) as Dict;
}

// ---------------------------------------------------------------------------
// 1. Settings precedence + fresh update responses
// ---------------------------------------------------------------------------

function writeNotifierConversation(
  appDataDir: string,
  conversation: string,
): void {
  const target = path.join(
    appDataDir,
    "brain",
    conversation,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `${[
      { step_index: 0, type: "USER_INPUT", created_at: 1000, content: "first" },
      { step_index: 1, type: "USER_INPUT", created_at: 2000, content: "second" },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n")}\n`,
    "utf8",
  );
  const old = Math.floor(Date.now() / 1000) - 120;
  fs.utimesSync(target, old, old);
}

function writeNotifierJob(
  stateDir: string,
  jobId: string,
  conversation: string,
  status: string,
  extra: Dict = {},
): string {
  const jobDir = path.join(stateDir, "jobs", jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "meta.json"),
    JSON.stringify({
      job_id: jobId,
      status,
      task_title: jobId,
      exit_code: status === "completed" ? 0 : 1,
      origin_conversation_id: conversation,
      notified_at: null,
      finished_at: Date.now() / 1000,
      wake_anchor: {
        user_turns: 1,
        last_user_ts: 1000,
        step_count: 1,
        captured_at: 1000,
      },
      ...extra,
    }),
    "utf8",
  );
  fs.writeFileSync(path.join(jobDir, "last_message.md"), "result", "utf8");
  return jobDir;
}

async function runWake(
  status: string,
  extra: Dict = {},
): Promise<{
  sends: number;
  skipped: string[];
  pending: number;
  meta: Dict;
}> {
  const stateDir = tmp();
  const appDataDir = tmp();
  const conversation = "a1b2c3d4-1111-4222-8333-444455556666";
  writeNotifierConversation(appDataDir, conversation);
  const jobDir = writeNotifierJob(
    stateDir,
    `v6-wake-${status}`,
    conversation,
    status,
    extra,
  );
  const sends: string[] = [];
  try {
    const result = await runNotifierTick({
      verifyDelivery: false,
    resolveTarget: testTarget,
      stateDir,
      appDataDir,
      deliver: async (_to, message) => {
        sends.push(message);
        return { ok: true, detail: "" };
      },
    });
    return {
      sends: sends.length,
      skipped: result.skipped.map((item) => item.reason),
      pending: readPendingCompletions(stateDir).length,
      meta: JSON.parse(fs.readFileSync(path.join(jobDir, "meta.json"), "utf8")),
    };
  } finally {
    cleanup(stateDir, appDataDir);
  }
}


test("failed/timed-out/loop-guard jobs bypass user_moved_on deferral", async () => {
  const failed = await runWake("failed");
  assert.equal(failed.sends, 1);
  assert.equal(failed.pending, 0);
  assert.ok(!failed.skipped.some((reason) => /user_moved_on/.test(reason)));
  assert.equal(failed.meta.wake_deferred_reason, undefined);
  assert.equal(typeof failed.meta.notified_at, "number");

  const timedOut = await runWake("timed_out", { timeout_reason: "wall_clock" });
  assert.equal(timedOut.sends, 1);
  assert.equal(timedOut.pending, 0);

  const loopGuard = await runWake("failed", {
    timeout_reason: "loop_guard",
    loop_health: "tripped",
  });
  assert.equal(loopGuard.sends, 1);
  assert.equal(loopGuard.pending, 0);
});

test("normal completed jobs keep conversation-aware user_moved_on deferral", async () => {
  const completed = await runWake("completed");
  assert.equal(completed.sends, 0);
  assert.equal(completed.pending, 1);
  assert.ok(completed.skipped.some((reason) => /user_moved_on/.test(reason)));
  assert.equal(completed.meta.wake_deferred_reason, "user_moved_on");
  assert.equal(typeof completed.meta.notified_at, "number");
});

test("intentional cancellations and interruptions keep user_moved_on deferral", async () => {
  for (const status of ["canceled", "cancelled", "interrupted"] as const) {
    const result = await runWake(status);
    assert.equal(result.sends, 0, `${status} must not wake the brain`);
    assert.equal(result.pending, 1, `${status} must land in the inbox`);
    assert.ok(
      result.skipped.some((reason) => /user_moved_on/.test(reason)),
      `${status} must keep the deferral`,
    );
    assert.equal(result.meta.wake_deferred_reason, "user_moved_on");
  }
});
})();
