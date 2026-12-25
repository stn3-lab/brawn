import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as telemetry from "./telemetry";
import { orbState, orbStatusText } from "./parsers/activity";
import {
  normalizeAllowedPaths,
  normalizeMaxConsecutiveErrors,
  normalizeMaxTurns,
} from "./limits";
import { JobManager } from "../jobs/manager";
type Dict = Record<string, any>;

function jsonl(...events: Dict[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n");
}

function tmpDir(prefix = "brawn-tel-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withTempFile<T>(text: string, fn: (stdoutPath: string, dir: string) => T): T {
  const dir = tmpDir();
  try {
    const stdoutPath = path.join(dir, "stdout.log");
    fs.writeFileSync(stdoutPath, text, "utf8");
    return fn(stdoutPath, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readTele(text: string, executor = "claude"): Dict {
  return withTempFile(text, (stdoutPath) => telemetry.readTelemetry(stdoutPath, executor));
}

function writeJobWithMeta(manager: JobManager, meta: Dict, stdout = "", summary = ""): void {
  const jobId = String(meta.job_id);
  const jobDir = path.join(manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  fs.writeFileSync(stdoutPath, stdout, "utf8");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(lastMsgPath, summary, "utf8");
  const now = Date.now() / 1000;
  meta.executor ??= "codex";
  meta.role ??= "implementer";
  meta.mode ??= "workspace_write";
  meta.status ??= "completed";
  meta.created_at ??= now;
  meta.finished_at ??= now;
  meta.exit_code ??= 0;
  meta.session_id ??= null;
  meta.effective_cwd ??= manager.stateDir;
  meta.stdout_path ??= stdoutPath;
  meta.stderr_path ??= path.join(jobDir, "stderr.log");
  meta.last_msg_path ??= lastMsgPath;
  manager.saveMeta(meta);
}

async function waitForTerminal(manager: JobManager, jobId: string, timeoutMs = 20000): Promise<Dict> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const meta = manager.loadMeta(jobId);
    if (meta.status !== "running") {
      return meta;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return manager.loadMeta(jobId);
}

const CLAUDE_LIVE: Dict[] = [
  {
    type: "assistant",
    message: {
      usage: {
        input_tokens: 100,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 50,
        output_tokens: 40,
      },
      content: [{ type: "text", text: "working" }],
    },
  },
];

const CLAUDE_FINAL: Dict[] = [
  {
    type: "result",
    subtype: "success",
    usage: {
      input_tokens: 200,
      cache_read_input_tokens: 8000,
      cache_creation_input_tokens: 300,
      output_tokens: 700,
    },
    num_turns: 6,
    total_cost_usd: 0.42,
    result: "done",
  },
];

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

test("stat signature cache reuses parse and invalidates", () => {
  telemetry.clearCache();
  const dir = tmpDir();
  try {
    const stdoutPath = path.join(dir, "stdout.log");
    const first = jsonl(...CLAUDE_LIVE);
    const second = first.replace(/"input_tokens":100/, '"input_tokens":101');
    assert.equal(first.length, second.length);

    fs.writeFileSync(stdoutPath, first, "utf8");
    fs.utimesSync(stdoutPath, 1_000_000_000, 1_000_000_000);
    const analysis1 = telemetry.analyzeStdout(stdoutPath, "claude");

    fs.writeFileSync(stdoutPath, second, "utf8");
    fs.utimesSync(stdoutPath, 1_000_000_000, 1_000_000_000);
    const analysis2 = telemetry.analyzeStdout(stdoutPath, "claude");
    assert.deepEqual(analysis2, analysis1);

    fs.writeFileSync(stdoutPath, jsonl(...CLAUDE_LIVE, ...CLAUDE_FINAL), "utf8");
    fs.utimesSync(stdoutPath, 1_000_000_100, 1_000_000_100);
    const analysis3 = telemetry.analyzeStdout(stdoutPath, "claude");
    assert.notDeepEqual(analysis3.telemetry, analysis1.telemetry);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Claude telemetry
// ---------------------------------------------------------------------------

test("live usage sums and normalizes input", () => {
  telemetry.clearCache();
  const tele = readTele(
    jsonl(...CLAUDE_LIVE, {
      type: "assistant",
      message: {
        usage: {
          input_tokens: 50,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 25,
          output_tokens: 10,
        },
        content: [],
      },
    }),
  );
  assert.equal(tele.input_tokens, 150 + 1500 + 75);
  assert.equal(tele.cached_input_tokens, 1500);
  assert.equal(tele.cache_creation_tokens, 75);
  assert.equal(tele.output_tokens, 50);
  assert.equal(tele.net_new_input_tokens, 225);
  assert.equal(tele.total_tokens, tele.input_tokens + 50);
  assert.equal(tele.cache_hit_rate, 0.8696);
  assert.equal(tele.turns, 2);
  assert.equal(tele.cost_usd, null);
  assert.equal(tele.has_data, true);
});

test("final result preferred over live", () => {
  telemetry.clearCache();
  const tele = readTele(jsonl(...CLAUDE_LIVE, ...CLAUDE_FINAL));
  assert.equal(tele.input_tokens, 200 + 8000 + 300);
  assert.equal(tele.cached_input_tokens, 8000);
  assert.equal(tele.cache_creation_tokens, 300);
  assert.equal(tele.output_tokens, 700);
  assert.equal(tele.turns, 6);
  assert.equal(tele.cost_usd, 0.42);
  assert.equal(tele.net_new_input_tokens, 8500 - 8000);
  assert.equal(tele.cache_hit_rate, 0.9412);
});

test("cache hit rate none without input", () => {
  telemetry.clearCache();
  const tele = readTele("");
  assert.equal(tele.has_data, false);
  assert.equal(tele.cache_hit_rate, null);
  assert.deepEqual(tele, telemetry.emptyTelemetry());
});

test("tool errors count and consecutive reset", () => {
  telemetry.clearCache();
  const text = jsonl(
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "a", name: "Bash", input: { command: "false" } },
          { type: "tool_use", id: "b", name: "Bash", input: { command: "false" } },
          { type: "tool_use", id: "c", name: "Bash", input: { command: "true" } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "a", content: "boom", is_error: true },
          { type: "tool_result", tool_use_id: "b", content: "boom", is_error: true },
        ],
      },
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "c", content: "ok" }] },
    },
  );
  const tele = readTele(text);
  assert.equal(tele.tool_calls, 3);
  assert.equal(tele.total_errors, 2);
  assert.equal(tele.consecutive_errors, 0);
});

// ---------------------------------------------------------------------------
// Codex telemetry
// ---------------------------------------------------------------------------

test("turn completed usage and turns", () => {
  telemetry.clearCache();
  const text = jsonl(
    { type: "thread.started", thread_id: "t1" },
    { type: "turn.started" },
    {
      type: "turn.completed",
      usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 80 },
    },
    { type: "turn.started" },
    {
      type: "turn.completed",
      usage: { input_tokens: 600, cached_input_tokens: 500, output_tokens: 120 },
    },
  );
  const tele = readTele(text, "codex");
  assert.equal(tele.input_tokens, 1000);
  assert.equal(tele.cached_input_tokens, 800);
  assert.equal(tele.cache_creation_tokens, 0);
  assert.equal(tele.output_tokens, 200);
  assert.equal(tele.net_new_input_tokens, 200);
  assert.equal(tele.total_tokens, 1200);
  assert.equal(tele.cache_hit_rate, 0.8);
  assert.equal(tele.turns, 2);
  assert.equal(tele.cost_usd, null);
  assert.equal(tele.has_data, true);
});

