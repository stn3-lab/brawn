// Antigravity CLI (`agy`) executor adapter.
//
// Runs `agy` in non-interactive headless print mode (`-p --output-format stream-json`)
// inside Brawn's isolated worker process / git worktree so the main Antigravity
// conversation stays idle and interruptible while leveraging Antigravity models.
//
// Always sets `BRAWN_IN_WORKER=1` and strips parent Desktop Antigravity routing
// variables so a child `agy` worker never collides with the host session or
// triggers recursive Brawn hooks.

import * as fs from "node:fs";

import * as stream_parser from "../../telemetry/stream_parser";
import { isExecutableFile } from "../../shared/executable";
import { findExecutable, type EnvironmentCapabilities } from "../capabilities";
import { isDict } from "../helpers";
import { PRIVATE_FILE_MODE, applyPrivateFileMode, expandHomePath } from "../../shared/utils";
import type {
  ExecutorAdapter,
  ExecutorCommandOptions,
  ExecutorResult,
} from "./types";

const VALID_AGY_EFFORTS = new Set(["low", "medium", "high", "max"]);

function normalizeAgyEffort(raw?: string): string | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  return VALID_AGY_EFFORTS.has(normalized) ? normalized : null;
}

/** Resolve the `agy` binary, honoring `BRAWN_AGY_BIN` before PATH/fallbacks. */
export function resolveAgyBin(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const override = (env.BRAWN_AGY_BIN ?? "").trim();
  if (override) {
    const expanded = expandHomePath(override);
    if (isExecutableFile(expanded, platform)) {
      return expanded;
    }
    return null;
  }
  return findExecutable("agy", env, platform);
}

function buildCommand(
  options: ExecutorCommandOptions,
  resumeSessionId: string | null,
): [string[], string | null] {
  const env = options.env ?? process.env;
  const effectivePrompt = options.prompt.startsWith("-")
    ? `Task:\n${options.prompt}`
    : options.prompt;
  const executable = resolveAgyBin(env) || "agy";
  const cmd = [
    executable,
    "-p",
    effectivePrompt,
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    "--dangerously-skip-permissions",
  ];
  if (resumeSessionId) {
    cmd.push("--conversation", resumeSessionId);
  }
  if (options.model) {
    cmd.push("--model", options.model);
  }
  const effort = normalizeAgyEffort(options.reasoningEffort);
  if (effort) {
    cmd.push("--effort", effort);
  }
  return [cmd, null];
}

/** Extract conversation id, summary, and semantic failure from an `agy` stream log. */
export function extractAgyResult(stdoutPath: string, lastMsgPath: string): ExecutorResult {
  let raw = "";
  try {
    raw = fs.readFileSync(stdoutPath, "utf8").trim();
  } catch {
    raw = "";
  }
  if (!raw) {
    return { sessionId: null };
  }

  const snapshot = stream_parser.parseText(raw);
  let sessionId: string | null = snapshot.session_id ?? null;
  let summary: string = snapshot.last_text || "";
  let failed = false;
  let failureReason: string | null = null;

  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isDict(event)) continue;

    if (event.event === "result" && isDict(event.result)) {
      const result = event.result;
      if (typeof result.conversation_id === "string" && result.conversation_id.trim()) {
        sessionId = result.conversation_id.trim();
      }
      if (typeof result.response === "string" && result.response.trim()) {
        summary = result.response.trim();
      }
      const status = String(result.status ?? "").trim().toUpperCase();
      const errText = typeof result.error === "string" ? result.error.trim() : "";
      if (errText || (status && status !== "SUCCESS")) {
        failed = true;
        failureReason = errText || `Antigravity CLI exited with status ${status}`;
        if (!summary) {
          summary = failureReason;
        }
      }
      break;
    }

    // Also handle single-envelope `--output-format json` fallback gracefully.
    if (typeof event.conversation_id === "string" && event.conversation_id.trim() && !sessionId) {
      sessionId = event.conversation_id.trim();
    }
    if (typeof event.response === "string" && event.response.trim() && !summary) {
      summary = event.response.trim();
    }
    if (typeof event.status === "string" && event.status.trim().toUpperCase() !== "SUCCESS" && !failed) {
      const errText = typeof event.error === "string" ? event.error.trim() : "";
      if (errText || event.status.trim().toUpperCase() !== "DONE") {
        failed = true;
        failureReason = errText || `Antigravity CLI exited with status ${event.status}`;
      }
    }
  }

  if (!summary) {
    summary = raw;
  }
  if (summary) {
    fs.writeFileSync(lastMsgPath, summary, {
      encoding: "utf8",
      mode: PRIVATE_FILE_MODE,
    });
    applyPrivateFileMode(lastMsgPath);
  }
  return {
    sessionId,
    ...(failed ? { failed: true, failureReason } : {}),
  };
}

export const agyAdapter: ExecutorAdapter = {
  name: "agy",
  label: "Antigravity CLI",
  cli: "agy",
  installHint: "Install Antigravity CLI (`agy`) and run `agy login`",

  buildCommand(options: ExecutorCommandOptions): [string[], string | null] {
    return buildCommand(options, null);
  },

  buildResumeCommand(
    options: ExecutorCommandOptions,
    resumeSessionId: string,
  ): [string[], string | null] {
    return buildCommand(options, resumeSessionId);
  },

  buildEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const child: NodeJS.ProcessEnv = { ...base, BRAWN_IN_WORKER: "1" };
    // Detach child `agy` from the parent Desktop Antigravity conversation so it
    // never overwrites host conversation routing or inherits stale host RPC state.
    delete child.ANTIGRAVITY_CONVERSATION_ID;
    delete child.ANTIGRAVITY_LS_ADDRESS;
    delete child.ANTIGRAVITY_CSRF_TOKEN;
    delete child.ANTIGRAVITY_PROJECT_ID;
    return child;
  },

  isAvailable(capabilities: EnvironmentCapabilities): boolean {
    return Boolean(capabilities.agy);
  },

  extractResult(stdoutPath: string, lastMsgPath: string): ExecutorResult {
    return extractAgyResult(stdoutPath, lastMsgPath);
  },

  missingMessage(): string {
    return (
      "Cannot start Antigravity CLI jobs because `agy` was not found on PATH. " +
      "Install Antigravity CLI (`agy`, or set BRAWN_AGY_BIN), sign in with `agy login`, then restart Antigravity. " +
      "Brawn's Context & Usage monitor and dashboard still work standalone without external CLIs."
    );
  },
};
