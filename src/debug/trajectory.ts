// Trajectory snapshot/detail payloads, executor refs and paged timeline projection.
//
// Isolated under `src/debug/` so core Cockpit/Daemon orchestration never pays
// for or fails on trajectory projection, on-disk projection caches, or
// undocumented AGY SQLite/protobuf timing reads.

import * as fs from "node:fs";
import * as path from "node:path";
import type {
  TrajectoryConversationRef,
  TrajectoryExecutorDetail,
  TrajectoryPayload,
  TrajectoryStats,
  TrajectoryStep,
  TrajectoryStepDetail,
  TrajectoryToolCallDetail,
  TrajectoryTurn,
} from "../../shared/contracts/trajectory";
import { atomicWriteText } from "../shared/utils";
import * as stream_parser from "../telemetry/stream_parser";
import { Dict, MAX_CONVERSATIONS } from "../cockpit/context/types";
import {
  asInt,
  epoch,
  isDir,
  isFile,
  isRecord,
  iso,
  projectMatches,
  rate,
  snippet,
  sortedEntries,
  text,
} from "../cockpit/context/helpers";
import type { ContextMonitorCache } from "../cockpit/context/cache";
import type { JobTelemetryMonitor } from "../cockpit/context/jobs_reader";
import type { TranscriptMonitor } from "../cockpit/context/transcript_reader";
import type { ContextMonitorState } from "../cockpit/context/state";
import type { ContextMonitor } from "../cockpit/context/monitor";
import { selectActive } from "../cockpit/context/conversation_select";
import { beginTiming, finishTiming, measureTiming } from "../cockpit/context/timing";
import {
  type AgyTimingTable,
  conversationTimingSignature,
  readConversationTiming,
} from "./agy_timing";
import {
  TRAJECTORY_DEFAULT_LIMIT,
  TRAJECTORY_DETAIL_CHARS,
  TRAJECTORY_DETAIL_FIELD_CHARS,
  TRAJECTORY_MAX_LIMIT,
  type TrajectoryExecutorRef,
  trajectoryCallId,
  trajectoryCallParts,
  trajectoryResultText,
} from "./trajectory_rows";
import { emptyUsage, trajectoryStats } from "./trajectory_stats";
import { trajectoryTurns } from "./trajectory_turns";

export interface TrajectoryMonitorOptions {
  /** Test seam for native AGY step timing. */
  agyTiming?: (conversationId: string) => AgyTimingTable;
}

export interface TrajectorySnapshotOptions {
  conversationId?: string | null;
  conversation_id?: string | null;
  projectRoot?: string | null;
  project_root?: string | null;
  limit?: number;
  beforeStep?: number | null;
  before_step?: number | null;
}

interface TrajectoryDiskCacheEntry {
  key: string;
  turns: TrajectoryTurn[];
  stats: TrajectoryStats;
}

// -- public helpers ----------------------------------------------------

export function trajectoryConversationRefs(conversations: Dict[]): TrajectoryConversationRef[] {
  return conversations.slice(0, MAX_CONVERSATIONS).map((conversation) => ({
    id: text(conversation.id),
    title: text(conversation.title),
    project_name: text(conversation.project_name),
    updated_at: iso(conversation.updated_dt) ?? "",
    turns_count: asInt(conversation.turns_count),
  }));
}

export function countLines(target: string): number {
  try {
    const content = fs.readFileSync(target, "utf8");
    return content ? content.split(/\r?\n/).length - (content.endsWith("\n") ? 1 : 0) : 0;
  } catch {
    return 0;
  }
}

export function readLogTail(target: string, limit: number): string {
  try {
    const content = fs.readFileSync(target, "utf8");
    if (content.length <= limit) return content;
    return content.slice(content.length - limit);
  } catch {
    return "";
  }
}

export function readWholeLog(target: string): string {
  try {
    return fs.readFileSync(target, "utf8");
  } catch {
    return "";
  }
}