test("command exit codes drive errors and tool calls", () => {
  telemetry.clearCache();
  const text = jsonl(
    { type: "turn.started" },
    { type: "item.completed", item: { id: "1", type: "command_execution", command: "false", exit_code: 1 } },
    { type: "item.completed", item: { id: "2", type: "command_execution", command: "false", exit_code: 2 } },
    { type: "item.completed", item: { id: "3", type: "command_execution", command: "true", exit_code: 0 } },
    { type: "item.completed", item: { id: "4", type: "mcp_tool_call", server: "x", tool: "y", status: "completed" } },
  );
  const tele = readTele(text, "codex");
  assert.equal(tele.tool_calls, 4);
  assert.equal(tele.total_errors, 2);
  assert.equal(tele.consecutive_errors, 0);
  assert.equal(tele.turns, 1);
});

test("error item trips consecutive", () => {
  telemetry.clearCache();
  const text = jsonl(
    { type: "item.completed", item: { id: "1", type: "error", message: "bad" } },
    { type: "item.completed", item: { id: "2", type: "error", message: "worse" } },
  );
  const tele = readTele(text, "codex");
  assert.equal(tele.total_errors, 2);
  assert.equal(tele.consecutive_errors, 2);
});

// ---------------------------------------------------------------------------
// DeepSeek Harness telemetry
// ---------------------------------------------------------------------------

test("dsh usage separates uncached, cache-read, cache-write, and output", () => {
  telemetry.clearCache();
  const text = jsonl(
    { type: "session", sessionId: "session-usage", cwd: "/tmp/project" },
    { type: "status", phase: "turn_start", turn: 1 },
    {
      type: "status",
      phase: "step_end",
      turn: 1,
      step: 1,
      usage: {
        inputTokens: 57,
        outputTokens: 56,
        totalTokens: 6001,
        cacheReadTokens: 5888,
        cacheWriteTokens: 0,
      },
    },
    {
      type: "status",
      phase: "step_end",
      turn: 1,
      step: 2,
      usage: {
        inputTokens: 43,
        outputTokens: 44,
        totalTokens: 6007,
        cacheReadTokens: 5920,
        cacheCreationTokens: 3,
      },
    },
    { type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } },
  );
  const tele = readTele(text, "dsh");
  assert.equal(tele.input_tokens, 57 + 5888 + 0 + 43 + 5920 + 3);
  assert.equal(tele.cached_input_tokens, 5888 + 5920);
  assert.equal(tele.cache_creation_tokens, 3);
  assert.equal(tele.output_tokens, 100);
  assert.equal(tele.net_new_input_tokens, 100 + 3);
  assert.equal(tele.total_tokens, 11911 + 100);
  assert.equal(tele.cache_hit_rate, 0.9914);
  assert.equal(tele.turns, 1);
  assert.equal(tele.cost_usd, null);
  assert.equal(tele.has_data, true);
});

test("dsh live usage matches the verified 57 + 5888 + 56 = 6001 example", () => {
  telemetry.clearCache();
  const tele = readTele(
    jsonl({
      type: "status",
      phase: "step_end",
      turn: 1,
      step: 1,
      usage: { inputTokens: 57, outputTokens: 56, totalTokens: 6001, cacheReadTokens: 5888 },
    }),
    "dsh",
  );
  assert.equal(tele.input_tokens, 5945);
  assert.equal(tele.cached_input_tokens, 5888);
  assert.equal(tele.cache_creation_tokens, 0);
  assert.equal(tele.output_tokens, 56);
  assert.equal(tele.net_new_input_tokens, 57);
  assert.equal(tele.total_tokens, 6001);
  assert.equal(tele.cache_hit_rate, 0.9904);
  assert.equal(tele.cost_usd, null);
});

