import { test } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { inferOutcomeFromLog } from "./outcome";
import { analyzeStdout, clearCache, readTelemetry } from "./telemetry";
import { fileStatSig } from "../shared/utils";
import { MODEL_SCAN_BYTES, extractAgyTranscriptModel, extractDshProfileModel, extractModel, modelProvider, normalizeModelName, vendor } from "./parsers/model";
import { clearSnapshotCache, parseStdout, parseText, seedSnapshotCache } from "./parsers/tracker";
import { extractExecutedCommands, unwrapCommand } from "./parsers/commands";
import { orbState, orbStatusText, summarizeActivity } from "./parsers/activity";
// Unit coverage for the CLI stream parser (`src/telemetry/stream_parser.ts`):
// Claude stream-json steps, Codex JSONL dedupe, model/vendor resolution, orb
// state, stdout memoization and bounded scans.



type Dict = Record<string, any>;

function jsonl(...events: Dict[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n");
}

function tmpDir(prefix = "brawn-util-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return (result.stdout ?? "").trim();
}

function initRepo(): string {
  const repo = tmpDir("brawn-git-");
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "tests@brawn.local"]);
  git(repo, ["config", "user.name", "Brawn Tests"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n", "utf8");
  fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
  fs.writeFileSync(path.join(repo, "sub", "inner.txt"), "inner\n", "utf8");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

test("iso timestamps and tool use target labels", () => {
  const raw = jsonl(
    {
      type: "system",
      subtype: "init",
      session_id: "timed-1",
      timestamp: "2026-11-25T05:07:10Z",
      model: "sonnet",
    },
    {
      type: "assistant",
      timestamp: "2026-11-25T05:07:11.500Z",
      message: {
        content: [
          { type: "tool_use", id: "bash-1", name: "Bash", input: { command: "/bin/zsh -lc 'pytest -q'" } },
          { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "server/jobs.py" } },
          { type: "tool_use", id: "grep-1", name: "Grep", input: { pattern: "dispatch_task" } },
        ],
      },
    },
  );
  const snapshot = parseText(raw);
  const systemStep = snapshot.steps[0];
  const toolSteps = snapshot.steps.filter((step) => step.kind === "tool_use");
  const [bashStep, readStep, grepStep] = toolSteps;

  assert.equal(systemStep.timestamp, 1795583230);
  assert.equal(bashStep.timestamp, 1795583231.5);
  assert.equal(bashStep.label, "Tool: Bash (pytest -q)");
  assert.ok(!bashStep.label.includes("/bin/zsh -lc"));
  assert.equal(readStep.label, "Tool: Read (server/jobs.py)");
  assert.equal(grepStep.label, "Tool: Grep (dispatch_task)");
});

test("claude stream json steps and tool status", () => {
  const raw = jsonl(
    { type: "system", subtype: "init", session_id: "claude-1", model: "sonnet" },
    {
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "Need to inspect files" },
          { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/tmp/a.py" } },
          { type: "tool_use", id: "tool-2", name: "Bash", input: { command: "false" } },
          { type: "text", text: "Checking now" },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tool-1", content: "file contents" },
          { type: "tool_result", tool_use_id: "tool-2", content: "command failed", is_error: true },
        ],
      },
    },
    { type: "result", subtype: "success", session_id: "claude-1", result: "All done." },
  );
  const snapshot = parseText(raw);

  assert.equal(snapshot.session_id, "claude-1");
  assert.equal(snapshot.last_event, "result");
  assert.equal(snapshot.last_text, "All done.");
  assert.equal(snapshot.is_error, false);
  const kinds = snapshot.steps.map((step) => step.kind);
  assert.ok(kinds.includes("thinking"));
  assert.ok(kinds.includes("tool_use"));
  assert.ok(kinds.includes("result"));
  const tools = snapshot.steps.filter((step) => step.kind === "tool_use");
  assert.equal(tools[0].status, "completed");
  assert.equal(tools[1].status, "failed");
  assert.ok(tools[0].detail.includes("file contents"));
  assert.equal(snapshot.steps_total, snapshot.steps.length);
  assert.ok(snapshot.steps.every((step) => step.detail.length <= 240));
});

test("claude error result and single json fallback", () => {
  const failed = parseText(
    jsonl(
      { type: "system", subtype: "init", session_id: "err-1" },
      { type: "result", subtype: "error_during_execution", error: "boom", is_error: true },
    ),
  );
  assert.equal(failed.is_error, true);
  assert.equal(failed.steps[failed.steps.length - 1].status, "failed");

  const legacy = parseText(JSON.stringify({ session_id: "legacy-1", result: "Legacy JSON summary" }));
  assert.equal(legacy.session_id, "legacy-1");
  assert.equal(legacy.last_text, "Legacy JSON summary");
});