export function trajectoryPaginate(
  turns: TrajectoryTurn[],
  limit: number,
  beforeStep: number | null,
): { turns: TrajectoryTurn[]; returned: number } {
  const entries: Array<{ turn: TrajectoryTurn; step: TrajectoryStep }> = [];
  for (const turn of turns) {
    for (const step of turn.steps) {
      if (beforeStep !== null && step.step_index >= beforeStep) {
        continue;
      }
      entries.push({ turn, step });
    }
  }
  const selected = entries.slice(Math.max(0, entries.length - limit));
  const grouped = new Map<string, TrajectoryTurn>();
  for (const entry of selected) {
    let turn = grouped.get(entry.turn.id);
    if (!turn) {
      turn = { ...entry.turn, steps: [] };
      grouped.set(entry.turn.id, turn);
    }
    turn.steps.push(entry.step);
  }
  const paginated: TrajectoryTurn[] = [];
  for (const turn of turns) {
    const subset = grouped.get(turn.id);
    if (!subset || subset.steps.length === 0) {
      continue;
    }
    subset.step_count = subset.steps.length;
    // A step's `created_at` is its start. The turn must close on the last
    // measured end (or the source end when the step has no end boundary),
    // otherwise paging silently shortens every turn.
    const lastStep = subset.steps[subset.steps.length - 1];
    subset.ended_at = lastStep.ended_at || lastStep.created_at || turn.ended_at;
    subset.usage = emptyUsage();
    subset.llm_ms = 0;
    subset.tool_ms = 0;
    for (const step of subset.steps) {
      if (step.usage !== null) {
        subset.usage.input_tokens += step.usage.input_tokens;
        subset.usage.cache_read_tokens += step.usage.cache_read_tokens;
        subset.usage.output_tokens += step.usage.output_tokens;
        subset.usage.total_prompt_tokens += step.usage.total_prompt_tokens;
      }
      if (step.kind === "assistant" && step.duration_ms !== null) {
        subset.llm_ms += step.duration_ms;
      } else if (
        (step.kind === "tool" || step.kind === "subtool" || step.kind === "error") &&
        step.duration_ms !== null
      ) {
        subset.tool_ms += step.duration_ms;
      }
    }
    subset.usage.cache_hit_rate = rate(
      subset.usage.cache_read_tokens,
      subset.usage.total_prompt_tokens,
    );
    paginated.push(subset);
  }
  return { turns: paginated, returned: selected.length };
}

export function clipTrajectoryDetail(
  value: string,
  limit: number,
): { text: string; truncated: boolean } {
  if (value.length <= limit) {
    return { text: value, truncated: false };
  }
  return { text: value.slice(0, Math.max(0, limit)), truncated: true };
}

export class TrajectoryMonitor {
  private readonly agyTimingReader: ((conversationId: string) => AgyTimingTable) | null;
  private readonly diskCacheDir: string;
  private readonly diskCache = new Map<string, TrajectoryDiskCacheEntry>();
  private readonly projectionCache = new WeakMap<Dict, TrajectoryDiskCacheEntry>();

  constructor(
    readonly state: ContextMonitorState,
    readonly jobs: JobTelemetryMonitor,
    readonly transcript: TranscriptMonitor,
    readonly cache: ContextMonitorCache,
    options: TrajectoryMonitorOptions = {},
  ) {
    this.agyTimingReader = options.agyTiming ?? null;
    this.diskCacheDir = path.join(this.state.stateDir, "trajectory-cache");
  }

  private timingSignatureFor(conversationId: string): string {
    if (!conversationId) return "missing";
    if (this.agyTimingReader !== null) {
      try {
        return this.agyTimingReader(conversationId)?.signature ?? "custom";
      } catch {
        return "error";
      }
    }
    return measureTiming("stat_sqlite_signature", () =>
      conversationTimingSignature(this.state.antigravityDir, conversationId),
    );
  }

  private readTimingFor(conversationId: string): AgyTimingTable | null {
    if (!conversationId) return null;
    return measureTiming("read_sqlite", () =>
      readConversationTiming(
        this.state.antigravityDir,
        conversationId,
        this.agyTimingReader,
      ),
    );
  }

  private projectionCacheKey(conversation: Dict): string | null {
    const transcriptSig = text(conversation._transcriptSignature);
    const id = text(conversation.id);
    if (!transcriptSig || !id) return null;
    return `${transcriptSig}:${this.timingSignatureFor(id)}`;
  }

  private trajectoryDiskCachePath(conversation: Dict): string | null {
    const id = text(conversation.id);
    if (!id) return null;
    return path.join(
      this.diskCacheDir,
      `${id.replace(/[^\w.-]/g, "_")}.json`,
    );
  }

