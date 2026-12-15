// Job metadata and stdout telemetry scanning collaborator.

import * as fs from "node:fs";
import * as path from "node:path";
import * as stream_parser from "../../telemetry/stream_parser";
import { Dict } from "./types";
import {
  epoch,
  isDir,
  isFile,
  isRecord,
  sameSignature,
  sortedEntries,
  statSignature,
  text,
} from "./helpers";
import { ContextMonitorState } from "./state";

/**
 * Reads job directories under `<stateDir>/jobs` with mtime/size invalidation.
 * Depends only on shared state, so it can be constructed and exercised on its
 * own.
 */
export class JobTelemetryMonitor {
  constructor(readonly state: ContextMonitorState) {}

  readJsonCached(target: string): Dict | null {
    const signature = statSignature(target);
    if (!signature) {
      this.state._jobMetaCache.delete(target);
      return null;
    }
    const cached = this.state._jobMetaCache.get(target);
    if (cached && sameSignature(cached.signature, signature)) {
      return cached.data;
    }
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(target, "utf8"));
    } catch {
      return null;
    }
    if (!isRecord(data)) {
      return null;
    }
    this.state._jobMetaCache.set(target, { signature, data });
    return data;
  }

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

  scanJobsDir(jobsDir: string): Dict[] {
    if (!isDir(jobsDir)) {
      return [];
    }
    const jobs: Dict[] = [];
    for (const jobName of sortedEntries(jobsDir, (entry) => isDir(path.join(jobsDir, entry)))) {
      const jobDir = path.join(jobsDir, jobName);
      let metaPath = path.join(jobDir, "meta.json");
      if (!isFile(metaPath)) {
        metaPath = path.join(jobDir, "job.json");
      }
      const meta = this.readJsonCached(metaPath);
      if (!meta || Object.keys(meta).length === 0) {
        continue;
      }
      const executor = text(meta.executor) || path.basename(path.dirname(metaPath)).split("-")[0];
      const created = epoch(meta.created_at);
      const started = epoch(meta.started_at);
      const startEpoch = started !== null ? started : created;
      const stdoutPath = text(meta.stdout_path) || path.join(jobDir, "stdout.log");
      const resolvedModel =
        text(meta.resolved_model) ||
        text(meta.model) ||
        text(meta.requested_model) ||
        stream_parser.extractModel(stdoutPath, executor) ||
        (executor === "agy"
          ? stream_parser.extractAgyTranscriptModel(text(meta.session_id) || null, {
              antigravityDirs:
                this.state.supportsContextTelemetry && this.state.antigravityDir
                  ? [this.state.antigravityDir]
                  : undefined,
            })
          : executor === "dsh"
            ? stream_parser.extractDshProfileModel({ jobDir })
            : null) ||
        "";
      jobs.push({
        job_id: text(meta.job_id) || jobName,
        executor,
        model: resolvedModel,
        project_root: text(meta.project_root) || null,
        project_name: text(meta.project_name),
        origin_conversation_id: text(meta.origin_conversation_id) || null,
        status: text(meta.status),
        start_epoch: startEpoch,
        telemetry: this.jobTelemetry(jobDir, meta, executor),
      });
    }
    return jobs;
  }

  scanJobs(): Dict[] {
    return this.scanJobsDir(path.join(this.state.stateDir, "jobs"));
  }
}