test("codex jsonl dedupes items and unwraps commands", () => {
  const raw = jsonl(
    { type: "thread.started", thread_id: "thread-1" },
    { type: "turn.started" },
    { type: "item.started", item: { id: "r1", type: "reasoning", text: "inspecting" } },
    { type: "item.completed", item: { id: "r1", type: "reasoning", text: "inspecting" } },
    {
      type: "item.started",
      item: { id: "c1", type: "command_execution", command: "/bin/zsh -lc 'pytest -q'", status: "in_progress" },
    },
    {
      type: "item.completed",
      item: {
        id: "c1",
        type: "command_execution",
        command: "/bin/zsh -lc 'pytest -q'",
        status: "completed",
        exit_code: 0,
      },
    },
    {
      type: "item.started",
      item: { id: "f1", type: "file_change", changes: [{ path: "a.py", kind: "update" }] },
    },
    {
      type: "item.completed",
      item: { id: "f1", type: "file_change", changes: [{ path: "a.py", kind: "update" }] },
    },
    {
      type: "item.started",
      item: { id: "m1", type: "mcp_tool_call", server: "ctx", tool: "search", arguments: { q: "x" } },
    },
    {
      type: "item.completed",
      item: { id: "m1", type: "mcp_tool_call", server: "ctx", tool: "search", arguments: { q: "x" } },
    },
    { type: "item.completed", item: { id: "a1", type: "agent_message", text: "Finished." } },
    { type: "turn.completed" },
  );
  const snapshot = parseText(raw);
  assert.equal(snapshot.session_id, "thread-1");
  assert.equal(snapshot.last_event, "turn.completed");
  assert.equal(snapshot.last_text, "Finished.");
  assert.equal(snapshot.is_error, false);

  const kinds = snapshot.steps.map((step) => step.kind);
  assert.equal(kinds.filter((kind) => kind === "reasoning").length, 1);
  assert.equal(kinds.filter((kind) => kind === "command_execution").length, 1);
  assert.equal(kinds.filter((kind) => kind === "file_change").length, 1);
  assert.equal(kinds.filter((kind) => kind === "mcp_tool_call").length, 1);
  const command = snapshot.steps.find((step) => step.kind === "command_execution");
  assert.equal(command?.status, "completed");
  assert.ok(command?.detail.startsWith("pytest -q"));
  assert.ok(!command?.detail.includes("/bin/zsh -lc"));
  assert.equal(snapshot.current_step, "Turn completed");
});

test("codex failures and bounded steps", () => {
  const events: Dict[] = [{ type: "thread.started", thread_id: "thread-err" }];
  for (let index = 0; index < 60; index += 1) {
    events.push({ type: "item.completed", item: { id: `r${index}`, type: "reasoning", text: "x".repeat(400) } });
  }
  events.push({
    type: "item.completed",
    item: {
      id: "cmd-fail",
      type: "command_execution",
      command: "/bin/zsh -lc 'false'",
      status: "completed",
      exit_code: 1,
    },
  });
  events.push({ type: "turn.failed", error: { message: "crashed" } });

  const snapshot = parseText(jsonl(...events));
  assert.equal(snapshot.steps.length, 40);
  assert.ok(snapshot.steps_total > 40);
  assert.equal(snapshot.is_error, true);
  assert.equal(snapshot.steps[snapshot.steps.length - 1].status, "failed");
  assert.ok(snapshot.steps.every((step) => step.detail.length <= 240));
  const failedCommand = snapshot.steps.find((step) => step.kind === "command_execution");
  assert.equal(failedCommand?.status, "failed");
});

