import { test } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  atomicWriteJson,
  fileStatSig,
  formatCommaInt,
  formatLocalIso,
  isPidAlive,
  parseIsoTimestamp,
  roundHalfEven,
  safeRealpath,
  shlexSplit,
} from "../shared/utils";
import {
  applyWorktreeToRepo,
  createWorktree,
  getDiffSummary,
  invalidateDiffCache,
  removeWorktree,
} from "./git_ops";
import * as dsh from "./dsh";
import {
  classifyDshEvents,
  scanDshResult,
} from "./dsh";
import { inferOutcomeFromLog } from "../telemetry/outcome";
import {
  MODEL_SCAN_BYTES,
  extractModel,
  modelProvider,
  normalizeModelName,
  orbState,
  orbStatusText,
  parseStdout,
  parseText,
  summarizeActivity,
  unwrapCommand,
  vendor,
} from "../telemetry/stream_parser";
import {
  cleanup,
  initRepo,
} from "../../tests/helpers/serverHarness";
import { jsonl } from "../../tests/helpers/fakeCli";

(() => {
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

test("dsh jsonl tracks session, status, tools, text, and final", () => {
  const raw = jsonl(
    { type: "session", sessionId: "session-123", cwd: "/tmp/project" },
    { type: "status", phase: "turn_start", turn: 1 },
    { type: "status", phase: "step_start", turn: 1, step: 1 },
    { type: "thinking", text: "Inspecting the repository" },
    { type: "tool_call", callId: "call-1", tool: "bash", input: { command: "pytest -q" } },
    { type: "tool_result", callId: "call-1", status: "completed", result: "2 passed\n" },
    { type: "tool_call", callId: "call-2", tool: "bash", input: { command: "false" } },
    { type: "tool_result", callId: "call-2", status: "completed", result: "[exit code: 1]\n" },
    { type: "text", text: "Implemented the fix." },
    { type: "status", phase: "step_end", turn: 1, step: 1, usage: { inputTokens: 57, outputTokens: 56, totalTokens: 6001, cacheReadTokens: 5888 } },
    { type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } },
    { type: "final", sessionId: "session-123", reason: { kind: "completed" }, text: "Implemented the fix." },
  );
  const snapshot = parseText(raw);

  assert.equal(snapshot.session_id, "session-123");
  assert.equal(snapshot.last_event, "final");
  assert.equal(snapshot.last_text, "Implemented the fix.");
  assert.equal(snapshot.is_error, false);
  const tools = snapshot.steps.filter((step) => step.kind === "tool_use");
  assert.equal(tools.length, 2);
  assert.equal(tools[0].status, "completed");
  assert.equal(tools[1].status, "failed");
  assert.ok(tools[0].detail.includes("2 passed"));
  assert.ok(snapshot.steps.some((step) => step.kind === "thinking"));
  assert.ok(snapshot.steps.some((step) => step.kind === "text"));
  assert.ok(snapshot.steps.some((step) => step.kind === "result"));
});

test("dsh failed final reason and error status set is_error", () => {
  const failedFinal = parseText(
    jsonl(
      { type: "session", sessionId: "session-fail", cwd: "/tmp/project" },
      { type: "status", phase: "turn_end", turn: 1, reason: { kind: "error" } },
      { type: "final", sessionId: "session-fail", reason: { kind: "error" }, text: "Failed." },
    ),
  );
  assert.equal(failedFinal.is_error, true);
  assert.equal(failedFinal.steps[failedFinal.steps.length - 1].status, "failed");

  const failedTool = parseText(
    jsonl(
      { type: "tool_call", callId: "c-err", tool: "shell", input: { command: "npm test" } },
      { type: "tool_result", callId: "c-err", status: "failed", isError: true, result: "boom" },
    ),
  );
  assert.equal(failedTool.steps.find((step) => step.kind === "tool_use")?.status, "failed");

  const failedBySecondaryFlag = parseText(
    jsonl(
      { type: "tool_call", callId: "c-flag", tool: "shell", input: { command: "npm test" } },
      {
        type: "tool_result",
        callId: "c-flag",
        status: "completed",
        isError: false,
        is_error: true,
        result: "boom",
      },
    ),
  );
  assert.equal(
    failedBySecondaryFlag.steps.find((step) => step.kind === "tool_use")?.status,
    "failed",
  );
});

test("classifyDshEvents separates semantic failures from recovered tool errors", () => {
  const recovered = classifyDshEvents([
    { type: "session", sessionId: "rec" },
    { type: "tool_call", callId: "c1", tool: "bash", input: { command: "npm test" } },
    { type: "tool_result", callId: "c1", status: "completed", result: "[exit code: 1]\n" },
    { type: "text", text: "Fixed it." },
    { type: "status", phase: "turn_end", reason: { kind: "completed" } },
    { type: "final", reason: { kind: "completed" }, text: "Fixed it." },
  ]);
  assert.equal(recovered.failed, false);
  assert.equal(recovered.failureReason, null);
  assert.equal(recovered.summary, "Fixed it.");

  const failedFinal = classifyDshEvents([
    { type: "session", sessionId: "bad" },
    { type: "status", phase: "turn_end", reason: { kind: "completed" } },
    { type: "final", reason: { kind: "error" }, text: "Boom" },
  ]);
  assert.equal(failedFinal.failed, true);
  assert.match(String(failedFinal.failureReason), /final:error/);

  const denied = classifyDshEvents([
    { type: "session", sessionId: "denied" },
    { type: "tool_result", callId: "r", status: "completed", result: "AUTO_REVIEW_DENIED: policy" },
    { type: "final", reason: { kind: "completed" }, text: "done?" },
  ]);
  assert.equal(denied.failed, true);
  assert.equal(denied.failureReason, "AUTO_REVIEW_DENIED");

  // The marker inside ordinary output (tests/source dumps) is not a verdict.
  const markerInOutput = classifyDshEvents([
    { type: "session", sessionId: "marker" },
    {
      type: "tool_result",
      callId: "tests",
      status: "completed",
      result: "$ npm test\nassert AUTO_REVIEW_DENIED appears in a fixture\n42 tests passed",
    },
    { type: "final", reason: { kind: "completed" }, text: "green" },
  ]);
  assert.equal(markerInOutput.failed, false);
  assert.equal(markerInOutput.failureReason, null);

  // Structured review verdicts still fail.
  const structuredDenied = classifyDshEvents([
    { type: "tool_result", callId: "r", review: { decision: "denied" }, result: "rejected" },
    { type: "final", reason: { kind: "completed" }, text: "done" },
  ]);
  assert.equal(structuredDenied.failed, true);
  assert.equal(structuredDenied.failureReason, "AUTO_REVIEW_DENIED");
  const statusDenied = classifyDshEvents([
    { type: "tool_result", callId: "r", status: "denied", result: "rejected" },
  ]);
  assert.equal(statusDenied.failed, true);
  assert.equal(statusDenied.failureReason, "AUTO_REVIEW_DENIED");

  // A failed terminal final followed by a clean one must not be reset.
  const sticky = classifyDshEvents([
    { type: "final", reason: { kind: "error" }, text: "first" },
    { type: "final", reason: { kind: "completed" }, text: "second" },
  ]);
  assert.equal(sticky.failed, true);
});

test("scanDshResult reads bounded head and tail on multi-MB logs", () => {
  const dir = tmpDir();
  try {
    const target = path.join(dir, "stdout.log");
    const sessionLine = JSON.stringify({ type: "session", sessionId: "session-big" });
    const padding = Array.from({ length: 4000 }, (_, index) =>
      JSON.stringify({ type: "thinking", text: `pad-${index}-${"x".repeat(900)}` }),
    ).join("\n");
    const tailLines = jsonl(
      { type: "tool_call", callId: "c1", tool: "bash", input: { command: "npm test" } },
      { type: "tool_result", callId: "c1", status: "completed", result: "[exit code: 1]" },
      { type: "status", phase: "turn_end", reason: { kind: "error" } },
      { type: "final", reason: { kind: "error" }, text: "final failure text" },
    );
    fs.writeFileSync(target, `${sessionLine}\n${padding}\n${tailLines}\n`, "utf8");
    assert.ok(fs.statSync(target).size > 3 * 1024 * 1024);

    const result = scanDshResult(target);
    assert.equal(result.sessionId, "session-big");
    assert.equal(result.summary, "final failure text");
    assert.equal(result.failed, true);
    assert.match(String(result.failureReason), /final:error/);
  } finally {
    cleanup(dir);
  }
});

test("resolveDshBin discovers Windows DeepSeek Harness bundle candidates after PATH", () => {
  const baseEnv = {
    PATH: "C:\\Windows\\System32",
    USERPROFILE: "C:\\Users\\san-x",
    LOCALAPPDATA: "C:\\Users\\san-x\\AppData\\Local",
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    BRAWN_DISABLE_PATH_FALLBACKS: "1",
  };
  const bundleDirs = dsh.windowsDshBundleDirs(baseEnv, "C:\\Users\\san-x");
  assert.deepEqual(bundleDirs, [
    "C:\\Users\\san-x\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin",
    "C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin",
    "C:\\Program Files (x86)\\DeepSeek Harness\\resources\\runtime\\cli\\bin",
  ]);

  // 1. %LOCALAPPDATA%\Programs\DeepSeek Harness\...\dsh.cmd
  const localCmd = `${bundleDirs[0]}\\dsh.cmd`;
  assert.equal(
    dsh.resolveDshBin({
      env: baseEnv,
      platform: "win32",
      homeDir: "C:\\Users\\san-x",
      probe: (candidate) => candidate === localCmd,
    }),
    localCmd,
  );

  // 2. %ProgramFiles%\DeepSeek Harness\...\dsh.exe
  const pfExe = `${bundleDirs[1]}\\dsh.exe`;
  assert.equal(
    dsh.resolveDshBin({
      env: baseEnv,
      platform: "win32",
      homeDir: "C:\\Users\\san-x",
      probe: (candidate) => candidate === pfExe,
    }),
    pfExe,
  );

  // 3. %ProgramFiles(x86)%\DeepSeek Harness\...\dsh.bat
  const pf86Bat = `${bundleDirs[2]}\\dsh.bat`;
  assert.equal(
    dsh.resolveDshBin({
      env: baseEnv,
      platform: "win32",
      homeDir: "C:\\Users\\san-x",
      probe: (candidate) => candidate === pf86Bat,
    }),
    pf86Bat,
  );

  // 4. PATH still takes precedence over Windows bundle fallback.
  const onPath = "C:\\Windows\\System32\\dsh.cmd";
  assert.equal(
    dsh.resolveDshBin({
      env: baseEnv,
      platform: "win32",
      homeDir: "C:\\Users\\san-x",
      probe: (candidate) => candidate === onPath || candidate === localCmd,
    }),
    onPath,
  );
});
})();
