// `JobManager` assembly.
//
// The class owns the stable public API, the mutable runtime state (processes,
// completion events, meta cache), and the state-directory layout. The heavy
// lifting is delegated to focused modules: store (meta IO), runner (process
// lifecycle), dispatch (task creation/resume), dashboard (aggregation), and
// actions (high-level operations).

import * as fs from "node:fs";
import * as path from "node:path";
import type { ChildProcess } from "node:child_process";

import {
  getCachedEnvironmentCapabilities,
  probeEnvironmentCapabilities,
  type CapabilityProbeOptions,
  type EnvironmentCapabilities,
} from "./capabilities";
import { withLiveWindowsPath } from "../shared/executable";
import { PLUGIN_ROOT } from "../shared/constants";
import {
  EXECUTOR_NAMES,
  readUnifiedSettings,
  updateUnifiedSettings,
  type ExecutorName,
  type UnifiedSettings,
} from "../shared/settings";
import {
  PRIVATE_DIR_MODE,
  applyPrivateDirMode,
  safeRealpath,
} from "../shared/utils";
import { closeStateDb, listActiveJobIds } from "../shared/state_db";
import { autoConfirmPendingForJob } from "../wake/pending_completions";
import { getDefaultHostAdapter, type HostAdapter, type HostAdapterRegistry } from "../adapters";
import type { LsIdentity } from "../adapters/types";
import {
  readConversationBinding,
  resolveBindingScope,
} from "../wake/conversation_binding";
import { isKnownWindowScopeKey, scopeKeyPid } from "../wake/scope";
import {
  LOOP_CHECK_INTERVAL_SEC,
  VALID_EXECUTORS,
  type AppJobActionOptions,
  type CliCommandBuilder,
  type DashboardOptions,
  type Dict,
  type DispatchTaskOptions,
  type DoneEvent,
  type JobManagerHost,
  type JobManagerOptions,
  type MergeWorktreeOptions,
  type ResumeTaskOptions,
  type TaskDetailsOptions,
} from "./types";
import {
  CONVERSATION_BINDING_TTL_SEC,
  UUID_RE,
  ensureStateDir,
  expandUser,
  resolveDefaultExecutorSafe,
} from "./helpers";
import {
  ensureProjectIdentity,
  loadActiveContext,
  loadAllMetas,
  loadCockpitMetaSnapshot,
  loadMeta,
  metaPath,
  metaSources,
  saveMeta,
} from "./store";
import {
  reconcileLiveness,
  spawnWorker,
} from "./runner";
import {
  dispatchTaskWithArgs,
  resumeTaskWithArgs,
} from "./dispatch";
import {
  RETENTION_SWEEP_INTERVAL_SEC,
  inspectStorage,
  resolveRetentionPolicy,
  runRetention,
  type DiskUsageSummary,
  type RetentionReport,
} from "./retention";
import {
  analyzeDelegationBenchmark,
  type DelegationBenchmarkOptions,
  type DelegationBenchmarkReport,
} from "./delegation_benchmark";
import { buildCliCommand } from "./executors/registry";
import type { AgyCleanupOptions, AgyCleanupResult } from "./executors/agy_cleanup";
import { getDashboardState as buildDashboardState } from "./dashboard";
import { dashboardJob } from "./projection";
import {
  appJobAction as runAppJobAction,
  getTaskDetails as readTaskDetails,
  manageJob as runManageJob,
  mergeWorktree as applyWorktreeMerge,
  mergeWorktrees as applyWorktreeMerges,
  waitOrPoll,
} from "./actions";

export class JobManager implements JobManagerHost {
  readonly stateDir: string;
  readonly jobsDir: string;
  readonly worktreesDir: string;
  readonly pluginRoot: string;
  readonly appDataDir: string;
  readonly hostAdapter: HostAdapter;
  readonly hostRegistry: HostAdapterRegistry | null;
  readonly lsIdentityOverride: Partial<LsIdentity> | null;
  readonly hostConversationId: string | null;
  private readonly presenceLockInspector:
    | ((conversationId: string) => {
        state: "absent" | "unheld" | "held" | "advisory" | "indeterminate";
        aliveOwnerPids: number[];
      })
    | null;
  /** Stable per-process window identity, resolved on first use. */
  private windowScopeCache: {
    scopeKey: string;
    lsPid: number | null;
    known: boolean;
  } | null = null;

