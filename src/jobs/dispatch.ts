// Task dispatch and resume orchestration.
//
// Validates inputs, prepares the workspace/worktree, writes the initial meta,
// and starts the async runner. The actual process supervision lives in
// `runner.ts`; capability probing and command construction live in the
// executor adapters.

import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

import * as git_ops from "./git_ops";
import {
  dispatchOptionsSchema,
  reasoningEffortSchema,
  type ParsedDispatchOptions,
} from "./dispatch_schema";
import { pruneStalePendingCompletions } from "../wake/pending_completions";
import { autoConfirmPendingForJob } from "../wake/pending_completions";
import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  applyPrivateDirMode,
  applyPrivateFileMode,
  safeRealpath,
} from "../shared/utils";
import { createHostAdapter } from "../adapters";
import { getHostCapabilities, type HostAdapter, type OriginLs } from "../adapters/types";
import { mergeConversationState } from "../shared/conversation_state";
import { resolveGitCommonDirAsync } from "./executors/dsh_impl/bin";
import { normalizeAllowedPaths } from "../telemetry/limits";
import {
  ROLE_PREAMBLES,
  type Dict,
  type DispatchTaskOptions,
  type JobManagerHost,
  type ResumeTaskOptions,
  type WorkspaceBaseline,
} from "./types";
import {
  EXECUTOR_NAMES,
  defaultExecutorPinnedByEnv,
  resolveDefaultExecutorSafe,
  resolveDshReasoningEffort,
  type ExecutorName,
} from "../shared/settings";
import { resolveDshReviewerReasoningEffort } from "./executors/dsh_impl/config";
import { probeEnvironmentCapabilities, probeSingleExecutor } from "./capabilities";
import type { EnvironmentCapabilities } from "./capability_types";
import { composeExecutionPrompt } from "./execution_hints";
import {
  expandUser,
  inferMode,
  isDict,
  normalizeIdleTimeout,
  normalizeTimeout,
  resolveDefaultIdleTimeoutSec,
  resolveReviewerIdleTimeoutSec,
  resolveReviewerTimeoutSec,
  resolveDefaultExecutor,
  resolveProjectIdentity,
  validateCwd,
} from "./helpers";
import { saveActiveContext } from "./store";
import {
  isTaskResolved,
  isTerminalFailureStatus,
  markTaskResolved,
  normalizeTaskResolution,
  resumedParentIdsOf,
  type TaskResolution,
} from "./resolution";
import { ACTIVE_TASK_STATUSES, statusText } from "./status";
import { createDoneEvent, spawnWorker } from "./runner";
import {
  getExecutorAdapter,
  missingAnyExecutorsMessage,
  missingExecutorMessage,
} from "./executors/registry";
import { createAcpAdapter } from "./executors/acp";
import type { ExecutorAdapter } from "./executors/types";
import { resolveCodexConfigModel } from "./executors/codex_config";
import { formatProfilePrompt, resolveAgentProfile } from "./profiles";

interface AvailableExecutorsSnapshot {
  capabilities: EnvironmentCapabilities;
  available: Set<string>;
}

/** Executors whose adapter reports them as installed in this environment. */
async function availableExecutors(
  host: JobManagerHost,
  options: { forceRefresh?: boolean; executor?: ExecutorName } = {},
): Promise<AvailableExecutorsSnapshot> {
  const probeOptions = {
    env: host.env,
    stateDir: host.stateDir,
    pluginRoot: host.pluginRoot,
    defaultExecutor: resolveDefaultExecutorSafe(host.pluginRoot, host.stateDir, host.env),
    ...(options.forceRefresh === true ? { forceRefresh: true } : {}),
  };
  let capabilities: EnvironmentCapabilities;
  if (
    options.executor !== undefined &&
    host.capabilityProbe === probeEnvironmentCapabilities
  ) {
    capabilities = await probeSingleExecutor(options.executor, probeOptions);
  } else if (options.forceRefresh === true && typeof host.capabilityProbe === "function") {
    capabilities = await host.capabilityProbe({ ...probeOptions, forceRefresh: true });
  } else {
    capabilities = await host.capabilities();
  }
  const available = new Set<string>();
  for (const name of EXECUTOR_NAMES) {
    const adapter = getExecutorAdapter(name);
    if (adapter !== null && adapter.isAvailable(capabilities)) {
      available.add(name);
    }
  }
  return { capabilities, available };
}

function unavailableExecutorMessage(
  executor: string,
  capabilities: EnvironmentCapabilities | null,
): string {
  const entry = capabilities?.executors?.find((item) => item.name === executor);
  if (entry?.path) {
    return (
      `Cannot start a job because executor '${executor}' (${entry.path}) failed its health probe or timed out. ` +
      `Verify \`${executor} --version\` succeeds and retry.`
    );
  }
  return missingExecutorMessage(executor);
}

function unavailableEnabledExecutorsMessage(
  enabledExecutors: readonly ExecutorName[],
  disabledCount: number,
  capabilities: EnvironmentCapabilities | null,
): string {
  const byName = new Map(
    (capabilities?.executors ?? []).map((item) => [item.name, item]),
  );
  const probeFailed = enabledExecutors.filter((name) => Boolean(byName.get(name)?.path));
  if (disabledCount === 0 && probeFailed.length === 0) {
    return missingAnyExecutorsMessage();
  }
  if (enabledExecutors.length === 1) {
    const only = enabledExecutors[0];
    const entry = byName.get(only);
    if (entry?.path) {
      return (
        `Cannot start a job because enabled executor '${only}' (${entry.path}) failed its health probe or timed out. ` +
        `Verify \`${only} --version\` succeeds and retry.`
      );
    }
    return (
      `Cannot start a job because enabled executor '${only}' is unavailable (binary not found or health probe failed). ` +
      missingExecutorMessage(only)
    );
  }
  const details = enabledExecutors.map((name) => {
    const entry = byName.get(name);
    return entry?.path
      ? `'${name}' (${entry.path}: probe failed or timed out)`
      : `'${name}' (binary unavailable)`;
  });
  return (
    `Cannot start a job because none of the enabled executors (${enabledExecutors.map((n) => `'${n}'`).join(", ")}) are available: ` +
    `${details.join("; ")}.`
  );
}

