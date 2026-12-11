/**
 * Dashboard payload normalization: jobs, telemetry, diffs, steps egress.
 */

import type { AppSurface } from "./shell";
import { ALL_PROJECTS, PHASES, STAGE_LABEL_KEYS, asArray, asNumber, asRecord, asString, basename, first, timestamp } from "./shell";
import type { Granularity, HealthSummary, LoopHealth, ReviewInfo, Telemetry, VerificationInfo } from "../contract";
import type { ChangedFile, IdleState, Job, JobLogs, Json, StepInfo, WorktreeInfo } from "../model";
import type { OrbStage, OrbState } from "../orbs";
import { cleanStatPath } from "../cockpit/contract/jobs";
import { t } from "../i18n";
import { statusKind } from "../labels";
import { normalizeOrbState, normalizeProvider, normalizeStage, vendorFrom } from "../orbs";

export function readInitialSurface(): AppSurface {
  const meta = document.querySelector('meta[name="agent-flow-surface"]')?.getAttribute("content");
  const surface = asString(meta).trim().toLowerCase();
  // The Daemon serves one cockpit document; only the dev workbench injects an
  // `inline` meta tag for the compact preview surface.
  return surface === "inline" ? "inline" : "side_panel";
}

export function normalizeSurface(value: unknown): AppSurface | null {
  const surface = asString(value).trim().toLowerCase();
  if (surface === "inline" || surface === "side_panel") return surface;
  return null;
}

export function normalizeGranularity(value: unknown): Granularity {
  const granularity = asString(value).trim().toLowerCase();
  if (granularity === "coarse" || granularity === "fine") return granularity;
  return "balanced";
}

export function normalizeLoopHealth(value: unknown, reason: string): LoopHealth {
  const health = asString(value).trim().toLowerCase();
  if (health === "warning" || health === "tripped" || health === "ok") return health;
  return reason ? "warning" : "ok";
}

export function normalizeTelemetry(value: unknown): Telemetry | null {
  const telemetry = asRecord(value);
  if (Object.keys(telemetry).length === 0) return null;
  const inputTokens = asNumber(first(telemetry.input_tokens, telemetry.inputTokens)) ?? 0;
  const cachedInputTokens =
    asNumber(first(telemetry.cached_input_tokens, telemetry.cachedInputTokens, telemetry.cached_tokens)) ?? 0;
  const cacheCreationTokens =
    asNumber(first(telemetry.cache_creation_tokens, telemetry.cacheCreationTokens)) ?? 0;
  const outputTokens = asNumber(first(telemetry.output_tokens, telemetry.outputTokens)) ?? 0;
  const netNewInputTokens =
    asNumber(first(telemetry.net_new_input_tokens, telemetry.netNewInputTokens)) ?? 0;
  const totalTokens =
    asNumber(first(telemetry.total_tokens, telemetry.totalTokens)) ??
    inputTokens + outputTokens;
  const turns = asNumber(first(telemetry.turns, telemetry.total_turns)) ?? 0;
  const toolCalls = asNumber(first(telemetry.tool_calls, telemetry.toolCalls)) ?? 0;
  const totalErrors = asNumber(first(telemetry.total_errors, telemetry.totalErrors)) ?? 0;
  const consecutiveErrors =
    asNumber(first(telemetry.consecutive_errors, telemetry.consecutiveErrors)) ?? 0;
  const explicitHasData = telemetry.has_data ?? telemetry.hasData;
  const hasData =
    typeof explicitHasData === "boolean"
      ? explicitHasData
      : Boolean(
          inputTokens ||
            cachedInputTokens ||
            cacheCreationTokens ||
            outputTokens ||
            netNewInputTokens ||
            totalTokens ||
            turns ||
            toolCalls ||
            totalErrors,
        );
  return {
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    netNewInputTokens,
    totalTokens,
    cacheHitRate: asNumber(first(telemetry.cache_hit_rate, telemetry.cacheHitRate)),
    turns,
    toolCalls,
    totalErrors,
    consecutiveErrors,
    costUsd: asNumber(first(telemetry.cost_usd, telemetry.costUsd)),
    hasData,
  };
}