  readonly clock: () => number;
  readonly cliBuilder: CliCommandBuilder;
  readonly usesDefaultCliBuilder: boolean;
  readonly capabilityProbe: (
    options?: CapabilityProbeOptions,
  ) => EnvironmentCapabilities | Promise<EnvironmentCapabilities>;
  private readonly usesCustomCapabilityProbe: boolean;
  private lastCapabilities: EnvironmentCapabilities | null = null;
  readonly env: Record<string, string | undefined>;
  readonly readOnly: boolean;
  readonly loopCheckIntervalSec: number;
  readonly procs = new Map<string, ChildProcess>();
  readonly doneEvents = new Map<string, DoneEvent>();
  readonly finalizing = new Set<string>();
  get activeJobIds(): Set<string> {
    return new Set(
      listActiveJobIds(this.stateDir, ["running"], { readOnly: this.readOnly }),
    );
  }
  diagnosticsLog: { log(category: string, message: string): void } | null;
  readonly agyCleanup?: (
    sessionIds: Iterable<string>,
    options?: AgyCleanupOptions,
  ) => Promise<AgyCleanupResult>;
  cockpitStateBuilder: ((options: Dict) => Dict) | null = null;
  onJobFinalized: ((jobId: string, meta: Dict) => void) | null = null;
  private lastRetentionSweepAt = 0;
  private retentionSweepTimer: NodeJS.Timeout | null = null;

  constructor(stateDir: string, options: JobManagerOptions = {}) {
    this.stateDir = safeRealpath(expandUser(stateDir));
    this.jobsDir = path.join(this.stateDir, "jobs");
    this.worktreesDir = path.join(this.stateDir, "worktrees");
    this.pluginRoot = options.pluginRoot ?? options.plugin_root ?? PLUGIN_ROOT;
    this.env = options.env ?? (process.env as Record<string, string | undefined>);
    this.hostAdapter = options.hostAdapter ?? getDefaultHostAdapter(this.env);
    this.hostRegistry = options.hostRegistry ?? null;
    this.diagnosticsLog = options.diagnosticsLog ?? null;
    this.agyCleanup = options.cleanAgyConversations;
    this.appDataDir =
      options.appDataDir ??
      options.app_data_dir ??
      this.hostAdapter.resolveDataDir?.({ env: this.env }) ??
      "";
    this.lsIdentityOverride = options.lsIdentity ?? null;
    const configuredConversation = String(
      options.conversationId ??
        options.conversation_id ??
        this.hostAdapter.resolveConversationId?.(options.env ?? process.env) ??
        "",
    ).trim();
    this.hostConversationId = configuredConversation || null;
    this.presenceLockInspector = options.presenceLockInspector ?? null;
    this.clock = options.now ?? (() => Date.now() / 1000);
    this.cliBuilder =
      options.buildCliCommand ?? options.build_cli_command ?? buildCliCommand;
    this.usesDefaultCliBuilder = !(options.buildCliCommand ?? options.build_cli_command);
    this.usesCustomCapabilityProbe = typeof options.probeCapabilities === "function";
    this.capabilityProbe = options.probeCapabilities ?? probeEnvironmentCapabilities;
    this.readOnly = Boolean(options.readOnly);
    this.loopCheckIntervalSec =
      typeof options.loopCheckIntervalSec === "number" &&
      Number.isFinite(options.loopCheckIntervalSec) &&
      options.loopCheckIntervalSec > 0
        ? options.loopCheckIntervalSec
        : LOOP_CHECK_INTERVAL_SEC;
    if (!this.readOnly) {
      ensureStateDir(this.stateDir);
      fs.mkdirSync(this.jobsDir, { recursive: true, mode: PRIVATE_DIR_MODE });
      fs.mkdirSync(this.worktreesDir, { recursive: true, mode: PRIVATE_DIR_MODE });
      applyPrivateDirMode(this.jobsDir);
      applyPrivateDirMode(this.worktreesDir);
    }
  }

