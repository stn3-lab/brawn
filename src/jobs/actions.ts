// High-level job operations exposed through the MCP/app surfaces:
// wait/poll, app actions, task details, worktree merge, job management, and
// the lightweight monitor listing.

import * as fs from "node:fs";

import * as git_ops from "./git_ops";
import * as stream_parser from "../telemetry/stream_parser";
import * as telemetry from "../telemetry/telemetry";
import { dismissAttention } from "../wake/attention";
import { invalidateDoctorCache } from "../cockpit/doctor";
import { probeEnvironmentCapabilities } from "./capabilities";
import {
  ALL_PROJECTS_ROOT,
  TERMINAL_RESOLVABLE_STATUSES,
  type AppJobActionOptions,
  type Dict,
  type JobManagerHost,
  type TaskDetailsOptions,
} from "./types";
import {
  isTaskResolved,
  isTerminalFailureStatus,
  markTaskResolved,
  normalizeResolutionReason,
  normalizeTaskResolution,
} from "./resolution";
import { ACTIVE_TASK_STATUSES } from "./status";
import { roundHalfEven, terminateProcessGroup as terminatePidGroup } from "../shared/utils";
import { delayMs, getDelegationGranularity, isDict } from "./helpers";
import {
  STDERR_TOTAL_BYTE_CAP,
  STDOUT_TOTAL_BYTE_CAP,
  filterBenignStderr,
  readBoundedTail,
  readSummaryText,
  readTail,
  truncateText,
} from "./text";
import {
  FINISHED_DIFF_TTL_MS,
  RUNNING_DIFF_TTL_MS,
  cachedDiffSummaryForMeta,
  diffSummaryForMeta,
  resolvedTelemetry,
  withPersistedDiffEvidence,
  withPersistedReview,
} from "./store";
import { terminateProcessGroup } from "./runner";
import { extractClaudeResult } from "./executors/claude";
import { extractDshResult } from "./dsh";

// ---------------------------------------------------------------------------
// App actions
// ---------------------------------------------------------------------------

function buildCockpitOrDashboardState(
  host: JobManagerHost,
  options: AppJobActionOptions,
  conversationId: string | null,
): Dict {
  const projectRootOpt = options.projectRoot ?? options.project_root ?? null;
  const batchIdOpt = options.batchId ?? options.batch_id ?? null;
  const selectedJobIdOpt =
    options.selectedJobId ?? options.selected_job_id ?? options.jobId ?? options.job_id ?? null;
  try {
    return host.buildCockpitState({
      projectRoot: projectRootOpt,
      batchId: batchIdOpt,
      window: options.window ?? null,
      conversationId,
      scope: options.scope ?? null,
      limit: options.limit ?? 40,
      selectedJobId: selectedJobIdOpt,
    });
  } catch {
    return host.getDashboardState({
      limit: options.limit ?? 40,
      selectedJobId: selectedJobIdOpt,
      batchId: batchIdOpt,
      projectRoot: projectRootOpt,
      scope: options.scope ?? null,
      conversationId: options.conversationId ?? options.conversation_id ?? null,
    });
  }
}

