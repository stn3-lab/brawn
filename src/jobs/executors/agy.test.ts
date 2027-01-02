import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "vitest";

import { decide } from "../../guard/hook_guard";
import { inferOutcomeFromLog } from "../../telemetry/outcome";
import { extractModel } from "../../telemetry/parsers/model";
import { parseText } from "../../telemetry/parsers/tracker";
import * as telemetry from "../../telemetry/telemetry";
import { JobManager } from "../manager";
import { spawnWorker } from "../runner";
import { agyAdapter, extractAgyResult } from "./agy";
import { cleanAgyConversations } from "./agy_cleanup";
import {
  AGY_LOGGED_OUT_RE,
  DEFAULT_PREFLIGHT_CACHE_TTL_MS,
  DEFAULT_SPAWN_STAGGER_MS,
  invalidateAgyAuthCache,
  prepareAgySpawn,
  resetAgyPreflightState,
  type AgyAuthProbeResult,
} from "./agy_preflight";
import { buildCliCommand, getExecutorAdapter } from "./registry";
import { rmWithRetry } from "../../shared/utils";

const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  telemetry.clearCache();
  resetAgyPreflightState();
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()!;
    rmWithRetry(dir);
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
      "--no-server",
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
      "--no-server",
      "-p",
      "Task:\n-leading dash prompt",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--dangerously-skip-permissions",
      "--conversation",
      "conv-123",
    ]);

    // Dead-man `--print-timeout` is appended 15s after wall-clock when timeoutSec > 0
    // unless BRAWN_AGY_PRINT_TIMEOUT=0 disables it.
    const [timedCmd] = buildCliCommand(
      "agy",
      "Timed task",
      "/tmp/repo",
      "workspace_write",
      "/tmp/last.md",
      null,
      null,
      true,
      null,
      { PATH: "", BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      { timeoutSec: 120 },
    );
    assert.deepEqual(timedCmd.slice(-2), ["--print-timeout", "135s"]);

    const [disabledTimeoutCmd] = buildCliCommand(
      "agy",
      "Timed task",
      "/tmp/repo",
      "workspace_write",
      "/tmp/last.md",
      null,
      null,
      true,
      null,
      { PATH: "", BRAWN_DISABLE_PATH_FALLBACKS: "1", BRAWN_AGY_PRINT_TIMEOUT: "0" },
      { timeoutSec: 120 },
    );
    assert.equal(disabledTimeoutCmd.includes("--print-timeout"), false);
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

    assert.equal(extractModel(stdoutPath, "agy"), "gemini-4-neon-high");

    const snap = parseText(SAMPLE_AGY_STREAM);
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

  it("enriches extractAgyResult failureReason for auth timeout vs TLS vs logged-out", () => {
    const dir = makeTempDir("brawn-agy-auth-fail-");
    const stdoutPath = path.join(dir, "stdout.log");
    const stderrPath = path.join(dir, "stderr.log");
    const lastMsgPath = path.join(dir, "last_message.md");

    // 1) Generic `authentication failed or timed out` distinguishes transient TLS refresh vs logged out
    fs.writeFileSync(
      stdoutPath,
      `${JSON.stringify({
        event: "result",
        result: { conversation_id: "c-auth-1", status: "ERROR", error: "authentication failed or timed out" },
      })}\n`,
      "utf8",
    );
    const generic = extractAgyResult(stdoutPath, lastMsgPath);
    assert.equal(generic.failed, true);
    assert.match(generic.failureReason ?? "", /transient OAuth TLS refresh/i);
    assert.match(generic.failureReason ?? "", /logged-out/i);
    assert.match(generic.failureReason ?? "", /agy login --status/);

    // 2) Explicit TLS handshake timeout in stderr yields targeted TLS refresh diagnostic
    fs.writeFileSync(
      stderrPath,
      "Post https://oauth2.googleapis.com/token: net/http: TLS handshake timeout\n",
      "utf8",
    );
    fs.writeFileSync(
      stdoutPath,
      `${JSON.stringify({
        event: "result",
        result: { conversation_id: "c-auth-2", status: "ERROR", error: "auth timed out" },
      })}\n`,
      "utf8",
    );
    const tlsFail = extractAgyResult(stdoutPath, lastMsgPath);
    assert.equal(tlsFail.failed, true);
    assert.match(tlsFail.failureReason ?? "", /transient OAuth TLS\/network refresh/i);
    assert.match(tlsFail.failureReason ?? "", /agy login --status/);

    // 3) Empty stdout with plain-text auth timeout on stderr still classifies cleanly
    fs.writeFileSync(stdoutPath, "", "utf8");
    fs.writeFileSync(stderrPath, "Error: not signed in — auth timed out\n", "utf8");
    const loggedOutFail = extractAgyResult(stdoutPath, lastMsgPath);
    assert.equal(loggedOutFail.failed, true);
    assert.match(loggedOutFail.failureReason ?? "", /not signed in/i);
    assert.match(loggedOutFail.failureReason ?? "", /agy login --status/);
  });
});

