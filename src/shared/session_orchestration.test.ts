import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";

import { TOOL_DEFINITIONS } from "../mcp/tools";
import { markPanelPillPending, PANEL_PILL_MARKDOWN } from "./panel_pill";
import {
  activateSessionOnDispatch,
  buildPreInvocationInjection,
  HIGH_TRUST_ORCHESTRATOR_BRIEF,
  isSessionOrchestrationActive,
  PAUSED_ORCHESTRATOR_NOTICE,
  readSessionOrchestrationState,
  setSessionOrchestrationMode,
} from "./session_orchestration";
import { updateUnifiedSettings } from "./settings";

function tempStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "geminiron-session-orch-"));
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
        GEMINIRON_SESSION_ACTIVATION_MODE: "opt_in",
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
    markPanelPillPending(cid, stateDir);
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
});