export function normalizeVerification(value: unknown): VerificationInfo | null {
  const verification = asRecord(value);
  if (Object.keys(verification).length === 0) return null;
  const diff = asRecord(verification.diff_scope ?? verification.diffScope);
  const diffScope = Object.keys(diff).length
    ? {
        filesChanged: asNumber(first(diff.files_changed, diff.filesChanged)) ?? 0,
        insertions: asNumber(first(diff.insertions, diff.added)) ?? 0,
        deletions: asNumber(first(diff.deletions, diff.deleted)) ?? 0,
        outsideAllowedPaths: asArray(
          first(diff.outside_allowed_paths, diff.outsideAllowedPaths),
        )
          .map((path) => asString(path))
          .filter(Boolean),
      }
    : null;
  const review = asRecord(verification.review);
  const reviewStatusValue = asString(review.status).trim().toLowerCase();
  const reviewStatus: ReviewInfo["status"] =
    reviewStatusValue === "approved" ||
    reviewStatusValue === "pending" ||
    reviewStatusValue === "changes_requested"
      ? reviewStatusValue
      : "not_required";
  const normalizedReview: ReviewInfo | null = Object.keys(review).length
    ? {
        status: reviewStatus,
        crossReviewed: Boolean(first(review.cross_reviewed, review.crossReviewed)),
        reviewerJobId: asString(first(review.reviewer_job_id, review.reviewerJobId)) || null,
        reviewerExecutor:
          asString(first(review.reviewer_executor, review.reviewerExecutor)) || null,
        summary: asString(review.summary) || null,
      }
    : null;
  return {
    diffScope,
    review: normalizedReview,
    outsideAllowedPaths: diffScope?.outsideAllowedPaths ?? [],
  };
}

export function normalizeHealthSummary(value: unknown): HealthSummary | null {
  const health = asRecord(value);
  if (Object.keys(health).length === 0) return null;
  return {
    totalJobs: asNumber(first(health.total_jobs, health.totalJobs)) ?? 0,
    runningJobs: asNumber(first(health.running_jobs, health.runningJobs)) ?? 0,
    completedJobs: asNumber(first(health.completed_jobs, health.completedJobs)) ?? 0,
    failedJobs: asNumber(first(health.failed_jobs, health.failedJobs)) ?? 0,
    warningJobs: asNumber(first(health.warning_jobs, health.warningJobs)) ?? 0,
    loopTrippedJobs: asNumber(first(health.loop_tripped_jobs, health.loopTrippedJobs)) ?? 0,
    inputTokens: asNumber(first(health.input_tokens, health.inputTokens)) ?? 0,
    cachedInputTokens:
      asNumber(first(health.cached_input_tokens, health.cachedInputTokens)) ?? 0,
    cacheCreationTokens:
      asNumber(first(health.cache_creation_tokens, health.cacheCreationTokens)) ?? 0,
    outputTokens: asNumber(first(health.output_tokens, health.outputTokens)) ?? 0,
    netNewInputTokens:
      asNumber(first(health.net_new_input_tokens, health.netNewInputTokens)) ?? 0,
    totalTokens: asNumber(first(health.total_tokens, health.totalTokens)) ?? 0,
    cacheHitRate: asNumber(first(health.cache_hit_rate, health.cacheHitRate)),
    totalTurns: asNumber(first(health.total_turns, health.totalTurns)) ?? 0,
    totalErrors: asNumber(first(health.total_errors, health.totalErrors)) ?? 0,
    costUsd: asNumber(first(health.cost_usd, health.costUsd)),
    hotspotJobId: asString(first(health.hotspot_job_id, health.hotspotJobId)) || null,
    hotspotReason: asString(first(health.hotspot_reason, health.hotspotReason)) || null,
  };
}

