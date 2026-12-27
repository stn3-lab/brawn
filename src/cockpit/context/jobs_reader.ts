// Job metadata and stdout telemetry scanning collaborator.

import * as path from "node:path";
import { listJobRows } from "../../shared/state_db";
import {
  extractAgyTranscriptModel,
  extractDshProfileModel,
  extractModel,
} from "../../telemetry/parsers/model";
import { Dict } from "./types";
import {
  epoch,
  isRecord,
  sameSignature,
  statSignature,
  text,
} from "./helpers";
import { ContextMonitorState, PreloadedJobMetaEntry } from "./state";

/**
 * Reads job metadata from `<stateDir>/brawn.db` and caches stdout telemetry.
 * Depends only on shared state, so it can be constructed and exercised on its
 * own.
 */
export class JobTelemetryMonitor {
  constructor(readonly state: ContextMonitorState) {}

  jobTelemetry(jobDir: string, meta: Dict, executor: string): Dict {
    const tele = meta.telemetry;
    if (isRecord(tele)) {
      return tele;
    }
    const stdout = meta.stdout_path || path.join(jobDir, "stdout.log");
    const target = String(stdout);
    const signature = statSignature(target);
    if (!signature) {
      return {};
    }
    const cached = this.state._stdoutCache.get(target);
    if (cached && sameSignature(cached.signature, signature)) {
      return cached.telemetry;
    }
    let telemetryData: Dict = {};
    try {
      const analysis = this.state._analyzeStdout(target, executor || null);
      telemetryData = analysis.telemetry || {};
    } catch {
      telemetryData = {};
    }
    this.state._stdoutCache.set(target, { signature, telemetry: telemetryData });
    return telemetryData;
  }

  private rowFromMeta(meta: Dict, jobDir: string, fallbackId: string): Dict {
    const executor =
      text(meta.executor) || path.basename(jobDir).split("-")[0];
    const created = epoch(meta.created_at);
    const started = epoch(meta.started_at);
    const startEpoch = started !== null ? started : created;
    const stdoutPath = text(meta.stdout_path) || path.join(jobDir, "stdout.log");
    const resolvedModel =
      text(meta.resolved_model) ||
      text(meta.model) ||
      text(meta.requested_model) ||
      extractModel(stdoutPath, executor) ||
      (executor === "agy"
        ? extractAgyTranscriptModel(text(meta.session_id) || null, {
            antigravityDirs:
              this.state.supportsContextTelemetry && this.state.antigravityDir
                ? [this.state.antigravityDir]
                : undefined,
          })
        : executor === "dsh"
          ? extractDshProfileModel({ jobDir })
          : null) ||
      "";
    const worktreeRoot =
      isRecord(meta.worktree) ? text(meta.worktree.worktree_root) || null : null;
    return {
      job_id: text(meta.job_id) || fallbackId,
      executor,
      model: resolvedModel,
      project_root: text(meta.project_root) || null,
      project_name: text(meta.project_name),
      effective_cwd: text(meta.effective_cwd) || null,
      worktree_root: worktreeRoot,
      session_id: text(meta.session_id) || null,
      origin_conversation_id: text(meta.origin_conversation_id) || null,
      origin_host: text(meta.origin_host) || null,
      status: text(meta.status),
      start_epoch: startEpoch,
      telemetry: this.jobTelemetry(jobDir, meta, executor),
    };
  }

  scanJobsDir(jobsDir: string): Dict[] {
    const stateDir = path.dirname(jobsDir);
    const jobs: Dict[] = [];
    for (const row of listJobRows(stateDir)) {
      if (Object.keys(row.meta).length === 0) continue;
      jobs.push(this.rowFromMeta(row.meta, path.join(jobsDir, row.job_id), row.job_id));
    }
    return jobs;
  }

  /**
   * Build monitor rows from JobManager-loaded metas without rescanning or
   * populating a duplicate `_jobMetaCache`. Standalone callers still use `scanJobs()`.
   */
  scanMetas(metas: Array<Dict | PreloadedJobMetaEntry>): Dict[] {
    if (this.state._jobMetaCache.size > 0) {
      this.state._jobMetaCache.clear();
    }
    const rows: Dict[] = [];
    for (const item of metas) {
      const entry =
        isRecord(item) && isRecord(item.meta)
          ? (item as PreloadedJobMetaEntry)
          : null;
      const meta = entry ? entry.meta : (item as Dict);
      if (!isRecord(meta) || Object.keys(meta).length === 0) {
        continue;
      }
      const stdout = text(meta.stdout_path);
      const jobDir =
        entry?.jobDir ??
        (stdout
          ? path.dirname(stdout)
          : path.join(this.state.stateDir, "jobs", text(meta.job_id)));
      rows.push({ meta, jobDir, jobName: entry?.jobName ?? (path.basename(jobDir) || text(meta.job_id)) });
    }
    rows.sort((a, b) => (a.jobName < b.jobName ? -1 : a.jobName > b.jobName ? 1 : 0));
    return rows.map(({ meta, jobDir, jobName }) => this.rowFromMeta(meta, jobDir, jobName));
  }

  scanJobs(): Dict[] {
    if (this.state.jobManager?.loadCockpitMetaSnapshot) {
      return this.scanMetas(this.state.jobManager.loadCockpitMetaSnapshot().monitorMetas);
    }
    return this.scanJobsDir(path.join(this.state.stateDir, "jobs"));
  }
}