describe("agy auth pre-flight & spawn stagger", () => {
  it("deduplicates 3 concurrent spawns to one login --status probe and staggers launches", async () => {
    let clockMs = 1_000;
    const sleepCalls: number[] = [];
    let probeCalls = 0;
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });

    const probe = async (): Promise<AgyAuthProbeResult> => {
      probeCalls += 1;
      await probeGate;
      return { exitCode: 0, stdout: "Signed in as dev@example.com\n", stderr: "" };
    };
    const sleep = async (ms: number): Promise<void> => {
      sleepCalls.push(ms);
      await new Promise<void>((resolve) => setImmediate(resolve));
      clockMs += ms;
    };
    const now = () => clockMs;

    const finishTimes: number[] = [];
    const env = { HOME: "/tmp/home-a" };
    const pending = [0, 1, 2].map(() =>
      prepareAgySpawn(
        { cmd: ["/usr/local/bin/agy", "-p", "hi"], env },
        { force: true, probe, now, sleep, staggerMs: 400, cacheTtlMs: 120_000 },
      ).then(() => {
        finishTimes.push(clockMs);
      }),
    );

    releaseProbe();
    await Promise.all(pending);

    assert.equal(probeCalls, 1);
    assert.deepEqual(sleepCalls, [400, 400]);
    assert.deepEqual(finishTimes, [1_000, 1_400, 1_800]);
  });

  it("caches a successful pre-flight within TTL and re-probes after expiry", async () => {
    let clockMs = 10_000;
    let probeCalls = 0;
    const probe = async (): Promise<AgyAuthProbeResult> => {
      probeCalls += 1;
      return { exitCode: 0, stdout: "Authenticated\n", stderr: "" };
    };
    const env = { HOME: "/tmp/home-ttl" };
    const opts = {
      force: true,
      probe,
      now: () => clockMs,
      sleep: async (ms: number) => {
        clockMs += ms;
      },
      cacheTtlMs: 120_000,
      staggerMs: 0,
    };

    await prepareAgySpawn({ cmd: ["agy", "-p", "first"], env }, opts);
    clockMs += 30_000;
    await prepareAgySpawn({ cmd: ["agy", "-p", "second"], env }, opts);
    assert.equal(probeCalls, 1);

    clockMs += 100_000;
    await prepareAgySpawn({ cmd: ["agy", "-p", "third"], env }, opts);
    assert.equal(probeCalls, 2);
  });

  it("uses a 5-min default cache TTL and invalidates cache on runtime auth failure", async () => {
    assert.equal(DEFAULT_PREFLIGHT_CACHE_TTL_MS, 300_000);
    assert.equal(DEFAULT_SPAWN_STAGGER_MS, 450);

    let clockMs = 1_000;
    let probeCalls = 0;
    const probe = async (): Promise<AgyAuthProbeResult> => {
      probeCalls += 1;
      return { exitCode: 0, stdout: "Authenticated\n", stderr: "" };
    };
    const env = { HOME: "/tmp/home-5min" };
    const opts = {
      force: true,
      probe,
      now: () => clockMs,
      sleep: async (ms: number) => {
        clockMs += ms;
      },
      staggerMs: 0,
    };

    await prepareAgySpawn({ cmd: ["agy", "-p", "first"], env }, opts);
    clockMs += 240_000; // 4 min later: still cached under 5-min TTL
    await prepareAgySpawn({ cmd: ["agy", "-p", "second"], env }, opts);
    assert.equal(probeCalls, 1);

    // Non-auth failure does not invalidate the cache.
    const dir = makeTempDir("brawn-agy-invalidate-");
    const stdoutPath = path.join(dir, "stdout.log");
    const lastMsgPath = path.join(dir, "last_message.md");
    fs.writeFileSync(
      stdoutPath,
      `${JSON.stringify({ event: "result", result: { status: "ERROR", error: "Quota exceeded" } })}\n`,
      "utf8",
    );
    extractAgyResult(stdoutPath, lastMsgPath);
    await prepareAgySpawn({ cmd: ["agy", "-p", "third"], env }, opts);
    assert.equal(probeCalls, 1);

    // Runtime auth failure invalidates the cache immediately.
    fs.writeFileSync(
      stdoutPath,
      `${JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: "authentication failed or timed out" },
      })}\n`,
      "utf8",
    );
    extractAgyResult(stdoutPath, lastMsgPath);
    await prepareAgySpawn({ cmd: ["agy", "-p", "fourth"], env }, opts);
    assert.equal(probeCalls, 2);

    // Direct invalidation helper clears only the targeted key when specified.
    invalidateAgyAuthCache("agy", { HOME: "/tmp/other-home" });
    await prepareAgySpawn({ cmd: ["agy", "-p", "fifth"], env }, opts);
    assert.equal(probeCalls, 2);
    invalidateAgyAuthCache("agy", env);
    await prepareAgySpawn({ cmd: ["agy", "-p", "sixth"], env }, opts);
    assert.equal(probeCalls, 3);

    // Unified AGY_LOGGED_OUT_RE patterns also invalidate the 5-min auth cache.
    for (const errMsg of [
      "Request failed: unauthenticated",
      "Error: no stored credentials found",
      "missing oauth token",
      "Please run `agy login` to continue",
    ]) {
      const before: number = probeCalls;
      fs.writeFileSync(
        stdoutPath,
        `${JSON.stringify({ event: "result", result: { status: "ERROR", error: errMsg } })}\n`,
        "utf8",
      );
      extractAgyResult(stdoutPath, lastMsgPath);
      await prepareAgySpawn({ cmd: ["agy", "-p", "reprobe"], env }, opts);
      assert.equal(probeCalls, before + 1, `expected cache invalidation for: ${errMsg}`);
    }
  });

  it("prevents an in-flight probe started before invalidation from repopulating the cache", async () => {
    let clockMs = 1_000;
    let probeCalls = 0;
    let releaseFirstProbe!: () => void;
    const firstProbeGate = new Promise<void>((resolve) => {
      releaseFirstProbe = resolve;
    });

    const probe = async (): Promise<AgyAuthProbeResult> => {
      probeCalls += 1;
      if (probeCalls === 1) {
        await firstProbeGate;
      }
      return { exitCode: 0, stdout: "Signed in\n", stderr: "" };
    };
    const env = { HOME: "/tmp/home-inflight-epoch" };
    const opts = {
      force: true,
      probe,
      now: () => clockMs,
      sleep: async (ms: number) => {
        clockMs += ms;
      },
      staggerMs: 0,
    };

    const first = prepareAgySpawn({ cmd: ["agy", "-p", "first"], env }, opts);
    // Let the first probe enter flight, then invalidate before it resolves.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(probeCalls, 1);
    invalidateAgyAuthCache("agy", env);

    // Resolving the stale pre-invalidation probe must NOT populate the cache.
    releaseFirstProbe();
    await first;

    await prepareAgySpawn({ cmd: ["agy", "-p", "second"], env }, opts);
    assert.equal(probeCalls, 2, "stale pre-invalidation probe must not repopulate cache");
  });

  it("scopes default 450ms spawn stagger per profile key and honors env overrides", async () => {
    let clockMs = 1_000;
    const sleepCalls: number[] = [];
    const probe = async (): Promise<AgyAuthProbeResult> => ({
      exitCode: 0,
      stdout: "Signed in\n",
      stderr: "",
    });
    const sleep = async (ms: number): Promise<void> => {
      sleepCalls.push(ms);
      await new Promise<void>((resolve) => setImmediate(resolve));
      clockMs += ms;
    };

    // Concurrent spawns on DIFFERENT HOME profiles must not stagger each other.
    await Promise.all([
      prepareAgySpawn(
        { cmd: ["agy", "-p", "a"], env: { HOME: "/tmp/profile-a" } },
        { force: true, probe, now: () => clockMs, sleep },
      ),
      prepareAgySpawn(
        { cmd: ["agy", "-p", "b"], env: { HOME: "/tmp/profile-b" } },
        { force: true, probe, now: () => clockMs, sleep },
      ),
    ]);
    assert.deepEqual(sleepCalls, []);

    // Second spawn on the SAME profile staggers by the 450ms default.
    await prepareAgySpawn(
      { cmd: ["agy", "-p", "a2"], env: { HOME: "/tmp/profile-a" } },
      { force: true, probe, now: () => clockMs, sleep },
    );
    assert.deepEqual(sleepCalls, [450]);

    // Env override BRAWN_AGY_SPAWN_STAGGER_MS is honored deterministically.
    await prepareAgySpawn(
      {
        cmd: ["agy", "-p", "a3"],
        env: { HOME: "/tmp/profile-a", BRAWN_AGY_SPAWN_STAGGER_MS: "250" },
      },
      { force: true, probe, now: () => clockMs, sleep },
    );
    assert.deepEqual(sleepCalls, [450, 250]);
  });

  it("treats Eligibility check failed / loadCodeAssist EOF as transient network error without invalidating auth cache", async () => {
    let clockMs = 1_000;
    let probeCalls = 0;
    const probe = async (): Promise<AgyAuthProbeResult> => {
      probeCalls += 1;
      return { exitCode: 0, stdout: "Signed in\n", stderr: "" };
    };
    const env = { HOME: "/tmp/home-eof" };
    const opts = {
      force: true,
      probe,
      now: () => clockMs,
      sleep: async (ms: number) => {
        clockMs += ms;
      },
      staggerMs: 0,
    };

    await prepareAgySpawn({ cmd: ["agy", "-p", "prime"], env }, opts);
    assert.equal(probeCalls, 1);

    const dir = makeTempDir("brawn-agy-eof-");
    const stdoutPath = path.join(dir, "stdout.log");
    const stderrPath = path.join(dir, "stderr.log");
    const lastMsgPath = path.join(dir, "last_message.md");
    fs.writeFileSync(stdoutPath, "", "utf8");
    fs.writeFileSync(
      stderrPath,
      'Eligibility check failed: Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\n',
      "utf8",
    );

    const extracted = extractAgyResult(stdoutPath, lastMsgPath);
    assert.equal(extracted.failed, true);
    assert.match(extracted.failureReason ?? "", /transient upstream network EOF/i);
    assert.match(extracted.failureReason ?? "", /loadCodeAssist: EOF/i);

    // Pure upstream EOF must NOT invalidate the 5-min pre-flight cache.
    await prepareAgySpawn({ cmd: ["agy", "-p", "after-eof"], env }, opts);
    assert.equal(probeCalls, 1);

    // Diagnostics mentioning `run agy login --status` alongside EOF/TLS must NOT match AGY_LOGGED_OUT_RE or invalidate cache.
    assert.equal(AGY_LOGGED_OUT_RE.test("Retry shortly or run `agy login --status`."), false);
    assert.equal(AGY_LOGGED_OUT_RE.test("Please run `agy login` to continue."), true);
    fs.writeFileSync(
      stderrPath,
      'Eligibility check failed: loadCodeAssist: EOF. Retry or run `agy login --status`.\n',
      "utf8",
    );
    const eofWithStatusHint = extractAgyResult(stdoutPath, lastMsgPath);
    assert.equal(eofWithStatusHint.failed, true);
    assert.match(eofWithStatusHint.failureReason ?? "", /transient upstream network EOF/i);
    await prepareAgySpawn({ cmd: ["agy", "-p", "after-eof-hint"], env }, opts);
    assert.equal(probeCalls, 1);
  });

  it("retries once after backoff on transient timeout and succeeds on 2nd attempt", async () => {
    let clockMs = 5_000;
    const sleepCalls: number[] = [];
    let probeCalls = 0;
    const probe = async (): Promise<AgyAuthProbeResult> => {
      probeCalls += 1;
      if (probeCalls === 1) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Post https://oauth2.googleapis.com/token: net/http: TLS handshake timeout",
        };
      }
      return { exitCode: 0, stdout: "Signed in\n", stderr: "" };
    };

    await prepareAgySpawn(
      { cmd: ["agy", "-p", "task"], env: { HOME: "/tmp/home-retry" } },
      {
        force: true,
        probe,
        now: () => clockMs,
        sleep: async (ms: number) => {
          sleepCalls.push(ms);
          clockMs += ms;
        },
        retryDelayMs: 1_500,
        staggerMs: 0,
      },
    );

    assert.equal(probeCalls, 2);
    assert.deepEqual(sleepCalls, [1_500]);
  });

  it("fails fast with transient network diagnostic when timeout persists after retry", async () => {
    let clockMs = 5_000;
    let probeCalls = 0;
    const sleepCalls: number[] = [];
    const probe = async (): Promise<AgyAuthProbeResult> => {
      probeCalls += 1;
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: true,
        errorCode: "ETIMEDOUT",
        errorMessage: "Command timed out",
      };
    };

    await assert.rejects(
      () =>
        prepareAgySpawn(
          { cmd: ["agy", "-p", "task"], env: { HOME: "/tmp/home-timeout" } },
          {
            force: true,
            probe,
            now: () => clockMs,
            sleep: async (ms: number) => {
              sleepCalls.push(ms);
              clockMs += ms;
            },
            retryDelayMs: 1_500,
            staggerMs: 0,
          },
        ),
      /transient network\/TLS timeout/i,
    );

    assert.equal(probeCalls, 2);
    assert.deepEqual(sleepCalls, [1_500]);
  });

  it("fails fast without retrying when agy login --status reports logged out", async () => {
    let probeCalls = 0;
    const sleepCalls: number[] = [];
    const probe = async (): Promise<AgyAuthProbeResult> => {
      probeCalls += 1;
      return {
        exitCode: 1,
        stdout: "",
        stderr: "Not signed in. Run `agy login` to authenticate.",
      };
    };

    await assert.rejects(
      () =>
        prepareAgySpawn(
          { cmd: ["agy", "-p", "task"], env: { HOME: "/tmp/home-logged-out" } },
          {
            force: true,
            probe,
            sleep: async (ms: number) => {
              sleepCalls.push(ms);
            },
            staggerMs: 0,
          },
        ),
      /Antigravity CLI is not signed in\. Run `agy login` first\./,
    );

    assert.equal(probeCalls, 1);
    assert.deepEqual(sleepCalls, []);
  });

  it("skips pre-flight for non-agy binaries, BRAWN_AGY_SKIP_PREFLIGHT=1, or test fakes", async () => {
    let probeCalls = 0;
    const probe = async (): Promise<AgyAuthProbeResult> => {
      probeCalls += 1;
      return { exitCode: 1, stdout: "", stderr: "Not signed in" };
    };

    // Fake CLI binary name (e.g. node)
    await prepareAgySpawn(
      { cmd: [process.execPath, "-e", "process.exit(0)"], env: {} },
      { force: true, probe },
    );
    // Explicit skip env var
    await prepareAgySpawn(
      { cmd: ["agy", "-p", "hi"], env: { BRAWN_AGY_SKIP_PREFLIGHT: "1" } },
      { force: true, probe },
    );
    // VITEST / BRAWN_TEST_FAKE_CLI without force
    await prepareAgySpawn(
      { cmd: ["agy", "-p", "hi"], env: { VITEST: "true" } },
      { probe },
    );
    await prepareAgySpawn(
      { cmd: ["agy", "-p", "hi"], env: { BRAWN_TEST_FAKE_CLI: "1" } },
      { probe },
    );

    assert.equal(probeCalls, 0);
  });

  it("aborts spawnWorker before launching child process when pre-flight fails", async () => {
    const dir = makeTempDir("brawn-agy-runner-preflight-");
    const stateDir = path.join(dir, "state");
    const markerPath = path.join(dir, "spawned.marker");
    const manager = new JobManager(stateDir, {
      env: { ...process.env, BRAWN_NO_WAKE: "1" },
    });
    const jobId = "agy-preflight-abort";
    const jobDir = path.join(manager.jobsDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const stdoutPath = path.join(jobDir, "stdout.log");
    const stderrPath = path.join(jobDir, "stderr.log");
    const lastMsgPath = path.join(jobDir, "last_message.md");
    manager.saveMeta({
      job_id: jobId,
      executor: "agy",
      role: "implementer",
      mode: "workspace_write",
      status: "running",
      created_at: Date.now() / 1000,
      effective_cwd: dir,
      stdout_path: stdoutPath,
      stderr_path: stderrPath,
      last_msg_path: lastMsgPath,
    });

    const adapterOverride = {
      ...agyAdapter,
      async beforeSpawn() {
        await prepareAgySpawn(
          { cmd: ["agy", "-p", "hello"], env: { HOME: dir } },
          {
            force: true,
            maxRetries: 1,
            retryDelayMs: 0,
            staggerMs: 0,
            probe: async () => ({
              exitCode: null,
              stdout: "",
              stderr: "TLS handshake timeout",
              timedOut: true,
              errorCode: "ETIMEDOUT",
            }),
          },
        );
      },
    };

    await spawnWorker(
      manager,
      jobId,
      "agy",
      [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "ran")`],
      null,
      dir,
      stdoutPath,
      stderrPath,
      lastMsgPath,
      30,
      null,
      0,
      0,
      adapterOverride,
    );

    assert.equal(fs.existsSync(markerPath), false, "child process must never spawn when pre-flight fails");
    const meta = manager.loadMeta(jobId);
    assert.equal(meta.status, "failed");
    assert.equal(meta.exit_code, 1);
    assert.match(String(meta.failure_reason ?? ""), /transient network\/TLS timeout/i);
    assert.match(fs.readFileSync(stderrPath, "utf8"), /transient network\/TLS timeout/i);
  });
});

describe("agy conversation cleanup", () => {
  it("batches <=50 ids with --no-server, deduplicates, and ignores leading-dash inputs", async () => {
    const calls: Array<{ executable: string; args: string[] }> = [];
    const ids = Array.from({ length: 53 }, (_, i) => `conv-${i}`);
    ids.push("conv-0", "", "  ", "--dangerous-flag");

    const res = await cleanAgyConversations(ids, {
      executable: "/usr/local/bin/agy",
      runner: async (executable, args) => {
        calls.push({ executable, args });
        return { exitCode: 0, stdout: "Cleaned\n", stderr: "" };
      },
    });

    assert.equal(res.skippedGuard, false);
    assert.equal(res.attempted, 53);
    assert.equal(res.batches, 2);
    assert.equal(res.skippedActive, 0);
    assert.deepEqual(res.errors, []);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0]!.args.slice(0, 4), [
      "--no-server",
      "conversations",
      "clean",
      "--yes",
    ]);
    assert.equal(calls[0]!.args.length, 4 + 50);
    assert.deepEqual(calls[1]!.args, [
      "--no-server",
      "conversations",
      "clean",
      "--yes",
      "conv-50",
      "conv-51",
      "conv-52",
    ]);
  });

  it("skips under Vitest / BRAWN_TEST_FAKE_CLI unless force or custom runner is supplied", async () => {
    const vitestSkipped = await cleanAgyConversations(["conv-1"], {
      env: { VITEST: "true" },
    });
    assert.equal(vitestSkipped.skippedGuard, true);
    assert.equal(vitestSkipped.batches, 0);

    const fakeCliSkipped = await cleanAgyConversations(["conv-2"], {
      env: { BRAWN_TEST_FAKE_CLI: "1" },
    });
    assert.equal(fakeCliSkipped.skippedGuard, true);
    assert.equal(fakeCliSkipped.batches, 0);

    // BRAWN_LIVE_EXECUTOR_TESTS=1 bypasses the VITEST guard (while BRAWN_TEST_FAKE_CLI=1 still skips).
    const liveBypass = await cleanAgyConversations(["conv-3"], {
      env: {
        VITEST: "true",
        BRAWN_LIVE_EXECUTOR_TESTS: "1",
        PATH: "",
        BRAWN_DISABLE_PATH_FALLBACKS: "1",
      },
    });
    assert.equal(liveBypass.skippedGuard, false);
    assert.equal(liveBypass.batches, 0);

    const livePlusFakeSkipped = await cleanAgyConversations(["conv-4"], {
      env: {
        VITEST: "true",
        BRAWN_LIVE_EXECUTOR_TESTS: "1",
        BRAWN_TEST_FAKE_CLI: "1",
      },
    });
    assert.equal(livePlusFakeSkipped.skippedGuard, true);
  });

  it("detects exit-0 locked/active skips and logs structured diagnostics without auto-resuming", async () => {
    const diag: Array<{ category: string; message: string }> = [];
    const invocations: string[][] = [];
    const res = await cleanAgyConversations(["conv-locked-1", "conv-locked-2"], {
      executable: "agy",
      reason: "cancel",
      diagnosticsLog: {
        log: (category, message) => diag.push({ category, message }),
      },
      runner: async (_executable, args) => {
        invocations.push(args);
        return {
          exitCode: 0,
          stdout: "Skipped 2 conversation(s) locked or marked active.\n",
          stderr: "",
        };
      },
    });

    assert.equal(res.batches, 1);
    assert.equal(res.skippedActive, 2);
    assert.deepEqual(res.errors, []);
    assert.equal(invocations.length, 1, "must never auto-resume or retry locked conversations");
    assert.equal(diag.length, 1);
    assert.equal(diag[0]!.category, "agy_cleanup_skipped_active");
    const parsed = JSON.parse(diag[0]!.message);
    assert.equal(parsed.skipped_count, 2);
    assert.equal(parsed.reason, "cancel");
    assert.deepEqual(parsed.session_ids, ["conv-locked-1", "conv-locked-2"]);
  });
});