export function deriveHealthSummary(jobs: readonly Job[]): HealthSummary | null {
  const hasLayerOne = jobs.some(
    (job) => job.telemetry?.hasData || job.verification || job.loopHealth !== "ok",
  );
  if (!hasLayerOne) return null;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let netNewInputTokens = 0;
  let totalTokens = 0;
  let totalTurns = 0;
  let totalErrors = 0;
  let costUsd: number | null = null;
  let warningJobs = 0;
  let loopTrippedJobs = 0;
  let hotspotJobId: string | null = null;
  let hotspotReason: string | null = null;
  for (const job of jobs) {
    if (job.telemetry?.hasData) {
      inputTokens += job.telemetry.inputTokens;
      cachedInputTokens += job.telemetry.cachedInputTokens;
      cacheCreationTokens += job.telemetry.cacheCreationTokens;
      outputTokens += job.telemetry.outputTokens;
      netNewInputTokens += job.telemetry.netNewInputTokens;
      totalTokens += job.telemetry.totalTokens;
      totalTurns += job.telemetry.turns;
      totalErrors += job.telemetry.totalErrors;
      if (job.telemetry.costUsd !== null) costUsd = (costUsd ?? 0) + job.telemetry.costUsd;
    }
    if (job.loopHealth === "warning") warningJobs += 1;
    if (job.loopHealth === "tripped") loopTrippedJobs += 1;
    if (job.loopHealth !== "ok" && (!hotspotJobId || job.loopHealth === "tripped")) {
      hotspotJobId = job.id;
      hotspotReason =
        job.loopWarningReason ||
        (job.loopHealth === "tripped" ? t("main.loopTripped") : t("main.loopWarning"));
    }
  }
  const cacheDenominator = cachedInputTokens + netNewInputTokens;
  return {
    totalJobs: jobs.length,
    runningJobs: jobs.filter((job) => statusKind(job.status) === "running").length,
    completedJobs: jobs.filter((job) => statusKind(job.status) === "done").length,
    failedJobs: jobs.filter((job) => statusKind(job.status) === "issues").length,
    warningJobs,
    loopTrippedJobs,
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    netNewInputTokens,
    totalTokens,
    cacheHitRate: cacheDenominator ? cachedInputTokens / cacheDenominator : null,
    totalTurns,
    totalErrors,
    costUsd,
    hotspotJobId,
    hotspotReason,
  };
}

export function logLines(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => logLines(entry));
  }
  if (typeof value === "string") {
    return value.split(/\r?\n/).filter((line, index, lines) => line.trim() || index < lines.length - 1);
  }
  return [];
}

export function normalizeLogs(value: Json): JobLogs {
  const logs = asRecord(value.logs);
  const stdout = logLines(
    first(value.stdout_tail, value.stdoutTail, value.stdout, logs.stdout, logs.stdout_tail),
  );
  const stderr = logLines(
    first(value.stderr_tail, value.stderrTail, value.stderr, logs.stderr, logs.stderr_tail),
  );
  if (stdout.length || stderr.length) return { stdout, stderr };
  const combined = logLines(first(value.log_tail, value.logTail, value.logs));
  return { stdout: combined, stderr: [] };
}

export function inferPhase(job: Json): string {
  const explicit = asString(first(job.phase, job.lane, job.workflow_phase)).toLowerCase();
  if (PHASES.includes(explicit as (typeof PHASES)[number])) return explicit;
  const role = asString(job.role).toLowerCase();
  const text = [
    job.task_title,
    job.role,
    job.prompt,
    job.summary_preview,
    job.assignment_reason,
    asRecord(job.current_step).label,
    asRecord(job.current_step).kind,
  ]
    .map((value) => asString(value).toLowerCase())
    .join(" ");
  if (/verify|verification|acceptance|check|test/.test(text) || role === "tester") return "verify";
  if (/review|critique|audit/.test(text) || role === "reviewer") return "review";
  if (/plan|design|architect|breakdown/.test(text)) return "plan";
  if (/explore|research|investigate|discover/.test(text) || role === "explorer") return "explore";
  if (/implement|execute|build|fix|edit/.test(text) || role === "implementer") return "execute";
  return "other";
}

export function cleanShellText(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/^(?:\$|>)\s+(?:git|npm|pnpm|yarn|npx|bash|sh|zsh|python|node|rg|sed|cat|ls|cd)\b/i.test(trimmed)) {
    return "";
  }
  return trimmed.replace(/^`+|`+$/g, "").trim();
}

