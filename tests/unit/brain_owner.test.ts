import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import {
  BRAIN_RPC_STALE_SEC,
  clearBrainRpcCache,
  detectBrainActivitySync,
  queryConversationRunState,
  recordBrainRunning,
} from "../../src/cockpit/brain_state";
import { rmWithRetry } from "../../src/shared/utils";

function tmp(prefix = "brawn-brain-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      rmWithRetry(dir);
    } catch {
      // ignore
    }
  }
}

function writeHub(
  daemonDir: string,
  options: { pid: number; port: number; token: string },
): void {
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.writeFileSync(
    path.join(daemonDir, `hub_${options.port}.json`),
    JSON.stringify({
      pid: options.pid,
      httpPort: options.port,
      httpsPort: options.port + 1,
      lsVersion: "2.39.0",
      csrfToken: options.token,
    }),
  );
}

test("brain RPC queries only the presence-lock owner, never the env hub", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const presence = path.join(base, "presence");
  const conversation = "ffffffff-1111-4111-8111-111111111111";
  const requests: Array<{ token: string; conversationId: string }> = [];
  const makeServer = (label: string): http.Server =>
    http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        requests.push({
          token: `${label}:${String(req.headers["x-antigravity-csrf-token"] ?? "")}`,
          conversationId: JSON.parse(body || "{}").conversationId,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ state: { runState: "RUN_STATE_RUNNING" } }));
      });
    });
  const ownerServer = makeServer("owner");
  const otherServer = makeServer("other");
  try {
    await new Promise<void>((resolve) =>
      ownerServer.listen(0, "127.0.0.1", resolve),
    );
    await new Promise<void>((resolve) =>
      otherServer.listen(0, "127.0.0.1", resolve),
    );
    const ownerPort = (ownerServer.address() as { port: number }).port;
    const otherPort = (otherServer.address() as { port: number }).port;
    writeHub(daemon, { pid: 111, port: ownerPort, token: "owner-csrf" });
    writeHub(daemon, { pid: 222, port: otherPort, token: "other-csrf" });
    fs.mkdirSync(presence, { recursive: true });
    fs.writeFileSync(path.join(presence, `${conversation}.lock`), "");

    // Fresh local evidence keeps RUN_STATE_RUNNING authoritative.
    const transcript = path.join(
      base,
      "brain",
      conversation,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        content: "still working",
      })}\n`,
    );

    clearBrainRpcCache();
    const rpcResult = await queryConversationRunState(conversation, {
      hostDataDir: base,
      daemonDir: daemon,
      presenceDir: presence,
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${otherPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "other-csrf",
      },
      isPidAlive: () => true,
      lockOwnerResolver: () => 111,
    });
    const result = detectBrainActivitySync({
      stateDir: base,
      conversationId: conversation,
      hostDataDir: base,
      now: Date.now() / 1000,
      rpcResult,
    });
    assert.equal(result.brain_active, true);
    assert.equal(result.source, "ls_rpc");
    assert.deepEqual(requests, [
      { token: "owner:owner-csrf", conversationId: conversation },
    ]);
  } finally {
    await new Promise<void>((resolve) => ownerServer.close(() => resolve()));
    await new Promise<void>((resolve) => otherServer.close(() => resolve()));
    clearBrainRpcCache();
    cleanup(base);
  }
});

test("an indeterminate lock with one visible hub never queries LS RPC", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const presence = path.join(base, "presence");
  const conversation = "ffffffff-9999-4999-8999-999999999999";
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ state: { runState: "RUN_STATE_RUNNING" } }));
  });
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const port = (server.address() as { port: number }).port;
    writeHub(daemon, { pid: 111, port, token: "csrf-owner" });
    fs.mkdirSync(presence, { recursive: true });
    fs.writeFileSync(path.join(presence, `${conversation}.lock`), "");
    clearBrainRpcCache();
    const rpcResult = await queryConversationRunState(conversation, {
      hostDataDir: base,
      daemonDir: daemon,
      presenceDir: presence,
      isPidAlive: () => true,
      lockOwnerResolver: () => {
        throw new Error("lsof timed out");
      },
    });
    const result = detectBrainActivitySync({
      stateDir: base,
      conversationId: conversation,
      hostDataDir: base,
      now: Date.now() / 1000,
      rpcResult,
    });
    assert.equal(requests, 0, "indeterminate ownership must skip LS RPC");
    assert.notEqual(result.source, "ls_rpc");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearBrainRpcCache();
    cleanup(base);
  }
});

test("a stale RUN_STATE_RUNNING is downgraded to idle with reason rpc_stale", async () => {
  const base = tmp();
  const conversation = "aaaaaaaa-2222-4222-8222-222222222222";
  try {
    const transcript = path.join(
      base,
      "brain",
      conversation,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        content: "finished a long time ago",
        tool_calls: [],
      })}\n`,
    );
    const now = Date.now() / 1000;
    const old = now - BRAIN_RPC_STALE_SEC - 60;
    fs.utimesSync(transcript, old, old);

    const result = detectBrainActivitySync({
      stateDir: base,
      conversationId: conversation,
      antigravityDir: base,
      now,
      rpcResult: true,
    });
    assert.equal(result.brain_active, false);
    assert.equal(result.source, "ls_rpc");
    assert.equal(result.reason, "rpc_stale");
  } finally {
    cleanup(base);
  }
});