export async function appJobAction(
  host: JobManagerHost,
  options: AppJobActionOptions,
): Promise<Dict> {
  const surface = options.surface === "inline" ? "inline" : "side_panel";
  const action = options.action;
  const jobIdOpt = options.jobId ?? options.job_id ?? null;
  const projectRootOpt = options.projectRoot ?? options.project_root ?? null;
  const batchIdOpt = options.batchId ?? options.batch_id ?? null;
  const selectedJobIdOpt = options.selectedJobId ?? options.selected_job_id ?? null;

  if (action === "get_cockpit_state") {
    const state = host.buildCockpitState({
      projectRoot: projectRootOpt,
      batchId: batchIdOpt,
      window: options.window ?? null,
      conversationId: options.conversationId ?? options.conversation_id ?? null,
      scope: options.scope ?? null,
      limit: options.limit ?? 40,
      selectedJobId: selectedJobIdOpt || jobIdOpt,
    });
    const summary = {
      action,
      surface,
      priority_state: state.priority_state,
      jobs: state.dashboard?.summary?.total ?? 0,
      running: state.dashboard?.summary?.running ?? 0,
    };
    return { _content: summary, _structured: state };
  }

  if (action === "cleanup_storage") {
    const confirmed =
      options.confirmCleanup === true || options.confirm_cleanup === true;
    if (!confirmed) {
      return {
        ok: false,
        action,
        error:
          "cleanup_storage requires confirm_cleanup: true; unmerged worktrees are always preserved.",
        _isError: true,
      };
    }
    try {
      const report = (await host.runRetentionSweep?.({ immediate: true })) ?? {
        removedJobs: 0,
        removedWorktrees: 0,
        reclaimedBytes: 0,
        removedJobIds: [],
        removedWorktreeIds: [],
        skippedWorktrees: [],
        errors: [],
      };
      const state = buildCockpitOrDashboardState(
        host,
        options,
        options.conversationId ?? options.conversation_id ?? null,
      );
      state.surface = surface;
      // The cached doctor is stale after deleting disk state. Keep the current
      // snapshot object for the immediate response, overwrite its storage with
      // the just-measured totals, then invalidate so the next poll rebuilds.
      const usage = await host.storageSummary?.();
      const freshStorage = usage
        ? {
            total_bytes: usage.totalBytes,
            jobs_count: host.metaSources().length,
            orphan_worktrees_count: usage.orphanWorktreeCount,
          }
        : null;
      if (state.doctor && freshStorage) {
        state.doctor.storage = freshStorage;
        state.doctor.checked_at = new Date(host.now() * 1000).toISOString();
      }
      invalidateDoctorCache();
      const partial =
        report.errors.length > 0 || report.skippedWorktrees.length > 0;
      const summary = {
        action,
        surface,
        ok: report.errors.length === 0,
        status: report.errors.length > 0 ? "partial" : "complete",
        partial,
        removed_jobs: report.removedJobs,
        removed_worktrees: report.removedWorktrees,
        reclaimed_bytes: report.reclaimedBytes,
        removed_job_ids: report.removedJobIds,
        removed_worktree_ids: report.removedWorktreeIds,
        skipped_worktrees: report.skippedWorktrees,
        errors: report.errors,
        storage: freshStorage ?? state.doctor?.storage ?? null,
      };
      return { ...summary, _content: summary, _structured: state };
    } catch (error) {
      return {
        ok: false,
        action,
        error: error instanceof Error ? error.message : String(error),
        _isError: true,
      };
    }
  }

  if (action === "set_granularity") {
    const granularity = host.setDelegationGranularity(String(options.granularity ?? ""));
    const state = host.getDashboardState({
      limit: options.limit ?? 40,
      selectedJobId: selectedJobIdOpt || jobIdOpt,
      batchId: batchIdOpt,
      projectRoot: projectRootOpt,
      scope: options.scope ?? null,
      conversationId: options.conversationId ?? options.conversation_id ?? null,
    });
    state.surface = surface;
    const summary = {
      action,
      surface,
      granularity,
      active_project: state.active_project,
      focus_batch_id: state.focus_batch_id,
      jobs: state.summary.total,
      running: state.summary.running,
    };
    return { _content: summary, _structured: state };
  }

  if (action === "update_settings") {
    try {
      if (!isDict(options.settings)) {
        throw new Error("settings must be an object.");
      }
      const settings = host.updateSettings(options.settings);
      const state = buildCockpitOrDashboardState(
        host,
        options,
        options.conversationId ?? options.conversation_id ?? null,
      );
      state.surface = surface;
      return {
        ok: true,
        action,
        settings,
        _content: {
          action,
          surface,
          ok: true,
          settings,
          default_executor: settings.default_executor,
          delegation_granularity: getDelegationGranularity(host.stateDir, {
            pluginRoot: host.pluginRoot,
            env: host.env,
          }),
        },
        _structured: state,
      };
    } catch (error) {
      return {
        ok: false,
        action,
        error: error instanceof Error ? error.message : String(error),
        _isError: true,
      };
    }
  }

  if (action === "probe_executors") {
    const capabilities = await probeEnvironmentCapabilities({
      env: host.env,
      stateDir: host.stateDir,
      pluginRoot: host.pluginRoot,
      defaultExecutor: host.getDefaultExecutor(),
      forceRefresh: true,
    });
    const executors = capabilities.executors ?? [];
    return {
      ok: true,
      action,
      executors,
      capabilities,
      _content: {
        action,
        surface,
        ok: true,
        executors,
        capabilities,
      },
      _structured: { ...capabilities, executors },
    };
  }

  if (action === "dismiss_attention") {
    try {
      // Dismissal is exact: the caller's conversation (or the job's own
      // recorded origin) only; no global/window guess.
      const conversationId =
        options.conversationId ?? options.conversation_id ?? null;
      const dismissed = dismissAttention(host.stateDir, {
        jobId: jobIdOpt,
        nodeId: options.nodeId ?? options.node_id ?? null,
        conversationId,
        dismissedAt: host.clock(),
      });
      const state = buildCockpitOrDashboardState(host, options, conversationId);
      state.surface = surface;
      return {
        ok: true,
        action,
        dismissed,
        attention_open_count: state.attention_open_count,
        _content: {
          action,
          surface,
          ok: true,
          dismissed,
          attention_open_count: state.attention_open_count,
        },
        _structured: state,
      };
    } catch (error) {
      return {
        ok: false,
        action,
        error: error instanceof Error ? error.message : String(error),
        _isError: true,
      };
    }
  }

  if (action === "refresh") {
    const state = host.getDashboardState({
      limit: options.limit ?? 40,
      selectedJobId: selectedJobIdOpt || jobIdOpt,
      batchId: batchIdOpt,
      projectRoot: projectRootOpt,
      scope: options.scope ?? null,
      conversationId: options.conversationId ?? options.conversation_id ?? null,
    });
    const activeProject = state.active_project ?? {};
    const activeRoot = activeProject.project_root;
    if (!host.readOnly && projectRootOpt && activeRoot && activeRoot !== ALL_PROJECTS_ROOT) {
      host.saveActiveContext(activeRoot, activeProject.project_name, state.focus_batch_id);
    }
    state.surface = surface;
    const summary = {
      action,
      surface,
      active_project: activeProject,
      focus_batch_id: state.focus_batch_id,
      focus_job_id: state.focus_job_id,
      jobs: state.summary.total,
      running: state.summary.running,
    };
    return { _content: summary, _structured: state };
  }

  if (!jobIdOpt) {
    throw new Error(`job_id is required for action '${action}'.`);
  }

  let result: Dict;
  let summary: Dict;
  if (action === "cancel") {
    result = await manageJob(host, "cancel", jobIdOpt);
    summary = { action, job_id: jobIdOpt, status: result.status };
  } else if (action === "cleanup_worktree") {
    result = await manageJob(host, "cleanup_worktree", jobIdOpt);
    summary = { action, job_id: jobIdOpt, cleaned: Boolean(result.cleaned) };
  } else if (action === "merge_worktree") {
    const cleanup = options.cleanup ?? false;
    result = await mergeWorktree(host, jobIdOpt, cleanup);
    summary = {
      action,
      job_id: jobIdOpt,
      applied: Boolean(result.applied),
      cleanup,
    };
  } else if (action === "get_details") {
    result = await getTaskDetails(host, jobIdOpt, {
      includeDiff: options.includeDiff ?? options.include_diff ?? true,
      diffMaxLines: options.diffMaxLines ?? options.diff_max_lines ?? 250,
      logTailLines: options.logTailLines ?? options.log_tail_lines ?? 80,
    });
    summary = { action, job_id: jobIdOpt, status: result.status };
  } else {
    throw new Error(
      `Invalid action '${action}'. Expected refresh, cancel, cleanup_worktree, merge_worktree, ` +
        "get_details, set_granularity, update_settings, probe_executors, dismiss_attention, " +
        "cleanup_storage, or get_cockpit_state.",
    );
  }

  if (isDict(result)) {
    result.surface = surface;
  }
  summary.surface = surface;
  return { _content: summary, _structured: result };
}

