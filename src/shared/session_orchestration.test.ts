import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";

import { TOOL_DEFINITIONS } from "../mcp/tools";
import { PANEL_PILL_MARKDOWN } from "./panel_pill";
import {
  activateSessionOnDispatch,
  applyBrawnSlashDirective,
  buildPreInvocationInjection,
  HIGH_TRUST_ORCHESTRATOR_BRIEF,
  isSessionOrchestrationActive,
  parseBrawnSlashDirective,
  PAUSED_ORCHESTRATOR_NOTICE,
  readLatestUserInputFromTranscript,
  readSessionOrchestrationState,
  setSessionOrchestrationMode,
} from "./session_orchestration";
import { processPreInvocation } from "../guard/hook_guard";
import { updateUnifiedSettings } from "./settings";
import { upsertJobMeta } from "./state_db";

function tempStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "brawn-session-orch-"));
}

test("defaults to standby (opt_in) until explicitly enabled per session or always_on", () => {
  const stateDir = tempStateDir();
  const cid = "11111111-2222-4333-8444-555555555555";
  try {
    assert.equal(isSessionOrchestrationActive(cid, stateDir, {}), false);
    assert.deepEqual(readSessionOrchestrationState(cid, stateDir, {}), {
      explicit: null,
      active: false,
      brief_state: null,
      brief_pending: null,
    });

    // Global always_on activates sessions without an explicit per-session override.
    updateUnifiedSettings(stateDir, { session_activation_mode: "always_on" }, { env: {} });
    assert.equal(isSessionOrchestrationActive(cid, stateDir, {}), true);

    // First PreInvocation in always_on injects the High-Trust brief once, then stays silent.
    const autoBrief = buildPreInvocationInjection({
      conversationId: cid,
      stateDir,
      daemonMode: "sidecar",
      env: {},
    });
    assert.ok(autoBrief !== null);
    assert.equal(autoBrief.injectSteps.length, 1);
    assert.equal(
      autoBrief.injectSteps[0].systemMessage.systemMessage,
      HIGH_TRUST_ORCHESTRATOR_BRIEF,
    );
    assert.match(
      HIGH_TRUST_ORCHESTRATOR_BRIEF,
      /dispatch_task\(\{[^}]*\bdepends_on\?[^}]*\bassignment_reason\?[^}]*\}\)/,
    );
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /details\.verification\.receipt/);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /receipt\.risk_level === "high"/);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /single-engine/i);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /risk=low/);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /fast_path=ok/);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /1 round per task/i);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /task_ids/);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /resume_task/);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /omit `reasoning_effort` on `reviewer` jobs/i);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /native voice/i);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /execution noise/i);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /intent anchors/i);
    assert.match(HIGH_TRUST_ORCHESTRATOR_BRIEF, /lightweight intent check/i);
    assert.doesNotMatch(HIGH_TRUST_ORCHESTRATOR_BRIEF, /Contract Manager|Reply in product language/);
    assert.equal(
      buildPreInvocationInjection({
        conversationId: cid,
        stateDir,
        daemonMode: "sidecar",
        env: {},
      }),
      null,
    );

    // Explicit per-session false overrides global always_on.
    setSessionOrchestrationMode(cid, stateDir, false);
    assert.equal(isSessionOrchestrationActive(cid, stateDir, {}), false);

    // Explicit env override wins over persisted global mode when session has no override.
    const otherCid = "22222222-3333-4444-8555-666666666666";
    assert.equal(
      isSessionOrchestrationActive(otherCid, stateDir, {
        BRAWN_SESSION_ACTIVATION_MODE: "opt_in",
      }),
      false,
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("explicit session toggle injects High-Trust brief once on activation and pause notice once on pause", () => {
  const stateDir = tempStateDir();
  const cid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  try {
    // Standby emits nothing.
    assert.equal(
      buildPreInvocationInjection({
        conversationId: cid,
        stateDir,
        daemonMode: "sidecar",
        env: {},
      }),
      null,
    );

    // Enabling session queues the High-Trust brief for the very next PreInvocation.
    setSessionOrchestrationMode(cid, stateDir, true);
    const first = buildPreInvocationInjection({
      conversationId: cid,
      stateDir,
      daemonMode: "sidecar",
      env: {},
    });
    assert.ok(first !== null);
    assert.equal(first.injectSteps.length, 1);
    assert.equal(
      first.injectSteps[0].systemMessage.systemMessage,
      HIGH_TRUST_ORCHESTRATOR_BRIEF,
    );

    // Subsequent turns inject nothing so cloud prompt cache stays warm.
    assert.equal(
      buildPreInvocationInjection({
        conversationId: cid,
        stateDir,
        daemonMode: "sidecar",
        env: {},
      }),
      null,
    );

    // Pausing mid-session emits a one-shot standby notice.
    setSessionOrchestrationMode(cid, stateDir, false);
    const paused = buildPreInvocationInjection({
      conversationId: cid,
      stateDir,
      daemonMode: "sidecar",
      env: {},
    });
    assert.ok(paused !== null);
    assert.equal(paused.injectSteps.length, 1);
    assert.equal(
      paused.injectSteps[0].systemMessage.systemMessage,
      PAUSED_ORCHESTRATOR_NOTICE,
    );
    assert.equal(
      buildPreInvocationInjection({
        conversationId: cid,
        stateDir,
        daemonMode: "sidecar",
        env: {},
      }),
      null,
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("PreInvocation merges one-shot session brief and sidecar pill cleanly", () => {
  const stateDir = tempStateDir();
  const cid = "99999999-8888-4777-8666-555555555555";
  try {
    setSessionOrchestrationMode(cid, stateDir, true);
    upsertJobMeta(stateDir, "dsh-101010-abcd", {
      job_id: "dsh-101010-abcd",
      status: "running",
      origin_conversation_id: cid,
    });
    const merged = buildPreInvocationInjection({
      conversationId: cid,
      stateDir,
      daemonMode: "sidecar",
      env: {},
    });
    assert.ok(merged !== null);
    assert.equal(merged.injectSteps.length, 2);
    assert.equal(
      merged.injectSteps[0].systemMessage.systemMessage,
      HIGH_TRUST_ORCHESTRATOR_BRIEF,
    );
    assert.equal(
      merged.injectSteps[1].systemMessage.metadata?.user_markdown,
      PANEL_PILL_MARKDOWN,
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("activateSessionOnDispatch activates unset sessions but respects explicit pause", () => {
  const stateDir = tempStateDir();
  const cid = "44444444-5555-4666-8777-888888888888";
  const pausedCid = "55555555-6666-4777-8888-999999999999";
  try {
    assert.equal(activateSessionOnDispatch(cid, stateDir), true);
    assert.equal(isSessionOrchestrationActive(cid, stateDir, {}), true);
    assert.equal(
      buildPreInvocationInjection({
        conversationId: cid,
        stateDir,
        daemonMode: "standalone",
        env: {},
      }),
      null,
    );

    // An explicitly paused session stays paused even if a task is dispatched.
    setSessionOrchestrationMode(pausedCid, stateDir, false);
    assert.equal(activateSessionOnDispatch(pausedCid, stateDir), false);
    assert.equal(isSessionOrchestrationActive(pausedCid, stateDir, {}), false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("dispatch_task MCP schema leaves executor optional so configured default_executor wins", () => {
  const dispatch = TOOL_DEFINITIONS.find((tool) => tool.name === "dispatch_task");
  assert.ok(dispatch);
  const props = (dispatch.inputSchema as Record<string, any>).properties ?? {};
  assert.equal(
    "default" in (props.executor ?? {}),
    false,
    "executor must not hardcode default='dsh' in MCP schema",
  );
  assert.match(
    String(props.reasoning_effort?.description ?? ""),
    /calibrated low\/medium default for reviewer jobs/i,
  );
});

test("parseBrawnSlashDirective recognises /brawn activate and pause forms", () => {
  assert.equal(parseBrawnSlashDirective("/brawn"), "activate");
  assert.equal(parseBrawnSlashDirective("/brawn implement feature"), "activate");
  assert.equal(parseBrawnSlashDirective("/brawn:brawn fix bug"), "activate");
  assert.equal(
    parseBrawnSlashDirective(
      "<USER_REQUEST>\n/brawn build the dashboard\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>",
    ),
    "activate",
  );
  assert.equal(parseBrawnSlashDirective("/brawn off"), "pause");
  assert.equal(parseBrawnSlashDirective("/brawn pause"), "pause");
  assert.equal(parseBrawnSlashDirective("/brawn standby please"), "pause");
  assert.equal(parseBrawnSlashDirective("please use /brawn later"), null);
  assert.equal(parseBrawnSlashDirective("/swarm build"), null);
  assert.equal(parseBrawnSlashDirective(""), null);
});

test("/brawn PreInvocation activates session persistently and deduplicates by transcript step_index", async () => {
  const stateDir = tempStateDir();
  const brainDir = tempStateDir();
  const binDir = tempStateDir();
  const cid = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
  const artifactDir = path.join(brainDir, cid);
  const logDir = path.join(artifactDir, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const fakeCodex = path.join(binDir, process.platform === "win32" ? "codex.cmd" : "codex");
  fs.writeFileSync(
    fakeCodex,
    process.platform === "win32" ? "@echo off\r\necho 1.0.0\r\n" : "#!/bin/sh\necho 1.0.0\n",
    { mode: 0o755 },
  );
  const hookEnv = {
    BRAWN_STATE_DIR: stateDir,
    PATH: binDir,
    HOME: binDir,
    USERPROFILE: binDir,
    BRAWN_DISABLE_PATH_FALLBACKS: "1",
  };
  const transcriptPath = path.join(logDir, "transcript.jsonl");
  try {
    // Turn 1: user sends `/brawn fix caching` (transcript fallback when payload omits prompt).
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n/brawn fix caching\n</USER_REQUEST>",
      }) + "\n",
      "utf8",
    );
    const latest = readLatestUserInputFromTranscript(transcriptPath);
    assert.equal(latest?.stepIndex, 1);

    await processPreInvocation(
      {
        hookEventName: "PreInvocation",
        conversationId: cid,
        invocationNum: 0,
        artifactDirectoryPath: artifactDir,
      },
      hookEnv,
    );
    assert.equal(isSessionOrchestrationActive(cid, stateDir, {}), true);
    const brief = buildPreInvocationInjection({
      conversationId: cid,
      stateDir,
      daemonMode: "sidecar",
      env: {},
    });
    assert.ok(brief !== null);
    assert.equal(
      brief.injectSteps[0].systemMessage.systemMessage,
      HIGH_TRUST_ORCHESTRATOR_BRIEF,
    );

    // User later manually pauses in side panel; re-seeing step_index 1 must NOT re-activate.
    setSessionOrchestrationMode(cid, stateDir, false);
    assert.equal(isSessionOrchestrationActive(cid, stateDir, {}), false);
    assert.equal(applyBrawnSlashDirective(cid, stateDir, "activate", 1), false);
    assert.equal(isSessionOrchestrationActive(cid, stateDir, {}), false);

    // A later turn with `/brawn` (step_index 5) re-activates cleanly, then `/brawn off` (step_index 9) pauses.
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 5,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n/brawn continue\n</USER_REQUEST>",
      }) + "\n",
      "utf8",
    );
    await processPreInvocation(
      {
        hookEventName: "PreInvocation",
        conversationId: cid,
        invocationNum: 0,
        artifactDirectoryPath: artifactDir,
      },
      hookEnv,
    );
    assert.equal(isSessionOrchestrationActive(cid, stateDir, {}), true);

    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 9,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n/brawn off\n</USER_REQUEST>",
      }) + "\n",
      "utf8",
    );
    await processPreInvocation(
      {
        hookEventName: "PreInvocation",
        conversationId: cid,
        invocationNum: 0,
        artifactDirectoryPath: artifactDir,
      },
      hookEnv,
    );
    assert.equal(isSessionOrchestrationActive(cid, stateDir, {}), false);
    const paused = buildPreInvocationInjection({
      conversationId: cid,
      stateDir,
      daemonMode: "sidecar",
      env: {},
    });
    assert.ok(paused !== null);
    assert.equal(
      paused.injectSteps[0].systemMessage.systemMessage,
      PAUSED_ORCHESTRATOR_NOTICE,
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("disabling all 4 executors forces readSessionOrchestrationState().active to false even in always_on mode", () => {
  const stateDir = tempStateDir();
  const cid = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  try {
    updateUnifiedSettings(
      stateDir,
      { session_activation_mode: "always_on" },
      { env: {} },
    );
    setSessionOrchestrationMode(cid, stateDir, true);
    assert.equal(readSessionOrchestrationState(cid, stateDir, {}).active, true);

    updateUnifiedSettings(
      stateDir,
      { disabled_executors: ["dsh", "claude", "codex", "agy"] },
      { env: {} },
    );
    assert.equal(readSessionOrchestrationState(cid, stateDir, {}).active, false);
    assert.equal(readSessionOrchestrationState("", stateDir, {}).active, false);
    assert.equal(isSessionOrchestrationActive(cid, stateDir, {}), false);
    // Must not inject the active brief while all executors are disabled.
    assert.equal(
      buildPreInvocationInjection({
        conversationId: cid,
        stateDir,
        daemonMode: "sidecar",
        env: {},
      }),
      null,
    );

    // Re-enabling one executor restores normal evaluation.
    updateUnifiedSettings(
      stateDir,
      { disabled_executors: ["claude", "codex", "agy"] },
      { env: {} },
    );
    assert.equal(readSessionOrchestrationState(cid, stateDir, {}).active, true);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
