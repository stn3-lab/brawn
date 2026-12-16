// Single-job dashboard projection: one meta row enriched with telemetry,
// activity, orb state, diff evidence, and review/verification facts.

import * as fs from "node:fs";
import * as path from "node:path";

import * as stream_parser from "../telemetry/stream_parser";
import * as telemetry from "../telemetry/telemetry";
import { roundHalfEven, safeRealpath } from "../shared/utils";
import { ALL_PROJECTS_ROOT, type Dict, type JobManagerHost } from "./types";
import { normalizeTaskResolution } from "./resolution";
import {
  expandUser,
  idleState,
  isDict,
  modelProvider,
  parseTimestamp,
  resolveProjectIdentity,
  vendor,
  _orb_state,
  _orb_status_text,
} from "./helpers";
import {
  clipText,
  conciseFailureDetail,
  failureCodeFor,
  jobTitle,
  readSummaryText,
  readTail,
} from "./text";
import {
  FINISHED_DIFF_TTL_MS,
  RUNNING_DIFF_TTL_MS,
  cachedDiffSummaryForMeta,
  jobChainInfo,
  resolvedTelemetry,
  withPersistedDiffEvidence,
  withPersistedReview,
} from "./store";

export function coerceProjectRoot(projectRoot: string | null | undefined): string | null {
  if (projectRoot === null || projectRoot === undefined) {
    return null;
  }
  const raw = String(projectRoot).trim();
  if (!raw) {
    return null;
  }
  if (raw === ALL_PROJECTS_ROOT) {
    return ALL_PROJECTS_ROOT;
  }
  return safeRealpath(expandUser(raw));
}

export function normalizeProjectRoot(projectRoot: string | null | undefined): string | null {
  const cleaned = coerceProjectRoot(projectRoot);
  if (cleaned === null || cleaned === ALL_PROJECTS_ROOT) {
    return cleaned;
  }
  const [root] = resolveProjectIdentity(cleaned);
  return root;
}

// ---------------------------------------------------------------------------
// Dashboard job projection
// ---------------------------------------------------------------------------