test("summarize activity maps stages labels and progress", () => {
  const systemStep = { kind: "system", label: "Session initialized", status: "completed" };
  const thinkingStep = { kind: "thinking", label: "Thinking", status: "completed" };
  const readStep = { kind: "tool_use", label: "Tool: Read (server/jobs.py)", status: "in_progress" };
  const verifyStep = {
    kind: "tool_use",
    label: "Tool: Bash (python3 -m pytest -q)",
    detail: "pytest -q",
    status: "in_progress",
  };
  const workStep = { kind: "file_change", label: "File change", detail: "update server/jobs.py" };

  assert.deepEqual(summarizeActivity("running", []), {
    stage: "preparing",
    activity_label: "准备环境中…",
    stage_progress: 1,
  });
  assert.deepEqual(summarizeActivity("running", [systemStep]), {
    stage: "preparing",
    activity_label: "准备环境中…",
    stage_progress: 1,
  });
  assert.deepEqual(summarizeActivity("running", [systemStep, thinkingStep]), {
    stage: "thinking",
    activity_label: "梳理方案与代码…",
    stage_progress: 2,
  });
  assert.deepEqual(summarizeActivity("running", [systemStep, readStep]), {
    stage: "thinking",
    activity_label: "梳理方案与代码…",
    stage_progress: 2,
  });
  assert.deepEqual(summarizeActivity("running", [systemStep, workStep]), {
    stage: "working",
    activity_label: "编写实现中…",
    stage_progress: 2,
  });
  assert.deepEqual(summarizeActivity("running", [systemStep, verifyStep]), {
    stage: "verifying",
    activity_label: "验证检查中…",
    stage_progress: 3,
  });
  assert.deepEqual(summarizeActivity("completed", [systemStep, workStep]), {
    stage: "done",
    activity_label: "已完成",
    stage_progress: 4,
  });
  assert.deepEqual(summarizeActivity("failed", [systemStep, readStep]), {
    stage: "blocked",
    activity_label: "遇到阻塞",
    stage_progress: 2,
  });
  assert.deepEqual(summarizeActivity("timed_out", [systemStep, verifyStep]), {
    stage: "blocked",
    activity_label: "执行超时",
    stage_progress: 3,
  });
  assert.deepEqual(summarizeActivity("canceled", []), {
    stage: "blocked",
    activity_label: "已取消",
    stage_progress: 1,
  });
  assert.deepEqual(summarizeActivity("interrupted", [workStep]), {
    stage: "blocked",
    activity_label: "已中断",
    stage_progress: 2,
  });
});

test("normalize model name strips prefix and suffix", () => {
  assert.equal(normalizeModelName("auto/deepseek-v4.1-flash[1m]"), "deepseek-v4.1-flash");
  assert.equal(normalizeModelName("group/claude-sonnet[1M]"), "claude-sonnet");
  assert.equal(normalizeModelName("claude-opus-4"), "claude-opus-4");
  assert.equal(normalizeModelName(null), null);
  assert.equal(normalizeModelName("   "), null);
});

test("extract model prefers init and reads bounded prefix", () => {
  const dir = tmpDir();
  try {
    const stdout = path.join(dir, "stdout.log");
    fs.writeFileSync(
      stdout,
      jsonl(
        { type: "system", subtype: "init", model: "auto/deepseek-v4.1-flash[1m]" },
        { type: "assistant", message: { model: "group/claude-x[1M]", content: [] } },
      ),
    );
    assert.equal(extractModel(stdout, "claude"), "deepseek-v4.1-flash");

    const assistantOnly = path.join(dir, "assistant.log");
    fs.writeFileSync(assistantOnly, jsonl({ type: "assistant", message: { model: "group/gpt-5-codex[1M]" } }));
    assert.equal(extractModel(assistantOnly, "codex"), "gpt-5-codex");

    const late = path.join(dir, "late.log");
    fs.writeFileSync(
      late,
      "x".repeat(MODEL_SCAN_BYTES + 10) + "\n" + JSON.stringify({ type: "system", subtype: "init", model: "late-model" }),
    );
    assert.equal(extractModel(late, "claude"), null);
  } finally {
    cleanup(dir);
  }
});

test("vendor and model provider", () => {
  assert.equal(vendor("claude"), "anthropic");
  assert.equal(vendor("codex"), "openai");
  assert.equal(vendor("dsh"), "deepseek");
  assert.equal(vendor("deepseek"), "deepseek");
  assert.equal(vendor("agy"), "google");
  assert.equal(vendor("gemini"), "google");
  assert.equal(vendor("other-cli"), "other");

  assert.equal(modelProvider("auto/deepseek-v4.1-flash"), "deepseek");
  assert.equal(modelProvider("deepseek-v4.1-flash"), "deepseek");
  assert.equal(modelProvider("anthropic"), "anthropic");
  assert.equal(modelProvider("google"), "google");
  assert.equal(modelProvider("openai"), "openai");
  assert.equal(modelProvider("deepseek"), "deepseek");
  assert.equal(modelProvider("claude-opus-4"), "anthropic");
  assert.equal(modelProvider("gpt-5-codex"), "openai");
  assert.equal(modelProvider("o3-mini"), "openai");
  assert.equal(modelProvider("gemini-2.5-pro"), "google");
  assert.equal(modelProvider("codex-mini-latest"), "openai");
  assert.equal(modelProvider("auto/o3-mini"), "openai");
  assert.equal(modelProvider("openai/o4-mini"), "openai");
  assert.equal(modelProvider("no1thing"), "");
  assert.equal(modelProvider(null), "");
  assert.equal(modelProvider("mystery-model"), "");
});

