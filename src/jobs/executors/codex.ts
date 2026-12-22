// Codex executor adapter.

import * as fs from "node:fs";

import * as stream_parser from "../../telemetry/stream_parser";
import { findExecutable, type EnvironmentCapabilities } from "../capabilities";
import { PRIVATE_FILE_MODE, applyPrivateFileMode } from "../../shared/utils";
import type {
  ExecutorAdapter,
  ExecutorCommandOptions,
  ExecutorResult,
} from "./types";

function normalizeCodexReasoningEffort(raw?: string): string | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "low" || normalized === "medium" || normalized === "high") {
    return normalized;
  }
  if (normalized === "max") {
    return "high";
  }
  return null;
}

function buildCommand(
  options: ExecutorCommandOptions,
  resumeSessionId: string | null,
): [string[], string | null] {
  const sandbox = options.mode === "read_only" ? "read-only" : "workspace-write";
  const executable = findExecutable("codex", options.env ?? process.env) || "codex";
  const effort = normalizeCodexReasoningEffort(options.reasoningEffort);
  const effortArgs = effort ? ["-c", `model_reasoning_effort="${effort}"`] : [];
  let cmd: string[];
  if (resumeSessionId) {
    cmd = [
      executable,
      "-a",
      "never",
      ...effortArgs,
      "-s",
      sandbox,
      "-C",
      options.effectiveCwd,
      "exec",
      "resume",
      resumeSessionId,
      "--json",
      "-o",
      options.lastMsgPath,
    ];
  } else {
    cmd = [
      executable,
      "-a",
      "never",
      ...effortArgs,
      "exec",
      "-C",
      options.effectiveCwd,
      "-s",
      sandbox,
      "--json",
      "-o",
      options.lastMsgPath,
    ];
  }
  if (options.isGit === false) {
    cmd.push("--skip-git-repo-check");
  }
  if (options.model) {
    cmd.push("-m", options.model);
  }
  cmd.push("-");
  return [cmd, options.prompt];
}

/** Extract thread_id, last event label, and fallback text from Codex JSONL. */
export function scanCodexJsonl(
  stdoutPath: string,
  preloadedRaw?: string,
): [string | null, string | null, string] {
  const snapshot =
    preloadedRaw !== undefined
      ? stream_parser.parseText(preloadedRaw)
      : stream_parser.parseStdout(stdoutPath, "codex");
  return [
    snapshot.session_id ?? null,
    snapshot.last_event ?? null,
    snapshot.last_text ?? "",
  ];
}

export const codexAdapter: ExecutorAdapter = {
  name: "codex",
  label: "Codex",
  cli: "codex",
  installHint: "npm install -g @openai/codex",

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
    return base;
  },

  isAvailable(capabilities: EnvironmentCapabilities): boolean {
    return Boolean(capabilities.codex);
  },

  extractResult(
    stdoutPath: string,
    lastMsgPath: string,
    preloadedRaw?: string,
  ): ExecutorResult {
    const [sessionId, , fallback] = scanCodexJsonl(stdoutPath, preloadedRaw);
    if (!fs.existsSync(lastMsgPath) && fallback) {
      fs.writeFileSync(lastMsgPath, fallback, {
        encoding: "utf8",
        mode: PRIVATE_FILE_MODE,
      });
      applyPrivateFileMode(lastMsgPath);
    }
    return { sessionId };
  },

  missingMessage(): string {
    return (
      "Cannot start Codex jobs because the `codex` CLI was not found on PATH. " +
      "Install it (npm install -g @openai/codex), then restart Antigravity. " +
      "Brawn's Context & Usage monitor and dashboard still work standalone without external CLIs."
    );
  },
};
