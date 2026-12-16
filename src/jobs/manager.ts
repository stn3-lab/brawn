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
  probeEnvironmentCapabilities,
  type CapabilityProbeOptions,
  type EnvironmentCapabilities,
} from "./capabilities";
import { withLiveWindowsPath } from "../shared/executable";
import { PLUGIN_ROOT, conversationBindingPath } from "../shared/constants";
import {
  EXECUTOR_NAMES,
  normalizeExecutor as normalizeExecutorSetting,
  readConfig,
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
import { autoConfirmPendingForJob } from "../wake/pending_completions";
import { antigravityDataDir } from "../adapters/agy/wake_anchor";
import {
  readConversationBinding,
  resolveBindingScope,
} from "../wake/conversation_binding";
import { inspectPresenceLock, type LsIdentity } from "../adapters/agy/ls_hub";
import { isKnownWindowScopeKey, scopeKeyPid } from "../wake/scope";
import { normalizeConversationId } from "../shared/conversation_id";
import {
  LOOP_CHECK_INTERVAL_SEC,
  VALID_DELEGATION_GRANULARITIES,
  VALID_EXECUTORS,
  type AppJobActionOptions,
  type CliCommandBuilder,
  type DashboardOptions,
  type Dict,
  type DispatchTaskOptions,
  type DoneEvent,
  type JobManagerHost,
  type JobManagerOptions,
  type MetaCacheEntry,
  type ResumeTaskOptions,
  type TaskDetailsOptions,
} from "./types";
import {
  CONVERSATION_BINDING_TTL_SEC,
  UUID_RE,
  ensureStateDir,
  expandUser,
  isDict,
  normalizeDelegationGranularity,
  resolveDefaultExecutorSafe,
  setDefaultExecutor as persistDefaultExecutor,
  setDelegationGranularity as persistDelegationGranularity,
} from "./helpers";
import {
  ensureProjectIdentity,
  jobChainInfo,
  loadActiveContext,
  loadAllMetas,
  loadMeta,
  metaPath,
  metaSources,
  readMetaFile,
  saveActiveContext,
  listJobsForMonitor as listMonitorJobs,
  saveMeta,
} from "./store";
import {
  completeDone,
  createDoneEvent,
  persistOutputHeartbeat,
  reconcileLiveness,
  spawnWorker,
  terminateProcessGroup,
} from "./runner";
import {
  dispatchTaskAsyncWithArgs,
  dispatchTaskWithArgs,
  resumeTaskAsyncWithArgs,
  resumeTaskWithArgs,
} from "./dispatch";
import {
  RETENTION_SWEEP_INTERVAL_SEC,
  inspectStorage,
  resolveRetentionPolicy,
  runRetention,
  runRetentionAsync,
  type DiskUsageSummary,
  type RetentionReport,
} from "./retention";
import {
  analyzeDelegationBenchmark,
  type DelegationBenchmarkOptions,
  type DelegationBenchmarkReport,
} from "./delegation_benchmark";
import { buildCliCommand } from "./executors/registry";
import { getDashboardState as buildDashboardState } from "./dashboard";
import { dashboardJob } from "./projection";
import {
  appJobAction as runAppJobAction,
  getTaskDetails as readTaskDetails,
  getTaskDetailsAsync as readTaskDetailsAsync,
  manageJob as runManageJob,
  manageJobAsync as runManageJobAsync,
  mergeWorktree as applyWorktreeMerge,
  mergeWorktreeAsync as applyWorktreeMergeAsync,
  waitOrPoll,
} from "./actions";

export class JobManager implements JobManagerHost {
  readonly stateDir: string;
  readonly jobsDir: string;
  readonly worktreesDir: string;
  readonly activeContextPath: string;
  readonly conversationBindingPath: string;
  readonly pluginRoot: string;
  readonly appDataDir: string;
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
  readonly capabilityProbe: (options?: CapabilityProbeOptions) => EnvironmentCapabilities;
  readonly env: Record<string, string | undefined>;
  readonly readOnly: boolean;
  readonly loopCheckIntervalSec: number;
  readonly procs = new Map<string, ChildProcess>();
  readonly doneEvents = new Map<string, DoneEvent>();
  readonly finalizing = new Set<string>();
  /** meta.json parsed values keyed by path, invalidated by (size, mtime). */
  readonly metaCache = new Map<string, MetaCacheEntry>();
  cockpitStateBuilder: ((options: Dict) => Dict) | null = null;
  private lastRetentionSweepAt = 0;
  private retentionSweepTimer: NodeJS.Timeout | null = null;

  constructor(stateDir: string, options: JobManagerOptions = {}) {
    this.stateDir = safeRealpath(expandUser(stateDir));
    this.jobsDir = path.join(this.stateDir, "jobs");
    this.worktreesDir = path.join(this.stateDir, "worktrees");
    this.activeContextPath = path.join(this.stateDir, "active_context.json");
    this.conversationBindingPath = conversationBindingPath(this.stateDir);
    this.pluginRoot = options.pluginRoot ?? options.plugin_root ?? PLUGIN_ROOT;
    this.appDataDir =
      options.appDataDir ?? options.app_data_dir ?? antigravityDataDir();
    this.lsIdentityOverride = options.lsIdentity ?? null;
    const configuredConversation = String(
      options.conversationId ??
        options.conversation_id ??
        (options.env ?? process.env).ANTIGRAVITY_CONVERSATION_ID ??
        "",
    ).trim();
    this.hostConversationId = configuredConversation || null;
    this.presenceLockInspector = options.presenceLockInspector ?? null;
    this.clock = options.now ?? (() => Date.now() / 1000);
    this.cliBuilder =
      options.buildCliCommand ?? options.build_cli_command ?? buildCliCommand;
    this.usesDefaultCliBuilder = !(options.buildCliCommand ?? options.build_cli_command);
    this.capabilityProbe = options.probeCapabilities ?? probeEnvironmentCapabilities;
    this.env = options.env ?? (process.env as Record<string, string | undefined>);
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

  /** Best-effort external CLI availability for the dashboard and dispatch. */
  capabilities(): EnvironmentCapabilities {
    const defaultExecutor: string | null = resolveDefaultExecutorSafe(
      this.pluginRoot,
      this.stateDir,
      this.env,
    );
    return this.capabilityProbe({
      env: this.env,
      stateDir: this.stateDir,
      pluginRoot: this.pluginRoot,
      defaultExecutor,
    });
  }

  /**
   * Conversation that most recently invoked a Brawn tool.
   *
   * Antigravity's MCP transport does not tell the server which conversation a
   * `tools/call` came from. Precedence is deliberately fresh-first:
   *   1. this window's freshest scoped binding (within the wake-delivery TTL),
   *   2. the startup `ANTIGRAVITY_CONVERSATION_ID` only when no fresh scoped
   *      signal exists at all.
   *
   * The static startup env value must never outrank a live same-window chat:
   * it is captured once and stays frozen for the life of the MCP server.
   */
  currentConversationId(): string | null {
    const windowScope = this.windowScope();
    const scoped = this.freshestScopedWindowConversation();
    if (scoped) {
      // A stale binding from an abandoned session must not receive wake-ups.
      // Returning null (rather than falling through to the frozen startup id)
      // keeps a same-window chat switch from re-routing to the old chat.
      return this.clock() - scoped.updatedAt > CONVERSATION_BINDING_TTL_SEC
        ? null
        : scoped.conversationId;
    }
    // No scoped activity at all: the startup host id is now the last resort.
    const direct = this.hostConversationId;
    if (
      direct &&
      UUID_RE.test(direct) &&
      this.conversationOwnedByThisWindow(direct)
    ) {
      return direct;
    }
    if (!windowScope.known) {
      const binding = this.readWindowBinding();
      if (!binding || !UUID_RE.test(binding.conversation_id)) return null;
      if (this.clock() - binding.at > CONVERSATION_BINDING_TTL_SEC) return null;
      return binding.conversation_id;
    }
    return null;
  }

  /**
   * Freshest scoped conversation for this window, ignoring the 2h wake TTL.
   *
   * Reads `active_conversation.by_scope[scopeKey]`. Used for job provenance
   * (an idle-but-live session must still be tagged) and as the first candidate
   * for `boundConversationBinding`.
   */
  private freshestScopedWindowConversation(): {
    conversationId: string;
    updatedAt: number;
    projectRoot: string | null;
  } | null {
    const windowScope = this.windowScope();
    if (!windowScope.known) return null;
    const candidates: Array<{
      conversationId: string;
      updatedAt: number;
      projectRoot: string | null;
    }> = [];
    try {
      const binding = this.readWindowBinding();
      if (binding && UUID_RE.test(binding.conversation_id)) {
        candidates.push({
          conversationId: binding.conversation_id,
          updatedAt: Number.isFinite(binding.at) ? binding.at : 0,
          projectRoot: binding.project_root ?? null,
        });
      }
    } catch {
      // A missing/corrupt binding is normal; the panel tracker may still know.
    }
    if (candidates.length === 0) return null;
    return candidates.reduce((best, entry) =>
      entry.updatedAt > best.updatedAt ? entry : best,
    );
  }

  /**
   * Resolve the provenance conversation for a new dispatch/resume.
   *
   * Priority is explicit and deterministic:
   *   1. the `conversation_id` tool argument (or `_meta` from this exact call),
   *   2. the freshest scoped window conversation, ignoring the wake TTL,
   *   3. startup `ANTIGRAVITY_CONVERSATION_ID` only when nothing else exists.
   */
  resolveDispatchOriginConversationId(
    explicitConversationId?: string | null,
    perCallConversationId?: string | null,
  ): string | null {
    const explicit = normalizeConversationId(explicitConversationId);
    if (explicit) return explicit;
    const perCall = normalizeConversationId(perCallConversationId);
    if (perCall && this.conversationOwnedByThisWindow(perCall)) {
      return perCall;
    }
    const scoped = this.freshestScopedWindowConversation();
    if (scoped) return scoped.conversationId;
    const direct = this.hostConversationId;
    if (
      direct &&
      UUID_RE.test(direct) &&
      this.conversationOwnedByThisWindow(direct)
    ) {
      return direct;
    }
    return null;
  }

  /**
   * Project this window last worked in.
   *
   * `active_context.json` is a single global file shared by every window, so
   * it must never override host project metadata, this window's scoped
   * binding, or the process workspace. It remains the last-resort fallback for
   * hook-only launches that carry no project metadata.
   */
  private currentProjectRoot(): string | null {
    const envProject = this.env.ANTIGRAVITY_PROJECT_ID;
    if (typeof envProject === "string" && envProject.trim()) {
      return envProject.trim();
    }
    // The scoped binding already records the project for this exact LS/ppid.
    try {
      const identity = resolveBindingScope({
        env: this.env,
        conversationId: this.hostConversationId,
        projectRoot: null,
        agyDataDir: this.appDataDir,
        identity: this.lsIdentityOverride,
      });
      const binding = readConversationBinding(this.conversationBindingPath, {
        scopeKey: identity.scopeKey,
        positiveOwner: (conversationId) =>
          this.conversationPositivelyOwnedByThisWindow(conversationId),
      });
      if (binding?.project_root) {
        return binding.project_root;
      }
    } catch {
      // A missing/scoped binding is normal before the first tool call.
    }
    try {
      const cwd = process.cwd();
      if (cwd && cwd !== this.stateDir && cwd !== path.dirname(this.stateDir)) {
        return cwd;
      }
    } catch {
      // process.cwd() can throw after the workspace was deleted.
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.activeContextPath, "utf8"));
      if (isDict(raw)) {
        const candidate =
          typeof raw.project_root === "string" && raw.project_root.trim()
            ? raw.project_root.trim()
            : typeof raw.projectRoot === "string" && raw.projectRoot.trim()
              ? raw.projectRoot.trim()
              : "";
        return candidate || null;
      }
    } catch {
      // A missing active context is normal before the first dispatch.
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
      agyDataDir: this.appDataDir,
      identity: this.lsIdentityOverride,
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
    // Never cache `ls:unknown`: a hub descriptor may appear moments after the
    // MCP server starts, and a stale unknown would permanently disable scope
    // isolation for this window.
    if (resolved.known) this.windowScopeCache = resolved;
    return resolved;
  }

  /** Test/embedding seam: force the next `windowScope()` to re-resolve. */
  resetWindowScopeCache(): void {
    this.windowScopeCache = null;
  }

  /**
   * Stable key identifying this MCP window's Language Server.
   *
   * A derived known scope always wins. Only a genuinely scopeless process may
   * fall back to inference from its own host conversation / parent pid; a
   * project root is never allowed to select another window's scope.
   */
  lsScopeKey(): string {
    const windowScope = this.windowScope();
    if (windowScope.known) return windowScope.scopeKey;
    return windowScope.scopeKey;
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
      const lock = this.presenceLockInspector
        ? this.presenceLockInspector(id)
        : inspectPresenceLock(id, { agyDataDir: this.appDataDir });
      // An unobservable lock (Windows advisory) or a failed probe cannot prove
      // ownership; fail closed instead of trusting an arbitrary host id.
      if (lock.state === "advisory" || lock.state === "indeterminate") {
        return false;
      }
      // Absent/unheld means no other live window holds the conversation.
      if (lock.state !== "held") return true;
      const alive = lock.aliveOwnerPids;
      if (alive.length === 0) return true;
      const owner = windowScope.lsPid ?? process.ppid;
      return Number.isInteger(owner) && alive.includes(owner);
    } catch {
      return false;
    }
  }

  /**
   * Positive presence-lock proof for a known window scope.
   *
   * Unlike `conversationOwnedByThisWindow` this never fails open: absent,
   * unheld, indeterminate, or foreign-held all return false. Used only to
   * decide whether an unscoped v1 record may be inherited after upgrade.
   */
  conversationPositivelyOwnedByThisWindow(
    conversationId: string | null | undefined,
  ): boolean {
    const id = typeof conversationId === "string" ? conversationId.trim() : "";
    if (!id) return false;
    const windowScope = this.windowScope();
    if (!windowScope.known || windowScope.lsPid === null) return false;
    try {
      const lock = this.presenceLockInspector
        ? this.presenceLockInspector(id)
        : inspectPresenceLock(id, { agyDataDir: this.appDataDir });
      return lock.state === "held" && lock.aliveOwnerPids.includes(windowScope.lsPid);
    } catch {
      return false;
    }
  }

  /** Read this window's scoped binding (never another window's). */
  private readWindowBinding(): ReturnType<typeof readConversationBinding> {
    return readConversationBinding(this.conversationBindingPath, {
      scopeKey: this.lsScopeKey(),
      positiveOwner: (conversationId) =>
        this.conversationPositivelyOwnedByThisWindow(conversationId),
    });
  }

  /**
   * Conversation id from `active_conversation.json` without the wake TTL.
   *
   * The side panel wants to keep showing the session the user opened even if
   * they paused long enough for auto-wake delivery to expire. `updatedAt` is
   * the hook write time (epoch seconds) so session resolution can compare it
   * with the hook-active tracker and transcript freshness.
   */
  boundConversationBinding(): {
    conversationId: string;
    updatedAt: number;
    projectRoot?: string | null;
    scoped?: boolean;
  } | null {
    // Live scoped activity always outranks the frozen startup host id: after a
    // same-window chat switch the env value still points at the previous chat.
    const candidates: Array<{
      conversationId: string;
      updatedAt: number;
      projectRoot: string | null;
      scoped: boolean;
    }> = [];
    const binding = this.readWindowBinding();
    if (binding && UUID_RE.test(binding.conversation_id)) {
      candidates.push({
        conversationId: binding.conversation_id,
        updatedAt:
          typeof binding.at === "number" && Number.isFinite(binding.at)
            ? binding.at
            : 0,
        projectRoot: binding.project_root ?? null,
        scoped: binding.scoped === true,
      });
    }
    if (candidates.length > 0) {
      const best = candidates.reduce((current, entry) =>
        entry.updatedAt > current.updatedAt ? entry : current,
      );
      return {
        conversationId: best.conversationId,
        updatedAt: best.updatedAt,
        projectRoot: best.projectRoot,
        scoped: best.scoped,
      };
    }
    if (
      this.hostConversationId &&
      UUID_RE.test(this.hostConversationId) &&
      this.conversationOwnedByThisWindow(this.hostConversationId)
    ) {
      return {
        conversationId: this.hostConversationId,
        updatedAt: this.clock(),
        projectRoot: this.currentProjectRoot(),
        scoped: true,
      };
    }
    return null;
  }

  boundConversationId(): string | null {
    return this.boundConversationBinding()?.conversationId ?? null;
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

  metaPath(jobId: string): string {
    return metaPath(this, jobId);
  }

  readMetaFile(source: string): Dict | null {
    return readMetaFile(this, source);
  }

  metaSources(): string[] {
    return metaSources(this);
  }

  _save_meta(meta: Dict): void {
    saveMeta(this, meta);
  }

  /** camelCase alias for the atomic meta writer. */
  saveMeta(meta: Dict): void {
    this._save_meta(meta);
  }

  loadMeta(jobId: string): Dict {
    return loadMeta(this, jobId);
  }

  load_meta(jobId: string): Dict {
    return this.loadMeta(jobId);
  }

  ensureProjectIdentity(meta: Dict): Dict {
    return ensureProjectIdentity(meta);
  }

  loadActiveContext(): Dict | null {
    return loadActiveContext(this);
  }

  load_active_context(): Dict | null {
    return this.loadActiveContext();
  }

  saveActiveContext(
    projectRoot: string | null | undefined,
    projectName?: string | null,
    batchId?: string | null,
  ): Dict | null {
    return saveActiveContext(this, projectRoot, projectName, batchId);
  }

  save_active_context(
    projectRoot: string | null | undefined,
    projectName?: string | null,
    batchId?: string | null,
  ): Dict | null {
    return this.saveActiveContext(projectRoot, projectName, batchId);
  }

  /** Public environment used for read overrides and child processes. */
  environment(): Record<string, string | undefined> {
    return this.env;
  }

  /** Effective unified settings (env overrides applied, persisted choices clamped). */
  getSettings(): UnifiedSettings {
    return readUnifiedSettings(this.stateDir, {
      pluginRoot: this.pluginRoot,
      env: this.env,
    });
  }

  get_settings(): UnifiedSettings {
    return this.getSettings();
  }

  /**
   * Persist a partial settings patch into `<stateDir>/config.json` while
   * preserving unrelated keys (`cockpit_api`, user annotations, …).
   */
  updateSettings(patch: Dict): UnifiedSettings {
    let availableExecutors: ExecutorName[] | undefined;
    if ("disabled_executors" in patch) {
      try {
        const caps = this.capabilities() as unknown as Record<string, unknown>;
        availableExecutors = EXECUTOR_NAMES.filter((name) => caps[name] === true);
      } catch {
        availableExecutors = undefined;
      }
    }
    const updated = updateUnifiedSettings(this.stateDir, patch, {
      pluginRoot: this.pluginRoot,
      env: this.env,
      availableExecutors,
    });
    return updated;
  }

  update_settings(patch: Dict): UnifiedSettings {
    return this.updateSettings(patch);
  }

  /**
   * Atomically persist the task-splitting granularity. The committed value is
   * returned even when an env override masks it in the dashboard.
   */
  setDelegationGranularity(granularity: string): string {
    const normalized = normalizeDelegationGranularity(granularity);
    if (normalized === null) {
      throw new Error(
        `Invalid granularity '${String(granularity)}'. Expected one of ${JSON.stringify(
          VALID_DELEGATION_GRANULARITIES,
        )}.`,
      );
    }
    const settings = persistDelegationGranularity(this.stateDir, normalized, {
      pluginRoot: this.pluginRoot,
      env: {},
    });
    return (
      normalizeDelegationGranularity(readConfig(this.stateDir).delegation_granularity) ??
      settings
    );
  }

  set_delegation_granularity(granularity: string): string {
    return this.setDelegationGranularity(granularity);
  }

  /** Dedicated writer for the unified default executor. */
  setDefaultExecutor(executor: string): (typeof VALID_EXECUTORS)[number] {
    const normalized = normalizeExecutorSetting(executor);
    if (normalized === null) {
      throw new Error(
        `Invalid default executor '${String(executor)}'. Expected one of ${JSON.stringify(
          VALID_EXECUTORS,
        )}.`,
      );
    }
    persistDefaultExecutor(this.stateDir, normalized, {
      pluginRoot: this.pluginRoot,
      env: {},
    });
    return (
      normalizeExecutorSetting(readConfig(this.stateDir).default_executor) ?? normalized
    );
  }

  set_default_executor(executor: string): (typeof VALID_EXECUTORS)[number] {
    return this.setDefaultExecutor(executor);
  }

  /** Read-only default executor; a malformed env typo never breaks a snapshot. */
  getDefaultExecutor(): (typeof VALID_EXECUTORS)[number] {
    return resolveDefaultExecutorSafe(this.pluginRoot, this.stateDir, this.env);
  }

  get_default_executor(): (typeof VALID_EXECUTORS)[number] {
    return this.getDefaultExecutor();
  }

  /** Register the cockpit payload builder to avoid a jobs -> bridge import cycle. */
  setCockpitStateBuilder(builder: ((options: Dict) => Dict) | null): void {
    this.cockpitStateBuilder = builder;
  }

  buildCockpitState(options: Dict): Dict {
    if (this.cockpitStateBuilder === null) {
      throw new Error("Cockpit state builder is not configured.");
    }
    return this.cockpitStateBuilder(options);
  }

  reconcileLiveness(meta: Dict): Dict {
    return reconcileLiveness(this, meta);
  }

  _reconcile_liveness(meta: Dict): Dict {
    return this.reconcileLiveness(meta);
  }

  createDoneEvent(jobId: string): DoneEvent {
    return createDoneEvent(this, jobId);
  }

  completeDone(jobId: string): void {
    completeDone(this, jobId);
  }

  persistOutputHeartbeat(jobId: string): void {
    persistOutputHeartbeat(this, jobId);
  }

  terminateProcessGroup(child: ChildProcess): Promise<void> {
    return terminateProcessGroup(child);
  }

  /**
   * Internal runner entry point, kept on the manager for tests/embedding hosts
   * that drive a worker directly. Prefer `dispatchTask` in production code.
   */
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
      this,
      jobId,
      executor,
      cmd,
      stdinText,
      effectiveCwd,
      stdoutPath,
      stderrPath,
      lastMsgPath,
      timeoutSec,
      idleTimeoutSec,
      maxConsecutiveErrors,
      maxTurns,
    );
  }

  // -- dispatch ------------------------------------------------------------

  dispatchTask(options: DispatchTaskOptions): Dict;
  dispatchTask(
    executor: string,
    prompt: string,
    cwd: string,
    options?: Partial<Omit<DispatchTaskOptions, "executor" | "prompt" | "cwd">>,
  ): Dict;
  dispatchTask(
    arg: DispatchTaskOptions | string,
    promptArg?: string,
    cwdArg?: string,
    optionsArg?: Partial<Omit<DispatchTaskOptions, "executor" | "prompt" | "cwd">>,
  ): Dict {
    return dispatchTaskWithArgs(this, arg, promptArg, cwdArg, optionsArg);
  }

  dispatchTaskAsync(options: DispatchTaskOptions): Promise<Dict>;
  dispatchTaskAsync(
    executor: string,
    prompt: string,
    cwd: string,
    options?: Partial<Omit<DispatchTaskOptions, "executor" | "prompt" | "cwd">>,
  ): Promise<Dict>;
  dispatchTaskAsync(
    arg: DispatchTaskOptions | string,
    promptArg?: string,
    cwdArg?: string,
    optionsArg?: Partial<Omit<DispatchTaskOptions, "executor" | "prompt" | "cwd">>,
  ): Promise<Dict> {
    return dispatchTaskAsyncWithArgs(this, arg, promptArg, cwdArg, optionsArg);
  }

  dispatch_task(
    executor: string,
    prompt: string,
    cwd: string,
    options?: Partial<Omit<DispatchTaskOptions, "executor" | "prompt" | "cwd">>,
  ): Dict {
    return this.dispatchTask(executor, prompt, cwd, options);
  }

  // -- polling -------------------------------------------------------------

  waitOrPoll(
    jobIds: string[],
    waitSeconds = 20,
    pollIntervalMs = 500,
  ): Promise<Dict[]> {
    return waitOrPoll(this, jobIds, waitSeconds, pollIntervalMs);
  }

  wait_or_poll(
    jobIds: string[],
    waitSeconds = 20,
    pollIntervalMs = 500,
  ): Promise<Dict[]> {
    return this.waitOrPoll(jobIds, waitSeconds, pollIntervalMs);
  }

  // -- resume --------------------------------------------------------------

  resumeTask(options: ResumeTaskOptions): Dict;
  resumeTask(
    jobId: string,
    prompt: string,
    options?: Partial<Omit<ResumeTaskOptions, "jobId" | "prompt">>,
  ): Dict;
  resumeTask(
    arg: ResumeTaskOptions | string,
    promptArg?: string,
    optionsArg?: Partial<Omit<ResumeTaskOptions, "jobId" | "prompt">>,
  ): Dict {
    return resumeTaskWithArgs(this, arg, promptArg, optionsArg);
  }

  resumeTaskAsync(options: ResumeTaskOptions): Promise<Dict>;
  resumeTaskAsync(
    jobId: string,
    prompt: string,
    options?: Partial<Omit<ResumeTaskOptions, "jobId" | "prompt">>,
  ): Promise<Dict>;
  resumeTaskAsync(
    arg: ResumeTaskOptions | string,
    promptArg?: string,
    optionsArg?: Partial<Omit<ResumeTaskOptions, "jobId" | "prompt">>,
  ): Promise<Dict> {
    return resumeTaskAsyncWithArgs(this, arg, promptArg, optionsArg);
  }

  resume_task(
    jobId: string,
    prompt: string,
    options?: Partial<Omit<ResumeTaskOptions, "jobId" | "prompt">>,
  ): Dict {
    return this.resumeTask(jobId, prompt, options);
  }

  // -- meta loading / chain info ------------------------------------------

  loadAllMetas(): Dict[] {
    return loadAllMetas(this);
  }

  _load_all_metas(): Dict[] {
    return this.loadAllMetas();
  }

  _job_chain_info(metas: Dict[]): Record<string, Dict> {
    return jobChainInfo(metas);
  }

  // -- dashboard job projection -------------------------------------------

  _dashboardJob(
    metaInput: Dict,
    options: {
      rootJobId?: string | null;
      attemptIndex?: number | null;
      attemptCount?: number | null;
      peers?: Dict[] | null;
    } = {},
  ): Dict {
    return dashboardJob(this, metaInput, options);
  }

  _dashboard_job(
    metaInput: Dict,
    rootJobId?: string | null,
    attemptIndex?: number | null,
    attemptCount?: number | null,
    peers?: Dict[] | null,
  ): Dict {
    return this._dashboardJob(metaInput, { rootJobId, attemptIndex, attemptCount, peers });
  }

  // -- dashboard -----------------------------------------------------------

  getDashboardState(
    options?: DashboardOptions | number,
    selectedJobIdArg?: string | null,
    batchIdArg?: string | null,
    projectRootArg?: string | null,
  ): Dict {
    return buildDashboardState(this, options, selectedJobIdArg, batchIdArg, projectRootArg);
  }

  get_dashboard_state(
    options?: DashboardOptions | number,
    selectedJobIdArg?: string | null,
    batchIdArg?: string | null,
    projectRootArg?: string | null,
  ): Dict {
    return this.getDashboardState(options, selectedJobIdArg, batchIdArg, projectRootArg);
  }

  appJobAction(options: AppJobActionOptions): Dict {
    return runAppJobAction(this, options);
  }

  app_job_action(
    action: string,
    jobId?: string | null,
    options?: Omit<AppJobActionOptions, "action" | "jobId">,
  ): Dict {
    return this.appJobAction({ ...(options ?? {}), action, jobId: jobId ?? null });
  }

  // -- details / merge / manage -------------------------------------------

  getTaskDetails(jobId: string, options: TaskDetailsOptions = {}): Dict {
    return readTaskDetails(this, jobId, options);
  }

  getTaskDetailsAsync(jobId: string, options: TaskDetailsOptions = {}): Promise<Dict> {
    return readTaskDetailsAsync(this, jobId, options);
  }

  get_task_details(jobId: string, options: TaskDetailsOptions = {}): Dict {
    // Reading task details is an acknowledgement: drop any deferred completion
    // entry for this job so it can never become a zombie pending item.
    try {
      autoConfirmPendingForJob(this.stateDir, jobId);
    } catch {
      // Best-effort inbox hygiene.
    }
    return this.getTaskDetails(jobId, options);
  }

  mergeWorktree(jobId: string, cleanup = false): Dict {
    return applyWorktreeMerge(this, jobId, cleanup);
  }

  mergeWorktreeAsync(jobId: string, cleanup = false): Promise<Dict> {
    return applyWorktreeMergeAsync(this, jobId, cleanup);
  }

  merge_worktree(jobId: string, cleanup = false): Dict {
    return this.mergeWorktree(jobId, cleanup);
  }

  manageJob(
    action: string,
    jobId?: string | null,
    limit = 20,
    options: { reason?: string | null } = {},
  ): Dict {
    return runManageJob(this, action, jobId, limit, options);
  }

  manageJobAsync(
    action: string,
    jobId?: string | null,
    limit = 20,
    options: { reason?: string | null } = {},
  ): Promise<Dict> {
    return runManageJobAsync(this, action, jobId, limit, options);
  }

  manage_job(
    action: string,
    jobId?: string | null,
    limit = 20,
    options: { reason?: string | null } = {},
  ): Dict {
    return this.manageJob(action, jobId, limit, options);
  }

  // -- retention -----------------------------------------------------------

  /**
   * Run one retention and orphan-worktree cleanup pass.
   *
   * `immediate` is the user-triggered "Clean up" path: it ignores the orphan
   * grace window but still never touches running jobs or unmerged worktrees
   * that belong to a live job.
   */
  runRetentionSweep(options: { immediate?: boolean } = {}): RetentionReport {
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
    const policy = resolveRetentionPolicy(this.getSettings(), this.env);
    this.lastRetentionSweepAt = this.now();
    return runRetention({
      jobsDir: this.jobsDir,
      worktreesDir: this.worktreesDir,
      metas,
      nowSec: this.now(),
      policy,
      immediate: options.immediate === true,
    });
  }

  /** Non-blocking variant of `runRetentionSweep` using `removeWorktreeAsync`. */
  async runRetentionSweepAsync(options: { immediate?: boolean } = {}): Promise<RetentionReport> {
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
    const policy = resolveRetentionPolicy(this.getSettings(), this.env);
    this.lastRetentionSweepAt = this.now();
    return runRetentionAsync({
      jobsDir: this.jobsDir,
      worktreesDir: this.worktreesDir,
      metas,
      nowSec: this.now(),
      policy,
      immediate: options.immediate === true,
    });
  }

  /** Throttled, never-throwing automatic sweep (at most once per hour). */
  maybeAutoRetentionSweep(): RetentionReport | null {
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
      return this.runRetentionSweep({ immediate: false });
    } catch {
      return null;
    }
  }

  /** Async throttled, never-throwing automatic sweep for background timers. */
  async maybeAutoRetentionSweepAsync(): Promise<RetentionReport | null> {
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
      return await this.runRetentionSweepAsync({ immediate: false });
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
        void this.maybeAutoRetentionSweepAsync().catch(() => {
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

  /** Fast disk usage summary used by the environment doctor. */
  storageSummary(): DiskUsageSummary {
    return inspectStorage({
      jobsDir: this.jobsDir,
      worktreesDir: this.worktreesDir,
      metas: this.loadAllMetas(),
      nowSec: this.now(),
    });
  }

  /** Lightweight job rows for the context monitor, deduplicated by job_id. */
  listJobsForMonitor(): Dict[] {
    return listMonitorJobs(this);
  }

  list_jobs_for_monitor(): Dict[] {
    return this.listJobsForMonitor();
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
