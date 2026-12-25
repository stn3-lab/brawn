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
  resolveSpawnCommand,
  roundHalfEven,
  safeRealpath,
} from "../shared/utils";
import { JobManager } from "./manager";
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
import { dshAdapter } from "./executors/dsh";
import { inferOutcomeFromLog } from "../telemetry/outcome";
import { MODEL_SCAN_BYTES, extractModel, modelProvider, normalizeModelName, vendor } from "../telemetry/parsers/model";
import { orbState, orbStatusText, summarizeActivity } from "../telemetry/parsers/activity";
import { parseStdout, parseText } from "../telemetry/parsers/tracker";
import { unwrapCommand } from "../telemetry/parsers/commands";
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

  // Failed final includes readable error detail from prior error event, reason.message, or event.error.
  const withPriorError = classifyDshEvents([
    { type: "session", sessionId: "err-1" },
    { type: "error", message: "API key invalid\ncheck profile" },
    { type: "final", reason: { kind: "error" }, text: "" },
  ]);
  assert.equal(withPriorError.failed, true);
  assert.equal(withPriorError.failureReason, "final:error: API key invalid check profile");
  assert.equal(withPriorError.summary, "API key invalid\ncheck profile");

  const withReasonMessage = classifyDshEvents([
    { type: "session", sessionId: "err-2" },
    { type: "final", reason: { kind: "error", message: "HTTP 401 Unauthorized" } },
  ]);
  assert.equal(withReasonMessage.failed, true);
  assert.equal(withReasonMessage.failureReason, "final:error: HTTP 401 Unauthorized");
  assert.equal(withReasonMessage.summary, "HTTP 401 Unauthorized");

  const withEventError = classifyDshEvents([
    { type: "session", sessionId: "err-3" },
    { type: "final", is_error: true, error: { message: "Provider 503 overloaded" } },
  ]);
  assert.equal(withEventError.failed, true);
  assert.equal(withEventError.failureReason, "final:is_error: Provider 503 overloaded");

  const longError = "E".repeat(400);
  const boundedError = classifyDshEvents([
    { type: "error", text: longError },
    { type: "final", reason: { kind: "error" } },
  ]);
  assert.equal(boundedError.failed, true);
  assert.match(String(boundedError.failureReason), /^final:error: E+\.\.\.$/);
  assert.ok(String(boundedError.failureReason).length <= "final:error: ".length + 240);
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

test("readDshProfileAgentDefaultModel reads only non-secret agent-default-model within 128KB", () => {
  const home = tmpDir("brawn-dsh-profile-");
  try {
    const desktopDir = path.join(home, ".dsh", "profiles", "desktop");
    const headlessDir = path.join(home, ".dsh", "profiles", "headless");
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.mkdirSync(headlessDir, { recursive: true });

    fs.writeFileSync(path.join(headlessDir, "cordis.patch.yml"), "[]\n", "utf8");
    fs.writeFileSync(
      path.join(desktopDir, ".credentials.yaml"),
      "deepseek-account:\n  token: super-secret-token\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    apiKey: sk-must-never-be-read",
        "- id: agent-default-model",
        "  config:",
        "    provider: deepseek-account",
        "    model: deepseek-flash",
        "    reasoningEffort: high",
        "    apiKey: sk-must-be-ignored",
        "",
      ].join("\n"),
      "utf8",
    );

    assert.equal(
      dsh.readDshProfileAgentDefaultModel("headless", { homeDir: home, env: { HOME: home } }),
      null,
    );
    assert.deepEqual(
      dsh.readDshProfileAgentDefaultModel("desktop", { homeDir: home, env: { HOME: home } }),
      {
        provider: "deepseek-account",
        model: "deepseek-flash",
        reasoningEffort: "high",
      },
    );

    // Oversized (>128KB) files are skipped safely.
    const hugeDir = path.join(home, ".dsh", "profiles", "huge");
    fs.mkdirSync(hugeDir, { recursive: true });
    fs.writeFileSync(
      path.join(hugeDir, "cordis.patch.yml"),
      `- id: agent-default-model\n  config:\n    provider: deepseek-account\n    model: deepseek-flash\n# ${"x".repeat(130 * 1024)}\n`,
      "utf8",
    );
    assert.equal(
      dsh.readDshProfileAgentDefaultModel("huge", { homeDir: home, env: { HOME: home } }),
      null,
    );
  } finally {
    cleanup(home);
  }
});