test("a 150s thinking gap is not stale while a fresh hook is running", async () => {
  const base = tmp();
  const conversation = "cccccccc-4444-4444-8444-444444444444";
  try {
    const now = Date.now() / 1000;
    recordBrainRunning(base, conversation, now - 150);
    const result = detectBrainActivitySync({
      stateDir: base,
      conversationId: conversation,
      antigravityDir: base,
      now,
      rpcResult: true,
    });
    assert.equal(result.brain_active, true);
    assert.equal(result.reason, "RUN_STATE_RUNNING");
  } finally {
    cleanup(base);
  }
});

test("a 150s quiet pause without contradicting idle evidence stays running", async () => {
  const base = tmp();
  const conversation = "dddddddd-5555-4555-8555-555555555555";
  try {
    const transcript = path.join(
      base,
      "brain",
      conversation,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        content: "long reasoning turn",
      })}\n`,
    );
    const now = Date.now() / 1000;
    const at = now - 150;
    fs.utimesSync(transcript, at, at);
    const result = detectBrainActivitySync({
      stateDir: base,
      conversationId: conversation,
      antigravityDir: base,
      now,
      rpcResult: true,
      rpcStaleSec: BRAIN_RPC_STALE_SEC,
    });
    assert.equal(result.brain_active, true);
    assert.equal(result.source, "ls_rpc");
  } finally {
    cleanup(base);
  }
});

test("a >300s quiet pause with a completed turn downgrades to rpc_stale", async () => {
  const base = tmp();
  const conversation = "eeeeeeee-6666-4666-8666-666666666666";
  try {
    const transcript = path.join(
      base,
      "brain",
      conversation,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        content: "finished",
        tool_calls: [],
      })}\n`,
    );
    const now = Date.now() / 1000;
    const at = now - (BRAIN_RPC_STALE_SEC + 5);
    fs.utimesSync(transcript, at, at);
    const result = detectBrainActivitySync({
      stateDir: base,
      conversationId: conversation,
      antigravityDir: base,
      now,
      rpcResult: true,
    });
    assert.equal(result.brain_active, false);
    assert.equal(result.reason, "rpc_stale");
  } finally {
    cleanup(base);
  }
});

test("a fresh pending transcript keeps RUN_STATE_RUNNING authoritative", async () => {
  const base = tmp();
  const conversation = "bbbbbbbb-3333-4333-8333-333333333333";
  try {
    const transcript = path.join(
      base,
      "brain",
      conversation,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        content: "new turn",
      })}\n`,
    );
    const result = detectBrainActivitySync({
      stateDir: base,
      conversationId: conversation,
      antigravityDir: base,
      now: Date.now() / 1000,
      rpcResult: true,
    });
    assert.equal(result.brain_active, true);
    assert.equal(result.source, "ls_rpc");
  } finally {
    cleanup(base);
  }
});