test("extract model tolerates dsh event shapes without crashing", () => {
  const dir = tmpDir();
  try {
    const stdout = path.join(dir, "stdout.log");
    fs.writeFileSync(
      stdout,
      jsonl(
        { type: "session", sessionId: "session-model", cwd: "/tmp/project" },
        { type: "status", phase: "turn_start", turn: 1, model: "auto/deepseek-v4.1-flash[1m]" },
        {
          type: "tool_call",
          callId: "call",
          tool: "bash",
          input: { command: "echo hi" },
        },
        {
          type: "tool_result",
          callId: "call",
          status: "completed",
          result: "hi",
        },
      ),
    );
    assert.equal(extractModel(stdout, "dsh"), "deepseek-v4.1-flash");
  } finally {
    cleanup(dir);
  }
});

test("orb state transitions", () => {
  assert.equal(orbState("queued"), "queued");
  assert.equal(orbState("pending"), "queued");
  assert.equal(orbState("starting"), "queued");
  assert.equal(orbState("running", { idleState: "warn" }), "slow_warn");
  assert.equal(orbState("running", { idleState: "stalled" }), "stalled");
  assert.equal(orbState("running", { stage: "thinking" }), "thinking");
  assert.equal(orbState("running", { phase: "explore" }), "thinking");
  assert.equal(orbState("running", { role: "explorer" }), "thinking");
  assert.equal(orbState("running", { phase: "verify" }), "verifying");
  assert.equal(orbState("running", { role: "reviewer" }), "verifying");
  assert.equal(orbState("running", { role: "tester" }), "verifying");
  assert.equal(orbState("running", { role: "implementer" }), "executing");
  assert.equal(orbState("completed"), "completed");
  for (const terminal of ["failed", "timed_out", "interrupted", "canceled"]) {
    assert.equal(orbState(terminal), "failed");
  }
});

test("orb status text", () => {
  assert.equal(orbStatusText("queued"), "Queued");
  assert.equal(orbStatusText("thinking"), "Reasoning...");
  assert.equal(orbStatusText("thinking", { stage: "searching" }), "Searching...");
  assert.equal(orbStatusText("executing"), "Editing...");
  assert.equal(orbStatusText("verifying"), "Verifying...");
  assert.equal(orbStatusText("slow_warn", { idleSec: 240 }), "Slow · 4m");
  assert.equal(orbStatusText("stalled", { idleSec: 960 }), "Stalled · 16m");
  assert.equal(orbStatusText("completed"), "Done");
  assert.equal(orbStatusText("failed", { status: "timed_out" }), "Timed Out");
  assert.equal(orbStatusText("failed", { status: "canceled" }), "Canceled");
  assert.equal(orbStatusText("failed", { status: "failed" }), "Failed");
});

test("unwrapCommand strips the shell wrapper", () => {
  assert.equal(unwrapCommand("/bin/zsh -lc 'pytest -q'"), "pytest -q");
  assert.equal(unwrapCommand("/bin/zsh -c 'go test ./...'"), "go test ./...");
  assert.equal(unwrapCommand("/usr/bin/bash -lc \"echo hi\""), "echo hi");
  assert.equal(unwrapCommand("plain command"), "plain command");
});

test("extractExecutedCommands records project-agnostic command results across codex, dsh, and claude", () => {
  const dir = tmpDir();
  try {
    const codexLog = path.join(dir, "codex.log");
    fs.writeFileSync(
      codexLog,
      jsonl(
        {
          type: "item.completed",
          item: {
            id: "c1",
            type: "command_execution",
            command: "/bin/zsh -c 'go test ./internal/cache'",
            exit_code: 0,
            aggregated_output: "ok  flipt/internal/cache 0.12s\n",
          },
        },
        {
          type: "item.completed",
          item: {
            id: "c2",
            type: "command_execution",
            command: "/bin/zsh -lc 'go vet ./internal/...'",
            exit_code: 1,
            aggregated_output: "line 1\nvet: unused var\n",
          },
        },
      ),
      "utf8",
    );
    assert.deepEqual(extractExecutedCommands(codexLog, 6), [
      {
        command: "go test ./internal/cache",
        exit_code: 0,
        ok: true,
        summary: "ok flipt/internal/cache 0.12s",
      },
      {
        command: "go vet ./internal/...",
        exit_code: 1,
        ok: false,
        output_tail: "line 1 | vet: unused var",
      },
    ]);

    const dshLog = path.join(dir, "dsh.log");
    fs.writeFileSync(
      dshLog,
      jsonl(
        { type: "tool_call", callId: "k1", tool: "read_file", input: { path: "a.go" } },
        { type: "tool_result", callId: "k1", status: "completed", result: "file content" },
        { type: "tool_call", callId: "k2", tool: "bash", input: { command: "pytest -q test_a.py" } },
        {
          type: "tool_result",
          callId: "k2",
          status: "completed",
          result: "109 passed in 1.2s\n[exit code: 0]",
        },
        { type: "tool_call", callId: "k3", tool: "shell", input: { command: "npm run lint" } },
        {
          type: "tool_result",
          callId: "k3",
          status: "completed",
          result: "2 errors found\n[exit code: 2]",
        },
      ),
      "utf8",
    );
    assert.deepEqual(extractExecutedCommands(dshLog, 6), [
      {
        command: "pytest -q test_a.py",
        exit_code: 0,
        ok: true,
        summary: "109 passed",
      },
      {
        command: "npm run lint",
        exit_code: 2,
        ok: false,
        output_tail: "2 errors found",
      },
    ]);

    const claudeLog = path.join(dir, "claude.log");
    fs.writeFileSync(
      claudeLog,
      jsonl(
        {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "b1", name: "Bash", input: { command: "cargo test" } },
            ],
          },
        },
        {
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "b1", is_error: false, content: "test result: ok. 12 passed" },
            ],
          },
        },
      ),
      "utf8",
    );
    assert.deepEqual(extractExecutedCommands(claudeLog, 6), [
      {
        command: "cargo test",
        exit_code: 0,
        ok: true,
        summary: "12 passed",
      },
    ]);

    // Caps to the last N commands in chronological order.
    assert.equal(extractExecutedCommands(codexLog, 1).length, 1);
    assert.equal(extractExecutedCommands(codexLog, 1)[0]?.command, "go vet ./internal/...");
  } finally {
    cleanup(dir);
  }
});