  private readTrajectoryDiskCache(
    conversation: Dict,
    key: string | null,
  ): { turns: TrajectoryTurn[]; stats: TrajectoryStats } | null {
    const target = this.trajectoryDiskCachePath(conversation);
    if (!key || target === null) return null;
    try {
      const cached = this.diskCache.get(target);
      if (cached && cached.key === key) {
        return { turns: cached.turns, stats: cached.stats };
      }
      const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as Dict;
      if (parsed.v !== 2 || parsed.key !== key || !Array.isArray(parsed.turns)) {
        return null;
      }
      const entry: TrajectoryDiskCacheEntry = {
        key,
        turns: parsed.turns as TrajectoryTurn[],
        stats: parsed.stats as TrajectoryStats,
      };
      this.diskCache.set(target, entry);
      return { turns: entry.turns, stats: entry.stats };
    } catch {
      return null;
    }
  }

  private writeTrajectoryDiskCache(
    conversation: Dict,
    key: string | null,
    projection: { turns: TrajectoryTurn[]; stats: TrajectoryStats },
  ): void {
    const target = this.trajectoryDiskCachePath(conversation);
    if (!key || target === null) return;
    try {
      fs.mkdirSync(this.diskCacheDir, { recursive: true });
      // Compact JSON: this is a private cache, not user-facing state, and the
      // pretty printer roughly doubles the size of a large projection.
      atomicWriteText(target, `${JSON.stringify({ v: 2, key, ...projection })}\n`);
      this.diskCache.set(target, { key, ...projection });
      this.pruneTrajectoryDiskCache();
    } catch {
      // Cache writes are best-effort; a full or read-only state dir must not
      // break the trajectory tab.
    }
  }

