// Shared types and wire-contract constants for asynchronous job orchestration.
//
// Wire-visible field names stay snake_case so the existing dashboard, waiters,
// and MCP tool schemas keep working unchanged. This module deliberately has no
// runtime imports from the job implementation modules, which keeps the
// dependency graph acyclic (`types` -> shared/capabilities only).

import type { ChildProcess } from "node:child_process";

import type {
  CapabilityProbeOptions,
  EnvironmentCapabilities,
} from "./capability_types";
import type { HostAdapter, LsIdentity, OriginLs } from "../adapters/types";
import type { HostAdapterRegistry } from "../adapters/registry";
import type { PanelConversationScope } from "../shared/panel_session";
import type { UnifiedSettings } from "../shared/settings";
import type { AgyCleanupOptions, AgyCleanupResult } from "./executors/agy_cleanup";
import { TERMINAL_FAILURE_STATUSES } from "./status";

export interface DiskUsageSummary {
  jobsDirBytes: number;
  worktreesDirBytes: number;
  totalBytes: number;
  terminalJobCount: number;
  orphanWorktreeCount: number;
}

export interface RetentionReport {
  removedJobs: number;
  removedWorktrees: number;
  reclaimedBytes: number;
  removedJobIds: string[];
  removedWorktreeIds: string[];
  /** Orphans preserved because they are dirty, unmerged, or unreadable. */
  skippedWorktrees: string[];
  errors: string[];
}

export type Dict = Record<string, any>;

export const VALID_EXECUTORS = ["dsh", "claude", "codex", "agy"] as const;
export const VALID_ROLES = ["explorer", "implementer", "reviewer", "tester"] as const;
export const VALID_MODES = ["read_only", "workspace_write"] as const;
export const VALID_PHASES = ["explore", "plan", "execute", "review", "verify", "other"] as const;
export const VALID_REASONING_EFFORTS = ["inherit", "low", "medium", "high", "max"] as const;
export const VALID_DELEGATION_GRANULARITIES = ["coarse", "balanced", "fine"] as const;

/** Shared dispatch/resume boundary constants used by MCP schemas, HTTP routes, and job dispatch. */
export const DISPATCH_LIMITS = {
  timeoutMinSec: 30,
  timeoutMaxSec: 86_400,
  timeoutDefaultSec: 14_400,
  idleTimeoutMinNonZeroSec: 60,
  idleTimeoutMaxSec: 7_200,
  idleTimeoutDefaultSec: 600,
  maxConsecutiveErrorsMax: 100,
  maxConsecutiveErrorsDefault: 12,
  maxTurnsMax: 1_000,
  supersedesMax: 20,
} as const;

export interface MergeWorktreeOptions {
  cleanup?: boolean;
  allowOutsidePaths?: boolean;
}

export const EXECUTOR_SET = new Set<string>(VALID_EXECUTORS);
export const MODE_SET = new Set<string>(VALID_MODES);

/**
 * Terminal failure states the Main Brain may explicitly resolve.
 *
 * A running/completed job has nothing to resolve; refusing keeps a stray
 * `manage_job(resolve)` from silently masking a live task.
 */
export const TERMINAL_RESOLVABLE_STATUSES = TERMINAL_FAILURE_STATUSES;

export const ALL_PROJECTS_ROOT = "__all__";
export const ALL_PROJECTS_NAME = "全部项目";
export const ALL_BATCHES = "__all__";

export const ROLE_TITLES: Record<string, string> = {
  explorer: "代码探索",
  implementer: "实现任务",
  reviewer: "代码审校",
  tester: "验证任务",
};

export const IDLE_POLL_INTERVAL_SEC = 1.0;
export const OUTPUT_HEARTBEAT_INTERVAL_SEC = 15.0;
export const IDLE_STATE_WARN_SEC = 180;
export const IDLE_STATE_STALL_SEC = 900;
// A worker that just exited may still be flushing its last JSONL event. Wait
// for stdout.log to settle before reading a verdict from it, otherwise a
// finished job gets recorded as `interrupted` and the orchestrator redoes it.
export const ORPHAN_LOG_SETTLE_SEC = 3;
export const LOOP_CHECK_INTERVAL_SEC = 10.0;

export const BLOCKED_ROOTS = ["/", "/System", "/usr", "/bin", "/sbin", "/etc", "/var", "/Library", "/Applications"];

