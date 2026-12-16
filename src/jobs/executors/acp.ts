// Universal ACP (Agent Client Protocol, JSON-RPC 2.0 over stdio) executor adapter.
//
// Speaks standard newline-delimited JSON-RPC 2.0 over stdio (`initialize` ->
// `session/new` or `session/load` -> `session/prompt`, streaming `session/update`
// notifications verbatim to stdout.log) using pure Node built-ins with zero
// external runtime dependencies.

import * as fs from "node:fs";
import * as path from "node:path";

import { findExecutable, type EnvironmentCapabilities } from "../capabilities";
import {
  PRIVATE_FILE_MODE,
  applyPrivateFileMode,
  resolveSpawnCommand,
} from "../../shared/utils";
import type {
  ExecutorAdapter,
  ExecutorCommandOptions,
  ExecutorResult,
} from "./types";

export interface AcpAdapterOptions {
  /** Stable identifier for this ACP executor adapter. */
  name: string;
  /** Human-facing product name. */
  label: string;
  /** CLI executable to spawn in ACP stdio mode. */
  cli: string;
  /** Optional arguments passed to the ACP CLI (e.g. `["acp"]`). */
  args?: string[];
  /** Actionable install hint shown when the CLI is missing. */
  installHint?: string;
  /** Platform override for cross-platform spawn resolution tests. */
  platform?: NodeJS.Platform;
}

export interface AcpTranscriptResult extends ExecutorResult {
  /** Concatenated assistant response text extracted from `session/update` events. */
  text: string;
  /** Terminal `stopReason` returned by `session/prompt`, if present. */
  stopReason: string | null;
}

