// Executor registry: the single lookup point for per-executor adapters.

import { VALID_EXECUTORS } from "../types";
import type { CliBuildExtras } from "../types";
import { agyAdapter } from "./agy";
import { claudeAdapter } from "./claude";
import { codexAdapter } from "./codex";
import { dshAdapter } from "./dsh";
import type {
  ExecutorAdapter,
  ExecutorCommandOptions,
  ExecutorResult,
} from "./types";

const ADAPTERS: readonly ExecutorAdapter[] = [dshAdapter, claudeAdapter, codexAdapter, agyAdapter];

const BY_NAME = new Map<string, ExecutorAdapter>(
  ADAPTERS.map((adapter) => [adapter.name, adapter]),
);

/** Look up an adapter by wire name; unknown names return `null`. */
export function getExecutorAdapter(name: string | null | undefined): ExecutorAdapter | null {
  if (typeof name !== "string") {
    return null;
  }
  return BY_NAME.get(name) ?? null;
}

/** Every registered adapter, in stable display order. */
export function listExecutorAdapters(): readonly ExecutorAdapter[] {
  return ADAPTERS;
}

/**
 * Construct the CLI command array and optional stdin payload for an executor.
 *
 * Preserves the public `buildCliCommand` contract, including the
 * unsupported-executor error text.
 */
export function buildCliCommand(
  executor: string,
  prompt: string,
  effectiveCwd: string,
  mode: string,
  lastMsgPath: string,
  model?: string | null,
  resumeSessionId?: string | null,
  isGit = true,
  worktreePath?: string | null,
  env: Record<string, string | undefined> = process.env,
  extras?: CliBuildExtras,
): [string[], string | null] {
  const adapter = getExecutorAdapter(executor);
  if (adapter === null) {
    throw new Error(`Unsupported executor '${executor}'. Expected one of ${JSON.stringify(VALID_EXECUTORS)}.`);
  }
  const options: ExecutorCommandOptions = {
    prompt,
    effectiveCwd,
    mode,
    lastMsgPath,
    model,
    isGit,
    worktreePath,
    env,
    role: extras?.role,
    reasoningEffort: extras?.reasoningEffort,
  };
  if (resumeSessionId) {
    return adapter.buildResumeCommand(options, resumeSessionId);
  }
  return adapter.buildCommand(options);
}

/** Actionable, product-facing error for a missing external executor CLI. */
export function missingExecutorMessage(executor: string): string {
  const adapter = getExecutorAdapter(executor) ?? codexAdapter;
  return adapter.missingMessage();
}

/** Actionable error when none of the supported executor CLIs is installed. */
export function missingAnyExecutorsMessage(): string {
  return (
    "Cannot start a job because none of the supported executor CLIs were found: " +
    "`dsh` (DeepSeek Harness), `claude` (Claude Code), `codex` (Codex), or `agy` (Antigravity CLI). " +
    "Install at least one of them and restart Antigravity: " +
    "DeepSeek Harness (`dsh`, or set BRAWN_DSH_BIN / DSH_BIN), " +
    "npm install -g @anthropic-ai/claude-code, npm install -g @openai/codex, or Antigravity CLI (`agy`). " +
    "Brawn's Context & Usage monitor and dashboard still work standalone without external CLIs."
  );
}

/** Parse an executor log through its adapter. */
export function extractExecutorResult(
  executor: string,
  stdoutPath: string,
  lastMsgPath: string,
): ExecutorResult | null {
  const adapter = getExecutorAdapter(executor);
  return adapter === null ? null : adapter.extractResult(stdoutPath, lastMsgPath);
}