export function cleanStepLabel(value: string): string {
  const cleaned = cleanShellText(value)
    .replace(/^git\s+/i, "")
    .replace(/^[•·▸\-\s]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 78 ? `${cleaned.slice(0, 76)}…` : cleaned;
}

export function normalizeStep(value: unknown, fallbackIndex: number): StepInfo | null {
  if (typeof value === "string") {
    const label = cleanStepLabel(value);
    return label
      ? { index: fallbackIndex, kind: "step", label, status: "active", detail: "", timestamp: null }
      : null;
  }
  const step = asRecord(value);
  if (Object.keys(step).length === 0) return null;
  const rawLabel = asString(
    first(step.label, step.title, step.name, step.message, step.kind),
    t("main.step", { n: fallbackIndex + 1 }),
  );
  return {
    index: asNumber(first(step.index, step.step_index, step.id)) ?? fallbackIndex,
    kind: asString(first(step.kind, step.type), "step"),
    label: cleanStepLabel(rawLabel) || t("main.step", { n: fallbackIndex + 1 }),
    status: asString(first(step.status, step.state), "pending"),
    detail: cleanShellText(asString(first(step.detail, step.description, step.output, step.text))),
    timestamp: timestamp(first(step.timestamp, step.created_at, step.time, step.started_at)),
  };
}

export function parseChangedFiles(value: unknown): ChangedFile[] {
  return asArray(value)
    .map((entry) => {
      if (typeof entry === "string") {
        const raw = entry.trim();
        if (!raw) return null;
        const prefixed = raw.match(/^([ MARCUD?!]{1,2})\s+(.+)$/);
        const status = prefixed ? prefixed[1].trim() : "";
        let path = prefixed ? prefixed[2].trim() : raw;
        const rename = path.match(/^(.*?)\s+->\s+(.+)$/);
        if (rename?.[2]) path = rename[2].trim();
        path = cleanStatPath(path);
        return { path, additions: null, deletions: null, status };
      }
      const file = asRecord(entry);
      const path = cleanStatPath(asString(first(file.path, file.file, file.filename, file.name)));
      if (!path) return null;
      return {
        path,
        additions: asNumber(first(file.additions, file.added, file.insertions)),
        deletions: asNumber(first(file.deletions, file.deleted, file.removals)),
        status: asString(first(file.status, file.state)),
      };
    })
    .filter((file): file is ChangedFile => file !== null);
}


/** Per-file additions/deletions from `changed_file_stats` or a `--stat` body. */
export function parseChangedFileStats(info: Json, diffStat: string): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  for (const entry of asArray(first(info.changed_file_stats, info.changedFileStats, info.file_stats, info.fileStats))) {
    const file = asRecord(entry);
    const path = cleanStatPath(asString(first(file.path, file.file, file.name)));
    if (!path) continue;
    stats.set(path, {
      additions: Math.max(0, asNumber(first(file.additions, file.added, file.add, file.insertions)) ?? 0),
      deletions: Math.max(0, asNumber(first(file.deletions, file.deleted, file.del, file.removals)) ?? 0),
    });
  }
  if (stats.size === 0 && diffStat) {
    for (const line of diffStat.split(/\r?\n/)) {
      const match = /^\s*(.+?)\s*\|\s*(\d+)\s*([+-]*)\s*$/.exec(line);
      if (!match) continue;
      const path = cleanStatPath(match[1]);
      if (!path || /^\d+\s+files?\s+changed/.test(path)) continue;
      const marks = match[3] ?? "";
      stats.set(path, {
        additions: (marks.match(/\+/g) ?? []).length,
        deletions: (marks.match(/-/g) ?? []).length,
      });
    }
  }
  return stats;
}

export function parseChangedFilesFromDiff(info: Json): { files: ChangedFile[]; diffStat: string } {
  const diffStat = asString(first(info.diff_stat, info.diffStat));
  const direct = parseChangedFiles(first(info.changed_files, info.changedFiles, info.files, info.diff_files));
  const git = asRecord(info.git);
  const files = direct.length ? direct : parseChangedFiles(first(git.changed_files, git.files));
  const stats = parseChangedFileStats(info, diffStat);
  const merged = files.map((file) => {
    const stat = stats.get(file.path);
    if (!stat) return file;
    return {
      ...file,
      additions: file.additions === null || file.additions === 0 ? stat.additions : file.additions,
      deletions: file.deletions === null || file.deletions === 0 ? stat.deletions : file.deletions,
    };
  });
  for (const [path, stat] of stats) {
    if (merged.some((file) => file.path === path)) continue;
    merged.push({ path, additions: stat.additions, deletions: stat.deletions, status: "" });
  }
  return { files: merged, diffStat };
}

export function normalizeWorktree(value: unknown): WorktreeInfo | null {
  const worktree = asRecord(value);
  if (Object.keys(worktree).length === 0) return null;
  return {
    branch: asString(first(worktree.branch, worktree.worktree_branch)),
    root: asString(first(worktree.worktree_root, worktree.root, worktree.path)),
    repoRoot: asString(first(worktree.repo_root, worktree.repository)),
    status: asString(first(worktree.status, worktree.worktree_status), "active"),
  };
}