export const ROLE_PREAMBLES: Record<string, string> = {
  explorer:
    "[Role: Read-Only Codebase Explorer]\n" +
    "Inspect the codebase and answer concisely. Cite exact file paths, symbol names, " +
    "and line numbers where relevant. Keep your final summary under 400 words. Do not edit files.",
  reviewer:
    "[Role: Adversarial Blast-Radius Auditor]\n" +
    "Audit the changes from a fresh context with zero praise or sycophancy. " +
    "Inspect callers/consumers of modified symbols across surrounding files to catch cross-file regressions a raw diff hides. " +
    "Return either `APPROVED` or a concise list (max 5 items) of real bugs, broken invariants, or missing boundary tests with `file:line` evidence.",
  tester:
    "[Role: Test & Verification Engineer]\n" +
    "Write or run tests and verification checks. Report exact commands executed and pass/fail counts concisely.",
  implementer:
    "[Role: Focused Implementer]\n" +
    "Complete the requested implementation cleanly and run the specified verification command.",
};

/**
 * Optional execution context forwarded to the default CLI builder. Custom
 * builders may ignore it; `dsh` and `codex` consume `reasoningEffort`.
 */
export interface CliBuildExtras {
  role?: string;
  reasoningEffort?: string;
  /** Pre-resolved Git common dir (`null` means none needed), avoiding sync git spawns. */
  gitCommonDir?: string | null;
  /** Optional wall-clock timeout in seconds (used by `agy` dead-man `--print-timeout`). */
  timeoutSec?: number;
}

/**
 * Signature of the injected CLI builder.
 *
 * Structurally identical to the public `typeof buildCliCommand` signature so
 * embedding hosts and tests that pass their own builder keep type-checking.
 */
export type CliCommandBuilder = (
  executor: string,
  prompt: string,
  effectiveCwd: string,
  mode: string,
  lastMsgPath: string,
  model?: string | null,
  resumeSessionId?: string | null,
  isGit?: boolean,
  worktreePath?: string | null,
  env?: Record<string, string | undefined>,
  extras?: CliBuildExtras,
) => [string[], string | null];

export interface JobManagerOptions {
  /** Epoch-seconds clock injectable for tests. */
  now?: () => number;
  pluginRoot?: string;
  /** snake_case alias for `pluginRoot`. */
  plugin_root?: string;
  buildCliCommand?: CliCommandBuilder;
  /** snake_case alias for `buildCliCommand`. */
  build_cli_command?: CliCommandBuilder;
  /** Environment used for state/granularity resolution and merged into children. */
  env?: Record<string, string | undefined>;
  /** Injectable capability probe for tests or embedding hosts. */
  probeCapabilities?: (
    options?: CapabilityProbeOptions,
  ) => EnvironmentCapabilities | Promise<EnvironmentCapabilities>;
  /** Disables all state directory / metadata writes (used by read-only workbenches). */
  readOnly?: boolean;
  /** Antigravity data root used to sample conversation wake anchors. */
  appDataDir?: string;
  app_data_dir?: string;
  /**
   * Force this manager's LS scope (multi-window tests / embedding hosts).
   * Production resolves it from host env, live hubs, and `process.ppid`.
   */
  lsIdentity?: Partial<LsIdentity> | null;
  /** Host-provided conversation id for this MCP window, if any. */
  conversationId?: string | null;
  conversation_id?: string | null;
  /** Test/embedding seam for presence-lock ownership probes. */
  presenceLockInspector?: (conversationId: string) => {
    state: "absent" | "unheld" | "held" | "advisory" | "indeterminate";
    aliveOwnerPids: number[];
  };
  /** Override loop-guard polling interval in seconds (default: LOOP_CHECK_INTERVAL_SEC = 10.0). */
  loopCheckIntervalSec?: number;
  /** Host adapter used for data dir, origin capture, presence locks, and wake anchors. */
  hostAdapter?: HostAdapter;
  /** Optional multi-host adapter registry for per-task host resolution. */
  hostRegistry?: HostAdapterRegistry;
  /** Optional structured diagnostics logger for abnormal job exits. */
  diagnosticsLog?: { log(category: string, message: string): void } | null;
  /** Optional injectable `agy` conversation cleaner for cancel/retention unit tests. */
  cleanAgyConversations?: (
    sessionIds: Iterable<string>,
    options?: AgyCleanupOptions,
  ) => Promise<AgyCleanupResult>;
}