const FAILURE_STOP_REASONS = new Set([
  "refusal",
  "cancelled",
  "canceled",
  "max_tokens",
  "max_turn_requests",
  "error",
  "failed",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExecutablePath(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveAcpExecutable(
  cli: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const trimmed = cli.trim();
  if (!trimmed) return null;
  if (trimmed.includes("/") || trimmed.includes("\\") || path.isAbsolute(trimmed)) {
    return isExecutablePath(trimmed, platform) ? trimmed : null;
  }
  return findExecutable(trimmed, env);
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      const piece = extractTextFromContent(item);
      if (piece) parts.push(piece);
    }
    return parts.join("");
  }
  if (isRecord(content)) {
    const blockType = typeof content.type === "string" ? content.type.trim().toLowerCase() : "";
    if ((!blockType || blockType === "text") && typeof content.text === "string") {
      return content.text;
    }
  }
  return "";
}

function formatJsonRpcError(error: unknown): string {
  if (typeof error === "string" && error.trim()) {
    return error.trim();
  }
  if (isRecord(error)) {
    const msg = typeof error.message === "string" ? error.message.trim() : "";
    const code =
      typeof error.code === "number" || typeof error.code === "string"
        ? String(error.code)
        : "";
    if (msg) {
      return msg;
    }
    if (code) {
      return `ACP JSON-RPC error (${code})`;
    }
  }
  return "ACP JSON-RPC error";
}

/**
 * Pure-Node inline stdio bridge that drives one ACP JSON-RPC 2.0 turn against
 * an arbitrary ACP server executable and forwards the server's NDJSON stream
 * verbatim to stdout so Brawn's runner and `parseAcpTranscript` observe the
 * exact protocol transcript.
 */
const ACP_STDIO_BRIDGE_SCRIPT = [
  '"use strict";',
  'const { spawn } = require("node:child_process");',
  'let rawCfg = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => { rawCfg += chunk; });',
  'process.stdin.on("end", () => {',
  '  let cfg;',
  '  try {',
  '    cfg = JSON.parse(rawCfg);',
  '  } catch (err) {',
  '    process.stderr.write("Invalid ACP bridge config: " + String(err && err.message || err) + "\\n");',
  '    process.exit(1);',
  '    return;',
  '  }',
  '  const child = spawn(cfg.cli, Array.isArray(cfg.args) ? cfg.args : [], {',
  '    cwd: cfg.cwd || process.cwd(),',
  '    env: process.env,',
  '    stdio: ["pipe", "pipe", "inherit"],',
  '    shell: false,',
  '    windowsHide: true,',
  '    windowsVerbatimArguments: cfg.windowsVerbatimArguments === true,',
  '  });',
  '  let done = false;',
  '  let sessionId = typeof cfg.resumeSessionId === "string" && cfg.resumeSessionId ? cfg.resumeSessionId : null;',
  '  const meta = {};',
  '  if (typeof cfg.model === "string" && cfg.model.trim()) meta.model = cfg.model.trim();',
  '  if (typeof cfg.reasoningEffort === "string" && cfg.reasoningEffort.trim() && cfg.reasoningEffort.trim() !== "inherit") {',
  '    meta.reasoningEffort = cfg.reasoningEffort.trim();',
  '  }',
  '  const hasMeta = Object.keys(meta).length > 0;',
  '  const send = (msg) => {',
  '    if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {',
  '      child.stdin.write(JSON.stringify(msg) + "\\n", "utf8");',
  '    }',
  '  };',
  '  const finish = (code) => {',
  '    if (done) return;',
  '    done = true;',
  '    process.exitCode = code;',
  '    try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch {}',
  '    const timer = setTimeout(() => {',
  '      try { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); } catch {}',
  '    }, 200);',
  '    if (typeof timer.unref === "function") timer.unref();',
  '  };',
  '  const forwardSignal = (sig) => {',
  '    try { if (child.exitCode === null && child.signalCode === null) child.kill(sig); } catch {}',
  '  };',
  '  process.on("SIGTERM", () => forwardSignal("SIGTERM"));',
  '  process.on("SIGINT", () => forwardSignal("SIGINT"));',
  '  child.stdin.on("error", () => {});',
  '  child.on("error", (err) => {',
  '    process.stderr.write("ACP spawn error: " + String(err && err.message || err) + "\\n");',
  '    done = true;',
  '    process.exitCode = err && err.code === "ENOENT" ? 127 : 1;',
  '  });',
  '  let buf = "";',
  '  const handleLine = (rawLine) => {',
  '    const line = rawLine.replace(/\\r$/, "");',
  '    if (!line.trim()) return;',
  '    process.stdout.write(line + "\\n");',
  '    let msg;',
  '    try { msg = JSON.parse(line); } catch { return; }',
  '    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;',
  '    if (msg.id !== undefined && msg.id !== null && typeof msg.method === "string") {',
  '      if (msg.method === "session/request_permission") {',
  '        const opts = msg.params && Array.isArray(msg.params.options) ? msg.params.options : [];',
  '        let chosen = null;',
  '        if (cfg.mode === "read_only") {',
  '          chosen = opts.find((o) => o && (o.kind === "reject_once" || o.kind === "reject_always")) || null;',
  '        } else {',
  '          chosen = opts.find((o) => o && (o.kind === "allow_once" || o.kind === "allow_always")) || opts[0] || null;',
  '        }',
  '        const outcome = chosen && typeof chosen.optionId === "string" && chosen.optionId',
  '          ? { outcome: "selected", optionId: chosen.optionId }',
  '          : { outcome: "cancelled" };',
  '        send({ jsonrpc: "2.0", id: msg.id, result: { outcome } });',
  '      } else {',
  '        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unsupported client method: " + msg.method } });',
  '      }',
  '      return;',
  '    }',
  '    if (msg.id === 1) {',
  '      if (msg.error) { finish(1); return; }',
  '      if (cfg.resumeSessionId) {',
  '        const params = { sessionId: cfg.resumeSessionId, cwd: cfg.cwd || process.cwd(), mcpServers: [] };',
  '        if (hasMeta) params._meta = meta;',
  '        send({ jsonrpc: "2.0", id: 2, method: "session/load", params });',
  '      } else {',
  '        const params = { cwd: cfg.cwd || process.cwd(), mcpServers: [] };',
  '        if (hasMeta) params._meta = meta;',
  '        send({ jsonrpc: "2.0", id: 2, method: "session/new", params });',
  '      }',
  '      return;',
  '    }',
  '    if (msg.id === 2) {',
  '      if (msg.error) { finish(1); return; }',
  '      const res = msg.result && typeof msg.result === "object" ? msg.result : {};',
  '      const returnedId = typeof res.sessionId === "string" && res.sessionId.trim()',
  '        ? res.sessionId.trim()',
  '        : (typeof res.session_id === "string" && res.session_id.trim() ? res.session_id.trim() : null);',
  '      if (returnedId) sessionId = returnedId;',
  '      if (!sessionId) {',
  '        process.stderr.write("ACP session response missing sessionId\\n");',
  '        finish(1);',
  '        return;',
  '      }',
  '      const params = { sessionId, prompt: [{ type: "text", text: String(cfg.prompt || "") }] };',
  '      if (hasMeta) params._meta = meta;',
  '      send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params });',
  '      return;',
  '    }',
  '    if (msg.id === 3) {',
  '      finish(msg.error ? 1 : 0);',
  '    }',
  '  };',
  '  child.stdout.setEncoding("utf8");',
  '  child.stdout.on("data", (chunk) => {',
  '    buf += chunk;',
  '    let nl;',
  '    while ((nl = buf.indexOf("\\n")) !== -1) {',
  '      const line = buf.slice(0, nl);',
  '      buf = buf.slice(nl + 1);',
  '      handleLine(line);',
  '    }',
  '  });',
  '  child.stdout.on("end", () => {',
  '    if (buf.trim()) { handleLine(buf); buf = ""; }',
  '  });',
  '  child.on("close", (code) => {',
  '    if (!done) {',
  '      done = true;',
  '      process.exitCode = typeof code === "number" && code !== 0 ? code : 1;',
  '    }',
  '  });',
  '  send({',
  '    jsonrpc: "2.0",',
  '    id: 1,',
  '    method: "initialize",',
  '    params: {',
  '      protocolVersion: 1,',
  '      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },',
  '      clientInfo: { name: "brawn", version: "1.0.0" },',
  '    },',
  '  });',
  '});',
].join("\n");

/**
 * Parse an ACP NDJSON/JSON-RPC 2.0 transcript (`stdoutPath`), extracting the
 * session id, assistant response text, terminal `stopReason`, and semantic
 * failure verdict, and persisting the summary to `lastMsgPath`.
 */
export function parseAcpTranscript(
  stdoutPath: string,
  lastMsgPath: string,
): AcpTranscriptResult {
  let raw = "";
  try {
    raw = fs.readFileSync(stdoutPath, "utf8");
  } catch {
    raw = "";
  }
  if (!raw.trim()) {
    return { sessionId: null, text: "", stopReason: null };
  }

  let sessionId: string | null = null;
  let stopReason: string | null = null;
  let failed = false;
  let failureReason: string | null = null;
  const textChunks: string[] = [];
  let fallbackResultText = "";

  const lines = raw.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(msg)) continue;

    // 1. JSON-RPC 2.0 error responses -> semantic failure verdict.
    if (msg.error !== undefined && msg.error !== null) {
      failed = true;
      failureReason = formatJsonRpcError(msg.error);
      continue;
    }

    // 2. JSON-RPC 2.0 `session/update` notifications.
    if (msg.method === "session/update" && isRecord(msg.params)) {
      const params = msg.params;
      const paramSid =
        typeof params.sessionId === "string" && params.sessionId.trim()
          ? params.sessionId.trim()
          : typeof params.session_id === "string" && params.session_id.trim()
            ? params.session_id.trim()
            : null;
      if (paramSid) {
        sessionId = paramSid;
      }

      const update = isRecord(params.update) ? params.update : params;
      const updateSid =
        typeof update.sessionId === "string" && update.sessionId.trim()
          ? update.sessionId.trim()
          : typeof update.session_id === "string" && update.session_id.trim()
            ? update.session_id.trim()
            : null;
      if (updateSid && !sessionId) {
        sessionId = updateSid;
      }

      const kind = String(
        update.sessionUpdate ?? update.session_update ?? update.type ?? "",
      )
        .trim()
        .toLowerCase();

      if (kind === "agent_message_chunk" || kind === "agent_message") {
        const piece =
          extractTextFromContent(update.content) ||
          (typeof update.text === "string" ? update.text : "") ||
          (typeof update.delta === "string" ? update.delta : "");
        if (piece) {
          textChunks.push(piece);
        }
      } else if (kind === "error" || kind === "session_error") {
        failed = true;
        const msgText =
          typeof update.message === "string" && update.message.trim()
            ? update.message.trim()
            : typeof update.error === "string" && update.error.trim()
              ? update.error.trim()
              : "ACP session reported an error";
        failureReason = msgText;
      }
      continue;
    }

    // 3. JSON-RPC 2.0 responses (`session/new`, `session/load`, `session/prompt`).
    if (isRecord(msg.result)) {
      const result = msg.result;
      const resSid =
        typeof result.sessionId === "string" && result.sessionId.trim()
          ? result.sessionId.trim()
          : typeof result.session_id === "string" && result.session_id.trim()
            ? result.session_id.trim()
            : null;
      if (resSid) {
        sessionId = resSid;
      }

      const rawStop =
        typeof result.stopReason === "string" && result.stopReason.trim()
          ? result.stopReason.trim()
          : typeof result.stop_reason === "string" && result.stop_reason.trim()
            ? result.stop_reason.trim()
            : null;
      if (rawStop) {
        stopReason = rawStop;
        const lowered = rawStop.toLowerCase();
        if (FAILURE_STOP_REASONS.has(lowered)) {
          failed = true;
          if (!failureReason) {
            const detail =
              typeof result.error === "string" && result.error.trim()
                ? result.error.trim()
                : typeof result.message === "string" && result.message.trim()
                  ? result.message.trim()
                  : null;
            failureReason = detail
              ? `${detail} (stopReason: ${rawStop})`
              : `ACP prompt stopped with reason: ${rawStop}`;
          }
        }
      }

      if (!fallbackResultText) {
        const direct =
          (typeof result.response === "string" && result.response) ||
          (typeof result.text === "string" && result.text) ||
          extractTextFromContent(result.content);
        if (direct) {
          fallbackResultText = direct;
        }
      }
    }
  }

  const text = (textChunks.length > 0 ? textChunks.join("") : fallbackResultText).trim();
  const summary = text || (failureReason ?? "");
  if (summary && lastMsgPath) {
    fs.writeFileSync(lastMsgPath, summary, {
      encoding: "utf8",
      mode: PRIVATE_FILE_MODE,
    });
    applyPrivateFileMode(lastMsgPath);
  }

  return {
    sessionId,
    text,
    stopReason,
    ...(failed ? { failed: true, failureReason: failureReason ?? "ACP semantic failure" } : {}),
  };
}

