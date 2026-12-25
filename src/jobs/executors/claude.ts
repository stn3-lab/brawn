// Claude Code executor adapter.

import * as fs from "node:fs";

import { parseStdout, parseText } from "../../telemetry/parsers/tracker";
import { findExecutable, type EnvironmentCapabilities } from "../capabilities";
import { isDict } from "../helpers";
import { PRIVATE_FILE_MODE, applyPrivateFileMode } from "../../shared/utils";
import type {
  ExecutorAdapter,
  ExecutorCommandOptions,
  ExecutorResult,
} from "./types";

function normalizeClaudeEffort(raw?: string): string | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "low" ||
    normalized === "medium" ||
    normalized === "high" ||
    normalized === "max"
  ) {
    return normalized;
  }
  return null;
}

const REVIEWER_MAX_TURNS_DEFAULT = 25;

function reviewerMaxTurns(env: Record<string, string | undefined>): number {
  const raw = env.BRAWN_CLAUDE_REVIEWER_MAX_TURNS;
  if (typeof raw !== "string" || !raw.trim()) {
    return REVIEWER_MAX_TURNS_DEFAULT;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 1) {
    return REVIEWER_MAX_TURNS_DEFAULT;
  }
  return Math.min(Math.trunc(parsed), 1000);
}

function buildCommand(
  options: ExecutorCommandOptions,
  resumeSessionId: string | null,
): [string[], string | null] {
  const effectivePrompt = options.prompt.startsWith("-")
    ? `Task:\n${options.prompt}`
    : options.prompt;
  const executable =
    findExecutable("claude", options.env ?? process.env) || "claude";
  const cmd = [executable, "-p", effectivePrompt, "--output-format", "stream-json", "--verbose"];
  if (resumeSessionId) {
    cmd.push("--resume", resumeSessionId);
  }
  if (options.model) {
    cmd.push("--model", options.model);
  }
  const effort = normalizeClaudeEffort(options.reasoningEffort);
  if (effort) {
    cmd.push("--effort", effort);
  }
  if (options.mode === "read_only") {
    cmd.push(
      "--permission-mode",
      "dontAsk",
      "--tools",
      "Read,Glob,Grep,Bash",
      "--allowedTools",
      "Read,Glob,Grep,Bash(git diff*),Bash(git status*),Bash(git log*),Bash(git show*)",
      "--disallowedTools",
      "Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch",
    );
  } else {
    cmd.push(
      "--permission-mode",
      "acceptEdits",
      "--allowedTools",
      "Read,Edit,Write,MultiEdit,Glob,Grep,Bash",
      "--disallowedTools",
      "Bash(rm -rf /*),Bash(rm -rf ~*),Bash(git push --force*),Bash(git reset --hard*)",
    );
  }
  if (options.mode === "read_only" || options.role === "reviewer") {
    cmd.push("--max-turns", String(reviewerMaxTurns(options.env ?? process.env)));
  }
  return [cmd, null];
}

/** Extract session id + summary from a Claude Code stream log, writing last_message.md. */
export function extractClaudeResult(
  stdoutPath: string,
  lastMsgPath: string,
  preloadedRaw?: string,
): [string | null, string] {
  let raw = "";
  if (preloadedRaw !== undefined) {
    raw = preloadedRaw.trim();
  } else {
    try {
      raw = fs.readFileSync(stdoutPath, "utf8").trim();
    } catch {
      raw = "";
    }
  }
  if (!raw) {
    return [null, ""];
  }

  const snapshot =
    preloadedRaw !== undefined
      ? parseStdout(stdoutPath, "claude")
      : parseText(raw);
  let sessionId: string | null = snapshot.session_id ?? null;
  let summary: string = snapshot.last_text || "";

  let whole: unknown;
  let parsedWhole = false;
  try {
    whole = JSON.parse(raw);
    parsedWhole = true;
  } catch {
    parsedWhole = false;
  }

  if (parsedWhole) {
    if (isDict(whole)) {
      sessionId = whole.session_id || whole.sessionId || sessionId;
      if (typeof whole.result === "string") {
        summary = whole.result;
      } else if (whole.error) {
        summary = String(whole.error);
      }
    }
  } else {
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let event: unknown;
      try {
        event = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (!isDict(event)) {
        continue;
      }
      if (typeof event.result === "string") {
        summary = event.result;
        sessionId = event.session_id || event.sessionId || sessionId;
        break;
      }
      if (typeof event.error === "string" && !summary) {
        summary = event.error;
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
  return [sessionId, summary];
}

export const claudeAdapter: ExecutorAdapter = {
  name: "claude",
  label: "Claude Code",
  cli: "claude",
  installHint: "npm install -g @anthropic-ai/claude-code",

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
    return Boolean(capabilities.claude);
  },

  extractResult(
    stdoutPath: string,
    lastMsgPath: string,
    preloadedRaw?: string,
  ): ExecutorResult {
    const [sessionId] = extractClaudeResult(stdoutPath, lastMsgPath, preloadedRaw);
    return { sessionId };
  },

  missingMessage(): string {
    return (
      "Cannot start Claude Code jobs because the `claude` CLI was not found on PATH. " +
      "Install it (npm install -g @anthropic-ai/claude-code), then restart Antigravity. " +
      "Brawn's Context & Usage monitor and dashboard still work standalone without external CLIs."
    );
  },
};