// ---------------------------------------------------------------------------
// Details / merge / manage
// ---------------------------------------------------------------------------

interface ParsedTaskDetailsOptions {
  includeDiff: boolean;
  diffMaxLines: number;
  withLogs: boolean;
  logTailLines: number;
}

function parseTaskDetailsOptions(options: TaskDetailsOptions = {}): ParsedTaskDetailsOptions {
  const includeDiff = options.includeDiff ?? options.include_diff ?? false;
  const requestedDiff = Number(options.diffMaxLines ?? options.diff_max_lines ?? 250);
  const diffMaxLines = Math.max(1, Math.min(2000, Math.trunc(requestedDiff) || 250));
  const includeLogs = options.includeLogs ?? options.include_logs ?? false;
  const explicitTail = options.logTailLines ?? options.log_tail_lines;
  // Logs are opt-in: either `include_logs: true` or an explicit
  // `log_tail_lines > 0`. Bare `get_task_details(job_id)` stays ~2-4KB.
  const withLogs = includeLogs || (explicitTail !== undefined && Number(explicitTail) > 0);
  const requestedTail = Number(explicitTail ?? (includeLogs ? 60 : 0));
  const logTailLines = Math.max(1, Math.min(500, Math.trunc(requestedTail) || 60));
  return { includeDiff, diffMaxLines, withLogs, logTailLines };
}

function needsDiffScope(meta: Dict): boolean {
  return (
    meta.mode === "workspace_write" ||
    (isDict(meta.worktree) && Object.keys(meta.worktree).length > 0)
  );
}

export interface VerificationReceipt {
  commands_passed: number;
  commands_failed: number;
  source_files_changed: number;
  test_files_changed: number;
  exported_api_changed: boolean;
  test_assertions_removed: boolean;
  outside_allowed_paths: number;
  risk_level: "low" | "medium" | "high";
  risk_reasons: string[];
}

export interface VerificationReceiptInput {
  commands: stream_parser.ExecutedCommandRecord[];
  changedFiles: string[];
  diffScope: telemetry.DiffScope;
  diffText?: string | null;
}