export function deriveStage(job: Json, status: string): OrbStage {
  const explicit = asString(job.stage);
  if (explicit.trim()) return normalizeStage(explicit);
  const kind = statusKind(status);
  if (kind === "done") return "done";
  if (kind === "issues") return "blocked";
  if (kind !== "running") return "idle";
  const current = asString(first(asRecord(job.current_step).kind, job.phase, job.role)).toLowerCase();
  if (/verif|test|check/.test(current)) return "verifying";
  if (/think|plan|reason/.test(current)) return "thinking";
  if (/prepar|start|queue/.test(current)) return "preparing";
  return "working";
}

export function deriveIdleState(status: string, idleSec: number, explicit: unknown): IdleState {
  if (statusKind(status) !== "running") return null;
  const normalized = asString(explicit).trim().toLowerCase();
  if (normalized === "active" || normalized === "warn" || normalized === "stalled") {
    return normalized;
  }
  if (idleSec >= 900) return "stalled";
  if (idleSec >= 180) return "warn";
  return "active";
}

export function defaultActivity(job: Json, stage: OrbStage): string {
  const explicit = asString(first(job.activity_label, job.activityLabel));
  if (explicit.trim()) return explicit;
  return t(STAGE_LABEL_KEYS[stage]);
}

export function normalizeJob(value: unknown): Job | null {
  const job = asRecord(value);
  const id = asString(first(job.job_id, job.id, job.task_id, job.subtask_id));
  if (!id) return null;
  const status = asString(first(job.status, job.state), "unknown").toLowerCase();
  const stage = deriveStage(job, status);
  const currentStep = normalizeStep(first(job.current_step, job.active_step), 0);
  const steps = asArray(first(job.steps, job.timeline))
    .map((step, index) => normalizeStep(step, index))
    .filter((step): step is StepInfo => step !== null);
  if (currentStep && !steps.some((step) => step.label === currentStep.label && step.index === currentStep.index)) {
    steps.push(currentStep);
  }
  const nestedWorktree = normalizeWorktree(first(job.worktree, job.worktree_info));
  const effectiveCwd = asString(first(job.effective_cwd, job.cwd, job.working_directory));
  const originalCwd = asString(job.original_cwd);
  const projectRoot = asString(first(job.project_root, job.projectRoot, originalCwd, effectiveCwd));
  const projectName = asString(
    first(job.project_name, job.projectName),
    projectRoot === ALL_PROJECTS
      ? t("main.allProjects")
      : basename(projectRoot) || t("main.currentProject"),
  );
  const worktree =
    nestedWorktree ??
    (Boolean(job.use_worktree)
      ? {
          branch: asString(job.worktree_branch),
          root: asString(first(job.worktree_root, effectiveCwd, job.cwd)),
          repoRoot: asString(first(job.repo_root, job.repository)),
          status: asString(job.worktree_status, "isolated"),
        }
      : null);
  const dependsOn = asArray(first(job.depends_on, job.dependencies))
    .map((dependency) => {
      if (typeof dependency === "string") return dependency;
      const record = asRecord(dependency);
      return asString(first(record.job_id, record.id));
    })
    .filter(Boolean);
  const createdAt = timestamp(first(job.created_at, job.created));
  const idleSec = asNumber(first(job.idle_sec, job.idleSec)) ?? 0;
  const executor = asString(first(job.executor, job.agent), "dsh").toLowerCase();
  const vendor = vendorFrom(asString(first(job.vendor, executor)));
  const modelProvider = normalizeProvider(
    asString(first(job.model_provider, job.provider, job.model_vendor, job.model)),
  );
  const idleState = deriveIdleState(status, idleSec, first(job.idle_state, job.idleState));
  const loopWarningReason = asString(
    first(job.loop_warning_reason, job.loopWarningReason, job.loop_reason),
  );
  const hasTopLevelTelemetry = [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_tokens",
    "output_tokens",
    "net_new_input_tokens",
    "total_tokens",
  ].some((key) => job[key] !== undefined);
  const telemetry =
    normalizeTelemetry(first(job.telemetry, job.usage)) ??
    (hasTopLevelTelemetry ? normalizeTelemetry(job) : null);
  const verification = normalizeVerification(first(job.verification, job.verification_gate));
  const summary = asString(first(job.summary, job.last_message, job.message, job.summary_preview));
  const changed = parseChangedFilesFromDiff(job);
  return {
    id,
    parentJobId: asString(first(job.parent_job_id, job.parent_id)),
    rootJobId: asString(job.root_job_id),
    dependsOn,
    attemptCount: asNumber(first(job.attempt_count, job.attemptCount)),
    taskTitle: asString(first(job.task_title, job.title)),
    batchId: asString(first(job.batch_id, job.batch, job.group_id), t("main.tempTask")),
    projectRoot,
    projectName,
    executor,
    role: asString(first(job.role, job.agent_role), "implementer"),
    mode: asString(first(job.mode, job.execution_mode)),
    status,
    stage,
    orbState: deriveOrbState(job, status, stage, idleState),
    vendor,
    modelProvider,
    modelLabel: resolveModelLabel(job, modelProvider),
    statusText: asString(first(job.orb_status_text, job.orbStatusText)),
    phase: inferPhase(job),
    activityLabel: defaultActivity(job, stage),
    stageProgress: Math.min(4, Math.max(1, asNumber(first(job.stage_progress, job.stageProgress)) ?? 1)),
    lastActivityAt: timestamp(first(job.last_activity_at, job.updated_at, job.finished_at, createdAt)),
    idleSec,
    idleState,
    prompt: asString(first(job.prompt, job.task, job.description)),
    summary,
    effectiveCwd,
    originalCwd,
    assignmentReason: asString(first(job.assignment_reason, job.reason, job.routing_reason)),
    createdAt,
    startedAt: timestamp(first(job.started_at, job.started)),
    finishedAt: timestamp(first(job.finished_at, job.finished, job.ended_at)),
    elapsedSec: asNumber(first(job.elapsed_sec, job.elapsed, job.duration_sec)),
    currentStep,
    steps,
    changedFiles: changed.files,
    diffStat: changed.diffStat,
    originConversationId: asString(first(job.origin_conversation_id, job.originConversationId)) || null,
    wakeDeferredAt: asNumber(first(job.wake_deferred_at, job.wakeDeferredAt)),
    worktree,
    worktreeStatus: asString(first(job.worktree_status, worktree?.status), "none"),
    timeoutSec: asNumber(first(job.timeout_sec, job.timeout)),
    timeoutReason: asString(job.timeout_reason).toLowerCase(),
    exitCode: asNumber(job.exit_code),
    sessionId: asString(first(job.session_id, job.thread_id)),
    model: asString(first(job.model, job.model_name)),
    telemetry,
    loopHealth: normalizeLoopHealth(first(job.loop_health, job.loopHealth), loopWarningReason),
    loopWarningReason,
    verification,
    logs: normalizeLogs(job),
    raw: job,
  };
}