  /** Epoch-seconds clock (injectable). */
  now(): number {
    return this.clock();
  }

  private capabilityProbeOptions(): CapabilityProbeOptions {
    return {
      env: this.env,
      stateDir: this.stateDir,
      pluginRoot: this.pluginRoot,
      defaultExecutor: resolveDefaultExecutorSafe(this.pluginRoot, this.stateDir, this.env),
      hostAdapter: this.hostAdapter,
    };
  }

  /** Best-effort external CLI availability for the dashboard and dispatch. */
  async capabilities(): Promise<EnvironmentCapabilities> {
    const resolved = await this.capabilityProbe(this.capabilityProbeOptions());
    this.lastCapabilities = resolved;
    return resolved;
  }

  /**
   * Synchronous cache/default view of capabilities (never spawns subprocesses).
   * Used by synchronous dashboard projections and settings writes; custom sync
   * test probes are honored directly.
   */
  cachedCapabilities(): EnvironmentCapabilities {
    const probeOptions = this.capabilityProbeOptions();
    if (this.usesCustomCapabilityProbe) {
      const maybeSync = this.capabilityProbe(probeOptions);
      if (
        maybeSync !== null &&
        typeof maybeSync === "object" &&
        typeof (maybeSync as PromiseLike<unknown>).then !== "function"
      ) {
        this.lastCapabilities = maybeSync as EnvironmentCapabilities;
        return this.lastCapabilities;
      }
    }
    return this.lastCapabilities ?? getCachedEnvironmentCapabilities(probeOptions);
  }

  /**
   * Conversation that most recently invoked a Brawn tool.
   *
   * Precedence is fresh-first: this window's freshest scoped binding (within
   * the wake-delivery TTL), falling back to the host's startup conversation id
   * only when no scoped activity exists.
   */
  private inspectLock(conversationId: string): {
    state: "absent" | "unheld" | "held" | "advisory" | "indeterminate";
    aliveOwnerPids: number[];
  } {
    if (this.presenceLockInspector) {
      return this.presenceLockInspector(conversationId);
    }
    return (
      this.hostAdapter.inspectPresenceLock?.(
        conversationId,
        this.appDataDir || undefined,
      ) ?? { state: "absent", aliveOwnerPids: [] }
    );
  }

  currentConversationId(): string | null {
    const windowScope = this.windowScope();
    const binding = readConversationBinding(this.stateDir, {
      scopeKey: windowScope.scopeKey,
      positiveOwner: (id) => {
        if (!windowScope.known || windowScope.lsPid === null) return false;
        try {
          const lock = this.inspectLock(id);
          return lock.state === "held" && lock.aliveOwnerPids.includes(windowScope.lsPid);
        } catch {
          return false;
        }
      },
    });
    if (windowScope.known && binding && UUID_RE.test(binding.conversation_id)) {
      const updatedAt = Number.isFinite(binding.at) ? binding.at : 0;
      return this.clock() - updatedAt > CONVERSATION_BINDING_TTL_SEC
        ? null
        : binding.conversation_id;
    }
    const direct = this.hostConversationId;
    if (direct && UUID_RE.test(direct) && this.conversationOwnedByThisWindow(direct)) {
      return direct;
    }
    if (!windowScope.known && binding && UUID_RE.test(binding.conversation_id)) {
      return this.clock() - binding.at > CONVERSATION_BINDING_TTL_SEC
        ? null
        : binding.conversation_id;
    }
    return null;
  }