const EXPORT_LINE_RE = /^\s*export\s+/;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*|#)/;
const TEST_ASSERT_LINE_RE =
  /\b(?:assert(?:\.[a-zA-Z_$][\w$]*)?|expect|should)\s*\(|^\s*assert\b|^\s*(?:it|test|describe)\s*(?:\.(?:only|skip|todo|each))?\s*\(|^\s*(?:def\s+test_|func\s+Test[A-Z])/;
const CORE_SENSITIVE_PATH_RE =
  /(?:^|\/)(?:auth|security|guard|permissions?|policies?|crypto|secrets?|token|oauth|rbac|acl|sandbox|hooks|locks?|mutex|semaphore|queue|scheduler|concurren\w*|worker|pool|transaction|atomic)(?:[./_-]|$)|(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.toml|go\.mod|pyproject\.toml|tsconfig(?:\.[^/]+)?\.json|Dockerfile|docker-compose\.ya?ml|Makefile|hooks\.json|manifest\.json|\.env(?:\.[^/]+)?)$|(?:^|\/)(?:\.github\/workflows\/|config\/)|(?:^|\/)[^/]*config[^/]*\.(?:json|ya?ml|toml|ts|js|mjs|cjs)$/i;

function scanDiffHeuristics(diffText: string): {
  exportedApiChanged: boolean;
  testAssertionsRemoved: boolean;
} {
  if (!diffText) {
    return { exportedApiChanged: false, testAssertionsRemoved: false };
  }
  let exportedApiChanged = false;
  let testAssertionsRemoved = false;
  let currentFile = "";
  let currentIsTest = false;
  let hasFileHeader = false;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("diff --git ")) {
      hasFileHeader = true;
      const match = /^diff --git (?:"?a\/.+?"?) (?:"?b\/(.+?)"?)$/.exec(rawLine);
      currentFile = match?.[1] ?? "";
      currentIsTest = currentFile ? git_ops.isTestFilePath(currentFile) : false;
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      if (rawLine !== "+++ /dev/null") {
        hasFileHeader = true;
        currentFile = rawLine.slice(4).trim().replace(/^"+|"+$/g, "").replace(/^b\//, "");
        currentIsTest = currentFile ? git_ops.isTestFilePath(currentFile) : false;
      }
      continue;
    }
    if (rawLine.startsWith("--- ") || rawLine.startsWith("@@ ")) {
      continue;
    }
    const isAdded = rawLine.startsWith("+");
    const isRemoved = rawLine.startsWith("-");
    if (!isAdded && !isRemoved) continue;
    const content = rawLine.slice(1);
    if (!content.trim() || COMMENT_LINE_RE.test(content)) continue;

    if (!exportedApiChanged && (!hasFileHeader || !currentIsTest) && EXPORT_LINE_RE.test(content)) {
      exportedApiChanged = true;
    }
    if (isRemoved && !testAssertionsRemoved && (!hasFileHeader || currentIsTest) && TEST_ASSERT_LINE_RE.test(content)) {
      testAssertionsRemoved = true;
    }
    if (exportedApiChanged && testAssertionsRemoved) {
      break;
    }
  }
  return { exportedApiChanged, testAssertionsRemoved };
}

/** Build a compact, deterministic verification receipt with risk classification. */
export function buildVerificationReceipt(input: VerificationReceiptInput): VerificationReceipt {
  let commandsPassed = 0;
  let commandsFailed = 0;
  for (const cmd of input.commands) {
    if (cmd.ok && (cmd.exit_code === 0 || cmd.exit_code === null)) {
      commandsPassed += 1;
    } else {
      commandsFailed += 1;
    }
  }

  const uniqueFiles: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of input.changedFiles) {
    const cleaned = String(rawPath ?? "").trim().replace(/\\/g, "/");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    uniqueFiles.push(cleaned);
  }

  let sourceFilesChanged = 0;
  let testFilesChanged = 0;
  let sensitiveFileTouched = false;
  for (const filePath of uniqueFiles) {
    if (git_ops.isTestFilePath(filePath)) {
      testFilesChanged += 1;
    } else {
      sourceFilesChanged += 1;
      if (CORE_SENSITIVE_PATH_RE.test(filePath)) {
        sensitiveFileTouched = true;
      }
    }
  }

  const { exportedApiChanged, testAssertionsRemoved } = scanDiffHeuristics(input.diffText ?? "");
  const outsideAllowedPaths = input.diffScope.outside_allowed_paths.length;
  const totalFiles = Math.max(sourceFilesChanged + testFilesChanged, input.diffScope.files_changed);

  const highReasons: string[] = [];
  const mediumReasons: string[] = [];
  if (commandsFailed > 0) {
    highReasons.push("command_failed");
  }
  if (outsideAllowedPaths > 0) {
    highReasons.push("outside_allowed_paths");
  }
  if (testAssertionsRemoved) {
    highReasons.push("test_assertions_removed");
  }
  if (exportedApiChanged && totalFiles > 1) {
    highReasons.push("exported_api_changed_multi_file");
  }
  if (sensitiveFileTouched) {
    highReasons.push("core_sensitive_file");
  }

  if (exportedApiChanged && totalFiles <= 1) {
    mediumReasons.push("exported_api_changed");
  }
  if (sourceFilesChanged > 0 && commandsPassed === 0 && commandsFailed === 0) {
    mediumReasons.push("unverified_source_changes");
  }
  if (sourceFilesChanged >= 5 || input.diffScope.insertions + input.diffScope.deletions >= 300) {
    mediumReasons.push("large_diff");
  }

  const riskLevel: "low" | "medium" | "high" =
    highReasons.length > 0 ? "high" : mediumReasons.length > 0 ? "medium" : "low";

  return {
    commands_passed: commandsPassed,
    commands_failed: commandsFailed,
    source_files_changed: sourceFilesChanged,
    test_files_changed: testFilesChanged,
    exported_api_changed: exportedApiChanged,
    test_assertions_removed: testAssertionsRemoved,
    outside_allowed_paths: outsideAllowedPaths,
    risk_level: riskLevel,
    risk_reasons: [...highReasons, ...mediumReasons],
  };
}

