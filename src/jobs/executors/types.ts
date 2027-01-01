// Uniform adapter contract for every local Agent CLI Brawn can orchestrate.
//
// The interface is intentionally small and data-oriented: command construction
// (fresh + resume), child environment, capability probing, and the log/session
// parsing bridge. Dispatch and the runner stay executor-agnostic and go through
// `registry.ts`, so a new agent never needs an `if (executor === ...)` branch.
//
// Adding an executor requires four synchronized edits:
//   1. `src/jobs/executors/<name>.ts`    - implement `ExecutorAdapter`.
//   2. `src/jobs/executors/registry.ts`  - add it to `ADAPTERS` (lookup,
//      `buildCliCommand`, `missingExecutorMessage`, `extractExecutorResult`).
//   3. `src/jobs/types.ts`               - extend `VALID_EXECUTORS` (the wire
//      contract and the validation set used by dispatch/tools).
//   4. `src/mcp/tools.ts`                - extend the `executor` Zod enum so
//      MCP clients can select it.
//
// Capability probing (`src/jobs/capabilities.ts`) and any dashboard counters
// that name an executor are optional follow-ups, not part of the contract.

import type { EnvironmentCapabilities } from "../capability_types";

export interface ExecutorCommandOptions {
  prompt: string;
  effectiveCwd: string;
  mode: string;
  lastMsgPath: string;
  model?: string | null;
  isGit?: boolean;
  worktreePath?: string | null;
  env?: Record<string, string | undefined>;
  /** Job role, used by executors with role-specific settings. */
  role?: string;
  /** Resolved `dsh` reasoning effort; `inherit` emits no override. */
  reasoningEffort?: string;
  /** Pre-resolved Git common dir (`null` means none needed), avoiding sync git spawns. */
  gitCommonDir?: string | null;
  /** Optional wall-clock timeout in seconds (used by `agy` dead-man `--print-timeout`). */
  timeoutSec?: number;
}

/** Normalised result of parsing an executor's stream log. */
export interface ExecutorResult {
  sessionId: string | null;
  /** Set when the CLI exited 0 but its own stream reported a semantic failure. */
  failed?: boolean;
  failureReason?: string | null;
}

/** Context supplied to an executor's optional async pre-flight hook. */
export interface ExecutorBeforeSpawnContext {
  cmd: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export interface ExecutorAdapter {
  /** Stable identifier used on the wire (`dsh`, `claude`, `codex`). */
  readonly name: string;
  /** Human-facing product name. */
  readonly label: string;
  /** CLI executable users must install. */
  readonly cli: string;
  /** Install hint embedded in the actionable missing-CLI error. */
  readonly installHint: string;

  /** Build a fresh (non-resumed) invocation and its optional stdin payload. */
  buildCommand(options: ExecutorCommandOptions): [string[], string | null];
  /** Build a resumed invocation for an existing session id. */
  buildResumeCommand(
    options: ExecutorCommandOptions,
    resumeSessionId: string,
  ): [string[], string | null];
  /** Executor-specific child environment (identity unless a CLI needs more). */
  buildEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  /** Optional async pre-flight hook invoked right before spawning the child CLI. */
  beforeSpawn?(context: ExecutorBeforeSpawnContext): Promise<void>;
  /** Whether the probed environment can launch this executor. */
  isAvailable(capabilities: EnvironmentCapabilities): boolean;
  /** Parse session id / semantic verdict from the executor's stdout log. */
  extractResult(
    stdoutPath: string,
    lastMsgPath: string,
    preloadedRaw?: string,
  ): ExecutorResult;
  /** Actionable, product-facing error for a missing CLI. */
  missingMessage(): string;
}