export interface DispatchTaskOptions {
  executor?: string;
  /** Optional AgentProfile id resolved from `<stateDir>/profiles/*.json` or built-ins. */
  profile?: string | null;
  prompt: string;
  cwd: string;
  role?: string;
  mode?: string | null;
  useWorktree?: boolean;
  use_worktree?: boolean;
  timeoutSec?: number | null;
  timeout_sec?: number | null;
  model?: string | null;
  reasoningEffort?: string | null;
  reasoning_effort?: string | null;
  parentJobId?: string | null;
  parent_job_id?: string | null;
  resumeSessionId?: string | null;
  resume_session_id?: string | null;
  taskTitle?: string | null;
  task_title?: string | null;
  batchId?: string | null;
  batch_id?: string | null;
  phase?: string | null;
  dependsOn?: string[] | null;
  depends_on?: string[] | null;
  /** Terminal failed task ids this dispatch supersedes (bounded to 20). */
  supersedes?: string[] | null;
  assignmentReason?: string | null;
  assignment_reason?: string | null;
  idleTimeoutSec?: number | null;
  idle_timeout_sec?: number | null;
  projectRoot?: string | null;
  project_root?: string | null;
  projectName?: string | null;
  project_name?: string | null;
  maxConsecutiveErrors?: number | null;
  max_consecutive_errors?: number | null;
  maxTurns?: number | null;
  max_turns?: number | null;
  allowedPaths?: string[] | null;
  allowed_paths?: string[] | null;
  originConversationId?: string | null;
  origin_conversation_id?: string | null;
  /** Host adapter id that originated this dispatch (e.g. `"agy"`, `"codex"`). */
  originHost?: string | null;
  origin_host?: string | null;
  /** Internal: explicit dispatch-time LS origin (resume preserves it). */
  originLs?: OriginLs | null;
  origin_ls?: OriginLs | null;
  /**
   * Internal: inherit a resume chain's baseline instead of capturing a fresh
   * one. Public callers normally omit it.
   */
  workspaceBaseline?: WorkspaceBaseline | null;
  workspace_baseline?: WorkspaceBaseline | null;
  /** Optional abort signal from the HTTP/MCP caller to cancel pre-spawn worktree prep. */
  signal?: AbortSignal;
}

export interface WorkspaceBaseline {
  tree: string;
  captured_at: number;
}

export interface ResumeTaskOptions {
  jobId: string;
  job_id?: string;
  prompt: string;
  timeoutSec?: number | null;
  timeout_sec?: number | null;
  taskTitle?: string | null;
  task_title?: string | null;
  batchId?: string | null;
  batch_id?: string | null;
  phase?: string | null;
  idleTimeoutSec?: number | null;
  idle_timeout_sec?: number | null;
  maxConsecutiveErrors?: number | null;
  max_consecutive_errors?: number | null;
  maxTurns?: number | null;
  max_turns?: number | null;
  allowedPaths?: string[] | null;
  allowed_paths?: string[] | null;
  originConversationId?: string | null;
  origin_conversation_id?: string | null;
  /** Host adapter id that originated this resume (inherits parent's origin_host if omitted). */
  originHost?: string | null;
  origin_host?: string | null;
  /** Optional abort signal from the HTTP/MCP caller. */
  signal?: AbortSignal;
}

export interface DashboardOptions {
  limit?: number;
  /** Preloaded job metas from the same poll to avoid a second directory scan. */
  preloadedMetas?: Dict[];
  /** Alias accepted by internal callers. */
  metas?: Dict[];
  selectedJobId?: string | null;
  selected_job_id?: string | null;
  batchId?: string | null;
  batch_id?: string | null;
  projectRoot?: string | null;
  project_root?: string | null;
  /** `session` scopes to every task from one conversation across batches. */
  scope?: "session" | "project" | null;
  /** Explicit discriminated conversation scope (`auto` | `unbound` | `session`). */
  conversationScope?: PanelConversationScope | null;
  /** Explicitly paint the unbound panel state without falling back to historical sessions. */
  unbound?: boolean;
  conversationId?: string | null;
  conversation_id?: string | null;
  /** Conversation title resolved by the cockpit's context monitor. */
  conversationTitle?: string | null;
  conversation_title?: string | null;
  /** Pre-probed capabilities supplied by async callers (e.g. Daemon HTTP routes). */
  capabilities?: EnvironmentCapabilities | null;
  projectionLevel?: "full" | "compact" | "cockpit";
}

export interface AppJobActionOptions {
  action: string;
  jobId?: string | null;
  job_id?: string | null;
  /** Required for destructive `cleanup_storage`; the Settings UI sets it. */
  confirmCleanup?: boolean;
  confirm_cleanup?: boolean;
  projectRoot?: string | null;
  project_root?: string | null;
  batchId?: string | null;
  batch_id?: string | null;
  selectedJobId?: string | null;
  selected_job_id?: string | null;
  limit?: number;
  window?: string | null;
  conversationId?: string | null;
  conversation_id?: string | null;
  scope?: "session" | "project" | null;
}