function collectReceiptFiles(diffInfo: Dict | null, gitInfo: Dict | null, meta: Dict): string[] {
  const source = gitInfo ?? diffInfo;
  if (source && Array.isArray(source.changed_file_stats) && source.changed_file_stats.length > 0) {
    return source.changed_file_stats
      .map((entry: unknown) => (isDict(entry) ? String(entry.path ?? "") : ""))
      .filter(Boolean);
  }
  if (source && Array.isArray(source.changed_files) && source.changed_files.length > 0) {
    return source.changed_files.map((entry: unknown) => String(entry ?? "")).filter(Boolean);
  }
  if (Array.isArray(meta.changed_files) && meta.changed_files.length > 0) {
    return meta.changed_files.map((entry: unknown) => String(entry ?? "")).filter(Boolean);
  }
  return [];
}

function assembleTaskDetails(
  host: JobManagerHost,
  jobId: string,
  meta: Dict,
  parsed: ParsedTaskDetailsOptions,
  diffInfo: Dict | null,
  gitInfo: Dict | null,
): Dict {
  const { includeDiff, diffMaxLines, withLogs, logTailLines } = parsed;
  const lastMsgPath = String(meta.last_msg_path);
  const stdoutPath = String(meta.stdout_path);
  const stderrPath = String(meta.stderr_path);

  const msgCap = includeDiff ? (diffMaxLines <= 250 ? 2000 : 4000) : 6000;
  let fullMsg = fs.existsSync(lastMsgPath) ? readSummaryText(lastMsgPath, msgCap) : "";
  const [truncatedMsg, msgTruncated] = truncateText(fullMsg, msgCap);
  fullMsg = truncatedMsg;

  const tele = resolvedTelemetry(meta, stdoutPath);
  const [loopHealth, loopWarningBase] = telemetry.evaluateLoopHealth(tele, {
    status: meta.status ?? null,
    timeoutReason: meta.timeout_reason ?? null,
    persisted: meta.loop_health ?? null,
  });
  let loopWarningReason = loopWarningBase;
  if (meta.loop_health === "tripped") {
    loopWarningReason = meta.loop_warning_reason || loopWarningReason;
  }

  let diffScope = telemetry.buildDiffScope([], 0, "", meta.allowed_paths ?? null);
  if (diffInfo !== null && diffInfo.is_git_repo) {
    diffScope = telemetry.buildDiffScope(
      diffInfo.changed_files ?? [],
      diffInfo.changed_files_total ?? 0,
      diffInfo.diff_stat ?? "",
      meta.allowed_paths ?? null,
    );
  }
  const resolvedDiffScope = withPersistedDiffEvidence(diffScope, meta);
  const executedCommands = stream_parser.extractExecutedCommands(stdoutPath, 6);
  const rawFullDiff =
    includeDiff && gitInfo !== null && typeof gitInfo.diff === "string"
      ? git_ops.reorderDiffSourceFirst(gitInfo.diff)
      : "";
  if (includeDiff && gitInfo !== null && typeof gitInfo.diff === "string") {
    gitInfo.diff = rawFullDiff;
  }
  const verification = telemetry.buildVerification({
    diffScope: resolvedDiffScope,
    review: withPersistedReview(telemetry.computeReview(meta, host.loadAllMetas()), meta),
  });
  verification.receipt = buildVerificationReceipt({
    commands: executedCommands,
    changedFiles: collectReceiptFiles(diffInfo, gitInfo, meta),
    diffScope: resolvedDiffScope,
    diffText: rawFullDiff,
  });

  const details: Dict = {
    job_id: jobId,
    parent_job_id: meta.parent_job_id ?? null,
    executor: meta.executor,
    role: meta.role,
    mode: meta.mode,
    status: meta.status,
    session_id: meta.session_id ?? null,
    effective_cwd: meta.effective_cwd,
    worktree: meta.worktree ?? null,
    telemetry: tele,
    loop_health: loopHealth,
    loop_warning_reason: loopWarningReason,
    verification,
    last_message: fullMsg,
    last_message_truncated: msgTruncated,
  };
  if (executedCommands.length > 0) {
    details.commands = executedCommands;
  }
  const normalizedStatus = String(meta.status ?? "").toLowerCase();
  const succeeded =
    normalizedStatus === "completed" &&
    (meta.exit_code === 0 || meta.exit_code === null || meta.exit_code === undefined);
  const failed = /fail|timed_out|timeout|interrupt|cancel|error|tripped/.test(normalizedStatus);
  if (withLogs) {
    const stdoutTail = readBoundedTail(stdoutPath, logTailLines, STDOUT_TOTAL_BYTE_CAP);
    const stderrTail = readBoundedTail(stderrPath, Math.min(logTailLines, 40), STDERR_TOTAL_BYTE_CAP);
    details.stdout_tail = stdoutTail.text;
    details.stderr_tail = filterBenignStderr(stderrTail.text, succeeded);
    if (stdoutTail.truncated) details.stdout_tail_truncated = true;
    if (stderrTail.truncated) details.stderr_tail_truncated = true;
  } else {
    // Compact default: no raw NDJSON stdout; only a tiny stderr hint on failure.
    details.stdout_tail = "";
    const stderrHint = failed ? readBoundedTail(stderrPath, 5, 1024).text : "";
    details.stderr_tail = filterBenignStderr(stderrHint, succeeded);
  }
  if (includeDiff && gitInfo !== null) {
    // Keep default inline diffs comfortably under Antigravity's ~10 KB MCP tool
    // spill threshold so the brain reviews the PR diff + command results directly
    // without extra read_file(output.txt) turns.
    const inlineDefault = diffMaxLines <= 250;
    const { diff: _rawDiff, ...gitBase } = gitInfo;
    void _rawDiff;
    const baseLen = inlineDefault ? JSON.stringify({ ...details, git: gitBase }).length : 0;
    const diffCharCap = inlineDefault
      ? Math.min(6_500, Math.max(2_000, 8_800 - baseLen))
      : Math.min(Math.max(diffMaxLines * 48, 12_000), 32_000);
    if (typeof gitInfo.diff === "string") {
      const fullDiff = gitInfo.diff;
      const truncateDiff = (limit: number): string => {
        const slice = fullDiff.slice(0, limit);
        const lastNewline = slice.lastIndexOf("\n");
        const head = lastNewline > limit * 0.6 ? slice.slice(0, lastNewline) : slice;
        const omitted = fullDiff.length - head.length;
        return `${head}\n... [truncated ${omitted} chars to fit inline; pass a larger diff_max_lines or inspect targeted hunks if needed]`;
      };
      if (fullDiff.length > diffCharCap) {
        gitInfo.diff = truncateDiff(diffCharCap);
        gitInfo.diff_truncated = true;
      }
      if (inlineDefault) {
        const maxInlineEnvelope = 9_300;
        let cap = Math.min(fullDiff.length, diffCharCap);
        while (
          cap > 2_000 &&
          JSON.stringify({ ...details, git: gitInfo }).length > maxInlineEnvelope
        ) {
          const overflow = JSON.stringify({ ...details, git: gitInfo }).length - maxInlineEnvelope;
          cap = Math.max(2_000, cap - Math.max(256, overflow + 128));
          gitInfo.diff = truncateDiff(cap);
          gitInfo.diff_truncated = true;
        }
      }
    }
    details.git = gitInfo;
  }
  return details;
}