  /**
   * Exact window/LS identity of this MCP server process.
   *
   * Deliberately does NOT accept a caller-supplied project root: a project is
   * shared by several windows, so using it here would collapse two windows in
   * the same repo into one scope. Identity comes only from this process's own
   * LS env / live hub / parent pid.
   */
  windowScope(): { scopeKey: string; lsPid: number | null; known: boolean } {
    if (this.windowScopeCache) return this.windowScopeCache;
    const identity = resolveBindingScope({
      env: this.env,
      ppid: process.ppid,
      hostDataDir: this.appDataDir,
      identity: this.lsIdentityOverride,
      adapter: this.hostAdapter,
    });
    const scopeKey =
      typeof identity.scopeKey === "string" && identity.scopeKey.trim()
        ? identity.scopeKey.trim()
        : "ls:unknown";
    const lsPid = Number.isInteger(identity.pid)
      ? Number(identity.pid)
      : scopeKeyPid(scopeKey);
    const resolved = {
      scopeKey,
      lsPid: lsPid !== null && lsPid > 0 ? lsPid : null,
      known: isKnownWindowScopeKey(scopeKey),
    };
    if (resolved.known) this.windowScopeCache = resolved;
    return resolved;
  }

  /**
   * True when this window may trust a host-supplied conversation id.
   *
   * Fails closed when ownership cannot be verified: an unknown window scope, a
   * Windows advisory lock, an indeterminate probe, or a thrown probe all
   * reject the id. An absent/unheld lock means no live window holds it, so the
   * id is accepted; a held lock is accepted only for this window's own LS pid.
   */
  conversationOwnedByThisWindow(conversationId: string | null | undefined): boolean {
    const id = typeof conversationId === "string" ? conversationId.trim() : "";
    if (!id) return false;
    const windowScope = this.windowScope();
    if (!windowScope.known) return false;
    try {
      const lock = this.inspectLock(id);
      if (lock.state === "advisory" || lock.state === "indeterminate") {
        return false;
      }
      if (lock.state !== "held") return true;
      const alive = lock.aliveOwnerPids;
      if (alive.length === 0) return true;
      const owner = windowScope.lsPid ?? process.ppid;
      return Number.isInteger(owner) && alive.includes(owner);
    } catch {
      return false;
    }
  }

  childEnv(): NodeJS.ProcessEnv {
    let merged: NodeJS.ProcessEnv;
    if (this.env === process.env) {
      merged = process.env;
    } else {
      merged = { ...process.env };
      for (const [key, value] of Object.entries(this.env)) {
        if (value === undefined) {
          delete merged[key];
        } else {
          merged[key] = value;
        }
      }
    }
    return withLiveWindowsPath(merged) as NodeJS.ProcessEnv;
  }

  metaPath(jobId: string): string { return metaPath(this, jobId); }
  metaSources(): string[] { return metaSources(this); }
  saveMeta(meta: Dict): void { saveMeta(this, meta); }
  loadMeta(jobId: string): Dict { return loadMeta(this, jobId); }
  ensureProjectIdentity(meta: Dict): Dict { return ensureProjectIdentity(meta); }
  loadActiveContext(): Dict | null { return loadActiveContext(this); }
  environment(): Record<string, string | undefined> { return this.env; }
  getSettings(): UnifiedSettings {
    return readUnifiedSettings(this.stateDir, { env: this.env });
  }
  updateSettings(patch: Dict): UnifiedSettings {
    let availableExecutors: ExecutorName[] | undefined;
    if ("disabled_executors" in patch) {
      try {
        const caps = this.cachedCapabilities() as unknown as Record<string, unknown>;
        availableExecutors = EXECUTOR_NAMES.filter((name) => caps[name] === true);
      } catch {
        availableExecutors = undefined;
      }
    }
    return updateUnifiedSettings(this.stateDir, patch, {
      env: this.env,
      availableExecutors,
    });
  }
  getDefaultExecutor(): (typeof VALID_EXECUTORS)[number] {
    return resolveDefaultExecutorSafe(this.pluginRoot, this.stateDir, this.env);
  }
  setCockpitStateBuilder(builder: ((options: Dict) => Dict) | null): void {
    this.cockpitStateBuilder = builder;
  }
  setDiagnosticsLog(logger: { log(category: string, message: string): void } | null): void {
    this.diagnosticsLog = logger;
  }