/** A dispatch may supersede at most this many failed tasks. */
export const MAX_SUPERSEDES = 20;

interface SupersedeReport {
  resolved: Array<{ task_id: string; resolution: TaskResolution }>;
  ignored: Array<{ task_id: string; reason: string }>;
}

/**
 * Resolve the terminal failures a new dispatch supersedes.
 *
 * Unknown / out-of-scope / non-failure ids are reported and ignored so a stale
 * task id can never block the new dispatch. Only tasks sharing this dispatch's
 * conversation (or, without a conversation, its project root) qualify.
 */
function supersedeFailedTasks(
  host: JobManagerHost,
  newJobId: string,
  requested: readonly string[],
  scope: { originConversationId: string | null; projectRoot: string },
): SupersedeReport {
  const report: SupersedeReport = { resolved: [], ignored: [] };
  const ids = [...new Set(requested.map((value) => String(value).trim()).filter(Boolean))];
  if (ids.length === 0) {
    return report;
  }
  const requestedIds = new Set(ids.slice(0, MAX_SUPERSEDES));
  for (const id of ids.slice(MAX_SUPERSEDES)) {
    report.ignored.push({ task_id: id, reason: `exceeds the ${MAX_SUPERSEDES}-task limit` });
  }
  let metas: Dict[];
  try {
    metas = host.loadAllMetas();
  } catch {
    for (const id of requestedIds) {
      report.ignored.push({ task_id: id, reason: "task store unavailable" });
    }
    return report;
  }
  const byId = new Map<string, Dict>();
  for (const meta of metas) {
    const id = String(meta.job_id ?? "").trim();
    if (id) byId.set(id, meta);
  }
  const resumedParents = resumedParentIdsOf(metas);
  for (const id of requestedIds) {
    const candidate = byId.get(id);
    if (!candidate) {
      report.ignored.push({ task_id: id, reason: "task not found" });
      continue;
    }
    if (!isTerminalFailureStatus(candidate.status)) {
      report.ignored.push({ task_id: id, reason: "not a terminal failure" });
      continue;
    }
    if (
      normalizeTaskResolution(candidate.resolution) !== null ||
      isTaskResolved(candidate, metas, resumedParents)
    ) {
      report.ignored.push({ task_id: id, reason: "already resolved" });
      continue;
    }
    const candidateConversation = String(candidate.origin_conversation_id ?? "").trim();
    if (scope.originConversationId) {
      if (candidateConversation !== scope.originConversationId) {
        report.ignored.push({ task_id: id, reason: "different conversation" });
        continue;
      }
    } else if (String(candidate.project_root ?? "").trim() !== scope.projectRoot) {
      report.ignored.push({ task_id: id, reason: "different project" });
      continue;
    }
    const latest = host.loadMeta(id);
    const resolution = markTaskResolved(latest, {
      kind: "superseded",
      nowSec: host.clock(),
      byTaskId: newJobId,
      reason: `superseded by ${newJobId}`,
    });
    host.saveMeta(latest);
    report.resolved.push({ task_id: id, resolution });
  }
  return report;
}

/** Normalize both supported `dispatchTask` call shapes. */
export function dispatchTaskWithArgs(
  host: JobManagerHost,
  arg: DispatchTaskOptions | string,
  promptArg?: string,
  cwdArg?: string,
  optionsArg?: Partial<Omit<DispatchTaskOptions, "executor" | "prompt" | "cwd">>,
): Promise<Dict> {
  const opts: DispatchTaskOptions =
    typeof arg === "string"
      ? { ...(optionsArg ?? {}), executor: arg, prompt: promptArg ?? "", cwd: cwdArg ?? "" }
      : arg;
  return dispatchTask(host, opts);
}

export class DispatchAbortedError extends Error {
  constructor(message = "Task dispatch aborted by caller before worker spawn.") {
    super(message);
    this.name = "DispatchAbortedError";
  }
}

export class ActiveDependsOnError extends Error {
  readonly activeDependencies: ReadonlyArray<{ id: string; status: string }>;

  constructor(
    message: string,
    activeDependencies: ReadonlyArray<{ id: string; status: string }>,
  ) {
    super(message);
    this.name = "ActiveDependsOnError";
    this.activeDependencies = activeDependencies;
  }
}

function assertNoActiveDependsOn(
  host: JobManagerHost,
  dependsOn: readonly string[],
): void {
  if (dependsOn.length === 0 || typeof host.loadMeta !== "function") return;
  const seen = new Set<string>();
  const activeUpstream: Array<{ id: string; status: string }> = [];

  for (const rawId of dependsOn) {
    const id = String(rawId).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    let meta: Dict | null = null;
    try {
      meta = host.loadMeta(id);
    } catch {
      // Unknown, missing, or pruned task ids remain allowed in depends_on.
      continue;
    }
    if (!isDict(meta)) continue;

    let status = statusText(meta.status);
    if (ACTIVE_TASK_STATUSES.has(status) && typeof host.reconcileLiveness === "function") {
      try {
        const reconciled = host.reconcileLiveness(meta);
        if (isDict(reconciled)) {
          status = statusText(reconciled.status);
        }
      } catch {
        // Keep the stored status if liveness reconciliation fails.
      }
    }

    if (ACTIVE_TASK_STATUSES.has(status)) {
      activeUpstream.push({ id, status });
    }
  }

  if (activeUpstream.length > 0) {
    const summary = activeUpstream
      .map(({ id, status }) => `${id} (${status})`)
      .join(", ");
    throw new ActiveDependsOnError(
      `Cannot dispatch task while upstream depends_on task(s) are still active: ${summary}. ` +
        `depends_on is metadata for topology/review linkage and does not queue or block execution; ` +
        `wait for upstream task(s) to finish before dispatching.`,
      activeUpstream,
    );
  }
}

