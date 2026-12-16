import { beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PLUGIN_ROOT } from "../../tests/helpers/pluginRoot";
import { evaluateHookPayload } from "../../src/guard/hook_guard";

const GUARD = path.join(PLUGIN_ROOT, "dist", "hook-guard.mjs");
const PILL = "[Brawn](sidecar://brawn/cockpit/)";
const CONVERSATION = "aaaaaaaa-1111-4111-8111-111111111111";
const OTHER = "bbbbbbbb-2222-4222-8222-222222222222";

beforeAll(() => {
  if (!fs.existsSync(GUARD)) {
    const result = spawnSync(
      process.execPath,
      [path.join(PLUGIN_ROOT, "scripts", "build.mjs")],
      { cwd: PLUGIN_ROOT, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
  }
});

function tmp(prefix = "brawn-panel-pill-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

async function run(
  value: Record<string, unknown>,
  envOverrides: Record<string, string> = {},
): Promise<Record<string, any>> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BRAWN_DAEMON_MODE;
  Object.assign(env, envOverrides);
  return evaluateHookPayload(value, env);
}


function runAsync(
  value: Record<string, unknown>,
  envOverrides: Record<string, string> = {},
): Promise<Record<string, any>> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BRAWN_DAEMON_MODE;
  Object.assign(env, envOverrides);
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [GUARD],
      { encoding: "utf8", timeout: 20000, env },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`hook failed: ${error.message}\n${stderr}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout || "{}") as Record<string, any>);
        } catch {
          reject(new Error(`unparsable hook output: ${stdout}`));
        }
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(JSON.stringify(value));
  });
}

function boardTool(conversationId: string): Record<string, unknown> {
  return {
    hookEventName: "PreToolUse",
    conversationId,
    toolCall: { id: "toolu_board", name: "read_board", args: {} },
  };
}

function stopPayload(
  conversationId: string,
  fullyIdle: boolean,
): Record<string, unknown> {
  return {
    hookEventName: "Stop",
    conversationId,
    fullyIdle,
  };
}

function writeDeadDaemon(stateDir: string, mode: "sidecar" | "standalone"): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "daemon.json"),
    `${JSON.stringify({
      pid: process.pid + 1_000_000,
      port: 12345,
      token: "dead-daemon-token",
      mode,
      version: "0.2.0",
      started_at: new Date().toISOString(),
      host_adapter: "agy",
    })}\n`,
  );
}

function writeDaemonMode(stateDir: string, mode: "sidecar" | "standalone"): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "daemon.json"),
    `${JSON.stringify({
      pid: process.pid,
      port: 12345,
      token: "panel-pill-token",
      mode,
      version: "0.2.0",
      started_at: new Date().toISOString(),
      host_adapter: "agy",
    })}\n`,
  );
}

function writeConfig(stateDir: string, config: Record<string, unknown>): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    `${JSON.stringify(config)}\n`,
  );
}

function readState(stateDir: string, conversationId: string): Record<string, any> | null {
  try {
    return JSON.parse(
      fs.readFileSync(
        path.join(stateDir, "conversation_state", `${conversationId}.json`),
        "utf8",
      ),
    ) as Record<string, any>;
  } catch {
    return null;
  }
}

function dispatch(conversationId: string): Record<string, any> {
  return {
    hookEventName: "PreToolUse",
    conversationId,
    toolCall: {
      id: "toolu_panel",
      name: "dispatch_task",
      args: { executor: "codex", prompt: "do the work" },
    },
  };
}

function preInvocation(conversationId: string): Record<string, any> {
  return {
    hookEventName: "PreInvocation",
    conversationId,
    prompt: "continue",
  };
}

function expectedPill(): Record<string, unknown> {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: { user_markdown: PILL },
        },
      },
    ],
  };
}

test("CLI parses a sidecar PreToolUse dispatch and returns the allow contract", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    const proc = spawnSync(process.execPath, [GUARD], {
      input: JSON.stringify(dispatch(CONVERSATION)),
      encoding: "utf8",
      timeout: 20000,
      env: { ...process.env, PLUGIN_DATA: stateDir, BRAWN_DAEMON_MODE: "sidecar" },
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(JSON.parse(proc.stdout || "{}").decision, "allow");
    assert.equal(readState(stateDir, CONVERSATION)?.panel_pill_pending, true);
    assert.deepEqual(await run(preInvocation(CONVERSATION), { PLUGIN_DATA: stateDir }), expectedPill());
  } finally {
    cleanup(stateDir);
  }
});

test("sidecar dispatch arms the pill and the next PreInvocation emits it exactly once", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    const env = { PLUGIN_DATA: stateDir };

    const dispatched = await run(dispatch(CONVERSATION), env);
    assert.equal(dispatched.decision, "allow", JSON.stringify(dispatched));
    assert.equal(readState(stateDir, CONVERSATION)?.panel_pill_pending, true);

    const first = await run(preInvocation(CONVERSATION), env);
    assert.deepEqual(Object.keys(first), ["injectSteps"]);
    assert.deepEqual(first, expectedPill());
    assert.equal(readState(stateDir, CONVERSATION)?.panel_pill_pending, false);
    assert.equal(readState(stateDir, CONVERSATION)?.panel_pill_shown, true);

    // Strictly once per conversation: the following turn gets `{}`.
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), {});
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), {});
  } finally {
    cleanup(stateDir);
  }
});

test("pill writes preserve native_board and fully_idle", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    const env = { PLUGIN_DATA: stateDir };
    const target = path.join(
      stateDir,
      "conversation_state",
      `${CONVERSATION}.json`,
    );
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      `${JSON.stringify({
        conversation_id: CONVERSATION,
        native_board: true,
        fully_idle: true,
        term: "NO_TOOL_CALL",
      })}\n`,
    );

    await run(dispatch(CONVERSATION), env);
    const pending = readState(stateDir, CONVERSATION);
    assert.equal(pending?.panel_pill_pending, true);
    assert.equal(pending?.native_board, true);
    assert.equal(pending?.fully_idle, true);
    assert.equal(pending?.term, "NO_TOOL_CALL");

    const injected = await run(preInvocation(CONVERSATION), env);
    assert.deepEqual(injected, expectedPill());
    const shown = readState(stateDir, CONVERSATION);
    assert.equal(shown?.panel_pill_shown, true);
    assert.equal(shown?.panel_pill_pending, false);
    assert.equal(shown?.native_board, true);
    assert.equal(shown?.fully_idle, true);
    assert.equal(shown?.term, "NO_TOOL_CALL");

    // A later Stop write must still merge, not erase, the pill flags.
    await run(
      {
        hookEventName: "Stop",
        conversationId: CONVERSATION,
        fullyIdle: false,
      },
      env,
    );
    const stopped = readState(stateDir, CONVERSATION);
    assert.equal(stopped?.fully_idle, false);
    assert.equal(stopped?.panel_pill_shown, true);
    assert.equal(stopped?.native_board, true);
  } finally {
    cleanup(stateDir);
  }
});

test("auto_open_panel=false never arms or injects the pill", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeConfig(stateDir, { auto_open_panel: false });
    const env = { PLUGIN_DATA: stateDir };

    await run(dispatch(CONVERSATION), env);
    assert.equal(readState(stateDir, CONVERSATION)?.panel_pill_pending, undefined);
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), {});
    assert.equal(readState(stateDir, CONVERSATION)?.panel_pill_shown, undefined);
  } finally {
    cleanup(stateDir);
  }
});

test("BRAWN_AUTO_OPEN_PANEL=0 overrides a persisted true setting", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    const env = {
      PLUGIN_DATA: stateDir,
      BRAWN_AUTO_OPEN_PANEL: "0",
    };
    await run(dispatch(CONVERSATION), env);
    assert.equal(readState(stateDir, CONVERSATION)?.panel_pill_pending, undefined);
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), {});
  } finally {
    cleanup(stateDir);
  }
});

test("standalone mode never arms the sidecar pill", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "standalone");
    const env = { PLUGIN_DATA: stateDir };

    await run(dispatch(CONVERSATION), env);
    assert.equal(readState(stateDir, CONVERSATION)?.panel_pill_pending, undefined);
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), {});
  } finally {
    cleanup(stateDir);
  }
});

test("a pending pill is scoped to its exact conversation", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    const env = { PLUGIN_DATA: stateDir };

    await run(dispatch(CONVERSATION), env);
    // Another conversation's PreInvocation must not consume the pill.
    assert.deepEqual(await run(preInvocation(OTHER), env), {});
    assert.equal(readState(stateDir, CONVERSATION)?.panel_pill_pending, true);
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), expectedPill());
  } finally {
    cleanup(stateDir);
  }
});

test("safe non-UUID conversation ids arm and inject the pill", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    const env = { PLUGIN_DATA: stateDir };
    const safeId = "session_42";

    await run(dispatch(safeId), env);
    assert.equal(readState(stateDir, safeId)?.panel_pill_pending, true);
    assert.deepEqual(await run(preInvocation(safeId), env), expectedPill());
    assert.equal(readState(stateDir, safeId)?.panel_pill_shown, true);
  } finally {
    cleanup(stateDir);
  }
});

test("unsafe conversation ids never write outside conversation_state", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    const env = { PLUGIN_DATA: stateDir };

    await run(dispatch("../escape"), env);
    assert.deepEqual(await run(preInvocation("../escape"), env), {});
    assert.equal(fs.existsSync(path.join(stateDir, "conversation_state")), false);
  } finally {
    cleanup(stateDir);
  }
});

test("a stale daemon.json from a dead PID never arms or injects", async () => {
  const stateDir = tmp();
  try {
    writeDeadDaemon(stateDir, "sidecar");
    const env = { PLUGIN_DATA: stateDir };

    await run(dispatch(CONVERSATION), env);
    assert.equal(readState(stateDir, CONVERSATION)?.panel_pill_pending, undefined);
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), {});
  } finally {
    cleanup(stateDir);
  }
});

test("an explicit BRAWN_DAEMON_MODE override skips the liveness check", async () => {
  const stateDir = tmp();
  try {
    writeDeadDaemon(stateDir, "sidecar");
    const env = {
      PLUGIN_DATA: stateDir,
      BRAWN_DAEMON_MODE: "sidecar",
    };
    await run(dispatch(CONVERSATION), env);
    assert.equal(readState(stateDir, CONVERSATION)?.panel_pill_pending, true);
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), expectedPill());
  } finally {
    cleanup(stateDir);
  }
});

test("concurrent board, dispatch, and Stop hooks never drop each other's fields", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    const env = { PLUGIN_DATA: stateDir };
    await Promise.all([
      runAsync(dispatch(CONVERSATION), env),
      runAsync(boardTool(CONVERSATION), env),
      runAsync(boardTool(CONVERSATION), env),
      runAsync(stopPayload(CONVERSATION, true), env),
      runAsync(stopPayload(CONVERSATION, false), env),
    ]);

    const merged = readState(stateDir, CONVERSATION);
    assert.equal(merged?.native_board, true, JSON.stringify(merged));
    assert.equal(merged?.panel_pill_pending, true, JSON.stringify(merged));
    assert.equal(typeof merged?.fully_idle, "boolean", JSON.stringify(merged));

    // The pill still injects exactly once after the concurrent writes.
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), expectedPill());
    const final = readState(stateDir, CONVERSATION);
    assert.equal(final?.panel_pill_shown, true);
    assert.equal(final?.native_board, true);
    // One Stop wrote false and two wrote true, so the last write wins while
    // the field itself survives every competing merge.
    assert.equal(typeof final?.fully_idle, "boolean");
  } finally {
    cleanup(stateDir);
  }
});
