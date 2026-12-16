// Universal ACP (Agent Client Protocol, JSON-RPC 2.0 over stdio) executor adapter.
//
// Speaks standard newline-delimited JSON-RPC 2.0 over stdio (`initialize` ->
// `session/new` or `session/load` -> `session/prompt`, streaming `session/update`
// notifications verbatim to stdout.log) using pure Node built-ins with zero
// external runtime dependencies.

import * as fs from "node:fs";
import * as path from "node:path";

import { findExecutable, type EnvironmentCapabilities } from "../capabilities";
import { resolvePluginRoot } from "../../shared/constants";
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
 * Resolve the Node command that runs `acp_bridge`.
 *
 * Uses the bundled `dist/acp-bridge.mjs` whenever present (always true in
 * published builds and after `npm run build`), falling back to running
 * `src/jobs/executors/acp_bridge.ts` directly in unbuilt Node 22+ dev runs.
 */
function resolveAcpBridgeCommand(): string[] {
  const pluginRoot = resolvePluginRoot();
  const bundledPath = path.join(pluginRoot, "dist", "acp-bridge.mjs");
  if (fs.existsSync(bundledPath)) {
    return [process.execPath, bundledPath];
  }
  const sourcePath = path.join(pluginRoot, "src", "jobs", "executors", "acp_bridge.ts");
  if (fs.existsSync(sourcePath)) {
    const features = process.features as unknown as { typescript?: string | boolean };
    if (features?.typescript) {
      return [process.execPath, sourcePath];
    }
    const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
    if (major >= 22) {
      return [process.execPath, "--experimental-strip-types", sourcePath];
    }
  }
  return [process.execPath, bundledPath];
}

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
    return [resolveAcpBridgeCommand(), `${JSON.stringify(payload)}\n`];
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
