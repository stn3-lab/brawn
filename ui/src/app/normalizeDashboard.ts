/**
 * Dashboard-shaped payload normalization (batches, projects, capabilities).
 */

import { deriveHealthSummary, normalizeGranularity, normalizeHealthSummary, normalizeJob, normalizeSurface } from "./normalize";
import { asArray, asNumber, asRecord, asString, basename, first, timestamp } from "./shell";
import type { ActiveProject, BatchInfo, DashboardState, ExecutorCapabilities, Job, ProjectInfo } from "../model";
import { t } from "../i18n";
import { jobTitle, statusKind } from "../labels";

export function collectJobCandidates(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const data = asRecord(value);
  const direct = first(data.jobs, data.tasks, data.subtasks, data.items, data.jobs_list);
  if (Array.isArray(direct)) return direct;
  const batches = asArray(first(data.batches, data.groups));
  if (!batches.length) {
    return first(data.job_id, data.id, data.task_id, data.subtask_id) ? [data] : [];
  }
  return batches.flatMap((batch) => {
    const record = asRecord(batch);
    const batchId = asString(first(record.batch_id, record.id, record.name));
    return asArray(first(record.jobs, record.tasks, record.subtasks, record.items)).map((job) => {
      const candidate = asRecord(job);
      return { ...candidate, batch_id: first(candidate.batch_id, candidate.batch, batchId) };
    });
  });
}

export function normalizeBatches(value: unknown, jobs: readonly Job[]): BatchInfo[] {
  const jobsById = new Map(jobs.map((job) => [job.id, job]));
  const fromServer = asArray(value)
    .map((entry) => {
      const batch = asRecord(entry);
      const id = asString(first(batch.batch_id, batch.id, batch.name));
      if (!id) return null;
      const jobIds = asArray(batch.job_ids).map((jobId) => asString(jobId));
      const related = jobIds.map((jobId) => jobsById.get(jobId)).filter((job): job is Job => Boolean(job));
      return {
        id,
        title: asString(first(batch.title, batch.name), "") || deriveBatchTitle(id, related),
        projectRoot: asString(first(batch.project_root, related[0]?.projectRoot)),
        running: asNumber(batch.running) ?? related.filter((job) => statusKind(job.status) === "running").length,
        completed: asNumber(batch.completed) ?? related.filter((job) => statusKind(job.status) === "done").length,
        failed: asNumber(batch.failed) ?? related.filter((job) => statusKind(job.status) === "issues").length,
        createdAt: timestamp(batch.created_at),
        updatedAt: timestamp(batch.updated_at),
      };
    })
    .filter((batch): batch is BatchInfo => batch !== null);
  if (fromServer.length) return fromServer;
  return deriveBatches(jobs);
}

export function deriveBatchTitle(id: string, batchJobs: readonly Job[]): string {
  const titled = batchJobs
    .map(jobTitle)
    .find((title) => title && title !== t("main.defaultRole"));
  return titled || id;
}

export function deriveBatches(jobs: readonly Job[]): BatchInfo[] {
  const grouped = new Map<string, Job[]>();
  for (const job of jobs) grouped.set(job.batchId, [...(grouped.get(job.batchId) ?? []), job]);
  return [...grouped.entries()].map(([id, batchJobs]) => ({
    id,
    title: deriveBatchTitle(id, batchJobs),
    projectRoot: batchJobs[0]?.projectRoot ?? "",
    running: batchJobs.filter((job) => statusKind(job.status) === "running").length,
    completed: batchJobs.filter((job) => statusKind(job.status) === "done").length,
    failed: batchJobs.filter((job) => statusKind(job.status) === "issues").length,
    createdAt: Math.min(...batchJobs.map((job) => job.createdAt ?? Number.POSITIVE_INFINITY)),
    updatedAt: Math.max(...batchJobs.map((job) => job.lastActivityAt ?? job.createdAt ?? 0)),
  }));
}

export function normalizeProjects(value: unknown, jobs: readonly Job[]): ProjectInfo[] {
  const projects = new Map<string, ProjectInfo>();
  for (const entry of asArray(value)) {
    const project = asRecord(entry);
    const projectRoot = asString(first(project.project_root, project.root, project.path));
    if (!projectRoot) continue;
    projects.set(projectRoot, {
      projectRoot,
      projectName: asString(
      first(project.project_name, project.name),
      basename(projectRoot) || t("main.currentProject"),
    ),
      running: asNumber(project.running) ?? 0,
      total: asNumber(project.total) ?? 0,
      updatedAt: timestamp(project.updated_at),
    });
  }
  return projects.size ? [...projects.values()] : deriveProjects(jobs);
}