export function dashboardJob(
  host: JobManagerHost,
  metaInput: Dict,
  options: {
    rootJobId?: string | null;
    attemptIndex?: number | null;
    attemptCount?: number | null;
    peers?: Dict[] | null;
  } = {},
): Dict {
  let meta = host.ensureProjectIdentity(metaInput);
  meta = host.reconcileLiveness(meta);
  let rootJobId = options.rootJobId;
  let attemptIndex = options.attemptIndex;
  let attemptCount = options.attemptCount;
  if (rootJobId === undefined || rootJobId === null || attemptIndex === undefined || attemptIndex === null || attemptCount === undefined || attemptCount === null) {
    const chainInfo = jobChainInfo(host.loadAllMetas())[String(meta.job_id ?? "")];
    if (chainInfo) {
      rootJobId = rootJobId ?? chainInfo.root_job_id;
      attemptIndex = attemptIndex === undefined || attemptIndex === null ? chainInfo.attempt_index : attemptIndex;
      attemptCount = attemptCount === undefined || attemptCount === null ? chainInfo.attempt_count : attemptCount;
    }
  }

  const stdoutPath = String(meta.stdout_path);
  const stderrPath = String(meta.stderr_path);
  const lastMsgPath = String(meta.last_msg_path);
  const tele = resolvedTelemetry(meta, stdoutPath);
  const [loopHealthRaw, loopWarningRaw] = telemetry.evaluateLoopHealth(tele, {
    status: meta.status ?? null,
    timeoutReason: meta.timeout_reason ?? null,
    persisted: meta.loop_health ?? null,
  });
  const loopHealth = loopHealthRaw;
  let loopWarningReason = loopWarningRaw;
  if (meta.loop_health === "tripped") {
    loopWarningReason = meta.loop_warning_reason || loopWarningReason;
  }

  const snapshot = stream_parser.parseStdout(stdoutPath, meta.executor ?? null);
  const activity = stream_parser.summarizeActivity(
    String(meta.status ?? ""),
    snapshot.steps,
    snapshot.last_event,
  );

  const stepTimestamps: number[] = [];
  for (const step of snapshot.steps) {
    if (isDict(step) && typeof step.timestamp === "number") {
      stepTimestamps.push(step.timestamp);
    }
  }
  const activityTimestamps = [...stepTimestamps];
  if (activityTimestamps.length === 0) {
    for (const activityPath of [stdoutPath, stderrPath, lastMsgPath]) {
      try {
        activityTimestamps.push(fs.statSync(activityPath).mtimeMs / 1000);
      } catch {
        continue;
      }
    }
  }
  for (const heartbeatKey of ["last_output_at", "heartbeat_at", "created_at"]) {
    const parsed = parseTimestamp(meta[heartbeatKey]);
    if (parsed !== null) {
      activityTimestamps.push(parsed);
    }
  }
  const lastActivityAt = activityTimestamps.length
    ? Math.max(...activityTimestamps)
    : Number(meta.created_at || host.clock());

  const status = String(meta.status ?? "").trim().toLowerCase();
  const idleSec = status === "running" ? roundHalfEven(Math.max(0, host.clock() - lastActivityAt), 1) : 0.0;
  const currentIdleState = idleState(status, idleSec);
  const vendorName = vendor(meta.executor ?? null);
  const resolvedSessionId = snapshot.session_id || meta.session_id || null;
  const normalizedExecutor = String(meta.executor ?? "").trim().toLowerCase();
  let resolvedModel =
    stream_parser.normalizeModelName(meta.model ?? null) ??
    stream_parser.normalizeModelName(meta.resolved_model ?? null);
  let resolvedFromDshProfile = false;
  if (!resolvedModel) {
    resolvedModel = stream_parser.extractModel(stdoutPath, meta.executor ?? null);
  }
  if (!resolvedModel && normalizedExecutor === "agy") {
    resolvedModel = stream_parser.extractAgyTranscriptModel(resolvedSessionId, {
      antigravityDirs: host.appDataDir ? [host.appDataDir] : undefined,
      env: host.environment(),
    });
  }
  if (!resolvedModel && normalizedExecutor === "dsh") {
    resolvedModel = stream_parser.extractDshProfileModel({
      jobDir: path.dirname(stdoutPath),
      env: host.childEnv(),
    });
    resolvedFromDshProfile = Boolean(resolvedModel);
  }
  if (
    resolvedModel &&
    !meta.resolved_model &&
    !host.readOnly &&
    meta.job_id &&
    (!resolvedFromDshProfile || status !== "running")
  ) {
    try {
      const latest = host.loadMeta(String(meta.job_id));
      if (!latest.resolved_model) {
        latest.resolved_model = resolvedModel;
        host.saveMeta(latest);
      }
    } catch {
      // Best-effort persistence so later reads skip re-scanning.
    }
  }
  const provider = modelProvider(resolvedModel);
  const orb = _orb_state(
    status,
    currentIdleState,
    activity.stage,
    meta.phase ?? null,
    meta.role ?? null,
    loopHealth,
  );
  const orbText = _orb_status_text(
    orb,
    status,
    idleSec,
    activity.stage,
    meta.phase ?? null,
    loopHealth,
  );

  const worktree = isDict(meta.worktree) ? meta.worktree : {};
  let worktreeStatus = meta.worktree_status;
  if (!worktreeStatus) {
    worktreeStatus = Object.keys(worktree).length > 0 ? "isolated" : "none";
  }

  let changedFiles: string[] = [];
  let changedFilesCount = 0;
  let changedFileStats: Array<{ path: string; additions: number; deletions: number }> = [];
  let diffStat = "";
  if (meta.mode === "workspace_write" || (isDict(meta.worktree) && Object.keys(meta.worktree).length > 0)) {
    const diffInfo = cachedDiffSummaryForMeta(
      meta,
      status,
      status === "running" ? RUNNING_DIFF_TTL_MS : FINISHED_DIFF_TTL_MS,
    );
    if (diffInfo !== null && diffInfo.is_git_repo) {
      changedFiles = diffInfo.changed_files ?? [];
      changedFilesCount = diffInfo.changed_files_total ?? changedFiles.length;
      changedFileStats = Array.isArray(diffInfo.changed_file_stats) ? diffInfo.changed_file_stats : [];
      diffStat = diffInfo.diff_stat ?? "";
    }
  }
  // A read-only job does not get a git diff computed, but a persisted file
  // list still proves it wrote something. Exposing it keeps the "read-only
  // explorer touched nothing" attention rule honest.
  if (changedFiles.length === 0 && Array.isArray(meta.changed_files)) {
    changedFiles = meta.changed_files.map(String);
    changedFilesCount = Math.max(changedFilesCount, changedFiles.length);
  }
  if (changedFilesCount === 0) {
    const persistedCount = Number(meta.changed_files_count);
    if (Number.isFinite(persistedCount) && persistedCount > 0) {
      changedFilesCount = Math.trunc(persistedCount);
    }
  }

  let summaryPreview = snapshot.last_text || "";
  if (!summaryPreview && fs.existsSync(lastMsgPath)) {
    summaryPreview = readSummaryText(lastMsgPath);
  }

  const finishedAt = meta.finished_at ?? null;
  const elapsed = roundHalfEven((Number(finishedAt) || host.clock()) - Number(meta.created_at ?? host.clock()), 1);
  const stderrTail = readTail(stderrPath, 5);
  const failureCode = failureCodeFor(status, meta, loopHealth);
  const failureDetail =
    failureCode === null
      ? null
      : conciseFailureDetail(meta.failure_reason) ??
        conciseFailureDetail(meta.loop_warning_reason) ??
        conciseFailureDetail(stderrTail) ??
        null;

  const diffScope = withPersistedDiffEvidence(
    telemetry.buildDiffScope(changedFiles, changedFilesCount, diffStat, meta.allowed_paths ?? null),
    meta,
  );
  const review = withPersistedReview(
    telemetry.computeReview(meta, options.peers ?? []),
    meta,
  );
  const verification = telemetry.buildVerification({
    diffScope,
    review,
  });

  return {
    job_id: meta.job_id,
    task_title: jobTitle(meta),
    project_root: meta.project_root ?? null,
    project_name: meta.project_name ?? null,
    batch_id: meta.batch_id ?? null,
    phase: meta.phase ?? null,
    depends_on: meta.depends_on ?? [],
    parent_job_id: meta.parent_job_id ?? null,
    root_job_id: rootJobId || meta.job_id,
    attempt_index: attemptIndex === undefined || attemptIndex === null ? 0 : attemptIndex,
    attempt_count: attemptCount === undefined || attemptCount === null ? 1 : attemptCount,
    assignment_reason: meta.assignment_reason ?? null,
    origin_conversation_id: meta.origin_conversation_id ?? null,
    executor: meta.executor ?? null,
    role: meta.role ?? null,
    mode: meta.mode ?? null,
    model: meta.model ?? null,
    vendor: vendorName,
    resolved_model: resolvedModel,
    model_provider: provider,
    status: meta.status ?? null,
    stage: activity.stage,
    activity_label: activity.activity_label,
    stage_progress: activity.stage_progress,
    orb_state: orb,
    orb_status_text: orbText,
    last_activity_at: lastActivityAt,
    idle_sec: idleSec,
    idle_state: currentIdleState,
    timeout_sec: meta.timeout_sec ?? null,
    idle_timeout_sec: meta.idle_timeout_sec ?? null,
    timeout_reason: meta.timeout_reason ?? null,
    max_consecutive_errors: meta.max_consecutive_errors ?? null,
    max_turns: meta.max_turns ?? null,
    allowed_paths: meta.allowed_paths ?? [],
    loop_health: loopHealth,
    loop_warning_reason: loopWarningReason,
    telemetry: tele,
    verification,
    last_output_at: meta.last_output_at ?? null,
    created_at: meta.created_at ?? null,
    updated_at: meta.updated_at ?? null,
    started_at: meta.started_at ?? null,
    ended_at: meta.ended_at ?? null,
    finished_at: finishedAt,
    elapsed_sec: elapsed,
    exit_code: meta.exit_code ?? null,
    session_id: snapshot.session_id || meta.session_id || null,
    original_cwd: meta.original_cwd ?? null,
    effective_cwd: meta.effective_cwd ?? null,
    use_worktree: Object.keys(worktree).length > 0,
    worktree_branch: worktree.branch ?? null,
    worktree_status: worktreeStatus,
    changed_files: changedFiles,
    changed_files_count: changedFilesCount,
    changed_file_stats: changedFileStats,
    diff_stat: diffStat,
    workspace_baseline: meta.workspace_baseline ?? null,
    final_diff_summary: meta.final_diff_summary ?? null,
    wake_anchor: meta.wake_anchor ?? null,
    wake_deferred_at: meta.wake_deferred_at ?? null,
    wake_deferred_reason: meta.wake_deferred_reason ?? null,
    current_step: snapshot.steps.length ? snapshot.steps[snapshot.steps.length - 1] : null,
    steps_total: snapshot.steps_total ?? 0,
    steps: snapshot.steps ?? [],
    summary_preview: clipText(summaryPreview, 600),
    stderr_tail: stderrTail,
    failure_code: failureCode,
    failure_duration_sec: failureCode === null ? null : elapsed,
    failure_touched_files: failureCode !== null && changedFilesCount > 0,
    failure_detail: failureDetail,
    // Persisted resolution. `cockpit_bridge` and sidebar badges read this to
    // clear attention (resumed / superseded / dismissed) on every later poll.
    resolution: normalizeTaskResolution(meta.resolution),
    resolved_by_brain: meta.resolved_by_brain === true,
    resolved_by: typeof meta.resolved_by === "string" ? meta.resolved_by : null,
    resolved_by_job_id:
      typeof meta.resolved_by_job_id === "string" ? meta.resolved_by_job_id : null,
    resolved_reason:
      typeof meta.resolved_reason === "string" ? meta.resolved_reason : null,
    resolved_at:
      typeof meta.resolved_at === "number" ? meta.resolved_at : null,
  };
}