/**
 * Pure synchronous task details builder for dashboard `selected_details`
 * (uses frozen/cached diff evidence, never spawns git subprocesses).
 */
export function buildCachedTaskDetails(
  host: JobManagerHost,
  jobId: string,
  options: TaskDetailsOptions = {},
): Dict {
  const parsed = parseTaskDetailsOptions({ ...options, includeDiff: false });
  const meta = host.loadMeta(jobId);
  const status = String(meta.status ?? "");
  const diffInfo = needsDiffScope(meta)
    ? cachedDiffSummaryForMeta(
        meta,
        status,
        status === "running" ? RUNNING_DIFF_TTL_MS : FINISHED_DIFF_TTL_MS,
      )
    : null;
  return assembleTaskDetails(host, jobId, meta, parsed, diffInfo, null);
}

export async function getTaskDetails(
  host: JobManagerHost,
  jobId: string,
  options: TaskDetailsOptions = {},
): Promise<Dict> {
  const parsed = parseTaskDetailsOptions(options);
  const meta = host.loadMeta(jobId);
  const status = String(meta.status ?? "");
  const [diffInfo, gitInfo] = await Promise.all([
    needsDiffScope(meta) ? diffSummaryForMeta(meta, status) : Promise.resolve(null),
    parsed.includeDiff
      ? diffSummaryForMeta(meta, status, true, parsed.diffMaxLines)
      : Promise.resolve(null),
  ]);
  return assembleTaskDetails(host, jobId, meta, parsed, diffInfo, gitInfo);
}

interface WorktreeTarget {
  wtRoot: string;
  repoRoot: string;
  branch: string | null;
  baseCommit: string | null;
}

function resolveWorktreeForMerge(host: JobManagerHost, jobId: string): WorktreeTarget {
  const meta = host.loadMeta(jobId);
  if (meta.status === "running") {
    throw new Error(`Job ${jobId} is still running.`);
  }
  const wt = meta.worktree;
  if (!isDict(wt) || Object.keys(wt).length === 0) {
    throw new Error(
      `Job ${jobId} did not use an isolated worktree; edits are already in ${meta.effective_cwd}.`,
    );
  }
  return {
    wtRoot: String(wt.worktree_root),
    repoRoot: String(wt.repo_root),
    branch: typeof wt.branch === "string" && wt.branch ? wt.branch : null,
    baseCommit: typeof wt.base_commit === "string" && wt.base_commit ? wt.base_commit : null,
  };
}

function recordMergedWorktreeStatus(
  host: JobManagerHost,
  jobId: string,
  result: Dict,
  cleanup: boolean,
): Dict {
  if (result.applied) {
    const latest = host.loadMeta(jobId);
    latest.worktree_status =
      cleanup && result.cleanup && result.cleanup.cleaned ? "cleaned" : "merged";
    host.saveMeta(latest);
  }
  return result;
}

function resolveWorktreeForCleanup(
  meta: Dict,
  jobId: string,
): { target: WorktreeTarget } | { earlyResult: Dict } {
  const wt = meta.worktree;
  if (!isDict(wt) || Object.keys(wt).length === 0) {
    return { earlyResult: { job_id: jobId, cleaned: false, message: "Job has no worktree." } };
  }
  if (meta.status === "running") {
    throw new Error("Cannot cleanup worktree while job is running; cancel it first.");
  }
  return {
    target: {
      wtRoot: String(wt.worktree_root),
      repoRoot: String(wt.repo_root),
      branch: typeof wt.branch === "string" && wt.branch ? wt.branch : null,
      baseCommit: typeof wt.base_commit === "string" && wt.base_commit ? wt.base_commit : null,
    },
  };
}