interface PreparedDispatch extends Omit<ParsedDispatchOptions, "executor" | "allowedPaths" | "model" | "reasoningEffort"> {
  opts: DispatchTaskOptions;
  resolvedProfile: ReturnType<typeof resolveAgentProfile>;
  acpAdapter: ExecutorAdapter | null;
  executor: string;
  executorRequested: string;
  executorFallback: { requested: string; selected: string } | null;
  resolvedMode: string;
  allowedPaths: string[] | null;
  explicitModel: string | null;
  configModel: string | null;
  model: string | null;
  explicitReasoningEffort: string | null;
  effectiveReasoningEffort: string | null;
  baseCwd: string;
  jobId: string;
  taskAdapter: HostAdapter;
  originHost: string;
}

interface BuiltDispatch {
  jobDir: string;
  resolvedRoot: string;
  resolvedName: string;
  originLs: OriginLs | null;
  stdoutPath: string;
  stderrPath: string;
  lastMsgPath: string;
  cmd: string[];
  stdinText: string | null;
}

async function prepareDispatch(
  host: JobManagerHost,
  opts: DispatchTaskOptions,
): Promise<PreparedDispatch> {
  const requestedProfileId =
    typeof opts.profile === "string" && opts.profile.trim() ? opts.profile.trim() : null;
  const resolvedProfile = requestedProfileId ? resolveAgentProfile(requestedProfileId, host.stateDir) : null;
  if (requestedProfileId !== null && resolvedProfile === null) {
    throw new Error(
      `Unknown agent profile '${requestedProfileId}'. Add a JSON profile under '${path.join(host.stateDir, "profiles")}' or use a built-in profile.`,
    );
  }

  const parsedResult = dispatchOptionsSchema.safeParse(opts);
  if (!parsedResult.success) {
    throw new Error(parsedResult.error.issues[0]?.message ?? "Invalid dispatch options.");
  }
  const parsed = parsedResult.data;
  assertNoActiveDependsOn(host, parsed.dependsOn);
  const callerExecutor = parsed.executor;

  let acpAdapter: ExecutorAdapter | null = null;
  let requestedExecutor: string | undefined = callerExecutor;
  if (requestedExecutor === undefined && resolvedProfile !== null) {
    if (resolvedProfile.harness === "acp" && resolvedProfile.acp_command) {
      acpAdapter = createAcpAdapter({
        name: resolvedProfile.id,
        label: resolvedProfile.label,
        cli: resolvedProfile.acp_command,
        args: resolvedProfile.acp_args,
      });
    } else {
      requestedExecutor = resolvedProfile.harness;
    }
  }

  const currentSettings = host.getSettings();
  const disabledExecutors = new Set<string>(currentSettings.disabled_executors ?? []);
  if (requestedExecutor !== undefined && disabledExecutors.has(requestedExecutor)) {
    throw new Error(
      `Executor '${requestedExecutor}' is disabled in Brawn Settings. Enable it in Settings or choose an enabled executor.`,
    );
  }
  let executor =
    acpAdapter !== null
      ? "acp"
      : requestedExecutor ?? resolveDefaultExecutor(host.pluginRoot, host.stateDir, host.env);
  let executorFallback: { requested: string; selected: string } | null = null;
  const explicitExecutor = callerExecutor;
  let probeSnapshot = host.usesDefaultCliBuilder
    ? await availableExecutors(
        host,
        explicitExecutor === undefined ? {} : { executor: explicitExecutor },
      )
    : null;
  let available = probeSnapshot ? probeSnapshot.available : null;
  let capabilities = probeSnapshot ? probeSnapshot.capabilities : null;
  let refreshedAvailability = false;
  const refreshAvailable = async (): Promise<void> => {
    if (refreshedAvailability || !host.usesDefaultCliBuilder) return;
    refreshedAvailability = true;
    probeSnapshot = await availableExecutors(host, {
      forceRefresh: true,
      ...(explicitExecutor === undefined ? {} : { executor: explicitExecutor }),
    });
    available = probeSnapshot.available;
    capabilities = probeSnapshot.capabilities;
  };
  const isUsable = (name: string): boolean =>
    !disabledExecutors.has(name) && (available === null || available.has(name));

  // If the selected/default executor is enabled and fails the cached check,
  // re-probe once with forceRefresh before falling back or failing.
  if (acpAdapter === null && available !== null && !disabledExecutors.has(executor) && !available.has(executor)) {
    await refreshAvailable();
  }

  if (acpAdapter === null && requestedExecutor === undefined && !isUsable(executor)) {
    if (defaultExecutorPinnedByEnv(host.env)) {
      if (disabledExecutors.has(executor)) {
        throw new Error(
          `Executor '${executor}' (from BRAWN_DEFAULT_EXECUTOR) is disabled in Brawn Settings. Enable it in Settings or unset BRAWN_DEFAULT_EXECUTOR.`,
        );
      }
      throw new Error(unavailableExecutorMessage(executor, capabilities));
    }
    let fallback = EXECUTOR_NAMES.find((name) => isUsable(name));
    if (fallback === undefined) {
      const enabledExecutors = EXECUTOR_NAMES.filter((name) => !disabledExecutors.has(name));
      if (enabledExecutors.length === 0) {
        throw new Error(
          "Cannot start a job because no enabled local agents are available. Enable at least one local agent in Brawn Settings.",
        );
      }
      await refreshAvailable();
      fallback = EXECUTOR_NAMES.find((name) => isUsable(name));
      if (fallback === undefined) {
        throw new Error(unavailableEnabledExecutorsMessage(enabledExecutors, disabledExecutors.size, capabilities));
      }
    }
    executorFallback = { requested: executor, selected: fallback };
    executor = fallback;
  }
  if (acpAdapter === null && disabledExecutors.has(executor)) {
    throw new Error(
      `Executor '${executor}' is disabled in Brawn Settings. Enable it in Settings or choose an enabled executor.`,
    );
  }
  const executorRequested = executorFallback?.requested ?? executor;
  const resolvedMode = inferMode(parsed.role, opts.mode);
  const callerTimeout = opts.timeoutSec ?? opts.timeout_sec;
  const timeoutSec =
    parsed.role === "reviewer" && (callerTimeout === undefined || callerTimeout === null)
      ? resolveReviewerTimeoutSec(host.env)
      : parsed.timeoutSec;
  const callerIdleTimeout = opts.idleTimeoutSec ?? opts.idle_timeout_sec;
  const idleTimeoutSec =
    callerIdleTimeout === undefined || callerIdleTimeout === null
      ? parsed.role === "reviewer"
        ? resolveReviewerIdleTimeoutSec(host.env)
        : resolveDefaultIdleTimeoutSec(host.env)
      : parsed.idleTimeoutSec;
  const allowedPaths = normalizeAllowedPaths(
    parsed.allowedPaths !== undefined && parsed.allowedPaths !== null
      ? (parsed.allowedPaths as string[])
      : resolvedProfile?.allowed_paths ?? null,
  );
  const explicitModel = parsed.model ?? resolvedProfile?.model ?? null;
  // Codex resolves its own configured model from config.toml. Persist that
  // model for the sidebar, but never forward it as `-m` unless the caller
  // pinned it explicitly.
  const configModel =
    explicitModel === null && executor === "codex" ? resolveCodexConfigModel(host.childEnv()) : null;
  const model = explicitModel ?? configModel;
  const explicitReasoningEffort = reasoningEffortSchema.parse(
    parsed.reasoningEffort || (resolvedProfile?.reasoning_effort ?? "").trim().toLowerCase(),
  );
  const reviewerDefaultReasoningEffort =
    parsed.role === "reviewer"
      ? executor === "dsh"
        ? resolveDshReviewerReasoningEffort(model, { env: host.env })
        : executor === "codex"
          ? "low"
          : "medium"
      : null;
  const effectiveReasoningEffort =
    explicitReasoningEffort === null || (explicitReasoningEffort as string) === "inherit"
      ? reviewerDefaultReasoningEffort
      : explicitReasoningEffort;
  const baseCwd = validateCwd(opts.cwd);
  const requestedHostId = parsed.originHost ? parsed.originHost.trim().toLowerCase() : "";
  const taskAdapter: HostAdapter = (() => {
    if (requestedHostId) {
      const fromRegistry = host.hostRegistry?.get(requestedHostId);
      if (fromRegistry) return fromRegistry;
      if (host.hostAdapter.name === requestedHostId) return host.hostAdapter;
      if (
        requestedHostId === "agy" ||
        requestedHostId === "codex" ||
        requestedHostId === "generic"
      ) {
        return createHostAdapter({
          host: requestedHostId,
          env: host.env,
          stateDir: host.stateDir,
        });
      }
    }
    return host.hostAdapter;
  })();
  const originHost = requestedHostId || taskAdapter.name;

  // For Codex dispatches without a real thread id (missing or `mcp-*` bridge
  // fallback), auto-bind to the freshest active Codex thread for `baseCwd`,
  // excluding all of Brawn's own codex worker session_ids so workers never
  // hijack the parent Codex Desktop thread.
  let effectiveOriginConversationId = parsed.originConversationId;
  if (
    taskAdapter.name === "codex" &&
    taskAdapter.resolveActiveConversationForCwd &&
    (!effectiveOriginConversationId || effectiveOriginConversationId.startsWith("mcp-"))
  ) {
    try {
      const excludeIds = new Set<string>();
      for (const existing of host.loadAllMetas()) {
        const sid = typeof existing.session_id === "string" ? existing.session_id.trim() : "";
        if (sid) excludeIds.add(sid);
      }
      const resolvedThread = taskAdapter.resolveActiveConversationForCwd(baseCwd, {
        excludeIds,
      });
      if (resolvedThread) {
        effectiveOriginConversationId = resolvedThread;
      }
    } catch {
      // Best-effort Codex thread binding; keep original fallback id on failure.
    }
  }
  if (acpAdapter !== null) {
    if (host.usesDefaultCliBuilder && !acpAdapter.isAvailable(await host.capabilities())) {
      throw new Error(acpAdapter.missingMessage());
    }
  } else if (available !== null && !available.has(executor)) {
    throw new Error(unavailableExecutorMessage(executor, capabilities));
  }
  const stamp = new Date(host.clock() * 1000);
  const hhmmss =
    String(stamp.getHours()).padStart(2, "0") +
    String(stamp.getMinutes()).padStart(2, "0") +
    String(stamp.getSeconds()).padStart(2, "0");
  const jobId = `${executor}-${hhmmss}-${randomBytes(3).toString("hex")}`;

  return {
    ...parsed,
    originConversationId: effectiveOriginConversationId,
    timeoutSec,
    idleTimeoutSec,
    opts,
    resolvedProfile,
    acpAdapter,
    executor,
    executorRequested,
    executorFallback,
    resolvedMode,
    allowedPaths,
    explicitModel,
    configModel,
    model,
    explicitReasoningEffort,
    effectiveReasoningEffort,
    baseCwd,
    jobId,
    taskAdapter,
    originHost,
  };
}

