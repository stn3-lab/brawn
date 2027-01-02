// Leaf capability interfaces shared across jobs, executors, and manager types.
//
// Keeping these types free of runtime imports prevents circular dependencies
// between `capabilities.ts`, `types.ts`, `helpers.ts`, and executor adapters.

import type { HostAdapter } from "../adapters/types";
import type { ExecutorName } from "../shared/settings";

export type ExecutorReadiness = "ready" | "needs_setup";
export type ExecutorReadinessReason =
  | "desktop_account_only"
  | "missing_api_key"
  | "auth_expired";

export interface ExecutorCapability {
  name: ExecutorName;
  available: boolean;
  path: string | null;
  version: string | null;
  is_default: boolean;
  readiness?: ExecutorReadiness;
  readiness_reason?: ExecutorReadinessReason | null;
  native_open_supported?: boolean;
}

export interface EnvironmentCapabilities {
  claude: boolean;
  codex: boolean;
  dsh: boolean;
  agy?: boolean;
  agentapi: boolean;
  dsh_tui_available?: boolean;
  /**
   * Detailed executor status. Optional so injected probes in tests / embedding
   * hosts can supply the booleans-only shape.
   */
  executors?: ExecutorCapability[];
}

export interface CapabilityProbeOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Injectable cache for tests or long-lived callers. */
  cache?: Map<string, { at: number; value: EnvironmentCapabilities }>;
  ttlMs?: number;
  now?: () => number;
  /** Ignore the 5 min cache and re-run the CLI probe. */
  forceRefresh?: boolean;
  /** State root used to resolve the persisted default executor. */
  stateDir?: string;
  pluginRoot?: string;
  /** Explicit default executor (wins over env/config resolution). */
  defaultExecutor?: string | null;
  /** Optional host adapter used to probe native host wake binaries. */
  hostAdapter?: HostAdapter;
  /** Optional diagnostic callback invoked when an actual probe completes. */
  onProbe?: (summary: string) => void;
  /** Injectable CLI auth probe runner (intended for deterministic unit tests). */
  authProbe?: (
    binPath: string,
    args: string[],
    env: Record<string, string | undefined>,
    timeoutMs: number,
  ) => Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut?: boolean;
    errorCode?: string | null;
  }>;
  /** Bypass Vitest auth-probe skip guards when testing live probe logic. */
  forceAuthProbe?: boolean;
}
