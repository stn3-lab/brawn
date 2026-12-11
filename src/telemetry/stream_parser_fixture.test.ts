import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  execFile,
  spawn,
  spawnSync,
} from "node:child_process";
import * as jobs from "../jobs/jobs";
import {
  cleanup,
  tmp,
} from "../../tests/helpers/serverHarness";
import {
  jsonl,
  writeFile,
} from "../../tests/helpers/fakeCli";
import * as dsh from "../jobs/dsh";
import * as git_ops from "../jobs/git_ops";
import {
  MODEL_SCAN_BYTES,
  extractModel,
  normalizeModelName,
  parseText,
  summarizeActivity,
} from "./stream_parser";
import * as server from "../../tests/helpers/cockpitHarness";
import { ContextMonitor } from "../cockpit/context_monitor";
import * as pending from "../wake/pending_completions";
import { safeRealpath } from "../shared/utils";
// CLI fixture coverage for the stream parser: stdout parsing, model extraction,
// and dashboard projection over realistic executor output.

type Dict = Record<string, any>;

test("iso timestamps and tool use target labels", () => {
  const raw = jsonl(
    { type: "system", subtype: "init", session_id: "timed-1", timestamp: "2026-11-25T05:07:10Z", model: "sonnet" },
    {
      type: "assistant",
      timestamp: "2026-11-25T05:07:11.500Z",
      message: {
        content: [
          { type: "tool_use", id: "bash-1", name: "Bash", input: { command: "/bin/zsh -lc 'pytest -q'" } },
          { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "src/jobs.ts" } },
          { type: "tool_use", id: "grep-1", name: "Grep", input: { pattern: "dispatch_task" } },
        ],
      },
    },
  );
  const snapshot = parseText(raw);
  const systemStep = snapshot.steps[0];
  const toolSteps = snapshot.steps.filter((step) => step.kind === "tool_use");
  const [bashStep, readStep, grepStep] = toolSteps;
  assert.equal(systemStep.timestamp, 1795583230.0);
  assert.equal(bashStep.timestamp, 1795583231.5);
  assert.equal(bashStep.label, "Tool: Bash (pytest -q)");
  assert.ok(!bashStep.label.includes("/bin/zsh -lc"));
  assert.equal(readStep.label, "Tool: Read (src/jobs.ts)");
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
          { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/tmp/a.ts" } },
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

  const dir = tmp();
  try {
    const stdout = path.join(dir, "stdout.log");
    const lastMsg = path.join(dir, "last.md");
    writeFile(stdout, JSON.stringify({ session_id: "legacy-1", result: "Legacy JSON summary" }));
    let [sessionId, summary] = jobs.extractClaudeResult(stdout, lastMsg);
    assert.equal(sessionId, "legacy-1");
    assert.equal(summary, "Legacy JSON summary");
    assert.equal(fs.readFileSync(lastMsg, "utf8"), "Legacy JSON summary");

    writeFile(
      stdout,
      jsonl(
        { type: "system", subtype: "init", session_id: "stream-1" },
        { type: "result", result: "Streamed summary", session_id: "stream-1" },
      ),
    );
    [sessionId, summary] = jobs.extractClaudeResult(stdout, lastMsg);
    assert.equal(sessionId, "stream-1");
    assert.equal(summary, "Streamed summary");
  } finally {
    cleanup(dir);
  }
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
      item: { id: "c1", type: "command_execution", command: "/bin/zsh -lc 'pytest -q'", status: "completed", exit_code: 0 },
    },
    { type: "item.started", item: { id: "f1", type: "file_change", changes: [{ path: "a.ts", kind: "update" }] } },
    { type: "item.completed", item: { id: "f1", type: "file_change", changes: [{ path: "a.ts", kind: "update" }] } },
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
  const command = snapshot.steps.find((step) => step.kind === "command_execution")!;
  assert.equal(command.status, "completed");
  assert.ok(command.detail.startsWith("pytest -q"));
  assert.ok(!command.detail.includes("/bin/zsh -lc"));
  assert.equal(snapshot.current_step, "Turn completed");
});