  setOnJobFinalized(listener: ((jobId: string, meta: Dict) => void) | null): void {
    this.onJobFinalized = listener;
  }
  buildCockpitState(options: Dict): Dict {
    if (this.cockpitStateBuilder === null) throw new Error("Cockpit state builder is not configured.");
    return this.cockpitStateBuilder(options);
  }
  reconcileLiveness(meta: Dict): Dict { return reconcileLiveness(this, meta); }

  spawnWorker(
    jobId: string,
    executor: string,
    cmd: string[],
    stdinText: string | null,
    effectiveCwd: string,
    stdoutPath: string,
    stderrPath: string,
    lastMsgPath: string,
    timeoutSec: number,
    idleTimeoutSec: number | null,
    maxConsecutiveErrors: number,
    maxTurns: number,
  ): Promise<void> {
    return spawnWorker(
      this, jobId, executor, cmd, stdinText, effectiveCwd,
      stdoutPath, stderrPath, lastMsgPath, timeoutSec, idleTimeoutSec,
      maxConsecutiveErrors, maxTurns,
    );
  }

  dispatchTask(options: DispatchTaskOptions): Promise<Dict>;
  dispatchTask(
    executor: string,
    prompt: string,
    cwd: string,
    options?: Partial<Omit<DispatchTaskOptions, "executor" | "prompt" | "cwd">>,
  ): Promise<Dict>;
  dispatchTask(
    arg: DispatchTaskOptions | string,
    promptArg?: string,
    cwdArg?: string,
    optionsArg?: Partial<Omit<DispatchTaskOptions, "executor" | "prompt" | "cwd">>,
  ): Promise<Dict> {
    return dispatchTaskWithArgs(this, arg, promptArg, cwdArg, optionsArg);
  }

  waitOrPoll(jobIds: string[], waitSeconds = 20, pollIntervalMs = 500): Promise<Dict[]> {
    return waitOrPoll(this, jobIds, waitSeconds, pollIntervalMs);
  }

  resumeTask(options: ResumeTaskOptions): Promise<Dict>;
  resumeTask(
    jobId: string,
    prompt: string,
    options?: Partial<Omit<ResumeTaskOptions, "jobId" | "prompt">>,
  ): Promise<Dict>;
  resumeTask(
    arg: ResumeTaskOptions | string,
    promptArg?: string,
    optionsArg?: Partial<Omit<ResumeTaskOptions, "jobId" | "prompt">>,
  ): Promise<Dict> {
    return resumeTaskWithArgs(this, arg, promptArg, optionsArg);
  }

  loadAllMetas(): Dict[] { return loadAllMetas(this); }
  loadCockpitMetaSnapshot(): {
    dashboardMetas: Dict[];
    monitorMetas: Array<{ meta: Dict; jobDir: string; jobName: string }>;
  } {
    return loadCockpitMetaSnapshot(this);
  }

  _dashboardJob(
    metaInput: Dict,
    options: {
      rootJobId?: string | null;
      attemptIndex?: number | null;
      attemptCount?: number | null;
      peers?: Dict[] | null;
      projectionLevel?: "full" | "compact" | "cockpit";
    } = {},
  ): Dict {
    return dashboardJob(this, metaInput, options);
  }

  getDashboardState(
    options?: DashboardOptions | number,
    selectedJobIdArg?: string | null,
    batchIdArg?: string | null,
    projectRootArg?: string | null,
  ): Dict {
    return buildDashboardState(this, options, selectedJobIdArg, batchIdArg, projectRootArg);
  }

  appJobAction(options: AppJobActionOptions): Promise<Dict> { return runAppJobAction(this, options); }

  getTaskDetails(jobId: string, options: TaskDetailsOptions = {}): Promise<Dict> {
    try { autoConfirmPendingForJob(this.stateDir, jobId); } catch { /* best effort */ }
    return readTaskDetails(this, jobId, options);
  }