test("parseStdout memoizes by (size, mtime) and survives appends", () => {
  const dir = tmpDir();
  try {
    const log = path.join(dir, "stdout.log");
    fs.writeFileSync(log, jsonl({ type: "system", subtype: "init", session_id: "s1" }), "utf8");

    const first = parseStdout(log, "claude");
    assert.equal(first.session_id, "s1");
    // Mutating the returned copy must not corrupt what the cache hands out.
    first.steps.push({ index: 999 } as never);

    const second = parseStdout(log, "claude");
    assert.equal(second.session_id, "s1");
    assert.ok(second.steps.every((step) => step.index !== 999));

    fs.appendFileSync(
      log,
      "\n" + JSON.stringify({ type: "result", subtype: "success", session_id: "s1", result: "Done." }),
      "utf8",
    );
    const third = parseStdout(log, "claude");
    assert.equal(third.last_text, "Done.");
  } finally {
    cleanup(dir);
  }
});

test("extractModel reads agy init/step_update/result and scans tail events beyond 64KB", () => {
  const dir = tmpDir();
  try {
    const stepLog = path.join(dir, "step.log");
    fs.writeFileSync(
      stepLog,
      jsonl(
        { event: "init", conversation_id: "c1", init: { cwd: "/tmp" } },
        { event: "step_update", step_update: { step_index: 1, model: "gemini-4-neon-high" } },
      ),
      "utf8",
    );
    assert.equal(extractModel(stepLog, "agy"), "gemini-4-neon-high");

    const bigLog = path.join(dir, "big.log");
    const padLine = JSON.stringify({ event: "step_update", step_update: { text_delta: "x".repeat(4000) } });
    const lines = Array.from({ length: 22 }, () => padLine);
    lines.push(JSON.stringify({ event: "result", result: { status: "SUCCESS", model: "gemini-3-pro" } }));
    fs.writeFileSync(bigLog, lines.join("\n"), "utf8");
    assert.ok(fs.statSync(bigLog).size > MODEL_SCAN_BYTES);
    assert.equal(extractModel(bigLog, "agy"), "gemini-3-pro");
  } finally {
    cleanup(dir);
  }
});