function captureHostOrigin(
  host: JobManagerHost,
  conversationId: string | null,
  projectRoot: string,
  adapter: HostAdapter = host.hostAdapter,
): OriginLs | null {
  const hostDataDir =
    adapter === host.hostAdapter
      ? host.appDataDir
      : adapter.resolveDataDir?.({ env: host.env }) ?? "";
  return (
    (adapter.captureOriginContext?.({
      env: host.env,
      conversationId,
      projectRoot,
      ...(hostDataDir
        ? {
            daemonDir: path.join(hostDataDir, "daemon"),
            hostDataDir,
          }
        : {}),
      now: () => host.clock(),
    }) as OriginLs | null | undefined) ?? null
  );
}

function buildDispatchCommandAndFiles(
  host: JobManagerHost,
  prep: PreparedDispatch,
  worktreeInfo: Dict | null,
  effectiveCwd: string,
  isGit: boolean,
  gitCommonDir?: string | null,
): BuiltDispatch {
  const {
    opts,
    resolvedProfile,
    acpAdapter,
    executor,
    prompt,
    role,
    resolvedMode,
    timeoutSec,
    originConversationId,
    resumeSessionId,
    explicitModel,
    projectRoot,
    projectName,
    baseCwd,
    jobId,
  } = prep;

  // Create the job directory only after worktree preparation succeeds so a
  // failed dispatch cannot leave an empty `jobs/<id>` behind.
  const jobDir = path.join(host.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  applyPrivateDirMode(jobDir);

  let resolvedRoot: string;
  let resolvedName: string;
  if (projectRoot) {
    resolvedRoot = safeRealpath(expandUser(projectRoot));
    resolvedName = projectName || path.basename(resolvedRoot) || resolvedRoot;
  } else {
    [resolvedRoot, resolvedName] = resolveProjectIdentity(baseCwd, worktreeInfo);
  }
  // Record which host/window dispatched this job. Secrets (e.g. CSRF tokens)
  // are never persisted: wake-time delivery re-reads them live.
  const originLs: OriginLs | null =
    opts.originLs ??
    opts.origin_ls ??
    captureHostOrigin(host, originConversationId, resolvedRoot, prep.taskAdapter);
  const promptWithProfile =
    resolvedProfile !== null && !resumeSessionId
      ? formatProfilePrompt(resolvedProfile, prompt)
      : prompt;
  const fullPrompt = composeExecutionPrompt(role, promptWithProfile, ROLE_PREAMBLES[role], {
    resume: Boolean(resumeSessionId),
    env: host.env,
  });

  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  const promptPath = path.join(jobDir, "prompt.txt");
  fs.writeFileSync(promptPath, fullPrompt, {
    encoding: "utf8",
    mode: PRIVATE_FILE_MODE,
  });
  applyPrivateFileMode(promptPath);

  const effectiveReasoningEffort =
    prep.effectiveReasoningEffort ??
    (executor === "dsh" ? resolveDshReasoningEffort(role, host.env) : "inherit");

  const [cmd, stdinText] = (() => {
    const wtPath = worktreeInfo ? String(worktreeInfo.worktree_root) : null;
    if (acpAdapter !== null && host.usesDefaultCliBuilder) {
      const cmdOpts = {
        prompt: fullPrompt,
        effectiveCwd,
        mode: resolvedMode,
        lastMsgPath,
        model: explicitModel,
        isGit,
        worktreePath: wtPath,
        env: host.env,
        role,
        reasoningEffort: effectiveReasoningEffort,
        gitCommonDir,
        timeoutSec,
      };
      return resumeSessionId ? acpAdapter.buildResumeCommand(cmdOpts, resumeSessionId) : acpAdapter.buildCommand(cmdOpts);
    }
    return host.cliBuilder(
      executor, fullPrompt, effectiveCwd, resolvedMode, lastMsgPath, explicitModel,
      resumeSessionId, isGit, wtPath, host.env,
      { role, reasoningEffort: effectiveReasoningEffort, gitCommonDir, timeoutSec },
    );
  })();

  return {
    jobDir,
    resolvedRoot,
    resolvedName,
    originLs,
    stdoutPath,
    stderrPath,
    lastMsgPath,
    cmd,
    stdinText,
  };
}

function commitAndSpawnDispatch(
  host: JobManagerHost,
  prep: PreparedDispatch,
  built: BuiltDispatch,
  worktreeInfo: Dict | null,
  effectiveCwd: string,
  workspaceBaseline: WorkspaceBaseline | null,
): Dict {
  const {
    resolvedProfile,
    acpAdapter,
    executor,
    executorRequested,
    executorFallback,
    role,
    phase,
    resolvedMode,
    timeoutSec,
    idleTimeoutSec,
    maxConsecutiveErrors,
    maxTurns,
    allowedPaths,
    originConversationId,
    dependsOn: normalizedDependsOn,
    resumeSessionId,
    configModel,
    model,
    explicitReasoningEffort,
    effectiveReasoningEffort,
    parentJobId,
    taskTitle,
    batchId,
    assignmentReason,
    supersedes,
    baseCwd,
    jobId,
    taskAdapter,
    originHost,
  } = prep;
  const {
    jobDir,
    resolvedRoot,
    resolvedName,
    originLs,
    stdoutPath,
    stderrPath,
    lastMsgPath,
    cmd,
    stdinText,
  } = built;

  const taskDataDir =
    taskAdapter === host.hostAdapter
      ? host.appDataDir
      : taskAdapter.resolveDataDir?.({ env: host.env }) ?? "";
  const wakeAnchor = originConversationId
    ? (taskAdapter.readWakeAnchor?.(originConversationId, {
        nowSec: host.clock(),
        ...(taskDataDir ? { dataDir: taskDataDir } : {}),
      }) ?? null)
    : null;

  const meta: Dict = {
    job_id: jobId,
    parent_job_id: parentJobId,
    task_title: taskTitle,
    batch_id: batchId,
    phase,
    depends_on: normalizedDependsOn,
    assignment_reason: assignmentReason,
    executor,
    executor_requested: executorRequested,
    executor_fallback: executorFallback,
    ...(resolvedProfile ? { profile: resolvedProfile.id } : {}),
    role,
    mode: resolvedMode,
    project_root: resolvedRoot,
    project_name: resolvedName,
    original_cwd: baseCwd,
    effective_cwd: effectiveCwd,
    worktree: worktreeInfo,
    worktree_status: worktreeInfo ? "isolated" : "none",
    timeout_sec: timeoutSec,
    idle_timeout_sec: idleTimeoutSec,
    timeout_reason: null,
    max_consecutive_errors: maxConsecutiveErrors,
    max_turns: maxTurns,
    allowed_paths: allowedPaths,
    origin_conversation_id: originConversationId,
    origin_host: originHost,
    origin_ls: originLs,
    workspace_baseline: workspaceBaseline,
    wake_anchor: wakeAnchor,
    loop_health: "ok",
    loop_warning_reason: null,
    last_output_at: null,
    model,
    model_from_config: configModel !== null,
    reasoning_effort: effectiveReasoningEffort,
    status: "running",
    created_at: host.clock(),
    finished_at: null,
    exit_code: null,
    session_id: resumeSessionId,
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    command: cmd.slice(0, 4),
  };

  host.saveMeta(meta);
  if (originConversationId && !host.readOnly) {
    try {
      mergeConversationState(originConversationId, host.stateDir, {
        conversation_id: originConversationId,
        host_id: originHost,
      });
    } catch {
      // Best-effort host tagging on conversation state; never block dispatch.
    }
  }
  let supersedeReport: SupersedeReport | null = null;
  if (supersedes.length > 0) {
    try {
      supersedeReport = supersedeFailedTasks(host, jobId, supersedes, {
        originConversationId,
        projectRoot: resolvedRoot,
      });
    } catch {
      // Superseding is best-effort cleanup; a new task must still dispatch.
      supersedeReport = null;
    }
  }
  // A newer batch in this conversation supersedes any older deferred
  // completion; prune it before the title refresh below so 🔔 cannot linger.
  try {
    pruneStalePendingCompletions(host.stateDir, originConversationId);
  } catch {
    // Inbox hygiene must never block dispatch.
  }
  createDoneEvent(host, jobId);
  saveActiveContext(host, resolvedRoot, resolvedName, batchId);

  void spawnWorker(
    host,
    jobId,
    executor,
    cmd,
    stdinText,
    effectiveCwd,
    stdoutPath,
    stderrPath,
    lastMsgPath,
    timeoutSec,
    idleTimeoutSec === 0 ? null : idleTimeoutSec,
    maxConsecutiveErrors,
    maxTurns,
    acpAdapter,
  );

  const supportsNativeWake = getHostCapabilities(taskAdapter).supportsNativeWake;
  const resp: Dict = {
    job_id: jobId,
    status: "running",
    origin_conversation_id: originConversationId,
    origin_host: originHost,
    project_root: resolvedRoot,
    executor,
    executor_requested: executorRequested,
    executor_fallback: executorFallback,
    ...(resolvedProfile ? { profile: resolvedProfile.id } : {}),
    role,
    mode: resolvedMode,
    effective_cwd: effectiveCwd,
    log_dir: jobDir,
    end_your_turn: supportsNativeWake,
    ...(supportsNativeWake ? {} : { auto_wake_supported: false }),
    next_step: supportsNativeWake
      ? "End this turn now. Brawn wakes this conversation automatically when " +
        "the job reaches a terminal state; do not schedule, poll, or wait for progress."
      : taskAdapter.name === "codex"
        ? "Automatic host wake is unavailable on Codex. Call wait_for_tasks to block cleanly until completion, or check progress with inspect_task / list_tasks."
        : "Automatic host wake is unavailable on this host. Check progress with inspect_task or list_tasks instead of waiting for an automatic wake.",
  };
  if (batchId) {
    resp.batch_id = batchId;
  }
  if (supersedeReport !== null) {
    resp.superseded = supersedeReport;
  }
  if (taskTitle) {
    resp.task_title = taskTitle;
  }
  if (worktreeInfo) {
    resp.worktree_root = worktreeInfo.worktree_root;
    resp.worktree_branch = worktreeInfo.branch;
    const skippedUntracked = Array.isArray(worktreeInfo.skipped_untracked_files)
      ? worktreeInfo.skipped_untracked_files.map((item) => String(item)).filter(Boolean)
      : [];
    const warningParts: string[] = [];
    if (skippedUntracked.length > 0) {
      const sample = skippedUntracked.slice(0, 5).join(", ");
      const extra =
        skippedUntracked.length > 5 ? ` (+${skippedUntracked.length - 5} more)` : "";
      warningParts.push(
        `Skipped ${skippedUntracked.length} untracked file(s) from worktree snapshot (${sample}${extra}).`,
      );
    }
    if (worktreeInfo.source_had_uncommitted_changes && !worktreeInfo.dirty_snapshot_applied) {
      warningParts.push(
        skippedUntracked.length > 0
          ? "Worktree started from HEAD."
          : "Source repo has uncommitted changes; dirty workspace snapshot fell back to HEAD.",
      );
    }
    if (warningParts.length > 0) {
      resp.warning = warningParts.join(" ");
    }
  }
  resp.worktree_status = meta.worktree_status;
  return resp;
}

async function rollbackAbortedWorktree(worktreeInfo: Dict | null): Promise<void> {
  if (!worktreeInfo) return;
  const repoRoot = typeof worktreeInfo.repo_root === "string" ? worktreeInfo.repo_root : "";
  const wtRoot = typeof worktreeInfo.worktree_root === "string" ? worktreeInfo.worktree_root : "";
  const branch = typeof worktreeInfo.branch === "string" ? worktreeInfo.branch : null;
  if (!repoRoot || !wtRoot) return;
  try {
    await git_ops.removeWorktree(repoRoot, wtRoot, branch);
  } catch {
    // Best-effort cleanup of an abandoned worktree after caller abort.
  }
}

/** Non-blocking dispatch using async worktree creation and workspace tree capture. */
export async function dispatchTask(
  host: JobManagerHost,
  opts: DispatchTaskOptions,
): Promise<Dict> {
  if (opts.signal?.aborted) {
    throw new DispatchAbortedError();
  }
  const prep = await prepareDispatch(host, opts);
  if (opts.signal?.aborted) {
    throw new DispatchAbortedError();
  }
  const { jobId, baseCwd } = prep;
  let worktreeInfo: Dict | null = null;
  let effectiveCwd = baseCwd;
  if (prep.useWorktree && !prep.resumeSessionId) {
    const branchName = `brawn/${jobId}`;
    const wtRoot = path.join(host.worktreesDir, jobId);
    worktreeInfo = (await git_ops.createWorktree(
      baseCwd,
      wtRoot,
      branchName,
      host.env,
    )) as Dict;
    effectiveCwd = String(worktreeInfo.effective_cwd);
    if (opts.signal?.aborted) {
      await rollbackAbortedWorktree(worktreeInfo);
      throw new DispatchAbortedError();
    }
  }
  const repoRoot = worktreeInfo
    ? String(worktreeInfo.worktree_root)
    : await git_ops.getRepoRoot(effectiveCwd);
  const isGit = repoRoot !== null;
  const gitCommonDir =
    prep.resolvedMode === "workspace_write"
      ? !isGit
        ? null
        : prep.executor === "dsh"
          ? await resolveGitCommonDirAsync(effectiveCwd, host.env, repoRoot)
          : undefined
      : undefined;
  if (opts.signal?.aborted) {
    await rollbackAbortedWorktree(worktreeInfo);
    throw new DispatchAbortedError();
  }

  // Capture the pre-task workspace exactly once. A resume inherits the chain
  // root's baseline so the whole retry chain diffs against "before the first
  // attempt", not against each attempt. Worktrees are isolated from HEAD and
  // do not need (or want) a main-workspace snapshot.
  let workspaceBaseline: WorkspaceBaseline | null =
    opts.workspaceBaseline ?? opts.workspace_baseline ?? null;
  if (!workspaceBaseline && !worktreeInfo) {
    const tree = await git_ops.captureWorkspaceTree(effectiveCwd);
    if (tree) {
      workspaceBaseline = { tree, captured_at: host.clock() };
    }
  }
  if (opts.signal?.aborted) {
    await rollbackAbortedWorktree(worktreeInfo);
    throw new DispatchAbortedError();
  }

  const built = buildDispatchCommandAndFiles(
    host,
    prep,
    worktreeInfo,
    effectiveCwd,
    isGit,
    gitCommonDir,
  );

  return commitAndSpawnDispatch(host, prep, built, worktreeInfo, effectiveCwd, workspaceBaseline);
}

/** Normalize both supported `resumeTask` call shapes. */
export function resumeTaskWithArgs(
  host: JobManagerHost,
  arg: ResumeTaskOptions | string,
  promptArg?: string,
  optionsArg?: Partial<Omit<ResumeTaskOptions, "jobId" | "prompt">>,
): Promise<Dict> {
  const opts: ResumeTaskOptions =
    typeof arg === "string"
      ? { ...(optionsArg ?? {}), jobId: arg, prompt: promptArg ?? "" }
      : arg;
  return resumeTask(host, opts);
}

function prepareResume(
  host: JobManagerHost,
  opts: ResumeTaskOptions,
): { jobId: string; dispatchOpts: DispatchTaskOptions } {
  const jobId = opts.jobId ?? opts.job_id ?? "";
  const prev = host.loadMeta(jobId);
  const prevExecutor =
    typeof prev.executor === "string" ? prev.executor.trim().toLowerCase() : "";
  const disabledExecutors = new Set<string>(host.getSettings().disabled_executors ?? []);
  if (prevExecutor && disabledExecutors.has(prevExecutor)) {
    throw new Error(
      `Cannot resume job ${jobId} because executor '${prevExecutor}' is disabled in Brawn Settings. Enable it in Settings to resume this task.`,
    );
  }
  // Inspecting/resuming a deferred job acknowledges its inbox entry; the
  // pending module notifies the sidebar-title lifecycle synchronously.
  try {
    autoConfirmPendingForJob(host.stateDir, jobId);
  } catch {
    // Best-effort inbox hygiene.
  }
  if (prev.status === "running") {
    throw new Error(`Job ${jobId} is still running; wait for completion or cancel before resuming.`);
  }
  const sessionId = prev.session_id;
  if (!sessionId) {
    throw new Error(`Job ${jobId} has no recorded session_id; cannot resume.`);
  }

  const effCwd = String(prev.effective_cwd);
  if (!fs.existsSync(effCwd)) {
    throw new Error(`Job working directory no longer exists: ${effCwd}`);
  }

  const pickOpt = <T,>(camel: T | undefined, snake: T | undefined, fallback: T): T =>
    camel != null ? camel : snake != null ? snake : fallback;
  const batchId = pickOpt(opts.batchId, opts.batch_id, prev.batch_id ?? null);
  const taskTitle = pickOpt(opts.taskTitle, opts.task_title, prev.task_title ?? null);
  const phase = opts.phase != null ? opts.phase : prev.phase ?? null;
  const maxConsecutiveErrors = pickOpt(opts.maxConsecutiveErrors, opts.max_consecutive_errors, prev.max_consecutive_errors ?? null);
  const maxTurns = pickOpt(opts.maxTurns, opts.max_turns, prev.max_turns ?? null);
  const allowedPaths = pickOpt(opts.allowedPaths, opts.allowed_paths, prev.allowed_paths ?? null);
  const dependsOn = Array.isArray(prev.depends_on)
    ? [...new Set(prev.depends_on.map((item) => String(item).trim()).filter(Boolean))]
    : [];

  // A retry chain measures the whole chain against the first attempt's
  // pre-task snapshot, so earlier attempts' edits are not re-reported as new.
  const inheritedBaseline = chainRootBaseline(host, prev);
  // The parent's origin is authoritative: a body-supplied conversation may
  // fill in a missing origin but must never redirect the completion wake.
  const parentOrigin =
    typeof prev.origin_conversation_id === "string"
      ? prev.origin_conversation_id.trim()
      : "";
  const requestedOrigin =
    opts.originConversationId ?? opts.origin_conversation_id ?? null;
  const resumeOrigin = parentOrigin || requestedOrigin || null;
  const parentOriginHost =
    typeof prev.origin_host === "string" && prev.origin_host.trim()
      ? prev.origin_host.trim().toLowerCase()
      : null;
  const requestedOriginHost =
    typeof (opts.originHost ?? opts.origin_host) === "string" &&
    String(opts.originHost ?? opts.origin_host).trim()
      ? String(opts.originHost ?? opts.origin_host).trim().toLowerCase()
      : null;
  const resumeOriginHost = parentOriginHost ?? requestedOriginHost;
  const resumeAdapter =
    (resumeOriginHost && host.hostRegistry?.get(resumeOriginHost)) ||
    host.hostAdapter;

  const isAcpResume =
    prevExecutor === "acp" && typeof prev.profile === "string" && prev.profile.trim().length > 0;
  const dispatchOpts: DispatchTaskOptions = {
    ...(isAcpResume ? { profile: String(prev.profile) } : { executor: prev.executor }),
    prompt: opts.prompt,
    cwd: effCwd,
    role: prev.role,
    mode: prev.mode,
    useWorktree: false,
    timeoutSec: opts.timeoutSec ?? opts.timeout_sec,
    model: prev.model_from_config ? null : prev.model ?? null,
    reasoningEffort: typeof prev.reasoning_effort === "string" ? prev.reasoning_effort : null,
    parentJobId: jobId,
    resumeSessionId: sessionId,
    batchId,
    taskTitle,
    phase,
    idleTimeoutSec: opts.idleTimeoutSec ?? opts.idle_timeout_sec,
    projectRoot: prev.project_root ?? null,
    projectName: prev.project_name ?? null,
    maxConsecutiveErrors,
    maxTurns,
    allowedPaths,
    dependsOn,
    originConversationId: resumeOrigin,
    ...(resumeOriginHost ? { originHost: resumeOriginHost } : {}),
    // A resume inherits the parent job's LS origin unless the caller supplied
    // an explicit conversation id for this follow-up.
    originLs:
      captureHostOrigin(host, resumeOrigin, prev.project_root ?? effCwd, resumeAdapter) ??
      (prev.origin_ls as OriginLs | null) ??
      null,
    workspaceBaseline: inheritedBaseline,
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
  return { jobId, dispatchOpts };
}

function finalizeResumeParent(host: JobManagerHost, jobId: string, result: Dict): Dict {
  // A follow-up child makes the parent's failure history: resolve it so its
  // red sidebar/badge state clears immediately instead of waiting for a later
  // batch-progress rule.
  try {
    const latest = host.loadMeta(jobId);
    if (
      isTerminalFailureStatus(latest.status) &&
      normalizeTaskResolution(latest.resolution) === null
    ) {
      const resolution = markTaskResolved(latest, {
        kind: "resumed",
        nowSec: host.clock(),
        byTaskId: String(result.job_id ?? ""),
      });
      host.saveMeta(latest);
      result.parent_resolution = { task_id: jobId, resolution };
    }
  } catch {
    // Resolution is bookkeeping; the resumed child must still run.
  }
  return result;
}

export async function resumeTask(
  host: JobManagerHost,
  opts: ResumeTaskOptions,
): Promise<Dict> {
  const { jobId, dispatchOpts } = prepareResume(host, opts);
  const result = await dispatchTask(host, dispatchOpts);
  return finalizeResumeParent(host, jobId, result);
}

/** Walk `parent_job_id` to the chain root and return its workspace baseline. */
export function chainRootBaseline(host: JobManagerHost, meta: Dict): WorkspaceBaseline | null {
  const seen = new Set<string>();
  let current: Dict | null = meta;
  while (current) {
    const jobId = typeof current.job_id === "string" ? current.job_id : "";
    if (jobId) {
      if (seen.has(jobId)) break;
      seen.add(jobId);
    }
    const baseline = isDict(current.workspace_baseline)
      ? current.workspace_baseline
      : null;
    if (typeof baseline?.tree === "string" && baseline.tree) {
      return {
        tree: baseline.tree,
        captured_at: Number(baseline.captured_at) || host.clock(),
      };
    }
    const parentId =
      typeof current.parent_job_id === "string" ? current.parent_job_id : "";
    if (!parentId) break;
    try {
      current = host.loadMeta(parentId);
    } catch {
      current = null;
    }
  }
  return null;
}