export function resolveModelLabel(job: Json, provider: string): string {
  const raw = asString(first(job.resolved_model, job.model, job.model_name)).trim();
  if (raw) return raw;
  const defaults: Record<string, string> = {
    deepseek: "deepseek-v4.1",
    google: "gemini",
    openai: "gpt",
    anthropic: "claude",
  };
  return defaults[provider] || "default";
}

export function deriveOrbState(job: Json, status: string, stage: OrbStage, idleState: IdleState): OrbState {
  const explicit = normalizeOrbState(asString(first(job.orb_state, job.orbState)));
  if (explicit) return explicit;
  const normalized = status.toLowerCase();
  if (normalized === "queued" || normalized === "pending" || normalized === "starting" || normalized === "created") {
    return "queued";
  }
  const kind = statusKind(status);
  if (kind === "issues") {
    return /timeout|timed_out|time_out/.test(normalized) ? "stalled" : "failed";
  }
  if (kind === "done") return "completed";
  if (kind === "other") return "queued";
  if (idleState === "stalled") return "stalled";
  if (idleState === "warn") return "slow_warn";
  if (stage === "verifying") return "verifying";
  if (stage === "thinking" || stage === "preparing") return "thinking";
  if (stage === "working") return "executing";
  const role = asString(job.role).toLowerCase();
  if (role === "explorer" || role === "reviewer") return "thinking";
  return "executing";
}