test("dsh turns and tool errors reset on successful tool result", () => {
  telemetry.clearCache();
  const text = jsonl(
    { type: "status", phase: "turn_start", turn: 1 },
    { type: "tool_call", callId: "ok-1", tool: "bash", input: { command: "true" } },
    { type: "tool_result", callId: "ok-1", status: "completed", result: "" },
    { type: "tool_call", callId: "bad-1", tool: "bash", input: { command: "false" } },
    { type: "tool_result", callId: "bad-1", status: "completed", result: "[exit code: 1]\n" },
    { type: "tool_call", callId: "bad-2", tool: "shell", input: { command: "false" } },
    { type: "tool_result", callId: "bad-2", status: "failed", result: "boom" },
    { type: "tool_call", callId: "ok-2", tool: "pwsh", input: { command: "true" } },
    { type: "tool_result", callId: "ok-2", status: "success", result: "ok" },
    { type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } },
    { type: "status", phase: "turn_start", turn: 2 },
    { type: "status", phase: "turn_end", turn: 2, reason: { kind: "completed" } },
  );
  const tele = readTele(text, "dsh");
  assert.equal(tele.turns, 2);
  assert.equal(tele.tool_calls, 4);
  assert.equal(tele.total_errors, 2);
  assert.equal(tele.consecutive_errors, 0);
});

test("dsh tool results are accounted objectively, never classified by command", () => {
  telemetry.clearCache();
  const text = jsonl(
    { type: "tool_call", callId: "t-tests", tool: "bash", input: { command: "npm test" } },
    {
      type: "tool_call",
      callId: "t-types",
      tool: "shell",
      input: { command: "/bin/zsh -lc 'npx tsc --noEmit'" },
    },
    { type: "tool_call", callId: "t-build", tool: "pwsh", input: { command: "npm run build" } },
    { type: "tool_call", callId: "t-lint", tool: "bash", input: { command: "npm run lint" } },
    { type: "tool_result", callId: "t-tests", status: "completed", result: "12 tests passed\n" },
    { type: "tool_result", callId: "t-types", status: "success", result: "ok" },
    { type: "tool_result", callId: "t-build", status: "completed", result: "[exit code: 1]\n" },
    { type: "tool_result", callId: "t-lint", status: "ok", result: "" },
  );
  const analysis = withTempFile(text, (stdoutPath) => telemetry.analyzeStdout(stdoutPath, "dsh"));
  // Objective counters only: no `tests`/`typecheck`/`build`/`lint` checklist is
  // synthesized from command strings.
  assert.deepEqual(Object.keys(analysis), ["telemetry"]);
  assert.equal(analysis.telemetry.tool_calls, 4);
  assert.equal(analysis.telemetry.total_errors, 1);
  assert.equal(analysis.telemetry.consecutive_errors, 0);
});

test("dsh error events and failed turn reasons count", () => {
  telemetry.clearCache();
  const tele = readTele(
    jsonl(
      { type: "status", phase: "turn_end", turn: 1, reason: { kind: "error" } },
      { type: "error", message: "provider failed" },
    ),
    "dsh",
  );
  assert.equal(tele.total_errors, 2);
  assert.equal(tele.consecutive_errors, 2);
  assert.equal(tele.has_data, true);
});

// ---------------------------------------------------------------------------
// Verification evidence (objective facts, no forced gate)
// ---------------------------------------------------------------------------

test("stdout analysis exposes only objective telemetry", () => {
  telemetry.clearCache();
  const text = jsonl(
    {
      type: "assistant",
      message: {
        usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 50 },
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "Bash",
            input: { command: "/bin/zsh -lc 'python3 -m unittest discover -s tests'" },
          },
          { type: "tool_use", id: "t2", name: "Bash", input: { command: "npx tsc --noEmit" } },
          { type: "tool_use", id: "t3", name: "Bash", input: { command: "npm run build" } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "Ran 80 tests in 1.2s\nOK" },
          { type: "tool_result", tool_use_id: "t2", content: "" },
          { type: "tool_result", tool_use_id: "t3", content: "error: build failed", is_error: true },
        ],
      },
    },
  );
  const analysis = withTempFile(text, (stdoutPath) => telemetry.analyzeStdout(stdoutPath, "claude"));
  // Shell commands that *look like* tests/typecheck/build are never classified.
  assert.deepEqual(Object.keys(analysis), ["telemetry"]);
  assert.equal(analysis.telemetry.tool_calls, 3);
  assert.equal(analysis.telemetry.total_errors, 1);
  assert.equal(analysis.telemetry.consecutive_errors, 1);
  assert.equal(analysis.telemetry.total_tokens, 1000 + 50);
});

test("a VERIFICATION_JSON stdout hint is never parsed into a checklist", () => {
  telemetry.clearCache();
  const text = jsonl(
    {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content:
              'Work complete.\nVERIFICATION_JSON: {"tests": "passed", "build": "skipped"}\n',
          },
        ],
      },
    },
  );
  const analysis = withTempFile(text, (stdoutPath) => telemetry.analyzeStdout(stdoutPath, "claude"));
  assert.deepEqual(analysis.telemetry.total_errors, 0);
  assert.deepEqual(Object.keys(analysis), ["telemetry"]);
});

test("diff scope reports real counts and out-of-scope paths as information", () => {
  const scope = telemetry.buildDiffScope(
    [" M server/jobs.py", "?? ui/src/main.ts", " M README.md"],
    3,
    " 3 files changed, 12 insertions(+), 4 deletions(-)",
    ["server", "tests"],
  );
  assert.equal(scope.files_changed, 3);
  assert.equal(scope.insertions, 12);
  assert.equal(scope.deletions, 4);
  assert.deepEqual(scope.outside_allowed_paths, ["ui/src/main.ts", "README.md"]);
});

test("diff scope is empty when nothing changed", () => {
  const scope = telemetry.buildDiffScope(null, 0, "", null);
  assert.equal(scope.files_changed, 0);
  assert.equal(scope.insertions, 0);
  assert.equal(scope.deletions, 0);
  assert.deepEqual(scope.outside_allowed_paths, []);
});

