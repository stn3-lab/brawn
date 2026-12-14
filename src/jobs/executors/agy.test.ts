import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "vitest";

import { decide } from "../../guard/hook_guard";
import { inferOutcomeFromLog } from "../../telemetry/outcome";
import * as stream_parser from "../../telemetry/stream_parser";
import * as telemetry from "../../telemetry/telemetry";
import { agyAdapter, extractAgyResult } from "./agy";
import { buildCliCommand, getExecutorAdapter } from "./registry";

const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  telemetry.clearCache();
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Sample NDJSON modeled directly after live `agy 1.5.30 --output-format stream-json`.
const SAMPLE_AGY_STREAM = [
  JSON.stringify({
    event: "init",
    conversation_id: "4709d303-c100-49f6-a43c-482d8dd9af74",
    init: {
      model: "gemini-4-neon-high",
      cwd: "/tmp/repo",
      permission_mode: "always-proceed",
    },
  }),
  JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "4709d303-c100-49f6-a43c-482d8dd9af74",
      step_index: 0,
      state: "DONE",
      step_type: "user_input",
    },
  }),
  JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "4709d303-c100-49f6-a43c-482d8dd9af74",
      step_index: 1,
      state: "DONE",
      step_type: "agent_response",
      usage: { input_tokens: 13123, output_tokens: 45, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 13168 },
    },
  }),
  JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "4709d303-c100-49f6-a43c-482d8dd9af74",
      step_index: 2,
      state: "ACTIVE",
      step_type: "tool",
      tool_name: "read_file",
      tool_info: { name: "read_file", parameters: { Path: "/tmp/repo/package.json" } },
    },
  }),
  JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "4709d303-c100-49f6-a43c-482d8dd9af74",
      step_index: 2,
      state: "DONE",
      step_type: "tool",
      tool_name: "read_file",
      tool_info: {
        name: "read_file",
        parameters: { Path: "/tmp/repo/package.json" },
        output: "36 lines, 1060 bytes",
      },
    },
  }),
  JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "4709d303-c100-49f6-a43c-482d8dd9af74",
      step_index: 3,
      state: "ACTIVE",
      step_type: "agent_response",
      text_delta: "com.stn3.",
    },
  }),
  JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "4709d303-c100-49f6-a43c-482d8dd9af74",
      step_index: 3,
      state: "DONE",
      step_type: "agent_response",
      text_delta: "brawn\n",
      usage: { input_tokens: 2179, output_tokens: 8, thinking_tokens: 0, cache_read_tokens: 11074, total_tokens: 2187 },
    },
  }),
  JSON.stringify({
    event: "result",
    result: {
      conversation_id: "4709d303-c100-49f6-a43c-482d8dd9af74",
      status: "SUCCESS",
      response: "com.stn3.brawn\n",
      duration_seconds: 10.14,
      num_turns: 1,
      usage: { input_tokens: 15302, output_tokens: 53, thinking_tokens: 0, cache_read_tokens: 11074, total_tokens: 15355 },
    },
  }),
].join("\n");