test("extractAgyTranscriptModel resolves agy subagent model from antigravity-cli transcript", () => {
  const home = tmpDir();
  try {
    const sessionId = "d850528b-cef6-4982-9f14-a2650a28f97c";
    const transcript = path.join(
      home,
      ".gemini",
      "antigravity-cli",
      "brain",
      sessionId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      jsonl(
        { step_index: 0, type: "USER_INPUT", content: "hi" },
        { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", content: "ok" },
      ),
      "utf8",
    );
    assert.equal(
      extractAgyTranscriptModel(sessionId, { homeDir: home, env: { HOME: home } }),
      "gemini-4-neon-high",
    );
  } finally {
    cleanup(home);
  }
});

test("extractExecutedCommands preserves verification commands in top 6 and keeps output_tail compact", () => {
  const dir = tmpDir();
  try {
    const log = path.join(dir, "dsh-cmds.log");
    const longLine = `PASS ${"x".repeat(400)}`;
    const events: Dict[] = [
      { type: "tool_call", callId: "v1", tool: "bash", input: { command: "pytest -q tests/test_core.py" } },
      { type: "tool_result", callId: "v1", status: "completed", result: `${longLine}\n166 passed in 1.2s\n[exit code: 0]` },
    ];
    for (let i = 0; i < 8; i += 1) {
      events.push(
        { type: "tool_call", callId: `s${i}`, tool: "bash", input: { command: `git status --short #${i}` } },
        { type: "tool_result", callId: `s${i}`, status: "completed", result: "M app.py\n[exit code: 0]" },
      );
    }
    fs.writeFileSync(log, jsonl(...events), "utf8");
    const commands = extractExecutedCommands(log, 6);
    assert.equal(commands.length, 6);
    assert.equal(commands[0]?.command, "pytest -q tests/test_core.py");
    assert.equal(commands[0]?.exit_code, 0);
    assert.equal(commands[0]?.ok, true);
    assert.equal(commands[0]?.summary, "166 passed");
    assert.equal("output_tail" in (commands[0] ?? {}), false);
    assert.equal(commands[5]?.command, "git status --short #7");
    assert.equal("output_tail" in (commands[5] ?? {}), false);
    assert.equal("summary" in (commands[5] ?? {}), false);
  } finally {
    cleanup(dir);
  }
});

test("extractModel reads nested dsh stream fields and tail events beyond 64KB", () => {
  const dir = tmpDir();
  try {
    const nestedLog = path.join(dir, "dsh-nested.log");
    fs.writeFileSync(
      nestedLog,
      jsonl(
        { type: "session", sessionId: "s-nested", config: { model: "magpie::auto/deepseek-v4.1-flash[1m]" } },
      ),
      "utf8",
    );
    assert.equal(extractModel(nestedLog, "dsh"), "deepseek-v4.1-flash");
    assert.equal(modelProvider(extractModel(nestedLog, "dsh")), "deepseek");

    const responseLog = path.join(dir, "dsh-tail.log");
    const padLine = JSON.stringify({ type: "thinking", text: "p".repeat(4000) });
    const lines = Array.from({ length: 22 }, () => padLine);
    lines.push(JSON.stringify({ type: "final", response: { model_id: "claude-sonnet-4-5" } }));
    fs.writeFileSync(responseLog, lines.join("\n"), "utf8");
    assert.ok(fs.statSync(responseLog).size > MODEL_SCAN_BYTES);
    assert.equal(extractModel(responseLog, "dsh"), "claude-sonnet-4-5");
    assert.equal(modelProvider(extractModel(responseLog, "dsh")), "anthropic");
  } finally {
    cleanup(dir);
  }
});

test("extractDshProfileModel resolves agent-default-model from patch and profile configs safely", () => {
  const home = tmpDir();
  const jobDir = tmpDir();
  try {
    const profileDir = path.join(home, ".dsh", "profiles", "headless");
    fs.mkdirSync(profileDir, { recursive: true });
    // cordis.patch.yml with unrelated models and secrets must only read agent-default-model.
    fs.writeFileSync(
      path.join(profileDir, "cordis.patch.yml"),
      [
        "- id: llm-pi-ai # magpie",
        "  config:",
        "    apiKey: sk-secret-must-never-leak",
        "- id: agent-default-model # magpie",
        "  config:",
        "    provider: magpie",
        '    model: "auto/deepseek-v4.1-flash"',
        "- id: web-search-deepseek",
        "  config:",
        '    model: "wrong-search-model"',
        "",
      ].join("\n"),
      "utf8",
    );
    assert.equal(
      extractDshProfileModel({ homeDir: home, env: { HOME: home } }),
      "deepseek-v4.1-flash",
    );
    assert.equal(modelProvider("deepseek-v4.1-flash"), "deepseek");

    // Falls back to cordis.yml when cordis.patch.yml omits agent-default-model.
    const customDir = path.join(home, ".dsh", "profiles", "custom");
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(
      path.join(customDir, "cordis.yml"),
      [
        "- id: agent-default-model",
        "  config:",
        "    provider: anthropic",
        "    model: claude-opus-4-6",
        "",
      ].join("\n"),
      "utf8",
    );
    const customModel = extractDshProfileModel({
      homeDir: home,
      env: { HOME: home, BRAWN_DSH_PROFILE: "custom" },
    });
    assert.equal(customModel, "claude-opus-4-6");
    assert.equal(modelProvider(customModel), "anthropic");

    // Provider fallback helps classify bare non-prefixed model ids (e.g. deepseek + v4.1).
    fs.writeFileSync(
      path.join(customDir, "cordis.patch.yml"),
      [
        "- id: agent-default-model",
        "  config:",
        "    provider: openai",
        "    model: gpt-5-codex",
        "",
      ].join("\n"),
      "utf8",
    );
    const openaiModel = extractDshProfileModel({
      homeDir: home,
      env: { HOME: home, BRAWN_DSH_PROFILE: "custom" },
    });
    assert.equal(openaiModel, "gpt-5-codex");
    assert.equal(modelProvider(openaiModel), "openai");

    // Per-job dsh-model-patch.yml with only reasoningEffort falls through to profile config.
    fs.writeFileSync(
      path.join(jobDir, "dsh-model-patch.yml"),
      "- id: agent-default-model\n  config:\n    reasoningEffort: \"high\"\n",
      "utf8",
    );
    assert.equal(
      extractDshProfileModel({ jobDir, homeDir: home, env: { HOME: home } }),
      "deepseek-v4.1-flash",
    );

    // Per-job dsh-model-patch.yml with an explicit model wins over profile config.
    fs.writeFileSync(
      path.join(jobDir, "dsh-model-patch.yml"),
      '- id: agent-default-model\n  config:\n    provider: google\n    model: "gemini-2.5-pro"\n',
      "utf8",
    );
    const patchModel = extractDshProfileModel({ jobDir, homeDir: home, env: { HOME: home } });
    assert.equal(patchModel, "gemini-2.5-pro");
    assert.equal(modelProvider(patchModel), "google");
  } finally {
    cleanup(home, jobDir);
  }
});

test("extractDshProfileModel discovers Windows cordis configs under USERPROFILE, APPDATA, and LOCALAPPDATA", () => {
  const root = tmpDir();
  try {
    const userProfile = path.join(root, "user");
    const appData = path.join(root, "roaming");
    const localAppData = path.join(root, "local");
    fs.mkdirSync(userProfile, { recursive: true });
    fs.mkdirSync(appData, { recursive: true });
    fs.mkdirSync(localAppData, { recursive: true });

    // 1. %LOCALAPPDATA%\DeepSeek Harness\profiles\headless\cordis.yml
    const localProfile = path.join(localAppData, "DeepSeek Harness", "profiles", "headless");
    fs.mkdirSync(localProfile, { recursive: true });
    fs.writeFileSync(
      path.join(localProfile, "cordis.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek\n    model: deepseek-v4-local\n",
      "utf8",
    );
    assert.equal(
      extractDshProfileModel({
        homeDir: userProfile,
        platform: "win32",
        env: { USERPROFILE: userProfile, APPDATA: appData, LOCALAPPDATA: localAppData },
      }),
      "deepseek-v4-local",
    );

    // 2. %APPDATA%\DeepSeek Harness\cordis.patch.yml takes precedence over LOCALAPPDATA.
    const appDataDsh = path.join(appData, "DeepSeek Harness");
    fs.mkdirSync(appDataDsh, { recursive: true });
    fs.writeFileSync(
      path.join(appDataDsh, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek\n    model: deepseek-v4-roaming\n",
      "utf8",
    );
    assert.equal(
      extractDshProfileModel({
        homeDir: userProfile,
        platform: "win32",
        env: { USERPROFILE: userProfile, APPDATA: appData, LOCALAPPDATA: localAppData },
      }),
      "deepseek-v4-roaming",
    );

    // 3. %USERPROFILE%\.dsh\profiles\headless\cordis.patch.yml takes precedence over APPDATA.
    const userDshProfile = path.join(userProfile, ".dsh", "profiles", "headless");
    fs.mkdirSync(userDshProfile, { recursive: true });
    fs.writeFileSync(
      path.join(userDshProfile, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek\n    model: deepseek-v4-user\n",
      "utf8",
    );
    assert.equal(
      extractDshProfileModel({
        homeDir: userProfile,
        platform: "win32",
        env: { USERPROFILE: userProfile, APPDATA: appData, LOCALAPPDATA: localAppData },
      }),
      "deepseek-v4-user",
    );
  } finally {
    cleanup(root);
  }
});

test("extractDshProfileModel never inherits desktop deepseek-account into headless profile", () => {
  const home = tmpDir();
  try {
    const headlessDir = path.join(home, ".dsh", "profiles", "headless");
    const desktopDir = path.join(home, ".dsh", "profiles", "desktop");
    fs.mkdirSync(headlessDir, { recursive: true });
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.writeFileSync(path.join(headlessDir, "cordis.patch.yml"), "[]\n", "utf8");
    fs.writeFileSync(
      path.join(desktopDir, "cordis.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek-account\n    model: deepseek-reasoner\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek-account\n    model: deepseek-flash\n    reasoningEffort: high\n",
      "utf8",
    );

    // Empty headless profile must NOT inherit desktop's deepseek-account model.
    assert.equal(
      extractDshProfileModel({ homeDir: home, env: { HOME: home } }),
      null,
    );

    // Non-headless profiles also do NOT inherit from desktop.
    assert.equal(
      extractDshProfileModel({
        homeDir: home,
        env: { HOME: home, BRAWN_DSH_PROFILE: "custom" },
      }),
      null,
    );

    // Explicit headless agent-default-model resolves cleanly.
    fs.writeFileSync(
      path.join(headlessDir, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: magpie\n    model: auto/deepseek-v4.1-flash\n",
      "utf8",
    );
    assert.equal(
      extractDshProfileModel({ homeDir: home, env: { HOME: home } }),
      "deepseek-v4.1-flash",
    );
  } finally {
    cleanup(home);
  }
});

test("extractExecutedCommands extracts agy run_command steps with silent-on-pass and failure output_tail", () => {
  const dir = tmpDir();
  try {
    const agyLog = path.join(dir, "agy.log");
    fs.writeFileSync(
      agyLog,
      jsonl(
        { event: "init", conversation_id: "agy-cmd-1", init: { cwd: "/tmp/repo" } },
        // Non-shell tool should be ignored.
        {
          event: "step_update",
          step_update: {
            step_index: 1,
            state: "DONE",
            step_type: "tool",
            tool_name: "read_file",
            tool_info: { name: "read_file", parameters: { Path: "package.json" }, output: "ok" },
          },
        },
        // Passing shell command with ordinary multi-line output -> completely silent (no output_tail, no summary).
        {
          event: "step_update",
          step_update: {
            step_index: 2,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: { name: "run_command", parameters: { CommandLine: "git status --short" } },
          },
        },
        {
          event: "step_update",
          step_update: {
            step_index: 2,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: {
              name: "run_command",
              output: "Command exited with code 0.\n\nCommand output:\nM src/a.ts\nM src/b.ts\n",
            },
          },
        },
        // Duplicate DONE for step_index 2 must be deduplicated.
        {
          event: "step_update",
          step_update: {
            step_index: 2,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: { name: "run_command", output: "Command exited with code 0.\n" },
          },
        },
        // Passing test command -> silent (no output_tail), compact 1-line summary.
        {
          event: "step_update",
          step_update: {
            step_index: 3,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: {
              name: "run_command",
              parameters: { CommandLine: "npx vitest run" },
              output:
                "Command exited with code 0.\n\nCommand output:\n Test Files  4 passed (4)\n      Tests  104 passed (104)\n   Duration  1.9s\n",
            },
          },
        },
        // Failing command -> keeps bounded output_tail and exit_code !== 0.
        {
          event: "step_update",
          step_update: {
            step_index: 4,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: {
              name: "run_command",
              parameters: { CommandLine: "npm run typecheck" },
              output:
                "Command exited with code 2.\n\nCommand output:\nsrc/foo.ts(10,5): error TS2322\nFound 1 error.\n",
            },
          },
        },
      ),
      "utf8",
    );

    assert.deepEqual(extractExecutedCommands(agyLog, 6), [
      {
        command: "git status --short",
        exit_code: 0,
        ok: true,
      },
      {
        command: "npx vitest run",
        exit_code: 0,
        ok: true,
        summary: "104 passed",
      },
      {
        command: "npm run typecheck",
        exit_code: 2,
        ok: false,
        output_tail: "src/foo.ts(10,5): error TS2322 | Found 1 error.",
      },
    ]);
  } finally {
    cleanup(dir);
  }
});

test("seedSnapshotCache populates both snapshot and telemetry for single-pass reuse without disk reparse", () => {
  clearCache();
  clearSnapshotCache();
  const dir = tmpDir();
  try {
    const logPath = path.join(dir, "stdout.log");
    const first = jsonl(
      { type: "thread.started", thread_id: "codex-seed-1" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "c1", type: "command_execution", command: "npm test", exit_code: 0 } },
      { type: "turn.completed", usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 80 } },
    );
    // Same byte length + identical mtimeNs: proves neither parseStdout nor readTelemetry reparses from disk.
    const tampered = first.replace('"input_tokens":400', '"input_tokens":999');
    assert.equal(first.length, tampered.length);

    fs.writeFileSync(logPath, first, "utf8");
    fs.utimesSync(logPath, 1_700_000_000, 1_700_000_000);
    const sig = fileStatSig(logPath)!;
    seedSnapshotCache(logPath, first, sig);

    fs.writeFileSync(logPath, tampered, "utf8");
    fs.utimesSync(logPath, 1_700_000_000, 1_700_000_000);

    const snapshot = parseStdout(logPath, "codex");
    assert.equal(snapshot.session_id, "codex-seed-1");
    assert.equal(snapshot.steps_total, 3);

    const tele = readTelemetry(logPath, "codex");
    assert.equal(tele.input_tokens, 400, "readTelemetry must reuse single-pass seeded cache");
    assert.equal(tele.cached_input_tokens, 300);
    assert.equal(tele.output_tokens, 80);
    assert.equal(tele.tool_calls, 1);
    assert.equal(analyzeStdout(logPath, "codex").telemetry.input_tokens, 400);
  } finally {
    cleanup(dir);
  }
});