/**
 * Factory creating a standards-based ACP (JSON-RPC 2.0 over stdio) `ExecutorAdapter`.
 */
export function createAcpAdapter(options: AcpAdapterOptions): ExecutorAdapter {
  const name = options.name.trim();
  const label = options.label.trim() || name;
  const cli = options.cli.trim();
  const args = Array.isArray(options.args) ? options.args.map((a) => String(a)) : [];
  const installHint =
    options.installHint?.trim() || `install ${label} (\`${cli}\`)`;
  const platform = options.platform ?? process.platform;

  const build = (
    cmdOptions: ExecutorCommandOptions,
    resumeSessionId: string | null,
  ): [string[], string | null] => {
    const env = cmdOptions.env ?? process.env;
    const executable = resolveAcpExecutable(cli, env, platform) || cli;
    const resolved = resolveSpawnCommand(executable, args, platform, env);
    const payload = {
      cli: resolved.command,
      args: resolved.args,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      cwd: cmdOptions.effectiveCwd,
      mode: cmdOptions.mode,
      prompt: cmdOptions.prompt,
      model: cmdOptions.model ?? null,
      reasoningEffort: cmdOptions.reasoningEffort ?? null,
      resumeSessionId,
    };
    return [[process.execPath, "-e", ACP_STDIO_BRIDGE_SCRIPT], `${JSON.stringify(payload)}\n`];
  };

  return {
    name,
    label,
    cli,
    installHint,

    buildCommand(cmdOptions: ExecutorCommandOptions): [string[], string | null] {
      return build(cmdOptions, null);
    },

    buildResumeCommand(
      cmdOptions: ExecutorCommandOptions,
      resumeSessionId: string,
    ): [string[], string | null] {
      return build(cmdOptions, resumeSessionId);
    },

    buildEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
      return { ...base, BRAWN_IN_WORKER: "1" };
    },

    isAvailable(capabilities: EnvironmentCapabilities): boolean {
      const record = capabilities as unknown as Record<string, unknown>;
      if (typeof record[name] === "boolean") {
        return record[name] as boolean;
      }
      return resolveAcpExecutable(cli, process.env, platform) !== null;
    },

    extractResult(stdoutPath: string, lastMsgPath: string): ExecutorResult {
      const parsed = parseAcpTranscript(stdoutPath, lastMsgPath);
      return {
        sessionId: parsed.sessionId,
        ...(parsed.failed
          ? { failed: true, failureReason: parsed.failureReason ?? null }
          : {}),
      };
    },

    missingMessage(): string {
      return (
        `Cannot start ${label} jobs because the \`${cli}\` CLI was not found on PATH. ` +
        `Install it (${installHint}), then restart the host application.`
      );
    },
  };
}