  mergeWorktree(
    jobId: string,
    cleanupOrOptions: boolean | MergeWorktreeOptions = false,
    options?: MergeWorktreeOptions,
  ): Promise<Dict> {
    return applyWorktreeMerge(this, jobId, cleanupOrOptions, options);
  }
  mergeWorktrees(
    jobIds: string[],
    options: MergeWorktreeOptions = {},
  ): Promise<{ ok: boolean; merged: Dict[]; failed: Dict[] }> {
    return applyWorktreeMerges(this, jobIds, options);
  }
  manageJob(
    action: string,
    jobId?: string | null,
    limit = 20,
    options: { reason?: string | null } = {},
  ): Promise<Dict> {
    return runManageJob(this, action, jobId, limit, options);
  }

  // -- retention -----------------------------------------------------------

  /**
   * Run one retention and orphan-worktree cleanup pass.
   *
   * `immediate` is the user-triggered "Clean up" path: it ignores the orphan
   * grace window but still never touches running jobs or unmerged worktrees
   * that belong to a live job.
   */
  async runRetentionSweep(options: { immediate?: boolean } = {}): Promise<RetentionReport> {
    if (this.readOnly) {
      return {
        removedJobs: 0,
        removedWorktrees: 0,
        reclaimedBytes: 0,
        removedJobIds: [],
        removedWorktreeIds: [],
        skippedWorktrees: [],
        errors: ["JobManager is in read-only mode."],
      };
    }
    const metas = this.loadAllMetas();
    const policy = resolveRetentionPolicy(null, this.env);
    this.lastRetentionSweepAt = this.now();
    const report = await runRetention({
      stateDir: this.stateDir,
      jobsDir: this.jobsDir,
      worktreesDir: this.worktreesDir,
      metas,
      nowSec: this.now(),
      policy,
      immediate: options.immediate === true,
      env: this.env,
      diagnosticsLog: this.diagnosticsLog,
      ...(this.agyCleanup ? { cleanAgyConversations: this.agyCleanup } : {}),
    });
    return report;
  }

  /** Throttled, never-throwing automatic sweep (at most once per hour). */
  async maybeAutoRetentionSweep(): Promise<RetentionReport | null> {
    if (this.readOnly) {
      return null;
    }
    const now = this.now();
    if (
      this.lastRetentionSweepAt !== 0 &&
      now - this.lastRetentionSweepAt < RETENTION_SWEEP_INTERVAL_SEC
    ) {
      return null;
    }
    try {
      return await this.runRetentionSweep({ immediate: false });
    } catch {
      return null;
    }
  }

  /**
   * Schedule the startup sweep and an hourly safety net. The timer is
   * unref'd so a dormant manager never keeps the host process alive.
   */
  startRetentionSweeper(intervalMs = RETENTION_SWEEP_INTERVAL_SEC * 1000): void {
    if (this.readOnly || this.retentionSweepTimer !== null) {
      return;
    }
    const tick = (): void => {
      try {
        void this.maybeAutoRetentionSweep().catch(() => {
          // Retention must never take down the host.
        });
      } catch {
        // Retention must never take down the host.
      }
    };
    const startup = setTimeout(tick, 1_000);
    startup.unref?.();
    this.retentionSweepTimer = setInterval(tick, Math.max(60_000, intervalMs));
    this.retentionSweepTimer.unref?.();
  }

  stopRetentionSweeper(): void {
    if (this.retentionSweepTimer !== null) {
      clearInterval(this.retentionSweepTimer);
      this.retentionSweepTimer = null;
    }
  }

  dispose(): void {
    this.stopRetentionSweeper();
    closeStateDb(this.stateDir);
  }

  /** Fast disk usage summary used by the environment doctor. */
  storageSummary(): Promise<DiskUsageSummary> {
    return inspectStorage({
      jobsDir: this.jobsDir,
      worktreesDir: this.worktreesDir,
      metas: this.loadAllMetas(),
      nowSec: this.now(),
    });
  }

  /** Empirical Quality × Cost × Latency Pareto summary across persisted jobs. */
  summarizeDelegationBenchmark(
    options: DelegationBenchmarkOptions = {},
  ): DelegationBenchmarkReport {
    return analyzeDelegationBenchmark(this.loadAllMetas(), {
      nowSec: this.now(),
      ...options,
    });
  }
}
