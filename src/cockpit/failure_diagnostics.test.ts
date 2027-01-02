import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildCockpitState } from "./bridge/state_builder";
import { ContextMonitor } from "./context/monitor";
import {
  invalidateExecutorAuthReadiness,
  markExecutorAuthExpired,
} from "../jobs/executors/auth_readiness";
import { JobManager } from "../jobs/manager";
import { classifyFailureCode } from "../jobs/text";
import { rmWithRetry } from "../shared/utils";

type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "brawn-v6-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      rmWithRetry(dir);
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
  fixture.manager.saveMeta(full);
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

test("failed/timed-out/cancelled nodes expose structured failure diagnostics", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "v6-failed",
      status: "failed",
      exit_code: 1,
      failure_reason:
        "AssertionError: expected 1 to equal 2\n    at Object.<anonymous> (/tmp/x.test.ts:10:3)\n    at run (node:internal:1:1)",
      created_at: NOW_SEC - 125,
      finished_at: NOW_SEC - 5,
    });
    seedJob(fixture, {
      job_id: "v6-idle-timeout",
      status: "timed_out",
      timeout_reason: "idle",
      created_at: NOW_SEC - 610,
      finished_at: NOW_SEC - 10,
    });
    seedJob(fixture, {
      job_id: "v6-loop-guard",
      status: "failed",
      timeout_reason: "loop_guard",
      loop_health: "tripped",
      loop_warning_reason: "循环熔断：连续工具错误 5 次",
      created_at: NOW_SEC - 90,
      finished_at: NOW_SEC - 20,
    });
    seedJob(fixture, {
      job_id: "v6-cancelled",
      status: "canceled",
      created_at: NOW_SEC - 45,
      finished_at: NOW_SEC - 15,
    });
    seedJob(fixture, {
      job_id: "v6-completed",
      status: "completed",
      created_at: NOW_SEC - 40,
      finished_at: NOW_SEC - 20,
    });

    const state = cockpit(fixture);
    const nodes = new Map(
      state.topology.nodes.map((node: Dict) => [node.id, node]),
    );
    const failed = nodes.get("v6-failed") as Dict;
    assert.equal(failed.failure_code, "failed");
    assert.equal(failed.failure_duration_sec, 120);
    assert.equal(failed.failure_touched_files, false);
    assert.match(failed.failure_detail, /AssertionError/);
    assert.ok(!failed.failure_detail.includes("\n"));
    assert.ok(failed.failure_detail.length <= 240);

    const idle = nodes.get("v6-idle-timeout") as Dict;
    assert.equal(idle.failure_code, "idle_timeout");
    assert.equal(typeof idle.failure_duration_sec, "number");
    assert.ok(idle.failure_duration_sec > 0);

    const loop = nodes.get("v6-loop-guard") as Dict;
    assert.equal(loop.failure_code, "loop_guard");
    assert.match(loop.failure_detail, /循环熔断/);

    const cancelled = nodes.get("v6-cancelled") as Dict;
    assert.equal(cancelled.failure_code, "cancelled");

    const completed = nodes.get("v6-completed") as Dict;
    assert.equal(completed.failure_code, null);
    assert.equal(completed.failure_duration_sec, null);
    assert.equal(completed.failure_detail, null);

    const dashboardJob = state.dashboard.jobs.find(
      (job: Dict) => job.job_id === "v6-idle-timeout",
    ) as Dict;
    assert.equal(dashboardJob.failure_code, "idle_timeout");
    assert.equal(typeof dashboardJob.failure_duration_sec, "number");
    assert.equal(dashboardJob.failure_touched_files, false);
  } finally {
    cleanup(fixture.base);
  }
});

test("failure classification separates auth_required from transient network_error and exposes auth_expired readiness in cockpit state", () => {
  assert.equal(
    classifyFailureCode(
      "failed",
      "",
      "ok",
      'Eligibility check failed: Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
    ),
    "network_error",
  );
  assert.equal(
    classifyFailureCode(
      "failed",
      "",
      "ok",
      "Post https://oauth2.googleapis.com/token: net/http: TLS handshake timeout",
    ),
    "network_error",
  );
  assert.equal(
    classifyFailureCode("failed", "", "ok", "read tcp 10.0.0.1:443: ECONNRESET"),
    "network_error",
  );
  assert.equal(
    classifyFailureCode("failed", "", "ok", "502 Bad Gateway"),
    "network_error",
  );
  assert.equal(
    classifyFailureCode("failed", "", "ok", "Antigravity CLI is not signed in. Run `agy login` first."),
    "auth_required",
  );
  assert.equal(
    classifyFailureCode("failed", "", "ok", "HTTP 401 Unauthorized: invalid_grant"),
    "auth_required",
  );
  assert.equal(
    classifyFailureCode("failed", "", "ok", "Please run claude auth login"),
    "auth_required",
  );
  assert.equal(
    classifyFailureCode("failed", "", "ok", "Not logged in. Run `codex login`."),
    "auth_required",
  );
  // Transient TLS message mentioning `agy login --status` must NOT become auth_required.
  assert.equal(
    classifyFailureCode(
      "failed",
      "",
      "ok",
      "Antigravity CLI auth pre-flight hit a transient network/TLS timeout (TLS handshake timeout). Retry shortly or run `agy login --status`.",
    ),
    "network_error",
  );

  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "v6-eof-net",
      executor: "agy",
      status: "failed",
      exit_code: 1,
      failure_reason:
        'Eligibility check failed: Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
    });
    seedJob(fixture, {
      job_id: "v6-auth-req",
      executor: "agy",
      status: "failed",
      exit_code: 1,
      failure_reason: "Antigravity CLI is not signed in. Run `agy login` first.",
    });

    markExecutorAuthExpired("agy");
    const state = cockpit(fixture, {
      capabilities: {
        dsh: true,
        claude: true,
        codex: true,
        agy: true,
        agentapi: false,
        executors: [
          { name: "dsh", available: true, path: "/bin/dsh", version: "0.2.2", is_default: true, readiness: "ready", readiness_reason: null },
          { name: "claude", available: true, path: "/bin/claude", version: "1.0", is_default: false, readiness: "ready", readiness_reason: null },
          { name: "codex", available: true, path: "/bin/codex", version: "1.0", is_default: false, readiness: "ready", readiness_reason: null },
          { name: "agy", available: true, path: "/bin/agy", version: "1.5", is_default: false, readiness: "ready", readiness_reason: null },
        ],
      },
    });
    const nodes = new Map(state.topology.nodes.map((node: Dict) => [node.id, node]));
    assert.equal((nodes.get("v6-eof-net") as Dict).failure_code, "network_error");
    assert.equal((nodes.get("v6-auth-req") as Dict).failure_code, "auth_required");

    const agyExec = state.executors.find((e: Dict) => e.name === "agy");
    assert.equal(agyExec?.readiness, "needs_setup");
    assert.equal(agyExec?.readiness_reason, "auth_expired");
    const agyCapExec = state.capabilities.executors.find((e: Dict) => e.name === "agy");
    assert.equal(agyCapExec?.readiness, "needs_setup");
    assert.equal(agyCapExec?.readiness_reason, "auth_expired");
  } finally {
    invalidateExecutorAuthReadiness();
    cleanup(fixture.base);
  }
});