export interface TaskDetailsOptions {
  includeDiff?: boolean;
  include_diff?: boolean;
  includeLogs?: boolean;
  include_logs?: boolean;
  diffMaxLines?: number;
  diff_max_lines?: number;
  logTailLines?: number;
  log_tail_lines?: number;
}

export interface DoneEvent {
  promise: Promise<void>;
  resolve: () => void;
  done: boolean;
}

/**
 * Structural view of a `JobManager` used by the implementation modules. The
 * manager owns the mutable state; modules receive it explicitly so they stay
 * free of import cycles and easy to unit test.
 */
export interface JobManagerHost {
  readonly stateDir: string;
  readonly jobsDir: string;
  readonly worktreesDir: string;
  readonly pluginRoot: string;
  readonly appDataDir: string;
  readonly hostAdapter: HostAdapter;
  readonly hostRegistry?: HostAdapterRegistry | null;

  readonly clock: () => number;
  readonly cliBuilder: CliCommandBuilder;
  readonly usesDefaultCliBuilder: boolean;
  readonly capabilityProbe: (
    options?: CapabilityProbeOptions,
  ) => EnvironmentCapabilities | Promise<EnvironmentCapabilities>;
  readonly env: Record<string, string | undefined>;
  readonly readOnly: boolean;
  readonly loopCheckIntervalSec: number;
  readonly procs: Map<string, ChildProcess>;
  readonly doneEvents: Map<string, DoneEvent>;
  readonly finalizing: Set<string>;
  readonly activeJobIds: Set<string>;
  diagnosticsLog: { log(category: string, message: string): void } | null;
  readonly agyCleanup?: (
    sessionIds: Iterable<string>,
    options?: AgyCleanupOptions,
  ) => Promise<AgyCleanupResult>;
  cockpitStateBuilder: ((options: Dict) => Dict) | null;
  onJobFinalized: ((jobId: string, meta: Dict) => void) | null;

  now(): number;
  capabilities(): Promise<EnvironmentCapabilities>;
  cachedCapabilities(): EnvironmentCapabilities;
  currentConversationId(): string | null;
  windowScope(): { scopeKey: string; lsPid: number | null; known: boolean };
  conversationOwnedByThisWindow(conversationId: string | null | undefined): boolean;

  childEnv(): NodeJS.ProcessEnv;
  metaPath(jobId: string): string;
  metaSources(): string[];
  saveMeta(meta: Dict): void;
  loadMeta(jobId: string): Dict;
  loadAllMetas(): Dict[];
  ensureProjectIdentity(meta: Dict): Dict;

  loadActiveContext(): Dict | null;
  environment(): Record<string, string | undefined>;
  getSettings(): UnifiedSettings;
  updateSettings(patch: Dict): UnifiedSettings;
  getDefaultExecutor(): (typeof VALID_EXECUTORS)[number];
  setCockpitStateBuilder(builder: ((options: Dict) => Dict) | null): void;
  buildCockpitState(options: Dict): Dict;

  reconcileLiveness(meta: Dict): Dict;

  dispatchTask(options: DispatchTaskOptions): Promise<Dict>;
  waitOrPoll(
    jobIds: string[],
    waitSeconds?: number,
    pollIntervalMs?: number,
  ): Promise<Dict[]>;
  getDashboardState(
    options?: DashboardOptions | number,
    selectedJobIdArg?: string | null,
    batchIdArg?: string | null,
    projectRootArg?: string | null,
  ): Dict;
  getTaskDetails(jobId: string, options?: TaskDetailsOptions): Promise<Dict>;
  appJobAction(options: AppJobActionOptions): Promise<Dict>;
  mergeWorktree(
    jobId: string,
    cleanupOrOptions?: boolean | MergeWorktreeOptions,
    options?: MergeWorktreeOptions,
  ): Promise<Dict>;
  mergeWorktrees?(
    jobIds: string[],
    options?: MergeWorktreeOptions,
  ): Promise<{ ok: boolean; merged: Dict[]; failed: Dict[] }>;
  manageJob(
    action: string,
    jobId?: string | null,
    limit?: number,
    options?: { reason?: string | null },
  ): Promise<Dict>;

  /** Run one retention/cleanup pass; `immediate` ignores the orphan grace. */
  runRetentionSweep?(options?: { immediate?: boolean }): Promise<RetentionReport>;
  /** Fast disk usage summary used by the environment doctor. */
  storageSummary?(): Promise<DiskUsageSummary>;
}