test("readDshProfileModelCapabilities reads only the selected model's effort keys", () => {
  const home = tmpDir("brawn-dsh-model-capabilities-");
  try {
    const profileDir = path.join(home, ".dsh", "profiles", "headless");
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      magpie:",
        "        apiKey: sk-must-never-be-returned",
        "        models:",
        "          - id: auto/deepseek-v4.1-flash",
        "            reasoningEfforts:",
        "              low: low",
        "              high: high",
        "              max: max",
        "          - id: opencode-go/minimax",
        "            reasoningEfforts:",
        "              medium: medium",
        "",
      ].join("\n"),
      "utf8",
    );
    assert.deepEqual(
      dsh.readDshProfileModelCapabilities("headless", "auto/deepseek-v4.1-flash", {
        homeDir: home,
        env: { HOME: home },
      }),
      { reasoningEfforts: ["low", "high", "max"] },
    );
    assert.equal(
      JSON.stringify(
        dsh.readDshProfileModelCapabilities("headless", "auto/deepseek-v4.1-flash", {
          homeDir: home,
          env: { HOME: home },
        }),
      ).includes("sk-must-never-be-returned"),
      false,
    );
  } finally {
    cleanup(home);
  }
});

test("effort-only dsh overrides merge the selected profile provider/model or skip cleanly", () => {
  const root = tmpDir("brawn-dsh-effort-anchor-");
  try {
    const home = path.join(root, "home");
    const profileDir = path.join(home, ".dsh", "profiles", "headless");
    fs.mkdirSync(profileDir, { recursive: true });
    const env = {
      HOME: home,
      BRAWN_DSH_BIN: process.execPath,
      BRAWN_DSH_PROFILE: "headless",
    };

    const emptyJob = path.join(root, "empty");
    fs.mkdirSync(emptyJob, { recursive: true });
    const [emptyCmd] = dshAdapter.buildCommand({
      prompt: "run",
      effectiveCwd: emptyJob,
      mode: "read_only",
      lastMsgPath: path.join(emptyJob, "last_message.md"),
      env,
      reasoningEffort: "low",
    });
    assert.equal(emptyCmd.includes("--patch"), false);
    assert.equal(fs.existsSync(path.join(emptyJob, "dsh-model-patch.yml")), false);

    fs.writeFileSync(
      path.join(profileDir, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-chat\n",
      "utf8",
    );
    const anchoredJob = path.join(root, "anchored");
    fs.mkdirSync(anchoredJob, { recursive: true });
    const [anchoredCmd] = dshAdapter.buildCommand({
      prompt: "run",
      effectiveCwd: anchoredJob,
      mode: "read_only",
      lastMsgPath: path.join(anchoredJob, "last_message.md"),
      env,
      reasoningEffort: "low",
    });
    const patchIdx = anchoredCmd.indexOf("--patch");
    assert.ok(patchIdx > 0);
    assert.equal(
      fs.readFileSync(anchoredCmd[patchIdx + 1], "utf8"),
      [
        "- id: agent-default-model",
        "  config:",
        '    provider: "deepseek-official"',
        '    model: "deepseek-chat"',
        '    reasoningEffort: "low"',
        "",
      ].join("\n"),
    );
  } finally {
    cleanup(root);
  }
});

test("dshAdapter.buildCommand never inherits desktop deepseek-account into headless", () => {
  const root = tmpDir("brawn-dsh-no-inherit-");
  try {
    const home = path.join(root, "home");
    const desktopDir = path.join(home, ".dsh", "profiles", "desktop");
    const headlessDir = path.join(home, ".dsh", "profiles", "headless");
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.mkdirSync(headlessDir, { recursive: true });
    fs.writeFileSync(path.join(headlessDir, "cordis.patch.yml"), "[]\n", "utf8");
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      [
        "- id: agent-default-model",
        "  config:",
        "    provider: deepseek-account",
        "    model: deepseek-flash",
        "    reasoningEffort: high",
        "",
      ].join("\n"),
      "utf8",
    );

    const baseEnv = { HOME: home, BRAWN_DSH_BIN: process.execPath };

    // 1. Omitted model & inherit effort -> no synthetic patch; desktop deepseek-account is NOT injected.
    const job1 = path.join(root, "job1");
    fs.mkdirSync(job1, { recursive: true });
    const [cmd1] = dshAdapter.buildCommand({
      prompt: "task 1",
      effectiveCwd: job1,
      mode: "read_only",
      lastMsgPath: path.join(job1, "last_message.md"),
      env: baseEnv,
      reasoningEffort: "inherit",
    });
    assert.equal(cmd1.includes("--patch"), false);
    assert.equal(fs.existsSync(path.join(job1, "dsh-model-patch.yml")), false);

    // 2. No profile model/provider is available -> skip the effort-only patch
    // rather than writing an invalid dsh overlay.
    const job2 = path.join(root, "job2");
    fs.mkdirSync(job2, { recursive: true });
    const [cmd2] = dshAdapter.buildCommand({
      prompt: "task 2",
      effectiveCwd: job2,
      mode: "read_only",
      lastMsgPath: path.join(job2, "last_message.md"),
      env: baseEnv,
      reasoningEffort: "low",
    });
    assert.equal(cmd2.includes("--patch"), false);
    assert.equal(fs.existsSync(path.join(job2, "dsh-model-patch.yml")), false);

    // 3. Bare model without provider:: has no selected-profile provider yet,
    // so it does not inject desktop's deepseek-account.
    const job3 = path.join(root, "job3");
    fs.mkdirSync(job3, { recursive: true });
    const [cmd3] = dshAdapter.buildCommand({
      prompt: "task 3",
      effectiveCwd: job3,
      mode: "read_only",
      lastMsgPath: path.join(job3, "last_message.md"),
      env: baseEnv,
      model: "deepseek-reasoner",
      reasoningEffort: "inherit",
    });
    const patch3Idx = cmd3.indexOf("--patch");
    assert.ok(patch3Idx > 0);
    assert.equal(
      fs.readFileSync(cmd3[patch3Idx + 1], "utf8"),
      [
        "- id: agent-default-model",
        "  config:",
        '    model: "deepseek-reasoner"',
        "",
      ].join("\n"),
    );

    // 4. Explicit provider::model keeps its own provider.
    const job4 = path.join(root, "job4");
    fs.mkdirSync(job4, { recursive: true });
    const [cmd4] = dshAdapter.buildCommand({
      prompt: "task 4",
      effectiveCwd: job4,
      mode: "read_only",
      lastMsgPath: path.join(job4, "last_message.md"),
      env: baseEnv,
      model: "magpie::auto/deepseek-v4.1-flash",
    });
    const patch4Idx = cmd4.indexOf("--patch");
    assert.ok(patch4Idx > 0);
    assert.equal(
      fs.readFileSync(cmd4[patch4Idx + 1], "utf8"),
      [
        "- id: agent-default-model",
        "  config:",
        '    provider: "magpie"',
        '    model: "auto/deepseek-v4.1-flash"',
        "",
      ].join("\n"),
    );

    // 5. BRAWN_DSH_PATCH is passed straight through without synthetic desktop patches.
    const job5 = path.join(root, "job5");
    fs.mkdirSync(job5, { recursive: true });
    const [cmd5] = dshAdapter.buildCommand({
      prompt: "task 5",
      effectiveCwd: job5,
      mode: "read_only",
      lastMsgPath: path.join(job5, "last_message.md"),
      env: { ...baseEnv, BRAWN_DSH_PATCH: "/tmp/custom-patch.yml" },
    });
    assert.equal(cmd5.filter((arg) => arg === "--patch").length, 1);
    assert.equal(cmd5[cmd5.indexOf("--patch") + 1], "/tmp/custom-patch.yml");
    assert.equal(fs.existsSync(path.join(job5, "dsh-model-patch.yml")), false);

    // 6. Omitted model/effort leaves the configured headless profile
    // untouched and never injects desktop's deepseek-account.
    fs.writeFileSync(
      path.join(headlessDir, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-chat\n",
      "utf8",
    );
    const job6 = path.join(root, "job6");
    fs.mkdirSync(job6, { recursive: true });
    const [cmd6] = dshAdapter.buildCommand({
      prompt: "task 6",
      effectiveCwd: job6,
      mode: "read_only",
      lastMsgPath: path.join(job6, "last_message.md"),
      env: baseEnv,
    });
    assert.equal(cmd6.includes("--patch"), false);
    assert.equal(fs.existsSync(path.join(job6, "dsh-model-patch.yml")), false);

    // 7. Effort-only override anchors on the selected profile's provider/model.
    const job7 = path.join(root, "job7");
    fs.mkdirSync(job7, { recursive: true });
    const [cmd7] = dshAdapter.buildCommand({
      prompt: "task 7",
      effectiveCwd: job7,
      mode: "read_only",
      lastMsgPath: path.join(job7, "last_message.md"),
      env: baseEnv,
      reasoningEffort: "low",
    });
    const patch7Idx = cmd7.indexOf("--patch");
    assert.ok(patch7Idx > 0);
    assert.equal(
      fs.readFileSync(cmd7[patch7Idx + 1], "utf8"),
      [
        "- id: agent-default-model",
        "  config:",
        '    provider: "deepseek-official"',
        '    model: "deepseek-chat"',
        '    reasoningEffort: "low"',
        "",
      ].join("\n"),
    );

    // 8. A bare model also inherits the selected profile's provider.
    const job8 = path.join(root, "job8");
    fs.mkdirSync(job8, { recursive: true });
    const [cmd8] = dshAdapter.buildCommand({
      prompt: "task 8",
      effectiveCwd: job8,
      mode: "read_only",
      lastMsgPath: path.join(job8, "last_message.md"),
      env: baseEnv,
      model: "deepseek-reasoner",
    });
    const patch8Idx = cmd8.indexOf("--patch");
    assert.ok(patch8Idx > 0);
    assert.equal(
      fs.readFileSync(cmd8[patch8Idx + 1], "utf8"),
      [
        "- id: agent-default-model",
        "  config:",
        '    provider: "deepseek-official"',
        '    model: "deepseek-reasoner"',
        "",
      ].join("\n"),
    );
  } finally {
    cleanup(root);
  }
});

test("inspectDshReadiness detects env, headless config, credentials keys, desktop_account_only, and oversized safety without secret leakage", () => {
  const root = tmpDir("brawn-dsh-readiness-");
  try {
    const emptyHome = path.join(root, "empty");
    fs.mkdirSync(emptyHome, { recursive: true });

    // 1. Nothing configured -> needs_setup + missing_api_key.
    assert.deepEqual(
      dsh.inspectDshReadiness({ homeDir: emptyHome, env: { HOME: emptyHome } }),
      { status: "needs_setup", reason: "missing_api_key" },
    );

    // 2. Ready via DEEPSEEK_API_KEY env (and never leaks secret value).
    const secretVal = "sk-super-secret-value-999";
    const envReady = dsh.inspectDshReadiness({
      homeDir: emptyHome,
      env: { HOME: emptyHome, DEEPSEEK_API_KEY: secretVal },
    });
    assert.deepEqual(envReady, { status: "ready", reason: null });
    assert.equal(JSON.stringify(envReady).includes(secretVal), false);

    // 3. Ready via BRAWN_DSH_PATCH env.
    assert.deepEqual(
      dsh.inspectDshReadiness({
        homeDir: emptyHome,
        env: { HOME: emptyHome, BRAWN_DSH_PATCH: "/tmp/my-patch.yml" },
      }),
      { status: "ready", reason: null },
    );

    // 4. Desktop account only (desktop cordis.patch.yml + empty headless + deepseek-account creds).
    const desktopOnlyHome = path.join(root, "desktop-only");
    const desktopDir = path.join(desktopOnlyHome, ".dsh", "profiles", "desktop");
    const headlessDir = path.join(desktopOnlyHome, ".dsh", "profiles", "headless");
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.mkdirSync(headlessDir, { recursive: true });
    fs.writeFileSync(path.join(headlessDir, "cordis.patch.yml"), "[]\n", "utf8");
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek-account\n    model: deepseek-flash\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(desktopOnlyHome, ".dsh", ".credentials.yaml"),
      `deepseek-account:\n  accessToken: ${secretVal}\nopenai:\n  apiKey: ""\n`,
      "utf8",
    );
    const desktopOnly = dsh.inspectDshReadiness({
      homeDir: desktopOnlyHome,
      env: { HOME: desktopOnlyHome },
    });
    assert.deepEqual(desktopOnly, {
      status: "needs_setup",
      reason: "desktop_account_only",
    });
    assert.equal(JSON.stringify(desktopOnly).includes(secretVal), false);

    // 5. Adding a non-empty non-deepseek-account provider entry in .credentials.yaml marks ready without leaking values.
    fs.writeFileSync(
      path.join(desktopOnlyHome, ".dsh", ".credentials.yaml"),
      `deepseek-account:\n  accessToken: ${secretVal}\ndeepseek:\n  apiKey: ${secretVal}\n`,
      "utf8",
    );
    const credsReady = dsh.inspectDshReadiness({
      homeDir: desktopOnlyHome,
      env: { HOME: desktopOnlyHome },
    });
    assert.deepEqual(credsReady, { status: "ready", reason: null });
    assert.equal(JSON.stringify(credsReady).includes(secretVal), false);

    // 6. Ready via headless cordis.patch.yml with non-deepseek-account provider.
    const headlessHome = path.join(root, "headless-ready");
    const hDir = path.join(headlessHome, ".dsh", "profiles", "headless");
    fs.mkdirSync(hDir, { recursive: true });
    fs.writeFileSync(
      path.join(hDir, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: magpie\n    model: deepseek-chat\n",
      "utf8",
    );
    assert.deepEqual(
      dsh.inspectDshReadiness({ homeDir: headlessHome, env: { HOME: headlessHome } }),
      { status: "ready", reason: null },
    );

    // 7. Headless explicitly configured with deepseek-account is still desktop_account_only.
    fs.writeFileSync(
      path.join(hDir, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek-account\n    model: deepseek-chat\n",
      "utf8",
    );
    assert.deepEqual(
      dsh.inspectDshReadiness({ homeDir: headlessHome, env: { HOME: headlessHome } }),
      { status: "needs_setup", reason: "desktop_account_only" },
    );

    // 8. Oversized (>128 KB) .credentials.yaml is safely skipped.
    const hugeHome = path.join(root, "huge");
    fs.mkdirSync(path.join(hugeHome, ".dsh"), { recursive: true });
    fs.writeFileSync(
      path.join(hugeHome, ".dsh", ".credentials.yaml"),
      `deepseek:\n  apiKey: ${secretVal}\n# ${"x".repeat(130 * 1024)}\n`,
      "utf8",
    );
    assert.deepEqual(
      dsh.inspectDshReadiness({ homeDir: hugeHome, env: { HOME: hugeHome } }),
      { status: "needs_setup", reason: "missing_api_key" },
    );

    // 9. hasDshTuiProfile reflects profiles/tui presence.
    assert.equal(dsh.hasDshTuiProfile({ homeDir: emptyHome, env: { HOME: emptyHome } }), false);
    fs.mkdirSync(path.join(emptyHome, ".dsh", "profiles", "tui"), { recursive: true });
    assert.equal(dsh.hasDshTuiProfile({ homeDir: emptyHome, env: { HOME: emptyHome } }), true);
  } finally {
    cleanup(root);
  }
});

test("classifyDshEvents preserves MISSING_CREDENTIAL and DeepSeek account provider error details", () => {
  const accountErr = classifyDshEvents([
    { type: "session", sessionId: "acc-1" },
    {
      type: "error",
      code: "MISSING_CREDENTIAL",
      message: "Sign in to DeepSeek to use the account provider",
    },
    { type: "final", reason: { kind: "error" } },
  ]);
  assert.equal(accountErr.failed, true);
  assert.match(
    String(accountErr.failureReason),
    /Sign in to DeepSeek to use the account provider/,
  );
  assert.match(accountErr.summary, /Sign in to DeepSeek to use the account provider/);

  const codeOnly = classifyDshEvents([
    { type: "session", sessionId: "acc-2" },
    { type: "error", code: "MISSING_CREDENTIAL" },
    { type: "final", reason: { kind: "error" } },
  ]);
  assert.equal(codeOnly.failed, true);
  assert.equal(codeOnly.failureReason, "final:error: MISSING_CREDENTIAL");
  assert.equal(codeOnly.summary, "MISSING_CREDENTIAL");
});

test("dshAdapter.buildResumeCommand emits --session-id, writes model patch, and unwraps Windows .cmd shim", () => {
  const root = tmpDir("brawn-dsh-resume-cmd-");
  try {
    const jobDir = path.join(root, "job-resume");
    fs.mkdirSync(jobDir, { recursive: true });
    const shimDir = path.join(root, "bin");
    fs.mkdirSync(shimDir, { recursive: true });
    const entryJs = path.join(shimDir, "dsh-cli.mjs");
    const cmdShim = path.join(shimDir, "dsh.cmd");
    fs.writeFileSync(entryJs, "console.log('ok');\n", "utf8");
    fs.writeFileSync(
      cmdShim,
      [
        "@ECHO off",
        'IF EXIST "%~dp0\\node.exe" (',
        '  SET "_prog=%~dp0\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        ")",
        '"%_prog%" "%~dp0\\dsh-cli.mjs" %*',
        "",
      ].join("\r\n"),
      "utf8",
    );

    const [cmd, stdinText] = dshAdapter.buildResumeCommand(
      {
        prompt: "Continue fixing the tests",
        effectiveCwd: root,
        mode: "read_only",
        lastMsgPath: path.join(jobDir, "last_message.md"),
        model: "magpie::deepseek-reasoner",
        reasoningEffort: "high",
        env: { HOME: root, BRAWN_DSH_BIN: process.execPath },
      },
      "sess-resume-42",
    );

    assert.equal(stdinText, "Continue fixing the tests");
    const sessionIdx = cmd.indexOf("--session-id");
    assert.ok(sessionIdx > 0, `expected --session-id in ${JSON.stringify(cmd)}`);
    assert.equal(cmd[sessionIdx + 1], "sess-resume-42");

    const patchIdx = cmd.indexOf("--patch");
    assert.ok(patchIdx > 0, `expected --patch in ${JSON.stringify(cmd)}`);
    assert.equal(
      fs.readFileSync(cmd[patchIdx + 1], "utf8"),
      [
        "- id: agent-default-model",
        "  config:",
        '    provider: "magpie"',
        '    model: "deepseek-reasoner"',
        '    reasoningEffort: "high"',
        "",
      ].join("\n"),
    );

    // Windows npm .cmd shim resolution unwraps cleanly via resolveSpawnCommand with shell: false.
    const winResolved = resolveSpawnCommand(cmdShim, cmd.slice(1), "win32", { HOME: root });
    assert.equal(winResolved.shell, false);
    assert.equal(winResolved.command, process.execPath);
    assert.equal(winResolved.args[0], entryJs);
    assert.ok(winResolved.args.includes("--session-id"));
    assert.ok(winResolved.args.includes("sess-resume-42"));
  } finally {
    cleanup(root);
  }
});

test("JobManager end-to-end dsh dispatch -> stream -> resume_task -> completion with fake Node dsh binary", async () => {
  const root = tmpDir("brawn-dsh-e2e-");
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    const binDir = path.join(root, "bin");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const callsLog = path.join(root, "calls.jsonl");
    const fakeScript = path.join(binDir, "fake-dsh.cjs");
    fs.writeFileSync(
      fakeScript,
      [
        '"use strict";',
        'const fs = require("node:fs");',
        `const callsLog = ${JSON.stringify(callsLog)};`,
        'const args = process.argv.slice(2);',
        'if (args.includes("--version")) { console.log("dsh 0.2.2-rc.5"); process.exit(0); }',
        'let prompt = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (c) => { prompt += c; });',
        'process.stdin.on("end", () => {',
        '  const sidIdx = args.indexOf("--session-id");',
        '  const resumedSid = sidIdx >= 0 ? args[sidIdx + 1] : null;',
        '  const sessionId = resumedSid || "dsh-sess-e2e-1";',
        '  fs.appendFileSync(callsLog, JSON.stringify({ args, prompt: prompt.trim(), sessionId }) + "\\n");',
        '  const text = resumedSid ? "Resumed turn complete." : "Initial turn complete.";',
        '  const events = [',
        '    { type: "session", sessionId, cwd: process.cwd() },',
        '    { type: "status", phase: "turn_start", turn: 1 },',
        '    { type: "text", text },',
        '    { type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } },',
        '    { type: "final", sessionId, reason: { kind: "completed" }, text },',
        '  ];',
        '  for (const ev of events) process.stdout.write(JSON.stringify(ev) + "\\n");',
        '});',
      ].join("\n"),
      "utf8",
    );

    let fakeBin: string;
    if (process.platform === "win32") {
      fakeBin = path.join(binDir, "dsh.cmd");
      fs.writeFileSync(
        fakeBin,
        [
          "@ECHO off",
          'SET "_prog=node"',
          '"%_prog%" "%~dp0\\fake-dsh.cjs" %*',
          "",
        ].join("\r\n"),
        "utf8",
      );
    } else {
      fakeBin = path.join(binDir, "dsh");
      fs.writeFileSync(
        fakeBin,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeScript)} "$@"\n`,
        { mode: 0o755 },
      );
      fs.chmodSync(fakeBin, 0o755);
    }

    const headlessDir = path.join(root, ".dsh", "profiles", "headless");
    fs.mkdirSync(headlessDir, { recursive: true });
    fs.writeFileSync(
      path.join(headlessDir, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-chat\n",
      "utf8",
    );

    const manager = new JobManager(stateDir, {
      env: {
        ...process.env,
        HOME: root,
        BRAWN_DSH_BIN: fakeBin,
        DEEPSEEK_API_KEY: "test-key",
      },
      probeCapabilities: () => ({
        dsh: true,
        claude: false,
        codex: false,
        agy: false,
        agentapi: false,
      }),
    });

    const first = await manager.dispatchTask({
      executor: "dsh",
      prompt: "First pass",
      cwd: projectDir,
      role: "explorer",
      reasoningEffort: "high",
    });
    const [firstStatus] = await manager.waitOrPoll([String(first.job_id)], 10, 25);
    assert.equal(firstStatus.status, "completed");
    assert.equal(firstStatus.session_id, "dsh-sess-e2e-1");
    assert.equal(manager.loadMeta(String(first.job_id)).reasoning_effort, "high");
    assert.match(String(firstStatus.summary), /Initial turn complete/);

    const resumed = await manager.resumeTask({
      jobId: String(first.job_id),
      prompt: "Second pass",
    });
    const [resumedStatus] = await manager.waitOrPoll([String(resumed.job_id)], 10, 25);
    assert.equal(resumedStatus.status, "completed");
    assert.equal(resumedStatus.session_id, "dsh-sess-e2e-1");
    assert.equal(manager.loadMeta(String(resumed.job_id)).reasoning_effort, "high");
    assert.match(String(resumedStatus.summary), /Resumed turn complete/);

    const recordedCalls = fs
      .readFileSync(callsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(recordedCalls.length, 2);
    assert.equal(recordedCalls[0].args.includes("--session-id"), false);
    assert.ok(recordedCalls[1].args.includes("--session-id"));
    assert.equal(
      recordedCalls[1].args[recordedCalls[1].args.indexOf("--session-id") + 1],
      "dsh-sess-e2e-1",
    );
    const resumedPatchIdx = recordedCalls[1].args.indexOf("--patch");
    assert.ok(resumedPatchIdx > 0, "resumed dsh job must preserve --patch for reasoningEffort");
    assert.match(
      fs.readFileSync(recordedCalls[1].args[resumedPatchIdx + 1], "utf8"),
      /reasoningEffort:\s*"high"/,
    );
  } finally {
    cleanup(root);
  }
});

test("dshAdapter skips sync resolveGitCommonDir when gitCommonDir is pre-resolved", () => {
  const root = tmpDir("brawn-dsh-gitdir-");
  try {
    const commonDir = path.join(root, "shared-git");
    const lastMsg = path.join(root, "last_message.md");
    const env = { ...process.env, PATH: "" };

    // Passing pre-resolved gitCommonDir string emits --add-dir without invoking git.
    const [withCommon] = dshAdapter.buildCommand({
      prompt: "edit",
      effectiveCwd: root,
      mode: "workspace_write",
      lastMsgPath: lastMsg,
      env,
      gitCommonDir: commonDir,
    });
    assert.ok(withCommon.includes("--add-dir"));
    assert.equal(withCommon[withCommon.indexOf("--add-dir") + 1], commonDir);

    // Passing pre-resolved null suppresses --add-dir and skips sync git lookup.
    const [withNull] = dshAdapter.buildCommand({
      prompt: "edit",
      effectiveCwd: root,
      mode: "workspace_write",
      lastMsgPath: lastMsg,
      env,
      gitCommonDir: null,
    });
    assert.equal(withNull.includes("--add-dir"), false);
  } finally {
    cleanup(root);
  }
});
})();