describe("agy executor adapter", () => {
  it("registers in executor registry and builds fresh & resume commands", () => {
    assert.equal(getExecutorAdapter("agy"), agyAdapter);

    const [freshCmd, freshStdin] = buildCliCommand(
      "agy",
      "Fix the bug",
      "/tmp/repo",
      "workspace_write",
      "/tmp/last.md",
      "gemini-4-neon-high",
      null,
      true,
      null,
      { PATH: "", BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      { reasoningEffort: "high" },
    );
    assert.equal(freshStdin, null);
    assert.deepEqual(freshCmd, [
      "agy",
      "-p",
      "Fix the bug",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--dangerously-skip-permissions",
      "--model",
      "gemini-4-neon-high",
      "--effort",
      "high",
    ]);

    const [resumeCmd] = buildCliCommand(
      "agy",
      "-leading dash prompt",
      "/tmp/repo",
      "read_only",
      "/tmp/last.md",
      null,
      "conv-123",
      true,
      null,
      { PATH: "", BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      { reasoningEffort: "inherit" },
    );
    assert.deepEqual(resumeCmd, [
      "agy",
      "-p",
      "Task:\n-leading dash prompt",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--dangerously-skip-permissions",
      "--conversation",
      "conv-123",
    ]);
  });

  it("isolates child env with BRAWN_IN_WORKER=1 and disables hook guard inside worker", () => {
    const childEnv = agyAdapter.buildEnvironment({
      PATH: "/usr/bin",
      ANTIGRAVITY_CONVERSATION_ID: "parent-conv",
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
      ANTIGRAVITY_CSRF_TOKEN: "secret",
      ANTIGRAVITY_PROJECT_ID: "proj-1",
    });
    assert.equal(childEnv.BRAWN_IN_WORKER, "1");
    assert.equal(childEnv.ANTIGRAVITY_CONVERSATION_ID, undefined);
    assert.equal(childEnv.ANTIGRAVITY_LS_ADDRESS, undefined);
    assert.equal(childEnv.ANTIGRAVITY_CSRF_TOKEN, undefined);
    assert.equal(childEnv.ANTIGRAVITY_PROJECT_ID, undefined);

    const editDecision = decide(
      {
        tool_name: "edit_file",
        tool_input: { Path: "/tmp/repo/src/index.ts" },
      },
      { BRAWN_IN_WORKER: "1", BRAWN_SESSION_ACTIVATION_MODE: "always_on", BRAWN_STRICT_DELEGATE: "1" },
    );
    assert.equal(editDecision, null);
  });

  it("parses stream-json events, model, telemetry, result, and orphan outcome", () => {
    const dir = makeTempDir("brawn-agy-test-");
    const stdoutPath = path.join(dir, "stdout.log");
    const lastMsgPath = path.join(dir, "last_message.md");
    fs.writeFileSync(stdoutPath, `${SAMPLE_AGY_STREAM}\n`, "utf8");

    assert.equal(stream_parser.extractModel(stdoutPath, "agy"), "gemini-4-neon-high");

    const snap = stream_parser.parseText(SAMPLE_AGY_STREAM);
    assert.equal(snap.session_id, "4709d303-c100-49f6-a43c-482d8dd9af74");
    assert.equal(snap.last_text, "com.stn3.brawn");
    assert.equal(snap.is_error, false);
    assert.ok(snap.steps.some((step: any) => step.kind === "tool_use" && step.label.includes("read_file")));

    const tele = telemetry.readTelemetry(stdoutPath, "agy");
    assert.equal(tele.has_data, true);
    assert.equal(tele.input_tokens, 15302 + 11074);
    assert.equal(tele.cached_input_tokens, 11074);
    assert.equal(tele.net_new_input_tokens, 15302);
    assert.equal(tele.output_tokens, 53);
    assert.equal(tele.total_tokens, 15302 + 11074 + 53);
    assert.equal(tele.tool_calls, 1);
    assert.equal(tele.turns, 1);
    assert.equal(tele.total_errors, 0);

    const extracted = extractAgyResult(stdoutPath, lastMsgPath);
    assert.equal(extracted.sessionId, "4709d303-c100-49f6-a43c-482d8dd9af74");
    assert.equal(extracted.failed, undefined);
    assert.equal(fs.readFileSync(lastMsgPath, "utf8"), "com.stn3.brawn");

    const outcome = inferOutcomeFromLog(dir, "agy", { persistSummary: false });
    assert.deepEqual(outcome, { status: "completed", exitCode: 0 });
  });

  it("flags semantic failure and treats truncated logs as interrupted", () => {
    const dir = makeTempDir("brawn-agy-fail-");
    const stdoutPath = path.join(dir, "stdout.log");
    const lastMsgPath = path.join(dir, "last_message.md");

    // 1) Truncated mid-turn log -> null (interrupted)
    fs.writeFileSync(
      stdoutPath,
      `${JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command" } })}\n`,
      "utf8",
    );
    assert.equal(inferOutcomeFromLog(dir, "agy", { persistSummary: false }), null);

    // 2) Terminal error result -> failed
    fs.writeFileSync(
      stdoutPath,
      `${JSON.stringify({ event: "result", result: { conversation_id: "c-err", status: "ERROR", error: "Quota exceeded" } })}\n`,
      "utf8",
    );
    const extracted = extractAgyResult(stdoutPath, lastMsgPath);
    assert.equal(extracted.sessionId, "c-err");
    assert.equal(extracted.failed, true);
    assert.equal(extracted.failureReason, "Quota exceeded");
    assert.deepEqual(inferOutcomeFromLog(dir, "agy", { persistSummary: false }), {
      status: "failed",
      exitCode: 1,
    });
  });
});