  /** Keep the cache bounded; the newest files survive. */
  private pruneTrajectoryDiskCache(): void {
    const limit = 24;
    try {
      const entries = fs
        .readdirSync(this.diskCacheDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => {
          const file = path.join(this.diskCacheDir, entry.name);
          try {
            return { file, mtimeMs: fs.statSync(file).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((entry): entry is { file: string; mtimeMs: number } => entry !== null)
        .sort((left, right) => right.mtimeMs - left.mtimeMs);
      for (const entry of entries.slice(limit)) {
        try {
          fs.unlinkSync(entry.file);
          this.diskCache.delete(entry.file);
        } catch {
          // best effort
        }
      }
    } catch {
      // best effort
    }
  }

  /**
   * Lazily project one conversation into turns plus whole-conversation stats.
   *
   * Native AGY SQLite timing is only read here on demand and wrapped in
   * `try/catch` so any protobuf/SQLite failure degrades cleanly to transcript
   * timestamps without ever affecting core Cockpit state.
   */
  private trajectoryProjection(
    conversation: Dict,
  ): { turns: TrajectoryTurn[]; stats: TrajectoryStats } {
    const key = this.projectionCacheKey(conversation);
    const cached = this.projectionCache.get(conversation);
    if (cached !== undefined && (key === null || cached.key === key)) {
      return { turns: cached.turns, stats: cached.stats };
    }
    const projection =
      this.readTrajectoryDiskCache(conversation, key)
      ?? (() => {
        const timing = this.readTimingFor(text(conversation.id));
        const turns = trajectoryTurns(
          Array.isArray(conversation.steps) ? (conversation.steps as Dict[]) : [],
          timing,
        );
        return { turns, stats: trajectoryStats(turns) };
      })();
    if (key !== null) {
      this.projectionCache.set(conversation, { key, ...projection });
    }
    this.writeTrajectoryDiskCache(conversation, key, projection);
    return projection;
  }

  /**
   * Local executor jobs are the second half of the loop: the AGY transcript
   * says what the product agent decided, job stdout/stderr says what the
   * worker actually did. Keep the list shallow; full logs load on demand.
   */
  trajectoryExecutors(projectRoot: string | null): TrajectoryExecutorRef[] {
    const jobsDir = path.join(this.state.stateDir, "jobs");
    if (!isDir(jobsDir)) {
      return [];
    }
    const out: TrajectoryExecutorRef[] = [];
    const names = sortedEntries(jobsDir, (entry) => isDir(path.join(jobsDir, entry))).reverse();
    for (const name of names) {
      if (out.length >= 40) break;
      const jobDir = path.join(jobsDir, name);
      let metaPath = path.join(jobDir, "meta.json");
      if (!isFile(metaPath)) metaPath = path.join(jobDir, "job.json");
      const meta = this.jobs.readJsonCached(metaPath);
      if (!meta || Object.keys(meta).length === 0) continue;
      const jobRoot = text(meta.project_root) || null;
      if (
        projectRoot &&
        projectRoot !== "__all__" &&
        !projectMatches(jobRoot, projectRoot)
      ) {
        continue;
      }
      const telemetry = this.jobs.jobTelemetry(jobDir, meta, text(meta.executor));
      const stdoutPath = text(meta.stdout_path) || path.join(jobDir, "stdout.log");
      const stderrPath = text(meta.stderr_path) || path.join(jobDir, "stderr.log");
      const stdout = readLogTail(stdoutPath, 4_000);
      const stderr = readLogTail(stderrPath, 2_000);
      const created = epoch(meta.created_at);
      const finished = epoch(meta.finished_at);
      const duration =
        created !== null && finished !== null
          ? Math.max(0, Math.round((finished - created) * 1000))
          : null;
      const events = stdout
        .split(/\r?\n/)
        .filter((line) => line.trim().startsWith("{"))
        .length;
      const executor = text(meta.executor) || name.split("-")[0];
      const resolvedModel =
        text(meta.resolved_model) ||
        text(meta.model) ||
        stream_parser.extractModel(stdoutPath, executor) ||
        (executor === "agy"
          ? stream_parser.extractAgyTranscriptModel(text(meta.session_id) || null, {
              antigravityDirs: this.state.antigravityDir
                ? [this.state.antigravityDir]
                : undefined,
            })
          : executor === "dsh"
            ? stream_parser.extractDshProfileModel({ jobDir })
            : null) ||
        "";
      out.push({
        job_id: text(meta.job_id) || name,
        title: text(meta.task_title) || text(meta.title) || name,
        executor,
        model: resolvedModel,
        status: text(meta.status),
        project_name: text(meta.project_name) || (jobRoot ? path.basename(jobRoot) : ""),
        project_root: jobRoot,
        created_at: created !== null ? iso(new Date(created * 1000)) ?? "" : "",
        finished_at: finished !== null ? iso(new Date(finished * 1000)) ?? "" : "",
        duration_ms: duration,
        exit_code: typeof meta.exit_code === "number" ? meta.exit_code : null,
        input_tokens: asInt(telemetry.input_tokens),
        cache_read_tokens:
          asInt(telemetry.cached_input_tokens) || asInt(telemetry.cache_read_tokens),
        cache_creation_tokens: asInt(telemetry.cache_creation_tokens),
        output_tokens: asInt(telemetry.output_tokens),
        total_tokens:
          asInt(telemetry.total_tokens) ||
          asInt(telemetry.input_tokens) +
            asInt(telemetry.output_tokens) +
            asInt(telemetry.cached_input_tokens),
        stdout_preview: snippet(stdout, 180),
        stderr_preview: snippet(stderr, 160),
        stdout_lines: stdout ? countLines(stdoutPath) : 0,
        stderr_lines: stderr ? countLines(stderrPath) : 0,
        event_count: events,
      });
    }
    return out;
  }

  trajectoryExecutorDetail(
    jobId: string,
    maxChars = TRAJECTORY_DETAIL_CHARS,
  ): TrajectoryExecutorDetail | null {
    const jobsDir = path.join(this.state.stateDir, "jobs");
    const jobDir = path.join(jobsDir, jobId);
    if (!jobId || !isDir(jobDir)) return null;
    let metaPath = path.join(jobDir, "meta.json");
    if (!isFile(metaPath)) metaPath = path.join(jobDir, "job.json");
    const meta = this.jobs.readJsonCached(metaPath);
    if (!meta) return null;
    const limit = Math.max(1_000, Math.min(maxChars, TRAJECTORY_DETAIL_CHARS * 2));
    const stdoutPath = text(meta.stdout_path) || path.join(jobDir, "stdout.log");
    const stderrPath = text(meta.stderr_path) || path.join(jobDir, "stderr.log");
    const stdout = clipTrajectoryDetail(
      readWholeLog(stdoutPath),
      limit,
    );
    const stderr = clipTrajectoryDetail(
      readWholeLog(stderrPath),
      limit,
    );
    return {
      surface: "trajectory_executor",
      job_id: jobId,
      stdout: stdout.text,
      stderr: stderr.text,
      truncated: stdout.truncated || stderr.truncated,
    };
  }

  /**
   * DSH-shaped trajectory projection over the AGY transcript.
   *
   * `stats` always folds the whole conversation so paging never changes the
   * numbers. `turns` is the paged slice used for rendering.
   */
  trajectorySnapshot(
    options: TrajectorySnapshotOptions = {},
  ): TrajectoryPayload {
    const timing = beginTiming("trajectory_snapshot");
    try {
      return this.trajectorySnapshotInternal(options);
    } finally {
      finishTiming(timing);
    }
  }

  private trajectorySnapshotInternal(
    options: TrajectorySnapshotOptions = {},
  ): TrajectoryPayload {
    const conversationId = options.conversationId ?? options.conversation_id ?? null;
    const projectRoot = options.projectRoot ?? options.project_root ?? null;
    const requestedLimit = Math.trunc(Number(options.limit ?? TRAJECTORY_DEFAULT_LIMIT));
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(TRAJECTORY_MAX_LIMIT, Math.max(1, requestedLimit))
      : TRAJECTORY_DEFAULT_LIMIT;
    const rawBefore = options.beforeStep ?? options.before_step ?? null;
    const beforeStep =
      rawBefore === null || rawBefore === undefined || !Number.isFinite(Number(rawBefore))
        ? null
        : Math.trunc(Number(rawBefore));

    const now = this.state._clock();
    const jobs = measureTiming("scan_jobs", () => this.jobs.scanJobs());
    const conversations = measureTiming("scan_conversations", () =>
      this.cache.scanConversations(this.transcript.jobRoots(jobs), jobs),
    );
    const active = measureTiming("select_active", () =>
      selectActive(conversations, conversationId, projectRoot, now),
    );
    if (active === null) {
      return {
        surface: "trajectory",
        generated_at: iso(now)!,
        conversation_id: null,
        title: "",
        project_name: "",
        project_root: null,
        model: "",
        total_steps: 0,
        returned_steps: 0,
        truncated: false,
        turns: [],
        stats: trajectoryStats([]),
        conversations: trajectoryConversationRefs(conversations),
        executors: measureTiming("executors", () =>
          this.trajectoryExecutors(projectRoot),
        ),
      };
    }

    const { turns, stats } = measureTiming("project_trajectory", () =>
      this.trajectoryProjection(active),
    );
    const totalSteps = turns.reduce((total, turn) => total + turn.steps.length, 0);
    const paged = measureTiming("paginate", () =>
      trajectoryPaginate(turns, limit, beforeStep),
    );
    return {
      surface: "trajectory",
      generated_at: iso(now)!,
      conversation_id: text(active.id),
      title: text(active.title),
      project_name: text(active.project_name),
      project_root: active.project_root ? text(active.project_root) : null,
      model: text(active.model),
      total_steps: totalSteps,
      returned_steps: paged.returned,
      truncated: paged.returned < totalSteps,
      turns: paged.turns,
      stats,
      conversations: trajectoryConversationRefs(conversations),
      executors: measureTiming("executors", () =>
        this.trajectoryExecutors(active.project_root ? text(active.project_root) : projectRoot),
      ),
    };
  }

  /**
   * Full text, thinking, tool arguments and adjacent tool results for one row.
   * Kept out of the list payload so the main session never pays for it.
   */
  trajectoryStepDetail(
    conversationId: string,
    stepIndex: number,
    maxChars = TRAJECTORY_DETAIL_CHARS,
  ): TrajectoryStepDetail | null {
    const jobs = this.jobs.scanJobs();
    const conversations = this.cache.scanConversations(
      this.transcript.jobRoots(jobs),
      jobs,
    );
    const conversation = conversations.find((entry) => text(entry.id) === conversationId);
    if (!conversation) {
      return null;
    }
    const rawSteps = conversation.steps as Dict[];
    const projected = this.trajectoryProjection(conversation).turns;
    let step: TrajectoryStep | null = null;
    for (const turn of projected) {
      step = turn.steps.find((entry) => entry.step_index === stepIndex) ?? null;
      if (step !== null) break;
    }
    if (step === null) {
      return null;
    }
    const kind = step.kind;
    const fieldLimit = Math.max(1_000, Math.min(maxChars, TRAJECTORY_DETAIL_FIELD_CHARS));
    const sourceIndex = step.source_step_index;
    // `source_step_index` is the transcript's own step id, not an array
    // offset: skipped or external rows make the two diverge. Looking up by
    // position here silently binds another row's args/result to the detail.
    const source =
      sourceIndex === null
        ? null
        : rawSteps.find((entry) => asInt(entry.step_index, Number.NaN) === sourceIndex) ?? null;
    const body = clipTrajectoryDetail(
      step.kind === "assistant" || step.kind === "user" || step.kind === "system" ||
      step.kind === "error" || step.kind === "compaction"
        ? text(source?.content) || text(source?.error)
        : step.preview,
      fieldLimit,
    );
    const thinking = clipTrajectoryDetail(
      text(source?.thinking),
      fieldLimit,
    );

    let resultRow: Dict | null = null;
    if (step.call_id !== null && step.call_index !== null && source !== null) {
      let cursor = rawSteps.indexOf(source) + 1;
      for (let resultIndex = 0; cursor < rawSteps.length && rawSteps[cursor].type === "GENERIC"; resultIndex += 1, cursor += 1) {
        if (resultIndex === step.call_index) {
          resultRow = rawSteps[cursor];
        }
      }
    }

    const toolCalls: TrajectoryToolCallDetail[] = [];
    if (step.tool_calls.length > 0 && source !== null) {
      const calls = Array.isArray(source.tool_calls) ? source.tool_calls : [];
      for (const callInfo of step.tool_calls) {
        const callIndex = step.call_index ?? calls.findIndex(
          (call: Dict, index: number) =>
            trajectoryCallId(source, call, index) === callInfo.call_id,
        );
        const call = calls[callIndex] ?? null;
        if (call === null) continue;
        const parts = trajectoryCallParts(call);
        const args = isRecord(call.args) ? call.args : {};
        const argsText = Object.keys(args).length ? JSON.stringify(args) : "";
        const clippedArgs = clipTrajectoryDetail(argsText, fieldLimit);
        const resultText =
          resultRow !== null
            ? trajectoryResultText(resultRow)
            : callInfo.result_preview;
        const clippedResult = clipTrajectoryDetail(resultText, fieldLimit);
        toolCalls.push({
          name: parts.name,
          server: parts.server,
          tool: parts.tool,
          args,
          args_text: clippedArgs.text,
          args_truncated: clippedArgs.truncated,
          result_text: clippedResult.text,
          result_truncated: clippedResult.truncated,
          error:
            resultRow !== null && text(resultRow.status) === "ERROR"
              ? text(resultRow.error) || text(resultRow.content)
              : null,
          duration_ms: callInfo.duration_ms,
          duration_estimated: callInfo.duration_estimated,
          subtools: callInfo.subtools.map((sub) => ({
            name: sub.name,
            server: sub.server,
            tool: sub.tool,
            args: {},
            args_text: sub.args_preview,
            args_truncated: false,
            result_text: sub.result_preview,
            result_truncated: false,
            error: sub.status === "ERROR" ? sub.result_preview : null,
            duration_ms: sub.duration_ms,
            duration_estimated: sub.duration_estimated,
            subtools: [],
          })),
        });
      }
    }

    return {
      surface: "trajectory_step",
      conversation_id: conversationId,
      step_index: step.step_index,
      kind,
      type: step.type,
      label: step.label,
      created_at: step.created_at,
      duration_ms: step.duration_ms,
      duration_estimated: step.duration_estimated,
      model: step.model || text(conversation.model),
      status: step.status,
      usage: step.usage,
      text: body.text,
      text_truncated: body.truncated,
      thinking: thinking.text,
      thinking_truncated: thinking.truncated,
      tool_calls: toolCalls,
      has_more: stepIndex + 1 < projected.reduce((total, turn) => total + turn.steps.length, 0),
      source_step_index: step.source_step_index,
      parent_step_index: step.parent_step_index,
      depth: step.depth,
      call_id: step.call_id,
    };
  }
}

const trajectoryMonitors = new WeakMap<ContextMonitor, TrajectoryMonitor>();

/** Construct a dedicated debug TrajectoryMonitor bound to a ContextMonitor. */
export function createTrajectoryMonitor(
  monitor: ContextMonitor,
  options: TrajectoryMonitorOptions = {},
): TrajectoryMonitor {
  return new TrajectoryMonitor(
    monitor.state,
    monitor.jobs,
    monitor.transcript,
    monitor.cache,
    options,
  );
}

/**
 * Lazily obtain the cached debug TrajectoryMonitor for a ContextMonitor.
 *
 * Core Cockpit snapshots never call this, so Trajectory caches and SQLite
 * timing shims are only instantiated when a debug route or test requests them.
 */
export function getTrajectoryMonitor(monitor: ContextMonitor): TrajectoryMonitor {
  let instance = trajectoryMonitors.get(monitor);
  if (instance === undefined) {
    instance = createTrajectoryMonitor(monitor);
    trajectoryMonitors.set(monitor, instance);
  }
  return instance;
}
