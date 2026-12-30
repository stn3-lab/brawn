import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "vitest";

import { createAcpAdapter, parseAcpTranscript } from "./acp";
import { rmWithRetry } from "../../shared/utils";

const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()!;
    rmWithRetry(dir);
  }
});

/**
 * Write a real Node stdio JSON-RPC 2.0 ACP server script that speaks
 * `initialize`, `session/new`, `session/load`, `session/request_permission`,
 * `session/update`, and `session/prompt`, recording all client messages to
 * `recordPath` so tests can verify the exact wire handshake.
 */
function writeFakeAcpServer(
  dir: string,
  options: {
    recordPath: string;
    stopReason?: string;
    rpcErrorOnMethod?: string;
    requestPermission?: boolean;
  },
): string {
  const scriptPath = path.join(dir, "fake-acp-server.cjs");
  const script = `
"use strict";
const fs = require("node:fs");
const readline = require("node:readline");

const recordPath = ${JSON.stringify(options.recordPath)};
const stopReason = ${JSON.stringify(options.stopReason ?? "end_turn")};
const rpcErrorOnMethod = ${JSON.stringify(options.rpcErrorOnMethod ?? null)};
const requestPermission = ${JSON.stringify(Boolean(options.requestPermission))};

const received = [];
let activeSessionId = "acp-sess-001";
let pendingPromptId = null;

function persist() {
  fs.writeFileSync(recordPath, JSON.stringify(received, null, 2), "utf8");
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  received.push(msg);
  persist();

  if (rpcErrorOnMethod && msg.method === rpcErrorOnMethod) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32001, message: "Simulated failure on " + msg.method },
    });
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "fake-acp-agent", version: "0.1.0" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    activeSessionId = "acp-sess-fresh-77";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: activeSessionId },
    });
    return;
  }

  if (msg.method === "session/load") {
    activeSessionId = msg.params.sessionId;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: activeSessionId },
    });
    return;
  }

  if (msg.method === "session/prompt") {
    const promptText =
      Array.isArray(msg.params.prompt) && msg.params.prompt[0]
        ? msg.params.prompt[0].text
        : "";
    if (requestPermission) {
      pendingPromptId = msg.id;
      send({
        jsonrpc: "2.0",
        id: 900,
        method: "session/request_permission",
        params: {
          sessionId: activeSessionId,
          toolCall: { toolCallId: "tc-1", title: "Write file" },
          options: [
            { optionId: "opt-allow", kind: "allow_once", name: "Allow once" },
            { optionId: "opt-reject", kind: "reject_once", name: "Reject once" },
          ],
        },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "internal reasoning..." },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Echo: " },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: promptText },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason },
    });
    return;
  }

  // Response to our server -> client permission request.
  if (msg.id === 900 && pendingPromptId !== null) {
    const outcome = msg.result && msg.result.outcome ? msg.result.outcome : {};
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Permission=" + String(outcome.optionId || outcome.outcome) },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: pendingPromptId,
      result: { stopReason },
    });
    pendingPromptId = null;
  }
});
`;
  fs.writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

describe("ACP universal executor adapter", () => {
  it("builds fresh and resume commands with metadata and isolated env", () => {
    const adapter = createAcpAdapter({
      name: "opencode",
      label: "OpenCode ACP",
      cli: process.execPath,
      args: ["acp"],
      installHint: "npm install -g opencode-ai",
    });

    assert.equal(adapter.name, "opencode");
    assert.equal(adapter.label, "OpenCode ACP");
    assert.equal(adapter.cli, process.execPath);
    assert.equal(adapter.installHint, "npm install -g opencode-ai");
    assert.match(adapter.missingMessage(), /OpenCode ACP/);
    assert.match(adapter.missingMessage(), /npm install -g opencode-ai/);

    assert.equal(
      adapter.isAvailable({ dsh: false, claude: false, codex: false, agentapi: false }),
      true,
    );
    assert.equal(
      adapter.isAvailable({
        dsh: false,
        claude: false,
        codex: false,
        agentapi: false,
        opencode: false,
      } as any),
      false,
    );

    const env = adapter.buildEnvironment({ PATH: "/usr/bin" });
    assert.equal(env.BRAWN_IN_WORKER, "1");
    assert.equal(env.PATH, "/usr/bin");

    const [freshCmd, freshStdin] = adapter.buildCommand({
      prompt: "Implement feature X",
      effectiveCwd: "/tmp/repo",
      mode: "workspace_write",
      lastMsgPath: "/tmp/last.md",
      model: "claude-sonnet-4-5",
      reasoningEffort: "high",
    });
    assert.equal(freshCmd[0], process.execPath);
    const bridgeScript = freshCmd[freshCmd.length - 1];
    assert.match(bridgeScript, /(?:dist[/\\]acp-bridge\.mjs|src[/\\]jobs[/\\]executors[/\\]acp_bridge\.ts)$/);
    assert.ok(fs.existsSync(bridgeScript), `expected ACP bridge script to exist: ${bridgeScript}`);
    assert.ok(freshStdin);
    const freshCfg = JSON.parse(freshStdin);
    assert.equal(freshCfg.cli, process.execPath);
    assert.deepEqual(freshCfg.args, ["acp"]);
    assert.equal(freshCfg.prompt, "Implement feature X");
    assert.equal(freshCfg.model, "claude-sonnet-4-5");
    assert.equal(freshCfg.reasoningEffort, "high");
    assert.equal(freshCfg.resumeSessionId, null);

    const [, resumeStdin] = adapter.buildResumeCommand(
      {
        prompt: "Continue task",
        effectiveCwd: "/tmp/repo",
        mode: "read_only",
        lastMsgPath: "/tmp/last.md",
      },
      "sess-99",
    );
    assert.ok(resumeStdin);
    const resumeCfg = JSON.parse(resumeStdin);
    assert.equal(resumeCfg.resumeSessionId, "sess-99");
    assert.equal(resumeCfg.mode, "read_only");
  });

  it("parses ACP NDJSON transcripts for sessionId, assistant text, and semantic failures", () => {
    const dir = makeTempDir("brawn-acp-parse-");
    const stdoutPath = path.join(dir, "stdout.log");
    const lastMsgPath = path.join(dir, "last_message.md");

    // 1. Missing/empty file -> clean empty result
    assert.deepEqual(parseAcpTranscript(stdoutPath, lastMsgPath), {
      sessionId: null,
      text: "",
      stopReason: null,
    });

    // 2. Normal NDJSON stream with noise, thought chunks, and multi-chunk text
    const okStream = [
      "banner line not json",
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "sess-abc" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-abc",
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "secret thought" },
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-abc",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "All tests " },
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-abc",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: [{ type: "text", text: "passed." }],
          },
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }),
    ].join("\n");
    fs.writeFileSync(stdoutPath, `${okStream}\n`, "utf8");

    const okResult = parseAcpTranscript(stdoutPath, lastMsgPath);
    assert.equal(okResult.sessionId, "sess-abc");
    assert.equal(okResult.text, "All tests passed.");
    assert.equal(okResult.stopReason, "end_turn");
    assert.equal(okResult.failed, undefined);
    assert.equal(fs.readFileSync(lastMsgPath, "utf8"), "All tests passed.");

    // 3. Semantic failure via stopReason: refusal
    const refusalStream = [
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "sess-refuse" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "refusal" } }),
    ].join("\n");
    fs.writeFileSync(stdoutPath, `${refusalStream}\n`, "utf8");
    const refusalResult = parseAcpTranscript(stdoutPath, lastMsgPath);
    assert.equal(refusalResult.sessionId, "sess-refuse");
    assert.equal(refusalResult.stopReason, "refusal");
    assert.equal(refusalResult.failed, true);
    assert.match(String(refusalResult.failureReason), /refusal/);

    // 4. Semantic failure via JSON-RPC 2.0 error object
    const rpcErrStream = [
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "sess-err" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        error: { code: -32603, message: "Model quota exhausted" },
      }),
    ].join("\n");
    fs.writeFileSync(stdoutPath, `${rpcErrStream}\n`, "utf8");
    const rpcErrResult = parseAcpTranscript(stdoutPath, lastMsgPath);
    assert.equal(rpcErrResult.sessionId, "sess-err");
    assert.equal(rpcErrResult.failed, true);
    assert.equal(rpcErrResult.failureReason, "Model quota exhausted");
    assert.equal(fs.readFileSync(lastMsgPath, "utf8"), "Model quota exhausted");
  });

  it("executes full fresh & resume handshakes against a real fake-Node stdio ACP server", () => {
    const dir = makeTempDir("brawn-acp-e2e-");
    const recordPath = path.join(dir, "recorded.json");
    const serverScript = writeFakeAcpServer(dir, { recordPath });

    const adapter = createAcpAdapter({
      name: "fake-acp",
      label: "Fake ACP",
      cli: process.execPath,
      args: [serverScript],
    });

    // 1. Fresh turn: initialize -> session/new -> session/prompt
    const stdoutPath = path.join(dir, "fresh-stdout.log");
    const lastMsgPath = path.join(dir, "fresh-last.md");
    const [freshCmd, freshStdin] = adapter.buildCommand({
      prompt: "Hello ACP",
      effectiveCwd: dir,
      mode: "workspace_write",
      lastMsgPath,
      model: "test-model",
      reasoningEffort: "medium",
    });

    const freshRun = spawnSync(freshCmd[0], freshCmd.slice(1), {
      cwd: dir,
      input: freshStdin ?? "",
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(freshRun.status, 0, `stderr: ${freshRun.stderr}`);
    fs.writeFileSync(stdoutPath, freshRun.stdout, "utf8");

    const freshExtracted = adapter.extractResult(stdoutPath, lastMsgPath);
    assert.equal(freshExtracted.sessionId, "acp-sess-fresh-77");
    assert.equal(freshExtracted.failed, undefined);
    assert.equal(fs.readFileSync(lastMsgPath, "utf8"), "Echo: Hello ACP");

    const freshMessages = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    assert.deepEqual(
      freshMessages.map((m: any) => m.method),
      ["initialize", "session/new", "session/prompt"],
    );
    assert.equal(freshMessages[2].params.sessionId, "acp-sess-fresh-77");
    assert.equal(freshMessages[2].params._meta.model, "test-model");
    assert.equal(freshMessages[2].params._meta.reasoningEffort, "medium");

    // 2. Resume turn: initialize -> session/load -> session/prompt
    const resumeStdoutPath = path.join(dir, "resume-stdout.log");
    const resumeLastMsgPath = path.join(dir, "resume-last.md");
    const [resumeCmd, resumeStdin] = adapter.buildResumeCommand(
      {
        prompt: "Follow-up turn",
        effectiveCwd: dir,
        mode: "workspace_write",
        lastMsgPath: resumeLastMsgPath,
      },
      "acp-sess-fresh-77",
    );

    const resumeRun = spawnSync(resumeCmd[0], resumeCmd.slice(1), {
      cwd: dir,
      input: resumeStdin ?? "",
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(resumeRun.status, 0, `stderr: ${resumeRun.stderr}`);
    fs.writeFileSync(resumeStdoutPath, resumeRun.stdout, "utf8");

    const resumeParsed = parseAcpTranscript(resumeStdoutPath, resumeLastMsgPath);
    assert.equal(resumeParsed.sessionId, "acp-sess-fresh-77");
    assert.equal(resumeParsed.text, "Echo: Follow-up turn");
    assert.equal(resumeParsed.stopReason, "end_turn");

    const resumeMessages = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    assert.deepEqual(
      resumeMessages.map((m: any) => m.method),
      ["initialize", "session/load", "session/prompt"],
    );
    assert.equal(resumeMessages[1].params.sessionId, "acp-sess-fresh-77");
  });

  it("handles permission requests by mode and surfaces JSON-RPC errors as semantic failures", () => {
    const dir = makeTempDir("brawn-acp-perm-");
    const recordPath = path.join(dir, "recorded.json");

    // 1. Permission handling: workspace_write allows, read_only rejects
    const permServer = writeFakeAcpServer(dir, {
      recordPath,
      requestPermission: true,
    });
    const permAdapter = createAcpAdapter({
      name: "perm-acp",
      label: "Perm ACP",
      cli: process.execPath,
      args: [permServer],
    });

    for (const [mode, expectedOption] of [
      ["workspace_write", "opt-allow"],
      ["read_only", "opt-reject"],
    ] as const) {
      const outPath = path.join(dir, `${mode}-stdout.log`);
      const lastPath = path.join(dir, `${mode}-last.md`);
      const [cmd, stdin] = permAdapter.buildCommand({
        prompt: "Test permission",
        effectiveCwd: dir,
        mode,
        lastMsgPath: lastPath,
      });
      const res = spawnSync(cmd[0], cmd.slice(1), {
        cwd: dir,
        input: stdin ?? "",
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(res.status, 0, `stderr: ${res.stderr}`);
      fs.writeFileSync(outPath, res.stdout, "utf8");
      const parsed = parseAcpTranscript(outPath, lastPath);
      assert.equal(parsed.text, `Permission=${expectedOption}`);
    }

    // 2. JSON-RPC error during session/prompt exits non-zero and records failure reason
    const errServer = writeFakeAcpServer(dir, {
      recordPath,
      rpcErrorOnMethod: "session/prompt",
    });
    const errAdapter = createAcpAdapter({
      name: "err-acp",
      label: "Err ACP",
      cli: process.execPath,
      args: [errServer],
    });
    const errOutPath = path.join(dir, "err-stdout.log");
    const errLastPath = path.join(dir, "err-last.md");
    const [errCmd, errStdin] = errAdapter.buildCommand({
      prompt: "Trigger error",
      effectiveCwd: dir,
      mode: "workspace_write",
      lastMsgPath: errLastPath,
    });
    const errRun = spawnSync(errCmd[0], errCmd.slice(1), {
      cwd: dir,
      input: errStdin ?? "",
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(errRun.status, 1);
    fs.writeFileSync(errOutPath, errRun.stdout, "utf8");
    const errExtracted = errAdapter.extractResult(errOutPath, errLastPath);
    assert.equal(errExtracted.failed, true);
    assert.equal(errExtracted.failureReason, "Simulated failure on session/prompt");
  });

  it("unwraps Windows .cmd npm shims via resolveSpawnCommand so ACP bridge runs with shell: false", () => {
    const dir = makeTempDir("brawn-acp-win-shim-");
    const entryJs = path.join(dir, "opencode-cli.mjs");
    const cmdShim = path.join(dir, "opencode.cmd");
    fs.writeFileSync(entryJs, "console.log('acp');\n", "utf8");
    fs.writeFileSync(
      cmdShim,
      [
        "@ECHO off",
        'IF EXIST "%~dp0\\node.exe" (',
        '  SET "_prog=%~dp0\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        ")",
        '"%_prog%" "%~dp0\\opencode-cli.mjs" %*',
        "",
      ].join("\r\n"),
      "utf8",
    );

    const adapter = createAcpAdapter({
      name: "opencode-win",
      label: "OpenCode ACP",
      cli: cmdShim,
      args: ["acp"],
      platform: "win32",
    });

    const [, stdin] = adapter.buildCommand({
      prompt: "Hello Windows",
      effectiveCwd: dir,
      mode: "read_only",
      lastMsgPath: path.join(dir, "last.md"),
    });
    assert.ok(stdin);
    const cfg = JSON.parse(stdin);
    assert.equal(cfg.cli, process.execPath);
    assert.deepEqual(cfg.args, [entryJs, "acp"]);
  });
});