test("codex failures and bounded steps", () => {
  const events: Dict[] = [{ type: "thread.started", thread_id: "thread-err" }];
  for (let index = 0; index < 60; index += 1) {
    events.push({ type: "item.completed", item: { id: `r${index}`, type: "reasoning", text: "x".repeat(400) } });
  }
  events.push({
    type: "item.completed",
    item: { id: "cmd-fail", type: "command_execution", command: "/bin/zsh -lc 'false'", status: "completed", exit_code: 1 },
  });
  events.push({ type: "turn.failed", error: { message: "crashed" } });
  const snapshot = parseText(jsonl(...events));
  assert.equal(snapshot.steps.length, 40);
  assert.ok(snapshot.steps_total > 40);
  assert.equal(snapshot.is_error, true);
  assert.equal(snapshot.steps[snapshot.steps.length - 1].status, "failed");
  assert.ok(snapshot.steps.every((step) => step.detail.length <= 240));
  const failedCommand = snapshot.steps.find((step) => step.kind === "command_execution")!;
  assert.equal(failedCommand.status, "failed");
});

test("summarize activity maps stages labels and progress", () => {
  const systemStep = { kind: "system", label: "Session initialized", status: "completed" };
  const thinkingStep = { kind: "thinking", label: "Thinking", status: "completed" };
  const readStep = { kind: "tool_use", label: "Tool: Read (src/jobs.ts)", status: "in_progress" };
  const verifyStep = {
    kind: "tool_use",
    label: "Tool: Bash (npm test)",
    detail: "npm test",
    status: "in_progress",
  };
  const workStep = { kind: "file_change", label: "File change", detail: "update src/jobs.ts" };
  const summarize = (status: string, steps: Dict[]) => summarizeActivity(status, steps);
  assert.deepEqual(summarize("running", []), {
    stage: "preparing",
    activity_label: "准备环境中…",
    stage_progress: 1,
  });
  assert.deepEqual(summarize("running", [systemStep]), {
    stage: "preparing",
    activity_label: "准备环境中…",
    stage_progress: 1,
  });
  assert.deepEqual(summarize("running", [systemStep, thinkingStep]), {
    stage: "thinking",
    activity_label: "梳理方案与代码…",
    stage_progress: 2,
  });
  assert.deepEqual(summarize("running", [systemStep, readStep]), {
    stage: "thinking",
    activity_label: "梳理方案与代码…",
    stage_progress: 2,
  });
  assert.deepEqual(summarize("running", [systemStep, workStep]), {
    stage: "working",
    activity_label: "编写实现中…",
    stage_progress: 2,
  });
  assert.deepEqual(summarize("running", [systemStep, verifyStep]), {
    stage: "verifying",
    activity_label: "验证检查中…",
    stage_progress: 3,
  });
  assert.deepEqual(summarize("completed", [systemStep, workStep]), {
    stage: "done",
    activity_label: "已完成",
    stage_progress: 4,
  });
  assert.deepEqual(summarize("failed", [systemStep, readStep]), {
    stage: "blocked",
    activity_label: "遇到阻塞",
    stage_progress: 2,
  });
  assert.deepEqual(summarize("timed_out", [systemStep, verifyStep]), {
    stage: "blocked",
    activity_label: "执行超时",
    stage_progress: 3,
  });
  assert.deepEqual(summarize("canceled", []), {
    stage: "blocked",
    activity_label: "已取消",
    stage_progress: 1,
  });
  assert.deepEqual(summarize("interrupted", [workStep]), {
    stage: "blocked",
    activity_label: "已中断",
    stage_progress: 2,
  });
});

// ---------------------------------------------------------------------------
// Model resolution and orb state
// ---------------------------------------------------------------------------

test("normalize model name strips prefix and suffix", () => {
  assert.equal(normalizeModelName("auto/deepseek-v4.1-flash[1m]"), "deepseek-v4.1-flash");
  assert.equal(normalizeModelName("group/claude-sonnet[1M]"), "claude-sonnet");
  assert.equal(normalizeModelName("claude-opus-4"), "claude-opus-4");
  assert.equal(normalizeModelName(null), null);
  assert.equal(normalizeModelName("   "), null);
});