function recordCleanedWorktreeStatus(host: JobManagerHost, jobId: string, result: Dict): Dict {
  if (result.cleaned) {
    const latest = host.loadMeta(jobId);
    latest.worktree_status = "cleaned";
    host.saveMeta(latest);
  }
  return result;
}

export async function mergeWorktree(
  host: JobManagerHost,
  jobId: string,
  cleanup = false,
): Promise<Dict> {
  const { wtRoot, repoRoot, branch, baseCommit } = resolveWorktreeForMerge(host, jobId);
  const result = (await git_ops.applyWorktreeToRepo(wtRoot, repoRoot, baseCommit)) as Dict;
  if (result.applied && cleanup) {
    result.cleanup = (await git_ops.removeWorktree(repoRoot, wtRoot, branch)) as Dict;
  }
  return recordMergedWorktreeStatus(host, jobId, result, cleanup);
}

export async function manageJob(
  host: JobManagerHost,
  action: string,
  jobId?: string | null,
  limit = 20,
  options: { reason?: string | null } = {},
): Promise<Dict> {
  if (action === "list") {
    const byId = new Map<string, Dict>();
    const order = new Map<string, number>();
    for (const source of host.metaSources()) {
      let meta: Dict;
      try {
        meta = host.reconcileLiveness(JSON.parse(fs.readFileSync(source, "utf8")));
      } catch {
        continue;
      }
      const id = meta.job_id;
      if (!id || byId.has(id)) {
        continue;
      }
      byId.set(id, {
        job_id: id,
        executor: meta.executor ?? null,
        role: meta.role ?? null,
        status: meta.status ?? null,
        effective_cwd: meta.effective_cwd ?? null,
        session_id: meta.session_id ?? null,
      });
      try {
        order.set(id, fs.statSync(source).mtimeMs / 1000);
      } catch {
        order.set(id, 0.0);
      }
    }
    const ranked = Array.from(byId.keys()).sort((a, b) => (order.get(b) ?? 0) - (order.get(a) ?? 0));
    return { jobs: ranked.slice(0, limit).map((id) => byId.get(id)) };
  }

  if (!jobId) {
    throw new Error(`job_id is required for action '${action}'.`);
  }
  const meta = host.loadMeta(jobId);

  if (action === "cancel") {
    const proc = host.procs.get(jobId);
    const latest = host.loadMeta(jobId);
    const status = String(latest.status ?? "").trim().toLowerCase();
    const reason = normalizeResolutionReason(options.reason);
    let canceled: boolean;
    let justCanceled = false;
    let resolution = normalizeTaskResolution(latest.resolution);
    if (ACTIVE_TASK_STATUSES.has(status)) {
      latest.status = "canceled";
      latest.cancel_reason = reason;
      resolution = markTaskResolved(latest, {
        kind: "dismissed",
        nowSec: host.clock(),
        reason,
      });
      host.saveMeta(latest);
      canceled = true;
      justCanceled = true;
    } else {
      canceled = status === "canceled" || status === "cancelled";
    }
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      void terminateProcessGroup(proc);
    } else if (canceled) {
      // No handle here means the server restarted mid-job; the worker pid in
      // meta.json still points at the detached executor. Without this, cancel
      // only flipped meta.json and left the executor spending quota unseen.
      const pid = Number(latest.pid);
      if (Number.isInteger(pid) && pid > 0) {
        void terminatePidGroup(pid);
      }
    }
    if (justCanceled) {
      return {
        job_id: jobId,
        status: "canceled",
        resolved: true,
        resolution,
      };
    }
    // Canceling an already-terminal failure is the "archive / dismiss"
    // gesture: keep the job record for audit, but clear its live red state.
    if (isTerminalFailureStatus(status)) {
      const existing = normalizeTaskResolution(latest.resolution);
      if (existing !== null || isTaskResolved(latest, host.loadAllMetas())) {
        return {
          job_id: jobId,
          status: latest.status,
          resolved: true,
          resolution: existing ?? latest.resolution ?? null,
        };
      }
      const dismissedResolution = markTaskResolved(latest, {
        kind: "dismissed",
        nowSec: host.clock(),
        reason: reason ?? (canceled ? normalizeResolutionReason(latest.cancel_reason) : null),
      });
      host.saveMeta(latest);
      return {
        job_id: jobId,
        status: latest.status,
        resolved: true,
        resolution: dismissedResolution,
      };
    }
    return { job_id: jobId, status: canceled ? "canceled" : latest.status };
  }

  if (action === "cleanup_worktree") {
    const resolved = resolveWorktreeForCleanup(meta, jobId);
    if ("earlyResult" in resolved) {
      return resolved.earlyResult;
    }
    const { repoRoot, wtRoot, branch } = resolved.target;
    const result = (await git_ops.removeWorktree(repoRoot, wtRoot, branch)) as Dict;
    return recordCleanedWorktreeStatus(host, jobId, result);
  }

  if (action === "resolve") {
    // Main Brain owns resolution: only a terminal failed/timed-out/canceled
    // job can be marked resolved, and the flag persists in meta so every later
    // cockpit poll treats its attention as cleared.
    if (!TERMINAL_RESOLVABLE_STATUSES.has(String(meta.status ?? "").trim().toLowerCase())) {
      throw new Error(
        `Cannot resolve job ${jobId} while its status is '${meta.status ?? "unknown"}'; ` +
          "only failed, timed_out, interrupted, or canceled jobs can be resolved.",
      );
    }
    const reason = normalizeResolutionReason(options.reason);
    const latest = host.loadMeta(jobId);
    const existing = normalizeTaskResolution(latest.resolution);
    if (existing !== null || latest.resolved_by_brain === true) {
      return {
        job_id: jobId,
        status: latest.status,
        resolved: true,
        already_resolved: true,
        resolved_by_brain: latest.resolved_by_brain === true,
        resolved_reason: latest.resolved_reason ?? null,
        resolved_at: latest.resolved_at ?? null,
        resolution: existing,
      };
    }
    const resolution = markTaskResolved(latest, {
      kind: "dismissed",
      nowSec: host.clock(),
      reason,
    });
    // Keep the legacy flag for older readers; `resolution` is canonical.
    latest.resolved_by_brain = true;
    latest.resolved_by = "brain";
    host.saveMeta(latest);
    return {
      job_id: jobId,
      status: latest.status,
      resolved: true,
      resolved_by_brain: true,
      resolved_reason: reason,
      resolved_at: latest.resolved_at,
      resolution,
    };
  }

  throw new Error(
    `Invalid action '${action}'. Expected 'list', 'cancel', 'cleanup_worktree', or 'resolve'.`,
  );
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