export function deriveProjects(jobs: readonly Job[]): ProjectInfo[] {
  const grouped = new Map<string, Job[]>();
  for (const job of jobs) {
    if (!job.projectRoot) continue;
    grouped.set(job.projectRoot, [...(grouped.get(job.projectRoot) ?? []), job]);
  }
  return [...grouped.entries()].map(([projectRoot, projectJobs]) => ({
    projectRoot,
    projectName:
      projectJobs[0]?.projectName || basename(projectRoot) || t("main.currentProject"),
    running: projectJobs.filter((job) => statusKind(job.status) === "running").length,
    total: projectJobs.length,
    updatedAt: Math.max(...projectJobs.map((job) => job.lastActivityAt ?? job.createdAt ?? 0)),
  }));
}

export function normalizeActiveProject(value: unknown): ActiveProject {
  const active = asRecord(value);
  return {
    projectRoot: asString(active.project_root) || null,
    projectName: asString(active.project_name) || null,
  };
}

export function normalizeCapabilities(value: unknown): ExecutorCapabilities | null {
  const data = asRecord(value);
  if (Object.keys(data).length === 0) return null;
  return {
    dsh: data.dsh === true,
    claude: data.claude === true,
    codex: data.codex === true,
    agy: data.agy === true,
    agentapi: data.agentapi === true,
  };
}

export function normalizeDashboard(value: unknown): DashboardState {
  const data = asRecord(value);
  const nested = asRecord(first(data.dashboard, data.state, data.data));
  const joined = Object.keys(nested).length ? { ...data, ...nested } : data;
  const jobs = collectJobCandidates(joined)
    .map(normalizeJob)
    .filter((job): job is Job => job !== null);
  const selectedJobId = asString(first(joined.selected_job_id, joined.selectedJobId, joined.focus_job_id));
  const detailValue = first(joined.selected_job_detail, joined.selectedJobDetail, joined.selected_details);
  const detailRecord = asRecord(detailValue);
  if (
    Object.keys(detailRecord).length &&
    !first(detailRecord.job_id, detailRecord.id) &&
    selectedJobId
  ) {
    detailRecord.job_id = selectedJobId;
  }
  const selectedJobDetail = normalizeJob(detailValue);
  if (selectedJobDetail) {
    const base = jobs.find((job) => job.id === selectedJobDetail.id);
    if (base) {
      if (!base.telemetry?.hasData && selectedJobDetail.telemetry?.hasData) {
        base.telemetry = selectedJobDetail.telemetry;
      }
      if (!base.verification && selectedJobDetail.verification) {
        base.verification = selectedJobDetail.verification;
      }
      if (base.loopHealth === "ok" && selectedJobDetail.loopHealth !== "ok") {
        base.loopHealth = selectedJobDetail.loopHealth;
        base.loopWarningReason = selectedJobDetail.loopWarningReason;
      }
      if (!base.summary && selectedJobDetail.summary) base.summary = selectedJobDetail.summary;
      if (!base.changedFiles.length && selectedJobDetail.changedFiles.length) {
        base.changedFiles = selectedJobDetail.changedFiles;
      }
      if (selectedJobDetail.logs.stdout.length || selectedJobDetail.logs.stderr.length) {
        base.logs = selectedJobDetail.logs;
      }
    }
  }
  const explicitHealth = normalizeHealthSummary(
    first(joined.health_summary, joined.healthSummary),
  );
  return {
    jobs,
    batches: normalizeBatches(first(joined.batches, joined.groups), jobs).sort(
      (left, right) => (right.updatedAt ?? right.createdAt ?? 0) - (left.updatedAt ?? left.createdAt ?? 0),
    ),
    projects: normalizeProjects(joined.projects, jobs),
    activeProject: normalizeActiveProject(joined.active_project),
    capabilities: normalizeCapabilities(joined.capabilities),
    focusBatchId: asString(joined.focus_batch_id),
    batchScope: asString(joined.batch_scope) === "all" ? "all" : "current",
    healthSummary: explicitHealth ?? deriveHealthSummary(jobs),
    projectHealthSummary: normalizeHealthSummary(
      first(joined.project_health_summary, joined.projectHealthSummary),
    ),
    // Brawn dashboards only ever render the inline or side-panel surfaces.
    surface: (() => {
      const surface = normalizeSurface(first(joined.surface, data.surface));
      return surface === "side_panel" || surface === "inline" ? surface : null;
    })(),
    granularity: normalizeGranularity(
      first(joined.delegation_granularity, joined.delegationGranularity, joined.granularity),
    ),
    selectedJobDetail,
    selectedJobId,
  };
}