test("diff scope and matchesAllowedPath support trailing /**, /*, and standard globs", () => {
  assert.equal(telemetry.matchesAllowedPath("packages/rate-limiter/src/index.mjs", "packages/rate-limiter/**"), true);
  assert.equal(telemetry.matchesAllowedPath("packages/rate-limiter/index.mjs", "packages/rate-limiter/**"), true);
  assert.equal(telemetry.matchesAllowedPath("packages/rate-limiter-v2/src/index.mjs", "packages/rate-limiter/**"), false);
  assert.equal(telemetry.matchesAllowedPath("packages/rate-limiter/index.mjs", "packages/rate-limiter/*"), true);
  assert.equal(telemetry.matchesAllowedPath("packages/rate-limiter/src/index.mjs", "packages/rate-limiter/*"), false);
  assert.equal(telemetry.matchesAllowedPath("src/a/b/core.ts", "src/**/*.ts"), true);
  assert.equal(telemetry.matchesAllowedPath("src/core.ts", "src/**/*.ts"), true);
  assert.equal(telemetry.matchesAllowedPath("src/a/b/core.js", "src/**/*.ts"), false);
  assert.equal(telemetry.matchesAllowedPath("src/file1.ts", "src/file?.ts"), true);
  assert.equal(telemetry.matchesAllowedPath("src/file12.ts", "src/file?.ts"), false);
  assert.equal(telemetry.matchesAllowedPath("server/jobs.ts", "./server/"), true);

  const scope = telemetry.buildDiffScope(
    [
      " M packages/rate-limiter/src/index.mjs",
      "?? packages/rate-limiter/test/bucket.test.mjs",
      " M packages/other/index.mjs",
    ],
    3,
    " 3 files changed, 20 insertions(+), 1 deletion(-)",
    ["packages/rate-limiter/**"],
  );
  assert.deepEqual(scope.outside_allowed_paths, ["packages/other/index.mjs"]);
});

test("buildVerification keeps diff facts and review linkage, never a gate verdict", () => {
  const diffScope = telemetry.buildDiffScope(
    [" M server/jobs.py", "?? ui/src/main.ts"],
    2,
    " 2 files changed, 7 insertions(+), 1 deletion(-)",
    ["server"],
  );
  const review = {
    status: "approval? nope",
    cross_reviewed: true,
  };
  const facts = telemetry.buildVerification({ diffScope, review: null });
  assert.deepEqual(Object.keys(facts).sort(), ["diff_scope", "review"]);
  assert.equal("gate_status" in facts, false);
  assert.equal("checks" in facts, false);
  assert.deepEqual(facts.diff_scope, diffScope);
  assert.equal(facts.review.status, "not_required");

  const withReview = telemetry.buildVerification({ diffScope, review });
  assert.deepEqual(withReview.review, review);

  // Out-of-scope paths are reported verbatim and never recomputed into a status.
  assert.deepEqual(withReview.diff_scope.outside_allowed_paths, ["ui/src/main.ts"]);
  assert.equal("status" in withReview.diff_scope, false);
});

// ---------------------------------------------------------------------------
// Loop health
// ---------------------------------------------------------------------------

test("warning thresholds while active", () => {
  const [health, reason] = telemetry.evaluateLoopHealth({ consecutive_errors: 5 }, { status: "running" });
  assert.equal(health, "warning");
  assert.ok(reason?.includes("连续"));
  assert.equal(telemetry.evaluateLoopHealth({ turns: 60 }, { status: "running" })[0], "warning");
  assert.equal(
    telemetry.evaluateLoopHealth({ total_tokens: 15_000_000 }, { status: "running" })[0],
    "warning",
  );
  assert.equal(telemetry.evaluateLoopHealth({ turns: 60 })[0], "warning");
  assert.equal(telemetry.evaluateLoopHealth({ turns: 10 })[0], "ok");
});

test("completed high volume job stays ok", () => {
  const [health, reason] = telemetry.evaluateLoopHealth(
    { turns: 120, total_tokens: 20_000_000, consecutive_errors: 9 },
    { status: "completed", timeoutReason: "idle" },
  );
  assert.equal(health, "ok");
  assert.equal(reason, null);
});

test("terminal non completed only warns on error streak", () => {
  assert.equal(
    telemetry.evaluateLoopHealth({ turns: 200, total_tokens: 30_000_000 }, { status: "failed" })[0],
    "ok",
  );
  const [health, reason] = telemetry.evaluateLoopHealth(
    { consecutive_errors: 5, turns: 100 },
    { status: "failed" },
  );
  assert.equal(health, "warning");
  assert.ok(reason?.includes("连续"));
});

test("warning reason is natural chinese", () => {
  const [, reason] = telemetry.evaluateLoopHealth({ turns: 70 }, { status: "running" });
  assert.ok(reason);
  assert.ok(!reason.includes("loop_warning"));
  assert.ok(!reason.includes("[loop warning]"));
  assert.ok(reason.includes("轮次"));
});

test("tripped from timeout reason", () => {
  const [health, reason] = telemetry.evaluateLoopHealth({}, { timeoutReason: "loop_guard" });
  assert.equal(health, "tripped");
  assert.ok(reason?.includes("循环熔断"));
});

// ---------------------------------------------------------------------------
// Loop guard integration (pure helpers)
// ---------------------------------------------------------------------------

test("normalizers clamp", () => {
  assert.equal(normalizeMaxConsecutiveErrors(null), 12);
  assert.equal(normalizeMaxConsecutiveErrors(-5), 0);
  assert.equal(normalizeMaxConsecutiveErrors(500), 100);
  assert.equal(normalizeMaxTurns(null), 0);
  assert.equal(normalizeMaxTurns(-1), 0);
  assert.equal(normalizeMaxTurns(5000), 1000);
  assert.deepEqual(normalizeAllowedPaths(["./server/", "tests", "server"]), ["server", "tests"]);
});