export async function waitOrPoll(
  host: JobManagerHost,
  jobIds: string[],
  waitSeconds = 20,
  pollIntervalMs = 500,
): Promise<Dict[]> {
  const wait = Math.max(0, Math.min(Math.trunc(Number(waitSeconds)), 30));
  const intervalMs =
    typeof pollIntervalMs === "number" &&
    Number.isFinite(pollIntervalMs) &&
    pollIntervalMs > 0
      ? Math.trunc(pollIntervalMs)
      : 500;
  const deadline = host.clock() + wait;

  while (host.clock() < deadline) {
    const metas = jobIds.map((jobId) => host.reconcileLiveness(host.loadMeta(jobId)));
    const running = metas.filter((meta) => meta.status === "running").map((meta) => meta.job_id);
    if (running.length === 0) {
      break;
    }
    const finishedAny = running.some((jobId) => host.doneEvents.get(jobId)?.done === true);
    if (finishedAny) {
      break;
    }
    await delayMs(intervalMs);
  }

  const results: Dict[] = [];
  for (const jobId of jobIds) {
    const meta = host.reconcileLiveness(host.loadMeta(jobId));
    const elapsed = roundHalfEven((meta.finished_at || host.clock()) - meta.created_at, 1);
    const item: Dict = {
      job_id: jobId,
      executor: meta.executor,
      role: meta.role,
      status: meta.status,
      elapsed_sec: elapsed,
      exit_code: meta.exit_code ?? null,
      session_id: meta.session_id ?? null,
    };
    const stdoutPath = String(meta.stdout_path);
    const stderrPath = String(meta.stderr_path);
    const lastMsgPath = String(meta.last_msg_path);

    if (meta.status === "running") {
      const snapshot = stream_parser.parseStdout(stdoutPath, meta.executor);
      if (snapshot.session_id) {
        item.session_id = snapshot.session_id;
      }
      if (snapshot.last_event) {
        item.last_event = snapshot.last_event;
      }
      if (snapshot.current_step) {
        item.current_step = snapshot.current_step;
      }
      item.steps_total = snapshot.steps_total;
      const errTail = readTail(stderrPath, 5);
      if (errTail) {
        item.stderr_tail = errTail;
      }
    } else {
      let summaryText = "";
      if (fs.existsSync(lastMsgPath)) {
        summaryText = readSummaryText(lastMsgPath, 2400);
      } else if (meta.executor === "claude") {
        [, summaryText] = extractClaudeResult(stdoutPath, lastMsgPath);
      } else if (meta.executor === "dsh") {
        [, summaryText] = extractDshResult(stdoutPath, lastMsgPath);
      }
      if (!summaryText) {
        summaryText = readTail(stderrPath, 25) || readTail(stdoutPath, 25);
      }
      const [summary, truncated] = truncateText(summaryText, 2400);
      item.summary = summary;
      if (truncated) {
        item.summary_truncated = true;
      }

      const diffInfo = await diffSummaryForMeta(meta, String(meta.status ?? ""));
      if (diffInfo.is_git_repo) {
        item.changed_files = diffInfo.changed_files ?? [];
        item.changed_files_count = diffInfo.changed_files_total ?? item.changed_files.length;
        item.changed_file_stats = diffInfo.changed_file_stats ?? [];
        item.diff_stat = diffInfo.diff_stat ?? "";
      }
    }

    results.push(item);
  }
  return results;
}