test("extract model prefers init and reads bounded prefix", () => {
  const dir = tmp();
  try {
    const stdout = path.join(dir, "stdout.log");
    writeFile(
      stdout,
      jsonl(
        { type: "system", subtype: "init", model: "auto/deepseek-v4.1-flash[1m]" },
        { type: "assistant", message: { model: "group/claude-x[1M]", content: [] } },
      ),
    );
    assert.equal(extractModel(stdout, "claude"), "deepseek-v4.1-flash");

    const assistantOnly = path.join(dir, "assistant.log");
    writeFile(assistantOnly, jsonl({ type: "assistant", message: { model: "group/gpt-5-codex[1M]" } }));
    assert.equal(extractModel(assistantOnly, "codex"), "gpt-5-codex");

    const late = path.join(dir, "late.log");
    writeFile(
      late,
      "x".repeat(MODEL_SCAN_BYTES + 10) +
        "\n" +
        JSON.stringify({ type: "system", subtype: "init", model: "late-model" }),
    );
    assert.equal(extractModel(late, "claude"), null);
  } finally {
    cleanup(dir);
  }
});

test("vendor and model provider", () => {
  assert.equal(jobs.vendor("claude"), "anthropic");
  assert.equal(jobs.vendor("codex"), "openai");
  assert.equal(jobs.vendor("agy"), "google");
  assert.equal(jobs.vendor("gemini"), "google");
  assert.equal(jobs.vendor("other-cli"), "other");
  assert.equal(jobs.modelProvider("deepseek-v4.1-flash", "anthropic"), "deepseek");
  assert.equal(jobs.modelProvider("claude-opus-4", "anthropic"), "anthropic");
  assert.equal(jobs.modelProvider("gpt-5-codex", "openai"), "openai");
  assert.equal(jobs.modelProvider("o3-mini", "openai"), "openai");
  assert.equal(jobs.modelProvider("gemini-2.5-pro", "google"), "google");
  assert.equal(jobs.modelProvider(null, "other"), "other");
});

test("orb state transitions", () => {
  assert.equal(jobs._orb_state("queued"), "queued");
  assert.equal(jobs._orb_state("pending"), "queued");
  assert.equal(jobs._orb_state("starting"), "queued");
  assert.equal(jobs._orb_state("running", "warn"), "slow_warn");
  assert.equal(jobs._orb_state("running", "stalled"), "stalled");
  assert.equal(jobs._orb_state("running", null, "thinking"), "thinking");
  assert.equal(jobs._orb_state("running", null, null, "explore"), "thinking");
  assert.equal(jobs._orb_state("running", null, null, null, "explorer"), "thinking");
  assert.equal(jobs._orb_state("running", null, null, "verify"), "verifying");
  assert.equal(jobs._orb_state("running", null, null, null, "reviewer"), "verifying");
  assert.equal(jobs._orb_state("running", null, null, null, "tester"), "verifying");
  assert.equal(jobs._orb_state("running", null, null, null, "implementer"), "executing");
  assert.equal(jobs._orb_state("completed"), "completed");
  for (const terminal of ["failed", "timed_out", "interrupted", "canceled"]) {
    assert.equal(jobs._orb_state(terminal), "failed");
  }
});

test("orb status text", () => {
  assert.equal(jobs._orb_status_text("queued"), "Queued");
  assert.equal(jobs._orb_status_text("thinking"), "Reasoning...");
  assert.equal(jobs._orb_status_text("thinking", null, null, "searching"), "Searching...");
  assert.equal(jobs._orb_status_text("executing"), "Editing...");
  assert.equal(jobs._orb_status_text("verifying"), "Verifying...");
  assert.equal(jobs._orb_status_text("slow_warn", null, 240), "Slow · 4m");
  assert.equal(jobs._orb_status_text("stalled", null, 960), "Stalled · 16m");
  assert.equal(jobs._orb_status_text("completed"), "Done");
  assert.equal(jobs._orb_status_text("failed", "timed_out"), "Timed Out");
  assert.equal(jobs._orb_status_text("failed", "canceled"), "Canceled");
  assert.equal(jobs._orb_status_text("failed", "failed"), "Failed");
});