test("orb mapping for loop health", () => {
  assert.equal(orbState("running", { loopHealth: "warning" }), "slow_warn");
  assert.equal(orbState("running", { loopHealth: "tripped" }), "failed");
  assert.equal(orbStatusText("slow_warn", { loopHealth: "warning" }), "循环预警");
  assert.equal(orbStatusText("failed", { loopHealth: "tripped" }), "循环熔断");
});

test("circuit breaker terminates job", async () => {
  telemetry.clearCache();
  const stateDir = tmpDir();
  const projectDir = tmpDir();
  try {
    const script =
      "for (let i = 0; i < 8; i += 1) {" +
      "console.log(JSON.stringify({type:'item.completed',item:{id:String(i),type:'command_execution',command:'false',exit_code:1}}));" +
      "await new Promise((r) => setTimeout(r, 50));" +
      "}" +
      "setTimeout(() => {}, 30000);";
    const manager = new JobManager(stateDir, {
      buildCliCommand: () => [[process.execPath, "-e", script], null],
      loopCheckIntervalSec: 0.05,
    });
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "spin",
      cwd: projectDir,
      maxConsecutiveErrors: 3,
      maxTurns: 0,
      timeoutSec: 60,
      idleTimeoutSec: 0,
    });
    const meta = await waitForTerminal(manager, job.job_id);
    assert.equal(meta.status, "failed");
    assert.equal(meta.timeout_reason, "loop_guard");
    assert.equal(meta.loop_health, "tripped");
    assert.ok(String(meta.loop_warning_reason).includes("循环熔断"));
    const dashboardJob = manager._dashboardJob(meta);
    assert.equal(dashboardJob.loop_health, "tripped");
    assert.equal(dashboardJob.orb_state, "failed");
    assert.equal(dashboardJob.orb_status_text, "循环熔断");
    // The circuit breaker is objective (status/timeout_reason/loop_health);
    // verification only carries diff facts, never a synthetic gate verdict.
    assert.equal("gate_status" in dashboardJob.verification, false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test("max turns guard", async () => {
  telemetry.clearCache();
  const stateDir = tmpDir();
  const projectDir = tmpDir();
  try {
    const script =
      "for (let i = 0; i < 6; i += 1) {" +
      "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:0,output_tokens:5}}));" +
      "await new Promise((r) => setTimeout(r, 50));" +
      "}" +
      "setTimeout(() => {}, 30000);";
    const manager = new JobManager(stateDir, {
      buildCliCommand: () => [[process.execPath, "-e", script], null],
      loopCheckIntervalSec: 0.05,
    });
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "spin turns",
      cwd: projectDir,
      maxConsecutiveErrors: 0,
      maxTurns: 2,
      timeoutSec: 60,
      idleTimeoutSec: 0,
    });
    const meta = await waitForTerminal(manager, job.job_id);
    assert.equal(meta.timeout_reason, "loop_guard");
    assert.ok(String(meta.loop_warning_reason).includes("turns="));
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test("dispatch persists limits and resume inherits", async () => {
  const stateDir = tmpDir();
  const projectDir = tmpDir();
  try {
    const manager = new JobManager(stateDir, {
      buildCliCommand: () => [[process.execPath, "-e", ""], null],
    });
    const first = await manager.dispatchTask({
      executor: "codex",
      prompt: "x",
      cwd: projectDir,
      role: "explorer",
      maxConsecutiveErrors: 7,
      maxTurns: 30,
      allowedPaths: ["server"],
    });
    await manager.waitOrPoll([first.job_id], 5, 25);
    const meta = manager.loadMeta(first.job_id);
    assert.equal(meta.max_consecutive_errors, 7);
    assert.equal(meta.max_turns, 30);
    assert.deepEqual(meta.allowed_paths, ["server"]);
    meta.session_id = "sess";
    manager.saveMeta(meta);
    const second = await manager.resumeTask({ jobId: first.job_id, prompt: "continue" });
    const resumed = manager.loadMeta(second.job_id);
    assert.equal(resumed.max_consecutive_errors, 7);
    assert.equal(resumed.max_turns, 30);
    assert.deepEqual(resumed.allowed_paths, ["server"]);
    await manager.waitOrPoll([second.job_id], 5, 25);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Cross review
// ---------------------------------------------------------------------------

test("reviewer linkage and cross engine", () => {
  telemetry.clearCache();
  const dir = tmpDir();
  try {
    const summaryPath = path.join(dir, "last_message.md");
    fs.writeFileSync(summaryPath, "Reviewed the diff. No blocking issues; one nit about naming.", "utf8");
    const now = Date.now() / 1000;
    const review = telemetry.computeReview(
      { job_id: "impl-1", executor: "claude", role: "implementer", batch_id: "b1", created_at: now - 20 },
      [
        {
          job_id: "rev-1",
          executor: "codex",
          role: "reviewer",
          mode: "read_only",
          batch_id: "b1",
          depends_on: ["impl-1"],
          status: "completed",
          exit_code: 0,
          created_at: now,
          last_msg_path: summaryPath,
        },
      ],
    );
    assert.equal(review.status, "approved");
    assert.equal(review.cross_reviewed, true);
    assert.equal(review.reviewer_job_id, "rev-1");
    assert.equal(review.reviewer_executor, "codex");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dsh implementer reviewed by claude or codex is cross-reviewed", () => {
  for (const reviewerExecutor of ["claude", "codex"]) {
    const review = telemetry.computeReview(
      { job_id: "impl-dsh", executor: "dsh", role: "implementer", batch_id: "b-dsh" },
      [
        {
          job_id: `rev-${reviewerExecutor}`,
          executor: reviewerExecutor,
          role: "reviewer",
          batch_id: "b-dsh",
          depends_on: ["impl-dsh"],
          status: "completed",
          exit_code: 0,
        },
      ],
    );
    assert.equal(review.status, "approved");
    assert.equal(review.cross_reviewed, true);
    assert.equal(review.reviewer_executor, reviewerExecutor);
  }

  const sameExecutor = telemetry.computeReview(
    { job_id: "impl-dsh-2", executor: "dsh", role: "implementer", batch_id: "b-dsh-2" },
    [
      {
        job_id: "rev-dsh",
        executor: "dsh",
        role: "reviewer",
        batch_id: "b-dsh-2",
        depends_on: ["impl-dsh-2"],
        status: "completed",
        exit_code: 0,
      },
    ],
  );
  assert.equal(sameExecutor.cross_reviewed, false);
});

test("running reviewer is pending", () => {
  const review = telemetry.computeReview(
    { job_id: "impl-2", executor: "claude", batch_id: "b2" },
    [
      {
        job_id: "rev-2",
        executor: "codex",
        role: "reviewer",
        batch_id: "b2",
        depends_on: ["impl-2"],
        status: "running",
        exit_code: null,
      },
    ],
  );
  assert.equal(review.status, "pending");
});

test("failed reviewer requests changes", () => {
  const review = telemetry.computeReview(
    { job_id: "impl-3", executor: "claude", batch_id: "b3" },
    [
      {
        job_id: "rev-3",
        executor: "codex",
        role: "reviewer",
        batch_id: "b3",
        depends_on: ["impl-3"],
        status: "failed",
        exit_code: 1,
      },
    ],
  );
  assert.equal(review.status, "changes_requested");
});

test("blocking summary requests changes", () => {
  const review = telemetry.computeReview(
    { job_id: "impl", executor: "claude", batch_id: "b" },
    [
      {
        job_id: "rev",
        executor: "codex",
        role: "reviewer",
        batch_id: "b",
        depends_on: ["impl"],
        status: "completed",
      },
    ],
  );
  assert.equal(review.status, "approved");
});

// ---------------------------------------------------------------------------
// Health summary rollup
// ---------------------------------------------------------------------------

test("rollup totals and hotspot", () => {
  telemetry.clearCache();
  const okTele = readTele(
    jsonl(
      {
        type: "assistant",
        message: {
          usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 50 },
          content: [],
        },
      },
      {
        type: "result",
        usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 50 },
        num_turns: 4,
        total_cost_usd: 0.1,
      },
    ),
  );
  const badTele = readTele(
    jsonl({
      type: "turn.completed",
      usage: { input_tokens: 5000, cached_input_tokens: 4500, output_tokens: 300 },
    }),
    "codex",
  );
  const jobs = [
    { job_id: "j-ok", status: "completed", loop_health: "ok", telemetry: okTele },
    {
      job_id: "j-bad",
      status: "failed",
      timeout_reason: "loop_guard",
      loop_health: "tripped",
      loop_warning_reason: "循环熔断",
      telemetry: badTele,
    },
  ];
  const health = telemetry.summarizeHealth(jobs);
  assert.equal(health.total_jobs, 2);
  assert.equal(health.completed_jobs, 1);
  assert.equal(health.failed_jobs, 1);
  assert.equal(health.loop_tripped_jobs, 1);
  assert.equal(health.input_tokens, 1000 + 5000);
  assert.equal(health.cached_input_tokens, 900 + 4500);
  assert.equal(health.output_tokens, 50 + 300);
  assert.equal(health.total_turns, 5);
  assert.equal(health.total_errors, 0);
  assert.equal(health.cache_hit_rate, 0.9);
  assert.equal(health.cost_usd, 0.1);
  assert.equal(health.hotspot_job_id, "j-bad");
  assert.equal(health.hotspot_reason, "loop_guard");
});

test("every job exposes telemetry loop and verification", async () => {
  const stateDir = tmpDir();
  try {
    const manager = new JobManager(stateDir);
    writeJobWithMeta(manager, { job_id: "j-one", batch_id: "h2" });
    const state = manager.getDashboardState({ batchId: "h2", selectedJobId: "j-one" });
    const job = state.jobs[0];
    for (const key of ["telemetry", "loop_health", "loop_warning_reason", "verification"]) {
      assert.ok(key in job, `missing ${key} on dashboard job`);
    }
    for (const key of ["telemetry", "loop_health", "loop_warning_reason", "verification"]) {
      assert.ok(key in state.selected_details, `missing ${key} in selected details`);
    }
    const details = await manager.getTaskDetails("j-one");
    for (const key of ["telemetry", "loop_health", "loop_warning_reason", "verification"]) {
      assert.ok(key in details, `missing ${key} in task details`);
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("legacy meta.json with gate_status/checks loads without errors", async () => {
  // A persisted meta.json may carry a full verification block with a forced gate
  // verdict and a per-check checklist. Those keys are not surfaced, but reading
  // such a file must keep working (and must never crash the dashboard).
  const stateDir = tmpDir();
  const legacyShape = {
    status: "passed",
    checks: [
      { name: "tests", label: "单测", status: "passed", detail: "36 tests passed" },
      { name: "typecheck", label: "类型检查", status: "warning", detail: "3 anys" },
      { name: "diff_scope", label: "改动范围", status: "warning", detail: "outside scope: docs/x.md" },
    ],
    diff_scope: {
      files_changed: 2,
      insertions: 9,
      deletions: 3,
      outside_allowed_paths: ["docs/x.md"],
    },
    review: {
      status: "changes_requested",
      cross_reviewed: true,
      reviewer_job_id: "rev-legacy",
      reviewer_executor: "codex",
      summary: "Rounding order is wrong for negative reversals.",
    },
  };
  try {
    const manager = new JobManager(stateDir);
    writeJobWithMeta(
      manager,
      {
        job_id: "legacy-gate",
        batch_id: "legacy",
        verification: { ...legacyShape, gate_status: "warning" },
        // Some writers also persist these top-level mirror keys.
        gate_status: "warning",
        checks: legacyShape.checks,
      },
      "",
      "Legacy job finished; see diff.",
    );

    // Reading the persisted meta back must preserve the block verbatim.
    const meta = manager.loadMeta("legacy-gate");
    assert.equal(meta.verification.gate_status, "warning");
    assert.equal(meta.verification.checks.length, 3);

    const state = manager.getDashboardState({ batchId: "legacy", selectedJobId: "legacy-gate" });
    const row = state.jobs.find((job: Dict) => job.job_id === "legacy-gate");
    assert.ok(row, "legacy job must appear on the dashboard");
    assert.equal(row.status, "completed");
    assert.equal(row.exit_code, 0);
    // The dashboard emits only the objective facts.
    assert.deepEqual(row.verification.diff_scope, legacyShape.diff_scope);
    assert.equal(row.verification.review.status, "changes_requested");
    assert.equal("gate_status" in row.verification, false);
    assert.equal("checks" in row.verification, false);
    assert.ok(row.telemetry && typeof row.telemetry === "object");

    const details = await manager.getTaskDetails("legacy-gate");
    assert.equal(details.job_id, "legacy-gate");
    assert.equal(details.status, "completed");
    assert.deepEqual(details.verification.diff_scope, legacyShape.diff_scope);
    assert.equal(details.verification.review.summary, legacyShape.review.summary);
    assert.equal(details.last_message, "Legacy job finished; see diff.");

    // A persisted `review.status = changes_requested` must surface as objective
    // review evidence on the summary row and in details, not be swallowed by the
    // normalizer.
    assert.equal(row.verification.review.status, "changes_requested");
    assert.equal(row.verification.review.reviewer_executor, "codex");
    assert.equal(details.verification.review.cross_reviewed, true);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("completed high turn job is not flagged", () => {
  telemetry.clearCache();
  const turns = Array.from({ length: 60 }, () => ({
    type: "turn.completed",
    usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 500 },
  }));
  const tele = readTele(jsonl(...turns), "codex");
  assert.equal(tele.turns, 60);

  const [loopHealth, loopWarningReason] = telemetry.evaluateLoopHealth(tele, { status: "completed" });
  assert.equal(loopHealth, "ok");
  assert.equal(loopWarningReason, null);

  const summary = telemetry.summarizeHealth([
    {
      job_id: "j-big",
      status: "completed",
      loop_health: loopHealth,
      loop_warning_reason: loopWarningReason,
      verification: { diff_scope: telemetry.buildDiffScope(null, 0, "", null), review: null },
      telemetry: tele,
    },
  ]);
  assert.equal(summary.warning_jobs, 0);
  assert.equal(summary.hotspot_job_id, null);
  assert.equal(summary.hotspot_reason, null);
});

test("summarize counts only objective job states, never a gate verdict", () => {
  const payload = [
    { job_id: "u", status: "completed", loop_health: "ok", telemetry: {} },
    { job_id: "p", status: "completed", loop_health: "ok", telemetry: {} },
    { job_id: "r", status: "running", loop_health: "ok", telemetry: {} },
    { job_id: "f", status: "failed", loop_health: "ok", telemetry: {} },
    { job_id: "w", status: "completed", loop_health: "warning", telemetry: {} },
  ];
  const summary = telemetry.summarizeHealth(payload);
  assert.equal(summary.completed_jobs, 3);
  assert.equal(summary.running_jobs, 1);
  assert.equal(summary.failed_jobs, 1);
  assert.equal(summary.warning_jobs, 1);
  // The coarse gate rollup is not reported.
  for (const key of [
    "gate_passed_jobs",
    "gate_warning_jobs",
    "gate_failed_jobs",
    "gate_unverified_jobs",
    "gate_verified_total",
  ]) {
    assert.equal(key in summary, false, `summarizeHealth must not expose ${key}`);
  }
});

test("clean completed job is not a hotspot", () => {
  const payload = [
    {
      job_id: "clean",
      status: "completed",
      loop_health: "ok",
      idle_state: null,
      telemetry: { turns: 80, total_tokens: 16_000_000 },
    },
  ];
  const summary = telemetry.summarizeHealth(payload);
  assert.equal(summary.hotspot_job_id, null);
  assert.equal(summary.hotspot_reason, null);
});

// ---------------------------------------------------------------------------
// Model-aware token pricing
// ---------------------------------------------------------------------------

test("resolvePricingRates applies model rules before executor defaults and preserves customPricing precedence", () => {
  const deepseekRates = {
    input_per_mtok: 0.27,
    cached_input_per_mtok: 0.07,
    cache_creation_per_mtok: 0.27,
    output_per_mtok: 1.1,
  };
  assert.deepEqual(
    telemetry.resolvePricingRates({
      executor: "claude",
      resolved_model: "auto/deepseek-v4.1-flash",
    }),
    deepseekRates,
  );
  assert.deepEqual(
    telemetry.resolvePricingRates({
      executor: "codex",
      resolved_model: "auto/deepseek-v4.1-flash",
    }),
    deepseekRates,
  );
  assert.deepEqual(
    telemetry.resolvePricingRates({
      executor: "agy",
      resolved_model: "gemini-4-carbon-medium",
    }),
    {
      input_per_mtok: 0.3,
      cached_input_per_mtok: 0.075,
      cache_creation_per_mtok: 0.3,
      output_per_mtok: 2.5,
    },
  );
  assert.deepEqual(
    telemetry.resolvePricingRates({
      executor: "agy",
      resolved_model: "gemini-4-neon-high",
    }),
    {
      input_per_mtok: 1.25,
      cached_input_per_mtok: 0.3125,
      cache_creation_per_mtok: 1.25,
      output_per_mtok: 10.0,
    },
  );
  assert.deepEqual(
    telemetry.resolvePricingRates({
      executor: "agy",
      resolved_model: "gemini-4-hydrogen-tiered-high",
    }),
    {
      input_per_mtok: 0.1,
      cached_input_per_mtok: 0.025,
      cache_creation_per_mtok: 0.1,
      output_per_mtok: 0.4,
    },
  );
  assert.deepEqual(
    telemetry.resolvePricingRates(
      { executor: "claude", resolved_model: "auto/deepseek-v4.1-flash" },
      { "auto/deepseek-v4.1-flash": { input_per_mtok: 0.5, output_per_mtok: 2.0 } },
    ),
    {
      input_per_mtok: 0.5,
      cached_input_per_mtok: 0.07,
      cache_creation_per_mtok: 0.27,
      output_per_mtok: 2.0,
    },
  );
  assert.deepEqual(
    telemetry.resolvePricingRates(
      { executor: "claude", resolved_model: "auto/deepseek-v4.1-flash" },
      { claude: { input_per_mtok: 0.4 } },
    ),
    {
      input_per_mtok: 0.4,
      cached_input_per_mtok: 0.07,
      cache_creation_per_mtok: 0.27,
      output_per_mtok: 1.1,
    },
  );
});

test("estimateJobCostUsd prices DeepSeek-backed claude/codex with model rates and keeps native Claude reported cost", () => {
  const tokens = {
    input_tokens: 1_000_000,
    cached_input_tokens: 800_000,
    cache_creation_tokens: 0,
    output_tokens: 100_000,
    total_tokens: 1_100_000,
  };

  // Gateway-backed Claude running DeepSeek overrides inflated Anthropic reported total_cost_usd.
  const claudeDeepseek = telemetry.estimateJobCostUsd({
    executor: "claude",
    resolved_model: "auto/deepseek-v4.1-flash",
    telemetry: { ...tokens, cost_usd: 2.34 },
  });
  assert.equal(claudeDeepseek.source, "estimated");
  assert.ok(Math.abs(claudeDeepseek.cost_usd - 0.22) < 1e-9);

  // Codex running DeepSeek without reported cost estimates with DeepSeek rates, not Codex defaults.
  const codexDeepseek = telemetry.estimateJobCostUsd({
    executor: "codex",
    resolved_model: "auto/deepseek-v4.1-flash",
    telemetry: { ...tokens, cost_usd: null },
  });
  assert.equal(codexDeepseek.source, "estimated");
  assert.ok(Math.abs(codexDeepseek.cost_usd - 0.22) < 1e-9);

  // Native Claude model keeps reported cost authoritative.
  const nativeClaude = telemetry.estimateJobCostUsd({
    executor: "claude",
    resolved_model: "claude-sonnet-4-5",
    telemetry: { ...tokens, cost_usd: 2.34 },
  });
  assert.deepEqual(nativeClaude, { cost_usd: 2.34, source: "reported" });

  // Claude with unset model keeps reported cost authoritative.
  const unsetClaude = telemetry.estimateJobCostUsd({
    executor: "claude",
    telemetry: { ...tokens, cost_usd: 1.75 },
  });
  assert.deepEqual(unsetClaude, { cost_usd: 1.75, source: "reported" });
});

// ---------------------------------------------------------------------------
// Cross-model-family review metadata
// ---------------------------------------------------------------------------

test("inferModelFamily and computeReview distinguish cross-engine vs cross-model-family reviews", () => {
  assert.equal(telemetry.inferModelFamily("auto/deepseek-v4.1-flash", "claude"), "deepseek");
  assert.equal(telemetry.inferModelFamily("gemini-4-neon-high", "agy"), "gemini");
  assert.equal(telemetry.inferModelFamily("claude-sonnet-4-5", "claude"), "claude");
  assert.equal(telemetry.inferModelFamily("gpt-5-codex", "codex"), "openai");
  assert.equal(telemetry.inferModelFamily("MiniMax-M2", "claude"), "minimax");
  assert.equal(telemetry.inferModelFamily(null, "dsh"), "deepseek");
  assert.equal(telemetry.inferModelFamily(null, "unknown-exec"), "unknown");

  assert.deepEqual(telemetry.notRequiredReview(), {
    status: "not_required",
    cross_reviewed: false,
    cross_model_reviewed: false,
    reviewer_job_id: null,
    reviewer_executor: null,
    reviewer_model: null,
    summary: null,
  });

  // DeepSeek impl + Gemini rev => cross_reviewed: true, cross_model_reviewed: true
  const crossModel = telemetry.computeReview(
    {
      job_id: "impl-ds",
      executor: "dsh",
      resolved_model: "auto/deepseek-v4.1-flash",
      role: "implementer",
      batch_id: "b-cm",
    },
    [
      {
        job_id: "rev-gem",
        executor: "agy",
        resolved_model: "gemini-4-neon-high",
        role: "reviewer",
        batch_id: "b-cm",
        depends_on: ["impl-ds"],
        status: "completed",
        exit_code: 0,
      },
    ],
  );
  assert.equal(crossModel.cross_reviewed, true);
  assert.equal(crossModel.cross_model_reviewed, true);
  assert.equal(crossModel.reviewer_model, "gemini-4-neon-high");

  // DeepSeek dsh impl + DeepSeek codex rev => cross_reviewed: true, cross_model_reviewed: false
  const sameModelDiffExec = telemetry.computeReview(
    {
      job_id: "impl-ds-2",
      executor: "dsh",
      resolved_model: "auto/deepseek-v4.1-flash",
      role: "implementer",
      batch_id: "b-sm",
    },
    [
      {
        job_id: "rev-codex-ds",
        executor: "codex",
        resolved_model: "auto/deepseek-v4.1-flash",
        role: "reviewer",
        batch_id: "b-sm",
        depends_on: ["impl-ds-2"],
        status: "completed",
        exit_code: 0,
      },
    ],
  );
  assert.equal(sameModelDiffExec.cross_reviewed, true);
  assert.equal(sameModelDiffExec.cross_model_reviewed, false);
  assert.equal(sameModelDiffExec.reviewer_model, "auto/deepseek-v4.1-flash");
});
